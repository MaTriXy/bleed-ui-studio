// bd-text-shim.js — thin Web-API syscall trampoline for pkg/render/text.blood.
// Blood owns layout and painting. The textarea mirrors the source for native input and IME.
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

function featurePairs(raw, allowSlug = false) {
  const txt = String(raw || "").trim();
  if (!txt) return [];
  const items = [];
  for (const seg of txt.split(allowSlug ? /[,_]/ : ",")) {
    const s = seg.trim();
    if (!s) continue;
    const m = /^["']?([a-zA-Z0-9]{4})["']?\s+(on|off|\d+)$/i.exec(s);
    if (m) items.push(`${m[1]}=${m[2]}`);
    else for (const p of s.split(/\s+/)) if (p) items.push(p);
  }
  const pairs = [];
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
    pairs.push([tag, val]);
  }
  return pairs;
}

/// Normalizes an `open_type` tag list (e.g. `"tnum"`, `"liga,tnum"`, `'"tnum" 1, -liga'`)
/// into `{ css: '"liga" 1, "tnum" 1', slug: 'liga_tnum' }`, or `null` when empty/invalid.
export function normalizeFeatureSettings(raw) {
  const map = new Map(featurePairs(raw, true));
  if (!map.size) return null;
  const entries = [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    css: entries.map(([k, v]) => `"${k}" ${v}`).join(", "),
    slug: entries.map(([k, v]) => (v === 1 ? k : `${k}=${v}`)).join("_"),
  };
}

// Canvas2D opcode 56 applies these properties even when featureSettings needs a FontFace alias.
const numericVariants = {
  tnum: "tabular-nums", pnum: "proportional-nums", lnum: "lining-nums", onum: "oldstyle-nums",
  frac: "diagonal-fractions", afrc: "stacked-fractions", ordn: "ordinal", zero: "slashed-zero",
};
const ligatureVariants = {
  liga: "common-ligatures", clig: "common-ligatures", dlig: "discretionary-ligatures",
  hlig: "historical-ligatures", calt: "contextual",
};

function setMeasureFeatures(ctx, raw) {
  const pairs = featurePairs(raw), num = [], lig = [];
  let caps = "", kern = "auto", smcp = false, c2sc = false, pcap = false, c2pc = false;
  for (const [tag, on] of pairs) {
    if (numericVariants[tag] && on) num.push(numericVariants[tag]);
    else if (ligatureVariants[tag]) lig.push((on ? "" : "no-") + ligatureVariants[tag]);
    else if (tag === "kern") kern = on ? "normal" : "none";
    else if (tag === "smcp" && on) smcp = true;
    else if (tag === "c2sc" && on) c2sc = true;
    else if (tag === "pcap" && on) pcap = true;
    else if (tag === "c2pc" && on) c2pc = true;
    else if (tag === "unic" && on) caps = "unicase";
    else if (tag === "titl" && on) caps = "titling-caps";
  }
  if (smcp) caps = c2sc ? "all-small-caps" : "small-caps";
  else if (pcap) caps = c2pc ? "all-petite-caps" : "petite-caps";
  if ("fontKerning" in ctx) ctx.fontKerning = kern;
  if ("fontVariantCaps" in ctx && (!raw || caps)) ctx.fontVariantCaps = caps || "normal";
  if ("fontVariantNumeric" in ctx) ctx.fontVariantNumeric = num.join(" ") || "normal";
  if ("fontVariantLigatures" in ctx) ctx.fontVariantLigatures = lig.join(" ") || "normal";
  if ("fontFeatureSettings" in ctx) ctx.fontFeatureSettings = pairs.map(([k, v]) => `"${k}" ${v}`).join(", ") || "normal";
}

function splitFontCss(fontCss) {
  const s = String(fontCss || "");
  // Reading ctx.font can drop the default weight and start directly with the size.
  const m = /^(.*?\b\d+(?:\.\d+)?px(?:\s*\/\s*[^\s]+)?\s+)(.+)$/i.exec(s);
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

export function createTextShim({ onFontLoaded, onTextEdit, hostEl = globalThis.document?.body } = {}) {
  let mcanvas = makeMeasureCanvas();
  let mctx = mcanvas ? mcanvas.getContext("2d") : null;
  const hasLs = Boolean(mctx && "letterSpacing" in mctx);
  const hasCtxFeat = Boolean(mctx && "fontFeatureSettings" in mctx);
  let lastFont = "", lastLs = NaN, lastFeat = "";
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
      setMeasureFeatures(mctx, "");
    }
    lastFont = "";
    lastLs = NaN;
    lastFeat = "";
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
        resetMeasureFont();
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
    const fontChanged = fontCss !== lastFont || features !== lastFeat;
    let raw = features;
    if (fontChanged) {
      // The WASM measurement ABI embeds the feature list in the first family.
      if (!raw && fontCss.includes(OT_ALIAS_MARK)) {
        const first = splitFontCss(fontCss)?.first || "";
        const mark = first.indexOf(OT_ALIAS_MARK);
        if (mark >= 0) raw = first.slice(mark + OT_ALIAS_MARK.length).replace(/\\(["\\])/g, "$1").trim();
      }
      // Reset before setting the shorthand so its own small-caps survives.
      if (!raw && (lastFeat || lastFont.includes(OT_ALIAS_MARK))) setMeasureFeatures(mctx, "");
      mctx.font = fontCss;
      lastFont = fontCss;
      lastFeat = features;
    }
    const ls = Number.isFinite(lsPx) ? lsPx : 0;
    if (hasLs && (fontChanged || ls !== lastLs)) { mctx.letterSpacing = `${ls}px`; lastLs = ls; }
    if (fontChanged && raw) {
      setMeasureFeatures(mctx, raw);
      if (!hasCtxFeat) {
        // Use the painter's alias and fallback list even while the face is loading.
        const effFont = resolveFeatureFont(mctx.font, raw);
        if (effFont && effFont !== mctx.font) mctx.font = effFont;
      }
    }
    const m = mctx.measureText(text || "");
    const width = Number.isFinite(m.width) ? m.width : 0;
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

  // Outside the patched app root: the browser owns this input, Blood owns its contents.
  const doc = hostEl?.ownerDocument || globalThis.document;
  const nav = doc?.defaultView?.navigator || globalThis.navigator;
  const isMac = /Mac|iPhone|iPad|iPod/i.test(nav?.platform || nav?.userAgent || "");
  let ta = null, open = false, sid = "", rev = 0;
  let lastText = "", lastStart = 0, lastEnd = 0, lastDir = "none", prevStart = 0, prevEnd = 0;
  let composing = false, compBaseText = "", compMirrorText = "", compStart = 0, compEnd = 0;
  let pendingCompEnd = null, lastCompCommittedText = null, pendingSync = null, suppressSelect = false;
  let wakeTimer = 0, wakeGen = 0;

  const emit = (kind, payload) => { if (open) onTextEdit?.({ op: `text_edit.${kind}`, sid, ...payload }); };
  const normalize = (s) => (s || "").replace(/\r\n?/g, "\n");
  const isTextEditFocused = () => open && doc.activeElement === ta;
  const resetScroll = () => { ta.scrollTop = ta.scrollLeft = 0; };

  function readMirror() {
    const raw = ta.value, text = normalize(raw);
    let start = ta.selectionStart, end = ta.selectionEnd;
    if (raw.length !== text.length) {
      start = normalize(raw.slice(0, start)).length;
      end = normalize(raw.slice(0, end)).length;
    }
    return { text, start, end, dir: ta.selectionDirection || "none" };
  }

  function remember({ text, start, end, dir }) {
    lastText = text;
    prevStart = lastStart = start;
    prevEnd = lastEnd = end;
    lastDir = dir;
  }

  function applyMirror(m) {
    suppressSelect = true;
    try {
      rev = m.rev ?? rev;
      if (m.hasText) {
        const text = normalize(m.text);
        if (ta.value !== text) ta.value = text;
      }
      const start = m.start ?? 0, end = m.end ?? start, dir = m.dir || "none";
      if (ta.selectionStart !== start || ta.selectionEnd !== end || ta.selectionDirection !== dir) {
        ta.setSelectionRange(start, end, dir);
      }
      // Some engines coerce "none" to "forward". Remember the actual direction
      // so even a later, asynchronous selectionchange doesn't echo the sync.
      remember(readMirror());
      resetScroll();
    } finally { suppressSelect = false; }
  }

  function applyCaretRect(rect) {
    if (!rect) return;
    const x = Number(rect.x) || 0, y = Number(rect.y) || 0, angle = Number(rect.angle) || 0;
    const fontSize = Math.max(16, Math.min(64, Number(rect.fontSize) || 16));
    ta.style.fontSize = `${fontSize}px`;
    ta.style.height = `${Math.max(16, Math.min(256, Number(rect.h) || fontSize))}px`;
    ta.style.transform = `translate(${x}px, ${y}px) rotate(${angle}rad)`;
    resetScroll();
  }

  function focusTextEdit() {
    if (!open || isTextEditFocused()) return;
    ta.focus({ preventScroll: true });
    resetScroll();
  }

  function moveTextCaret(m) {
    if (open && m.sid === sid) applyCaretRect(m.rect);
  }

  function syncTextEdit(m) {
    if (!open || m.sid !== sid || m.rev < rev || (pendingSync && m.rev < pendingSync.rev)) return;
    if (composing || pendingCompEnd) {
      // A subsequent selection-only sync must retain an earlier deferred replacement.
      pendingSync = !m.hasText && pendingSync?.hasText ? { ...m, hasText: true, text: pendingSync.text } : m;
    } else {
      pendingSync = null;
      applyMirror(m);
    }
    applyCaretRect(m.rect);
    if (m.focus) focusTextEdit();
  }

  function wakeTextEdit(m) {
    if (!open || m.sid !== sid) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = 0;
    wakeGen = m.gen;
    if (m.delayMs > 0) wakeTimer = setTimeout(() => {
      wakeTimer = 0;
      if (open && sid === m.sid && wakeGen === m.gen) emit("wake", { gen: wakeGen });
    }, m.delayMs);
  }

  function emitCommand(e, cmd) {
    emit("cmd", { cmd, shift: !!e.shiftKey, alt: !!e.altKey, ctrl: !!e.ctrlKey, meta: !!e.metaKey });
  }

  function onKeyDown(e) {
    if (!open) return;
    if (!composing && e.key === "Enter" && (pendingCompEnd || lastCompCommittedText !== null)) {
      e.stopPropagation(); e.preventDefault(); return;
    }
    if (composing || e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }

    const key = e.key.toLowerCase();
    const meta = isMac && e.metaKey, word = isMac ? e.altKey : e.ctrlKey;
    let cmd;
    if (isMac && e.ctrlKey && !e.metaKey && !e.altKey) {
      cmd = { a: "line_start", e: "line_end", k: "del_line_right" }[key];
    }
    if (!cmd && (e.metaKey || e.ctrlKey) && !e.altKey) {
      if (["s", "k", "/", "\\", "=", "+", "-", "0"].includes(key) ||
          ["Backslash", "Equal", "Minus", "Digit0"].includes(e.code)) return;
      if (key === "z") cmd = e.shiftKey ? "redo" : "undo";
      else if (key === "y" && !isMac) cmd = "redo";
      else if (key === "x" && e.shiftKey) cmd = "strike";
      else cmd = { a: "select_all", b: "bold", i: "italic", u: "underline" }[key];
    }
    if (!cmd) {
      switch (e.key) {
        case "ArrowLeft": cmd = meta ? "line_start" : word ? "word_left" : "left"; break;
        case "ArrowRight": cmd = meta ? "line_end" : word ? "word_right" : "right"; break;
        case "ArrowUp": cmd = meta ? "doc_start" : "up"; break;
        case "ArrowDown": cmd = meta ? "doc_end" : "down"; break;
        case "Home": cmd = e.ctrlKey || meta ? "doc_start" : isMac ? "home" : "line_start"; break;
        case "End": cmd = e.ctrlKey || meta ? "doc_end" : isMac ? "end" : "line_end"; break;
        case "PageUp": cmd = "page_up"; break;
        case "PageDown": cmd = "page_down"; break;
        case "Backspace": cmd = meta ? "del_line_left" : word ? "del_word_left" : "backspace"; break;
        case "Delete": cmd = meta ? "del_line_right" : word ? "del_word_right" : "delete"; break;
        case "Enter": cmd = (e.metaKey || e.ctrlKey) ? "escape" : "enter"; break;
        case "Tab": cmd = "tab"; break;
        case "Escape": cmd = "escape"; break;
      }
    }
    // Printable keys, dead keys and native clipboard shortcuts keep browser defaults.
    e.stopPropagation();
    if (cmd) { e.preventDefault(); emitCommand(e, cmd); }
  }

  const inputCommands = {
    historyUndo: "undo", historyRedo: "redo", formatBold: "bold", formatItalic: "italic",
    formatUnderline: "underline", formatStrikeThrough: "strike",
  };
  function beforeInput(e) {
    if (!open || composing || pendingCompEnd || e.isComposing) return;
    const cmd = inputCommands[e.inputType];
    if (cmd) {
      e.preventDefault();
      // A noncancelable edit must first be reverted in the subsequent input handler.
      if (e.cancelable !== false) emitCommand(e, cmd);
      return;
    }
    const current = readMirror();
    prevStart = current.start;
    prevEnd = current.end;
  }

  function emitInput(current, inputType, beforeStart, beforeEnd) {
    remember(current);
    resetScroll();
    emit("input", { baseRev: rev, inputType, ...current, prevStart: beforeStart, prevEnd: beforeEnd });
  }

  function emitComposition(phase, { text, start, end }, data) {
    const cursor = Math.max(0, Math.min(data.length, end - compStart));
    emit("comp", { phase, text, start, end, compStart, compEnd, data, cursor });
  }

  function beginComposition(current) {
    if (pendingCompEnd) finishComposition(current, pendingCompEnd.data);
    if (!open || composing) return;
    composing = true;
    lastCompCommittedText = null;
    compMirrorText = compBaseText = lastText;
    compStart = current.start;
    compEnd = current.end;
    emitComposition("start", current, "");
  }

  function compositionData(text) {
    const suffixLen = compBaseText.length - compEnd;
    return text.slice(compStart, Math.max(compStart, text.length - suffixLen));
  }

  function updateComposition(current, eventData) {
    // compositionupdate can precede the DOM mutation. Only use its data when the
    // value hasn't changed yet; on input the mirror always has the new preedit.
    const data = current.text === compMirrorText && eventData != null ? normalize(eventData) : compositionData(current.text);
    compMirrorText = current.text;
    emitComposition("update", current, data);
  }

  function finishComposition(current, data) {
    if (pendingCompEnd) clearTimeout(pendingCompEnd.timer);
    pendingCompEnd = null;
    lastCompCommittedText = current.text;
    queueMicrotask(() => { lastCompCommittedText = null; });
    if (current.text === compBaseText && (!data || compStart === compEnd)) {
      remember(current);
      emitComposition("end", current, "");
    } else {
      emitInput(current, "insertFromComposition", compStart, compEnd);
    }
    compMirrorText = compBaseText = "";
    // A synchronous reply to the commit already superseded the deferred sync.
    if (pendingSync) { applyMirror(pendingSync); pendingSync = null; }
  }

  function endComposition(e) {
    if (!open || !composing) return;
    composing = false;
    const current = readMirror(), data = normalize(e.data);
    // A microtask can run between native compositionend and input. If the
    // mirror still shows preedit, give input the rest of this task to reconcile.
    if (data && compositionData(current.text) !== data) {
      pendingCompEnd = { data, timer: setTimeout(() => finishComposition(readMirror(), data), 0) };
    } else finishComposition(current, data);
  }

  function onInput(e) {
    if (!open) return;
    const current = readMirror(), type = e.inputType || "insertText";
    if (pendingCompEnd) {
      if (type !== "deleteCompositionText") finishComposition(current, pendingCompEnd.data);
      return;
    }
    if (composing) {
      if (type !== "insertFromComposition") updateComposition(current);
      return;
    }
    if (current.text === lastCompCommittedText) return;
    const cmd = inputCommands[type];
    if (cmd) {
      applyMirror({ hasText: true, text: lastText, start: lastStart, end: lastEnd, dir: lastDir });
      emitCommand(e, cmd);
      return;
    }
    if (current.text === lastText && (type.includes("Composition") || (current.start === lastStart && current.end === lastEnd))) return;
    if (lastCompCommittedText === null && type !== "insertFromComposition" && (e.isComposing || type.includes("Composition"))) {
      beginComposition({ text: lastText, start: prevStart, end: prevEnd });
      updateComposition(current);
      return;
    }
    emitInput(current, type, prevStart, prevEnd);
  }

  function onSelect() {
    if (!open || composing || pendingCompEnd || suppressSelect) return;
    const current = readMirror();
    const { text, start, end, dir } = current;
    if (text !== lastText || (start === lastStart && end === lastEnd && dir === lastDir)) return;
    remember(current);
    emit("select", { start, end, dir });
  }

  function onBlur(e) {
    if (!open) return;
    const session = sid;
    const report = (el) => {
      if (!open || sid !== session || (!e.relatedTarget && isTextEditFocused())) return;
      const inspector = /^(INPUT|TEXTAREA|SELECT)$/.test(el?.tagName) && el.closest?.('.bd-dock[data-side="right"], .bd-popover');
      emit("focus", { owner: inspector ? "inspector" : "none" });
    };
    if (e.relatedTarget) report(e.relatedTarget);
    else queueMicrotask(() => report(doc.activeElement));
  }

  const onSelectionChange = () => { if (isTextEditFocused()) onSelect(); };
  const onVisibilityChange = () => {
    const hidden = doc.hidden || doc.visibilityState === "hidden";
    if (open && (hidden || isTextEditFocused())) emit("focus", { owner: hidden ? "none" : "canvas" });
  };
  const handlers = {
    keydown: onKeyDown, beforeinput: beforeInput, input: onInput, select: onSelect,
    compositionstart: () => { if (open) beginComposition(readMirror()); },
    compositionupdate: (e) => { if (open && composing) updateComposition(readMirror(), e.data); },
    compositionend: endComposition,
    focus: () => emit("focus", { owner: "canvas" }), blur: onBlur,
  };

  function openTextEdit(m) {
    if (!hostEl || !m.sid) return false;
    if (open && m.sid !== sid) closeTextEdit();
    if (!ta) {
      ta = doc.createElement("textarea");
      ta.className = "bd-canvas-input";
      ta.setAttribute("aria-label", "Canvas text editor");
      ta.setAttribute("aria-multiline", "true");
      for (const name of ["autocapitalize", "autocomplete", "autocorrect"]) ta.setAttribute(name, "off");
      ta.spellcheck = false;
      ta.rows = 1;
      ta.wrap = "off";
      ta.tabIndex = -1;
      for (const [ev, fn] of Object.entries(handlers)) ta.addEventListener(ev, fn);
      doc.addEventListener("selectionchange", onSelectionChange);
      doc.addEventListener("visibilitychange", onVisibilityChange);
      hostEl.appendChild(ta);
    }
    open = true;
    sid = m.sid;
    ta.style.display = "block";
    syncTextEdit({ ...m, hasText: true });
    return true;
  }

  function closeTextEdit(m) {
    if (m?.sid && sid && m.sid !== sid) return false;
    const wasFocused = isTextEditFocused();
    if (wakeTimer) clearTimeout(wakeTimer);
    if (pendingCompEnd) clearTimeout(pendingCompEnd.timer);
    wakeTimer = wakeGen = 0;
    open = composing = false;
    sid = compMirrorText = compBaseText = lastText = "";
    rev = lastStart = lastEnd = prevStart = prevEnd = compStart = compEnd = 0;
    lastDir = "none";
    pendingSync = pendingCompEnd = lastCompCommittedText = null;
    if (ta) {
      if (wasFocused) ta.blur();
      ta.style.display = "none";
      ta.value = "";
    }
    return wasFocused;
  }

  function destroy() {
    closeTextEdit();
    if (ta) {
      for (const [ev, fn] of Object.entries(handlers)) ta.removeEventListener(ev, fn);
      doc.removeEventListener("selectionchange", onSelectionChange);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      ta.parentNode?.removeChild(ta);
    }
    fontSet?.removeEventListener?.("loadingdone", onFontsDone);
    if (typeof window !== "undefined" && window.__bw_caps?.featureFont === resolveFeatureFont) {
      delete window.__bw_caps.featureFont;
    }
    ta = mctx = mcanvas = null;
  }

  return {
    measureRun, loadFontFace, ensureFeatureFont, resolveFeatureFont,
    fetchText, queryLocalFonts, isFontLoaded,
    openTextEdit, syncTextEdit, moveTextCaret, wakeTextEdit, closeTextEdit,
    isTextEditOpen: () => open, isTextEditFocused, focusTextEdit, getTextEditEl: () => ta,
    destroy,
  };
}
