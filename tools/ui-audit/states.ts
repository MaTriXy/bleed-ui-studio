// Catalog of all Bleed pages/states,
// deterministic navigation/interaction helpers, and readiness waiters.

import { type AuditPage, MOD_META, type Viewport } from "./cdp.ts";
import { WAIT_TWO_RAFS_SCRIPT } from "./inject.ts";

export interface StateApplyResult {
  appliedVia: "url" | "dom" | "debug" | "fallback";
  warnings: string[];
}

export interface StateContext {
  baseUrl: string;
  theme: "dark" | "light";
  viewport: Viewport;
  timeoutMs: number;
}

export interface StateSpec {
  name: string;
  description: string;
  core?: boolean;
  path?: string;
  query?: Record<string, string>;
  keepPointer?: boolean;
  apply?: (page: AuditPage, ctx: StateContext) => Promise<StateApplyResult>;
}

export const DEFAULT_VIEWPORTS: readonly Viewport[] = [
  { width: 1024, height: 768 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
];

export function parseViewports(raw: string): Viewport[] {
  const out: Viewport[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)[xX×](\d+)$/);
    if (!m) throw new Error(`Invalid viewport "${part}" (expected WxH, e.g. 1440x900)`);
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width < 200 || height < 200 || width > 8192 || height > 8192) {
      throw new Error(`Viewport out of bounds: ${part}`);
    }
    out.push({ width, height });
  }
  if (out.length === 0) throw new Error("At least one viewport is required");
  return out;
}

export function formatViewport(vp: Viewport): string {
  return `${vp.width}x${vp.height}`;
}

export async function waitTwoRafs(page: AuditPage): Promise<void> {
  await page.eval(WAIT_TWO_RAFS_SCRIPT);
}

// Waits for document load, fonts.ready, and Bleed's data-ready / debug hook
// (without stalling plain HTML pages that don't expose data-ready).
export async function waitForAppReady(page: AuditPage, timeoutMs = 12000): Promise<{
  readySignal: string;
  waitedMs: number;
}> {
  const t0 = performance.now();
  const signal = await page.eval<string>(`(async () => {
    const deadline = performance.now() + ${Math.max(500, timeoutMs)};
    const rawRaf = (window.__bdAudit && window.__bdAudit.rawRaf) || window.requestAnimationFrame.bind(window);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const raf = (cb) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; cb(); } }, document.hidden ? 60 : 1000);
      rawRaf(() => { if (!done) { done = true; clearTimeout(t); cb(); } });
    };

    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready.catch(() => {}), sleep(Math.min(4000, ${timeoutMs}))]);
    }

    const hook = window.__bdDebug || window.__BD_QA__;
    if (hook && hook.ready && typeof hook.ready.then === "function") {
      const rem = Math.max(200, deadline - performance.now());
      const ok = await Promise.race([hook.ready.then(() => true).catch(() => false), sleep(rem).then(() => false)]);
      await new Promise((r) => raf(() => raf(r)));
      return ok ? "hook.ready" : "hook.ready-timeout";
    }

    const getReady = () => {
      const app = document.querySelector(".bd-app");
      return (
        app?.getAttribute("data-ready") ??
        document.documentElement.getAttribute("data-ready") ??
        document.body?.getAttribute("data-ready") ??
        null
      );
    };
    const isBooting = () => {
      const app = document.querySelector(".bd-app");
      return Boolean(app && app.hasAttribute("data-booting"));
    };

    const initial = getReady();
    if (initial === "true") {
      await new Promise((r) => raf(() => raf(r)));
      return "data-ready";
    }
    if (initial === "false" || isBooting() || document.querySelector('script[src*="blood"], script[src*="bd-"]')) {
      while (performance.now() < deadline) {
        const h = window.__bdDebug || window.__BD_QA__;
        if (h && h.ready && typeof h.ready.then === "function") {
          const rem = Math.max(100, deadline - performance.now());
          await Promise.race([h.ready.catch(() => {}), sleep(rem)]);
          await new Promise((r) => raf(() => raf(r)));
          return "hook.ready";
        }
        if (getReady() === "true" && !isBooting()) {
          await new Promise((r) => raf(() => raf(r)));
          return "data-ready";
        }
        await sleep(50);
      }
      await new Promise((r) => raf(() => raf(r)));
      return "data-ready-timeout";
    }

    await new Promise((r) => raf(() => raf(r)));
    return "fonts+raf";
  })()`, timeoutMs + 5000);

  return { readySignal: signal, waitedMs: Math.round(performance.now() - t0) };
}

export async function findElementCenter(
  page: AuditPage,
  selectors: string[],
  textMatch?: string,
): Promise<{ x: number; y: number; selector: string } | null> {
  return await page.eval<{ x: number; y: number; selector: string } | null>(`(() => {
    const sels = ${JSON.stringify(selectors)};
    const needle = ${JSON.stringify(textMatch ? textMatch.toLowerCase() : null)};
    for (const sel of sels) {
      let list;
      try { list = document.querySelectorAll(sel); } catch { continue; }
      for (const el of list) {
        if (el.closest('.bd-belt-row[data-active="false"], [data-state="closed"], [hidden], [inert]')) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        if (needle) {
          const hay = ((el.getAttribute("aria-label") || "") + " " + (el.getAttribute("data-label") || "") + " " + (el.textContent || "")).trim().toLowerCase();
          if (!hay.includes(needle)) continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) continue;
        return { x, y, selector: sel };
      }
    }
    return null;
  })()`);
}

export async function clickFirst(
  page: AuditPage,
  selectors: string[],
  textMatch?: string,
): Promise<boolean> {
  const pt = await findElementCenter(page, selectors, textMatch);
  if (!pt) return false;
  await page.click(pt.x, pt.y);
  await waitTwoRafs(page);
  return true;
}

export async function callDebugHook(
  page: AuditPage,
  methods: string[],
  args: unknown[],
): Promise<boolean> {
  return await page.eval<boolean>(`(async () => {
    const h = window.__bdDebug || window.__BD_QA__;
    if (!h) return false;
    const names = ${JSON.stringify(methods)};
    const args = ${JSON.stringify(args)};
    for (const n of names) {
      if (typeof h[n] === "function") {
        await h[n](...args);
        return true;
      }
    }
    return false;
  })()`);
}

export async function applyTheme(page: AuditPage, theme: "dark" | "light"): Promise<void> {
  await page.setColorScheme(theme);
  const used = await callDebugHook(page, ["setTheme"], [theme]);
  if (!used) {
    await page.eval(`(() => {
      const cur = document.documentElement.getAttribute("data-theme");
      if (cur !== ${JSON.stringify(theme)}) {
        document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)});
      }
    })()`);
  }
  await waitTwoRafs(page);
}

async function selectLayerKind(page: AuditPage, kind: string): Promise<StateApplyResult> {
  const clicked = await clickFirst(page, [
    `.bd-layer[data-kind="${kind}"]`,
    `[data-layer-kind="${kind}"]`,
    `[role="treeitem"][data-kind="${kind}"]`,
  ]);
  if (clicked) return { appliedVia: "dom", warnings: [] };
  if (await callDebugHook(page, ["selectKind", "selectByKind"], [kind])) {
    await waitTwoRafs(page);
    return { appliedVia: "debug", warnings: [] };
  }
  if (await callDebugHook(page, ["setState"], [`${kind}-selected`])) {
    await waitTwoRafs(page);
    return { appliedVia: "debug", warnings: [] };
  }
  return { appliedVia: "fallback", warnings: [`No visible layer of kind "${kind}" found`] };
}

async function switchMode(page: AuditPage, mode: "draw" | "design" | "photo" | "dev"): Promise<StateApplyResult> {
  const label = mode === "dev" ? "Code" : mode[0]!.toUpperCase() + mode.slice(1);
  const clicked = await clickFirst(page, [
    `.bd-mode[aria-label="${label}"]`,
    `.bd-mode[data-mode="${mode}"]`,
    `[role="radio"][aria-label="${label}"]`,
    `[data-action="mode-${mode}"]`,
  ]);
  if (clicked) return { appliedVia: "dom", warnings: [] };
  if (await callDebugHook(page, ["setMode"], [mode])) {
    await waitTwoRafs(page);
    return { appliedVia: "debug", warnings: [] };
  }
  return { appliedVia: "fallback", warnings: [`Mode control "${label}" not found`] };
}

async function switchRail(page: AuditPage, label: string): Promise<StateApplyResult> {
  const clicked = await clickFirst(
    page,
    [
      `.bd-rail-item[aria-label="${label}"]`,
      `.bd-rail-item[data-rail="${label.toLowerCase()}"]`,
      `.bd-rail-item`,
      `.bd-rail [role="tab"]`,
    ],
    label,
  );
  if (clicked) return { appliedVia: "dom", warnings: [] };
  if (await callDebugHook(page, ["setRail", "openRail"], [label.toLowerCase()])) {
    await waitTwoRafs(page);
    return { appliedVia: "debug", warnings: [] };
  }
  return { appliedVia: "fallback", warnings: [`Rail item "${label}" not found`] };
}

export const ALL_STATES: readonly StateSpec[] = [
  {
    name: "home",
    description: "File library / home view",
    query: { view: "home" },
    apply: async (page) => {
      const hasHome = await page.eval<boolean>(`Boolean(document.querySelector(".bd-home"))`);
      if (hasHome) return { appliedVia: "url", warnings: [] };
      if (await clickFirst(page, [".bd-crumb", '[aria-label="Home"]', '[data-action="home"]'])) {
        return { appliedVia: "dom", warnings: [] };
      }
      if (await callDebugHook(page, ["setView", "setState"], ["home"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "url", warnings: [] };
    },
  },
  {
    name: "page-empty",
    description: "Default page with nothing selected",
    core: true,
    query: { sample: "default" },
    apply: async (page) => {
      await callDebugHook(page, ["select", "clearSelection"], [null]);
      await page.keyPress("Escape");
      await waitTwoRafs(page);
      return { appliedVia: "url", warnings: [] };
    },
  },
  {
    name: "frame-selected",
    description: "Frame selected, Design inspector",
    core: true,
    query: { sample: "default" },
    apply: (page) => selectLayerKind(page, "frame"),
  },
  {
    name: "rect-selected",
    description: "Rectangle selected, Design inspector",
    core: true,
    query: { sample: "default" },
    apply: (page) => selectLayerKind(page, "rect"),
  },
  {
    name: "text-selected",
    description: "Text node selected, Typography inspector",
    core: true,
    query: { sample: "default" },
    apply: (page) => selectLayerKind(page, "text"),
  },
  {
    name: "car-avatars",
    description: "Multi-image car-avatars sample page",
    query: { sample: "car-avatars" },
    apply: async (page) => {
      if (await clickFirst(page, [".bd-pages-list .bd-item"], "avatar")) {
        return { appliedVia: "dom", warnings: [] };
      }
      if (await callDebugHook(page, ["loadSample", "setState"], ["car-avatars"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "url", warnings: [] };
    },
  },
  {
    name: "showcase",
    description: "Rich showcase sample document",
    query: { sample: "showcase" },
    apply: async (page) => {
      if (await callDebugHook(page, ["loadSample"], ["showcase"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "url", warnings: [] };
    },
  },
  {
    name: "photo-mode",
    description: "Photo editing mode",
    core: true,
    query: { sample: "photo", mode: "photo" },
    apply: (page) => switchMode(page, "photo"),
  },
  {
    name: "photo-selection",
    description: "Photo mode with active marquee/lasso selection",
    query: { sample: "photo", mode: "photo" },
    apply: async (page) => {
      const m = await switchMode(page, "photo");
      if (await callDebugHook(page, ["setState"], ["photo-selection"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      const picked = await clickFirst(page, [
        '.bd-tool[aria-label*="Marquee" i]',
        '.bd-tool[aria-label*="Lasso" i]',
        '.bd-tool[aria-label*="Select" i]',
        '[data-tool="marquee"]',
        '[data-tool="lasso"]',
      ]);
      const stage = await findElementCenter(page, [".bd-stage", ".bd-canvas"]);
      if (stage) {
        await page.drag({ x: stage.x - 80, y: stage.y - 60 }, { x: stage.x + 80, y: stage.y + 60 }, 6);
        await waitTwoRafs(page);
      }
      return {
        appliedVia: picked ? "dom" : m.appliedVia,
        warnings: picked ? [] : [...m.warnings, "Photo selection tool not found"],
      };
    },
  },
  {
    name: "photo-curves",
    description: "Photo mode with Curves adjustment open",
    query: { sample: "photo", mode: "photo" },
    apply: async (page) => {
      const m = await switchMode(page, "photo");
      if (await callDebugHook(page, ["openAdjustment", "setState"], ["photo-curves"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      const opened = await clickFirst(
        page,
        ['[data-adj="curves"]', '[aria-label*="Curves" i]', ".bd-adj-head", "button"],
        "curves",
      );
      if (opened) return { appliedVia: "dom", warnings: [] };
      const added = await clickFirst(page, ['[aria-label*="Add adjustment" i]', '[data-action="add-adjustment"]']);
      if (added && (await clickFirst(page, [".bd-menu-item", '[role="menuitem"]', "button"], "curves"))) {
        return { appliedVia: "dom", warnings: [] };
      }
      return { appliedVia: m.appliedVia, warnings: [...m.warnings, "Curves adjustment control not found"] };
    },
  },
  {
    name: "draw-mode",
    description: "Draw / vector illustration mode",
    query: { mode: "draw" },
    apply: (page) => switchMode(page, "draw"),
  },
  {
    name: "dev-mode",
    description: "Code / inspect mode",
    core: true,
    query: { sample: "default", mode: "code" },
    apply: async (page) => {
      await selectLayerKind(page, "frame");
      return await switchMode(page, "dev");
    },
  },
  {
    name: "prototype-tab",
    description: "Right panel Prototype tab",
    core: true,
    query: { sample: "default", tab: "prototype" },
    apply: async (page) => {
      await selectLayerKind(page, "frame");
      const clicked = await clickFirst(
        page,
        ['.bd-tab[data-label="Prototype"]', '.bd-tab[aria-label="Prototype"]', '.bd-tabrow [role="tab"]', ".bd-tab"],
        "prototype",
      );
      if (clicked) return { appliedVia: "dom", warnings: [] };
      if (await callDebugHook(page, ["setTab"], ["prototype"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Prototype tab not found"] };
    },
  },
  {
    name: "present",
    description: "Prototype presentation player",
    query: { sample: "default", view: "present" },
    apply: async (page) => {
      const has = await page.eval<boolean>(`Boolean(document.querySelector(".bd-present"))`);
      if (has) return { appliedVia: "url", warnings: [] };
      if (await clickFirst(page, ['[aria-label="Present"]', '[data-action="present"]'])) {
        return { appliedVia: "dom", warnings: [] };
      }
      if (await callDebugHook(page, ["setView", "setState"], ["present"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Present button not found"] };
    },
  },
  {
    name: "rail-agents",
    description: "Left rail: Agents panel",
    query: { rail: "agents" },
    apply: (page) => switchRail(page, "Agents"),
  },
  {
    name: "rail-assets",
    description: "Left rail: Assets panel",
    query: { rail: "assets" },
    apply: (page) => switchRail(page, "Assets"),
  },
  {
    name: "rail-tools",
    description: "Left rail: Tools panel",
    query: { rail: "tools" },
    apply: (page) => switchRail(page, "Tools"),
  },
  {
    name: "variables",
    description: "Variables panel / view",
    core: true,
    query: { sample: "default", rail: "variables" },
    apply: (page) => switchRail(page, "Variables"),
  },
  {
    name: "color-picker",
    description: "Color picker popover open",
    query: { sample: "default" },
    apply: async (page) => {
      await selectLayerKind(page, "rect");
      const clicked = await clickFirst(page, [
        ".bd-paint-swatch button",
        ".bd-paint-swatch .bd-swatch",
        ".bd-paint-swatch",
        ".bd-inspector .bd-swatch",
        '[aria-label*="Fill color" i]',
        '[aria-label*="Pick color" i]',
        "[data-swatch]",
      ]);
      if (clicked) return { appliedVia: "dom", warnings: [] };
      if (await callDebugHook(page, ["openOverlay", "setState"], ["color-picker"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Color swatch trigger not found"] };
    },
  },
  {
    name: "font-picker",
    description: "Font picker popover open",
    query: { sample: "default" },
    apply: async (page) => {
      await selectLayerKind(page, "text");
      const clicked = await clickFirst(page, [
        '[aria-label*="Font family" i]',
        '[aria-label*="Choose font" i]',
        '[data-action="font-picker"]',
        '[data-field="font-family"]',
        ".bd-inspector .bd-select",
      ]);
      if (clicked) return { appliedVia: "dom", warnings: [] };
      if (await callDebugHook(page, ["openOverlay", "setState"], ["font-picker"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Font picker trigger not found"] };
    },
  },
  {
    name: "cmd-k",
    description: "Quick actions / Cmd+K palette",
    query: { sample: "default" },
    apply: async (page) => {
      if (await clickFirst(page, ['.bd-tool[aria-label="Actions"]', '[aria-label*="Quick actions" i]', '[data-action="cmd-k"]'])) {
        return { appliedVia: "dom", warnings: [] };
      }
      await page.keyPress("k", { modifiers: MOD_META });
      await waitTwoRafs(page);
      const open = await page.eval<boolean>(`Boolean(document.querySelector(".bd-quick, [data-overlay='cmd-k']"))`);
      if (open) return { appliedVia: "dom", warnings: [] };
      if (await callDebugHook(page, ["openOverlay", "setState"], ["cmd-k"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Cmd+K palette did not open"] };
    },
  },
  {
    name: "share-modal",
    description: "Share / collaboration dialog",
    query: { sample: "default" },
    apply: async (page) => {
      const clicked = await clickFirst(
        page,
        ['.bd-topbar button[data-variant="primary"]', '[aria-label="Share"]', '[data-action="share"]', ".bd-topbar button", "button"],
        "share",
      );
      if (clicked) return { appliedVia: "dom", warnings: [] };
      if (await callDebugHook(page, ["openOverlay", "setState"], ["share-modal"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Share button not found"] };
    },
  },
  {
    name: "context-menu",
    description: "Canvas right-click context menu",
    query: { sample: "default" },
    keepPointer: true,
    apply: async (page) => {
      const pt = await findElementCenter(page, [".bd-stage", ".bd-canvas", "main", "body"]);
      if (pt) {
        await page.click(pt.x, pt.y, { button: "right" });
        await waitTwoRafs(page);
        const open = await page.eval<boolean>(`Boolean(document.querySelector('.bd-menu, [role="menu"]'))`);
        if (open) return { appliedVia: "dom", warnings: [] };
      }
      if (await callDebugHook(page, ["openOverlay", "setState"], ["context-menu"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      return { appliedVia: "fallback", warnings: ["Context menu did not open"] };
    },
  },
  {
    name: "design-system",
    description: "Live pkg/uikit design system showcase (?view=ds)",
    core: true,
    query: { view: "ds" },
    apply: async () => ({ appliedVia: "url", warnings: [] }),
  },
  {
    name: "floating-panels",
    description: "Floating inset side docks (data-panels=floating)",
    query: { sample: "default", panels: "floating" },
    apply: async (page) => {
      const isFloat = await page.eval<boolean>(`document.querySelector(".bd-app")?.getAttribute("data-panels") === "floating"`);
      if (isFloat) return { appliedVia: "url", warnings: [] };
      if (await callDebugHook(page, ["setPanels"], ["floating"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      const changed = await page.eval<boolean>(`(() => {
        const app = document.querySelector(".bd-app");
        if (!app) return false;
        app.setAttribute("data-panels", "floating");
        return true;
      })()`);
      await waitTwoRafs(page);
      return changed
        ? { appliedVia: "fallback", warnings: ["Set data-panels=floating directly on .bd-app"] }
        : { appliedVia: "fallback", warnings: [".bd-app not found"] };
    },
  },
  {
    name: "minimized-ui",
    description: "Minimized UI with mini bars (data-ui=minimized)",
    query: { sample: "default", ui: "minimized" },
    apply: async (page) => {
      const isMin = await page.eval<boolean>(`document.querySelector(".bd-app")?.getAttribute("data-ui") === "minimized"`);
      if (isMin) return { appliedVia: "url", warnings: [] };
      if (await clickFirst(page, ['[aria-label="Minimize UI"]', '[data-action="minimize-ui"]'])) {
        return { appliedVia: "dom", warnings: [] };
      }
      await page.keyPress("\\", { modifiers: MOD_META });
      await waitTwoRafs(page);
      if (await page.eval<boolean>(`document.querySelector(".bd-app")?.getAttribute("data-ui") === "minimized"`)) {
        return { appliedVia: "dom", warnings: [] };
      }
      if (await callDebugHook(page, ["setUi"], ["minimized"])) {
        return { appliedVia: "debug", warnings: [] };
      }
      const changed = await page.eval<boolean>(`(() => {
        const app = document.querySelector(".bd-app");
        if (!app) return false;
        app.setAttribute("data-ui", "minimized");
        return true;
      })()`);
      await waitTwoRafs(page);
      return changed
        ? { appliedVia: "fallback", warnings: ["Set data-ui=minimized directly on .bd-app"] }
        : { appliedVia: "fallback", warnings: [".bd-app not found"] };
    },
  },
];

export const STATE_MAP = new Map<string, StateSpec>(ALL_STATES.map((s) => [s.name, s]));

function slugifyPagePath(raw: string): string {
  const cleaned = raw
    .replace(/^https?:\/\/[^/]+/i, "")
    .replace(/^[/?#]+/, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return cleaned ? `page-${cleaned.slice(0, 60)}` : "page-root";
}

export function resolveStates(opts: {
  states?: string;
  page?: string;
  pages?: string;
}): StateSpec[] {
  const out: StateSpec[] = [];
  const seen = new Set<string>();
  const add = (s: StateSpec) => {
    let name = s.name;
    let i = 2;
    while (seen.has(name)) name = `${s.name}-${i++}`;
    seen.add(name);
    out.push(name === s.name ? s : { ...s, name });
  };

  const hasCustomPages = Boolean(opts.page || opts.pages);
  const spec = opts.states ?? (hasCustomPages ? "" : "core");

  if (spec) {
    if (spec === "all") {
      for (const s of ALL_STATES) add(s);
    } else if (spec === "core") {
      for (const s of ALL_STATES) if (s.core) add(s);
    } else {
      for (const raw of spec.split(",").map((x) => x.trim()).filter(Boolean)) {
        const found = STATE_MAP.get(raw);
        if (!found) {
          throw new Error(
            `Unknown state "${raw}". Available: ${ALL_STATES.map((s) => s.name).join(", ")}`,
          );
        }
        add(found);
      }
    }
  }

  const rawPages: string[] = [];
  if (opts.page) rawPages.push(opts.page);
  if (opts.pages) {
    for (const p of opts.pages.split(",").map((x) => x.trim()).filter(Boolean)) {
      rawPages.push(p);
    }
  }
  for (const entry of rawPages) {
    // Supports "label=/path?a=1" as well as plain "/?a=1" (only treat '=' before '/' as label).
    const eq = entry.indexOf("=");
    const slash = entry.indexOf("/");
    const q = entry.indexOf("?");
    let name: string;
    let path: string;
    if (eq > 0 && (slash === -1 || eq < slash) && (q === -1 || eq < q)) {
      name = entry.slice(0, eq).trim().replace(/[^a-zA-Z0-9_-]+/g, "-");
      path = entry.slice(eq + 1).trim();
    } else {
      path = entry;
      name = slugifyPagePath(entry);
    }
    add({
      name,
      description: `Custom page ${path}`,
      path,
    });
  }

  if (out.length === 0) {
    throw new Error("No states or pages selected to capture");
  }
  return out;
}

export function buildStateUrl(
  baseUrl: string,
  state: StateSpec,
  theme: "dark" | "light",
  includeQa = true,
): string {
  const u = state.path ? new URL(state.path, baseUrl) : new URL(baseUrl);
  if (state.query) {
    for (const [k, v] of Object.entries(state.query)) {
      if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    }
  }
  if (!state.path && !u.searchParams.has("theme")) {
    u.searchParams.set("theme", theme);
  }
  if (includeQa && !state.path && !u.searchParams.has("qa")) {
    u.searchParams.set("qa", "1");
  }
  return u.toString();
}

export function makeShotName(
  stateName: string,
  theme: "dark" | "light",
  viewport: Viewport,
  multiTheme: boolean,
  multiViewport: boolean,
): string {
  let name = stateName;
  if (multiTheme) name += `--${theme}`;
  if (multiViewport) name += `--${formatViewport(viewport)}`;
  return name;
}