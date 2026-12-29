#!/usr/bin/env python3
"""Export U2-Netp ONNX (d0 fused output) to compact BDU2 v1 binary for WebGPU.

Model attribution: U^2-Net (xuebinqin/U-2-Net), Qin et al., Pattern Recognition 2020, Apache-2.0.
Pure stdlib + numpy (includes a minimal ONNX protobuf wire-format reader; no `onnx` pkg needed).

Usage:
  python3 scripts/export_u2netp.py <u2netp.onnx> [web/public/data/u2netp-q8.bin]
"""
from __future__ import annotations

import collections
import os
import struct
import sys
import zlib
import numpy as np

MAGIC = b"BDU2"
VERSION = 1
HDR_FLAGS = 1  # NC4HW4 packed-f16 activations (with per-op f32 override), packed i8/i16 weights
IN_SIZE = 320

OP_CONV = 0
OP_POOL = 1
OP_FUSE6 = 2

F_RELU = 1
F_CAT2 = 2
F_RES = 4
F_UP0 = 8
F_I16 = 16
F_IN0_F32 = 32
F_OUT_F32 = 64

# Data-free precision promotion thresholds (guards BN-folded outlier/cancellation layers).
BIAS_F32_ACT_THR = 20.0   # keep output activation in f32 when max(|bias|) > 20 (e.g. 2255->2258)
BIAS_I16_THR = 10.0       # promote Conv weights to symmetric per-oc int16 when max(|bias|) > 10
CREST_I16_THR = 12.0      # promote when max(|w|)/rms(w) > 12 on any output channel
SMALL_I16_PARAMS = 2304   # promote tiny inner RSU 16x16x3x3 convs (<= 2304 params) to int16

DTYPE_MAP = {
    1: np.float32, 2: np.uint8, 3: np.int8, 5: np.int16,
    6: np.int32, 7: np.int64, 10: np.float16, 11: np.float64,
}


def _read_varint(buf: bytes, i: int) -> tuple[int, int]:
    val = 0
    sh = 0
    while True:
        b = buf[i]
        i += 1
        val |= (b & 0x7F) << sh
        if not (b & 0x80):
            return val, i
        sh += 7


def _s64(v: int) -> int:
    return v if v < (1 << 63) else v - (1 << 64)


def _iter_fields(buf: bytes):
    i, n = 0, len(buf)
    while i < n:
        tag, i = _read_varint(buf, i)
        fn, wt = tag >> 3, tag & 7
        if wt == 0:
            v, i = _read_varint(buf, i)
            yield fn, wt, v
        elif wt == 1:
            yield fn, wt, buf[i:i + 8]
            i += 8
        elif wt == 2:
            ln, i = _read_varint(buf, i)
            yield fn, wt, buf[i:i + ln]
            i += ln
        elif wt == 5:
            yield fn, wt, buf[i:i + 4]
            i += 4
        else:
            raise ValueError(f"Unsupported protobuf wire type {wt} at offset {i}")


def _parse_tensor(buf: bytes) -> tuple[str, np.ndarray]:
    dims: list[int] = []
    dt = 0
    name = ""
    raw = None
    f32: list[float] = []
    i64: list[int] = []
    for fn, wt, v in _iter_fields(buf):
        if fn == 1:
            if wt == 2:
                j = 0
                while j < len(v):
                    x, j = _read_varint(v, j)
                    dims.append(x)
            else:
                dims.append(v)
        elif fn == 2:
            dt = v
        elif fn == 4:
            if wt == 2:
                f32.extend(struct.unpack(f"<{len(v) // 4}f", v))
            else:
                f32.append(struct.unpack("<f", v)[0])
        elif fn == 7:
            if wt == 2:
                j = 0
                while j < len(v):
                    x, j = _read_varint(v, j)
                    i64.append(_s64(x))
            else:
                i64.append(_s64(v))
        elif fn == 8:
            name = v.decode("utf-8")
        elif fn == 9:
            raw = v
    if dt not in DTYPE_MAP:
        raise ValueError(f"Unsupported ONNX tensor dtype {dt} for {name!r}")
    np_dt = DTYPE_MAP[dt]
    if raw is not None:
        arr = np.frombuffer(raw, dtype=np_dt).copy()
    elif dt == 1:
        arr = np.array(f32, dtype=np.float32)
    elif dt == 7:
        arr = np.array(i64, dtype=np.int64)
    else:
        arr = np.empty(0, dtype=np_dt)
    if dims:
        return name, arr.reshape(dims)
    return name, (arr.reshape(()) if arr.size == 1 else arr)


def _parse_attr(buf: bytes):
    name, t = "", 0
    fval = ival = sval = tval = None
    ints: list[int] = []
    floats: list[float] = []
    for fn, wt, v in _iter_fields(buf):
        if fn == 1:
            name = v.decode("utf-8")
        elif fn == 2:
            fval = struct.unpack("<f", v)[0]
        elif fn == 3:
            ival = _s64(v)
        elif fn == 4:
            sval = v.decode("utf-8")
        elif fn == 5:
            tval = _parse_tensor(v)[1]
        elif fn == 7:
            if wt == 2:
                floats.extend(struct.unpack(f"<{len(v) // 4}f", v))
            else:
                floats.append(struct.unpack("<f", v)[0])
        elif fn == 8:
            if wt == 2:
                j = 0
                while j < len(v):
                    x, j = _read_varint(v, j)
                    ints.append(_s64(x))
            else:
                ints.append(_s64(v))
        elif fn == 20:
            t = v
    return name, {1: fval, 2: ival, 3: sval, 4: tval, 6: floats, 7: ints}.get(t)


def _parse_value_name(buf: bytes) -> str:
    for fn, _, v in _iter_fields(buf):
        if fn == 1:
            return v.decode("utf-8")
    return ""


def load_onnx(path: str):
    data = open(path, "rb").read()
    graph_buf = None
    for fn, _, v in _iter_fields(data):
        if fn == 7:
            graph_buf = v
    if graph_buf is None:
        raise ValueError("ONNX ModelProto missing graph field")
    nodes, inits, inputs, outputs = [], {}, [], []
    for fn, _, v in _iter_fields(graph_buf):
        if fn == 1:
            ins, outs, nm, op, attrs = [], [], "", "", {}
            for f2, _, v2 in _iter_fields(v):
                if f2 == 1:
                    ins.append(v2.decode("utf-8"))
                elif f2 == 2:
                    outs.append(v2.decode("utf-8"))
                elif f2 == 3:
                    nm = v2.decode("utf-8")
                elif f2 == 4:
                    op = v2.decode("utf-8")
                elif f2 == 5:
                    k, val = _parse_attr(v2)
                    attrs[k] = val
            nodes.append((op, nm, ins, outs, attrs))
        elif fn == 5:
            nm, arr = _parse_tensor(v)
            inits[nm] = arr
        elif fn == 11:
            inputs.append(_parse_value_name(v))
        elif fn == 12:
            outputs.append(_parse_value_name(v))
    graph_inputs = [n for n in inputs if n not in inits]
    return nodes, inits, graph_inputs, outputs


def quantize_sym_per_oc(w: np.ndarray, qmax: int, mse: bool) -> tuple[np.ndarray, np.ndarray]:
    """Symmetric per-output-channel quantization; returns (q_int, scale_f32)."""
    oc = w.shape[0]
    wr = w.astype(np.float32).reshape(oc, -1)
    mx = np.max(np.abs(wr), axis=1, keepdims=True)
    best_sc = np.where(mx > 0.0, mx / float(qmax), 1.0).astype(np.float32)
    if mse:
        best_err = np.full((oc, 1), np.inf, dtype=np.float64)
        for alpha in np.linspace(0.65, 1.0, 36):
            sc = np.where(mx > 0.0, mx * float(alpha) / float(qmax), 1.0).astype(np.float32)
            dq = np.clip(np.rint(wr / sc), -qmax, qmax) * sc
            err = np.sum((wr - dq).astype(np.float64) ** 2, axis=1, keepdims=True)
            better = err < best_err
            best_err = np.where(better, err, best_err)
            best_sc = np.where(better, sc, best_sc)
    q = np.clip(np.rint(wr / best_sc), -qmax, qmax).reshape(w.shape)
    return q.astype(np.int16 if qmax > 127 else np.int8), best_sc.reshape(oc).astype(np.float32)


def pack_conv_weights(q: np.ndarray, use_i16: bool) -> bytes:
    """Pack [oc, ic, 3, 3] into [og, ic4, g, tap(9), j(4), o(4)] (4-byte aligned)."""
    oc, ic, kh, kw = q.shape
    assert (kh, kw) == (3, 3)
    oc4 = (oc + 3) // 4
    ic4 = (ic + 3) // 4
    dt = np.int16 if use_i16 else np.int8
    pad = np.zeros((oc4 * 4, ic4 * 4, 9), dtype=dt)
    pad[:oc, :ic, :] = q.reshape(oc, ic, 9)
    # Reshape to [oc4, 4(o), ic4, 4(j), 9(tap)]
    t = pad.reshape(oc4, 4, ic4, 4, 9)
    g_sz = 4 if oc4 >= 4 else oc4
    assert oc4 % g_sz == 0, f"Unsupported oc4={oc4}"
    og = oc4 // g_sz
    # [og, g, o, ic4, j, tap] -> [og, ic4, g, tap, j, o]
    t = t.reshape(og, g_sz, 4, ic4, 4, 9).transpose(0, 3, 1, 5, 4, 2)
    raw = np.ascontiguousarray(t, dtype="<i2" if use_i16 else "i1").tobytes()
    assert len(raw) % 4 == 0
    return raw


def export_bdu2(onnx_path: str, out_path: str) -> None:
    nodes, inits, g_ins, g_outs = load_onnx(onnx_path)
    assert len(g_ins) == 1, f"Expected 1 input, got {g_ins}"
    in_name, d0_name = g_ins[0], g_outs[0]

    # 1. Statically fold shape-computation ops and lower tensor ops (including BN if present).
    shapes: dict[str, tuple[int, int, int]] = {in_name: (3, IN_SIZE, IN_SIZE)}
    consts: dict[str, np.ndarray] = {}
    raw_ops: list[dict] = []
    bn_folded = 0
    for op, nm, ins, outs, at in nodes:
        if op == "Constant":
            consts[outs[0]] = at["value"]
        elif op == "Shape":
            consts[outs[0]] = np.array((1,) + shapes[ins[0]], dtype=np.int64)
        elif op == "Gather":
            consts[outs[0]] = np.take(consts[ins[0]], consts[ins[1]], axis=at.get("axis", 0))
        elif op == "Unsqueeze":
            x = consts[ins[0]]
            for ax in sorted(at["axes"]):
                x = np.expand_dims(x, ax)
            consts[outs[0]] = x
        elif op == "Slice":
            st, en = int(consts[ins[1]][0]), int(consts[ins[2]][0])
            ax = int(consts[ins[3]][0]) if len(ins) > 3 else 0
            assert ax == 0
            consts[outs[0]] = consts[ins[0]][st:en]
        elif op == "Cast":
            consts[outs[0]] = consts[ins[0]].astype(np.int64)
        elif op == "Concat" and at.get("axis", 0) == 0:
            consts[outs[0]] = np.concatenate([consts[i] for i in ins], axis=0)
        elif op == "Concat":
            assert at["axis"] == 1
            h, w = shapes[ins[0]][1], shapes[ins[0]][2]
            assert all(shapes[i][1:] == (h, w) for i in ins)
            shapes[outs[0]] = (sum(shapes[i][0] for i in ins), h, w)
            raw_ops.append({"op": "Concat", "ins": list(ins), "out": outs[0]})
        elif op == "Conv":
            w = inits[ins[1]].astype(np.float32).copy()
            b = inits[ins[2]].astype(np.float32).copy() if len(ins) > 2 and ins[2] else np.zeros(w.shape[0], np.float32)
            oc, ic, kh, kw = w.shape
            dil = at.get("dilations", [1, 1])
            pads = at.get("pads", [0, 0, 0, 0])
            strides = at.get("strides", [1, 1])
            assert at.get("group", 1) == 1 and strides == [1, 1] and kh == kw and dil[0] == dil[1]
            assert (kh == 1 and pads == [0, 0, 0, 0]) or (kh == 3 and pads == [dil[0]] * 4)
            c_in, h, wd = shapes[ins[0]]
            assert c_in == ic
            shapes[outs[0]] = (oc, h, wd)
            raw_ops.append({
                "op": "Conv", "name": ins[1], "ins": [ins[0]], "out": outs[0],
                "w": w, "b": b, "k": kh, "dil": dil[0],
                "relu": False, "sig": False, "cat2": False, "up0": False, "res": None,
            })
        elif op == "BatchNormalization":
            gamma, beta, mean, var = (inits[ins[k]].astype(np.float32) for k in (1, 2, 3, 4))
            eps = float(at.get("epsilon", 1e-5))
            shapes[outs[0]] = shapes[ins[0]]
            raw_ops.append({
                "op": "BN", "ins": [ins[0]], "out": outs[0],
                "gamma": gamma, "beta": beta, "mean": mean, "var": var, "eps": eps,
            })
        elif op in ("Relu", "Sigmoid"):
            shapes[outs[0]] = shapes[ins[0]]
            raw_ops.append({"op": op, "ins": [ins[0]], "out": outs[0]})
        elif op == "Add":
            assert shapes[ins[0]] == shapes[ins[1]]
            shapes[outs[0]] = shapes[ins[0]]
            raw_ops.append({"op": "Add", "ins": list(ins), "out": outs[0]})
        elif op == "MaxPool":
            assert at["kernel_shape"] == [2, 2] and at["strides"] == [2, 2]
            assert at.get("pads", [0, 0, 0, 0]) == [0, 0, 0, 0] and at.get("ceil_mode", 0) == 1
            c, h, wd = shapes[ins[0]]
            shapes[outs[0]] = (c, (h + 1) // 2, (wd + 1) // 2)
            raw_ops.append({"op": "Pool", "ins": [ins[0]], "out": outs[0]})
        elif op == "Resize":
            assert at.get("mode") == "linear"
            assert at.get("coordinate_transformation_mode") == "pytorch_half_pixel"
            sz = tuple(int(x) for x in consts[ins[3]])
            c, _, _ = shapes[ins[0]]
            assert sz[0] == 1 and sz[1] == c
            shapes[outs[0]] = (sz[1], sz[2], sz[3])
            raw_ops.append({"op": "Resize", "ins": [ins[0]], "out": outs[0]})
        else:
            raise ValueError(f"Unsupported ONNX op {op} ({nm})")

    # 2. Dead-code eliminate everything not feeding d0 (drops training-only d1..d6 sigmoids).
    needed = {d0_name}
    kept = []
    for o in reversed(raw_ops):
        if o["out"] in needed:
            kept.append(o)
            needed.update(o["ins"])
    kept.reverse()

    # 3. Fuse BN, Relu, Sigmoid, residual Add, 2-input Concat, and in0 Resize into Conv.
    uses = collections.Counter(i for o in kept for i in o["ins"])
    by_out: dict[str, dict] = {}
    fused: list[dict] = []
    for o in kept:
        op, ins, out = o["op"], o["ins"], o["out"]
        if op == "BN" and ins[0] in by_out and by_out[ins[0]]["op"] == "Conv" and uses[ins[0]] == 1:
            p = by_out.pop(ins[0])
            inv = o["gamma"] / np.sqrt(o["var"] + o["eps"])
            p["w"] = (p["w"] * inv[:, None, None, None]).astype(np.float32)
            p["b"] = ((p["b"] - o["mean"]) * inv + o["beta"]).astype(np.float32)
            p["out"] = out
            by_out[out] = p
            bn_folded += 1
        elif op == "Relu" and ins[0] in by_out and by_out[ins[0]]["op"] == "Conv" and uses[ins[0]] == 1:
            p = by_out.pop(ins[0])
            assert p["res"] is None
            p["relu"] = True
            p["out"] = out
            by_out[out] = p
        elif op == "Sigmoid" and ins[0] in by_out and by_out[ins[0]]["op"] == "Conv" and uses[ins[0]] == 1:
            p = by_out.pop(ins[0])
            p["sig"] = True
            p["out"] = out
            by_out[out] = p
        elif op == "Add" and ins[0] in by_out and by_out[ins[0]]["op"] == "Conv" and uses[ins[0]] == 1:
            p = by_out.pop(ins[0])
            assert p["res"] is None
            p["res"] = ins[1]
            p["ins"].append(ins[1])
            p["out"] = out
            by_out[out] = p
        elif op == "Conv" and ins[0] in by_out and by_out[ins[0]]["op"] == "Concat" and len(by_out[ins[0]]["ins"]) == 2 and uses[ins[0]] == 1:
            cat = by_out.pop(ins[0])
            fused.remove(cat)
            c0, c1 = cat["ins"]
            assert shapes[c0][0] % 4 == 0 and shapes[c1][0] % 4 == 0
            if c0 in by_out and by_out[c0]["op"] == "Resize" and uses[c0] == 1:
                rz = by_out.pop(c0)
                fused.remove(rz)
                c0 = rz["ins"][0]
                o["up0"] = True
            o["ins"] = [c0, c1]
            o["cat2"] = True
            fused.append(o)
            by_out[out] = o
        else:
            fused.append(o)
            by_out[out] = o

    # 4. Fuse 6 side-output logits (+ their 5 bilinear Resizes) + 1x1 outconv + Sigmoid into Fuse6,
    #    and early-schedule each 1-ch side Conv right after its producer to free 64-ch stages early.
    outconv = fused[-1]
    assert outconv["op"] == "Conv" and outconv["k"] == 1 and outconv["sig"] and outconv["w"].shape == (1, 6, 1, 1)
    cat6 = by_out[outconv["ins"][0]]
    assert cat6["op"] == "Concat" and len(cat6["ins"]) == 6
    side_outs, side_resizes = [], set()
    for s in cat6["ins"]:
        if s in by_out and by_out[s]["op"] == "Resize":
            side_resizes.add(s)
            side_outs.append(by_out[s]["ins"][0])
        else:
            side_outs.append(s)
    side_set = set(side_outs)
    side_by_in = {by_out[s]["ins"][0]: by_out[s] for s in side_outs}
    assert len(side_by_in) == 6

    ops: list[dict] = []
    for o in fused:
        if o["out"] in side_set or o["out"] in side_resizes or o is cat6:
            continue
        if o is outconv:
            ops.append({
                "op": "Fuse6", "ins": side_outs, "out": o["out"],
                "w": o["w"].reshape(6).astype(np.float32), "b": float(o["b"][0]),
            })
            continue
        assert o["op"] in ("Conv", "Pool"), f"Unfused op left: {o['op']}"
        ops.append(o)
        if o["out"] in side_by_in:
            ops.append(side_by_in[o["out"]])

    # 5. Decide which intermediate tensors stay in f32 (guards high-bias cancellation like 2255->2258).
    f32_tensors: set[str] = set()
    for o in ops:
        if o["op"] == "Conv" and float(np.max(np.abs(o["b"]))) > BIAS_F32_ACT_THR:
            f32_tensors.add(o["out"])
    # Verify f32 tensors are only ever read as Conv in0 (no in1/res/Pool/Fuse6).
    for o in ops:
        for idx, t in enumerate(o["ins"]):
            if t in f32_tensors:
                assert o["op"] == "Conv" and idx == 0, f"f32 tensor {t} used as {o['op']} arg {idx}"

    # 6. Liveness analysis + size-descending best-fit GPUBuffer slot allocation.
    def tensor_bytes(t: str) -> int:
        if t == d0_name:
            return IN_SIZE * IN_SIZE * 4  # f32 output for direct CPU readback
        c, h, w = shapes[t]
        c4 = (c + 3) // 4
        elem = 16 if t in f32_tensors else 8  # vec4f (2x vec2u) vs packed f16x4 (1x vec2u)
        return max(16, c4 * h * w * elem)

    first = {in_name: 0}
    last = {in_name: 0}
    for idx, o in enumerate(ops):
        first[o["out"]] = idx
        last[o["out"]] = idx
        for t in o["ins"]:
            assert t in first, f"Tensor {t} used before definition at op {idx}"
            last[t] = max(last[t], idx)

    slots: list[list] = []  # [cap_bytes, [(start, end), ...]]
    assign: dict[str, int] = {}
    for t in sorted(first.keys(), key=lambda k: (-tensor_bytes(k), first[k])):
        s, e, sz = first[t], last[t], tensor_bytes(t)
        best = None
        for si, (cap, ivs) in enumerate(slots):
            if all(e < a or s > b for a, b in ivs):
                if best is None or cap < slots[best][0]:
                    best = si
        if best is None:
            assign[t] = len(slots)
            slots.append([sz, [(s, e)]])
        else:
            assign[t] = best
            slots[best][0] = max(slots[best][0], sz)
            slots[best][1].append((s, e))

    # Strict WebGPU non-aliasing check: output slot must never match any input slot in same op.
    for idx, o in enumerate(ops):
        oslot = assign[o["out"]]
        for t in o["ins"]:
            assert assign[t] != oslot, f"Slot alias at op {idx}: {t} == {o['out']} (slot {oslot})"

    # 7. Encode op table, packed weights, and f32 scales/biases.
    w_buf = bytearray()
    sb_list: list[np.ndarray] = []
    sb_f32_count = 0
    op_buf = bytearray()
    n_i8 = n_i16 = p_i8 = p_i16 = 0
    i16_reasons = []

    for o in ops:
        if o["op"] == "Conv":
            w, b = o["w"], o["b"]
            oc, ic, kh, _ = w.shape
            oc4 = (oc + 3) // 4
            bmax = float(np.max(np.abs(b)))
            wr = w.reshape(oc, -1)
            crest = float((np.max(np.abs(wr), axis=1) / (np.sqrt(np.mean(wr ** 2, axis=1)) + 1e-12)).max())
            use_i16 = (
                bmax > BIAS_I16_THR
                or crest > CREST_I16_THR
                or ic == 3
                or (oc > 1 and w.size <= SMALL_I16_PARAMS)
                or (oc == 1 and crest > 10.0)
            )
            if use_i16:
                q, sc = quantize_sym_per_oc(w, 32767, mse=False)
                n_i16 += 1
                p_i16 += w.size
                if w.size > SMALL_I16_PARAMS or bmax > BIAS_I16_THR or crest > CREST_I16_THR:
                    i16_reasons.append(f"{o['name']}(b={bmax:.1f},c={crest:.1f},n={w.size})")
            else:
                q, sc = quantize_sym_per_oc(w, 127, mse=True)
                n_i8 += 1
                p_i8 += w.size

            w_off = len(w_buf) // 4
            w_buf.extend(pack_conv_weights(q, use_i16))

            sc_pad = np.zeros(oc4 * 4, dtype=np.float32)
            b_pad = np.zeros(oc4 * 4, dtype=np.float32)
            sc_pad[:oc] = sc
            b_pad[:oc] = b
            sb_off = sb_f32_count
            sb_list.extend((sc_pad, b_pad))
            sb_f32_count += oc4 * 8

            t0 = o["ins"][0]
            t1 = o["ins"][1] if o["cat2"] else None
            tr = o["res"]
            _, oh, ow = shapes[o["out"]]
            c0, ih0, iw0 = shapes[t0]
            ic4_0 = (c0 + 3) // 4
            ic4_1 = (shapes[t1][0] + 3) // 4 if t1 is not None else 0
            flags = (
                (F_RELU if o["relu"] else 0)
                | (F_CAT2 if o["cat2"] else 0)
                | (F_RES if tr is not None else 0)
                | (F_UP0 if o["up0"] else 0)
                | (F_I16 if use_i16 else 0)
                | (F_IN0_F32 if t0 in f32_tensors else 0)
                | (F_OUT_F32 if o["out"] in f32_tensors else 0)
            )
            s_out = assign[o["out"]]
            s_in0 = assign[t0]
            s_in1 = assign[t1] if t1 is not None else 0xFFFF
            s_res = assign[tr] if tr is not None else 0xFFFF
            op_buf.extend(struct.pack(
                "<10I",
                OP_CONV | (flags << 8) | (o["dil"] << 16) | (kh << 24),
                s_out | (s_in0 << 16),
                s_in1 | (s_res << 16),
                oh | (ow << 16),
                ih0 | (iw0 << 16),
                ic4_0 | (ic4_1 << 16),
                oc4 | (oc << 16),
                w_off,
                sb_off,
                0,
            ))
        elif o["op"] == "Pool":
            t0 = o["ins"][0]
            c, ih, iw = shapes[t0]
            _, oh, ow = shapes[o["out"]]
            c4 = (c + 3) // 4
            op_buf.extend(struct.pack(
                "<10I",
                OP_POOL,
                assign[o["out"]] | (assign[t0] << 16),
                0xFFFFFFFF,
                oh | (ow << 16),
                ih | (iw << 16),
                c4,
                c4 | (c << 16),
                0, 0, 0,
            ))
        elif o["op"] == "Fuse6":
            ss = [assign[t] for t in o["ins"]]
            hs = [shapes[t][1] for t in o["ins"]]
            assert all(shapes[t][1] == shapes[t][2] and shapes[t][0] == 1 for t in o["ins"])
            _, oh, ow = shapes[o["out"]]
            sb_off = sb_f32_count
            fp = np.zeros(8, dtype=np.float32)
            fp[:6] = o["w"]
            fp[6] = o["b"]
            sb_list.append(fp)
            sb_f32_count += 8
            op_buf.extend(struct.pack(
                "<10I",
                OP_FUSE6,
                assign[o["out"]] | (ss[0] << 16),
                ss[1] | (ss[2] << 16),
                oh | (ow << 16),
                hs[0] | (hs[1] << 16),
                hs[2] | (hs[3] << 16),
                hs[4] | (hs[5] << 16),
                ss[3] | (ss[4] << 16),
                sb_off,
                ss[5],
            ))

    slot_buf = struct.pack(f"<{len(slots)}I", *(c for c, _ in slots))
    sb_buf = np.concatenate(sb_list).astype("<f4").tobytes()
    assert len(sb_buf) == sb_f32_count * 4 and sb_f32_count % 4 == 0
    # Pad weights to 16-byte alignment before sb section (nice for vec4f alignment).
    while (48 + len(slot_buf) + len(op_buf) + len(w_buf)) % 16 != 0:
        w_buf.extend(b"\x00\x00\x00\x00")
    w_u32_count = len(w_buf) // 4

    payload = slot_buf + bytes(op_buf) + bytes(w_buf) + sb_buf
    total_bytes = 48 + len(payload)
    crc = zlib.crc32(payload) & 0xFFFFFFFF
    header = struct.pack(
        "<4s11I",
        MAGIC, VERSION, HDR_FLAGS, IN_SIZE,
        len(slots), len(ops), assign[in_name], assign[d0_name],
        w_u32_count, sb_f32_count, total_bytes, crc,
    )
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(header)
        f.write(payload)
    os.chmod(out_path, 0o644)

    vram_act = sum(c for c, _ in slots)
    counts = collections.Counter(o["op"] for o in ops)
    print(f"Wrote {out_path}: {total_bytes:,} bytes ({total_bytes / 1e6:.3f} MB / {total_bytes / 1048576:.3f} MiB), crc32=0x{crc:08x}")
    print(f"  ONNX nodes={len(nodes)} -> fused ops={len(ops)} {dict(counts)}, BN folded={bn_folded} (0 = pre-folded)")
    print(f"  Conv weights: {n_i8} i8 ({p_i8:,} params, {100*p_i8/(p_i8+p_i16):.1f}%), {n_i16} i16 ({p_i16:,} params) + outconv f32")
    print(f"  Notable i16: {', '.join(i16_reasons)}")
    print(f"  f32 act tensors ({len(f32_tensors)}): {sorted((t, shapes[t]) for t in f32_tensors)}")
    print(f"  Slots: {len(slots)}, act VRAM={vram_act:,} bytes ({vram_act / 1048576:.2f} MiB / {vram_act / 1e6:.2f} MB), top5={[round(c/1048576, 2) for c, _ in slots[:5]]}")


if __name__ == "__main__":
    if len(sys.argv) < 2 or len(sys.argv) > 3:
        print(__doc__.strip(), file=sys.stderr)
        sys.exit(2)
    dst = sys.argv[2] if len(sys.argv) == 3 else "web/public/data/u2netp-q8.bin"
    export_bdu2(sys.argv[1], dst)