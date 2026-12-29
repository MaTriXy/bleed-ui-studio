#!/usr/bin/env bun
/**
 * Build & verify the Bleed free/open-source font catalog.
 *
 * Zero npm dependencies; runs with `bun scripts/fetch-fonts-catalog.mjs`.
 *
 * Options:
 *   --out <path>     Output JSON path (default: web/public/data/fonts-catalog.json)
 *   --skip-verify    Skip live HTTP 200 + CORS + magic-byte verification
 *   --samples <n>    URLs to verify per source (default: 3)
 *
 * Deduplication priority (by normalized family name):
 *   bundled > google > bunny > fontsource > fontshare > velvetyne > collletttivo > league > indie > fontlibrary
 */

import { mkdir, writeFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gzipSync, brotliCompressSync, constants as zlibConstants } from "node:zlib";

const UA = "blood-design-font-catalog/1.0";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const VERIFY_ORIGIN = "https://blood.design";
const STD_AXES = new Set(["wght", "wdth", "slnt", "opsz", "ital"]);

function parseArgs(argv) {
  const opts = {
    out: resolve(process.cwd(), "web/public/data/fonts-catalog.json"),
    verify: true,
    samples: 3,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out" && argv[i + 1]) opts.out = resolve(process.cwd(), argv[++i]);
    else if (a === "--skip-verify") opts.verify = false;
    else if (a === "--samples" && argv[i + 1]) opts.samples = Math.max(1, Number(argv[++i]) || 3);
  }
  return opts;
}

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const slugify = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

async function fetchWithRetry(url, init = {}, retries = 2, timeoutMs = 20000) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { "User-Agent": UA, ...(init.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 500 || res.status === 429) {
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        if (attempt < retries) {
          await Bun.sleep(400 * (attempt + 1));
          continue;
        }
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await Bun.sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function fetchJson(url, init = {}) {
  const res = await fetchWithRetry(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function mapCategory(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (!s) return "other";
  if (s.includes("mono")) return "mono";
  if (s.includes("handwrit") || s.includes("script")) return "handwriting";
  if (s.includes("display") || s.includes("blackletter")) return "display";
  if (s.includes("sans")) return "sans";
  if (s.includes("serif") || s.includes("slab")) return "serif";
  return "other";
}

function computeFontsourceVfAxis(axes) {
  if (!axes || axes.length === 0) return "wght";
  if (axes.length === 1) return axes[0].toLowerCase();
  if (axes.some((a) => !STD_AXES.has(a))) return "full";
  return "standard";
}

function parseWeightFromFilename(name) {
  const base = name.split("/").pop().replace(/\.[^.]+$/, "");
  const lower = base.toLowerCase();
  const italic = /(?:^|[-_\s])(?:italic|ital|oblique|talic)(?:$|[-_\s])|italic|oblique/.test(lower);
  const variable = /\[.*\]|variable|vf(?:$|[-_\s])/.test(lower);
  let weight = 400;
  if (/thin|hairline|extrafin|100/.test(lower)) weight = 100;
  else if (/extralight|extra[-_]?light|ultralight|200/.test(lower)) weight = 200;
  else if (/light|mince|300/.test(lower)) weight = 300;
  else if (/medium|500/.test(lower)) weight = 500;
  else if (/semibold|semi[-_]?bold|demibold|600/.test(lower)) weight = 600;
  else if (/extrabold|extra[-_]?bold|ultrabold|800/.test(lower)) weight = 800;
  else if (/black|heavy|900/.test(lower)) weight = 900;
  else if (/bold|gras|700/.test(lower)) weight = 700;
  else if (/book|roman|regular|normal|plain|400/.test(lower)) weight = 400;
  return { weight, italic, variable };
}

function extRank(path) {
  const p = path.toLowerCase();
  if (p.endsWith(".woff2")) return 0;
  if (p.endsWith(".woff")) return 1;
  if (p.endsWith(".otf")) return 2;
  if (p.endsWith(".ttf")) return 3;
  return 9;
}

function buildFilesMap(paths, prefixFn) {
  // Prefer woff2 > woff > otf > ttf, and skip macOS AppleDouble & specimen duplicates
  const clean = paths
    .filter((p) => /\.(woff2|woff|otf|ttf)$/i.test(p))
    .filter((p) => !/(?:^|\/)\._/.test(p) && !/\/__MACOSX\//.test(p))
    .sort((a, b) => {
      const er = extRank(a) - extRank(b);
      if (er !== 0) return er;
      const aSpec = /specimen|demo|example|test/i.test(a) ? 1 : 0;
      const bSpec = /specimen|demo|example|test/i.test(b) ? 1 : 0;
      if (aSpec !== bSpec) return aSpec - bSpec;
      return a.length - b.length;
    });

  const files = {};
  const weights = new Set();
  let italic = false;
  let variable = false;

  for (const p of clean) {
    const info = parseWeightFromFilename(p);
    if (info.variable) {
      const key = info.italic ? "vfi" : "vf";
      if (!files[key]) {
        files[key] = prefixFn(p);
        variable = true;
        if (info.italic) italic = true;
      }
      continue;
    }
    const key = `${info.weight}${info.italic ? "i" : ""}`;
    if (!files[key]) {
      files[key] = prefixFn(p);
      weights.add(info.weight);
      if (info.italic) italic = true;
    }
  }

  if (weights.size === 0 && variable) weights.add(400);
  return {
    files,
    weights: [...weights].sort((a, b) => a - b),
    italic,
    variable,
  };
}

function encodeGhPath(p) {
  return p
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

// Compact entry: omit fields matching top-level `defaults`
function compactEntry(e) {
  const out = {
    id: e.id,
    name: e.name,
    source: e.source,
    category: e.category,
  };
  if (!(e.weights.length === 1 && e.weights[0] === 400)) out.weights = e.weights;
  if (e.italic) out.italic = true;
  if (e.italicOnly) out.italicOnly = true;
  if (e.variable) out.variable = true;
  if (e.axes && e.axes.length > 0 && !(e.axes.length === 1 && e.axes[0] === "wght")) out.axes = e.axes;
  if (e.vf && e.vf !== "wght") out.vf = e.vf;
  if (e.license && e.license !== "OFL-1.1") out.license = e.license;
  if (e.subsets && !(e.subsets.length === 1 && e.subsets[0] === "latin")) out.subsets = e.subsets;
  if (e.defSubset && e.defSubset !== "latin") out.defSubset = e.defSubset;
  if (e.noBunny) out.noBunny = true;
  if (e.files && Object.keys(e.files).length > 0) out.files = e.files;
  return out;
}

// --- Source fetchers ---

async function fetchFontsourceGoogleBunny() {
  const [fsFonts, fsVar, bunnyMap, gfMeta] = await Promise.all([
    fetchJson("https://api.fontsource.org/v1/fonts"),
    fetchJson("https://api.fontsource.org/v1/variable"),
    fetchJson("https://fonts.bunny.net/list"),
    fetchJson("https://fonts.google.com/metadata/fonts"),
  ]);

  const gfSet = new Set((gfMeta.familyMetadataList || []).map((f) => norm(f.family)));
  const bunnyById = new Set(Object.keys(bunnyMap));
  const bunnyByName = new Set(Object.values(bunnyMap).map((f) => norm(f.familyName)));

  const entries = [];
  for (const f of fsFonts) {
    if (!f?.id || !f?.family) continue;
    const n = norm(f.family);
    const inGf = f.type === "google" && gfSet.has(n);
    const inBunny = bunnyById.has(f.id) || bunnyByName.has(n);

    let source = "fontsource";
    if (inGf) source = "google";
    else if (f.type === "google" && bunnyById.has(f.id)) source = "bunny";

    const varInfo = f.variable ? fsVar[f.id] : null;
    const axes = varInfo?.axes ? Object.keys(varInfo.axes).sort() : undefined;
    const vf = f.variable ? computeFontsourceVfAxis(axes) : undefined;
    const weights = Array.isArray(f.weights) && f.weights.length ? [...f.weights].sort((a, b) => a - b) : [400];
    const italic = Array.isArray(f.styles) && f.styles.includes("italic");
    const italicOnly = italic && !f.styles.includes("normal");
    const subsets = Array.isArray(f.subsets) && f.subsets.length ? [...f.subsets].sort() : ["latin"];

    entries.push({
      id: f.id,
      name: f.family,
      source,
      category: mapCategory(f.category),
      weights,
      italic,
      italicOnly,
      variable: Boolean(f.variable),
      axes,
      vf,
      license: f.license || "OFL-1.1",
      subsets,
      defSubset: f.defSubset || (subsets.includes("latin") ? "latin" : subsets[0]),
      noBunny: source === "google" && !bunnyById.has(f.id),
      _inBunny: inBunny,
    });
  }

  // Also include any Bunny-only font if Bunny ever gets ahead of Fontsource
  const fsNames = new Set(entries.map((e) => norm(e.name)));
  for (const [id, b] of Object.entries(bunnyMap)) {
    if (!b?.familyName || fsNames.has(norm(b.familyName))) continue;
    const subsets = b.variants ? Object.keys(b.variants).sort() : ["latin"];
    entries.push({
      id,
      name: b.familyName,
      source: "bunny",
      category: mapCategory(b.category),
      weights: Array.isArray(b.weights) && b.weights.length ? [...b.weights].sort((a, c) => a - c) : [400],
      italic: Array.isArray(b.styles) && b.styles.includes("italic"),
      italicOnly: Array.isArray(b.styles) && b.styles.includes("italic") && !b.styles.includes("normal"),
      variable: Boolean(b.isVariable),
      license: "OFL-1.1",
      subsets,
      defSubset: b.defSubset || "latin",
    });
  }

  return { entries, fsCount: fsFonts.length, gfCount: gfSet.size, bunnyCount: bunnyById.size };
}

async function fetchFontshare() {
  const all = [];
  const limit = 100;
  for (let offset = 0; offset < 2000; offset += limit) {
    const data = await fetchJson(`https://api.fontshare.com/v2/fonts?offset=${offset}&limit=${limit}`);
    const batch = data.fonts || [];
    all.push(...batch);
    if (!data.has_more || batch.length === 0) break;
  }

  const entries = [];
  for (const f of all) {
    if (!f?.slug || !f?.name) continue;
    const files = {};
    const weights = new Set();
    let italic = false;
    let variable = false;

    for (const s of f.styles || []) {
      const rawFile = String(s.file || "");
      const m = rawFile.match(/cdn\.fontshare\.com\/wf\/(.+?)(?:\.woff2)?$/);
      if (!m) continue;
      const hash = m[1];
      if (s.is_variable) {
        const key = s.is_italic ? "vfi" : "vf";
        if (!files[key]) files[key] = hash;
        variable = true;
        if (s.is_italic) italic = true;
      } else {
        let w = Number(s.weight?.weight || s.weight?.number || 400);
        if (s.is_italic && w % 10 === 1) w -= 1;
        if (Number.isFinite(w) && w >= 100 && w <= 1000) {
          const key = `${w}${s.is_italic ? "i" : ""}`;
          if (!files[key]) files[key] = hash;
          weights.add(w);
          if (s.is_italic) italic = true;
        }
      }
    }
    if (Object.keys(files).length === 0) continue;
    if (weights.size === 0) weights.add(400);

    const axes = Array.isArray(f.axes) && f.axes.length
      ? f.axes.map((a) => a.tag || a.name).filter(Boolean).sort()
      : undefined;

    const license = f.license_type === "sil_ofl" ? "OFL-1.1" : f.license_type === "itf_ffl" ? "ITF-FFL" : String(f.license_type || "ITF-FFL");
    entries.push({
      id: f.slug,
      name: f.name,
      source: "fontshare",
      category: mapCategory(f.category),
      weights: [...weights].sort((a, b) => a - b),
      italic,
      variable,
      axes,
      license,
      subsets: [f.script || "latin"],
      defSubset: f.script || "latin",
      files,
    });
  }
  return { entries, rawCount: all.length };
}

// Verified OFL-1.1 Velvetyne GitHub repos served via jsDelivr (CORS *).
// Excluded: BilboINC (CC BY-NC-SA, non-commercial), non-font/NSFW repos, and
// gitlab.com/velvetyne (/-/raw/ lacks CORS; /api/v4/.../raw returns 429 retry-after: 3600).
// Note: Daubenton, Mourier, Sporting Grotesque, Trickster, Basteleur, Minipax,
// Sligoil, Lineal, and Avara Variable are already included via Fontsource.
const VELVETYNE_GH_REPOS = [
  { repo: "BluuNext", ref: "master", name: "Bluu Next", category: "serif", filter: (p) => !/titling/i.test(p) },
  { repo: "Boeticher", ref: "master", name: "Boeticher", category: "serif" },
  { repo: "Commune-Nuit-Debout", ref: "master", name: "Commune Nuit Debout", category: "display", filter: (p) => !/pochoir/i.test(p) },
  { repo: "courrrier", ref: "master", name: "Courrrier", category: "mono" },
  { repo: "Format_1452", ref: "master", name: "Format 1452", category: "display" },
  { repo: "Lment_", ref: "master", name: "Lment", category: "display" },
  { repo: "resistance-generale", ref: "master", name: "Resistance Generale", category: "display" },
  { repo: "runic", ref: "master", name: "Runic Sans", category: "display", filter: (p) => /Plain/i.test(p) },
  { repo: "saintjean", ref: "master", name: "Saintjean", category: "display" },
  { repo: "Typefesse", ref: "master", name: "Typefesse", category: "display", filter: (p) => /Pleine/i.test(p) },
  { repo: "Victorianna", ref: "master", name: "Victorianna", category: "serif" },
];

async function fetchVelvetyne() {
  const ghResults = await mapLimit(VELVETYNE_GH_REPOS, 6, async (spec) => {
    const data = await fetchJson(
      `https://data.jsdelivr.com/v1/packages/gh/velvetyne/${spec.repo}@${spec.ref}?structure=flat`
    ).catch(() => null);
    if (!data?.files) return null;
    let fontPaths = data.files.map((f) => f.name).filter((p) => /\.(woff2|woff|otf|ttf)$/i.test(p));
    if (spec.filter) fontPaths = fontPaths.filter(spec.filter);
    const built = buildFilesMap(fontPaths, (p) => `${spec.repo}@${spec.ref}/${encodeGhPath(p)}`);
    if (Object.keys(built.files).length === 0) return null;
    return {
      id: slugify(spec.name),
      name: spec.name,
      source: "velvetyne",
      category: spec.category,
      weights: built.weights,
      italic: built.italic,
      variable: built.variable,
      license: "OFL-1.1",
      subsets: ["latin"],
      defSubset: "latin",
      files: built.files,
    };
  });
  return ghResults.filter(Boolean);
}

const GITHUB_FOUNDRY_REPOS = [
  // Collletttivo (12 others + Ortica Angular/Linear are already in Fontsource)
  {
    source: "collletttivo",
    owner: "collletttivo",
    repo: "aujournuit",
    ref: "main",
    name: "Aujournuit",
    category: "display",
    license: "OFL-1.1",
    filter: (p) => /Aujournuit-(?:Regular|VariableVF)\.woff2$/i.test(p),
  },
  {
    source: "collletttivo",
    owner: "collletttivo",
    repo: "sneaky-times",
    ref: "main",
    name: "Sneaky Times",
    category: "serif",
    license: "OFL-1.1",
  },
  // The League of Moveable Type (most others are already in Fontsource; Fanwood is the display cut of Fanwood Text)
  {
    source: "league",
    owner: "theleagueof",
    repo: "fanwood",
    ref: "master",
    name: "Fanwood",
    category: "serif",
    license: "OFL-1.1",
    filter: (p) => !/text/i.test(p),
  },
  {
    source: "league",
    owner: "theleagueof",
    repo: "league-script-number-one",
    ref: "master",
    name: "League Script Number One",
    category: "handwriting",
    license: "OFL-1.1",
  },
  // Indestructible Type (Jost, Besley, Bodoni Moda, Drafting Mono, Cooper are already in Fontsource)
  {
    source: "indie",
    owner: "indestructible-type",
    repo: "Miedinger",
    ref: "master",
    name: "Miedinger",
    category: "sans",
    license: "OFL-1.1",
  },
  {
    source: "indie",
    owner: "indestructible-type",
    repo: "Jones",
    ref: "master",
    name: "Jones",
    category: "serif",
    license: "OFL-1.1",
  },
  {
    source: "indie",
    owner: "indestructible-type",
    repo: "Gnomon",
    ref: "master",
    name: "Gnomon",
    category: "display",
    license: "OFL-1.1",
    filter: (p) => /Web/i.test(p),
  },
  {
    source: "indie",
    owner: "indestructible-type",
    repo: "MFEK-Sans",
    ref: "main",
    name: "MFEK Sans",
    category: "sans",
    license: "OFL-1.1",
    axes: ["TRMA", "wdth", "wght"],
    filter: (p) => /MFEK-Sans(?:-Italic)?\[TRMA,wght,wdth\]\.woff2$/i.test(p),
    weightsOverride: [100, 200, 300, 400, 500, 600, 700, 800, 900],
  },
  // Omnibus-Type (26 others already in Fontsource)
  {
    source: "indie",
    owner: "Omnibus-Type",
    repo: "Asap-Symbol",
    ref: "master",
    name: "Asap Symbol",
    category: "other",
    license: "OFL-1.1",
    filter: (p) => /\/Fonts\/Asap-Symbol\.woff2$/i.test(p),
  },
];

async function fetchGithubFoundries() {
  const results = await mapLimit(GITHUB_FOUNDRY_REPOS, 6, async (spec) => {
    const data = await fetchJson(
      `https://data.jsdelivr.com/v1/packages/gh/${spec.owner}/${spec.repo}@${spec.ref}?structure=flat`
    ).catch(() => null);
    if (!data?.files) return null;
    let fontPaths = data.files.map((f) => f.name).filter((p) => /\.(woff2|woff|otf|ttf)$/i.test(p));
    if (spec.filter) fontPaths = fontPaths.filter(spec.filter);
    const prefix =
      spec.source === "indie"
        ? (p) => `${spec.owner}/${spec.repo}@${spec.ref}/${encodeGhPath(p)}`
        : (p) => `${spec.repo}@${spec.ref}/${encodeGhPath(p)}`;
    const built = buildFilesMap(fontPaths, prefix);
    if (Object.keys(built.files).length === 0) return null;
    return {
      id: slugify(spec.name),
      name: spec.name,
      source: spec.source,
      category: spec.category,
      weights: spec.weightsOverride || built.weights,
      italic: built.italic,
      variable: built.variable,
      axes: spec.axes,
      license: spec.license,
      subsets: ["latin"],
      defSubset: "latin",
      files: built.files,
    };
  });
  return results.filter(Boolean);
}

const FONTLIBRARY_LICENSE_MAP = {
  "OFL (SIL Open Font License)": "OFL-1.1",
  "GNU General Public License": "GPL",
  "GPL with font exception": "GPL-FE",
  "GNU Lesser General Public License": "LGPL",
  "MIT (X11) License": "MIT",
  "Apache 2.0": "Apache-2.0",
  "CC-BY": "CC-BY-3.0",
  "CC-BY-SA": "CC-BY-SA-3.0",
  "CC-0": "CC0-1.0",
  "Public Domain (not a license)": "Public-Domain",
  "Bitstream Vera License (and derivative projects)": "Bitstream-Vera",
  "Arphic Public License": "Arphic-1999",
  "M+ Fonts Project License": "Mplus",
  "GUST Font License": "GFL",
  "Ubuntu Font License": "UFL-1.0",
  "IPA": "IPA",
  "XFree86 License": "XFree86-1.1",
  // Explicitly excluded: "Unknown or Proprietary License", "Freeware", "Aladdin Free Public License" (non-commercial)
};

async function fetchFontLibrary() {
  const first = await fetchJson("https://fontlibrary.org/api/catalogue?page=1&limit=60");
  const limit = first.limit || 60;
  const total = first.total || 0;
  const pages = Math.ceil(total / limit);
  const all = [...(first.families || [])];

  const restPages = Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2);
  const rest = await mapLimit(restPages, 4, async (page) => {
    const d = await fetchJson(`https://fontlibrary.org/api/catalogue?page=${page}&limit=${limit}`);
    return d.families || [];
  });
  for (const batch of rest) all.push(...batch);

  const entries = [];
  let skippedLicense = 0;
  for (const f of all) {
    if (!f?.project_name || !f?.family_name) continue;
    if (f.status !== 0 || !(f.font_count > 0)) continue;
    if (f.project_name === "copyright-house-industries") continue;
    const spdx = FONTLIBRARY_LICENSE_MAP[f.license];
    if (!spdx) {
      skippedLicense++;
      continue;
    }
    entries.push({
      id: f.project_name,
      name: f.family_name.trim(),
      source: "fontlibrary",
      category: mapCategory(f.category_tag || f.category),
      weights: [400],
      italic: false,
      italicOnly: false,
      variable: false,
      license: spdx,
      subsets: ["latin"],
      defSubset: "latin",
    });
  }
  return { entries, rawCount: all.length, skippedLicense };
}

function getBundledEntries(fsById) {
  const inter = fsById.get("inter");
  const jb = fsById.get("jetbrains-mono");
  return [
    {
      id: "inter",
      name: "Inter",
      source: "bundled",
      category: "sans",
      weights: [100, 200, 300, 400, 500, 600, 700, 800, 900],
      italic: true,
      variable: true,
      axes: ["opsz", "wght"],
      vf: "standard",
      license: "OFL-1.1",
      subsets: inter?.subsets || ["latin", "latin-ext", "cyrillic", "cyrillic-ext", "greek", "greek-ext", "vietnamese"],
      defSubset: "latin",
      files: {
        vf: "InterVariable.woff2",
        vfi: "InterVariable-Italic.woff2",
      },
    },
    {
      id: "jetbrains-mono",
      name: "JetBrains Mono",
      source: "bundled",
      category: "mono",
      weights: [100, 200, 300, 400, 500, 600, 700, 800],
      italic: true,
      variable: true,
      axes: ["wght"],
      vf: "wght",
      license: "OFL-1.1",
      subsets: jb?.subsets || ["latin", "latin-ext", "cyrillic", "cyrillic-ext", "greek", "vietnamese"],
      defSubset: "latin",
      files: {
        vf: "JetBrainsMono-Variable.woff2",
      },
    },
  ];
}

// --- URL resolution (mirrors browser runtime resolver) ---

export function resolveSampleUrl(entry, resolvers) {
  const subset = entry.defSubset || "latin";
  const weights = entry.weights || [400];
  const weight = weights.includes(400) ? 400 : weights[0];
  const style = entry.italicOnly ? "italic" : "normal";
  const r = resolvers[entry.source];
  if (entry.source === "bundled") {
    return { kind: "local", path: resolve(process.cwd(), "web/public/fonts", entry.files.vf) };
  }
  if (entry.source === "google" || entry.source === "fontsource") {
    if (entry.variable) {
      const axis = entry.vf || "wght";
      return {
        kind: "font",
        url: r.variableWoff2
          .replace("{id}", entry.id)
          .replace("{subset}", subset)
          .replace("{axis}", axis)
          .replace("{style}", style),
      };
    }
    return {
      kind: "font",
      url: r.woff2
        .replace("{id}", entry.id)
        .replace("{subset}", subset)
        .replace("{weight}", String(weight))
        .replace("{style}", style),
    };
  }
  if (entry.source === "bunny") {
    return {
      kind: "font",
      url: r.woff2
        .replaceAll("{id}", entry.id)
        .replace("{subset}", subset)
        .replace("{weight}", String(weight))
        .replace("{style}", style),
    };
  }
  if (entry.source === "fontshare") {
    const key = entry.files[String(weight)] ? String(weight) : entry.files.vf ? "vf" : Object.keys(entry.files)[0];
    return { kind: "font", url: `${r.woff2Base}${entry.files[key]}${r.woff2Suffix}` };
  }
  if (entry.source === "velvetyne" || entry.source === "collletttivo" || entry.source === "league" || entry.source === "indie") {
    const key = entry.files.vf ? "vf" : entry.files[String(weight)] ? String(weight) : Object.keys(entry.files)[0];
    return { kind: "font", url: `${r.base}${entry.files[key]}` };
  }
  if (entry.source === "fontlibrary") {
    return { kind: "css", url: r.css.replace("{id}", encodeURIComponent(entry.id)), assetBase: r.assetBase };
  }
  throw new Error(`Unknown source: ${entry.source}`);
}

function isValidFontMagic(buf) {
  if (buf.byteLength < 4) return false;
  const hex = Array.from(buf.slice(0, 4))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  // wOF2, wOFF, OTTO, TrueType (00010000), 'true' (74727565), ttcf
  return ["774f4632", "774f4646", "4f54544f", "00010000", "74727565", "74746366"].includes(hex);
}

async function verifyCatalog(fonts, resolvers, samplesPerSource) {
  const bySource = new Map();
  for (const f of fonts) {
    if (!bySource.has(f.source)) bySource.set(f.source, []);
    bySource.get(f.source).push(f);
  }

  const report = [];
  let failures = 0;

  for (const [source, list] of bySource.entries()) {
    // Pick evenly spaced deterministic samples (and for velvetyne, include both gl: and gh:)
    const picks = [];
    if (list.length <= samplesPerSource) {
      picks.push(...list);
    } else {
      for (let i = 0; i < samplesPerSource; i++) {
        picks.push(list[Math.floor((i * (list.length - 1)) / Math.max(1, samplesPerSource - 1))]);
      }
    }

    for (const entry of picks) {
      const target = resolveSampleUrl(entry, resolvers);
      if (target.kind === "local") {
        try {
          const st = await stat(target.path);
          const buf = new Uint8Array(await Bun.file(target.path).slice(0, 4).arrayBuffer());
          const ok = st.size > 0 && isValidFontMagic(buf);
          if (!ok) failures++;
          report.push({ source, id: entry.id, ok, bytes: st.size, cors: "same-origin", url: target.path });
        } catch (err) {
          failures++;
          report.push({ source, id: entry.id, ok: false, error: String(err) });
        }
        continue;
      }

      try {
        const res = await fetchWithRetry(target.url, {
          headers: { Origin: VERIFY_ORIGIN, "User-Agent": BROWSER_UA },
        });
        const acao = res.headers.get("access-control-allow-origin");
        const corsOk = acao === "*" || acao === VERIFY_ORIGIN;
        if (target.kind === "css") {
          const css = await res.text();
          const m = css.match(/url\(["']?([^"')]+)["']?\)/i);
          let assetOk = false;
          let assetCors = null;
          let assetBytes = 0;
          if (m) {
            const assetUrl = new URL(m[1], target.assetBase || target.url).href;
            const ar = await fetchWithRetry(assetUrl, {
              headers: { Origin: VERIFY_ORIGIN, "User-Agent": BROWSER_UA },
            });
            assetCors = ar.headers.get("access-control-allow-origin");
            const ab = new Uint8Array(await ar.arrayBuffer());
            assetBytes = ab.byteLength;
            assetOk = ar.status === 200 && (assetCors === "*" || assetCors === VERIFY_ORIGIN) && isValidFontMagic(ab);
          }
          const ok = res.status === 200 && corsOk && assetOk;
          if (!ok) failures++;
          report.push({ source, id: entry.id, ok, status: res.status, cors: acao, assetCors, bytes: assetBytes, url: target.url });
        } else {
          const buf = new Uint8Array(await res.arrayBuffer());
          const magicOk = isValidFontMagic(buf);
          const ok = res.status === 200 && corsOk && magicOk;
          if (!ok) failures++;
          report.push({ source, id: entry.id, ok, status: res.status, cors: acao, magicOk, bytes: buf.byteLength, url: target.url });
        }
      } catch (err) {
        failures++;
        report.push({ source, id: entry.id, ok: false, error: String(err), url: target.url });
      }
    }
  }

  // Also verify Google Fonts ?text= preview CSS + subsetted woff2 and Fontshare CSS
  const extraChecks = [
    {
      source: "google:preview",
      id: "playfair-display",
      url: "https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400&text=Playfair%20Display&display=swap",
    },
    {
      source: "google:prev-it",
      id: "molle",
      url: "https://fonts.googleapis.com/css2?family=Molle:ital,wght@1,400&text=Molle&display=swap",
    },
    {
      source: "fontshare:css",
      id: "satoshi",
      url: "https://api.fontshare.com/v2/css?f[]=satoshi@400,700&display=swap",
    },
  ];
  for (const c of extraChecks) {
    try {
      const res = await fetchWithRetry(c.url, { headers: { Origin: VERIFY_ORIGIN, "User-Agent": BROWSER_UA } });
      const acao = res.headers.get("access-control-allow-origin");
      const css = await res.text();
      const m = css.match(/url\(["']?([^"')]+)["']?\)/i);
      const ok = res.status === 200 && acao === "*" && Boolean(m);
      if (!ok) failures++;
      report.push({ source: c.source, id: c.id, ok, status: res.status, cors: acao, bytes: css.length, url: c.url });
    } catch (err) {
      failures++;
      report.push({ source: c.source, id: c.id, ok: false, error: String(err), url: c.url });
    }
  }

  return { report, failures };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log("Fetching font sources in parallel...");

  const [fsRes, fshareRes, velvetyne, ghFoundries, flRes] = await Promise.all([
    fetchFontsourceGoogleBunny(),
    fetchFontshare(),
    fetchVelvetyne(),
    fetchGithubFoundries(),
    fetchFontLibrary(),
  ]);

  console.log(
    `Raw fetched: fontsource=${fsRes.fsCount} (googleMeta=${fsRes.gfCount}, bunny=${fsRes.bunnyCount}), ` +
      `fontshare=${fshareRes.rawCount}, velvetyne=${velvetyne.length}, ` +
      `ghFoundries=${ghFoundries.length}, fontlibrary=${flRes.entries.length}/${flRes.rawCount} (skipped ${flRes.skippedLicense} non-free/unknown license)`
  );

  const fsById = new Map(fsRes.entries.map((e) => [e.id, e]));
  const bundled = getBundledEntries(fsById);

  // Order by priority for deduplication
  const priorityOrder = [
    ...bundled,
    ...fsRes.entries.filter((e) => e.source === "google"),
    ...fsRes.entries.filter((e) => e.source === "bunny"),
    ...fsRes.entries.filter((e) => e.source === "fontsource"),
    ...fshareRes.entries,
    ...velvetyne,
    ...ghFoundries.filter((e) => e.source === "collletttivo"),
    ...ghFoundries.filter((e) => e.source === "league"),
    ...ghFoundries.filter((e) => e.source === "indie"),
    ...flRes.entries,
  ];

  const seenNames = new Set();
  const seenIds = new Set();
  const deduped = [];
  for (const e of priorityOrder) {
    const key = norm(e.name);
    if (!key || seenNames.has(key)) continue;
    seenNames.add(key);
    let id = e.id;
    if (seenIds.has(id)) {
      // Keep original slug for resolver only if needed; avoid colliding IDs
      // For fontlibrary/fontshare/fontsource, id is used in URL templates, so skip colliding duplicate slug
      // unless it's a files-based source where id isn't in the URL.
      if (e.files && e.source !== "fontshare") {
        id = `${e.source}-${id}`;
      } else {
        continue;
      }
    }
    seenIds.add(id);
    deduped.push(compactEntry({ ...e, id }));
  }

  // Sort alphabetically by name (case-insensitive) for deterministic diffs & clean UI
  deduped.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id));

  const bySource = {};
  const byCategory = {};
  let variableCount = 0;
  for (const f of deduped) {
    bySource[f.source] = (bySource[f.source] || 0) + 1;
    byCategory[f.category] = (byCategory[f.category] || 0) + 1;
    if (f.variable) variableCount++;
  }

  const resolvers = {
    bundled: {
      kind: "files",
      base: "/fonts/",
      fallback: "fontsource",
      cors: "same-origin",
      supportsTextSubset: false,
      note: "Inter includes full upright+italic variable woff2; JetBrains Mono bundles Latin upright variable woff2 (italic and non-Latin subsets fall back to fontsource).",
    },
    google: {
      kind: "fontsource+google",
      woff2: "https://cdn.jsdelivr.net/fontsource/fonts/{id}@latest/{subset}-{weight}-{style}.woff2",
      variableWoff2: "https://cdn.jsdelivr.net/fontsource/fonts/{id}:vf@latest/{subset}-{axis}-{style}.woff2",
      css: "https://fonts.googleapis.com/css2?family={namePlus}:ital,wght@{tuples}&display=swap",
      previewCss: "https://fonts.googleapis.com/css2?family={namePlus}:ital,wght@{ital},{weight}&text={text}&display=swap",
      mirrorCss: "https://fonts.bunny.net/css?family={id}:{weights}&display=swap",
      mirrorWoff2: "https://fonts.bunny.net/{id}/files/{id}-{subset}-{weight}-{style}.woff2",
      cors: "*",
      supportsTextSubset: true,
    },
    bunny: {
      kind: "bunny+fontsource",
      woff2: "https://fonts.bunny.net/{id}/files/{id}-{subset}-{weight}-{style}.woff2",
      css: "https://fonts.bunny.net/css?family={id}:{weights}&display=swap",
      fallbackWoff2: "https://cdn.jsdelivr.net/fontsource/fonts/{id}@latest/{subset}-{weight}-{style}.woff2",
      variableWoff2: "https://cdn.jsdelivr.net/fontsource/fonts/{id}:vf@latest/{subset}-{axis}-{style}.woff2",
      cors: "*",
      supportsTextSubset: false,
    },
    fontsource: {
      kind: "fontsource",
      woff2: "https://cdn.jsdelivr.net/fontsource/fonts/{id}@latest/{subset}-{weight}-{style}.woff2",
      variableWoff2: "https://cdn.jsdelivr.net/fontsource/fonts/{id}:vf@latest/{subset}-{axis}-{style}.woff2",
      cors: "*",
      supportsTextSubset: false,
    },
    fontshare: {
      kind: "fontshare",
      css: "https://api.fontshare.com/v2/css?f[]={id}@{spec}&display=swap",
      woff2Base: "https://cdn.fontshare.com/wf/",
      woff2Suffix: ".woff2",
      cors: "*",
      supportsTextSubset: false,
    },
    velvetyne: {
      kind: "files",
      base: "https://cdn.jsdelivr.net/gh/velvetyne/",
      cors: "*",
      supportsTextSubset: false,
    },
    collletttivo: {
      kind: "files",
      base: "https://cdn.jsdelivr.net/gh/collletttivo/",
      cors: "*",
      supportsTextSubset: false,
    },
    league: {
      kind: "files",
      base: "https://cdn.jsdelivr.net/gh/theleagueof/",
      cors: "*",
      supportsTextSubset: false,
    },
    indie: {
      kind: "files",
      base: "https://cdn.jsdelivr.net/gh/",
      cors: "*",
      supportsTextSubset: false,
    },
    fontlibrary: {
      kind: "css",
      css: "https://fontlibrary.org/face/{id}",
      assetBase: "https://fontlibrary.org",
      cors: "*",
      supportsTextSubset: false,
      note: "Fetch CSS, resolve relative /assets/fonts/... URLs against assetBase, and register faces with FontFace; exact weights/styles are discovered lazily from the stylesheet.",
    },
  };

  const catalog = {
    version: 1,
    generatedAt: new Date().toISOString(),
    counts: {
      total: deduped.length,
      variable: variableCount,
      bySource,
      byCategory,
    },
    defaults: {
      weights: [400],
      italic: false,
      variable: false,
      axesWhenVariable: ["wght"],
      vf: "wght",
      license: "OFL-1.1",
      subsets: ["latin"],
      defSubset: "latin",
    },
    resolvers,
    fonts: deduped,
  };

  if (opts.verify) {
    console.log(`Verifying live HTTP 200 + CORS + font magic (${opts.samples} samples/source)...`);
    const { report, failures } = await verifyCatalog(deduped, resolvers, opts.samples);
    for (const r of report) {
      const mark = r.ok ? "OK  " : "FAIL";
      console.log(
        `  [${mark}] ${r.source.padEnd(15)} ${r.id.padEnd(28)} status=${r.status ?? "local"} cors=${r.cors ?? "-"}${r.assetCors ? `/${r.assetCors}` : ""} bytes=${r.bytes ?? 0}${r.error ? ` err=${r.error}` : ""}`
      );
    }
    if (failures > 0) {
      console.error(`Verification failed: ${failures} check(s) failed.`);
      process.exit(1);
    }
  }

  const json = JSON.stringify(catalog);
  await mkdir(dirname(opts.out), { recursive: true });
  await writeFile(opts.out, json, "utf8");

  const rawBytes = Buffer.byteLength(json, "utf8");
  const gzBytes = gzipSync(json, { level: 9 }).byteLength;
  const brBytes = brotliCompressSync(json, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  }).byteLength;

  console.log(`\nWrote ${opts.out}`);
  console.log(`Total families: ${deduped.length} (${variableCount} variable)`);
  console.log(`By source:   ${JSON.stringify(bySource)}`);
  console.log(`By category: ${JSON.stringify(byCategory)}`);
  console.log(
    `Size: raw=${(rawBytes / 1024).toFixed(1)} KB (${rawBytes} B), ` +
      `gzip=${(gzBytes / 1024).toFixed(1)} KB (${gzBytes} B), ` +
      `brotli=${(brBytes / 1024).toFixed(1)} KB (${brBytes} B)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});