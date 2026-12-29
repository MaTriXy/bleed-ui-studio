// Self-contained interactive HTML comparison report (dark/light, Side-by-side /
// Drag-slider / Diff / Blink) and concise terminal table formatters.

import { basename } from "node:path";
import type { CompareReport, ElementShift, StateCompareResult } from "./compare.ts";
import type { LintViolation, Rect } from "./inject.ts";

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtRect(r: Rect): string {
  const f = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ""));
  return `(${f(r.x)}, ${f(r.y)}) ${f(r.w)}×${f(r.h)}`;
}

function fmtDelta(n: number): string {
  if (Math.abs(n) < 0.001) return "0";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2).replace(/\.00$/, "")}`;
}

function fmtCls(v: number | "unsupported" | null | undefined): string {
  if (v === null || v === undefined) return "—";
  if (v === "unsupported") return "n/a";
  return v.toFixed(4);
}

function renderShiftRows(shifts: ElementShift[], tol: number): string {
  return shifts
    .map((s) => {
      const cls = (n: number) => (Math.abs(n) > tol ? "num bad" : "num muted");
      return `<tr>
        <td class="mono key-cell">
          ${s.persistent ? '<span class="pill pill-anchor">anchor</span> ' : ""}${esc(s.key)}
          <div class="sub">${esc(s.selector)}</div>
        </td>
        <td class="num mono">${esc(fmtRect(s.before))} <span class="arrow">→</span> ${esc(fmtRect(s.after))}</td>
        <td class="${cls(s.dx)}">${fmtDelta(s.dx)}</td>
        <td class="${cls(s.dy)}">${fmtDelta(s.dy)}</td>
        <td class="${cls(s.dw)}">${fmtDelta(s.dw)}</td>
        <td class="${cls(s.dh)}">${fmtDelta(s.dh)}</td>
        <td class="num bad strong">${s.maxDelta.toFixed(2)} px</td>
      </tr>`;
    })
    .join("\n");
}

function renderStateCard(s: StateCompareResult, idx: number, shiftTol: number): string {
  const id = `state-${idx}`;
  const v = s.viewer ?? {};
  const statusCls = s.passed ? "pill-pass" : "pill-fail";
  const statusText = s.passed ? "PASS" : "FAIL";
  const maxD = s.layout ? `${s.layout.maxDeltaPx.toFixed(2)} px` : "—";
  const pxPct = s.pixel ? `${s.pixel.changedPct.toFixed(3)}%` : "—";
  const pxCnt = s.pixel ? `${s.pixel.changedPixels.toLocaleString()} px` : "";
  const clsText = s.layout ? `${fmtCls(s.layout.clsBase)} → ${fmtCls(s.layout.clsCurr)}` : "—";
  const hasImgs = Boolean(v.base && v.curr);
  const shiftedCount = s.layout?.shifted.length ?? 0;
  const addedCount = s.layout?.added.length ?? 0;
  const removedCount = s.layout?.removed.length ?? 0;
  const autoOpen = !s.passed && shiftedCount > 0 && shiftedCount <= 25 ? " open" : "";

  const links: string[] = [];
  if (s.files.diffPng) links.push(`<a href="./${esc(basename(s.files.diffPng))}" target="_blank">diff.png</a>`);
  if (s.files.stripPng) links.push(`<a href="./${esc(basename(s.files.stripPng))}" target="_blank">strip.png</a>`);

  const bbox = s.pixel?.bbox;
  const bboxText = bbox ? `bbox (${bbox.x}, ${bbox.y}) ${bbox.w}×${bbox.h}` : "no pixel diff";

  const viewerHtml = hasImgs
    ? `<div class="viewer" data-viewer="${id}" data-mode="sbs">
        <div class="viewer-bar">
          <div class="seg" role="tablist" aria-label="View mode">
            <button type="button" class="seg-btn" data-set-mode="sbs" aria-selected="true">Side-by-side</button>
            <button type="button" class="seg-btn" data-set-mode="slider" aria-selected="false">Drag-slider</button>
            <button type="button" class="seg-btn" data-set-mode="diff" aria-selected="false">Diff</button>
            <button type="button" class="seg-btn" data-set-mode="blink" aria-selected="false">Blink</button>
          </div>
          <div class="viewer-extra">
            <span class="blink-controls" hidden>
              <button type="button" class="mini-btn" data-blink-toggle>Pause</button>
              <button type="button" class="mini-btn" data-blink-flip>Flip</button>
              <span class="pill pill-neutral" data-blink-label>BEFORE</span>
            </span>
            <span class="muted mono small">${esc(bboxText)}</span>
            <span class="file-links">${links.join(" · ")}</span>
          </div>
        </div>

        <div class="pane pane-sbs">
          <figure><figcaption>Before ${s.pixel ? `(${s.pixel.baseSize.width}×${s.pixel.baseSize.height})` : ""}</figcaption><img loading="lazy" src="${esc(v.base)}" alt="Before ${esc(s.name)}"></figure>
          <figure><figcaption>After ${s.pixel ? `(${s.pixel.currSize.width}×${s.pixel.currSize.height})` : ""}</figcaption><img loading="lazy" src="${esc(v.curr)}" alt="After ${esc(s.name)}"></figure>
          ${v.diff ? `<figure><figcaption>Diff (${esc(pxPct)} · #ff3ec8)</figcaption><img loading="lazy" src="${esc(v.diff)}" alt="Diff ${esc(s.name)}"></figure>` : ""}
        </div>

        <div class="pane pane-slider" hidden>
          <div class="slider-stage" data-slider style="--pos:50%">
            <img class="slider-base" src="${esc(v.base)}" alt="Before ${esc(s.name)}" draggable="false">
            <img class="slider-curr" src="${esc(v.curr)}" alt="After ${esc(s.name)}" draggable="false">
            <div class="slider-line" aria-hidden="true"><span class="slider-knob">↔</span></div>
            <span class="slider-tag tag-left">BEFORE</span>
            <span class="slider-tag tag-right">AFTER</span>
            <input class="slider-range" type="range" min="0" max="100" step="0.2" value="50" aria-label="Before/after comparison slider">
          </div>
        </div>

        <div class="pane pane-diff" hidden>
          ${v.diff ? `<figure class="single"><figcaption>Diff — ${esc(pxCnt)} changed (${esc(pxPct)}), max Δch ${s.pixel?.maxChannelDelta ?? 0}</figcaption><img loading="lazy" src="${esc(v.diff)}" alt="Diff ${esc(s.name)}"></figure>` : '<p class="muted">No diff image.</p>'}
        </div>

        <div class="pane pane-blink" hidden>
          <div class="blink-stage">
            <img class="blink-base" src="${esc(v.base)}" alt="Before ${esc(s.name)}">
            <img class="blink-curr" src="${esc(v.curr)}" alt="After ${esc(s.name)}" hidden>
          </div>
        </div>

      </div>`
    : '<p class="muted pad">No matching PNG screenshots for this state.</p>';

  const layoutDetails = s.layout
    ? `<details class="details"${autoOpen}>
        <summary>
          <span>Layout anchors: <strong>${shiftedCount}</strong> shifted (${s.layout.persistentShiftedCount} persistent) · <strong>+${addedCount}</strong> added · <strong>−${removedCount}</strong> removed · ${s.layout.checked} checked</span>
        </summary>
        ${
          shiftedCount > 0
            ? `<div class="table-wrap"><table class="data-table">
                <thead><tr><th>Element / Anchor</th><th>Before → After (CSS px)</th><th class="num">Δx</th><th class="num">Δy</th><th class="num">Δw</th><th class="num">Δh</th><th class="num">Max Δ</th></tr></thead>
                <tbody>${renderShiftRows(s.layout.shifted, shiftTol)}</tbody>
              </table></div>`
            : '<p class="muted pad-sm">Zero elements shifted beyond tolerance.</p>'
        }
        ${
          addedCount > 0 || removedCount > 0
            ? `<div class="ar-grid">
                ${addedCount > 0 ? `<div><h4>Added (${addedCount})</h4><ul class="mono small">${s.layout.added.slice(0, 60).map((a) => `<li>${a.persistent ? '<span class="pill pill-anchor">anchor</span> ' : ""}+ ${esc(a.key)} <span class="muted">${esc(fmtRect(a.rect))}</span></li>`).join("")}</ul></div>` : ""}
                ${removedCount > 0 ? `<div><h4>Removed (${removedCount})</h4><ul class="mono small">${s.layout.removed.slice(0, 60).map((a) => `<li>${a.persistent ? '<span class="pill pill-anchor">anchor</span> ' : ""}− ${esc(a.key)} <span class="muted">${esc(fmtRect(a.rect))}</span></li>`).join("")}</ul></div>` : ""}
              </div>`
            : ""
        }
      </details>`
    : "";

  return `<section class="card" id="${id}" data-status="${s.passed ? "pass" : "fail"}" data-shifted="${s.shiftFailed ? "1" : "0"}" data-name="${esc(s.name.toLowerCase())}">
    <header class="card-head">
      <div class="card-title">
        <span class="pill ${statusCls}">${statusText}</span>
        <h2>${esc(s.name)}</h2>
        ${s.reasons.length ? `<span class="reasons">${esc(s.reasons.join(" · "))}</span>` : ""}
      </div>
      <div class="card-metrics num">
        <span><label>Max Δ</label> <strong class="${s.shiftFailed ? "bad" : ""}">${esc(maxD)}</strong></span>
        <span><label>CLS</label> <strong class="${s.clsFailed ? "bad" : ""}">${esc(clsText)}</strong></span>
        <span><label>Pixels</label> <strong class="${s.pixelFailed ? "bad" : ""}">${esc(pxPct)}</strong></span>
      </div>
    </header>
    ${viewerHtml}
    ${layoutDetails}
  </section>`;
}

export function renderCompareHtml(report: CompareReport): string {
  const { summary, thresholds } = report;
  const summaryRows = report.states
    .map((s, idx) => {
      const shifted = s.layout ? `${s.layout.persistentShiftedCount}/${s.layout.shifted.length}` : "—";
      const ar = s.layout ? `+${s.layout.added.length} / −${s.layout.removed.length}` : "—";
      const cls = s.layout ? `${fmtCls(s.layout.clsBase)} → ${fmtCls(s.layout.clsCurr)}` : "—";
      const maxD = s.layout ? `${s.layout.maxDeltaPx.toFixed(2)} px` : "—";
      const pct = s.pixel ? `${s.pixel.changedPct.toFixed(3)}%` : "—";
      const maxCh = s.pixel ? String(s.pixel.maxChannelDelta) : "—";
      return `<tr class="jump-row" data-jump="state-${idx}" data-status="${s.passed ? "pass" : "fail"}" data-shifted="${s.shiftFailed ? "1" : "0"}" data-name="${esc(s.name.toLowerCase())}">
        <td><a href="#state-${idx}" class="state-link">${esc(s.name)}</a></td>
        <td><span class="pill ${s.passed ? "pill-pass" : "pill-fail"}">${s.passed ? "PASS" : "FAIL"}</span></td>
        <td class="num ${s.shiftFailed ? "bad strong" : ""}">${esc(maxD)}</td>
        <td class="num">${esc(shifted)}</td>
        <td class="num muted">${esc(ar)}</td>
        <td class="num ${s.clsFailed ? "bad strong" : ""}">${esc(cls)}</td>
        <td class="num ${s.pixelFailed ? "bad strong" : ""}">${esc(pct)}</td>
        <td class="num muted">${esc(maxCh)}</td>
      </tr>`;
    })
    .join("\n");

  const cards = report.states
    .map((s, idx) => renderStateCard(s, idx, thresholds.shiftTolPx))
    .join("\n");

  const unmatched =
    summary.onlyInBase.length || summary.onlyInCurr.length
      ? `<div class="notice">
          ${summary.onlyInBase.length ? `<div><strong>Only in base (${summary.onlyInBase.length}):</strong> <span class="mono">${esc(summary.onlyInBase.join(", "))}</span></div>` : ""}
          ${summary.onlyInCurr.length ? `<div><strong>Only in curr (${summary.onlyInCurr.length}):</strong> <span class="mono">${esc(summary.onlyInCurr.join(", "))}</span></div>` : ""}
        </div>`
      : "";

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bleed UI Audit — ${summary.failed === 0 ? "PASS" : `${summary.failed} FAILED`}</title>
<style>
  :root, html[data-theme="dark"] {
    --bg: #18181a;
    --surface: #222225;
    --surface-2: #2c2c30;
    --border: #36363c;
    --text: #f2f2f4;
    --text-2: #a8a8b2;
    --brand: #e12631;
    --brand-soft: rgba(225, 38, 49, 0.16);
    --pass: #2bb673;
    --pass-soft: rgba(43, 182, 115, 0.16);
    --diff: #ff3ec8;
    --anchor: #d1a8ff;
    --anchor-soft: rgba(138, 56, 245, 0.18);
  }
  html[data-theme="light"] {
    --bg: #f4f4f6;
    --surface: #ffffff;
    --surface-2: #ececef;
    --border: #d8d8df;
    --text: #18181b;
    --text-2: #5a5a66;
    --brand: #d31b29;
    --brand-soft: rgba(211, 27, 41, 0.12);
    --pass: #147a49;
    --pass-soft: rgba(20, 122, 73, 0.12);
    --diff: #c81492;
    --anchor: #652ca8;
    --anchor-soft: rgba(138, 56, 245, 0.12);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
  }
  a { color: var(--brand); text-decoration: none; }
  a:hover { text-decoration: underline; }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; }
  .num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
  .muted { color: var(--text-2); }
  .small { font-size: 11px; }
  .strong { font-weight: 600; }
  .bad { color: var(--brand); }
  .wrap { max-width: 1600px; margin: 0 auto; padding: 20px 24px 64px; }
  .top {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--border); margin-bottom: 16px;
  }
  .top h1 { margin: 0; font-size: 18px; font-weight: 650; display: flex; align-items: center; gap: 10px; }
  .dot { width: 10px; height: 10px; border-radius: 3px; background: var(--brand); display: inline-block; }
  .meta { font-size: 11px; color: var(--text-2); margin-top: 4px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; }
  .kpi label { display: block; font-size: 11px; color: var(--text-2); }
  .kpi strong { font-size: 20px; font-variant-numeric: tabular-nums; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; }
  .seg { display: inline-flex; background: var(--surface-2); border: 1px solid var(--border); border-radius: 7px; padding: 2px; gap: 2px; }
  .seg-btn, .mini-btn, .theme-btn {
    appearance: none; border: 0; background: transparent; color: var(--text-2);
    font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 5px; cursor: pointer;
  }
  .seg-btn[aria-selected="true"], .seg-btn.active { background: var(--surface); color: var(--text); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,0.2); }
  .mini-btn, .theme-btn { background: var(--surface-2); border: 1px solid var(--border); color: var(--text); }
  .seg-btn:focus-visible, .mini-btn:focus-visible, .theme-btn:focus-visible, .search:focus-visible { outline: 2px solid var(--brand); outline-offset: 1px; }
  .search {
    background: var(--surface); border: 1px solid var(--border); color: var(--text);
    border-radius: 7px; padding: 5px 10px; font: inherit; font-size: 12px; min-width: 210px;
  }
  .pill { display: inline-block; font-size: 10px; font-weight: 650; letter-spacing: 0.03em; padding: 2px 7px; border-radius: 999px; vertical-align: middle; }
  .pill-pass { background: var(--pass-soft); color: var(--pass); }
  .pill-fail { background: var(--brand-soft); color: var(--brand); }
  .pill-anchor { background: var(--anchor-soft); color: var(--anchor); }
  .pill-neutral { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
  .table-wrap { overflow-x: auto; }
  .data-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .data-table th, .data-table td { padding: 7px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  .data-table th { color: var(--text-2); font-weight: 600; font-size: 11px; background: var(--surface-2); }
  .data-table th.num, .data-table td.num { text-align: right; }
  .summary-box { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; margin-bottom: 20px; }
  .jump-row { cursor: pointer; }
  .jump-row:hover { background: var(--surface-2); }
  .state-link { color: var(--text); font-weight: 600; }
  .notice { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--brand); border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; font-size: 12px; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 18px; overflow: hidden; }
  .card[data-status="fail"] { border-color: rgba(225, 38, 49, 0.55); }
  .card-head {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--surface-2);
  }
  .card-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .card-title h2 { margin: 0; font-size: 14px; font-weight: 650; }
  .reasons { font-size: 12px; color: var(--brand); }
  .card-metrics { display: flex; gap: 16px; font-size: 12px; }
  .card-metrics label { color: var(--text-2); font-size: 11px; margin-right: 4px; }
  .viewer-bar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--border);
  }
  .viewer-extra { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .file-links { font-size: 11px; }
  .pane { padding: 12px 16px; background: var(--bg); }
  .pane[hidden] { display: none !important; }
  .pane-sbs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  figure { margin: 0; }
  figcaption { font-size: 11px; color: var(--text-2); margin-bottom: 6px; font-variant-numeric: tabular-nums; }
  figure img, .blink-stage img { display: block; width: 100%; height: auto; border: 1px solid var(--border); border-radius: 6px; background: #111; }
  figure.single { max-width: 1280px; margin: 0 auto; }
  .slider-stage {
    position: relative; max-width: 1280px; margin: 0 auto; user-select: none;
    border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: #111;
  }
  .slider-base { display: block; width: 100%; height: auto; }
  .slider-curr {
    position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;
    clip-path: inset(0 0 0 var(--pos));
  }
  .slider-line {
    position: absolute; top: 0; bottom: 0; left: var(--pos); width: 2px;
    margin-left: -1px; background: var(--diff); pointer-events: none;
  }
  .slider-knob {
    position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
    width: 28px; height: 28px; border-radius: 50%; background: var(--diff); color: #111;
    display: grid; place-items: center; font-weight: 700; font-size: 13px;
    box-shadow: 0 2px 6px rgba(0,0,0,0.45);
  }
  .slider-tag {
    position: absolute; top: 8px; font-size: 10px; font-weight: 700; padding: 2px 6px;
    border-radius: 4px; background: rgba(0,0,0,0.7); color: #fff; pointer-events: none;
  }
  .tag-left { left: 8px; }
  .tag-right { right: 8px; }
  .slider-range {
    position: absolute; inset: 0; width: 100%; height: 100%; margin: 0;
    opacity: 0; cursor: ew-resize;
  }
  .blink-stage { max-width: 1280px; margin: 0 auto; }
  .blink-stage img[hidden] { display: none; }
  .details { border-top: 1px solid var(--border); }
  .details summary { padding: 10px 16px; cursor: pointer; font-size: 12px; color: var(--text-2); user-select: none; }
  .details summary:hover { color: var(--text); }
  .key-cell { max-width: 380px; word-break: break-word; }
  .sub { font-size: 10px; color: var(--text-2); }
  .arrow { color: var(--text-2); }
  .pad { padding: 16px; margin: 0; }
  .pad-sm { padding: 8px 16px 14px; margin: 0; font-size: 12px; }
  .ar-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; padding: 10px 16px 14px; }
  .ar-grid h4 { margin: 0 0 6px; font-size: 12px; }
  .ar-grid ul { margin: 0; padding-left: 16px; }
  @media (max-width: 960px) { .pane-sbs { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div>
      <h1><span class="dot"></span>Bleed — UI Shift &amp; Visual Diff Report</h1>
      <div class="meta mono">${esc(report.baseDir)} → ${esc(report.currDir)} · ${esc(report.timestamp)}</div>
      <div class="meta">Tolerances: shift ≤ ${thresholds.shiftTolPx} px · pixel ≤ ${thresholds.pixelTolPct}% (Δch &gt; ${thresholds.channelTol}) · CLS ≤ ${thresholds.clsTol}</div>
    </div>
    <button type="button" class="theme-btn" id="themeToggle">Toggle light/dark</button>
  </header>

  <div class="kpis">
    <div class="kpi"><label>Result</label><strong class="${report.passed ? "" : "bad"}">${report.passed ? "PASS" : "FAIL"}</strong></div>
    <div class="kpi"><label>States (pass / total)</label><strong>${summary.passed} / ${summary.total}</strong></div>
    <div class="kpi"><label>Shifted states</label><strong class="${summary.shiftedStates ? "bad" : ""}">${summary.shiftedStates}</strong></div>
    <div class="kpi"><label>Max Δpx</label><strong class="${summary.maxDeltaPx > thresholds.shiftTolPx ? "bad" : ""}">${summary.maxDeltaPx.toFixed(2)} px</strong></div>
    <div class="kpi"><label>Max pixels changed</label><strong class="${summary.maxChangedPct > thresholds.pixelTolPct ? "bad" : ""}">${summary.maxChangedPct.toFixed(3)}%</strong></div>
  </div>

  ${unmatched}

  <div class="toolbar">
    <div class="seg" id="filterBar">
      <button type="button" class="seg-btn active" data-filter="all">All (${summary.total})</button>
      <button type="button" class="seg-btn" data-filter="fail">Failed (${summary.failed})</button>
      <button type="button" class="seg-btn" data-filter="shifted">Shifted (${summary.shiftedStates})</button>
      <button type="button" class="seg-btn" data-filter="pass">Passed (${summary.passed})</button>
    </div>
    <input type="search" class="search" id="searchInput" placeholder="Filter states…" aria-label="Filter states">
  </div>

  <div class="summary-box">
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>State</th>
            <th>Status</th>
            <th class="num">Max Δpx</th>
            <th class="num">Shifted (anchor/all)</th>
            <th class="num">Added / Removed</th>
            <th class="num">CLS (base → curr)</th>
            <th class="num">% Changed</th>
            <th class="num">Max Δch</th>
          </tr>
        </thead>
        <tbody id="summaryBody">${summaryRows}</tbody>
      </table>
    </div>
  </div>

  <main id="cards">${cards}</main>
</div>

<script>
(() => {
  const root = document.documentElement;
  document.getElementById("themeToggle").addEventListener("click", () => {
    root.setAttribute("data-theme", root.getAttribute("data-theme") === "dark" ? "light" : "dark");
  });

  let filter = "all";
  let query = "";
  function applyFilter() {
    const match = (el) => {
      const st = el.getAttribute("data-status");
      const sh = el.getAttribute("data-shifted") === "1";
      const nm = el.getAttribute("data-name") || "";
      if (filter === "fail" && st !== "fail") return false;
      if (filter === "pass" && st !== "pass") return false;
      if (filter === "shifted" && !sh) return false;
      if (query && !nm.includes(query)) return false;
      return true;
    };
    document.querySelectorAll("#summaryBody tr, #cards .card").forEach((el) => {
      el.hidden = !match(el);
    });
  }
  document.querySelectorAll("#filterBar [data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      filter = btn.getAttribute("data-filter");
      document.querySelectorAll("#filterBar [data-filter]").forEach((b) => b.classList.toggle("active", b === btn));
      applyFilter();
    });
  });
  document.getElementById("searchInput").addEventListener("input", (e) => {
    query = e.target.value.trim().toLowerCase();
    applyFilter();
  });

  document.querySelectorAll(".jump-row").forEach((tr) => {
    tr.addEventListener("click", (e) => {
      if (e.target.closest("a")) return;
      const target = document.getElementById(tr.getAttribute("data-jump"));
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  const blinkTimers = new Map();
  document.querySelectorAll("[data-viewer]").forEach((viewer) => {
    const id = viewer.getAttribute("data-viewer");
    const blinkCtrls = viewer.querySelector(".blink-controls");
    const blinkLabel = viewer.querySelector("[data-blink-label]");
    const blinkToggle = viewer.querySelector("[data-blink-toggle]");
    const blinkFlip = viewer.querySelector("[data-blink-flip]");
    const baseImg = viewer.querySelector(".blink-base");
    const currImg = viewer.querySelector(".blink-curr");
    let showCurr = false;
    let paused = false;

    function renderBlink() {
      if (!baseImg || !currImg) return;
      baseImg.hidden = showCurr;
      currImg.hidden = !showCurr;
      if (blinkLabel) blinkLabel.textContent = showCurr ? "AFTER" : "BEFORE";
    }
    function stopBlink() {
      const t = blinkTimers.get(id);
      if (t) { clearInterval(t); blinkTimers.delete(id); }
    }
    function startBlink() {
      stopBlink();
      if (paused) return;
      blinkTimers.set(id, setInterval(() => { showCurr = !showCurr; renderBlink(); }, 500));
    }

    viewer.querySelectorAll("[data-set-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-set-mode");
        viewer.setAttribute("data-mode", mode);
        viewer.querySelectorAll("[data-set-mode]").forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
        viewer.querySelectorAll(".pane").forEach((p) => { p.hidden = !p.classList.contains("pane-" + mode); });
        if (blinkCtrls) blinkCtrls.hidden = mode !== "blink";
        if (mode === "blink") { renderBlink(); startBlink(); } else { stopBlink(); }
      });
    });

    if (blinkToggle) {
      blinkToggle.addEventListener("click", () => {
        paused = !paused;
        blinkToggle.textContent = paused ? "Play" : "Pause";
        if (paused) stopBlink(); else startBlink();
      });
    }
    if (blinkFlip) {
      blinkFlip.addEventListener("click", () => {
        showCurr = !showCurr;
        renderBlink();
      });
    }

    const slider = viewer.querySelector("[data-slider]");
    const range = viewer.querySelector(".slider-range");
    if (slider && range) {
      range.addEventListener("input", () => {
        slider.style.setProperty("--pos", range.value + "%");
      });
    }
  });
})();
</script>
</body>
</html>`;
}

function pad(s: string, w: number, right = false): string {
  if (s.length >= w) return s.slice(0, w);
  const sp = " ".repeat(w - s.length);
  return right ? sp + s : s + sp;
}

export function formatCompareTable(report: CompareReport): string {
  const lines: string[] = [];
  const nameW = Math.max(16, Math.min(34, ...report.states.map((s) => s.name.length + 1)));
  lines.push(
    `${pad("STATE", nameW)} ${pad("STATUS", 6)} ${pad("MAX Δpx", 9, true)} ${pad("SHIFTED", 8, true)} ${pad("CLS", 17, true)} ${pad("PX %", 9, true)} ${pad("ΔCH", 4, true)}`,
  );
  lines.push("-".repeat(nameW + 59));
  for (const s of report.states) {
    const maxD = s.layout ? `${s.layout.maxDeltaPx.toFixed(2)}` : "-";
    const sh = s.layout ? `${s.layout.persistentShiftedCount}/${s.layout.shifted.length}` : "-";
    const cls = s.layout ? `${fmtCls(s.layout.clsBase)}->${fmtCls(s.layout.clsCurr)}` : "-";
    const pct = s.pixel ? `${s.pixel.changedPct.toFixed(3)}%` : "-";
    const ch = s.pixel ? String(s.pixel.maxChannelDelta) : "-";
    lines.push(
      `${pad(s.name, nameW)} ${pad(s.passed ? "PASS" : "FAIL", 6)} ${pad(maxD, 9, true)} ${pad(sh, 8, true)} ${pad(cls, 17, true)} ${pad(pct, 9, true)} ${pad(ch, 4, true)}`,
    );
    if (s.layout && s.layout.shifted.length > 0) {
      for (const e of s.layout.shifted.slice(0, 5)) {
        lines.push(
          `  ↳ ${e.persistent ? "[anchor] " : ""}${e.key}: Δx=${fmtDelta(e.dx)} Δy=${fmtDelta(e.dy)} Δw=${fmtDelta(e.dw)} Δh=${fmtDelta(e.dh)} (max ${e.maxDelta.toFixed(2)}px)`,
        );
      }
      if (s.layout.shifted.length > 5) {
        lines.push(`  ↳ ... +${s.layout.shifted.length - 5} more shifted element(s)`);
      }
    }
  }
  if (report.summary.onlyInBase.length) {
    lines.push(`Only in base: ${report.summary.onlyInBase.join(", ")}`);
  }
  if (report.summary.onlyInCurr.length) {
    lines.push(`Only in curr: ${report.summary.onlyInCurr.join(", ")}`);
  }
  lines.push(
    `Result: ${report.passed ? "PASS" : "FAIL"} (${report.summary.passed}/${report.summary.total} passed, max Δ ${report.summary.maxDeltaPx.toFixed(2)}px, max px ${report.summary.maxChangedPct.toFixed(3)}%) -> ${report.outDir}/index.html`,
  );
  return lines.join("\n");
}

export function formatLintSummary(violations: LintViolation[], maxLines = 40): string {
  if (violations.length === 0) return "No lint violations.";
  const lines: string[] = [];
  for (const v of violations.slice(0, maxLines)) {
    const tag = v.severity === "error" ? "ERR " : "WARN";
    lines.push(`  [${tag}] ${pad(v.id, 21)} ${v.selector} — ${v.message}`);
  }
  if (violations.length > maxLines) {
    lines.push(`  ... +${violations.length - maxLines} more violation(s)`);
  }
  return lines.join("\n");
}