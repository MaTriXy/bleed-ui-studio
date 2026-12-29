// bd-text-shim.js — thin Web-API syscall trampoline for pkg/render/text.blood.
// Zero wrapping, CSS parsing, URL resolution, UTF-16 mapping, or LRU caching.
// Also registers FontFace aliases with `featureSettings` so OpenType features (e.g. `tnum`)
// work on Canvas2D / OffscreenCanvas in browsers lacking `ctx.fontFeatureSettings`.

const cleanFamily = (s) => String(s || "").trim().replace(/^(['"])(.*)\1$/, "$2").trim();
const OT_ALIAS_MARK = "__bd_ot_";

const BUNDLED_FONT_SOURCES = new Map([
  ["inter variable", [
    { src: 'url("/fonts/InterVariable.woff2") format("woff2"), url("/fonts/InterVariable.ttf") format("truetype")', weight: "100 900", style: "normal", unicodeRange: "" },
    { src: 'url("/fonts/InterVariable-Italic.woff2") format("woff2"), url("/fonts/InterVariable-Italic.ttf") format("truetype")', weight: "100 900", style: "italic", unicodeRange: "" },
  ]],
  ["jetbrains mono", [
    { src: 'url("/fonts/JetBrainsMono-Variable.woff2") format("woff2")', weight: "100 800", style: "normal", unicodeRange: "" },
  ]],
]);

/// Normalizes an `open_type` tag list (e.g. `"tnum"`, `"liga,tnum"`, `'"tnum" 1, -liga'`)
/// into `{ css: '"liga" 1, "tnum" 1', slug: 'liga1_tnum1' }`, or `null` when empty/invalid.
export function normalizeFeatureSettings(raw) {
  const txt = String(raw || "").trim();
  if (!txt) return null;
  const items = [];
  for (const seg of txt.split(/[,_]/)) {
    const s = seg.trim();
    if (!s) continue;
    const m = /^["']?([a-zA-Z0-9]{4})["']?\s+(on|off|\d+)$/i.exec(s);
    if (m) items.push(`${m[1]}=${m[2]}`);
    else for (const p of s.split(/\s+/)) if (p) items.push(p);
  }
  const map = new Map();
  for (const part of items) {
    let on = true, tok = part.replace(/["']/g, "");
    if (tok.startsWith("-")) { on = false; tok = tok.slice(1); }
    else if (tok.startsWith("+")) { tok = tok.slice(1); }
    const eq = tok.indexOf("=");
    let val = on ? 1 : 0;
    if (eq > 0) {
      const rhs = tok.slice(eq + 1).toLowerCase();
      tok = tok.slice(0, eq);
      val = rhs === "off" || rhs === "0" ? 0 : (Number.parseInt(rhs, 10) || 1);
    }
    const tag = tok.toLowerCase();
    if (!/^[a-z0-9]{4}$/.test(tag)) continue;
    map.set(tag, val);
  }
  if (!map.size) return null;
  const entries = [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    css: entries.map(([k, v]) => `"${k}" ${v}`).join(", "),
    slug: entries.map(([k, v]) => (v === 1 ? k : `${k}=${v}`)).join("_"),
  };
}

function splitFontCss(fontCss) {
  const s = String(fontCss || "");
  const m = /^(.+?\b\d+(?:\.\d+)?px(?:\s*\/\s*[^\s]+)?\s+)(.+)$/i.exec(s);
  if (!m) return null;
  const prefix = m[1], list = m[2];
  let first = "", rest = "";
  if (list[0] === '"' || list[0] === "'") {
    const q = list[0];
    let i = 1;
    while (i < list.length) {
      if (list[i] === "\\") { i += 2; continue; }
      if (list[i] === q) break;
      i++;
    }
    first = list.slice(1, i);
    const comma = list.indexOf(",", i + 1);
    rest = comma >= 0 ? list.slice(comma + 1).trim() : "";
  } else {
    const comma = list.indexOf(",");
    first = (comma >= 0 ? list.slice(0, comma) : list).trim();
    rest = comma >= 0 ? list.slice(comma + 1).trim() : "";
  }
  return { prefix, first: cleanFamily(first), rest, list };
}

function makeMeasureCanvas() {
  if (typeof document !== "undefined" && document.createElement) {
    const c = document.createElement("canvas");
    c.width = c.height = 4;
    return c;
  }
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(4, 4);
  return null;
}

export function createTextShim({ onFontLoaded, onTextEdit } = {}) {
  let mcanvas = makeMeasureCanvas();
  let mctx = mcanvas ? mcanvas.getContext("2d") : null;
  const hasLs = Boolean(mctx && "letterSpacing" in mctx);
  const hasCtxFeat = Boolean(mctx && "fontFeatureSettings" in mctx);
  let lastFont = "", lastLs = NaN, lastFeat = "";
  let mspan = null, mbase = null, mbaseProbe = null;
  let lastBaseKey = "", lastBaseVal = NaN, lastFmFont = "", lastFm = null;
  let ta = null, open = false, composing = false, armed = false, armTimer = 0;
  let inlineState = null, lastInlineStyle = null;
  const addedFaces = new WeakSet();
  const fontSources = new Map(); // lower(family) -> Array<{ src, weight, style, unicodeRange }>
  const aliasState = new Map();    // aliasFamily -> "loading" | "loaded" | "failed"
  const aliasNotify = new Set();   // aliases whose completion should trigger onFontLoaded
  const aliasSeen = new Map();     // aliasFamily -> Set<sourceEntry> already queued for this alias
  const aliasMeta = new Map();     // aliasFamily -> { baseFam, rawFeatures, key }
  const aliasInFlight = new Map(); // aliasFamily -> count of in-flight load batches
  let scannedSheets = false;

  const recordSource = (family, src, weight, style, unicodeRange) => {
    const key = cleanFamily(family).toLowerCase();
    if (!key || !src) return;
    let arr = fontSources.get(key);
    if (!arr) { arr = []; fontSources.set(key, arr); }
    const w = String(weight || "400"), st = String(style || "normal"), ur = String(unicodeRange || "");
    if (!arr.some((e) => e.weight === w && e.style === st && e.unicodeRange === ur && e.src === src)) {
      arr.push({ src, weight: w, style: st, unicodeRange: ur });
      // Attach newly arrived weights/styles to any OpenType feature alias already built for this family.
      if (aliasMeta.size) {
        const canon = key === "inter" ? "inter variable" : key;
        for (const [alias, meta] of aliasMeta) {
          if (meta.key === key || meta.key === canon) {
            ensureFeatureFont(meta.baseFam, meta.rawFeatures, alias, true);
          }
        }
      }
    }
  };

  const scanStylesheetSources = () => {
    if (scannedSheets || typeof document === "undefined" || !document.styleSheets) return;
    scannedSheets = true;
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      if (!rules) continue;
      for (const r of rules) {
        if (!r || r.type !== 5 || !r.style) continue; // CSSFontFaceRule
        const fam = cleanFamily(r.style.getPropertyValue("font-family"));
        const src = r.style.getPropertyValue("src");
        if (!fam || !src || fam.includes(OT_ALIAS_MARK)) continue;
        recordSource(
          fam,
          src,
          r.style.getPropertyValue("font-weight") || "400",
          r.style.getPropertyValue("font-style") || "normal",
          r.style.getPropertyValue("unicode-range") || "",
        );
      }
    }
  };

  const lookupSources = (family) => {
    scanStylesheetSources();
    const key = cleanFamily(family).toLowerCase();
    const canonical = key === "inter" ? "inter variable" : key;
    return fontSources.get(key) || fontSources.get(canonical) || BUNDLED_FONT_SOURCES.get(canonical) || null;
  };

  const resetMeasureFont = () => {
    if (mctx) {
      mctx.font = "10px sans-serif";
      if (hasCtxFeat) mctx.fontFeatureSettings = "normal";
    }
    lastFont = "";
    lastLs = NaN;
    lastFeat = "";
    lastBaseKey = "";
    lastBaseVal = NaN;
    lastFmFont = "";
    lastFm = null;
    if (open && ta && lastInlineStyle) updateInlineEditor(lastInlineStyle);
  };

  const notifyBaseLoaded = (baseFam, weight, style) => {
    onFontLoaded?.(baseFam, weight, style, true);
    if (baseFam.toLowerCase() === "inter variable") {
      onFontLoaded?.("Inter", weight, style, true);
    }
  };

  /// Registers and loads a `FontFace` alias carrying `featureSettings` for `family`.
  /// Returns `{ alias, status }` where `status` is `"loaded" | "loading" | "failed"`.
  function ensureFeatureFont(family, rawFeatures, explicitAlias = "", notify = true) {
    const baseFam = cleanFamily(family);
    const norm = normalizeFeatureSettings(rawFeatures);
    if (!baseFam || !norm || typeof FontFace === "undefined" || typeof document === "undefined" || !document.fonts) {
      return { alias: "", status: "failed", css: "" };
    }
    const alias = explicitAlias || `${baseFam}${OT_ALIAS_MARK}${norm.slug}`;
    const cur = aliasState.get(alias);
    const srcs = lookupSources(baseFam);
    if (!srcs || !srcs.length) {
      return { alias, status: cur || "failed", css: norm.css };
    }
    let seen = aliasSeen.get(alias);
    if (!seen) { seen = new Set(); aliasSeen.set(alias, seen); }
    const pending = srcs.filter((entry) => !seen.has(entry));
    if (!pending.length && cur) {
      if ((cur === "loading" || (aliasInFlight.get(alias) || 0) > 0) && notify) aliasNotify.add(alias);
      return { alias, status: cur, css: norm.css };
    }
    for (const entry of pending) seen.add(entry);
    const rawKey = baseFam.toLowerCase();
    aliasMeta.set(alias, { baseFam, rawFeatures, key: rawKey === "inter" ? "inter variable" : rawKey });
    if (cur !== "loaded") aliasState.set(alias, "loading");
    if (notify) aliasNotify.add(alias);
    aliasInFlight.set(alias, (aliasInFlight.get(alias) || 0) + 1);
    const loads = pending.map(async (entry) => {
      const desc = { weight: entry.weight, style: entry.style, featureSettings: norm.css };
      if (entry.unicodeRange) desc.unicodeRange = entry.unicodeRange;
      const face = new FontFace(alias, entry.src, desc);
      addedFaces.add(face);
      await face.load();
      document.fonts.add(face);
      return entry;
    });
    Promise.allSettled(loads).then((res) => {
      const left = Math.max(0, (aliasInFlight.get(alias) || 1) - 1);
      if (left) aliasInFlight.set(alias, left); else aliasInFlight.delete(alias);
      const fulfilled = res.filter((r) => r.status === "fulfilled");
      const shouldNotify = left === 0 ? aliasNotify.delete(alias) : aliasNotify.has(alias);
      if (fulfilled.length) {
        aliasState.set(alias, "loaded");
        resetMeasureFont();
        if (shouldNotify) {
          for (const r of fulfilled) notifyBaseLoaded(baseFam, r.value.weight, r.value.style);
        }
      } else if (left === 0 && aliasState.get(alias) !== "loaded") {
        aliasState.set(alias, "failed");
      }
    });
    return { alias, status: aliasState.get(alias) || "loading", css: norm.css };
  }

  /// Rewrites a CSS `font` shorthand to prepend (or strip) the `featureSettings` `FontFace` alias.
  function resolveFeatureFont(fontCss, rawFeatures) {
    const parsed = splitFontCss(fontCss);
    if (!parsed || !parsed.first) return fontCss;
    const markIdx = parsed.first.indexOf(OT_ALIAS_MARK);
    const baseFam = markIdx >= 0 ? parsed.first.slice(0, markIdx) : parsed.first;
    const baseList = markIdx >= 0 ? (parsed.rest || JSON.stringify(baseFam)) : parsed.list;
    const norm = normalizeFeatureSettings(rawFeatures);
    if (!norm) return `${parsed.prefix}${baseList}`;
    const info = ensureFeatureFont(baseFam, rawFeatures);
    if (!info.alias || info.status === "failed") return `${parsed.prefix}${baseList}`;
    return `${parsed.prefix}${JSON.stringify(info.alias)}, ${baseList}`;
  }

  function measureSpanWidth(baseFontCss, featCss, text, ls) {
    if (typeof document === "undefined" || !document.body || !document.createElement) return NaN;
    if (!mspan) {
      mspan = document.createElement("span");
      mspan.setAttribute("aria-hidden", "true");
      Object.assign(mspan.style, {
        position: "fixed", left: "-100000px", top: "-100000px", visibility: "hidden",
        pointerEvents: "none", whiteSpace: "pre", margin: "0", padding: "0", border: "0",
      });
      document.body.appendChild(mspan);
    }
    mspan.style.font = baseFontCss;
    mspan.style.fontFeatureSettings = featCss || "normal";
    mspan.style.letterSpacing = `${ls}px`;
    mspan.textContent = text || "";
    const w = mspan.getBoundingClientRect().width;
    return Number.isFinite(w) ? w : NaN;
  }

  const onFontsDone = (ev) => {
    resetMeasureFont();
    const faces = ev?.fontfaces;
    if (!Array.isArray(faces)) return;
    for (const f of faces) {
      if (!f || addedFaces.has(f) || f.status !== "loaded") continue;
      const fam = cleanFamily(f.family);
      if (fam && !fam.includes(OT_ALIAS_MARK)) {
        onFontLoaded?.(fam, String(f.weight || "400"), String(f.style || "normal"), true);
      }
    }
  };
  const fontSet = typeof document !== "undefined" ? document.fonts : null;
  fontSet?.addEventListener?.("loadingdone", onFontsDone);

  // Warm the bundled Inter Variable `tnum` alias (same-origin, already cached by tokens.css)
  // so tabular numerals measure and render synchronously on the first Canvas2D draw.
  if (!hasCtxFeat && fontSet && typeof FontFace !== "undefined") {
    ensureFeatureFont("Inter Variable", "tnum", "", false);
  }
  if (typeof window !== "undefined") {
    (window.__bw_caps ||= {}).featureFont = resolveFeatureFont;
  }

  function measureRun(fontCss, text, lsPx = 0, outF32 = null, features = "") {
    if (!mctx) {
      if (outF32) outF32[0] = outF32[1] = outF32[2] = 0;
      return { width: 0, ascent: 0, descent: 0 };
    }
    let effFont = fontCss;
    let baseFont = fontCss;
    let featCss = "";
    let needSpanFallback = false;

    const hasMark = typeof fontCss === "string" && fontCss.includes(OT_ALIAS_MARK);
    if (hasMark || features) {
      const parsed = splitFontCss(fontCss);
      if (parsed && parsed.first) {
        const mi = parsed.first.indexOf(OT_ALIAS_MARK);
        const baseFam = mi >= 0 ? parsed.first.slice(0, mi) : parsed.first;
        const rawFeat = features || (mi >= 0 ? parsed.first.slice(mi + OT_ALIAS_MARK.length) : "");
        const explicitAlias = mi >= 0 && !features ? parsed.first : "";
        const baseList = mi >= 0 ? (parsed.rest || JSON.stringify(baseFam)) : parsed.list;
        baseFont = `${parsed.prefix}${baseList}`;
        const norm = normalizeFeatureSettings(rawFeat);
        if (norm) {
          featCss = norm.css;
          if (hasCtxFeat) {
            effFont = baseFont;
          } else {
            const info = ensureFeatureFont(baseFam, rawFeat, explicitAlias);
            if (info.status === "loaded" && info.alias) {
              effFont = `${parsed.prefix}${JSON.stringify(info.alias)}, ${baseList}`;
            } else {
              effFont = baseFont;
              needSpanFallback = true;
            }
          }
        }
      }
    }

    const fontChanged = effFont !== lastFont;
    if (fontChanged) { mctx.font = effFont; lastFont = effFont; }
    const ls = Number.isFinite(lsPx) ? lsPx : 0;
    if (hasLs && (fontChanged || ls !== lastLs)) { mctx.letterSpacing = `${ls}px`; lastLs = ls; }
    if (hasCtxFeat && (fontChanged || featCss !== lastFeat)) {
      mctx.fontFeatureSettings = featCss || "normal";
      lastFeat = featCss;
    }
    const m = mctx.measureText(text || "");
    let width = Number.isFinite(m.width) ? m.width : 0;
    if (needSpanFallback && featCss && text) {
      const sw = measureSpanWidth(baseFont, featCss, text, ls);
      if (Number.isFinite(sw) && sw > 0) width = sw;
    }
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    if (outF32) { outF32[0] = width; outF32[1] = ascent; outF32[2] = descent; }
    return { width, ascent, descent };
  }

  async function loadFontFace(family, srcUrlOrBuf, weight = "400", style = "normal", unicodeRange = "", featureSettings = "") {
    const fam = cleanFamily(family);
    const w = String(weight || "400"), st = String(style || "normal");
    if (!fam || typeof FontFace === "undefined" || typeof document === "undefined" || !document.fonts) {
      onFontLoaded?.(fam || family, w, st, false);
      return false;
    }
    try {
      const src = typeof srcUrlOrBuf === "string" && !/^(url|local)\(/i.test(srcUrlOrBuf)
        ? `url(${JSON.stringify(srcUrlOrBuf)})` : srcUrlOrBuf;
      const desc = unicodeRange ? { weight: w, style: st, unicodeRange } : { weight: w, style: st };
      const norm = normalizeFeatureSettings(featureSettings);
      if (norm) desc.featureSettings = norm.css;
      const face = new FontFace(fam, src, desc);
      addedFaces.add(face);
      await face.load();
      document.fonts.add(face);
      if (!norm && !fam.includes(OT_ALIAS_MARK)) {
        recordSource(fam, src, w, st, unicodeRange);
      }
      resetMeasureFont();
      onFontLoaded?.(fam, w, st, true);
      return true;
    } catch {
      onFontLoaded?.(fam, w, st, false);
      return false;
    }
  }

  async function fetchText(url) {
    try {
      const res = await fetch(url, { mode: "cors" });
      return res.ok ? await res.text() : "";
    } catch { return ""; }
  }

  async function queryLocalFonts() {
    if (typeof window === "undefined" || typeof window.queryLocalFonts !== "function") return [];
    try {
      const faces = await window.queryLocalFonts();
      if (!Array.isArray(faces)) return [];
      return faces.map((f) => ({ family: f.family || "", fullName: f.fullName || "", postscriptName: f.postscriptName || "", style: f.style || "" }));
    } catch { return []; }
  }

  function isFontLoaded(fontCss) {
    if (typeof document === "undefined" || !document.fonts?.check) return false;
    try { return document.fonts.check(fontCss); } catch { return false; }
  }

  // Mirrors `blood-canvas2d.js` opcode 56 so DOM OpenType settings match Canvas2D text runs.
  function applyOpenTypeStyle(st, rawOt, baseCaps) {
    const raw = String(rawOt || "").trim();
    const num = [], lig = [];
    let caps = "", kern = "auto", hasSmcp = false, hasC2sc = false, hasPcap = false, hasC2pc = false;
    if (raw) {
      const items = [];
      for (const seg of raw.split(",")) {
        const s = seg.trim();
        if (!s) continue;
        const m = /^["']?([a-zA-Z0-9]{4})["']?\s+(on|off|\d+)$/i.exec(s);
        if (m) items.push(`${m[1]}=${m[2]}`);
        else for (const p of s.split(/\s+/)) if (p) items.push(p);
      }
      for (const part of items) {
        let on = true, tok = part.replace(/["']/g, "");
        if (tok.startsWith("-")) { on = false; tok = tok.slice(1); }
        else if (tok.startsWith("+")) { tok = tok.slice(1); }
        const eq = tok.indexOf("=");
        if (eq > 0) {
          const rhs = tok.slice(eq + 1).toLowerCase();
          tok = tok.slice(0, eq);
          const val = rhs === "off" || rhs === "0" ? 0 : (Number.parseInt(rhs, 10) || 1);
          on = val !== 0;
        }
        const tag = tok.toLowerCase();
        if (!/^[a-z0-9]{4}$/.test(tag)) continue;
        if (tag === "tnum" && on) num.push("tabular-nums");
        else if (tag === "pnum" && on) num.push("proportional-nums");
        else if (tag === "lnum" && on) num.push("lining-nums");
        else if (tag === "onum" && on) num.push("oldstyle-nums");
        else if (tag === "frac" && on) num.push("diagonal-fractions");
        else if (tag === "afrc" && on) num.push("stacked-fractions");
        else if (tag === "ordn" && on) num.push("ordinal");
        else if (tag === "zero" && on) num.push("slashed-zero");
        else if (tag === "smcp" && on) hasSmcp = true;
        else if (tag === "c2sc" && on) hasC2sc = true;
        else if (tag === "pcap" && on) hasPcap = true;
        else if (tag === "c2pc" && on) hasC2pc = true;
        else if (tag === "unic" && on) caps = "unicase";
        else if (tag === "titl" && on) caps = "titling-caps";
        else if (tag === "liga" || tag === "clig") lig.push(on ? "common-ligatures" : "no-common-ligatures");
        else if (tag === "dlig") lig.push(on ? "discretionary-ligatures" : "no-discretionary-ligatures");
        else if (tag === "hlig") lig.push(on ? "historical-ligatures" : "no-historical-ligatures");
        else if (tag === "calt") lig.push(on ? "contextual" : "no-contextual");
        else if (tag === "kern") kern = on ? "normal" : "none";
      }
      if (hasSmcp && hasC2sc) caps = "all-small-caps";
      else if (hasSmcp) caps = "small-caps";
      else if (hasPcap && hasC2pc) caps = "all-petite-caps";
      else if (hasPcap) caps = "petite-caps";
    }
    const norm = raw ? normalizeFeatureSettings(raw) : null;
    st.fontKerning = kern;
    st.fontVariantCaps = caps || baseCaps || "normal";
    st.fontVariantNumeric = num.length ? num.join(" ") : "normal";
    st.fontVariantLigatures = lig.length ? lig.join(" ") : "normal";
    st.fontFeatureSettings = norm ? norm.css : "normal";
  }

  function getInlineFontMetrics(fontCss, fsz) {
    if (fontCss && fontCss === lastFmFont && lastFm) return lastFm;
    const rm = fontCss ? measureRun(fontCss, "Hgqp", 0) : { ascent: 0, descent: 0 };
    const hasAsc = rm.ascent > 0;
    const asc = hasAsc ? rm.ascent : fsz * 0.88;
    const desc = hasAsc && rm.descent >= 0 ? rm.descent : fsz * 0.24;
    const sum = asc + desc;
    const autoLh = hasAsc && sum > 0 ? sum : fsz * 1.2;
    const capH = Math.min(asc, fsz * 0.72);
    const fm = { asc, desc, autoLh, capH };
    if (fontCss) { lastFmFont = fontCss; lastFm = fm; }
    return fm;
  }

  // Measures the browser's actual CSS inline-box first-line baseline so we can cancel
  // integer half-leading rounding differences against Canvas2D's float `baseline_offset`.
  function measureDomBaseline(fontCss, fsz, lh, rawOt, baseCaps) {
    if (typeof document === "undefined" || !document.body || !document.createElement) return NaN;
    const key = `${fontCss}|${fsz}|${lh}|${rawOt}|${baseCaps}`;
    if (key === lastBaseKey) return lastBaseVal;
    if (!mbase) {
      mbase = document.createElement("div");
      mbase.setAttribute("aria-hidden", "true");
      Object.assign(mbase.style, {
        position: "fixed", left: "-100000px", top: "-100000px", visibility: "hidden",
        pointerEvents: "none", whiteSpace: "pre", margin: "0", padding: "0", border: "0",
        boxSizing: "content-box",
      });
      mbaseProbe = document.createElement("span");
      Object.assign(mbaseProbe.style, {
        display: "inline-block", width: "0", height: "0", margin: "0", padding: "0",
        border: "0", verticalAlign: "baseline",
      });
      mbase.appendChild(document.createTextNode("H"));
      mbase.appendChild(mbaseProbe);
      document.body.appendChild(mbase);
    }
    const ms = mbase.style;
    if (fontCss) ms.font = fontCss;
    ms.fontSize = `${fsz}px`;
    ms.lineHeight = `${lh}px`;
    ms.fontOpticalSizing = "auto";
    ms.fontVariationSettings = "normal";
    ms.fontSynthesis = "weight style small-caps";
    applyOpenTypeStyle(ms, rawOt, baseCaps);
    const br = mbase.getBoundingClientRect();
    const pr = mbaseProbe.getBoundingClientRect();
    const val = br.height > 0 ? (pr.top - br.top) : NaN;
    lastBaseKey = key;
    lastBaseVal = Number.isFinite(val) ? val : NaN;
    return lastBaseVal;
  }

  function layoutInlineEditor() {
    const cur = inlineState;
    if (!ta || !cur || ta.style.display === "none") return;
    const st = ta.style;
    st.padding = "0px";
    let effW, boxW;
    if (cur.isAutoWH) {
      st.width = "1px";
      const contentW = ta.value ? ta.scrollWidth : 0;
      effW = Math.max(1, cur.rawW > 0 ? cur.rawW : Math.max(8, contentW));
      // Keep exact node width when scrollWidth only differs by integer ceiling so center/right stay put.
      boxW = contentW > effW + 1 ? contentW : effW;
    } else {
      effW = Math.max(1, cur.rawW > 0 ? cur.rawW : Math.max(8, cur.fsz));
      boxW = effW;
    }
    st.width = `${boxW}px`;
    st.height = "0px";
    const rawScrollH = ta.scrollHeight;
    const lineCount = Math.max(1, Math.round(rawScrollH / cur.lh));
    const rawContentH = lineCount * cur.lh;

    const topTrim = cur.trimCap ? Math.max(0, cur.canvasBaseline - cur.capH) : 0;
    const botTrim = cur.trimCap ? Math.max(0, cur.lh - cur.canvasBaseline) : 0;
    const layoutH = cur.trimCap ? Math.max(1, rawContentH - topTrim - botTrim) : rawContentH;
    const effH = Math.max(1, cur.rawH > 0 ? cur.rawH : layoutH);
    const offsetY = cur.alignV === "middle"
      ? (effH - layoutH) * 0.5
      : (cur.alignV === "bottom" ? (effH - layoutH) : 0);
    const shiftY = offsetY - topTrim + cur.baselineDelta;

    const extraW = Math.max(0, boxW - effW);
    const shiftX = extraW > 0
      ? (cur.align === "center" ? -extraW * 0.5 : (cur.align === "right" ? -extraW : 0))
      : 0;

    // `<textarea>` always clips to its padding box (`overflow: visible` computes to `auto`),
    // so non-truncated nodes add transparent overhang padding offset in node-local space.
    const caretSlack = Math.max(4, Math.ceil(2 / Math.max(0.1, cur.z)));
    let padLeft = 0, padRight = 0, padTop = 0, padBottom = 0, localDx = shiftX, localDy = 0, boxH = effH;
    if (cur.isTrunc) {
      if (shiftY >= 0) {
        const intShift = Math.floor(shiftY);
        padTop = intShift;
        localDy = shiftY - intShift;
        boxH = Math.max(1, effH - intShift);
      } else {
        localDy = shiftY;
        boxH = Math.max(1, effH);
      }
    } else {
      const tightLead = Math.max(0, (cur.asc + cur.desc - cur.lh) * 0.5);
      const padX = Math.ceil(Math.max(4, cur.fsz * 0.25, Math.abs(cur.ls) + 2));
      const padY = Math.ceil(Math.max(4, cur.fsz * 0.35, tightLead + 4));
      padLeft = padX;
      padRight = padX + (cur.isAutoWH ? caretSlack : 2);
      padBottom = padY;
      localDx = shiftX - padLeft;
      if (shiftY >= 0) {
        // Keep padding-top integral and carry the fractional sub-pixel shift in the matrix transform.
        const intShift = Math.floor(shiftY);
        padTop = padY + intShift;
        localDy = -padY + (shiftY - intShift);
        boxH = Math.max(rawContentH, effH - intShift);
      } else {
        padTop = padY;
        localDy = shiftY - padY;
        boxH = Math.max(rawContentH, effH - shiftY);
      }
    }

    st.padding = `${padTop}px ${padRight}px ${padBottom}px ${padLeft}px`;
    st.height = `${boxH}px`;
    const ex = cur.sx0 + cur.ma * localDx + cur.mc * localDy;
    const ey = cur.sy0 + cur.mb * localDx + cur.md * localDy;
    st.left = "0px";
    st.top = "0px";
    st.transform = `matrix(${cur.ma}, ${cur.mb}, ${cur.mc}, ${cur.md}, ${ex}, ${ey})`;
    if (ta.scrollTop !== 0) ta.scrollTop = 0;
    if (ta.scrollLeft !== 0) ta.scrollLeft = 0;

    cur.hitX0 = Math.min(0, shiftX);
    cur.hitX1 = Math.max(effW, shiftX + boxW);
    cur.hitY0 = Math.min(0, shiftY);
    cur.hitY1 = cur.isTrunc ? effH : Math.max(effH, shiftY + rawContentH);
  }

  const isInsideInlineBox = (e) => {
    const cur = inlineState;
    const parent = ta?.parentElement;
    if (!cur || !parent) return true;
    const det = cur.ma * cur.md - cur.mb * cur.mc;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return true;
    const pr = parent.getBoundingClientRect();
    const dx = e.clientX - pr.left - cur.sx0;
    const dy = e.clientY - pr.top - cur.sy0;
    const lx = (cur.md * dx - cur.mc * dy) / det;
    const ly = (-cur.mb * dx + cur.ma * dy) / det;
    const tol = 2 / Math.max(0.1, cur.z);
    return lx >= cur.hitX0 - tol && lx <= cur.hitX1 + tol && ly >= cur.hitY0 - tol && ly <= cur.hitY1 + tol;
  };

  const emit = (kind) => {
    if (ta) onTextEdit?.({ kind, text: ta.value, composing, selStart: ta.selectionStart ?? 0, selEnd: ta.selectionEnd ?? 0 });
  };
  const commitAndClose = () => { if (open) { emit("commit"); closeInlineEditor(); } };
  const onOutsideDown = (e) => {
    if (!open || !armed || !ta) return;
    if (e.target !== ta && !ta.contains(e.target)) commitAndClose();
    else if (!isInsideInlineBox(e)) commitAndClose();
  };

  function ensureTextarea() {
    if (ta || typeof document === "undefined") return ta;
    ta = document.createElement("textarea");
    ta.className = "bd-inline-text-editor";
    for (const [k, v] of [["rows", "1"], ["spellcheck", "false"], ["autocapitalize", "off"], ["autocomplete", "off"], ["autocorrect", "off"], ["aria-label", "Edit text"]]) {
      ta.setAttribute(k, v);
    }
    Object.assign(ta.style, {
      position: "absolute", left: "0px", top: "0px", margin: "0", padding: "0", border: "0", outline: "none",
      background: "transparent", resize: "none", overflow: "hidden", boxSizing: "content-box",
      transformOrigin: "0 0", caretColor: "var(--bd-cv-select, #e12631)", userSelect: "text",
      pointerEvents: "auto", zIndex: "25", display: "none", whiteSpace: "pre-wrap", overflowWrap: "break-word",
    });
    const stop = (e) => { if (open) e.stopPropagation(); };
    const stopSel = (e) => { if (open) { e.stopPropagation(); emit("select"); } };
    ta.addEventListener("compositionstart", () => { composing = true; });
    ta.addEventListener("compositionend", () => { composing = false; if (open) { layoutInlineEditor(); emit("change"); } });
    ta.addEventListener("input", () => { if (open) { layoutInlineEditor(); emit("change"); } });
    ta.addEventListener("keydown", (e) => {
      if (!open) return;
      e.stopPropagation();
      if (composing || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) { e.preventDefault(); commitAndClose(); }
    });
    for (const ev of ["keypress", "pointerdown", "pointermove", "mousedown", "dblclick"]) ta.addEventListener(ev, stop);
    ta.addEventListener("keyup", stopSel);
    ta.addEventListener("pointerup", stopSel);
    ta.addEventListener("select", () => { if (open) emit("select"); });
    ta.addEventListener("wheel", (e) => { if (!e.ctrlKey && !e.metaKey) e.stopPropagation(); }, { passive: true });
    return ta;
  }

  function updateInlineEditor(s) {
    if (!ta || !s) return;
    lastInlineStyle = s;
    const st = ta.style;
    const num = (v, fb) => (typeof v === "number" && Number.isFinite(v) ? v : fb);

    // Lay out in document space and scale with the exact world-to-screen affine matrix so
    // variable-font `opsz`, kerning, tracking, and line-wrap breaks match Canvas2D at every zoom.
    const docFsz = s.doc_font_size_px ?? s.docFontSizePx;
    const zoomIn = s.zoom;
    const docMode = typeof docFsz === "number" && Number.isFinite(docFsz) && docFsz > 0
      && typeof zoomIn === "number" && Number.isFinite(zoomIn) && zoomIn > 0;
    const z = docMode ? zoomIn : 1;

    const sx0 = num(s.left, inlineState?.sx0 ?? 0);
    const sy0 = num(s.top, inlineState?.sy0 ?? 0);
    const rawW = docMode ? num(s.doc_width ?? s.docWidth, 0) : num(s.width, 0);
    const rawH = docMode ? num(s.doc_height ?? s.docHeight, 0) : num(s.height, 0);

    const xa = s.xf_a ?? s.xfA, xb = s.xf_b ?? s.xfB, xc = s.xf_c ?? s.xfC, xd = s.xf_d ?? s.xfD;
    let ma, mb, mc, md;
    if ([xa, xb, xc, xd].every((v) => typeof v === "number" && Number.isFinite(v))) {
      ma = xa * z; mb = xb * z; mc = xc * z; md = xd * z;
    } else {
      const rad = num(s.rot_deg ?? s.rotDeg, 0) * (Math.PI / 180);
      const cs = Math.cos(rad), sn = Math.sin(rad);
      ma = cs * z; mb = sn * z; mc = -sn * z; md = cs * z;
    }

    const font = (docMode ? (s.doc_font_css ?? s.docFontCss) : null) || s.font_css || s.fontCss || "";
    const fsz = Math.max(0.5, docMode ? docFsz : num(s.font_size_px ?? s.fontSizePx, 14));
    const fm = getInlineFontMetrics(font, fsz);
    const lhAuto = Boolean(s.line_height_auto ?? s.lineHeightAuto);
    const lhRaw = docMode ? (s.doc_line_height_px ?? s.docLineHeightPx) : (s.line_height_px ?? s.lineHeightPx);
    const lh = Math.max(1, lhAuto ? fm.autoLh : num(lhRaw, fm.autoLh));
    const ls = docMode
      ? num(s.doc_letter_spacing_px ?? s.docLetterSpacingPx, 0)
      : num(s.letter_spacing_px ?? s.letterSpacingPx, 0);
    const pi = Math.max(0, docMode
      ? num(s.doc_text_indent_px ?? s.docTextIndentPx, 0)
      : num(s.text_indent_px ?? s.textIndentPx, 0));
    const ot = String(s.open_type ?? s.openType ?? s.fontFeatureSettings ?? "").trim();
    const textTransform = s.text_transform ?? s.textTransform ?? "none";
    const baseCaps = s.font_variant_caps ?? s.fontVariantCaps ?? "normal";
    const textDecor = s.text_decoration ?? s.textDecoration ?? "none";
    const col = s.color_css ?? s.colorCss ?? "#FFFFFF";
    const opacity = Math.max(0, Math.min(1, num(s.opacity, 1)));
    const align = s.align || "left";
    const alignV = s.align_v ?? s.alignV ?? "top";
    const autoResize = s.auto_resize ?? s.autoResize ?? "fixed";
    const trimCap = Boolean(s.trim_cap ?? s.trimCap);
    const isAutoWH = autoResize === "width-and-height";
    const isTrunc = autoResize === "truncate";

    // Always set `font` shorthand first, then explicitly write and reset every sub-property
    // so nothing leaks from `body` defaults or a previously edited text node.
    if (font) st.font = font;
    st.fontSize = `${fsz}px`;
    st.lineHeight = `${lh}px`;
    st.fontOpticalSizing = "auto";
    st.fontVariationSettings = "normal";
    st.fontSynthesis = "weight style small-caps";
    applyOpenTypeStyle(st, ot, baseCaps);
    st.letterSpacing = `${ls}px`;
    st.textTransform = textTransform;
    st.textDecoration = textDecor;
    if (textDecor && textDecor !== "none") {
      const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
      const invScale = 1 / Math.max(1, z * dpr);
      st.textDecorationSkipInk = "none";
      st.textDecorationThickness = `${Math.max(invScale, fsz * 0.065)}px`;
      st.textUnderlineOffset = `${Math.max(1.2, fsz * 0.12)}px`;
    } else {
      st.textDecorationSkipInk = "auto";
      st.textDecorationThickness = "auto";
      st.textUnderlineOffset = "auto";
    }
    st.textIndent = pi > 0 ? `${pi}px` : "0px";
    if (pi > 0) st.textIndent = `${pi}px each-line`;
    st.color = col;
    st.setProperty("--bd-edit-color", col);
    st.opacity = String(opacity);
    st.textAlign = align;
    st.whiteSpace = isAutoWH ? "pre" : "pre-wrap";
    st.overflowWrap = isAutoWH ? "normal" : "break-word";
    st.wordBreak = "normal";
    st.overflow = "hidden";
    st.boxSizing = "content-box";
    st.transformOrigin = "0 0";

    const canvasBaseline = (lh - (fm.asc + fm.desc)) * 0.5 + fm.asc;
    const domBaseline = measureDomBaseline(font, fsz, lh, ot, baseCaps);
    const rawDelta = Number.isFinite(domBaseline) ? (canvasBaseline - domBaseline) : 0;
    const baselineDelta = Math.abs(rawDelta) <= fsz ? rawDelta : 0;

    inlineState = {
      sx0, sy0, ma, mb, mc, md, z,
      rawW, rawH, fsz, lh, ls,
      asc: fm.asc, desc: fm.desc, capH: fm.capH,
      canvasBaseline, baselineDelta,
      align, alignV, isAutoWH, isTrunc, trimCap,
      hitX0: 0, hitX1: Math.max(1, rawW), hitY0: 0, hitY1: Math.max(1, rawH),
    };
    layoutInlineEditor();
  }

  function openInlineEditor(container, styleObj, text = "") {
    if (open) commitAndClose();
    const el = ensureTextarea();
    if (!el || !container) return false;
    if (el.parentNode !== container) container.appendChild(el);
    composing = armed = false;
    el.value = text ?? "";
    el.style.display = "block";
    updateInlineEditor(styleObj);
    open = true;
    el.focus({ preventScroll: true });
    el.select();
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", onOutsideDown, true);
      armTimer = window.setTimeout(() => { armed = true; }, 0);
    }
    return true;
  }

  function closeInlineEditor() {
    open = composing = armed = false;
    inlineState = null;
    lastInlineStyle = null;
    if (typeof window !== "undefined") {
      if (armTimer) { window.clearTimeout(armTimer); armTimer = 0; }
      window.removeEventListener("pointerdown", onOutsideDown, true);
    }
    if (ta) ta.style.display = "none";
  }

  function destroy() {
    closeInlineEditor();
    fontSet?.removeEventListener?.("loadingdone", onFontsDone);
    if (typeof window !== "undefined" && window.__bw_caps?.featureFont === resolveFeatureFont) {
      delete window.__bw_caps.featureFont;
    }
    mspan?.parentNode?.removeChild(mspan);
    mbase?.parentNode?.removeChild(mbase);
    ta?.parentNode?.removeChild(ta);
    mspan = mbase = mbaseProbe = ta = mctx = mcanvas = null;
    lastFont = "";
    lastLs = NaN;
    lastFeat = "";
    lastBaseKey = "";
    lastBaseVal = NaN;
    lastFmFont = "";
    lastFm = null;
  }

  return {
    measureRun, loadFontFace, ensureFeatureFont, resolveFeatureFont,
    fetchText, queryLocalFonts, isFontLoaded,
    openInlineEditor, updateInlineEditor, closeInlineEditor, destroy,
  };
}
