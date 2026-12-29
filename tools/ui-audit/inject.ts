// Browser-injected audit scripts (CLS observer, rAF counter, GPU error hooks,
// sub-pixel layout snapshotter, DOM craft/contrast/stray-blue linter, and
// focus-ring inspection helpers). All strings are plain ES2022 JS with zero deps.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  right: number;
  bottom: number;
}

export interface LayoutShiftSource {
  selector: string;
  label: string;
  prev: Rect;
  curr: Rect;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

export interface LayoutShiftEntry {
  phase: string;
  startTime: number;
  value: number;
  hadRecentInput: boolean;
  lastInputTime: number;
  sources: LayoutShiftSource[];
}

export interface ClsSummary {
  supported: boolean;
  cls: number | "unsupported";
  unexpectedSum: number;
  unexpectedCount: number;
  withInputSum: number;
  withInputCount: number;
  totalSum: number;
  byPhase: Record<string, { unexpected: number; withInput: number; count: number }>;
  entries: LayoutShiftEntry[];
}

export interface AnchorRecord {
  key: string;
  selector: string;
  tag: string;
  label: string;
  persistent: boolean;
  halfPxAligned: boolean;
  rect: Rect;
}

export interface FontRecord {
  family: string;
  weight: string;
  style: string;
  status: string;
}

export interface GpuInfo {
  kind: "webgpu" | "webgl2" | "cpu" | "unknown";
  adapter: string;
  vendor?: string;
  maxTex2D?: number | null;
  isFallback?: boolean;
  source: "app" | "probe";
}

export interface LayoutSnapshot {
  url: string;
  title: string;
  timestamp: string;
  viewport: { width: number; height: number; dpr: number };
  theme: string;
  appAttrs: {
    mode: string | null;
    ui: string | null;
    panels: string | null;
    ready: string | null;
    booting: boolean;
  };
  fonts: {
    loaded: FontRecord[];
    failed: FontRecord[];
    total: number;
  };
  gpu: GpuInfo;
  wasmMemoryBytes: number | null;
  cls: ClsSummary;
  gpuErrors: string[];
  elements: Record<string, AnchorRecord>;
  elementCount: number;
  persistentCount: number;
  nonHalfPxAnchors: string[];
}

export interface LintViolation {
  id:
    | "sibling-overlap"
    | "clipped-text"
    | "horizontal-overflow"
    | "offscreen-popover"
    | "broken-svg-icon"
    | "inspector-alignment"
    | "missing-tabular-nums"
    | "stray-accent-blue"
    | "stray-accent-purple"
    | "wcag-contrast"
    | "contrast-unverifiable"
    | "missing-aria-label"
    | "mouse-focus-ring"
    | "keyboard-focus-ring"
    | "runtime-hygiene";
  severity: "error" | "warn";
  selector: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface DomLintResult {
  violations: LintViolation[];
  counts: {
    errors: number;
    warnings: number;
    byId: Record<string, number>;
    elementsChecked: number;
  };
}

export interface LintScriptOptions {
  allowedChromeColors?: string[];
  strictNoAccentPurple?: boolean;
  maxViolationsPerRule?: number;
}

// Off-brand blue accent swatches disallowed in Bleed UI chrome.
export const DISALLOWED_BLUES: readonly string[] = [
  "#0d99ff",
  "#0c8ce9",
  "#0a6dc2",
  "#105cad",
  "#184591",
  "#7cc4f8",
  "#80caff",
  "#a8d7fa",
  "#394360",
  "#32394d",
  "#4a5878",
  "#536383",
  "#18a0fb",
  "#007be5",
  "#0099ff",
  "#e5f4ff",
  "#bde3ff",
  "#daebf7",
];

export const DISALLOWED_PURPLES: readonly string[] = [
  "#8a38f5",
  "#7a2ed6",
  "#652ca8",
  "#d1a8ff",
  "#d6b6fb",
  "#d9b8ff",
];

// Installed via Page.addScriptToEvaluateOnNewDocument BEFORE navigation.
export const INIT_OBSERVER_SCRIPT = `(() => {
  if (window.__bdAudit && window.__bdAudit.installed) return;

  const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
  const rectObj = (r) => {
    if (!r) return { x: 0, y: 0, w: 0, h: 0, right: 0, bottom: 0 };
    const x = r3(r.x ?? r.left ?? 0);
    const y = r3(r.y ?? r.top ?? 0);
    const w = r3(r.width ?? 0);
    const h = r3(r.height ?? 0);
    return { x, y, w, h, right: r3(x + w), bottom: r3(y + h) };
  };

  function buildStableSelector(node) {
    if (!node || node.nodeType !== 1) {
      if (node && node.parentElement) return buildStableSelector(node.parentElement) + " #text";
      return "<detached>";
    }
    const el = node;
    const anchor = el.getAttribute("data-anchor") || el.getAttribute("data-qa-anchor");
    if (anchor) return '[data-anchor="' + anchor + '"]';
    const tid = el.getAttribute("data-testid");
    if (tid) return '[data-testid="' + tid + '"]';
    if (el.id && !el.id.startsWith("__bd_audit")) return "#" + el.id;

    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 4) {
      const a = cur.getAttribute("data-anchor") || cur.getAttribute("data-qa-anchor");
      if (a) {
        parts.unshift('[data-anchor="' + a + '"]');
        break;
      }
      if (cur.id && !cur.id.startsWith("__bd_audit")) {
        parts.unshift("#" + cur.id);
        break;
      }
      let seg = cur.tagName.toLowerCase();
      const cls = typeof cur.className === "string"
        ? cur.className.trim().split(/\\s+/).filter(Boolean)
        : [];
      const bdCls = cls.filter((c) => c.startsWith("bd-"));
      const pick = (bdCls.length ? bdCls : cls).slice(0, 2);
      if (pick.length) seg += "." + pick.join(".");
      const side = cur.getAttribute("data-side");
      if (side) seg += '[data-side="' + side + '"]';
      const aria = cur.getAttribute("aria-label");
      if (depth === 0 && aria && aria.length <= 28) {
        seg += '[aria-label="' + aria.replace(/"/g, "'") + '"]';
      } else if (cur.parentElement) {
        const same = Array.from(cur.parentElement.children).filter(
          (c) => c.tagName === cur.tagName && c.className === cur.className
        );
        if (same.length > 1) {
          const ofType = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
          seg += ":nth-of-type(" + (ofType.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(seg);
      if (cur === document.body) break;
      cur = cur.parentElement;
      depth++;
    }
    const out = parts.join(" > ");
    return out.length > 140 ? out.slice(out.length - 140) : out;
  }

  function computeSessionCls(entries) {
    let maxWin = 0;
    let curVal = 0;
    let winStart = -Infinity;
    let prevTime = -Infinity;
    for (const e of entries) {
      if (e.hadRecentInput) continue;
      if (e.startTime - prevTime <= 1000 && e.startTime - winStart <= 5000) {
        curVal += e.value;
      } else {
        winStart = e.startTime;
        curVal = e.value;
      }
      prevTime = e.startTime;
      if (curVal > maxWin) maxWin = curVal;
    }
    return Math.round(maxWin * 1e6) / 1e6;
  }

  const rawRaf = window.requestAnimationFrame.bind(window);
  const state = {
    installed: true,
    supported: false,
    phase: "load",
    entries: [],
    gpuErrors: [],
    rafCalls: 0,
    rafExecuted: 0,
    lastRafTs: 0,
    rawRaf,
    buildStableSelector,
    rectObj,
    _gpu: null,
    _rafRec: null,
    setPhase(name) {
      state.phase = String(name || "default");
    },
    reset() {
      state.entries.length = 0;
    },
    resetRaf() {
      state.rafCalls = 0;
      state.rafExecuted = 0;
    },
    getCls() {
      let unexpectedSum = 0;
      let unexpectedCount = 0;
      let withInputSum = 0;
      let withInputCount = 0;
      const byPhase = {};
      for (const e of state.entries) {
        const bp = byPhase[e.phase] || (byPhase[e.phase] = { unexpected: 0, withInput: 0, count: 0 });
        bp.count++;
        if (e.hadRecentInput) {
          withInputSum += e.value;
          withInputCount++;
          bp.withInput = Math.round((bp.withInput + e.value) * 1e6) / 1e6;
        } else {
          unexpectedSum += e.value;
          unexpectedCount++;
          bp.unexpected = Math.round((bp.unexpected + e.value) * 1e6) / 1e6;
        }
      }
      return {
        supported: state.supported,
        cls: state.supported ? computeSessionCls(state.entries) : "unsupported",
        unexpectedSum: Math.round(unexpectedSum * 1e6) / 1e6,
        unexpectedCount,
        withInputSum: Math.round(withInputSum * 1e6) / 1e6,
        withInputCount,
        totalSum: Math.round((unexpectedSum + withInputSum) * 1e6) / 1e6,
        byPhase,
        entries: state.entries.slice(-500),
      };
    },
  };

  window.requestAnimationFrame = function (cb) {
    state.rafCalls++;
    return rawRaf(function (ts) {
      state.rafExecuted++;
      state.lastRafTs = ts;
      return cb(ts);
    });
  };

  try {
    const types = (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes) || [];
    if (types.includes("layout-shift")) {
      state.supported = true;
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const sources = [];
          for (const s of entry.sources || []) {
            const prev = rectObj(s.previousRect);
            const curr = rectObj(s.currentRect);
            const node = s.node;
            const label = node && node.textContent ? node.textContent.trim().replace(/\\s+/g, " ").slice(0, 28) : "";
            sources.push({
              selector: buildStableSelector(node),
              label,
              prev,
              curr,
              dx: r3(curr.x - prev.x),
              dy: r3(curr.y - prev.y),
              dw: r3(curr.w - prev.w),
              dh: r3(curr.h - prev.h),
            });
          }
          state.entries.push({
            phase: state.phase,
            startTime: r3(entry.startTime),
            value: Math.round(entry.value * 1e6) / 1e6,
            hadRecentInput: Boolean(entry.hadRecentInput),
            lastInputTime: r3(entry.lastInputTime),
            sources,
          });
        }
      });
      obs.observe({ type: "layout-shift", buffered: true });
      state._observer = obs;
    }
  } catch {
    state.supported = false;
  }

  window.addEventListener("webglcontextlost", (ev) => {
    state.gpuErrors.push("webglcontextlost on " + buildStableSelector(ev.target));
  }, true);

  try {
    if (navigator.gpu && typeof navigator.gpu.requestAdapter === "function") {
      const origReqAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
      navigator.gpu.requestAdapter = async function (...args) {
        const adapter = await origReqAdapter(...args);
        if (adapter && typeof adapter.requestDevice === "function" && !adapter.__bdAuditWrapped) {
          adapter.__bdAuditWrapped = true;
          const origReqDev = adapter.requestDevice.bind(adapter);
          adapter.requestDevice = async function (...dArgs) {
            const dev = await origReqDev(...dArgs);
            if (dev && !dev.__bdAuditWrapped) {
              dev.__bdAuditWrapped = true;
              try {
                dev.addEventListener("uncapturederror", (e) => {
                  const msg = e && e.error ? (e.error.message || String(e.error)) : "unknown";
                  state.gpuErrors.push("WebGPU uncapturederror: " + msg);
                });
                if (dev.lost && typeof dev.lost.then === "function") {
                  dev.lost.then((info) => {
                    if (info && info.reason !== "destroyed") {
                      state.gpuErrors.push("WebGPU device.lost (" + (info.reason || "unknown") + "): " + (info.message || ""));
                    }
                  }).catch(() => {});
                }
              } catch {
                // ignore
              }
            }
            return dev;
          };
        }
        return adapter;
      };
    }
  } catch {
    // ignore read-only navigator.gpu
  }

  window.__bdAudit = state;
})();`;

export const FREEZE_MOTION_SCRIPT = `(() => {
  let el = document.getElementById("__bd-audit-freeze");
  if (!el) {
    el = document.createElement("style");
    el.id = "__bd-audit-freeze";
    el.textContent = "*, *::before, *::after { caret-color: transparent !important; animation-play-state: paused !important; transition-duration: 0s !important; transition-delay: 0s !important; scroll-behavior: auto !important; }";
    (document.head || document.documentElement).appendChild(el);
  }
  return true;
})()`;

export const UNFREEZE_MOTION_SCRIPT = `(() => {
  document.getElementById("__bd-audit-freeze")?.remove();
  return true;
})()`;

export const WAIT_TWO_RAFS_SCRIPT = `new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  const t = setTimeout(() => finish(false), document.hidden ? 100 : 1500);
  const raf = (window.__bdAudit && window.__bdAudit.rawRaf) || window.requestAnimationFrame.bind(window);
  raf(() => raf(() => finish(true)));
})`;

export const SNAPSHOT_LAYOUT_SCRIPT = `(async () => {
  const audit = window.__bdAudit;
  const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
  const rectObj = (r) => {
    const x = r3(r.left);
    const y = r3(r.top);
    const w = r3(r.width);
    const h = r3(r.height);
    return { x, y, w, h, right: r3(r.right), bottom: r3(r.bottom) };
  };
  const isHalfPx = (v) => Math.abs(v * 2 - Math.round(v * 2)) < 0.015;

  const buildSel = (audit && audit.buildStableSelector) || ((el) => el.tagName.toLowerCase());

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id && el.id.startsWith("__bd_audit")) return false;
    if (el.closest('.bd-belt-row[data-active="false"], [data-state="closed"], [hidden], [inert], template')) {
      return false;
    }
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
      if (parseFloat(cs.opacity) === 0 && !cur.matches('[data-reveal="hover"], .bd-layer-actions')) return false;
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  const ANCHOR_SELECTOR = [
    "[data-anchor]",
    "[data-qa-anchor]",
    ".bd-rail",
    ".bd-rail-head",
    ".bd-rail-nav",
    ".bd-rail-foot",
    ".bd-dock",
    ".bd-left",
    ".bd-right",
    ".bd-stage",
    ".bd-belt",
    ".bd-belt-tools",
    ".bd-belt-modes",
    ".bd-modes",
    ".bd-topbar",
    ".bd-file-head",
    ".bd-panel-head",
    ".bd-tabs",
    ".bd-tabrow",
    ".bd-sec-head",
    ".bd-section-head",
    ".bd-inspector",
    ".bd-zoom",
    ".bd-help",
    ".bd-minibar",
    ".bd-field",
    ".bd-layer",
    "button",
    "input",
  ].join(",");

  const PERSISTENT_SELECTOR = [
    "[data-anchor]",
    "[data-qa-anchor]",
    ".bd-rail",
    ".bd-rail-head",
    ".bd-rail-nav",
    ".bd-rail-foot",
    ".bd-rail-item",
    ".bd-dock",
    ".bd-left",
    ".bd-right",
    ".bd-stage",
    ".bd-belt",
    ".bd-belt-tools",
    ".bd-belt-modes",
    ".bd-modes",
    ".bd-mode",
    ".bd-topbar",
    ".bd-file-head",
    ".bd-tabs",
    ".bd-tabrow",
    ".bd-tab",
    ".bd-zoom",
    ".bd-help",
    ".bd-minibar",
  ].join(",");

  const SHELL_SINGLETONS = [
    [".bd-rail", "shell:rail"],
    [".bd-rail-head", "shell:rail-head"],
    [".bd-rail-nav", "shell:rail-nav"],
    [".bd-rail-foot", "shell:rail-foot"],
    ['.bd-dock[data-side="left"]', "shell:dock-left"],
    ['.bd-dock[data-side="right"]', "shell:dock-right"],
    [".bd-left", "shell:left-panel"],
    [".bd-right", "shell:right-panel"],
    [".bd-stage", "shell:stage"],
    [".bd-belt", "shell:belt"],
    [".bd-belt-tools", "shell:belt-tools"],
    [".bd-belt-modes", "shell:belt-modes"],
    [".bd-modes", "shell:modes"],
    [".bd-topbar", "shell:topbar"],
    [".bd-file-head", "shell:file-head"],
    [".bd-tabrow", "shell:tabrow"],
    [".bd-tabs", "shell:tabs"],
    [".bd-inspector", "shell:inspector"],
    [".bd-zoom", "shell:zoom"],
    [".bd-help", "shell:help"],
    ['.bd-minibar[data-side="left"]', "shell:minibar-left"],
    ['.bd-minibar[data-side="right"]', "shell:minibar-right"],
  ];

  function shortLabel(el) {
    const aria = el.getAttribute("aria-label") || el.getAttribute("data-label") || el.getAttribute("title") || "";
    if (aria.trim()) return aria.trim().replace(/\\s+/g, " ").slice(0, 40);
    if (el.tagName === "INPUT") {
      return (el.getAttribute("name") || el.getAttribute("placeholder") || el.getAttribute("type") || "input").slice(0, 40);
    }
    const txt = (el.textContent || "").trim().replace(/\\s+/g, " ");
    return txt.slice(0, 40);
  }

  function baseKey(el) {
    const da = el.getAttribute("data-anchor") || el.getAttribute("data-qa-anchor");
    if (da) return "anchor:" + da;
    if (el.id && !el.id.startsWith("__bd_audit")) return "id:" + el.id;
    for (const [sel, name] of SHELL_SINGLETONS) {
      if (el.matches(sel)) return name;
    }
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === "string"
      ? el.className.trim().split(/\\s+/).filter((c) => c.startsWith("bd-"))
      : [];
    const primary = cls[0] ? "." + cls[0] : "";
    const side = el.getAttribute("data-side") ? "[" + el.getAttribute("data-side") + "]" : "";
    const scopeEl = el.parentElement ? el.parentElement.closest("[data-anchor], [data-qa-anchor], .bd-rail, .bd-topbar, .bd-tabrow, .bd-file-head, .bd-belt, .bd-section, .bd-popover, .bd-dialog, .bd-menu, .bd-dock") : null;
    let scope = "";
    if (scopeEl) {
      const sa = scopeEl.getAttribute("data-anchor") || scopeEl.getAttribute("data-qa-anchor");
      if (sa) scope = sa + "/";
      else {
        const sc = typeof scopeEl.className === "string"
          ? scopeEl.className.trim().split(/\\s+/).find((c) => c.startsWith("bd-")) || ""
          : "";
        const ss = scopeEl.getAttribute("data-side");
        scope = (sc ? sc + (ss ? ":" + ss : "") : scopeEl.tagName.toLowerCase()) + "/";
      }
    }
    const lbl = shortLabel(el);
    return scope + tag + primary + side + (lbl ? "(" + lbl + ")" : "");
  }

  const seen = new Map();
  const elements = {};
  const nonHalfPxAnchors = [];
  let persistentCount = 0;

  const nodes = document.querySelectorAll(ANCHOR_SELECTOR);
  for (const el of nodes) {
    if (el.tagName === "INPUT" && el.getAttribute("type") === "hidden") continue;
    if (!isVisible(el)) continue;
    const bk = baseKey(el);
    const n = (seen.get(bk) || 0) + 1;
    seen.set(bk, n);
    const key = n === 1 ? bk : bk + "#" + n;
    const rect = rectObj(el.getBoundingClientRect());
    const persistent = el.matches(PERSISTENT_SELECTOR);
    const halfPxAligned = isHalfPx(rect.x) && isHalfPx(rect.y) && isHalfPx(rect.w) && isHalfPx(rect.h);
    if (persistent) {
      persistentCount++;
      if (!halfPxAligned) nonHalfPxAnchors.push(key);
    }
    elements[key] = {
      key,
      selector: buildSel(el),
      tag: el.tagName.toLowerCase(),
      label: shortLabel(el),
      persistent,
      halfPxAligned,
      rect,
    };
  }

  const loadedFonts = [];
  const failedFonts = [];
  let totalFonts = 0;
  const fontSeen = new Set();
  if (document.fonts) {
    for (const f of document.fonts) {
      totalFonts++;
      const fk = f.family + "|" + f.weight + "|" + f.style + "|" + f.status;
      if (fontSeen.has(fk)) continue;
      fontSeen.add(fk);
      const rec = {
        family: f.family.replace(/^["']|["']$/g, ""),
        weight: String(f.weight),
        style: String(f.style),
        status: String(f.status),
      };
      if (f.status === "loaded") loadedFonts.push(rec);
      else if (f.status === "error") failedFonts.push(rec);
    }
  }

  const hook = window.__bdDebug || window.__BD_QA__ || null;
  let gpu = null;
  try {
    if (hook && typeof hook.backend === "function") {
      const b = await hook.backend();
      if (b && typeof b === "object") {
        gpu = {
          kind: b.kind || b.backend || "unknown",
          adapter: String(b.adapter || b.renderer || ""),
          vendor: b.vendor ? String(b.vendor) : undefined,
          maxTex2D: typeof b.maxTex2D === "number" ? b.maxTex2D : null,
          isFallback: Boolean(b.isFallback),
          source: "app",
        };
      } else if (typeof b === "string") {
        gpu = { kind: b, adapter: b, source: "app" };
      }
    }
  } catch {
    // ignore
  }
  if (!gpu) {
    const attrBackend =
      document.documentElement.getAttribute("data-gpu") ||
      document.querySelector("[data-gpu-backend]")?.getAttribute("data-gpu-backend");
    if (attrBackend) {
      gpu = { kind: attrBackend, adapter: attrBackend, source: "app" };
    }
  }
  if (!gpu && audit && audit._gpu) {
    gpu = audit._gpu;
  }
  if (!gpu) {
    gpu = { kind: "unknown", adapter: "", source: "probe" };
    try {
      if (navigator.gpu && typeof navigator.gpu.requestAdapter === "function") {
        const ad = await navigator.gpu.requestAdapter();
        if (ad) {
          const info = ad.info || {};
          gpu = {
            kind: "webgpu",
            adapter: [info.vendor, info.architecture, info.device || info.description].filter(Boolean).join("/") || "webgpu",
            vendor: info.vendor || undefined,
            maxTex2D: ad.limits ? ad.limits.maxTextureDimension2D : null,
            isFallback: Boolean(info.isFallbackAdapter ?? ad.isFallbackAdapter),
            source: "probe",
          };
        }
      }
    } catch {
      // ignore
    }
    if (gpu.kind === "unknown") {
      try {
        const c = document.createElement("canvas");
        const gl = c.getContext("webgl2");
        if (gl) {
          const dbg = gl.getExtension("WEBGL_debug_renderer_info");
          const renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
          const vendor = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR));
          const maxTex2D = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || null;
          gl.getExtension("WEBGL_lose_context")?.loseContext();
          gpu = { kind: "webgl2", adapter: renderer, vendor, maxTex2D, source: "probe" };
        } else {
          gpu = { kind: "cpu", adapter: "none", source: "probe" };
        }
      } catch {
        gpu = { kind: "unknown", adapter: "probe-failed", source: "probe" };
      }
    }
    if (audit) audit._gpu = gpu;
  }

  let wasmMemoryBytes = null;
  try {
    if (hook && typeof hook.wasmMemoryBytes === "function") {
      wasmMemoryBytes = Number(hook.wasmMemoryBytes());
    } else if (hook && hook.memory && hook.memory.buffer) {
      wasmMemoryBytes = hook.memory.buffer.byteLength;
    }
  } catch {
    wasmMemoryBytes = null;
  }

  // Flush any pending layout-shift records before reading CLS.
  if (audit && audit._observer && typeof audit._observer.takeRecords === "function") {
    try {
      const pending = audit._observer.takeRecords();
      for (const entry of pending) {
        const sources = (entry.sources || []).map((s) => {
          const prev = audit.rectObj(s.previousRect);
          const curr = audit.rectObj(s.currentRect);
          return {
            selector: buildSel(s.node),
            label: s.node && s.node.textContent ? s.node.textContent.trim().slice(0, 28) : "",
            prev,
            curr,
            dx: r3(curr.x - prev.x),
            dy: r3(curr.y - prev.y),
            dw: r3(curr.w - prev.w),
            dh: r3(curr.h - prev.h),
          };
        });
        audit.entries.push({
          phase: audit.phase,
          startTime: r3(entry.startTime),
          value: Math.round(entry.value * 1e6) / 1e6,
          hadRecentInput: Boolean(entry.hadRecentInput),
          lastInputTime: r3(entry.lastInputTime),
          sources,
        });
      }
    } catch {
      // ignore
    }
  }

  const app = document.querySelector(".bd-app");
  const cls = audit
    ? audit.getCls()
    : {
        supported: false,
        cls: "unsupported",
        unexpectedSum: 0,
        unexpectedCount: 0,
        withInputSum: 0,
        withInputCount: 0,
        totalSum: 0,
        byPhase: {},
        entries: [],
      };

  return {
    url: location.href,
    title: document.title,
    timestamp: new Date().toISOString(),
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
    theme: document.documentElement.getAttribute("data-theme") || "unknown",
    appAttrs: {
      mode: app ? app.getAttribute("data-mode") : null,
      ui: app ? app.getAttribute("data-ui") : null,
      panels: app ? app.getAttribute("data-panels") : null,
      ready: (app && app.getAttribute("data-ready")) || document.documentElement.getAttribute("data-ready") || document.body?.getAttribute("data-ready") || null,
      booting: Boolean(app && app.hasAttribute("data-booting")),
    },
    fonts: { loaded: loadedFonts, failed: failedFonts, total: totalFonts },
    gpu,
    wasmMemoryBytes,
    cls,
    gpuErrors: audit ? audit.gpuErrors.slice() : [],
    elements,
    elementCount: Object.keys(elements).length,
    persistentCount,
    nonHalfPxAnchors,
  };
})()`;

export function buildLintScript(opts: LintScriptOptions = {}): string {
  const cfg = {
    disallowedBlues: DISALLOWED_BLUES,
    disallowedPurples: opts.strictNoAccentPurple ? DISALLOWED_PURPLES : [],
    allowedColors: (opts.allowedChromeColors ?? []).map((c) => c.toLowerCase()),
    maxPerRule: opts.maxViolationsPerRule ?? 60,
  };

  return `(() => {
  const CFG = ${JSON.stringify(cfg)};
  const violations = [];
  const byId = {};
  let errors = 0;
  let warnings = 0;

  const buildSel = (window.__bdAudit && window.__bdAudit.buildStableSelector) || ((el) => {
    if (!el || el.nodeType !== 1) return "<node>";
    if (el.id) return "#" + el.id;
    const c = typeof el.className === "string" ? el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "";
    return el.tagName.toLowerCase() + (c ? "." + c : "");
  });

  function push(id, severity, elOrSel, message, detail) {
    byId[id] = (byId[id] || 0) + 1;
    if (severity === "error") errors++;
    else warnings++;
    if (byId[id] > CFG.maxPerRule) return;
    const selector = typeof elOrSel === "string" ? elOrSel : buildSel(elOrSel);
    violations.push(detail ? { id, severity, selector, message, detail } : { id, severity, selector, message });
  }

  function hexToRgb(hex) {
    const h = hex.replace(/^#/, "");
    if (h.length === 3) {
      return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
    }
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }

  function rgbToHex(r, g, b) {
    const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
    return "#" + h(r) + h(g) + h(b);
  }

  const disallowedBlueRgb = CFG.disallowedBlues.map((h) => ({ hex: h, rgb: hexToRgb(h) }));
  const disallowedPurpleRgb = CFG.disallowedPurples.map((h) => ({ hex: h, rgb: hexToRgb(h) }));
  const allowedSet = new Set(CFG.allowedColors);

  let colorCtx = null;
  const colorCache = new Map();

  function parseChannel(tok, max) {
    const s = tok.trim();
    if (s === "none") return 0;
    if (s.endsWith("%")) return (parseFloat(s) / 100) * max;
    return parseFloat(s);
  }

  function parseColor(str) {
    if (!str) return null;
    const s = str.trim().toLowerCase();
    if (!s || s === "none" || s === "auto" || s === "transparent" || s === "currentcolor" || s.startsWith("url(")) {
      return null;
    }
    if (colorCache.has(s)) return colorCache.get(s);
    let res = null;
    const rgbM = s.match(/^rgba?\\(([^)]+)\\)$/);
    if (rgbM) {
      const inner = rgbM[1].split("/").join(" ").split(",").join(" ").trim().split(/\\s+/);
      if (inner.length >= 3) {
        const r = Math.max(0, Math.min(255, parseChannel(inner[0], 255)));
        const g = Math.max(0, Math.min(255, parseChannel(inner[1], 255)));
        const b = Math.max(0, Math.min(255, parseChannel(inner[2], 255)));
        const a = inner.length >= 4 ? Math.max(0, Math.min(1, parseChannel(inner[3], 1))) : 1;
        if (Number.isFinite(r + g + b + a)) res = { r, g, b, a };
      }
    } else if (s.startsWith("color(srgb ")) {
      const inner = s.slice(11, -1).split("/").join(" ").trim().split(/\\s+/);
      if (inner.length >= 3) {
        const r = Math.max(0, Math.min(255, parseChannel(inner[0], 1) * 255));
        const g = Math.max(0, Math.min(255, parseChannel(inner[1], 1) * 255));
        const b = Math.max(0, Math.min(255, parseChannel(inner[2], 1) * 255));
        const a = inner.length >= 4 ? Math.max(0, Math.min(1, parseChannel(inner[3], 1))) : 1;
        if (Number.isFinite(r + g + b + a)) res = { r, g, b, a };
      }
    } else if (s.startsWith("#") && (s.length === 4 || s.length === 7 || s.length === 9)) {
      const [r, g, b] = hexToRgb(s);
      const a = s.length === 9 ? parseInt(s.slice(7, 9), 16) / 255 : 1;
      res = { r, g, b, a };
    } else if (/^(color|oklch|oklab|lab|lch|hsl|hsla|hwb)\\(/.test(s)) {
      try {
        if (!colorCtx) {
          const c = document.createElement("canvas");
          c.width = 1;
          c.height = 1;
          colorCtx = c.getContext("2d", { willReadFrequently: true });
        }
        if (colorCtx) {
          colorCtx.clearRect(0, 0, 1, 1);
          colorCtx.fillStyle = "rgba(0,0,0,0)";
          colorCtx.fillStyle = s;
          colorCtx.fillRect(0, 0, 1, 1);
          const d = colorCtx.getImageData(0, 0, 1, 1).data;
          res = { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
        }
      } catch {
        res = null;
      }
    }
    if (colorCache.size < 4096) colorCache.set(s, res);
    return res;
  }

  function extractShadowColors(boxShadow) {
    if (!boxShadow || boxShadow === "none") return [];
    const matches = boxShadow.match(/(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\\([^)]+\\)|#[0-9a-fA-F]{3,8}\\b/g);
    return matches || [];
  }

  function rgbToHsl(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    const d = max - min;
    if (d < 1e-6) return { h: 0, s: 0, l };
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = 0;
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    return { h: h * 60, s, l };
  }

  function rgbDist(c, rgb) {
    const dr = c.r - rgb[0];
    const dg = c.g - rgb[1];
    const db = c.b - rgb[2];
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }

  function relLum(c) {
    const f = (v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }

  function contrastRatio(fg, bg) {
    const l1 = relLum(fg);
    const l2 = relLum(bg);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function blendOver(top, bot) {
    const a = top.a + bot.a * (1 - top.a);
    if (a <= 1e-6) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (top.r * top.a + bot.r * bot.a * (1 - top.a)) / a,
      g: (top.g * top.a + bot.g * bot.a * (1 - top.a)) / a,
      b: (top.b * top.a + bot.b * bot.a * (1 - top.a)) / a,
      a,
    };
  }

  const visCache = new WeakMap();
  function isVisible(el, allowZeroSize = false) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "link" || tag === "meta" || tag === "title" || tag === "template" || tag === "head" || tag === "defs" || tag === "symbol") {
      return false;
    }
    if (el.id && el.id.startsWith("__bd_audit")) return false;
    if (el.closest('.bd-belt-row[data-active="false"], [data-state="closed"], [hidden], [inert], template, .bd-sr, defs, symbol')) {
      return false;
    }
    if (!allowZeroSize && visCache.has(el)) return visCache.get(el);
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") {
        if (!allowZeroSize) visCache.set(el, false);
        return false;
      }
      if (parseFloat(cs.opacity) === 0) {
        if (!allowZeroSize) visCache.set(el, false);
        return false;
      }
      cur = cur.parentElement;
    }
    if (allowZeroSize) return true;
    const r = el.getBoundingClientRect();
    const ok = r.width > 0 && r.height > 0;
    visCache.set(el, ok);
    return ok;
  }

  const SWATCH_EXEMPT = [
    "canvas",
    "img",
    "video",
    "[data-swatch]",
    "[data-qa-user-swatch]",
    ".bd-swatch",
    ".bd-paint-swatch",
    ".bd-peer",
    ".bd-avatar",
    ".bd-follow-frame",
    ".bd-picker-area",
    ".bd-picker-dot",
    ".bd-picker-tracks",
    ".bd-stop",
    ".bd-fgbg",
    '[data-ch="b"]',
    ".bd-histogram",
    ".bd-curves",
    ".bd-thumb",
    ".bd-layer-thumb",
    ".bd-export-preview",
  ].join(",");

  const INTERACTIVE_SEL = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="radio"], [role="checkbox"], [role="switch"], [tabindex]:not([tabindex="-1"])';
  const OVERLAP_EXEMPT = "[data-qa-allow-overlap], .bd-avatars, .bd-fgbg, .bd-belt-tools, .bd-modes-thumb, .bd-seg-thumb, .bd-sr, .bd-resizer, svg";

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const theme = document.documentElement.getAttribute("data-theme");
  const defaultRootBg = theme === "dark" ? { r: 30, g: 30, b: 30, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

  // 1. Root horizontal overflow
  if (document.documentElement.scrollWidth > vw + 0.5) {
    push(
      "horizontal-overflow",
      "error",
      "html",
      "Document overflows horizontally (" + document.documentElement.scrollWidth + "px > " + vw + "px)",
      { scrollWidth: document.documentElement.scrollWidth, innerWidth: vw },
    );
  }

  // 2. Chrome container horizontal overflow
  const scrollContainers = document.querySelectorAll(
    ".bd-rail, .bd-dock, .bd-left, .bd-right, .bd-inspector, .bd-section, .bd-panel-head, .bd-topbar, .bd-tabrow, .bd-belt, .bd-popover, .bd-dialog, .bd-menu, aside, nav, header, section"
  );
  for (const el of scrollContainers) {
    if (!isVisible(el)) continue;
    if (el.matches("[data-qa-scroll-x], .bd-codetabs, .bd-code, .bd-tree, .bd-pages-list") || el.closest("[data-qa-scroll-x], .bd-code")) continue;
    const cs = getComputedStyle(el);
    if (cs.overflowX === "visible") continue;
    if (el.scrollWidth > el.clientWidth + 0.5 && el.clientWidth > 0) {
      push(
        "horizontal-overflow",
        "error",
        el,
        "Container has horizontal overflow (" + el.scrollWidth + "px > " + el.clientWidth + "px, overflow-x: " + cs.overflowX + ")",
        { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflowX: cs.overflowX },
      );
    }
  }

  // 3. Off-screen popovers / menus / dialogs
  const popovers = document.querySelectorAll(
    '[role="dialog"], [role="menu"], [role="listbox"], [popover], [data-qa-popover], .bd-popover, .bd-menu, .bd-dialog, .bd-quick'
  );
  for (const el of popovers) {
    if (el.closest(".bd-ds")) continue;
    if (el.hasAttribute("popover")) {
      try {
        if (!el.matches(":popover-open")) continue;
      } catch {
        // fallback to isVisible
      }
    }
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.left < 3.5 || r.top < 3.5 || r.right > vw - 3.5 || r.bottom > vh - 3.5) {
      push(
        "offscreen-popover",
        "error",
        el,
        "Overlay clips past viewport 4px safe margin ([" + Math.round(r.left) + "," + Math.round(r.top) + ".." + Math.round(r.right) + "," + Math.round(r.bottom) + "] in " + vw + "x" + vh + ")",
        { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), vw, vh },
      );
    }
  }

  // 4. Broken or 0x0 SVG icons and <use href="#...">
  const svgs = document.querySelectorAll("svg");
  for (const svg of svgs) {
    // Skip hidden inline sprite sheet containers containing <symbol> definitions.
    const hasSymbols = svg.querySelector("symbol") !== null;
    const cs = getComputedStyle(svg);
    if (hasSymbols && (cs.display === "none" || cs.visibility === "hidden" || (svg.getBoundingClientRect().width <= 1 && svg.getBoundingClientRect().height <= 1))) {
      continue;
    }
    if (!isVisible(svg, true)) continue;
    const r = svg.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) {
      push(
        "broken-svg-icon",
        "error",
        svg,
        "Visible <svg> is collapsed (" + r.width.toFixed(1) + "x" + r.height.toFixed(1) + "px)",
        { width: r.width, height: r.height },
      );
      continue;
    }
    const uses = svg.querySelectorAll("use");
    for (const u of uses) {
      const href = u.getAttribute("href") || u.getAttribute("xlink:href") || "";
      if (!href) {
        push("broken-svg-icon", "error", svg, "<use> has empty href");
        continue;
      }
      if (href.startsWith("#")) {
        const id = href.slice(1);
        const target = document.getElementById(id);
        if (!target) {
          push("broken-svg-icon", "error", svg, '<use href="' + href + '"> target <symbol> does not exist in DOM', { href });
        } else if (target.children.length === 0 && !/^(path|circle|rect|line|polygon|polyline|ellipse)$/i.test(target.tagName)) {
          push("broken-svg-icon", "error", svg, '<use href="' + href + '"> target has empty geometry', { href });
        } else {
          const vb = target.getAttribute("viewBox");
          if (!vb) {
            try {
              const bb = target.getBBox();
              if (bb.width === 0 && bb.height === 0 && target.children.length === 0) {
                push("broken-svg-icon", "error", svg, '<use href="' + href + '"> target has 0x0 bbox', { href });
              }
            } catch {
              // getBBox throws on display:none sprite in some engines; children.length > 0 already verified
            }
          }
        }
      }
    }
  }

  // 5. Overlapping sibling interactive controls
  const checkedParents = new Set();
  const interactives = document.querySelectorAll(INTERACTIVE_SEL);
  for (const el of interactives) {
    const p = el.parentElement;
    if (!p || checkedParents.has(p)) continue;
    checkedParents.add(p);
    if (p.closest(OVERLAP_EXEMPT)) continue;
    if (!isVisible(p)) continue;
    const kids = [];
    for (const c of p.children) {
      if (!c.matches(INTERACTIVE_SEL)) continue;
      if (c.matches(OVERLAP_EXEMPT)) continue;
      if (!isVisible(c)) continue;
      const cs = getComputedStyle(c);
      if (cs.position === "absolute" || cs.position === "fixed") continue;
      kids.push({ el: c, r: c.getBoundingClientRect() });
    }
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i].r;
        const b = kids[j].r;
        const ow = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oh = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ow > 1 && oh > 1) {
          push(
            "sibling-overlap",
            "error",
            kids[i].el,
            "Overlaps sibling " + buildSel(kids[j].el) + " by " + ow.toFixed(1) + "x" + oh.toFixed(1) + "px",
            { other: buildSel(kids[j].el), overlapW: +ow.toFixed(2), overlapH: +oh.toFixed(2) },
          );
        }
      }
    }
  }

  // 6. Inspector row column & baseline alignment
  const rightPanels = document.querySelectorAll('.bd-inspector, [data-qa-anchor="right-panel"], [data-anchor="right-panel"], .bd-right');
  const seenPanels = new Set();
  for (const panel of rightPanels) {
    if (!isVisible(panel)) continue;
    if (panel.matches(".bd-right") && panel.querySelector(".bd-inspector")) continue;
    if (seenPanels.has(panel)) continue;
    seenPanels.add(panel);

    const colGroups = new Map();
    const rows = panel.querySelectorAll(".bd-row, [data-qa-row]");
    for (const row of rows) {
      if (!isVisible(row)) continue;
      const colsAttr = row.getAttribute("data-cols") || "default";
      if (colsAttr === "align" || colsAttr === "full") continue;
      const fields = Array.from(row.children).filter(
        (c) => isVisible(c) && (c.matches(".bd-field, input, select, .bd-select, [data-qa-col]"))
      );
      if (fields.length >= 2 && (colsAttr === "default" || colsAttr === "4" || colsAttr === "export" || row.querySelector("[data-qa-col]"))) {
        const gKey = colsAttr + ":" + fields.length;
        const list = colGroups.get(gKey) || [];
        list.push({ row, fields });
        colGroups.set(gKey, list);
      }
      // Vertical-center alignment inside a row (skip stacked labeled rows)
      if (row.getAttribute("data-labeled") !== "true") {
        const lbl = row.querySelector(":scope > .bd-row-label, :scope > label");
        const ctrl = row.querySelector(":scope > .bd-field, :scope > input, :scope > .bd-select, :scope > select");
        if (lbl && ctrl && isVisible(lbl) && isVisible(ctrl)) {
          const lr = lbl.getBoundingClientRect();
          const cr = ctrl.getBoundingClientRect();
          const dy = Math.abs((lr.top + lr.height / 2) - (cr.top + cr.height / 2));
          if (dy > 1.0) {
            push(
              "inspector-alignment",
              "error",
              row,
              "Inspector row label/control vertical center misaligned by " + dy.toFixed(2) + "px",
              { deltaY: +dy.toFixed(2) },
            );
          }
        }
      }
    }
    for (const [gKey, list] of colGroups) {
      if (list.length < 2) continue;
      const ref = list[0];
      for (let rIdx = 1; rIdx < list.length; rIdx++) {
        const cur = list[rIdx];
        for (let cIdx = 0; cIdx < ref.fields.length; cIdx++) {
          const rr = ref.fields[cIdx].getBoundingClientRect();
          const cr = cur.fields[cIdx].getBoundingClientRect();
          const dl = Math.abs(cr.left - rr.left);
          const dr = Math.abs(cr.right - rr.right);
          if (dl > 0.5 || dr > 0.5) {
            push(
              "inspector-alignment",
              "error",
              cur.fields[cIdx],
              "Inspector column " + cIdx + " (" + gKey + ") misaligned (dLeft=" + dl.toFixed(2) + "px, dRight=" + dr.toFixed(2) + "px)",
              { group: gKey, col: cIdx, dLeft: +dl.toFixed(2), dRight: +dr.toFixed(2) },
            );
          }
        }
      }
    }
    // Also check .bd-field label vs input vertical center
    for (const field of panel.querySelectorAll(".bd-field")) {
      if (!isVisible(field)) continue;
      const lbl = field.querySelector(":scope > .bd-field-label");
      const inp = field.querySelector(":scope > input");
      if (lbl && inp && isVisible(lbl) && isVisible(inp)) {
        const lr = lbl.getBoundingClientRect();
        const ir = inp.getBoundingClientRect();
        const dy = Math.abs((lr.top + lr.height / 2) - (ir.top + ir.height / 2));
        if (dy > 1.0) {
          push(
            "inspector-alignment",
            "error",
            field,
            "Field label and input vertical center differ by " + dy.toFixed(2) + "px",
            { deltaY: +dy.toFixed(2) },
          );
        }
      }
    }
  }

  // 7. Missing aria-label on icon-only / unlabeled controls
  const labelTargets = document.querySelectorAll(
    'button, [role="button"], a[href], input:not([type="hidden"]), select, textarea, [role="tab"], [role="menuitem"], [role="radio"]'
  );
  for (const el of labelTargets) {
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    if (ariaLabel) continue;
    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy) {
      const hasRefText = labelledBy.split(/\\s+/).some((id) => {
        const t = document.getElementById(id);
        return t && (t.textContent || "").trim().length > 0;
      });
      if (hasRefText) continue;
    }
    if (tag === "input" || tag === "select" || tag === "textarea") {
      if (el.id) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && (lbl.textContent || "").trim()) continue;
      }
      const wrap = el.closest("label");
      if (wrap && (wrap.textContent || "").trim()) continue;
      if (tag === "input" && (el.type === "submit" || el.type === "button" || el.type === "reset") && el.value.trim()) continue;
      const title = (el.getAttribute("title") || "").trim();
      if (title) {
        push("missing-aria-label", "warn", el, "Form control relies on title only; add aria-label or <label>", { title });
      } else {
        push("missing-aria-label", "error", el, "Form control has no aria-label, aria-labelledby, or <label>");
      }
      continue;
    }
    const text = (el.textContent || "").trim();
    if (text.length > 0) continue;
    const imgAlt = el.querySelector("img[alt]");
    if (imgAlt && (imgAlt.getAttribute("alt") || "").trim()) continue;
    const title = (el.getAttribute("title") || "").trim();
    if (title) {
      push("missing-aria-label", "warn", el, "Icon-only control has title only; add aria-label", { title });
    } else {
      push("missing-aria-label", "error", el, "Icon-only control is missing aria-label");
    }
  }

  // 8. Missing tabular-nums on numeric inputs & readouts
  const NUMERIC_VAL_RE = /^-?\\d+(?:[.,]\\d+)?\\s*(?:%|px|°|deg|ms|s|x|×|rem|em)?$/;
  const numericCandidates = document.querySelectorAll(
    'input[type="number"], input[inputmode="numeric"], input[inputmode="decimal"], .bd-field input, .bd-picker-channels input, .bd-num, .bd-zoom, .bd-hex, .bd-paint-alpha, .bd-levels-values, .bd-histogram-stats, .bd-time, .bd-badge, [data-numeric], [data-qa-numeric]'
  );
  function hasTabularNums(cs) {
    const fvn = (cs.fontVariantNumeric || "").toLowerCase();
    if (fvn.includes("tabular-nums")) return true;
    const ffs = (cs.fontFeatureSettings || "").toLowerCase();
    if (/["']tnum["']\\s*(?:1|on)?(?:,|$)/.test(ffs) && !/["']tnum["']\\s*0/.test(ffs)) return true;
    return false;
  }
  for (const el of numericCandidates) {
    if (!isVisible(el)) continue;
    const isExplicit = el.matches('input[type="number"], input[inputmode="numeric"], input[inputmode="decimal"], .bd-num, .bd-zoom, .bd-hex, .bd-paint-alpha, .bd-picker-channels input, .bd-time, [data-numeric], [data-qa-numeric]');
    if (!isExplicit) {
      const val = el.tagName === "INPUT" ? (el.value || "").trim() : (el.textContent || "").trim();
      if (!NUMERIC_VAL_RE.test(val)) continue;
    }
    const cs = getComputedStyle(el);
    if (!hasTabularNums(cs)) {
      push(
        "missing-tabular-nums",
        "error",
        el,
        "Numeric control/readout missing font-variant-numeric: tabular-nums (got " + (cs.fontVariantNumeric || "normal") + ")",
        { fontVariantNumeric: cs.fontVariantNumeric, fontFeatureSettings: cs.fontFeatureSettings },
      );
    }
  }

  // Helper: detect if a color matches a disallowed off-brand blue (or optional purple)
  function checkForbiddenColor(raw, prop, el) {
    const c = parseColor(raw);
    if (!c || c.a < 0.02) return;
    const hex = rgbToHex(c.r, c.g, c.b);
    if (allowedSet.has(hex)) return;

    for (const fb of disallowedBlueRgb) {
      const d = rgbDist(c, fb.rgb);
      if (d <= 12) {
        push(
          "stray-accent-blue",
          "error",
          el,
          "Stray accent blue " + hex + " on " + prop + " (matches " + fb.hex + ", dist=" + d.toFixed(1) + ")",
          { prop, value: raw, hex, alpha: +c.a.toFixed(3), matched: fb.hex, dist: +d.toFixed(1) },
        );
        return;
      }
    }
    const hsl = rgbToHsl(c.r, c.g, c.b);
    if (hsl.h >= 195 && hsl.h <= 228 && hsl.s >= 0.35 && hsl.l >= 0.18 && hsl.l <= 0.88) {
      push(
        "stray-accent-blue",
        "error",
        el,
        "Stray blue-band color " + hex + " on " + prop + " (hsl " + Math.round(hsl.h) + " " + Math.round(hsl.s * 100) + "% " + Math.round(hsl.l * 100) + "%)",
        { prop, value: raw, hex, alpha: +c.a.toFixed(3), hsl: { h: +hsl.h.toFixed(1), s: +hsl.s.toFixed(3), l: +hsl.l.toFixed(3) } },
      );
      return;
    }
    if (disallowedPurpleRgb.length > 0) {
      for (const fp of disallowedPurpleRgb) {
        const d = rgbDist(c, fp.rgb);
        if (d <= 12) {
          push(
            "stray-accent-purple",
            "error",
            el,
            "Stray accent purple " + hex + " on " + prop + " (matches " + fp.hex + ", dist=" + d.toFixed(1) + ")",
            { prop, value: raw, hex, matched: fp.hex, dist: +d.toFixed(1) },
          );
          return;
        }
      }
    }
  }

  // Helper: effective composited background color for WCAG contrast
  const canvasRects = Array.from(document.querySelectorAll("canvas"))
    .filter((c) => isVisible(c))
    .map((c) => c.getBoundingClientRect());

  function effectiveBg(el, elRect) {
    const layers = [];
    let cur = el;
    let hasBgImage = false;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== "none") {
        hasBgImage = true;
      }
      const bg = parseColor(cs.backgroundColor);
      if (bg && bg.a > 0.001) {
        layers.push(bg);
        if (bg.a >= 0.995) break;
      }
      cur = cur.parentElement;
    }
    let acc = { r: 0, g: 0, b: 0, a: 0 };
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = blendOver(layers[i], acc);
    }
    if (acc.a < 0.95) {
      if (hasBgImage) return { color: null, reason: "background-image" };
      const overCanvas = canvasRects.some(
        (cr) => elRect.right > cr.left && elRect.left < cr.right && elRect.bottom > cr.top && elRect.top < cr.bottom
      );
      if (overCanvas) return { color: null, reason: "over-canvas" };
      acc = blendOver(acc, defaultRootBg);
    } else if (hasBgImage && layers.length === 0) {
      return { color: null, reason: "background-image" };
    }
    return { color: acc, reason: null };
  }

  function hasDirectVisibleText(el) {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) return true;
    }
    return false;
  }

  function hasTooltipOrTitle(el) {
    let cur = el;
    for (let i = 0; i < 3 && cur && cur.nodeType === 1; i++) {
      if (
        (cur.getAttribute("title") || "").trim() ||
        (cur.getAttribute("aria-label") || "").trim() ||
        (cur.getAttribute("data-tooltip") || "").trim()
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  // 9. Single pass over visible DOM for: stray-accent-blue, clipped-text, wcag-contrast
  const all = document.body ? [document.body, ...document.body.querySelectorAll("*")] : [];
  const flaggedColorOn = new WeakMap();
  let elementsChecked = 0;

  for (const el of all) {
    if (!isVisible(el)) continue;
    elementsChecked++;
    const tag = el.tagName.toLowerCase();
    const cs = getComputedStyle(el);
    const isSvg = el instanceof SVGElement;

    // 9a. Stray accent blue
    if (!el.closest(SWATCH_EXEMPT)) {
      const parentColor = el.parentElement ? flaggedColorOn.get(el.parentElement) : null;
      if (cs.color && cs.color !== parentColor) {
        const before = byId["stray-accent-blue"] || 0;
        checkForbiddenColor(cs.color, "color", el);
        if ((byId["stray-accent-blue"] || 0) > before) {
          flaggedColorOn.set(el, cs.color);
        }
      } else if (parentColor) {
        flaggedColorOn.set(el, parentColor);
      }
      checkForbiddenColor(cs.backgroundColor, "backgroundColor", el);
      const seenBorders = new Set();
      const borderSides = [
        ["borderTopColor", cs.borderTopWidth, cs.borderTopStyle, cs.borderTopColor],
        ["borderRightColor", cs.borderRightWidth, cs.borderRightStyle, cs.borderRightColor],
        ["borderBottomColor", cs.borderBottomWidth, cs.borderBottomStyle, cs.borderBottomColor],
        ["borderLeftColor", cs.borderLeftWidth, cs.borderLeftStyle, cs.borderLeftColor],
      ];
      for (const [bp, bw, bs, bc] of borderSides) {
        if (parseFloat(bw) > 0 && bs !== "none" && !seenBorders.has(bc)) {
          seenBorders.add(bc);
          checkForbiddenColor(bc, bp, el);
        }
      }
      if (parseFloat(cs.outlineWidth) > 0 && cs.outlineStyle !== "none") {
        checkForbiddenColor(cs.outlineColor, "outlineColor", el);
      }
      if (isSvg) {
        checkForbiddenColor(cs.fill, "fill", el);
        if (parseFloat(cs.strokeWidth) > 0) checkForbiddenColor(cs.stroke, "stroke", el);
      }
      if ((tag === "input" || tag === "textarea" || el.isContentEditable) && cs.caretColor !== cs.color) {
        checkForbiddenColor(cs.caretColor, "caretColor", el);
      }
      if (cs.accentColor && cs.accentColor !== "auto") {
        checkForbiddenColor(cs.accentColor, "accentColor", el);
      }
      for (const sc of extractShadowColors(cs.boxShadow)) {
        checkForbiddenColor(sc, "boxShadow", el);
      }
    }

    if (isSvg || tag === "canvas" || tag === "img" || tag === "video") continue;

    // 9b. Clipped / overflowing text
    const directText = hasDirectVisibleText(el);
    if (directText && tag !== "input" && tag !== "textarea" && tag !== "pre" && tag !== "code" && !el.closest(".bd-code, pre, [data-qa-allow-clip]")) {
      const ovX = cs.overflowX;
      const ovY = cs.overflowY;
      const clippedSelfX = (ovX === "hidden" || ovX === "clip") && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1;
      const clippedSelfY = (ovY === "hidden" || ovY === "clip") && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1;
      let clippedAnc = false;
      if (!clippedSelfX && !clippedSelfY) {
        // Check text range against nearest overflow:hidden|clip ancestor (not scroll/auto).
        let anc = el.parentElement;
        while (anc && anc !== document.body) {
          const acs = getComputedStyle(anc);
          if (acs.overflowX === "auto" || acs.overflowX === "scroll" || acs.overflowY === "auto" || acs.overflowY === "scroll") break;
          if (acs.overflowX === "hidden" || acs.overflowX === "clip" || acs.overflowY === "hidden" || acs.overflowY === "clip") {
            const ar = anc.getBoundingClientRect();
            const range = document.createRange();
            for (const tn of el.childNodes) {
              if (tn.nodeType !== 3 || !tn.nodeValue || !tn.nodeValue.trim()) continue;
              range.selectNodeContents(tn);
              for (const tr of range.getClientRects()) {
                if (tr.width === 0 || tr.height === 0) continue;
                if ((acs.overflowX === "hidden" || acs.overflowX === "clip") && (tr.right > ar.right + 1.5 || tr.left < ar.left - 1.5)) {
                  clippedAnc = true;
                }
                if ((acs.overflowY === "hidden" || acs.overflowY === "clip") && (tr.bottom > ar.bottom + 1.5 || tr.top < ar.top - 1.5)) {
                  clippedAnc = true;
                }
              }
            }
            if (clippedAnc) break;
          }
          anc = anc.parentElement;
        }
      }
      if (clippedSelfX || clippedSelfY || clippedAnc) {
        const hasEllipsis = cs.textOverflow === "ellipsis" || (el.parentElement && getComputedStyle(el.parentElement).textOverflow === "ellipsis");
        const mask = cs.maskImage || cs.webkitMaskImage || "none";
        const hasFade = mask !== "none" || el.classList.contains("bd-fade");
        const hasTip = hasTooltipOrTitle(el);
        const sample = (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 40);
        if (hasEllipsis || hasFade) {
          if (!hasTip) {
            push(
              "clipped-text",
              "warn",
              el,
              'Truncated text "' + sample + '" has ellipsis/fade but no title/aria-label/data-tooltip',
              { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
            );
          }
        } else {
          push(
            "clipped-text",
            "error",
            el,
            'Hard-clipped text "' + sample + '" without ellipsis or fade',
            { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, clippedAnc },
          );
        }
      }
    }

    // 9c. WCAG 2.1 text contrast
    const hasInputVal = (tag === "input" || tag === "textarea") && Boolean(el.value && el.value.trim());
    if ((directText || hasInputVal) && !el.closest('[disabled], [aria-disabled="true"], [data-disabled="true"], [data-hidden="true"], .bd-swatch, [data-swatch], [data-qa-user-swatch], .bd-picker-area')) {
      const fgRaw = parseColor(cs.color);
      if (fgRaw && fgRaw.a > 0.05) {
        const r = el.getBoundingClientRect();
        const bgRes = effectiveBg(el, r);
        if (!bgRes.color) {
          if (bgRes.reason === "over-canvas") {
            push("contrast-unverifiable", "warn", el, "Text sits over <canvas> without opaque background", { reason: bgRes.reason });
          }
        } else {
          const fg = fgRaw.a < 0.999 ? blendOver(fgRaw, bgRes.color) : fgRaw;
          const ratio = contrastRatio(fg, bgRes.color);
          const fontSize = parseFloat(cs.fontSize) || 12;
          const weight = parseInt(cs.fontWeight, 10) || (cs.fontWeight === "bold" ? 700 : 400);
          const isLarge = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
          const needed = isLarge ? 3.0 : 4.5;
          if (ratio + 0.01 < needed) {
            const fgHex = rgbToHex(fg.r, fg.g, fg.b);
            const bgHex = rgbToHex(bgRes.color.r, bgRes.color.g, bgRes.color.b);
            push(
              "wcag-contrast",
              "error",
              el,
              "Contrast " + ratio.toFixed(2) + ":1 < " + needed.toFixed(1) + ":1 (" + fgHex + " on " + bgHex + ", " + fontSize + "px/" + weight + ")",
              { ratio: +ratio.toFixed(2), required: needed, fg: fgHex, bg: bgHex, fontSize, weight },
            );
          }
        }
      }
    }
  }

  return {
    violations,
    counts: { errors, warnings, byId, elementsChecked },
  };
})()`;
}

// Lists safe, visible, non-text interactive controls for mouse-click vs Tab focus-ring checks.
export function buildFocusCandidatesScript(maxCount: number): string {
  return `(() => {
  const buildSel = (window.__bdAudit && window.__bdAudit.buildStableSelector) || ((el) => el.tagName.toLowerCase());
  const out = [];
  const els = document.querySelectorAll('button, [role="tab"], [role="radio"], [role="checkbox"], [role="switch"]');
  for (const el of els) {
    if (out.length >= ${Math.max(1, maxCount)}) break;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    if (el.closest('.bd-belt-row[data-active="false"], [data-state="closed"], [hidden], [inert], [data-qa-skip-click]')) continue;
    // Avoid destructive / navigation triggers during focus-ring sampling.
    const lbl = ((el.getAttribute("aria-label") || "") + " " + (el.textContent || "")).toLowerCase();
    if (/delete|remove|revoke|close|quit|present|share|minimize|export|download|reload|reset/.test(lbl)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0 || cs.pointerEvents === "none") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 2 || cy < 2 || cx > window.innerWidth - 2 || cy > window.innerHeight - 2) continue;
    const top = document.elementFromPoint(cx, cy);
    if (!top || (top !== el && !el.contains(top))) continue;
    out.push({
      idx: out.length,
      selector: buildSel(el),
      x: Math.round(cx * 10) / 10,
      y: Math.round(cy * 10) / 10,
      outlineStyle: cs.outlineStyle,
      outlineWidth: parseFloat(cs.outlineWidth) || 0,
      outlineColor: cs.outlineColor,
      boxShadow: cs.boxShadow,
    });
  }
  return out;
})()`;
}

export const INSPECT_ACTIVE_FOCUS_SCRIPT = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) {
    return { hasActive: false };
  }
  const buildSel = (window.__bdAudit && window.__bdAudit.buildStableSelector) || ((n) => n.tagName.toLowerCase());
  const cs = getComputedStyle(el);
  const tag = el.tagName.toLowerCase();
  const isTextInput = tag === "input" || tag === "textarea" || el.isContentEditable;
  let focusVisible = false;
  try {
    focusVisible = el.matches(":focus-visible");
  } catch {
    focusVisible = false;
  }
  const ow = parseFloat(cs.outlineWidth) || 0;
  const oc = cs.outlineColor || "";
  const outlineVisible =
    cs.outlineStyle !== "none" &&
    ow >= 0.9 &&
    oc !== "transparent" &&
    !/rgba\\([^)]*,\\s*0\\s*\\)$/.test(oc) &&
    !/\\/\\s*0\\s*\\)$/.test(oc);
  const bs = cs.boxShadow || "none";
  const hasShadow = bs !== "none" && !/^rgba\\(0,\\s*0,\\s*0,\\s*0\\)/.test(bs);
  return {
    hasActive: true,
    selector: buildSel(el),
    tag,
    isTextInput,
    focusVisible,
    outlineStyle: cs.outlineStyle,
    outlineWidth: ow,
    outlineColor: oc,
    outlineVisible,
    boxShadow: bs,
    hasShadow,
  };
})()`;