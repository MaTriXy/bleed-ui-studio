// Layout-shift diff (sub-pixel anchor rects + CLS delta) and PNG pixel-diff
// (dimmed grayscale + #ff3ec8 magenta diff and before|after|diff strips).

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { AnchorRecord, ClsSummary, LayoutSnapshot, Rect } from "./inject.ts";
import { type DiffBbox, decodePng, diffPng, encodePng, makeStrip } from "./png.ts";
import { renderCompareHtml } from "./report.ts";

export interface ElementShift {
  key: string;
  selector: string;
  label: string;
  persistent: boolean;
  before: Rect;
  after: Rect;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  maxDelta: number;
  axis: "x" | "y" | "w" | "h";
}

export interface AnchorSummary {
  key: string;
  selector: string;
  label: string;
  persistent: boolean;
  rect: Rect;
}

export interface LayoutDiffResult {
  checked: number;
  maxDeltaPx: number;
  maxPersistentDeltaPx: number;
  shifted: ElementShift[];
  persistentShiftedCount: number;
  added: AnchorSummary[];
  removed: AnchorSummary[];
  persistentAddedCount: number;
  persistentRemovedCount: number;
  clsBase: number | "unsupported" | null;
  clsCurr: number | "unsupported" | null;
  clsDelta: number | null;
  lintBase: { errors: number; warnings: number } | null;
  lintCurr: { errors: number; warnings: number } | null;
  currClsEntries: ClsSummary["entries"];
}

export interface PixelDiffSummary {
  totalPixels: number;
  changedPixels: number;
  changedPct: number;
  changedRatio: number;
  maxChannelDelta: number;
  meanChannelDelta: number;
  bbox: DiffBbox | null;
  sizeMismatch: boolean;
  baseSize: { width: number; height: number };
  currSize: { width: number; height: number };
}

export interface StateCompareResult {
  name: string;
  state: string;
  theme?: string;
  viewport?: string;
  passed: boolean;
  shiftFailed: boolean;
  pixelFailed: boolean;
  clsFailed: boolean;
  reasons: string[];
  layout: LayoutDiffResult | null;
  pixel: PixelDiffSummary | null;
  files: {
    basePng: string | null;
    currPng: string | null;
    diffPng: string | null;
    stripPng: string | null;
  };
  // Resolved URIs for index.html (data: URI when embedded, else relative to reportDir).
  viewer?: {
    base?: string;
    curr?: string;
    diff?: string;
    strip?: string;
  };
}

export interface CompareReport {
  schema: "bd-ui-audit-compare/v1";
  timestamp: string;
  baseDir: string;
  currDir: string;
  outDir: string;
  thresholds: {
    shiftTolPx: number;
    pixelTolPct: number;
    channelTol: number;
    clsTol: number;
  };
  passed: boolean;
  summary: {
    total: number;
    passed: number;
    failed: number;
    shiftedStates: number;
    pixelFailedStates: number;
    maxDeltaPx: number;
    maxChangedPct: number;
    onlyInBase: string[];
    onlyInCurr: string[];
  };
  states: StateCompareResult[];
  durationMs: number;
}

export interface CompareOptions {
  baseDir: string;
  currDir: string;
  outDir: string;
  shiftTol?: number;
  pixelTol?: number;
  channelTol?: number;
  clsTol?: number;
  stripScale?: number;
  embed?: boolean;
}

interface CapturedLayoutFile extends LayoutSnapshot {
  lint?: { counts?: { errors: number; warnings: number } };
  lintCounts?: { errors: number; warnings: number };
}

interface ManifestEntry {
  name: string;
  state?: string;
  theme?: string;
  viewport?: string;
  png?: string;
  layout?: string;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function diffAnchorMaps(
  baseEls: Record<string, AnchorRecord>,
  currEls: Record<string, AnchorRecord>,
  shiftTol = 0.5,
  opts: { persistentOnly?: boolean; ignoreKeys?: Set<string> } = {},
): {
  checked: number;
  maxDeltaPx: number;
  maxPersistentDeltaPx: number;
  shifted: ElementShift[];
  persistentShiftedCount: number;
  added: AnchorSummary[];
  removed: AnchorSummary[];
  persistentAddedCount: number;
  persistentRemovedCount: number;
} {
  const shifted: ElementShift[] = [];
  const added: AnchorSummary[] = [];
  const removed: AnchorSummary[] = [];
  let checked = 0;
  let maxDeltaPx = 0;
  let maxPersistentDeltaPx = 0;
  let persistentShiftedCount = 0;
  let persistentAddedCount = 0;
  let persistentRemovedCount = 0;

  for (const [key, b] of Object.entries(baseEls)) {
    if (opts.ignoreKeys?.has(key)) continue;
    if (opts.persistentOnly && !b.persistent) continue;
    const c = currEls[key];
    if (!c) {
      removed.push({ key, selector: b.selector, label: b.label, persistent: b.persistent, rect: b.rect });
      if (b.persistent) persistentRemovedCount++;
      continue;
    }
    checked++;
    const dx = r3(c.rect.x - b.rect.x);
    const dy = r3(c.rect.y - b.rect.y);
    const dw = r3(c.rect.w - b.rect.w);
    const dh = r3(c.rect.h - b.rect.h);
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    const adw = Math.abs(dw);
    const adh = Math.abs(dh);
    let maxDelta = adx;
    let axis: "x" | "y" | "w" | "h" = "x";
    if (ady > maxDelta) {
      maxDelta = ady;
      axis = "y";
    }
    if (adw > maxDelta) {
      maxDelta = adw;
      axis = "w";
    }
    if (adh > maxDelta) {
      maxDelta = adh;
      axis = "h";
    }
    maxDelta = r3(maxDelta);
    const isPersistent = b.persistent || c.persistent;
    if (maxDelta > maxDeltaPx) maxDeltaPx = maxDelta;
    if (isPersistent && maxDelta > maxPersistentDeltaPx) maxPersistentDeltaPx = maxDelta;
    if (maxDelta > shiftTol) {
      if (isPersistent) persistentShiftedCount++;
      shifted.push({
        key,
        selector: c.selector || b.selector,
        label: c.label || b.label,
        persistent: isPersistent,
        before: b.rect,
        after: c.rect,
        dx,
        dy,
        dw,
        dh,
        maxDelta,
        axis,
      });
    }
  }

  for (const [key, c] of Object.entries(currEls)) {
    if (opts.ignoreKeys?.has(key)) continue;
    if (opts.persistentOnly && !c.persistent) continue;
    if (!baseEls[key]) {
      added.push({ key, selector: c.selector, label: c.label, persistent: c.persistent, rect: c.rect });
      if (c.persistent) persistentAddedCount++;
    }
  }

  shifted.sort((a, b) => {
    if (b.maxDelta !== a.maxDelta) return b.maxDelta - a.maxDelta;
    if (a.persistent !== b.persistent) return a.persistent ? -1 : 1;
    return a.key.localeCompare(b.key);
  });

  return {
    checked,
    maxDeltaPx,
    maxPersistentDeltaPx,
    shifted,
    persistentShiftedCount,
    added,
    removed,
    persistentAddedCount,
    persistentRemovedCount,
  };
}

export function diffLayouts(
  base: CapturedLayoutFile,
  curr: CapturedLayoutFile,
  shiftTol = 0.5,
): LayoutDiffResult {
  const res = diffAnchorMaps(base.elements ?? {}, curr.elements ?? {}, shiftTol);
  const clsBase = base.cls ? base.cls.cls : null;
  const clsCurr = curr.cls ? curr.cls.cls : null;
  const clsDelta =
    typeof clsBase === "number" && typeof clsCurr === "number"
      ? Math.round((clsCurr - clsBase) * 1e6) / 1e6
      : null;
  const lintBase = base.lintCounts ?? base.lint?.counts ?? null;
  const lintCurr = curr.lintCounts ?? curr.lint?.counts ?? null;
  return {
    ...res,
    clsBase,
    clsCurr,
    clsDelta,
    lintBase: lintBase ? { errors: lintBase.errors, warnings: lintBase.warnings } : null,
    lintCurr: lintCurr ? { errors: lintCurr.errors, warnings: lintCurr.warnings } : null,
    currClsEntries: curr.cls?.entries ?? [],
  };
}

function discoverCaptures(dir: string): Map<string, ManifestEntry> {
  if (!existsSync(dir)) {
    throw new Error(`Capture directory does not exist: ${dir}`);
  }
  const map = new Map<string, ManifestEntry>();
  const manifestPath = join(dir, "manifest.json");
  if (existsSync(manifestPath)) {
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        captures?: ManifestEntry[];
        shots?: ManifestEntry[];
      };
      const items = m.captures ?? m.shots ?? [];
      for (const item of items) {
        if (!item?.name) continue;
        map.set(item.name, {
          name: item.name,
          state: item.state ?? item.name,
          theme: item.theme,
          viewport: item.viewport,
          png: item.png ?? `${item.name}.png`,
          layout: item.layout ?? `${item.name}.layout.json`,
        });
      }
    } catch {
      // fall through to directory scan
    }
  }
  if (map.size === 0) {
    for (const file of readdirSync(dir).sort()) {
      if (file.endsWith(".diff.png") || file.endsWith(".strip.png")) continue;
      if (file.endsWith(".layout.json")) {
        const name = file.slice(0, -".layout.json".length);
        const cur = map.get(name) ?? { name, state: name };
        cur.layout = file;
        map.set(name, cur);
      } else if (file.endsWith(".png")) {
        const name = file.slice(0, -".png".length);
        const cur = map.get(name) ?? { name, state: name };
        cur.png = file;
        map.set(name, cur);
      }
    }
  }
  return map;
}

function toDataUri(filePath: string): string {
  const b64 = readFileSync(filePath).toString("base64");
  return `data:image/png;base64,${b64}`;
}

export async function compareDirs(opts: CompareOptions): Promise<CompareReport> {
  const t0 = performance.now();
  const baseDir = resolve(opts.baseDir);
  const currDir = resolve(opts.currDir);
  const outDir = resolve(opts.outDir);
  const shiftTol = opts.shiftTol ?? 0.5;
  const pixelTol = opts.pixelTol ?? 0.02;
  const channelTol = opts.channelTol ?? 2;
  const clsTol = opts.clsTol ?? 0.001;

  mkdirSync(outDir, { recursive: true });

  const baseMap = discoverCaptures(baseDir);
  const currMap = discoverCaptures(currDir);

  const matched: string[] = [];
  const onlyInBase: string[] = [];
  const onlyInCurr: string[] = [];

  for (const name of baseMap.keys()) {
    if (currMap.has(name)) matched.push(name);
    else onlyInBase.push(name);
  }
  for (const name of currMap.keys()) {
    if (!baseMap.has(name)) onlyInCurr.push(name);
  }

  const states: StateCompareResult[] = [];
  let totalImageBytes = 0;

  for (const name of matched) {
    const bMeta = baseMap.get(name)!;
    const cMeta = currMap.get(name)!;
    const bLayoutPath = bMeta.layout ? join(baseDir, bMeta.layout) : join(baseDir, `${name}.layout.json`);
    const cLayoutPath = cMeta.layout ? join(currDir, cMeta.layout) : join(currDir, `${name}.layout.json`);
    const bPngPath = bMeta.png ? join(baseDir, bMeta.png) : join(baseDir, `${name}.png`);
    const cPngPath = cMeta.png ? join(currDir, cMeta.png) : join(currDir, `${name}.png`);

    let layout: LayoutDiffResult | null = null;
    if (existsSync(bLayoutPath) && existsSync(cLayoutPath)) {
      const bJson = JSON.parse(readFileSync(bLayoutPath, "utf8")) as CapturedLayoutFile;
      const cJson = JSON.parse(readFileSync(cLayoutPath, "utf8")) as CapturedLayoutFile;
      layout = diffLayouts(bJson, cJson, shiftTol);
    }

    let pixel: PixelDiffSummary | null = null;
    let diffPngPath: string | null = null;
    let stripPngPath: string | null = null;

    const hasBasePng = existsSync(bPngPath);
    const hasCurrPng = existsSync(cPngPath);

    if (hasBasePng && hasCurrPng) {
      const bBuf = new Uint8Array(readFileSync(bPngPath));
      const cBuf = new Uint8Array(readFileSync(cPngPath));
      const bImg = decodePng(bBuf);
      const cImg = decodePng(cBuf);
      const d = diffPng(bImg, cImg, { channelTol, diffColor: [0xff, 0x3e, 0xc8] });
      pixel = {
        totalPixels: d.totalPixels,
        changedPixels: d.changedPixels,
        changedPct: d.changedPct,
        changedRatio: d.changedRatio,
        maxChannelDelta: d.maxChannelDelta,
        meanChannelDelta: d.meanChannelDelta,
        bbox: d.bbox,
        sizeMismatch: d.sizeMismatch,
        baseSize: d.baseSize,
        currSize: d.currSize,
      };

      diffPngPath = join(outDir, `${name}.diff.png`);
      const diffEncoded = encodePng(d.diffImage, { level: 2, filter: 1, rgb: true });
      writeFileSync(diffPngPath, diffEncoded);

      const defaultScale = bImg.width >= 2400 ? 0.5 : 1;
      const stripScale = opts.stripScale ?? defaultScale;
      const stripImg = makeStrip(
        [
          { label: `BEFORE  ${name}  (${bImg.width}x${bImg.height})`, image: bImg, accent: [140, 140, 148] },
          { label: `AFTER   ${name}  (${cImg.width}x${cImg.height})`, image: cImg, accent: [225, 38, 49] },
          {
            label: `DIFF    ${d.changedPct.toFixed(3)}% (${d.changedPixels} PX, MAX ${d.maxChannelDelta})`,
            image: d.diffImage,
            accent: [255, 62, 200],
          },
        ],
        { scale: stripScale },
      );
      stripPngPath = join(outDir, `${name}.strip.png`);
      writeFileSync(stripPngPath, encodePng(stripImg, { level: 2, filter: 1, rgb: true }));

      totalImageBytes += bBuf.length + cBuf.length + diffEncoded.length;
    }

    const reasons: string[] = [];
    const shiftFailed = Boolean(
      layout &&
        (layout.shifted.length > 0 ||
          layout.persistentAddedCount > 0 ||
          layout.persistentRemovedCount > 0),
    );
    if (layout) {
      if (layout.shifted.length > 0) {
        reasons.push(
          `${layout.shifted.length} shifted element(s), max Δ ${layout.maxDeltaPx.toFixed(2)}px > ${shiftTol}px`,
        );
      }
      if (layout.persistentAddedCount > 0) {
        reasons.push(`${layout.persistentAddedCount} persistent anchor(s) added`);
      }
      if (layout.persistentRemovedCount > 0) {
        reasons.push(`${layout.persistentRemovedCount} persistent anchor(s) removed`);
      }
    }

    const pixelFailed = Boolean(pixel && (pixel.sizeMismatch || pixel.changedPct > pixelTol));
    if (pixel) {
      if (pixel.sizeMismatch) {
        reasons.push(
          `image size changed ${pixel.baseSize.width}x${pixel.baseSize.height} -> ${pixel.currSize.width}x${pixel.currSize.height}`,
        );
      }
      if (pixel.changedPct > pixelTol) {
        reasons.push(`${pixel.changedPct.toFixed(4)}% pixels changed > ${pixelTol}%`);
      }
    }

    const clsFailed = Boolean(
      layout &&
        typeof layout.clsCurr === "number" &&
        layout.clsCurr > clsTol &&
        (layout.clsDelta === null || layout.clsDelta > clsTol),
    );
    if (clsFailed && layout) {
      reasons.push(`CLS ${layout.clsCurr} > ${clsTol}`);
    }

    states.push({
      name,
      state: cMeta.state ?? bMeta.state ?? name,
      theme: cMeta.theme ?? bMeta.theme,
      viewport: cMeta.viewport ?? bMeta.viewport,
      passed: !shiftFailed && !pixelFailed && !clsFailed,
      shiftFailed,
      pixelFailed,
      clsFailed,
      reasons,
      layout,
      pixel,
      files: {
        basePng: hasBasePng ? bPngPath : null,
        currPng: hasCurrPng ? cPngPath : null,
        diffPng: diffPngPath,
        stripPng: stripPngPath,
      },
    });
  }

  // Keep index.html fully self-contained: embed as base64 data URIs when <= 20 MiB
  // (or when --embed is passed); otherwise copy base/curr PNGs into <outDir>/images/
  // so <outDir> has zero external or parent-directory links.
  const shouldEmbed = opts.embed === true || (opts.embed !== false && totalImageBytes <= 20 * 1024 * 1024);
  const viewerStates: StateCompareResult[] = states.map((s) => {
    const viewer: NonNullable<StateCompareResult["viewer"]> = {};
    if (shouldEmbed) {
      if (s.files.basePng) viewer.base = toDataUri(s.files.basePng);
      if (s.files.currPng) viewer.curr = toDataUri(s.files.currPng);
      if (s.files.diffPng) viewer.diff = toDataUri(s.files.diffPng);
      if (s.files.stripPng) viewer.strip = `./${basename(s.files.stripPng)}`;
    } else {
      const imgDir = join(outDir, "images");
      mkdirSync(imgDir, { recursive: true });
      if (s.files.basePng && statSync(s.files.basePng).isFile()) {
        const dst = join(imgDir, `${s.name}.base.png`);
        copyFileSync(s.files.basePng, dst);
        viewer.base = `./images/${s.name}.base.png`;
      }
      if (s.files.currPng && statSync(s.files.currPng).isFile()) {
        const dst = join(imgDir, `${s.name}.curr.png`);
        copyFileSync(s.files.currPng, dst);
        viewer.curr = `./images/${s.name}.curr.png`;
      }
      if (s.files.diffPng) viewer.diff = `./${basename(s.files.diffPng)}`;
      if (s.files.stripPng) viewer.strip = `./${basename(s.files.stripPng)}`;
    }
    return { ...s, viewer };
  });

  const passedCount = states.filter((s) => s.passed).length;
  const failedCount = states.length - passedCount;
  const shiftedStates = states.filter((s) => s.shiftFailed).length;
  const pixelFailedStates = states.filter((s) => s.pixelFailed).length;
  const maxDeltaPx = states.reduce((m, s) => Math.max(m, s.layout?.maxDeltaPx ?? 0), 0);
  const maxChangedPct = states.reduce((m, s) => Math.max(m, s.pixel?.changedPct ?? 0), 0);

  const report: CompareReport = {
    schema: "bd-ui-audit-compare/v1",
    timestamp: new Date().toISOString(),
    baseDir,
    currDir,
    outDir,
    thresholds: {
      shiftTolPx: shiftTol,
      pixelTolPct: pixelTol,
      channelTol,
      clsTol,
    },
    passed: failedCount === 0 && states.length > 0,
    summary: {
      total: states.length,
      passed: passedCount,
      failed: failedCount,
      shiftedStates,
      pixelFailedStates,
      maxDeltaPx: r3(maxDeltaPx),
      maxChangedPct: +maxChangedPct.toFixed(4),
      onlyInBase,
      onlyInCurr,
    },
    states,
    durationMs: Math.round(performance.now() - t0),
  };

  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  const html = renderCompareHtml({ ...report, states: viewerStates });
  writeFileSync(join(outDir, "index.html"), html);

  return report;
}