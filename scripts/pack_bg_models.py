#!/usr/bin/env python3
"""Pack ZhengPeng7/BiRefNet_lite (model.safetensors) into Bleed's BDML v1 binary.

Zero-PyTorch, zero-`safetensors` package: uses only Python 3 stdlib and `numpy`.
(U2-Netp `fast` is packed separately by scripts/export_u2netp.py -> web/public/data/u2netp-q8.bin.)

Usage:
  python3 scripts/pack_bg_models.py --birefnet model.safetensors -o web/public/data/models/birefnet-lite-q8.bin

BDML v1 layout (little-endian):
  0..4    magic          b"BDML"
  4..8    version        u32 = 1
  8..12   flags          u32 = 0
  12..16  header_len     u32 (UTF-8 JSON header byte length, unpadded)
  16..20  payload_offset u32 (16-byte aligned, >= 32 + header_len)
  20..24  payload_len    u32 (16-byte aligned)
  24..28  header_crc32   u32 (IEEE CRC-32 of header JSON bytes)
  28..32  payload_crc32  u32 (IEEE CRC-32 of payload bytes)
  32..    header JSON (zero-padded to payload_offset)
  payload_offset..  16-byte-aligned tensor blobs

Tensor table entry in header["tensors"][name]:
  [dtype, offset_bytes, length_bytes, shape, scale_offset_bytes]
  - dtype "q8":  per-output-channel symmetric int8, packed [K, N4] of u32
                 (4 consecutive output channels per u32, zero-padded to N4*4),
                 with f32 scales [N4*4] stored at scale_offset_bytes.
                 `shape` is [K, N_orig] (logical, before N4 padding).
  - dtype "f32": little-endian float32, 16-byte aligned; scale_offset_bytes is -1.
                 For 2D/4D GEMM/Conv weights, packed [K, N4*4] in (kH, kW, Ci_pad4) order.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import struct
import sys
import zlib
import numpy as np

MAGIC = b"BDML"
VERSION = 1
ALIGN = 16
BN_EPS = 1e-5

# Data-free guard against BN-folded bias-cancellation outliers (promotes to f32).
OUTLIER_BIAS_F32_THR = 10.0
# Extreme crest factor (max|w| / rms(w)) guard for small/medium layers.
OUTLIER_CREST_F32_THR = 24.0

_ST_DTYPES = {
    "F32": "<f4",
    "F16": "<f2",
    "F64": "<f8",
    "I64": "<i8",
    "I32": "<i4",
    "I8": "i1",
    "U8": "u1",
}


def _align_up(n: int, a: int = ALIGN) -> int:
    return (n + a - 1) & ~(a - 1)


def _pad4(n: int) -> int:
    return (n + 3) & ~3


def _crest_factor(w: np.ndarray) -> float:
    wf = w.reshape(w.shape[0], -1).astype(np.float64, copy=False)
    mx = np.max(np.abs(wf), axis=1)
    rms = np.sqrt(np.mean(wf * wf, axis=1) + 1e-30)
    return float(np.max(mx / rms))


def fold_bn(
    w: np.ndarray,
    b: np.ndarray | None,
    gamma: np.ndarray,
    beta: np.ndarray,
    mean: np.ndarray,
    var: np.ndarray,
    eps: float = BN_EPS,
) -> tuple[np.ndarray, np.ndarray]:
    """Fold BatchNorm2d into a preceding Conv2d (or DeformableConv2d) in float64."""
    w64 = w.astype(np.float64)
    co = w64.shape[0]
    b64 = np.zeros(co, dtype=np.float64) if b is None else b.astype(np.float64)
    scale = gamma.astype(np.float64) / np.sqrt(var.astype(np.float64) + float(eps))
    w_out = w64 * scale.reshape((co,) + (1,) * (w64.ndim - 1))
    b_out = (b64 - mean.astype(np.float64)) * scale + beta.astype(np.float64)
    return w_out.astype(np.float32), b_out.astype(np.float32)


class BdmlWriter:
    """Deterministic, 16-byte-aligned BDML v1 builder."""

    def __init__(self, arch: str, meta: dict | None = None) -> None:
        self.arch = arch
        self.meta = meta or {}
        self.tensors: dict[str, list] = {}
        self._chunks: list[bytes] = []
        self._pos = 0

    def _append_raw(self, data: bytes) -> tuple[int, int]:
        off = self._pos
        ln = len(data)
        self._chunks.append(data)
        pad = _align_up(ln) - ln
        if pad:
            self._chunks.append(b"\x00" * pad)
        self._pos += ln + pad
        return off, ln

    def add_f32(self, name: str, arr: np.ndarray, shape: list[int] | None = None) -> None:
        if name in self.tensors:
            raise ValueError(f"duplicate tensor: {name}")
        a = np.ascontiguousarray(arr, dtype="<f4")
        off, ln = self._append_raw(a.tobytes())
        self.tensors[name] = ["f32", off, ln, list(a.shape) if shape is None else list(shape), -1]

    def add_f32_pad4(self, name: str, vec: np.ndarray) -> None:
        """Store a 1D f32 vector (e.g. bias) zero-padded to a multiple of 4."""
        v = np.asarray(vec, dtype=np.float32).reshape(-1)
        n = int(v.shape[0])
        np4 = _pad4(n)
        if np4 != n:
            out = np.zeros(np4, dtype=np.float32)
            out[:n] = v
            v = out
        self.add_f32(name, v, shape=[n])

    def add_weight_kn(self, name: str, w_kn: np.ndarray, *, force_f32: bool = False, orig_n: int | None = None) -> str:
        """Store a [K, N] weight matrix (N = output channels) as q8 or f32, N padded to 4."""
        if name in self.tensors:
            raise ValueError(f"duplicate tensor: {name}")
        w = np.asarray(w_kn, dtype=np.float32)
        if w.ndim != 2:
            raise ValueError(f"{name}: expected 2D [K, N], got {w.shape}")
        k, n = int(w.shape[0]), int(w.shape[1])
        n_logical = n if orig_n is None else int(orig_n)
        np4 = _pad4(n)
        if np4 != n:
            wp = np.zeros((k, np4), dtype=np.float32)
            wp[:, :n] = w
            w = wp

        if force_f32:
            a = np.ascontiguousarray(w, dtype="<f4")
            off, ln = self._append_raw(a.tobytes())
            self.tensors[name] = ["f32", off, ln, [k, n_logical], -1]
            return "f32"

        # Per-output-channel symmetric int8 quantization: scale[c] = max(|w[:, c]|) / 127.
        mx = np.max(np.abs(w), axis=0)
        scales = (mx / 127.0).astype(np.float32)
        safe = np.where(scales > 0.0, scales, 1.0)
        inv = np.where(scales > 0.0, 1.0 / safe, 0.0).astype(np.float32)
        q = np.clip(np.rint(w * inv[None, :]), -127.0, 127.0).astype(np.int8)
        off, ln = self._append_raw(np.ascontiguousarray(q).tobytes())
        s_off, _ = self._append_raw(np.ascontiguousarray(scales, dtype="<f4").tobytes())
        self.tensors[name] = ["q8", off, ln, [k, n_logical], s_off]
        return "q8"

    def add_conv_weight(self, name: str, w_oihw: np.ndarray, *, force_f32: bool = False) -> str:
        """Convert PyTorch [Co, Ci, kH, kW] -> [kH * kW * Ci_pad4, Co] and store."""
        w = np.asarray(w_oihw, dtype=np.float32)
        co, ci, kh, kw = (int(x) for x in w.shape)
        if ci % 4 != 0:
            cip = _pad4(ci)
            wp = np.zeros((co, cip, kh, kw), dtype=np.float32)
            wp[:, :ci, :, :] = w
            w = wp
            ci = cip
        w_kn = np.transpose(w, (2, 3, 1, 0)).reshape(kh * kw * ci, co)
        return self.add_weight_kn(name, w_kn, force_f32=force_f32, orig_n=co)

    def add_linear_weight(self, name: str, w_oi: np.ndarray, *, force_f32: bool = False) -> str:
        """Convert PyTorch Linear [Co, Ci] -> [Ci_pad4, Co] and store."""
        w = np.asarray(w_oi, dtype=np.float32)
        co, ci = int(w.shape[0]), int(w.shape[1])
        if ci % 4 != 0:
            cip = _pad4(ci)
            wp = np.zeros((co, cip), dtype=np.float32)
            wp[:, :ci] = w
            w = wp
        return self.add_weight_kn(name, w.T, force_f32=force_f32, orig_n=co)

    def write(self, out_path: str) -> tuple[int, str]:
        hdr_obj = {
            "arch": self.arch,
            "format": "bdml",
            "meta": self.meta,
            "tensors": self.tensors,
            "version": VERSION,
        }
        hdr_bytes = json.dumps(hdr_obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
        hdr_len = len(hdr_bytes)
        payload_off = _align_up(32 + hdr_len)
        hdr_pad = payload_off - (32 + hdr_len)
        payload = b"".join(self._chunks)
        payload_len = len(payload)
        assert payload_len % ALIGN == 0
        prefix = struct.pack(
            "<4sIIIIIII",
            MAGIC,
            VERSION,
            0,
            hdr_len,
            payload_off,
            payload_len,
            zlib.crc32(hdr_bytes) & 0xFFFFFFFF,
            zlib.crc32(payload) & 0xFFFFFFFF,
        )
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        tmp_path = out_path + ".tmp"
        h = hashlib.sha256()
        with open(tmp_path, "wb") as f:
            for part in (prefix, hdr_bytes, b"\x00" * hdr_pad, payload):
                f.write(part)
                h.update(part)
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, out_path)
        return payload_off + payload_len, h.hexdigest()


class SafetensorsReader:
    """Minimal, bounds-checked safetensors reader (stdlib + numpy)."""

    def __init__(self, path: str) -> None:
        self._f = open(path, "rb")
        raw_len = self._f.read(8)
        if len(raw_len) != 8:
            raise ValueError("truncated safetensors header")
        hdr_len = struct.unpack("<Q", raw_len)[0]
        if hdr_len > 64 * 1024 * 1024:
            raise ValueError(f"safetensors header unreasonably large: {hdr_len}")
        hdr = json.loads(self._f.read(hdr_len).decode("utf-8"))
        hdr.pop("__metadata__", None)
        self.header: dict[str, dict] = hdr
        self._base = 8 + hdr_len
        self._f.seek(0, os.SEEK_END)
        self._file_size = self._f.tell()

    def get_f32(self, key: str) -> np.ndarray:
        if key not in self.header:
            raise KeyError(f"missing safetensors key: {key}")
        info = self.header[key]
        dt = info["dtype"]
        if dt not in _ST_DTYPES:
            raise ValueError(f"unsupported safetensors dtype {dt} for {key}")
        o0, o1 = int(info["data_offsets"][0]), int(info["data_offsets"][1])
        if o0 < 0 or o1 < o0 or self._base + o1 > self._file_size:
            raise ValueError(f"out-of-bounds safetensors slice for {key}: [{o0}, {o1}]")
        self._f.seek(self._base + o0)
        buf = self._f.read(o1 - o0)
        return np.frombuffer(buf, dtype=np.dtype(_ST_DTYPES[dt])).reshape(info["shape"]).astype(np.float32, copy=True)

    def close(self) -> None:
        self._f.close()


def pack_birefnet_lite(st_path: str, out_path: str) -> tuple[int, str]:
    st = SafetensorsReader(st_path)
    try:
        writer = BdmlWriter(
            "birefnet-lite",
            meta={
                "backbone": "swin_v1_t",
                "embed_dim": 96,
                "depths": [2, 2, 6, 2],
                "num_heads": [3, 6, 12, 24],
                "window_size": 7,
                "mean": [0.485, 0.456, 0.406],
                "std": [0.229, 0.224, 0.225],
                "license": "MIT",
                "source": "ZhengPeng7/BiRefNet_lite",
            },
        )
        q8_n = 0
        f32_n = 0
        max_bias_seen = 0.0
        max_q8_crest = 0.0
        used_keys: set[str] = set()

        def g(k: str) -> np.ndarray:
            used_keys.add(k)
            return st.get_f32(k)

        def record_dt(dt: str, w: np.ndarray, b: np.ndarray | None) -> None:
            nonlocal q8_n, f32_n, max_bias_seen, max_q8_crest
            if b is not None and b.size:
                max_bias_seen = max(max_bias_seen, float(np.max(np.abs(b))))
            if dt == "q8":
                q8_n += 1
                max_q8_crest = max(max_q8_crest, _crest_factor(w))
            else:
                f32_n += 1

        def add_ln(src: str, dst: str) -> None:
            writer.add_f32(f"{dst}.w", g(f"{src}.weight"))
            writer.add_f32(f"{dst}.b", g(f"{src}.bias"))

        def add_lin(src: str, dst: str, *, has_bias: bool = True, force_f32: bool = False) -> None:
            w = g(f"{src}.weight")
            b = g(f"{src}.bias") if has_bias else None
            # Swin-T Linear layers have no BatchNorm fold; biases and activations stay in f32.
            if _crest_factor(w) > OUTLIER_CREST_F32_THR:
                force_f32 = True
            dt = writer.add_linear_weight(f"{dst}.w", w, force_f32=force_f32)
            record_dt(dt, w, b)
            if b is not None:
                writer.add_f32_pad4(f"{dst}.b", b)

        def add_conv_bn(conv_src: str, bn_src: str | None, dst: str, *, has_bias: bool = True, force_f32: bool = False) -> None:
            w = g(f"{conv_src}.weight")
            b = g(f"{conv_src}.bias") if has_bias else None
            if bn_src is not None:
                w, b = fold_bn(
                    w, b,
                    g(f"{bn_src}.weight"), g(f"{bn_src}.bias"),
                    g(f"{bn_src}.running_mean"), g(f"{bn_src}.running_var"),
                    BN_EPS,
                )
            elif b is None:
                b = np.zeros(w.shape[0], dtype=np.float32)
            if w.shape[1] == 3 or float(np.max(np.abs(b))) > OUTLIER_BIAS_F32_THR or _crest_factor(w) > OUTLIER_CREST_F32_THR:
                force_f32 = True
            dt = writer.add_conv_weight(f"{dst}.w", w, force_f32=force_f32)
            writer.add_f32_pad4(f"{dst}.b", b)
            record_dt(dt, w, b)

        # 1. Swin-T backbone (bb)
        add_conv_bn("bb.patch_embed.proj", None, "pe.proj", has_bias=True, force_f32=True)
        add_ln("bb.patch_embed.norm", "pe.norm")

        for li, depth in enumerate((2, 2, 6, 2)):
            for bi in range(depth):
                sp = f"bb.layers.{li}.blocks.{bi}"
                dp = f"s{li}.b{bi}"
                add_ln(f"{sp}.norm1", f"{dp}.n1")
                add_lin(f"{sp}.attn.qkv", f"{dp}.qkv", has_bias=True)
                writer.add_f32(f"{dp}.rpb", g(f"{sp}.attn.relative_position_bias_table"))
                add_lin(f"{sp}.attn.proj", f"{dp}.proj", has_bias=True)
                add_ln(f"{sp}.norm2", f"{dp}.n2")
                add_lin(f"{sp}.mlp.fc1", f"{dp}.fc1", has_bias=True)
                add_lin(f"{sp}.mlp.fc2", f"{dp}.fc2", has_bias=True)
            if li < 3:
                add_ln(f"bb.layers.{li}.downsample.norm", f"s{li}.dn")
                add_lin(f"bb.layers.{li}.downsample.reduction", f"s{li}.dr", has_bias=False)
            add_ln(f"bb.norm{li}", f"s{li}.on")

        # 2. BasicDecBlk (squeeze_module.0 + decoder_block4..1)
        def add_dcn_branch(src: str, dst: str) -> None:
            # Fuse offset_conv (2*K^2) and modulator_conv (K^2) into one 3*K^2-output conv.
            w_om = np.concatenate([
                g(f"{src}.atrous_conv.offset_conv.weight"),
                g(f"{src}.atrous_conv.modulator_conv.weight"),
            ], axis=0)
            b_om = np.concatenate([
                g(f"{src}.atrous_conv.offset_conv.bias"),
                g(f"{src}.atrous_conv.modulator_conv.bias"),
            ], axis=0)
            # Keep tiny k=1 offset+mod convs (192 params) in f32; k=3/k=7 use q8 (with outlier guard).
            om_f32 = (
                w_om.size <= 1024
                or float(np.max(np.abs(b_om))) > OUTLIER_BIAS_F32_THR
                or _crest_factor(w_om) > OUTLIER_CREST_F32_THR
            )
            dt = writer.add_conv_weight(f"{dst}.om.w", w_om, force_f32=om_f32)
            writer.add_f32_pad4(f"{dst}.om.b", b_om)
            record_dt(dt, w_om, b_om)
            # Fold _ASPPModuleDeformable.bn directly into regular_conv (bias=False).
            add_conv_bn(f"{src}.atrous_conv.regular_conv", f"{src}.bn", f"{dst}.reg", has_bias=False)

        def add_dec_blk(src: str, dst: str) -> None:
            add_conv_bn(f"{src}.conv_in", f"{src}.bn_in", f"{dst}.ci", has_bias=True)
            ap, ad = f"{src}.dec_att", f"{dst}.a"
            add_dcn_branch(f"{ap}.aspp1", f"{ad}.b0")
            add_dcn_branch(f"{ap}.aspp_deforms.0", f"{ad}.b1")
            add_dcn_branch(f"{ap}.aspp_deforms.1", f"{ad}.b2")
            add_dcn_branch(f"{ap}.aspp_deforms.2", f"{ad}.b3")
            # global_avg_pool (64->256, highest BN scale ~32): keep in f32 (only 64 KB/block).
            add_conv_bn(f"{ap}.global_avg_pool.1", f"{ap}.global_avg_pool.2", f"{ad}.gap", has_bias=False, force_f32=True)
            # Split conv1 (1280->64, 1x1) + bn1 into 5 [64, 256] slices for streaming accumulation
            # (never materializes the 1280-ch concat — saves ~600 MB VRAM at 1024^2).
            wc, bc = fold_bn(
                g(f"{ap}.conv1.weight"), None,
                g(f"{ap}.bn1.weight"), g(f"{ap}.bn1.bias"),
                g(f"{ap}.bn1.running_mean"), g(f"{ap}.bn1.running_var"),
                BN_EPS,
            )
            wc2 = wc.reshape(64, 1280)
            for si in range(5):
                sl = wc2[:, si * 256 : (si + 1) * 256]
                dt = writer.add_linear_weight(f"{ad}.p{si}.w", sl, force_f32=(si == 4))
                record_dt(dt, sl, bc if si == 4 else None)
            writer.add_f32_pad4(f"{ad}.p.b", bc)
            add_conv_bn(f"{src}.conv_out", f"{src}.bn_out", f"{dst}.co", has_bias=True)

        add_dec_blk("squeeze_module.0", "sq")
        for di in (4, 3, 2, 1):
            add_dec_blk(f"decoder.decoder_block{di}", f"d{di}")

        # 3. Lateral blocks (1x1 conv with bias, no BN)
        for li in (4, 3, 2):
            add_conv_bn(f"decoder.lateral_block{li}.conv", None, f"lat{li}", has_bias=True)

        # 4. Gradient-attention refinement blocks (active in eval(); only gdt_convs_pred_* are train-only)
        for gi in (4, 3, 2):
            add_conv_bn(f"decoder.gdt_convs_{gi}.0", f"decoder.gdt_convs_{gi}.1", f"gdt{gi}", has_bias=True)
            add_conv_bn(f"decoder.gdt_convs_attn_{gi}.0", None, f"gdta{gi}", has_bias=True, force_f32=True)

        # 5. Input-patch SimpleConvs blocks (ipt_blk5..2; no BN, no ReLU)
        for ii in (5, 4, 3, 2):
            add_conv_bn(f"decoder.ipt_blk{ii}.conv1", None, f"ipt{ii}.c1", has_bias=True)
            add_conv_bn(f"decoder.ipt_blk{ii}.conv_out", None, f"ipt{ii}.c2", has_bias=True)

        # 6. Exact algebraic fusion of conv_out1 (120->1, 1x1) with bilinear_up(_p1) and ipt_blk1 (no ReLU):
        #    - conv_out1[:96] commutes with bilinear upsampling of _p1 (256^2 -> 1024^2, saves 384 MB).
        #    - conv_out1[96:120] contracts with ipt_blk1.conv_out (64->24) and ipt_blk1.conv1 (3->64)
        #      into M[3,3,3,3,3] + B[3,3] + bf2, exact at every pixel including borders (saves 352 MB).
        w_out = g("decoder.conv_out1.0.weight").astype(np.float64).reshape(120)
        b_out = float(g("decoder.conv_out1.0.bias").astype(np.float64).reshape(1)[0])
        writer.add_f32("out.p1.w", w_out[:96].astype(np.float32))

        w1 = g("decoder.ipt_blk1.conv1.weight").astype(np.float64)     # [64, 3, 3, 3]
        b1 = g("decoder.ipt_blk1.conv1.bias").astype(np.float64)       # [64]
        w2 = g("decoder.ipt_blk1.conv_out.weight").astype(np.float64)  # [24, 64, 3, 3]
        b2 = g("decoder.ipt_blk1.conv_out.bias").astype(np.float64)    # [24]
        wc = w_out[96:]                                                # [24]
        wf2 = np.einsum("o,ochw->chw", wc, w2)                         # [64, 3, 3]
        bf2 = float(np.dot(wc, b2)) + b_out
        m_ker = np.einsum("cij,crkl->ijklr", wf2, w1)                  # [3, 3, 3, 3, 3]
        b_ij = np.einsum("cij,c->ij", wf2, b1)                         # [3, 3]
        m_pad = np.zeros((9, 9, 4), dtype=np.float32)
        m_pad[:, :, :3] = m_ker.reshape(9, 9, 3).astype(np.float32)
        b_ker = np.zeros(12, dtype=np.float32)
        b_ker[:9] = b_ij.reshape(9).astype(np.float32)
        b_ker[9] = np.float32(bf2)
        b_ker[10] = np.float32(bf2 + float(np.sum(b_ij)))
        k5 = np.zeros((5, 5, 4), dtype=np.float64)
        for i in range(3):
            for j in range(3):
                for k in range(3):
                    for l in range(3):
                        k5[i + k, j + l, :3] += m_ker[i, j, k, l]
        writer.add_f32("out.ipt.m", m_pad.reshape(-1), shape=[9, 9, 4])
        writer.add_f32("out.ipt.k5", k5.astype(np.float32).reshape(-1), shape=[25, 4])
        writer.add_f32("out.ipt.b", b_ker, shape=[12])

        # Verify every skipped key is genuinely unused in eval() mode.
        skipped = sorted(set(st.header.keys()) - used_keys)
        unexpected = [
            k for k in skipped
            if not (
                k.endswith(".num_batches_tracked")
                or k.endswith(".relative_position_index")
                or k.startswith("decoder.conv_ms_spvn_")
                or k.startswith("decoder.gdt_convs_pred_")
            )
        ]
        if unexpected:
            raise RuntimeError(f"unexpectedly skipped safetensors keys: {unexpected}")

        writer.meta["q8_weights"] = q8_n
        writer.meta["f32_weights"] = f32_n
        writer.meta["skipped_tensors"] = len(skipped)
        total_bytes, sha = writer.write(out_path)
        print(
            f"[birefnet-lite] wrote {out_path}: {total_bytes:,} bytes ({total_bytes / (1024*1024):.2f} MiB), "
            f"weights={q8_n} q8 + {f32_n} f32, max|bias|={max_bias_seen:.2f}, max_q8_crest={max_q8_crest:.1f}, "
            f"skipped={len(skipped)} eval-unused, sha256={sha}"
        )
        return total_bytes, sha
    finally:
        st.close()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Pack BiRefNet_lite safetensors into BDML v1 binary.")
    ap.add_argument("--birefnet", required=True, metavar="SAFETENSORS", help="Input BiRefNet_lite model.safetensors path")
    ap.add_argument("-o", "--output", required=True, metavar="BIN", help="Output .bin path")
    args = ap.parse_args(argv)
    pack_birefnet_lite(args.birefnet, args.output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
