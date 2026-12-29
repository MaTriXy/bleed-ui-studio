// Run with Node and a release --opt 2 editor.wasm (before any wasm-opt pass):
//   node apps/desktop/native/wasm_bench.mjs target/editor.wasm
// Mirrors smoke_bench.c, including no-op GPU callbacks and estimated metrics.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const now = () => performance.now();
const count = {
  submits: 0, bdgp_bytes: 0, opcodes: 0, ubo_bytes: 0,
  buffers: 0, buffer_bytes: 0, textures: 0, texture_bytes: 0,
  presents: 0, bwc2_bytes: 0, measures: 0,
};
let clock = 1000;
const env = {
  bd_rhi_submit(p, n, ubo, u) {
    const v = new DataView(e.memory.buffer, p, n);
    assert(v.getUint32(0, true) === 0x50474442 && v.getUint16(4, true) === 1);
    assert(v.getUint32(12, true) === n - 16 && (!u || ubo));
    count.submits++;
    count.bdgp_bytes += n;
    count.opcodes += v.getUint32(8, true);
    count.ubo_bytes += u;
  },
  bd_rhi_upload_buf(slot, p, n) {
    assert(p && n);
    count.buffers++;
    count.buffer_bytes += n;
  },
  bd_rhi_upload_tex(id, fmt, x, y, w, h, p, n) {
    assert(w && h && p && n);
    count.textures++;
    count.texture_bytes += n;
  },
  bd_c2d_present(target, p, n) {
    const v = new DataView(e.memory.buffer, p, n);
    assert(target <= 2 && v.getUint32(0, true) === 0x32435742 && v.getUint16(4, true) === 1);
    assert(v.getUint32(8, true) + v.getUint32(12, true) === n - 16);
    count.presents++;
    count.bwc2_bytes += n;
  },
  bd_measure_run(font, fontN, text, textN, spacing, out, n) {
    assert((!fontN || font) && (!textN || text) && out && n === 12);
    count.measures++;
    return 0;
  },
  bd_now_ms: () => clock,
  bd_rand_u64: () => 123n,
};

const start = now();
const bytes = readFileSync(process.argv[2] ?? "target/editor.wasm");
const module = new WebAssembly.Module(bytes);
const { exports: e } = new WebAssembly.Instance(module, { env });
e.__wasm_call_ctors?.();
const load_ms = now() - start;
const inputSize = 65536, outputSize = 262144;
const input = e.blood_alloc(inputSize, 16) >>> 0;
const output = e.blood_alloc(outputSize, 16) >>> 0;
assert(input && output);
function encode(obj) {
  const text = JSON.stringify(obj);
  assert(Buffer.byteLength(text) <= inputSize);
  return Buffer.from(e.memory.buffer, input, inputSize).write(text);
}
function read(n) {
  assert(n > 0 && n < outputSize);
  return Buffer.from(e.memory.buffer, output, n).toString();
}

const init = encode({ sample: "fieldnote", qa: true, winW: 1474, winH: 1080, dpr: 2 });
const t0 = now();
const handle = e.bw_open(input, init);
const t1 = now();
assert(handle);
const need = e.bw_mount(handle, output, 1);
assert(need >= 16 && need <= outputSize);
assert.equal(e.bw_flush(handle, output, need), need);
assert.equal(read(4), "BWOP");
const t2 = now();
assert(e.bd_init_gpu(handle, 1, 8192) & 1);
assert(e.bd_resize(handle, 1474, 1080, 0, 0, 1474, 1080, 2) & 1);
const t3 = now();
function frame(force) { e.bd_frame(handle, clock += 16, 16, force); }
frame(1);
const t4 = now();

function rpc(cmd, params = {}) {
  const n = encode({ __bd_local_qa: true, body: { v: 1, id: 1, cmd, params } });
  const start = now();
  const need = e.bd_agent_rpc(handle, input, n, output, 1);
  assert(need > 1 && need < outputSize);
  const len = e.bd_rpc_flush(handle, output, need);
  const ms = now() - start;
  assert.equal(len, need);
  const reply = JSON.parse(read(len));
  assert(reply.ok && !reply.result.results?.some(step => !step.ok), cmd);
  return { result: reply.result, ms };
}
const info = rpc("doc.info");
assert.equal(info.result.id, "sample-fieldnote");
const roots = rpc("tree.get", { depth: 1 }).result.children;
assert.equal(roots.length, 4);

const samples = 21, warmup = 3;
function bench(fn) {
  const times = [];
  for (let i = 0; i < warmup + samples; i++) {
    const sign = i & 1 ? -1 : 1;
    const t = now();
    fn(sign);
    if (i >= warmup) times.push(now() - t);
  }
  return times.sort((a, b) => a - b)[samples >> 1];
}
function stage(from, copies) {
  let clone_ms = 0;
  if (from !== copies) {
    const commands = [];
    for (let i = from; i < copies; i++) {
      for (const { id } of roots) {
        commands.push({ cmd: "node.duplicate", params: { id, dx: i % 8 * 8, dy: Math.floor(i / 8) * 8 } });
      }
    }
    clone_ms = rpc("batch.run", { commands }).ms;
    frame(1);
  }
  const before = count.submits;
  const scene_ms = bench(() => frame(1));
  const pan_ms = bench(s => { e.bd_wheel(handle, 737, 540, s * 3, s * 2, 0, 0); frame(0); });
  const zoom_ms = bench(s => { e.bd_wheel(handle, 737, 540, 0, s * -5, 0, 2); frame(0); });
  const hover_ms = bench(s => e.bd_pointer(handle, 2, 737 + s, 540, 0, 0, 0, 0, 1, 0));
  let len;
  const stats_ms = bench(() => { len = e.bd_stats_json(handle, output, outputSize - 1); });
  assert(count.submits - before >= 3 * (warmup + samples));
  const { nodeCount: nodes, shapes, digest } = JSON.parse(read(len));
  assert.equal(nodes, 465 + 381 * (copies - 1));
  assert.equal(shapes, 311 * copies);
  return { copies, nodes, shapes, digest, clone_ms, scene_ms, pan_ms, zoom_ms, hover_ms, stats_ms };
}

const stages = [stage(1, 1), stage(1, 10), stage(10, 40)];
const layer = rpc("pixel.new_layer", { name: "Photo", w: 64, h: 64, fill: "#808080" });
const edit = rpc("adjust.add", {
  id: layer.result.id, kind: "photo-filter", params: { preset: "cooling-80", density: 0.4 },
});
assert.equal(edit.result.adjustment.kind, "photo-filter");
frame(1);
assert(count.opcodes && count.buffers && count.textures && count.presents && count.measures);
assert.equal(e.bw_close(handle), 1);
e.blood_free(input, inputSize);
e.blood_free(output, outputSize);
console.log(JSON.stringify({
  runtime: "wasm", samples, load_ms, open_ms: t1-t0, mount_ms: t2-t1, gpu_resize_ms: t3-t2,
  first_frame_ms: t4-t3, info_ms: info.ms, stages, photo_ms: layer.ms + edit.ms, ...count,
}));
