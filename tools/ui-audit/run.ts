#!/usr/bin/env bun
// Bleed automated UI audit & headless capture CLI (zero npm dependencies).
// Subcommands: capture | compare | shifts | lint | perf | e2e | all

import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { join, resolve } from "node:path";
import {
  type AuditBrowser,
  type AuditPage,
  type GpuProfile,
  type HygieneLog,
  MOD_META,
  type Viewport,
  launchChrome,
} from "./cdp.ts";
import { launchWebKit } from "./webkit.ts";
import {
  type ClsSummary,
  type DomLintResult,
  FREEZE_MOTION_SCRIPT,
  INIT_OBSERVER_SCRIPT,
  INSPECT_ACTIVE_FOCUS_SCRIPT,
  type LayoutSnapshot,
  type LintViolation,
  SNAPSHOT_LAYOUT_SCRIPT,
  UNFREEZE_MOTION_SCRIPT,
  buildFocusCandidatesScript,
  buildLintScript,
} from "./inject.ts";
import {
  ALL_STATES,
  DEFAULT_VIEWPORTS,
  type StateSpec,
  applyTheme,
  buildStateUrl,
  callDebugHook,
  clickFirst,
  findElementCenter,
  formatViewport,
  makeShotName,
  parseViewports,
  resolveStates,
  waitForAppReady,
  waitTwoRafs,
} from "./states.ts";
import { type ElementShift, compareDirs, diffAnchorMaps } from "./compare.ts";
import { readPngHeader } from "./png.ts";
import { formatCompareTable, formatLintSummary } from "./report.ts";
import { type PerfReport, formatPerfSummary, runPerf } from "./perf.ts";
import { type E2eGroup, type E2eReport, formatE2eSummary, runE2e } from "./e2e.ts";

export interface CaptureEntry {
  name: string;
  state: string;
  description: string;
  theme: "dark" | "light";
  viewport: string;
  dpr: number;
  url: string;
  png: string;
  layout: string;
  width: number;
  height: number;
  bytes: number;
  appliedVia: string;
  warnings: string[];
  readySignal: string;
  cls: number | "unsupported";
  elementCount: number;
  persistentCount: number;
  gpuBackend: string;
  lintCounts: { errors: number; warnings: number; byId: Record<string, number> };
  hygieneCounts: {
    consoleErrors: number;
    consoleWarnings: number;
    exceptions: number;
    wasmTraps: number;
    gpuErrors: number;
    failedRequests: number;
  };
}

export interface CaptureManifest {
  schema: "bd-ui-audit-capture/v1";
  timestamp: string;
  url: string;
  outDir: string;
  browser: { engine: string; version: string; profile: string };
  dpr: number;
  themes: Array<"dark" | "light">;
  viewports: string[];
  captures: CaptureEntry[];
  durationMs: number;
}

export interface CaptureOptions {
  url: string;
  outDir: string;
  states?: string;
  page?: string;
  pages?: string;
  themes?: Array<"dark" | "light">;
  viewports?: Viewport[];
  dpr?: number;
  offline?: boolean;
  timeoutMs?: number;
  settleMs?: number;
  freeze?: boolean;
  strictNoAccentPurple?: boolean;
}

export interface ShiftViolation {
  viewport: string;
  transition: string;
  anchor: string;
  selector: string;
  persistent: boolean;
  before: ElementShift["before"];
  after: ElementShift["after"];
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  delta: number;
  axis: "x" | "y" | "w" | "h";
}

export interface ShiftPhaseSummary {
  viewport: string;
  transition: string;
  checked: number;
  maxDeltaPx: number;
  violations: number;
  skipped?: boolean;
  note?: string;
}

export interface ShiftsReport {
  schema: "bd-ui-audit-shifts/v1";
  timestamp: string;
  url: string;
  browser: { engine: string; version: string; profile: string };
  thresholds: { shiftTolPx: number; clsTol: number };
  passed: boolean;
  cls: {
    supported: boolean;
    maxLoadCls: number | "unsupported";
    maxSessionCls: number | "unsupported";
    byViewport: Record<string, ClsSummary>;
  };
  anchors: {
    checked: number;
    maxDeltaPx: number;
    violations: ShiftViolation[];
    nonHalfPxWarnings: Array<{ viewport: string; anchors: string[] }>;
  };
  phases: ShiftPhaseSummary[];
  durationMs: number;
}

export interface ShiftsOptions {
  url: string;
  outDir?: string;
  viewports?: Viewport[];
  dpr?: number;
  shiftTol?: number;
  clsTol?: number;
  maxHover?: number;
  settleMs?: number;
  fullMatrix?: boolean;
  offline?: boolean;
  timeoutMs?: number;
}

export interface LintTargetReport {
  name: string;
  url: string;
  theme: string;
  viewport: string;
  violations: LintViolation[];
  counts: { errors: number; warnings: number; byId: Record<string, number>; elementsChecked: number };
  hygiene: Omit<HygieneLog, "requestUrls" | "wsFrames">;
}

export interface LintReport {
  schema: "bd-ui-audit-lint/v1";
  timestamp: string;
  url: string;
  browser: { engine: string; version: string; profile: string };
  passed: boolean;
  counts: { errors: number; warnings: number; byId: Record<string, number> };
  targets: LintTargetReport[];
  violations: LintViolation[];
  hygiene: Omit<HygieneLog, "requestUrls" | "wsFrames">;
  durationMs: number;
}

export interface LintOptions {
  url: string;
  outDir?: string;
  states?: string;
  page?: string;
  pages?: string;
  themes?: Array<"dark" | "light">;
  viewports?: Viewport[];
  dpr?: number;
  offline?: boolean;
  strictNoAccentPurple?: boolean;
  strictWarnings?: boolean;
  skipFocusRing?: boolean;
  maxFocus?: number;
  timeoutMs?: number;
}

function cloneHygiene(h: HygieneLog, extraGpuErrors: string[] = []): Omit<HygieneLog, "requestUrls" | "wsFrames"> {
  const gpuErrors = [...new Set([...h.gpuErrors, ...extraGpuErrors])];
  return {
    consoleErrors: [...h.consoleErrors],
    consoleWarnings: [...h.consoleWarnings],
    exceptions: [...h.exceptions],
    wasmTraps: [...h.wasmTraps],
    gpuErrors,
    failedRequests: h.failedRequests.map((r) => ({ ...r })),
  };
}

function hygieneToViolations(
  h: Omit<HygieneLog, "requestUrls" | "wsFrames">,
  strictWarnings: boolean,
): LintViolation[] {
  const out: LintViolation[] = [];
  for (const m of h.consoleErrors) {
    out.push({ id: "runtime-hygiene", severity: "error", selector: "console.error", message: m });
  }
  for (const m of h.consoleWarnings) {
    out.push({
      id: "runtime-hygiene",
      severity: strictWarnings ? "error" : "warn",
      selector: "console.warn",
      message: m,
    });
  }
  for (const m of h.exceptions) {
    out.push({ id: "runtime-hygiene", severity: "error", selector: "window.error", message: m });
  }
  for (const m of h.wasmTraps) {
    out.push({ id: "runtime-hygiene", severity: "error", selector: "wasm.trap", message: m });
  }
  for (const m of h.gpuErrors) {
    out.push({ id: "runtime-hygiene", severity: "error", selector: "gpu.error", message: m });
  }
  for (const r of h.failedRequests) {
    out.push({
      id: "runtime-hygiene",
      severity: "error",
      selector: "network",
      message: `${r.method ?? "GET"} ${r.url} — ${r.reason}`,
      detail: { url: r.url, status: r.status, reason: r.reason, resourceType: r.resourceType },
    });
  }
  return out;
}

export async function runCapture(browser: AuditBrowser, opts: CaptureOptions): Promise<CaptureManifest> {
  const t0 = performance.now();
  const outDir = resolve(opts.outDir);
  mkdirSync(outDir, { recursive: true });

  const states = resolveStates({ states: opts.states, page: opts.page, pages: opts.pages });
  const themes: Array<"dark" | "light"> = opts.themes && opts.themes.length > 0 ? opts.themes : ["dark"];
  const viewports = opts.viewports && opts.viewports.length > 0 ? opts.viewports : [{ width: 1440, height: 900 }];
  const dpr = opts.dpr ?? 2;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const settleMs = opts.settleMs ?? 120;
  const freeze = opts.freeze ?? true;
  const multiTheme = themes.length > 1;
  const multiViewport = viewports.length > 1;
  const lintScript = buildLintScript({ strictNoAccentPurple: opts.strictNoAccentPurple });

  const page = await browser.newPage({
    viewport: viewports[0],
    dpr,
    offline: opts.offline,
  });

  const captures: CaptureEntry[] = [];

  try {
    await page.addInitScript(INIT_OBSERVER_SCRIPT);

    for (const vp of viewports) {
      await page.setViewport(vp.width, vp.height, dpr);
      for (const theme of themes) {
        await page.setColorScheme(theme);
        for (const state of states) {
          const name = makeShotName(state.name, theme, vp, multiTheme, multiViewport);
          const targetUrl = buildStateUrl(opts.url, state, theme, true);
          page.resetHygiene();

          await page.goto(targetUrl, { timeoutMs });
          const ready = await waitForAppReady(page, timeoutMs);

          // Apply theme when explicitly requested (or when page uses data-theme).
          if (multiTheme || opts.themes) {
            await applyTheme(page, theme);
          }

          await page.eval(`window.__bdAudit?.setPhase(${JSON.stringify(`state:${state.name}`)})`);
          let appliedVia = "url";
          let warnings: string[] = [];
          if (state.apply) {
            const res = await state.apply(page, {
              baseUrl: opts.url,
              theme,
              viewport: vp,
              timeoutMs,
            });
            appliedVia = res.appliedVia;
            warnings = res.warnings;
          }

          if (settleMs > 0) await Bun.sleep(settleMs);
          if (freeze) await page.eval(FREEZE_MOTION_SCRIPT);
          if (!state.keepPointer) {
            await page.mouseMove(0, 0);
          }
          await waitTwoRafs(page);

          const snap = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
          const domLint = await page.eval<DomLintResult>(lintScript);
          const pngBytes = await page.screenshot();

          if (freeze) await page.eval(UNFREEZE_MOTION_SCRIPT).catch(() => {});

          const hdr = readPngHeader(pngBytes);
          const hygiene = cloneHygiene(page.hygiene, snap.gpuErrors);
          const pngFile = `${name}.png`;
          const layoutFile = `${name}.layout.json`;

          writeFileSync(join(outDir, pngFile), pngBytes);
          const layoutPayload = {
            schema: "bd-ui-audit-layout/v1",
            name,
            state: state.name,
            description: state.description,
            requestedTheme: theme,
            appliedVia,
            warnings,
            readySignal: ready.readySignal,
            browser: { engine: browser.engine, version: browser.version, profile: browser.profile },
            screenshot: { file: pngFile, width: hdr.width, height: hdr.height, bytes: pngBytes.length },
            ...snap,
            hygiene,
            lintCounts: domLint.counts,
            lintViolations: domLint.violations,
          };
          writeFileSync(join(outDir, layoutFile), JSON.stringify(layoutPayload, null, 2));

          captures.push({
            name,
            state: state.name,
            description: state.description,
            theme,
            viewport: formatViewport(vp),
            dpr,
            url: targetUrl,
            png: pngFile,
            layout: layoutFile,
            width: hdr.width,
            height: hdr.height,
            bytes: pngBytes.length,
            appliedVia,
            warnings,
            readySignal: ready.readySignal,
            cls: snap.cls.cls,
            elementCount: snap.elementCount,
            persistentCount: snap.persistentCount,
            gpuBackend: snap.gpu.kind,
            lintCounts: {
              errors: domLint.counts.errors,
              warnings: domLint.counts.warnings,
              byId: domLint.counts.byId,
            },
            hygieneCounts: {
              consoleErrors: hygiene.consoleErrors.length,
              consoleWarnings: hygiene.consoleWarnings.length,
              exceptions: hygiene.exceptions.length,
              wasmTraps: hygiene.wasmTraps.length,
              gpuErrors: hygiene.gpuErrors.length,
              failedRequests: hygiene.failedRequests.length,
            },
          });
        }
      }
    }
  } finally {
    await page.close();
  }

  const manifest: CaptureManifest = {
    schema: "bd-ui-audit-capture/v1",
    timestamp: new Date().toISOString(),
    url: opts.url,
    outDir,
    browser: { engine: browser.engine, version: browser.version, profile: browser.profile },
    dpr,
    themes,
    viewports: viewports.map(formatViewport),
    captures,
    durationMs: Math.round(performance.now() - t0),
  };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

export async function runShifts(browser: AuditBrowser, opts: ShiftsOptions): Promise<ShiftsReport> {
  const t0 = performance.now();
  const viewports = opts.viewports && opts.viewports.length > 0 ? opts.viewports : [...DEFAULT_VIEWPORTS];
  const dpr = opts.dpr ?? 2;
  const shiftTol = opts.shiftTol ?? 0.5;
  const clsTol = opts.clsTol ?? 0.001;
  const maxHover = opts.maxHover ?? 40;
  const settleMs = opts.settleMs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 15000;

  // Choose primary viewport (1440x900 if included, else first) for full interaction matrix.
  const primaryVp =
    viewports.find((v) => v.width === 1440 && v.height === 900) ?? viewports[0]!;

  const violations: ShiftViolation[] = [];
  const phases: ShiftPhaseSummary[] = [];
  const nonHalfPxWarnings: Array<{ viewport: string; anchors: string[] }> = [];
  const byViewport: Record<string, ClsSummary> = {};
  let totalChecked = 0;
  let globalMaxDelta = 0;
  let maxLoadCls = 0;
  let maxSessionCls = 0;
  let clsSupported = browser.engine === "chrome";

  const recordDiff = (
    vpLabel: string,
    transition: string,
    before: LayoutSnapshot,
    after: LayoutSnapshot,
    persistentOnly: boolean,
  ) => {
    const d = diffAnchorMaps(before.elements, after.elements, shiftTol, { persistentOnly });
    totalChecked += d.checked;
    if (d.maxDeltaPx > globalMaxDelta) globalMaxDelta = d.maxDeltaPx;
    for (const s of d.shifted) {
      violations.push({
        viewport: vpLabel,
        transition,
        anchor: s.key,
        selector: s.selector,
        persistent: s.persistent,
        before: s.before,
        after: s.after,
        dx: s.dx,
        dy: s.dy,
        dw: s.dw,
        dh: s.dh,
        delta: s.maxDelta,
        axis: s.axis,
      });
    }
    phases.push({
      viewport: vpLabel,
      transition,
      checked: d.checked,
      maxDeltaPx: d.maxDeltaPx,
      violations: d.shifted.length,
    });
  };

  const targetUrl = (() => {
    const u = new URL(opts.url);
    if (!u.searchParams.has("qa")) u.searchParams.set("qa", "1");
    return u.toString();
  })();

  const page = await browser.newPage({ viewport: viewports[0], dpr, offline: opts.offline });
  try {
    await page.addInitScript(INIT_OBSERVER_SCRIPT);

    for (const vp of viewports) {
      const vpLabel = formatViewport(vp);
      const isPrimary = opts.fullMatrix || (vp.width === primaryVp.width && vp.height === primaryVp.height);
      await page.setViewport(vp.width, vp.height, dpr);
      await page.mouseMove(0, 0);

      // 1. Load -> fonts.ready -> +1s settle
      await page.goto(targetUrl, { timeoutMs });
      const snapLoad = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);

      await page.eval(`window.__bdAudit?.setPhase("fonts-ready")`);
      await waitForAppReady(page, timeoutMs);
      const snapFonts = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
      recordDiff(vpLabel, "load -> fonts.ready", snapLoad, snapFonts, false);

      await page.eval(`window.__bdAudit?.setPhase("settle")`);
      await Bun.sleep(isPrimary ? settleMs : Math.min(400, settleMs));
      await waitTwoRafs(page);
      const snapSettle = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
      recordDiff(vpLabel, `fonts.ready -> +${isPrimary ? settleMs : Math.min(400, settleMs)}ms`, snapFonts, snapSettle, false);

      if (snapSettle.nonHalfPxAnchors.length > 0) {
        nonHalfPxWarnings.push({ viewport: vpLabel, anchors: snapSettle.nonHalfPxAnchors });
      }
      if (typeof snapSettle.cls.cls === "number") {
        clsSupported = true;
        if (snapSettle.cls.cls > maxLoadCls) maxLoadCls = snapSettle.cls.cls;
      }

      if (isPrimary) {
        // 2. Hover sweep across visible buttons
        await page.eval(`window.__bdAudit?.setPhase("hover-sweep")`);
        const hoverTargets = await page.eval<Array<{ label: string; x: number; y: number }>>(`(() => {
          const out = [];
          const els = document.querySelectorAll('button, [role="tab"], [role="radio"], .bd-layer');
          for (const el of els) {
            if (out.length >= ${Math.max(1, maxHover)}) break;
            if (el.closest('.bd-belt-row[data-active="false"], [data-state="closed"], [hidden], [inert]')) continue;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) continue;
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            if (x < 2 || y < 2 || x > window.innerWidth - 2 || y > window.innerHeight - 2) continue;
            const lbl = (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 24);
            out.push({ label: lbl, x, y });
          }
          return out;
        })()`);
        if (hoverTargets.length > 0) {
          let hoverChecked = 0;
          let hoverMax = 0;
          let hoverViol = 0;
          for (const ht of hoverTargets) {
            await page.mouseMove(ht.x, ht.y);
            await waitTwoRafs(page);
            const after = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            const d = diffAnchorMaps(snapSettle.elements, after.elements, shiftTol, { persistentOnly: false });
            hoverChecked += d.checked;
            if (d.maxDeltaPx > hoverMax) hoverMax = d.maxDeltaPx;
            for (const s of d.shifted) {
              hoverViol++;
              violations.push({
                viewport: vpLabel,
                transition: `hover(${ht.label})`,
                anchor: s.key,
                selector: s.selector,
                persistent: s.persistent,
                before: s.before,
                after: s.after,
                dx: s.dx,
                dy: s.dy,
                dw: s.dw,
                dh: s.dh,
                delta: s.maxDelta,
                axis: s.axis,
              });
            }
          }
          totalChecked += hoverChecked;
          if (hoverMax > globalMaxDelta) globalMaxDelta = hoverMax;
          phases.push({
            viewport: vpLabel,
            transition: `hover-sweep (${hoverTargets.length} controls)`,
            checked: hoverChecked,
            maxDeltaPx: hoverMax,
            violations: hoverViol,
          });
          await page.mouseMove(0, 0);
          await waitTwoRafs(page);
        } else {
          phases.push({ viewport: vpLabel, transition: "hover-sweep", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
        }
      }

      // 3. Tab switches: Design <-> Prototype
      await page.eval(`window.__bdAudit?.setPhase("tab-switch")`);
      {
        const before = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
        const toProto = await clickFirst(page, ['.bd-tab[data-label="Prototype"]', '.bd-tabrow [role="tab"]', ".bd-tab"], "prototype");
        if (toProto) {
          const mid = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
          recordDiff(vpLabel, "tab: Design -> Prototype", before, mid, true);
          const toDesign = await clickFirst(page, ['.bd-tab[data-label="Design"]', '.bd-tabrow [role="tab"]', ".bd-tab"], "design");
          if (toDesign) {
            const back = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            recordDiff(vpLabel, "tab: Prototype -> Design", mid, back, true);
          }
        } else if (isPrimary) {
          phases.push({ viewport: vpLabel, transition: "tab-switch", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
        }
      }

      // 4. Mode switches: Draw -> Design -> Photo -> Code -> Design (toolbelt width MUST stay fixed!)
      await page.eval(`window.__bdAudit?.setPhase("mode-switch")`);
      {
        let prev = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
        let anyMode = false;
        for (const mode of ["Draw", "Design", "Photo", "Code", "Design"]) {
          const tag = mode === "Code" ? "dev" : mode.toLowerCase();
          const ok = await clickFirst(page, [
            `.bd-mode[aria-label="${mode}"]`,
            `.bd-mode[data-mode="${tag}"]`,
            `[role="radio"][aria-label="${mode}"]`,
          ]);
          if (!ok) continue;
          anyMode = true;
          await Bun.sleep(60);
          await waitTwoRafs(page);
          const cur = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
          recordDiff(vpLabel, `mode -> ${mode}`, prev, cur, true);
          prev = cur;
        }
        if (!anyMode && isPrimary) {
          phases.push({ viewport: vpLabel, transition: "mode-switch", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
        }
      }

      if (isPrimary) {
        // 5. Rail switches: File -> Agents -> Assets -> Tools -> Variables -> File
        await page.eval(`window.__bdAudit?.setPhase("rail-switch")`);
        {
          let prev = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
          let anyRail = false;
          for (const item of ["Agents", "Assets", "Tools", "Variables", "File"]) {
            const ok = await clickFirst(page, [`.bd-rail-item[aria-label="${item}"]`, ".bd-rail-item", ".bd-rail [role='tab']"], item);
            if (!ok) continue;
            anyRail = true;
            await Bun.sleep(60);
            await waitTwoRafs(page);
            const cur = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            recordDiff(vpLabel, `rail -> ${item}`, prev, cur, true);
            prev = cur;
          }
          if (!anyRail) {
            phases.push({ viewport: vpLabel, transition: "rail-switch", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
          }
        }

        // 6. Selection changes: none -> frame -> rect -> text -> none
        await page.eval(`window.__bdAudit?.setPhase("selection")`);
        {
          let prev = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
          let anySel = false;
          for (const kind of ["frame", "rect", "text"]) {
            const ok =
              (await clickFirst(page, [`.bd-layer[data-kind="${kind}"]`, `[role="treeitem"][data-kind="${kind}"]`])) ||
              (await callDebugHook(page, ["selectKind"], [kind]));
            if (!ok) continue;
            anySel = true;
            await waitTwoRafs(page);
            const cur = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            recordDiff(vpLabel, `select -> ${kind}`, prev, cur, true);
            prev = cur;
          }
          if (anySel) {
            await callDebugHook(page, ["select", "clearSelection"], [null]);
            await page.keyPress("Escape");
            await waitTwoRafs(page);
            const cur = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            recordDiff(vpLabel, "select -> none", prev, cur, true);
          } else {
            phases.push({ viewport: vpLabel, transition: "selection-change", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
          }
        }

        // 7. Numeric input typing/scrubbing: 0 -> 12345.67 -> -999
        await page.eval(`window.__bdAudit?.setPhase("numeric-input")`);
        {
          const numInputs = await page.eval<Array<{ label: string; x: number; y: number; orig: string }>>(`(() => {
            const out = [];
            const els = document.querySelectorAll('input[type="number"], input[inputmode="numeric"], input[inputmode="decimal"], .bd-field input, input[data-numeric], input[data-qa-numeric]');
            for (const el of els) {
              if (out.length >= 6) break;
              if (el.disabled || el.readOnly) continue;
              const cs = getComputedStyle(el);
              if (cs.display === "none" || cs.visibility === "hidden") continue;
              const r = el.getBoundingClientRect();
              if (r.width < 8 || r.height < 8) continue;
              const v = (el.value || "").trim();
              if (el.type !== "number" && !el.hasAttribute("data-numeric") && !/^-?\\d/.test(v)) continue;
              out.push({
                label: (el.getAttribute("aria-label") || el.name || el.id || "num").slice(0, 20),
                x: r.left + r.width / 2,
                y: r.top + r.height / 2,
                orig: el.value || "0",
              });
            }
            return out;
          })()`);
          if (numInputs.length > 0) {
            const base = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            for (const inp of numInputs) {
              for (const val of ["0", "12345.67", "-999"]) {
                await page.click(inp.x, inp.y);
                await page.keyPress("a", { modifiers: MOD_META });
                await page.insertText(val);
                await waitTwoRafs(page);
                const cur = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
                recordDiff(vpLabel, `numeric(${inp.label}=${val})`, base, cur, false);
              }
              // Restore original value.
              await page.keyPress("a", { modifiers: MOD_META });
              await page.insertText(inp.orig);
              await page.keyPress("Escape");
              await waitTwoRafs(page);
            }
          } else {
            phases.push({ viewport: vpLabel, transition: "numeric-input", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
          }
        }

        // 8. Popover open/close (must not shift underlying chrome!)
        await page.eval(`window.__bdAudit?.setPhase("popover")`);
        {
          const triggers = [
            { name: "zoom-menu", sels: [".bd-zoom", '[aria-label*="Zoom" i]'] },
            { name: "main-menu", sels: ['[aria-label="Main menu"]'] },
            { name: "color-swatch", sels: [".bd-paint-swatch button", ".bd-paint-swatch", ".bd-inspector .bd-swatch"] },
            { name: "haspopup", sels: ['button[aria-haspopup="menu"]', 'button[aria-haspopup="true"]'] },
          ];
          let anyPop = false;
          for (const tr of triggers) {
            if (tr.name === "haspopup" && anyPop) continue;
            const pt = await findElementCenter(page, tr.sels);
            if (!pt) continue;
            anyPop = true;
            const before = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            await page.click(pt.x, pt.y);
            await Bun.sleep(60);
            await waitTwoRafs(page);
            const opened = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            recordDiff(vpLabel, `popover-open(${tr.name})`, before, opened, true);
            await page.keyPress("Escape");
            await Bun.sleep(60);
            await waitTwoRafs(page);
            const closed = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
            recordDiff(vpLabel, `popover-close(${tr.name})`, before, closed, true);
          }
          if (!anyPop) {
            phases.push({ viewport: vpLabel, transition: "popover-open-close", checked: 0, maxDeltaPx: 0, violations: 0, skipped: true });
          }
        }
      }

      // 9. Theme toggle: dark <-> light (every anchor rect must stay identical!)
      await page.eval(`window.__bdAudit?.setPhase("theme-toggle")`);
      {
        const before = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
        const startTheme: "dark" | "light" = before.theme === "light" ? "light" : "dark";
        const otherTheme: "dark" | "light" = startTheme === "dark" ? "light" : "dark";
        await applyTheme(page, otherTheme);
        const mid = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
        recordDiff(vpLabel, `theme: ${startTheme} -> ${otherTheme}`, before, mid, false);
        await applyTheme(page, startTheme);
        const back = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
        recordDiff(vpLabel, `theme: ${otherTheme} -> ${startTheme}`, mid, back, false);
      }

      const finalSnap = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
      byViewport[vpLabel] = finalSnap.cls;
      if (typeof finalSnap.cls.cls === "number" && finalSnap.cls.cls > maxSessionCls) {
        maxSessionCls = finalSnap.cls.cls;
      }
    }
  } finally {
    await page.close();
  }

  const clsFailed = clsSupported && (maxLoadCls > clsTol || maxSessionCls > clsTol);
  const passed = violations.length === 0 && !clsFailed;

  const report: ShiftsReport = {
    schema: "bd-ui-audit-shifts/v1",
    timestamp: new Date().toISOString(),
    url: opts.url,
    browser: { engine: browser.engine, version: browser.version, profile: browser.profile },
    thresholds: { shiftTolPx: shiftTol, clsTol },
    passed,
    cls: {
      supported: clsSupported,
      maxLoadCls: clsSupported ? maxLoadCls : "unsupported",
      maxSessionCls: clsSupported ? maxSessionCls : "unsupported",
      byViewport,
    },
    anchors: {
      checked: totalChecked,
      maxDeltaPx: Math.round(globalMaxDelta * 1000) / 1000,
      violations,
      nonHalfPxWarnings,
    },
    phases,
    durationMs: Math.round(performance.now() - t0),
  };

  if (opts.outDir) {
    const dir = resolve(opts.outDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "shifts.json"), JSON.stringify(report, null, 2));
  }
  return report;
}

async function checkFocusRings(page: AuditPage, maxFocus: number): Promise<LintViolation[]> {
  const out: LintViolation[] = [];
  const candidates = await page.eval<
    Array<{
      idx: number;
      selector: string;
      x: number;
      y: number;
      outlineStyle: string;
      outlineWidth: number;
      outlineColor: string;
      boxShadow: string;
    }>
  >(buildFocusCandidatesScript(maxFocus));

  for (const c of candidates) {
    await page.click(c.x, c.y);
    await waitTwoRafs(page);
    const active = await page.eval<{
      hasActive: boolean;
      selector?: string;
      isTextInput?: boolean;
      focusVisible?: boolean;
      outlineVisible?: boolean;
      outlineWidth?: number;
      outlineColor?: string;
      boxShadow?: string;
      hasShadow?: boolean;
    }>(INSPECT_ACTIVE_FOCUS_SCRIPT);

    if (active.hasActive && !active.isTextInput && active.selector === c.selector) {
      const hadOutline = c.outlineStyle !== "none" && c.outlineWidth >= 0.9;
      const newOutline = Boolean(active.outlineVisible && !hadOutline);
      const newRingShadow = Boolean(
        active.hasShadow &&
          active.boxShadow !== c.boxShadow &&
          /0px 0px 0px [1-9]/.test(active.boxShadow ?? ""),
      );
      if (active.focusVisible || newOutline || newRingShadow) {
        out.push({
          id: "mouse-focus-ring",
          severity: "error",
          selector: c.selector,
          message: `Mouse click triggered focus ring (focus-visible=${Boolean(active.focusVisible)}, outline=${active.outlineWidth ?? 0}px ${active.outlineColor ?? ""})`,
          detail: {
            focusVisible: active.focusVisible,
            newOutline,
            newRingShadow,
            outline: `${active.outlineWidth}px ${active.outlineColor}`,
            boxShadow: active.boxShadow,
          },
        });
      }
    }
    // Dismiss any menu/popover opened by clicking the candidate.
    await page.keyPress("Escape");
  }

  // Keyboard Tab check: ensure Tab-focused control shows a visible indicator.
  if (candidates.length > 0) {
    await page.eval(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
    await page.keyPress("Tab");
    await waitTwoRafs(page);
    const kb = await page.eval<{
      hasActive: boolean;
      selector?: string;
      isTextInput?: boolean;
      focusVisible?: boolean;
      outlineVisible?: boolean;
      hasShadow?: boolean;
      tag?: string;
    }>(INSPECT_ACTIVE_FOCUS_SCRIPT);
    if (kb.hasActive && kb.tag !== "canvas" && !kb.outlineVisible && !kb.hasShadow) {
      out.push({
        id: "keyboard-focus-ring",
        severity: "warn",
        selector: kb.selector ?? "activeElement",
        message: "Keyboard Tab focus has no visible outline or box-shadow indicator",
      });
    }
  }
  return out;
}

export async function runLint(browser: AuditBrowser, opts: LintOptions): Promise<LintReport> {
  const t0 = performance.now();
  const dpr = opts.dpr ?? 2;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const viewports = opts.viewports && opts.viewports.length > 0 ? opts.viewports : [{ width: 1440, height: 900 }];
  const themes: Array<"dark" | "light" | null> =
    opts.themes && opts.themes.length > 0 ? opts.themes : [null];
  const hasStates = Boolean(opts.states || opts.page || opts.pages);
  const states: StateSpec[] = hasStates
    ? resolveStates({ states: opts.states, page: opts.page, pages: opts.pages })
    : [{ name: "default", description: "Target URL as-is", path: opts.url }];

  const lintScript = buildLintScript({ strictNoAccentPurple: opts.strictNoAccentPurple });
  const page = await browser.newPage({ viewport: viewports[0], dpr, offline: opts.offline });

  const targets: LintTargetReport[] = [];
  const allViolations: LintViolation[] = [];
  const aggById: Record<string, number> = {};
  const aggHygiene: Omit<HygieneLog, "requestUrls" | "wsFrames"> = {
    consoleErrors: [],
    consoleWarnings: [],
    exceptions: [],
    wasmTraps: [],
    gpuErrors: [],
    failedRequests: [],
  };
  let totalErrors = 0;
  let totalWarnings = 0;

  try {
    await page.addInitScript(INIT_OBSERVER_SCRIPT);

    for (const vp of viewports) {
      await page.setViewport(vp.width, vp.height, dpr);
      for (const theme of themes) {
        if (theme) await page.setColorScheme(theme);
        for (const state of states) {
          const targetUrl =
            !hasStates && !theme
              ? opts.url
              : buildStateUrl(opts.url, state, theme ?? "dark", hasStates);
          page.resetHygiene();
          await page.goto(targetUrl, { timeoutMs });
          await waitForAppReady(page, timeoutMs);
          if (theme) await applyTheme(page, theme);
          if (state.apply) {
            await state.apply(page, {
              baseUrl: opts.url,
              theme: theme ?? "dark",
              viewport: vp,
              timeoutMs,
            });
          }
          await waitTwoRafs(page);

          const [domLint, gpuErrors, activeTheme] = await Promise.all([
            page.eval<DomLintResult>(lintScript),
            page.eval<string[]>(`(window.__bdAudit?.gpuErrors ?? []).slice()`),
            page.eval<string>(`document.documentElement.getAttribute("data-theme") || "default"`),
          ]);

          const focusViolations = opts.skipFocusRing
            ? []
            : await checkFocusRings(page, opts.maxFocus ?? 10);

          const hygiene = cloneHygiene(page.hygiene, gpuErrors);
          const hygViolations = hygieneToViolations(hygiene, Boolean(opts.strictWarnings));

          const combined = [...domLint.violations, ...focusViolations, ...hygViolations];
          const byId: Record<string, number> = { ...domLint.counts.byId };
          let errs = domLint.counts.errors;
          let warns = domLint.counts.warnings;
          for (const v of [...focusViolations, ...hygViolations]) {
            byId[v.id] = (byId[v.id] ?? 0) + 1;
            if (v.severity === "error") errs++;
            else warns++;
          }

          const name = makeShotName(
            state.name,
            theme ?? "dark",
            vp,
            themes.length > 1,
            viewports.length > 1,
          );
          targets.push({
            name,
            url: targetUrl,
            theme: theme ?? activeTheme,
            viewport: formatViewport(vp),
            violations: combined,
            counts: { errors: errs, warnings: warns, byId, elementsChecked: domLint.counts.elementsChecked },
            hygiene,
          });

          totalErrors += errs;
          totalWarnings += warns;
          for (const [k, n] of Object.entries(byId)) aggById[k] = (aggById[k] ?? 0) + n;
          for (const v of combined) allViolations.push(v);
          aggHygiene.consoleErrors.push(...hygiene.consoleErrors);
          aggHygiene.consoleWarnings.push(...hygiene.consoleWarnings);
          aggHygiene.exceptions.push(...hygiene.exceptions);
          aggHygiene.wasmTraps.push(...hygiene.wasmTraps);
          aggHygiene.gpuErrors.push(...hygiene.gpuErrors);
          aggHygiene.failedRequests.push(...hygiene.failedRequests);
        }
      }
    }
  } finally {
    await page.close();
  }

  const report: LintReport = {
    schema: "bd-ui-audit-lint/v1",
    timestamp: new Date().toISOString(),
    url: opts.url,
    browser: { engine: browser.engine, version: browser.version, profile: browser.profile },
    passed: totalErrors === 0,
    counts: { errors: totalErrors, warnings: totalWarnings, byId: aggById },
    targets,
    violations: allViolations,
    hygiene: aggHygiene,
    durationMs: Math.round(performance.now() - t0),
  };

  if (opts.outDir) {
    const dir = resolve(opts.outDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "lint.json"), JSON.stringify(report, null, 2));
  }
  return report;
}

// ---------- CLI arg parsing ----------

interface ParsedArgs {
  cmd: string;
  flags: Map<string, string | boolean>;
  positional: string[];
}

const BOOL_FLAGS = new Set([
  "webkit",
  "fail-on-shift",
  "offline",
  "json",
  "help",
  "h",
  "perf",
  "e2e",
  "embed",
  "no-embed",
  "no-freeze",
  "strict-no-accent-purple",
  "strict-warnings",
  "skip-focus-ring",
  "skip-8k",
  "keep-8k",
  "uncapped-fps",
  "full-matrix",
]);

function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") {
      flags.set("help", true);
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags.set(k, v);
      } else {
        const k = a.slice(2);
        if (BOOL_FLAGS.has(k)) {
          flags.set(k, true);
        } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
          flags.set(k, argv[++i]!);
        } else {
          flags.set(k, true);
        }
      }
    } else {
      positional.push(a);
    }
  }
  const cmd = positional.shift() ?? "help";
  return { cmd, flags, positional };
}

function strFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function reqFlag(flags: Map<string, string | boolean>, name: string): string {
  const v = strFlag(flags, name);
  if (!v) throw new Error(`Missing required flag --${name}`);
  return v;
}

function numFlag(flags: Map<string, string | boolean>, name: string, fallback: number): number {
  const v = strFlag(flags, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric value for --${name}: "${v}"`);
  return n;
}

function boolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  const v = flags.get(name);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v !== "false" && v !== "0";
  return false;
}

function parseThemes(raw?: string): Array<"dark" | "light"> | undefined {
  if (!raw) return undefined;
  const out: Array<"dark" | "light"> = [];
  for (const t of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (t !== "dark" && t !== "light") throw new Error(`Invalid theme "${t}" (expected dark or light)`);
    out.push(t);
  }
  return out.length > 0 ? out : undefined;
}

function parseProfile(raw?: string): GpuProfile {
  if (!raw || raw === "angle-metal" || raw === "metal") return "angle-metal";
  if (raw === "swiftshader" || raw === "webgl2-fallback") return "swiftshader";
  if (raw === "swiftshader-webgpu" || raw === "webgpu-sw") return "swiftshader-webgpu";
  throw new Error(`Invalid --profile "${raw}" (expected angle-metal | swiftshader | swiftshader-webgpu)`);
}

async function openBrowser(flags: Map<string, string | boolean>): Promise<AuditBrowser> {
  if (boolFlag(flags, "webkit")) {
    return await launchWebKit();
  }
  return await launchChrome({
    profile: parseProfile(strFlag(flags, "profile")),
    uncappedFps: boolFlag(flags, "uncapped-fps"),
  });
}

function printHelp(): void {
  console.log(`Bleed UI Audit Harness (Bun + CDP, zero npm deps)

Usage:
  bun tools/ui-audit/run.ts <command> [flags]

Commands:
  capture   Capture @2x PNGs + sub-pixel .layout.json + manifest.json
            --url <url> --out <dir> [--states all|core|a,b,c] [--page <path>]
            [--pages "/?a=1,/?b=2"] [--themes dark,light] [--viewports 1440x900,...]
            [--profile angle-metal|swiftshader|swiftshader-webgpu] [--webkit]
            [--dpr 2] [--settle 120] [--no-freeze] [--offline] [--json]

  compare   Diff two capture directories (layout shifts + PNG pixel diff + HTML report)
            --base <dirA> --curr <dirB> --out <reportDir> [--shift-tol 0.5]
            [--pixel-tol 0.02] [--channel-tol 2] [--fail-on-shift]
            [--strip-scale 0.5|1] [--embed|--no-embed] [--json]

  shifts    Live in-session CLS & per-interaction anchor-rect stability matrix
            --url <url> [--out <dir>] [--viewports 1024x768,1280x720,1440x900,1920x1080,2560x1440]
            [--shift-tol 0.5] [--cls-tol 0.001] [--max-hover 40] [--settle 1000]
            [--full-matrix] [--profile ...] [--webkit] [--dpr 2] [--offline] [--json]

  lint      DOM craft, geometry, contrast, tabular-nums, stray accent blue, focus-ring & hygiene
            --url <url> [--out <dir>] [--states ...] [--themes dark,light]
            [--viewports 1440x900,...] [--offline] [--strict-no-accent-purple]
            [--strict-warnings] [--skip-focus-ring] [--max-focus 10] [--webkit] [--json]

  perf      Cold boot, GPU backend, idle rAF, 1k/10k/50k/100k pan/zoom FPS, 8K PNG + WASM heap
            --url <url> [--out <dir>] [--nodes 1000,10000,50000,100000]
            [--frames 180] [--skip-8k] [--keep-8k] [--uncapped-fps] [--profile ...] [--json]

  e2e       Core flows, Auto Layout, Photo tools, BroadcastChannel, E2EE room, Agent RPC/MCP/revoke
            --url <url> [--out <dir>] [--only core,autolayout,photo,sync-bc,sync-e2ee,agent] [--json]

  all       Run shifts + lint + capture (+ optional --perf --e2e) and write unified report.json
            --url <url> --out <dir> [--perf] [--e2e] [--states core|all|...] [--themes ...] [--json]

States (${ALL_STATES.length}):
  ${ALL_STATES.map((s) => (s.core ? `${s.name}*` : s.name)).join(", ")}
  (* = included in "core")

Exit codes: 0 = pass, 1 = gate failure, 2 = usage/browser/infra error.`);
}

function formatShiftsSummary(r: ShiftsReport): string {
  const lines: string[] = [];
  lines.push(
    `CLS: load=${r.cls.maxLoadCls === "unsupported" ? "unsupported" : r.cls.maxLoadCls.toFixed(6)}, session=${r.cls.maxSessionCls === "unsupported" ? "unsupported" : r.cls.maxSessionCls.toFixed(6)} (tol ${r.thresholds.clsTol})`,
  );
  lines.push(
    `Anchors: ${r.anchors.checked} checked, max Δ=${r.anchors.maxDeltaPx.toFixed(2)}px (tol ${r.thresholds.shiftTolPx}px), violations=${r.anchors.violations.length}`,
  );
  for (const v of r.anchors.violations.slice(0, 20)) {
    lines.push(
      `  [SHIFT] ${v.viewport} | ${v.transition} | ${v.persistent ? "[anchor] " : ""}${v.anchor}: Δx=${v.dx} Δy=${v.dy} Δw=${v.dw} Δh=${v.dh} (max ${v.delta.toFixed(2)}px)`,
    );
  }
  if (r.anchors.violations.length > 20) {
    lines.push(`  ... +${r.anchors.violations.length - 20} more shift violation(s)`);
  }
  lines.push(`Result: ${r.passed ? "PASS" : "FAIL"} (${r.durationMs} ms)`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const asJson = boolFlag(flags, "json");

  if (cmd === "help" || boolFlag(flags, "help")) {
    printHelp();
    return 0;
  }

  if (cmd === "compare") {
    const report = await compareDirs({
      baseDir: reqFlag(flags, "base"),
      currDir: reqFlag(flags, "curr"),
      outDir: reqFlag(flags, "out"),
      shiftTol: numFlag(flags, "shift-tol", 0.5),
      pixelTol: numFlag(flags, "pixel-tol", 0.02),
      channelTol: numFlag(flags, "channel-tol", 2),
      clsTol: numFlag(flags, "cls-tol", 0.001),
      stripScale: strFlag(flags, "strip-scale") ? numFlag(flags, "strip-scale", 1) : undefined,
      embed: boolFlag(flags, "embed") ? true : boolFlag(flags, "no-embed") ? false : undefined,
    });
    if (asJson) console.log(JSON.stringify(report));
    else console.log(formatCompareTable(report));
    if (boolFlag(flags, "fail-on-shift") && !report.passed) return 1;
    return 0;
  }

  if (!["capture", "shifts", "lint", "perf", "e2e", "all"].includes(cmd)) {
    throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
  }

  const url = reqFlag(flags, "url");
  const dpr = numFlag(flags, "dpr", 2);
  const timeoutMs = numFlag(flags, "timeout", 15000);
  const offline = boolFlag(flags, "offline");
  const vpRaw = strFlag(flags, "viewports");
  const viewports = vpRaw ? parseViewports(vpRaw) : undefined;
  const themes = parseThemes(strFlag(flags, "themes"));

  const browser = await openBrowser(flags);
  try {
    if (cmd === "capture") {
      const manifest = await runCapture(browser, {
        url,
        outDir: reqFlag(flags, "out"),
        states: strFlag(flags, "states"),
        page: strFlag(flags, "page"),
        pages: strFlag(flags, "pages"),
        themes,
        viewports,
        dpr,
        offline,
        timeoutMs,
        settleMs: numFlag(flags, "settle", 120),
        freeze: !boolFlag(flags, "no-freeze"),
        strictNoAccentPurple: boolFlag(flags, "strict-no-accent-purple"),
      });
      if (asJson) {
        console.log(JSON.stringify(manifest));
      } else {
        console.log(`Captured ${manifest.captures.length} state(s) via ${browser.engine} ${browser.version} (${browser.profile}) in ${manifest.durationMs} ms -> ${manifest.outDir}`);
        for (const c of manifest.captures) {
          const warn = c.warnings.length ? ` [warn: ${c.warnings.join("; ")}]` : "";
          console.log(
            `  ${c.name.padEnd(28)} ${c.width}x${c.height}  anchors=${c.persistentCount}/${c.elementCount}  cls=${c.cls}  gpu=${c.gpuBackend}  lint=${c.lintCounts.errors}E/${c.lintCounts.warnings}W  via=${c.appliedVia}${warn}`,
          );
        }
      }
      return 0;
    }

    if (cmd === "shifts") {
      const report = await runShifts(browser, {
        url,
        outDir: strFlag(flags, "out"),
        viewports,
        dpr,
        shiftTol: numFlag(flags, "shift-tol", 0.5),
        clsTol: numFlag(flags, "cls-tol", 0.001),
        maxHover: numFlag(flags, "max-hover", 40),
        settleMs: numFlag(flags, "settle", 1000),
        fullMatrix: boolFlag(flags, "full-matrix"),
        offline,
        timeoutMs,
      });
      if (asJson) console.log(JSON.stringify(report));
      else console.log(formatShiftsSummary(report));
      return report.passed ? 0 : 1;
    }

    if (cmd === "lint") {
      const report = await runLint(browser, {
        url,
        outDir: strFlag(flags, "out"),
        states: strFlag(flags, "states"),
        page: strFlag(flags, "page"),
        pages: strFlag(flags, "pages"),
        themes,
        viewports,
        dpr,
        offline,
        strictNoAccentPurple: boolFlag(flags, "strict-no-accent-purple"),
        strictWarnings: boolFlag(flags, "strict-warnings"),
        skipFocusRing: boolFlag(flags, "skip-focus-ring"),
        maxFocus: numFlag(flags, "max-focus", 10),
        timeoutMs,
      });
      if (asJson) {
        console.log(JSON.stringify(report));
      } else {
        console.log(
          `Lint (${browser.engine} ${browser.version}): ${report.passed ? "PASS" : "FAIL"} — ${report.counts.errors} error(s), ${report.counts.warnings} warning(s) (${report.durationMs} ms)`,
        );
        console.log(formatLintSummary(report.violations));
      }
      return report.passed ? 0 : 1;
    }

    if (cmd === "perf") {
      const nodesRaw = strFlag(flags, "nodes");
      const nodes = nodesRaw
        ? nodesRaw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
        : undefined;
      const frames = numFlag(flags, "frames", 180);
      const report = await runPerf(browser, {
        url,
        outDir: strFlag(flags, "out"),
        dpr,
        nodes,
        panFrames: frames,
        zoomFrames: Math.round((frames * 2) / 3),
        skip8k: boolFlag(flags, "skip-8k"),
        keep8k: boolFlag(flags, "keep-8k"),
        timeoutMs,
        offline,
      });
      if (asJson) console.log(JSON.stringify(report));
      else console.log(formatPerfSummary(report));
      return report.passed ? 0 : 1;
    }

    if (cmd === "e2e") {
      const onlyRaw = strFlag(flags, "only");
      const only = onlyRaw
        ? (onlyRaw.split(",").map((s) => s.trim()).filter(Boolean) as E2eGroup[])
        : undefined;
      const report = await runE2e(browser, {
        url,
        outDir: strFlag(flags, "out"),
        dpr,
        only,
        timeoutMs,
        offline,
      });
      if (asJson) console.log(JSON.stringify(report));
      else console.log(formatE2eSummary(report));
      return report.passed ? 0 : 1;
    }

    // cmd === "all"
    const tAll = performance.now();
    const outDir = resolve(reqFlag(flags, "out"));
    mkdirSync(outDir, { recursive: true });

    const shifts = await runShifts(browser, {
      url,
      outDir,
      viewports,
      dpr,
      shiftTol: numFlag(flags, "shift-tol", 0.5),
      clsTol: numFlag(flags, "cls-tol", 0.001),
      maxHover: numFlag(flags, "max-hover", 40),
      settleMs: numFlag(flags, "settle", 1000),
      offline,
      timeoutMs,
    });

    const lint = await runLint(browser, {
      url,
      outDir,
      themes,
      viewports: viewports ?? [{ width: 1440, height: 900 }],
      dpr,
      offline,
      strictNoAccentPurple: boolFlag(flags, "strict-no-accent-purple"),
      strictWarnings: boolFlag(flags, "strict-warnings"),
      skipFocusRing: boolFlag(flags, "skip-focus-ring"),
      timeoutMs,
    });

    const shotsDir = join(outDir, "shots");
    const capture = await runCapture(browser, {
      url,
      outDir: shotsDir,
      states: strFlag(flags, "states"),
      page: strFlag(flags, "page"),
      pages: strFlag(flags, "pages"),
      themes,
      viewports: viewports ?? [{ width: 1440, height: 900 }],
      dpr,
      offline,
      timeoutMs,
      settleMs: numFlag(flags, "settle", 120),
      freeze: !boolFlag(flags, "no-freeze"),
    });

    let perf: PerfReport | null = null;
    if (boolFlag(flags, "perf")) {
      perf = await runPerf(browser, {
        url,
        outDir,
        dpr,
        skip8k: boolFlag(flags, "skip-8k"),
        keep8k: boolFlag(flags, "keep-8k"),
        timeoutMs,
        offline,
      });
    }

    let e2e: E2eReport | null = null;
    if (boolFlag(flags, "e2e")) {
      e2e = await runE2e(browser, { url, outDir, dpr, timeoutMs, offline });
    }

    const passed =
      shifts.passed &&
      lint.passed &&
      (perf ? perf.passed : true) &&
      (e2e ? e2e.passed : true);

    const firstShot = capture.captures[0];
    const unified = {
      schema: "bd-ui-audit/v1",
      timestamp: new Date().toISOString(),
      host: {
        os: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model ?? "unknown",
        bun: Bun.version,
      },
      browser: {
        engine: browser.engine,
        version: browser.version,
        profile: browser.profile,
        backend: perf?.gpu.kind ?? firstShot?.gpuBackend ?? "unknown",
        adapter: perf?.gpu.adapter ?? "",
      },
      passed,
      durationMs: Math.round(performance.now() - tAll),
      counts: {
        errors: lint.counts.errors + shifts.anchors.violations.length + (e2e?.counts.fail ?? 0),
        warnings: lint.counts.warnings,
        shots: capture.captures.length,
        diffsFailed: 0,
      },
      cls: {
        load: shifts.cls.maxLoadCls,
        maxSession: shifts.cls.maxSessionCls,
        supported: shifts.cls.supported,
      },
      anchors: {
        thresholdPx: shifts.thresholds.shiftTolPx,
        checked: shifts.anchors.checked,
        maxDeltaPx: shifts.anchors.maxDeltaPx,
        violations: shifts.anchors.violations,
      },
      lint: { counts: lint.counts, violations: lint.violations },
      hygiene: lint.hygiene,
      shots: capture.captures.map((c) => ({
        name: c.name,
        path: `shots/${c.png}`,
        layout: `shots/${c.layout}`,
        w: c.width,
        h: c.height,
      })),
      perf: perf ? { coldBoot: perf.coldBoot, idle: perf.idle, panZoom: perf.panZoom, image8k: perf.image8k } : { panZoom: [], image8k: null },
      e2e: e2e ? { passed: e2e.passed, counts: e2e.counts, checks: e2e.checks } : null,
    };
    writeFileSync(join(outDir, "report.json"), JSON.stringify(unified, null, 2));

    if (asJson) {
      console.log(JSON.stringify(unified));
    } else {
      console.log("=== SHIFTS ===");
      console.log(formatShiftsSummary(shifts));
      console.log("\n=== LINT ===");
      console.log(`${lint.passed ? "PASS" : "FAIL"} — ${lint.counts.errors}E / ${lint.counts.warnings}W`);
      if (lint.violations.length) console.log(formatLintSummary(lint.violations, 20));
      console.log(`\n=== CAPTURE ===\n${capture.captures.length} shot(s) -> ${shotsDir}`);
      if (perf) {
        console.log("\n=== PERF ===");
        console.log(formatPerfSummary(perf));
      }
      if (e2e) {
        console.log("\n=== E2E ===");
        console.log(formatE2eSummary(e2e));
      }
      console.log(`\nOverall: ${passed ? "PASS" : "FAIL"} (${unified.durationMs} ms) -> ${join(outDir, "report.json")}`);
    }
    return passed ? 0 : 1;
  } finally {
    await browser.close();
  }
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[ui-audit] error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    });
}