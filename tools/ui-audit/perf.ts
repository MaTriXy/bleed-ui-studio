// Performance suite: cold boot timing, GPU backend, idle CPU/rAF check,
// 1k/10k/50k/100k-node pan/zoom frame times (p50/p95/p99 & FPS), and synthetic
// 8192x8192 (8K) PNG generation + drop/load + pan/zoom FPS + WASM heap delta.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AuditBrowser, type AuditPage, MOD_CTRL, makeTempDir, removeDirSafe } from "./cdp.ts";
import { type GpuInfo, INIT_OBSERVER_SCRIPT, SNAPSHOT_LAYOUT_SCRIPT, type LayoutSnapshot } from "./inject.ts";
import { generateSynthetic8kPng } from "./png.ts";
import { findElementCenter, waitForAppReady, waitTwoRafs } from "./states.ts";

export interface FrameStatsSummary {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  meanMs: number;
  maxMs: number;
  fpsP50: number;
  fpsMean: number;
  dropped16: number;
  dropped33: number;
}

export interface PanZoomTierResult {
  nodes: number;
  status: "pass" | "fail" | "skip";
  reason?: string;
  gate: string;
  stats: FrameStatsSummary | null;
  renderedFrames: number | null;
  wasmBeforeBytes: number | null;
  wasmAfterBytes: number | null;
}

export interface MemoryPoint {
  wasmMemoryBytes: number | null;
  wasmUsedBytes: number | null;
  jsHeapUsedBytes: number | null;
  tilesResident: number | null;
}

export interface Image8kResult {
  status: "pass" | "fail" | "skip";
  reason?: string;
  loadMethod: "drop" | "hook" | "none";
  fixture: { width: number; height: number; bytes: number; genMs: number };
  loadMs: number | null;
  maxRafGapMs: number | null;
  panZoom: FrameStatsSummary | null;
  t0: MemoryPoint;
  t1: MemoryPoint;
  t2: MemoryPoint;
  t3: MemoryPoint | null;
  wasmDeltaBytes: number | null;
  wasmDeltaMiB: number | null;
  zeroRaw256MiBBloat: boolean | null;
}

export interface PerfReport {
  schema: "bd-ui-audit-perf/v1";
  timestamp: string;
  url: string;
  browser: { engine: string; version: string; profile: string };
  gpu: GpuInfo;
  passed: boolean;
  coldBoot: {
    totalMs: number;
    readySignal: string;
    domContentLoadedMs: number | null;
    loadEventMs: number | null;
    firstContentfulPaintMs: number | null;
  };
  idle: {
    windowMs: number;
    rafCalls: number;
    rafExecuted: number;
    renderedFrames: number | null;
    taskDurationMs: number | null;
    layoutCountDelta: number | null;
    passed: boolean;
  };
  panZoom: PanZoomTierResult[];
  image8k: Image8kResult | null;
  durationMs: number;
}

export interface PerfOptions {
  url: string;
  outDir?: string;
  dpr?: number;
  nodes?: number[];
  panFrames?: number;
  zoomFrames?: number;
  warmupFrames?: number;
  idleMs?: number;
  skip8k?: boolean;
  keep8k?: boolean;
  timeoutMs?: number;
  offline?: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarizeDeltas(deltas: number[]): FrameStatsSummary {
  const clean = deltas.filter((d) => Number.isFinite(d) && d > 0);
  if (clean.length === 0) {
    return {
      samples: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      meanMs: 0,
      maxMs: 0,
      fpsP50: 0,
      fpsMean: 0,
      dropped16: 0,
      dropped33: 0,
    };
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const sum = clean.reduce((a, b) => a + b, 0);
  const mean = sum / clean.length;
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  const max = sorted[sorted.length - 1]!;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    samples: clean.length,
    p50Ms: r2(p50),
    p95Ms: r2(p95),
    p99Ms: r2(p99),
    meanMs: r2(mean),
    maxMs: r2(max),
    fpsP50: p50 > 0 ? r2(1000 / p50) : 0,
    fpsMean: mean > 0 ? r2(1000 / mean) : 0,
    dropped16: clean.filter((d) => d > 16.67).length,
    dropped33: clean.filter((d) => d > 33.33).length,
  };
}

function checkNodeGate(nodes: number, s: FrameStatsSummary): { passed: boolean; gate: string } {
  if (nodes <= 1000) return { passed: s.p95Ms <= 16.7, gate: "p95 <= 16.7ms" };
  if (nodes <= 10000) return { passed: s.p95Ms <= 20.0, gate: "p95 <= 20.0ms" };
  if (nodes <= 50000) return { passed: s.p95Ms <= 33.3, gate: "p95 <= 33.3ms" };
  return { passed: s.p50Ms <= 25.0 && s.p99Ms <= 66.0, gate: "p50 <= 25ms, p99 <= 66ms" };
}

async function readMemory(page: AuditPage): Promise<MemoryPoint> {
  const [appMem, metrics] = await Promise.all([
    page.eval<{ wasm: number | null; used: number | null; tiles: number | null }>(`(() => {
      const h = window.__bdDebug || window.__BD_QA__;
      let wasm = null, used = null, tiles = null;
      try {
        if (h && typeof h.wasmMemoryBytes === "function") wasm = Number(h.wasmMemoryBytes());
        else if (h && h.memory && h.memory.buffer) wasm = h.memory.buffer.byteLength;
        if (h && typeof h.wasmUsedBytes === "function") used = Number(h.wasmUsedBytes());
        if (h && typeof h.frameStats === "function") {
          const fs = h.frameStats();
          if (fs && typeof fs.tilesResident === "number") tiles = fs.tilesResident;
          else if (fs && typeof fs.vramTiles === "number") tiles = fs.vramTiles;
        }
      } catch {}
      return { wasm, used, tiles };
    })()`),
    page.getMetrics().catch(() => ({} as Record<string, number>)),
  ]);
  return {
    wasmMemoryBytes: appMem.wasm,
    wasmUsedBytes: appMem.used,
    jsHeapUsedBytes: typeof metrics.JSHeapUsedSize === "number" ? Math.round(metrics.JSHeapUsedSize) : null,
    tilesResident: appMem.tiles,
  };
}

async function readFrameCount(page: AuditPage): Promise<number | null> {
  return await page.eval<number | null>(`(() => {
    const h = window.__bdDebug || window.__BD_QA__;
    if (h && typeof h.frameStats === "function") {
      const fs = h.frameStats();
      if (fs && typeof fs.count === "number") return fs.count;
    }
    return null;
  })()`);
}

async function startRafRecorder(page: AuditPage): Promise<void> {
  await page.eval(`(() => {
    const a = window.__bdAudit;
    const raf = (a && a.rawRaf) || window.requestAnimationFrame.bind(window);
    const rec = { active: true, last: 0, deltas: [] };
    if (a) a._rafRec = rec;
    else window.__bdRafRec = rec;
    function tick(ts) {
      if (!rec.active) return;
      if (rec.last > 0) rec.deltas.push(ts - rec.last);
      rec.last = ts;
      raf(tick);
    }
    raf(tick);
  })()`);
}

async function stopRafRecorder(page: AuditPage): Promise<number[]> {
  return await page.eval<number[]>(`(() => {
    const rec = (window.__bdAudit && window.__bdAudit._rafRec) || window.__bdRafRec;
    if (!rec) return [];
    rec.active = false;
    return rec.deltas.slice();
  })()`);
}

async function drivePanZoom(
  page: AuditPage,
  cx: number,
  cy: number,
  warmup: number,
  panFrames: number,
  zoomFrames: number,
): Promise<{ stats: FrameStatsSummary; renderedFrames: number | null }> {
  for (let i = 0; i < warmup; i++) {
    const dx = Math.sin(i * 0.2) * 18;
    const dy = Math.cos(i * 0.17) * 14;
    await page.wheel(cx, cy, dx, dy, 0);
    await Bun.sleep(4);
  }
  await waitTwoRafs(page);

  const f0 = await readFrameCount(page);
  await startRafRecorder(page);
  for (let i = 0; i < panFrames; i++) {
    const dx = Math.sin(i * 0.12) * 28;
    const dy = Math.cos(i * 0.09) * 22;
    await page.wheel(cx, cy, dx, dy, 0);
    await Bun.sleep(8);
  }
  for (let i = 0; i < zoomFrames; i++) {
    const dir = i < zoomFrames / 2 ? -18 : 18;
    await page.wheel(cx, cy, 0, dir, MOD_CTRL);
    await Bun.sleep(8);
  }
  await waitTwoRafs(page);
  const deltas = await stopRafRecorder(page);
  const f1 = await readFrameCount(page);
  return {
    stats: summarizeDeltas(deltas),
    renderedFrames: f0 !== null && f1 !== null ? f1 - f0 : null,
  };
}

export async function runPerf(browser: AuditBrowser, opts: PerfOptions): Promise<PerfReport> {
  const tStart = performance.now();
  const dpr = opts.dpr ?? 2;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const nodesList = opts.nodes ?? [1000, 10000, 50000, 100000];
  const panFrames = opts.panFrames ?? 180;
  const zoomFrames = opts.zoomFrames ?? 120;
  const warmupFrames = opts.warmupFrames ?? 30;
  const idleMs = opts.idleMs ?? 1500;

  const u = new URL(opts.url);
  if (!u.searchParams.has("qa")) u.searchParams.set("qa", "1");

  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    dpr,
    offline: opts.offline,
  });

  try {
    await page.addInitScript(INIT_OBSERVER_SCRIPT);

    // 1. Cold boot
    const bootT0 = performance.now();
    await page.goto(u.toString(), { timeoutMs });
    const ready = await waitForAppReady(page, timeoutMs);
    const bootTotalMs = Math.round(performance.now() - bootT0);

    const navTiming = await page.eval<{ dcl: number | null; load: number | null; fcp: number | null }>(`(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const fcp = performance.getEntriesByName("first-contentful-paint")[0];
      return {
        dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        load: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
        fcp: fcp ? Math.round(fcp.startTime) : null,
      };
    })()`);

    const snap = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
    const gpu = snap.gpu;

    // 2. Idle CPU / rAF check (zero input, no harness rAF during window!)
    await Bun.sleep(500);
    await page.eval(`window.__bdAudit?.resetRaf()`);
    const idleF0 = await readFrameCount(page);
    const idleM0 = await page.getMetrics().catch(() => ({} as Record<string, number>));
    await Bun.sleep(idleMs);
    const idleRaf = await page.eval<{ calls: number; executed: number }>(`({
      calls: window.__bdAudit?.rafCalls ?? 0,
      executed: window.__bdAudit?.rafExecuted ?? 0,
    })`);
    const idleF1 = await readFrameCount(page);
    const idleM1 = await page.getMetrics().catch(() => ({} as Record<string, number>));
    const renderedIdle = idleF0 !== null && idleF1 !== null ? idleF1 - idleF0 : null;
    const taskDelta =
      typeof idleM0.TaskDuration === "number" && typeof idleM1.TaskDuration === "number"
        ? Math.round((idleM1.TaskDuration - idleM0.TaskDuration) * 1000 * 100) / 100
        : null;
    const layoutDelta =
      typeof idleM0.LayoutCount === "number" && typeof idleM1.LayoutCount === "number"
        ? idleM1.LayoutCount - idleM0.LayoutCount
        : null;
    const idlePassed = renderedIdle !== null ? renderedIdle === 0 : idleRaf.executed === 0;

    const stage = (await findElementCenter(page, [".bd-stage", ".bd-canvas", "main", "body"])) ?? {
      x: 720,
      y: 450,
    };

    // 3. 1k / 10k / 50k / 100k pan/zoom tiers
    const hasSynthetic = await page.eval<boolean>(`(() => {
      const h = window.__bdDebug || window.__BD_QA__;
      return Boolean(h && typeof h.loadSynthetic === "function");
    })()`);

    const panZoom: PanZoomTierResult[] = [];
    for (const n of nodesList) {
      const gateInfo = checkNodeGate(n, summarizeDeltas([]));
      if (!hasSynthetic) {
        panZoom.push({
          nodes: n,
          status: "skip",
          reason: "App does not expose window.__bdDebug.loadSynthetic / __BD_QA__.loadSynthetic",
          gate: gateInfo.gate,
          stats: null,
          renderedFrames: null,
          wasmBeforeBytes: null,
          wasmAfterBytes: null,
        });
        continue;
      }
      const before = await readMemory(page);
      try {
        await page.eval(`(async () => {
          const h = window.__bdDebug || window.__BD_QA__;
          await h.loadSynthetic({ nodes: ${n}, seed: 42 });
        })()`, 60000);
        await waitTwoRafs(page);
        const res = await drivePanZoom(page, stage.x, stage.y, warmupFrames, panFrames, zoomFrames);
        const after = await readMemory(page);
        const g = checkNodeGate(n, res.stats);
        panZoom.push({
          nodes: n,
          status: g.passed ? "pass" : "fail",
          gate: g.gate,
          stats: res.stats,
          renderedFrames: res.renderedFrames,
          wasmBeforeBytes: before.wasmMemoryBytes,
          wasmAfterBytes: after.wasmMemoryBytes,
        });
      } catch (err) {
        panZoom.push({
          nodes: n,
          status: "fail",
          reason: err instanceof Error ? err.message : String(err),
          gate: gateInfo.gate,
          stats: null,
          renderedFrames: null,
          wasmBeforeBytes: before.wasmMemoryBytes,
          wasmAfterBytes: null,
        });
      }
    }

    // 4. Synthetic 8192x8192 (8K) PNG generation + drop/load + pan/zoom + WASM heap delta
    let image8k: Image8kResult | null = null;
    if (!opts.skip8k) {
      const tmpDir = opts.keep8k && opts.outDir ? resolve(opts.outDir) : makeTempDir("bd-8k");
      const pngPath = join(tmpDir, "checker-8k.png");
      try {
        const g0 = performance.now();
        const fx = await generateSynthetic8kPng(pngPath, 8192);
        const genMs = Math.round(performance.now() - g0);

        const t0 = await readMemory(page);
        await startRafRecorder(page);
        const l0 = performance.now();
        let loadMethod: "drop" | "hook" | "none" = "none";
        const dropped = await page.dropFile(".bd-stage, .bd-canvas, body", pngPath, "image/png");
        if (dropped) {
          loadMethod = "drop";
        } else if (hasSynthetic) {
          await page.eval(`(window.__bdDebug || window.__BD_QA__).loadSynthetic({ image8k: true })`, 30000);
          loadMethod = "hook";
        }
        // Wait for app to settle after drop (or image load hook).
        await Bun.sleep(250);
        await waitTwoRafs(page);
        const loadMs = Math.round(performance.now() - l0);
        const loadDeltas = await stopRafRecorder(page);
        const maxRafGapMs = loadDeltas.length > 0 ? Math.round(Math.max(...loadDeltas) * 100) / 100 : null;
        const t1 = await readMemory(page);

        const pz = await drivePanZoom(
          page,
          stage.x,
          stage.y,
          Math.min(10, warmupFrames),
          Math.min(60, panFrames),
          Math.min(40, zoomFrames),
        );
        const t2 = await readMemory(page);

        let t3: MemoryPoint | null = null;
        if (await page.eval<boolean>(`Boolean((window.__bdDebug || window.__BD_QA__)?.clearDoc)`)) {
          await page.eval(`(window.__bdDebug || window.__BD_QA__).clearDoc()`);
          await Bun.sleep(300);
          t3 = await readMemory(page);
        }

        const wasmDeltaBytes =
          t0.wasmMemoryBytes !== null && t2.wasmMemoryBytes !== null
            ? t2.wasmMemoryBytes - t0.wasmMemoryBytes
            : null;
        const wasmDeltaMiB =
          wasmDeltaBytes !== null ? Math.round((wasmDeltaBytes / (1024 * 1024)) * 100) / 100 : null;
        // Raw 8192x8192 RGBA8 is 256 MiB; assert WASM didn't swallow a raw 256 MiB copy.
        const zeroRaw256MiBBloat = wasmDeltaBytes !== null ? wasmDeltaBytes < 200 * 1024 * 1024 : null;

        let status: "pass" | "fail" | "skip" = "pass";
        let reason: string | undefined;
        if (loadMethod === "none") {
          status = "skip";
          reason = "Could not drop or load 8K PNG";
        } else if (wasmDeltaBytes === null) {
          status = "skip";
          reason = "8K PNG generated and dropped, but WASM memory.buffer hook is not exposed on this page";
        } else if (zeroRaw256MiBBloat === false) {
          status = "fail";
          reason = `WASM memory grew by ${wasmDeltaMiB} MiB (>= 200 MiB raw 8K RGBA bloat threshold)`;
        }

        image8k = {
          status,
          reason,
          loadMethod,
          fixture: { width: fx.width, height: fx.height, bytes: fx.bytes, genMs },
          loadMs,
          maxRafGapMs,
          panZoom: pz.stats,
          t0,
          t1,
          t2,
          t3,
          wasmDeltaBytes,
          wasmDeltaMiB,
          zeroRaw256MiBBloat,
        };
      } finally {
        if (!(opts.keep8k && opts.outDir)) {
          removeDirSafe(tmpDir);
        }
      }
    }

    const anyFail =
      !idlePassed ||
      panZoom.some((t) => t.status === "fail") ||
      (image8k !== null && image8k.status === "fail");

    const report: PerfReport = {
      schema: "bd-ui-audit-perf/v1",
      timestamp: new Date().toISOString(),
      url: opts.url,
      browser: { engine: browser.engine, version: browser.version, profile: browser.profile },
      gpu,
      passed: !anyFail,
      coldBoot: {
        totalMs: bootTotalMs,
        readySignal: ready.readySignal,
        domContentLoadedMs: navTiming.dcl,
        loadEventMs: navTiming.load,
        firstContentfulPaintMs: navTiming.fcp,
      },
      idle: {
        windowMs: idleMs,
        rafCalls: idleRaf.calls,
        rafExecuted: idleRaf.executed,
        renderedFrames: renderedIdle,
        taskDurationMs: taskDelta,
        layoutCountDelta: layoutDelta,
        passed: idlePassed,
      },
      panZoom,
      image8k,
      durationMs: Math.round(performance.now() - tStart),
    };

    if (opts.outDir) {
      const dir = resolve(opts.outDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "perf.json"), JSON.stringify(report, null, 2));
    }
    return report;
  } finally {
    await page.close();
  }
}

export function formatPerfSummary(r: PerfReport): string {
  const lines: string[] = [];
  lines.push(`GPU: ${r.gpu.kind} (${r.gpu.adapter || "unknown"}${r.gpu.maxTex2D ? `, maxTex2D=${r.gpu.maxTex2D}` : ""})`);
  lines.push(`Cold boot: ${r.coldBoot.totalMs} ms (signal=${r.coldBoot.readySignal}, FCP=${r.coldBoot.firstContentfulPaintMs ?? "-"} ms)`);
  lines.push(
    `Idle (${r.idle.windowMs} ms): ${r.idle.passed ? "PASS" : "FAIL"} — rAF=${r.idle.rafExecuted}, rendered=${r.idle.renderedFrames ?? "n/a"}, task=${r.idle.taskDurationMs ?? "n/a"} ms`,
  );
  for (const t of r.panZoom) {
    if (t.stats) {
      lines.push(
        `  ${String(t.nodes).padStart(7)} nodes: ${t.status.toUpperCase().padEnd(4)} p50=${t.stats.p50Ms}ms p95=${t.stats.p95Ms}ms p99=${t.stats.p99Ms}ms (${t.stats.fpsP50} fps) [${t.gate}]`,
      );
    } else {
      lines.push(`  ${String(t.nodes).padStart(7)} nodes: ${t.status.toUpperCase().padEnd(4)} — ${t.reason ?? ""}`);
    }
  }
  if (r.image8k) {
    const k = r.image8k;
    lines.push(
      `8K PNG (${k.fixture.width}x${k.fixture.height}, ${(k.fixture.bytes / 1048576).toFixed(2)} MiB, gen ${k.fixture.genMs}ms): ${k.status.toUpperCase()} — load=${k.loadMs ?? "-"}ms, p95=${k.panZoom?.p95Ms ?? "-"}ms, ΔWASM=${k.wasmDeltaMiB !== null ? `${k.wasmDeltaMiB} MiB` : "n/a"}${k.reason ? ` (${k.reason})` : ""}`,
    );
  }
  return lines.join("\n");
}