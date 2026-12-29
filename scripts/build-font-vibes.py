#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "torch>=2.4",
#   "transformers>=4.48",
#   "pillow>=10.4",
#   "fonttools>=4.53",
#   "brotli>=1.1",
#   "numpy>=1.26",
#   "scipy>=1.13",
#   "scikit-learn>=1.5",
#   "umap-learn>=0.5.6",
#   "sentencepiece>=0.2",
#   "protobuf>=4.25",
#   "httpx>=0.27",
#   "safetensors>=0.4",
#   "accelerate>=1.0",
# ]
# ///
"""Build the offline ML-computed BDFV v1 font-vibe index and 2D UMAP map.

Usage:
  uv run scripts/build-font-vibes.py --work-dir /tmp/bd-font-ml
  uv run scripts/build-font-vibes.py --work-dir /tmp/bd-font-ml --stage index,plot

Stages (cached inside --work-dir for fast, reproducible iteration):
  fetch   Download 1 representative upright font file per catalog family
  render  Inspect with fontTools, render 384x384 neutral specimens, measure geom8
  embed   Encode specimens with SigLIP 2 (384px) on MPS/CUDA/CPU
  index   Compute 16 calibrated axes, 32-D PCA, 2D UMAP, vocab, pack BDFV v1, eval
  plot    Render crisp 2000x1200 dark-mode 2D UMAP visualization (.qa/font-vibe-map.png)
"""

from __future__ import annotations

import argparse
import asyncio
import gzip
import hashlib
import io
import json
import logging
import math
import os
import re
import shutil
import struct
import sys
import time
import urllib.parse
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

import brotli
import httpx
import numpy as np
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

logging.getLogger("fontTools").setLevel(logging.ERROR)

# ---------------------------------------------------------------------------
# Locked BDFV v1 constants
# ---------------------------------------------------------------------------

MAGIC = 0x56464442  # "BDFV" little-endian
VERSION = 1
HDR_FLAG_REAL_ML = 1 << 0
EMB_DIM = 32
AXIS_COUNT = 16
HEADER_FMT = "<IHHIHHIIII"
FONT_FMT = "<QBBHHHBBH16B8B32b"
VOCAB_FMT = "<IHBB16b32b"
assert struct.calcsize(HEADER_FMT) == 32
assert struct.calcsize(FONT_FMT) == 76
assert struct.calcsize(VOCAB_FMT) == 56

# Font flags (u16)
F_REAL_RENDER = 1 << 0
F_HAS_TNUM = 1 << 1
F_HAS_LIGA = 1 << 2
F_HAS_OPSZ = 1 << 3
F_WORKHORSE_UI = 1 << 4
F_WORKHORSE_BODY = 1 << 5
F_DISPLAY_ONLY = 1 << 6
F_OVERUSED_AI_DEFAULT = 1 << 7
F_HAS_CYRILLIC = 1 << 8
F_HAS_CJK = 1 << 9
F_IS_PIXEL = 1 << 10
F_IS_STENCIL = 1 << 11
F_IS_ALL_CAPS = 1 << 12

# Subclasses (0..17)
SC_NEO_GROTESK = 0
SC_HUMANIST_SANS = 1
SC_GEOMETRIC_SANS = 2
SC_ROUNDED_SANS = 3
SC_CONDENSED_SANS = 4
SC_OLD_STYLE_SERIF = 5
SC_TRANSITIONAL_SERIF = 6
SC_DIDONE_SERIF = 7
SC_EDITORIAL_SERIF = 8
SC_SLAB_SERIF = 9
SC_DISPLAY_EXPRESSIVE = 10
SC_BRUTALIST_EXP = 11
SC_MONO_CODE = 12
SC_MONO_RETRO_PIXEL = 13
SC_SCRIPT = 14
SC_HANDWRITTEN = 15
SC_BLACKLETTER_DECOR = 16
SC_SYMBOL_OTHER = 17

SUBCLASS_NAMES = [
    "Neo-Grotesk",
    "Humanist Sans",
    "Geometric Sans",
    "Rounded Sans",
    "Condensed Sans",
    "Old-Style Serif",
    "Transitional Serif",
    "Didone Serif",
    "Editorial Serif",
    "Slab Serif",
    "Display Expressive",
    "Brutalist / Exp.",
    "Mono Code",
    "Mono Retro / Pixel",
    "Script",
    "Handwritten",
    "Blackletter / Decor",
    "Symbol / Other",
]

# Distinct, harmonious, readable palette on #141416
SUBCLASS_COLORS = [
    "#5B9BFF",  # 0 Neo-Grotesk (crisp blue)
    "#38BDF8",  # 1 Humanist Sans (sky)
    "#2DD4BF",  # 2 Geometric Sans (teal)
    "#6EE7B7",  # 3 Rounded Sans (mint)
    "#818CF8",  # 4 Condensed Sans (indigo)
    "#F59E0B",  # 5 Old-Style Serif (amber)
    "#FBBF24",  # 6 Transitional Serif (warm gold)
    "#F472B6",  # 7 Didone Serif (rose pink)
    "#FB923C",  # 8 Editorial Serif (apricot/orange)
    "#D97706",  # 9 Slab Serif (ochre)
    "#C084FC",  # 10 Display Expressive (violet)
    "#F43F5E",  # 11 Brutalist / Exp (crimson)
    "#A3E635",  # 12 Mono Code (lime)
    "#4ADE80",  # 13 Mono Retro / Pixel (phosphor green)
    "#E879F9",  # 14 Script (orchid)
    "#FDE047",  # 15 Handwritten (butter yellow)
    "#A78BFA",  # 16 Blackletter / Decor (lavender)
    "#52525B",  # 17 Symbol / Other (muted zinc)
]

AXIS_NAMES = [
    "warmth",       # 0 cold <-> warm
    "sharpness",    # 1 soft/round <-> sharp/angular
    "expressive",   # 2 quiet/neutral <-> loud/quirky
    "era",          # 3 historic/classic <-> futuristic/modern
    "formality",    # 4 playful/casual <-> formal/authoritative
    "luxury",       # 5 utilitarian <-> refined/luxury
    "tech",         # 6 organic/literary <-> engineered/tech
    "contrast",     # 7 monoline <-> high-contrast
    "width",        # 8 condensed <-> extended
    "weight_feel",  # 9 delicate <-> heavy/chunky
    "x_height",     # 10 low <-> tall
    "serifness",    # 11 sans <-> serif
    "geometric",    # 12 humanist <-> geometric
    "readability",  # 13 display-only <-> small-text/UI
    "retro",        # 14 contemporary <-> vintage/retro
    "brutal",       # 15 gentle <-> raw/brutalist
]
AX = {name: i for i, name in enumerate(AXIS_NAMES)}

FONT_MAGICS = (b"wOF2", b"wOFF", b"OTTO", b"\x00\x01\x00\x00", b"true", b"ttcf")
CJK_SUBSETS = {
    "japanese",
    "korean",
    "chinese-simplified",
    "chinese-traditional",
    "chinese-hongkong",
    "kana-extended",
}
CYRILLIC_SUBSETS = {"cyrillic", "cyrillic-ext"}

MODEL_CANDIDATES = [
    "google/siglip2-base-patch16-384",
    "google/siglip-base-patch16-384",
    "google/siglip-base-patch16-224",
    "openai/clip-vit-base-patch32",
]

SPECIMEN_SIZE = 384
CHROME_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def fnv1a_64(text: str) -> int:
    h = 0xCBF29CE484222325
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return h


def clamp_u8(v: float) -> int:
    return 0 if v <= 0 else (255 if v >= 255 else int(round(v)))


def map_range_u8(v: float, lo: float, hi: float) -> int:
    if hi <= lo:
        return 128
    return clamp_u8((v - lo) / (hi - lo) * 255.0)


def l2_norm(x: np.ndarray, axis: int = -1, eps: float = 1e-12) -> np.ndarray:
    n = np.linalg.norm(x, axis=axis, keepdims=True)
    return x / np.maximum(n, eps)


# ---------------------------------------------------------------------------
# Curated elite designer-grade fonts (tier = 3, quality 88..100)
# id -> (quality, subclass)
# ---------------------------------------------------------------------------

CURATED_FONTS: dict[str, tuple[int, int]] = {
    # Neo-Grotesk & Swiss workhorses
    "inter": (99, SC_NEO_GROTESK),
    "inter-tight": (93, SC_NEO_GROTESK),
    "geist": (99, SC_NEO_GROTESK),
    "switzer": (97, SC_NEO_GROTESK),
    "general-sans": (97, SC_NEO_GROTESK),
    "instrument-sans": (97, SC_NEO_GROTESK),
    "ibm-plex-sans": (97, SC_NEO_GROTESK),
    "cabinet-grotesk": (97, SC_NEO_GROTESK),
    "clash-grotesk": (96, SC_NEO_GROTESK),
    "mona-sans": (96, SC_NEO_GROTESK),
    "hanken-grotesk": (95, SC_NEO_GROTESK),
    "space-grotesk": (95, SC_NEO_GROTESK),
    "archivo": (94, SC_NEO_GROTESK),
    "schibsted-grotesk": (94, SC_NEO_GROTESK),
    "roboto-flex": (94, SC_NEO_GROTESK),
    "uncut-sans": (94, SC_NEO_GROTESK),
    "apfel-grotezk": (94, SC_NEO_GROTESK),
    "public-sans": (93, SC_NEO_GROTESK),
    "work-sans": (93, SC_NEO_GROTESK),
    "familjen-grotesk": (93, SC_NEO_GROTESK),
    "rethink-sans": (93, SC_NEO_GROTESK),
    "hubot-sans": (93, SC_NEO_GROTESK),
    "supreme": (93, SC_NEO_GROTESK),
    "host-grotesk": (92, SC_NEO_GROTESK),
    "epilogue": (92, SC_NEO_GROTESK),
    "chivo": (92, SC_NEO_GROTESK),
    "barlow": (92, SC_NEO_GROTESK),
    "ranade": (92, SC_NEO_GROTESK),
    "synonym": (92, SC_NEO_GROTESK),
    "bespoke-sans": (92, SC_NEO_GROTESK),
    "alpino": (92, SC_NEO_GROTESK),
    "spline-sans": (91, SC_NEO_GROTESK),
    "wix-madefor-display": (91, SC_NEO_GROTESK),
    "golos-text": (90, SC_NEO_GROTESK),
    "overpass": (90, SC_NEO_GROTESK),
    "karla": (90, SC_NEO_GROTESK),
    # Humanist Sans
    "source-sans-3": (95, SC_HUMANIST_SANS),
    "atkinson-hyperlegible": (95, SC_HUMANIST_SANS),
    "figtree": (94, SC_HUMANIST_SANS),
    "author": (93, SC_HUMANIST_SANS),
    "lexend": (93, SC_HUMANIST_SANS),
    "onest": (93, SC_HUMANIST_SANS),
    "recursive": (93, SC_HUMANIST_SANS),
    "lato": (92, SC_HUMANIST_SANS),
    "be-vietnam-pro": (92, SC_HUMANIST_SANS),
    "tenor-sans": (91, SC_HUMANIST_SANS),
    "readex-pro": (91, SC_HUMANIST_SANS),
    "mulish": (90, SC_HUMANIST_SANS),
    "cabin": (89, SC_HUMANIST_SANS),
    # Geometric Sans
    "satoshi": (98, SC_GEOMETRIC_SANS),
    "plus-jakarta-sans": (96, SC_GEOMETRIC_SANS),
    "dm-sans": (96, SC_GEOMETRIC_SANS),
    "manrope": (95, SC_GEOMETRIC_SANS),
    "outfit": (95, SC_GEOMETRIC_SANS),
    "sora": (94, SC_GEOMETRIC_SANS),
    "jost": (94, SC_GEOMETRIC_SANS),
    "albert-sans": (93, SC_GEOMETRIC_SANS),
    "urbanist": (92, SC_GEOMETRIC_SANS),
    "red-hat-display": (92, SC_GEOMETRIC_SANS),
    "league-spartan": (92, SC_GEOMETRIC_SANS),
    "cal-sans": (92, SC_GEOMETRIC_SANS),
    "chillax": (91, SC_GEOMETRIC_SANS),
    "chakra-petch": (90, SC_GEOMETRIC_SANS),
    "exo-2": (89, SC_GEOMETRIC_SANS),
    # Rounded Sans
    "geist-rounded": (93, SC_ROUNDED_SANS),
    "fredoka": (92, SC_ROUNDED_SANS),
    "rubik": (92, SC_ROUNDED_SANS),
    "nunito": (91, SC_ROUNDED_SANS),
    "quicksand": (90, SC_ROUNDED_SANS),
    # Condensed Sans
    "bebas-neue": (94, SC_CONDENSED_SANS),
    "big-shoulders-display": (94, SC_CONDENSED_SANS),
    "anton": (92, SC_CONDENSED_SANS),
    "oswald": (92, SC_CONDENSED_SANS),
    "league-gothic": (92, SC_CONDENSED_SANS),
    "tanker": (90, SC_CONDENSED_SANS),
    # Old-Style Serif
    "eb-garamond": (97, SC_OLD_STYLE_SERIF),
    "cormorant-garamond": (96, SC_OLD_STYLE_SERIF),
    "crimson-pro": (94, SC_OLD_STYLE_SERIF),
    "alegreya": (93, SC_OLD_STYLE_SERIF),
    "gambetta": (93, SC_OLD_STYLE_SERIF),
    "cinzel": (92, SC_OLD_STYLE_SERIF),
    "vollkorn": (91, SC_OLD_STYLE_SERIF),
    "cardo": (90, SC_OLD_STYLE_SERIF),
    # Transitional Serif
    "source-serif-4": (97, SC_TRANSITIONAL_SERIF),
    "ibm-plex-serif": (95, SC_TRANSITIONAL_SERIF),
    "literata": (95, SC_TRANSITIONAL_SERIF),
    "lora": (95, SC_TRANSITIONAL_SERIF),
    "libre-baskerville": (94, SC_TRANSITIONAL_SERIF),
    "spectral": (94, SC_TRANSITIONAL_SERIF),
    "geist-serif": (94, SC_TRANSITIONAL_SERIF),
    "libre-caslon-text": (93, SC_TRANSITIONAL_SERIF),
    "erode": (93, SC_TRANSITIONAL_SERIF),
    "libre-caslon-display": (92, SC_TRANSITIONAL_SERIF),
    "merriweather": (92, SC_TRANSITIONAL_SERIF),
    "bespoke-serif": (92, SC_TRANSITIONAL_SERIF),
    "gelasio": (89, SC_TRANSITIONAL_SERIF),
    # Didone Serif
    "bodoni-moda": (96, SC_DIDONE_SERIF),
    "playfair-display": (96, SC_DIDONE_SERIF),
    "dm-serif-display": (95, SC_DIDONE_SERIF),
    "gloock": (91, SC_DIDONE_SERIF),
    "gilda-display": (90, SC_DIDONE_SERIF),
    "italiana": (90, SC_DIDONE_SERIF),
    # Editorial Serif
    "instrument-serif": (99, SC_EDITORIAL_SERIF),
    "newsreader": (98, SC_EDITORIAL_SERIF),
    "fraunces": (98, SC_EDITORIAL_SERIF),
    "sentient": (95, SC_EDITORIAL_SERIF),
    "zodiak": (95, SC_EDITORIAL_SERIF),
    "boska": (94, SC_EDITORIAL_SERIF),
    "young-serif": (93, SC_EDITORIAL_SERIF),
    "gambarino": (93, SC_EDITORIAL_SERIF),
    "mazius-display": (93, SC_EDITORIAL_SERIF),
    "melodrama": (92, SC_EDITORIAL_SERIF),
    "piazzolla": (92, SC_EDITORIAL_SERIF),
    "ortica-linear": (92, SC_EDITORIAL_SERIF),
    "brygada-1918": (90, SC_EDITORIAL_SERIF),
    "petrona": (90, SC_EDITORIAL_SERIF),
    "rosarivo": (89, SC_EDITORIAL_SERIF),
    # Slab Serif
    "bitter": (93, SC_SLAB_SERIF),
    "besley": (93, SC_SLAB_SERIF),
    "zilla-slab": (91, SC_SLAB_SERIF),
    "bespoke-slab": (91, SC_SLAB_SERIF),
    # Display Expressive & Brutalist / Experimental
    "bricolage-grotesque": (97, SC_DISPLAY_EXPRESSIVE),
    "clash-display": (97, SC_DISPLAY_EXPRESSIVE),
    "syne": (96, SC_DISPLAY_EXPRESSIVE),
    "unbounded": (94, SC_DISPLAY_EXPRESSIVE),
    "panchang": (92, SC_DISPLAY_EXPRESSIVE),
    "caprasimo": (90, SC_DISPLAY_EXPRESSIVE),
    "basteleur": (92, SC_BRUTALIST_EXP),
    "avara-variable": (92, SC_BRUTALIST_EXP),
    "redaction": (91, SC_BRUTALIST_EXP),
    "sporting-grotesque": (90, SC_BRUTALIST_EXP),
    "climate-crisis": (90, SC_BRUTALIST_EXP),
    "dela-gothic-one": (90, SC_BRUTALIST_EXP),
    "telma": (90, SC_SCRIPT),
    "pinyon-script": (89, SC_SCRIPT),
    "caveat": (90, SC_HANDWRITTEN),
    # Mono Code
    "jetbrains-mono": (99, SC_MONO_CODE),
    "geist-mono": (99, SC_MONO_CODE),
    "ibm-plex-mono": (97, SC_MONO_CODE),
    "commit-mono": (95, SC_MONO_CODE),
    "iosevka": (95, SC_MONO_CODE),
    "fira-code": (95, SC_MONO_CODE),
    "maple-mono": (94, SC_MONO_CODE),
    "martian-mono": (94, SC_MONO_CODE),
    "dm-mono": (94, SC_MONO_CODE),
    "space-mono": (94, SC_MONO_CODE),
    "intel-one-mono": (93, SC_MONO_CODE),
    "source-code-pro": (93, SC_MONO_CODE),
    "monaspace-neon": (93, SC_MONO_CODE),
    "inconsolata": (92, SC_MONO_CODE),
    "drafting-mono": (92, SC_MONO_CODE),
    "0xproto": (92, SC_MONO_CODE),
    "fragment-mono": (92, SC_MONO_CODE),
    "red-hat-mono": (91, SC_MONO_CODE),
    "spline-sans-mono": (91, SC_MONO_CODE),
    # Mono Retro / Pixel
    "departure-mono": (96, SC_MONO_RETRO_PIXEL),
    "geist-pixel": (94, SC_MONO_RETRO_PIXEL),
    "vt323": (93, SC_MONO_RETRO_PIXEL),
    "silkscreen": (92, SC_MONO_RETRO_PIXEL),
    "press-start-2p": (92, SC_MONO_RETRO_PIXEL),
    "pixelify-sans": (92, SC_MONO_RETRO_PIXEL),
    "share-tech-mono": (89, SC_MONO_RETRO_PIXEL),
    "doto": (90, SC_MONO_RETRO_PIXEL),
}

# Extra subclass overrides (not necessarily tier 3)
SUBCLASS_OVERRIDES: dict[str, int] = {
    "libre-franklin": SC_NEO_GROTESK,
    "miedinger": SC_NEO_GROTESK,
    "special-gothic": SC_NEO_GROTESK,
    "google-sans-flex": SC_GEOMETRIC_SANS,
    "hedvig-letters-sans": SC_NEO_GROTESK,
    "hedvig-letters-serif": SC_EDITORIAL_SERIF,
    "tasa-orbiter": SC_NEO_GROTESK,
    "atkinson-hyperlegible-next": SC_HUMANIST_SANS,
    "atkinson-hyperlegible-mono": SC_MONO_CODE,
    "fira-sans": SC_HUMANIST_SANS,
    "noto-sans": SC_HUMANIST_SANS,
    "noto-serif": SC_TRANSITIONAL_SERIF,
    "alegreya-sans": SC_HUMANIST_SANS,
    "commissioner": SC_HUMANIST_SANS,
    "inclusive-sans": SC_HUMANIST_SANS,
    "gabarito": SC_GEOMETRIC_SANS,
    "geologica": SC_GEOMETRIC_SANS,
    "josefin-sans": SC_GEOMETRIC_SANS,
    "funnel-display": SC_DISPLAY_EXPRESSIVE,
    "funnel-sans": SC_GEOMETRIC_SANS,
    "varela-round": SC_ROUNDED_SANS,
    "barlow-condensed": SC_CONDENSED_SANS,
    "sorts-mill-goudy": SC_OLD_STYLE_SERIF,
    "gentium-plus": SC_OLD_STYLE_SERIF,
    "pt-serif": SC_TRANSITIONAL_SERIF,
    "baskervville": SC_TRANSITIONAL_SERIF,
    "prata": SC_DIDONE_SERIF,
    "abril-fatface": SC_DIDONE_SERIF,
    "sneaky-times": SC_EDITORIAL_SERIF,
    "recia": SC_EDITORIAL_SERIF,
    "rowan": SC_EDITORIAL_SERIF,
    "roboto-slab": SC_SLAB_SERIF,
    "arvo": SC_SLAB_SERIF,
    "biorhyme": SC_SLAB_SERIF,
    "hepta-slab": SC_SLAB_SERIF,
    "stardom": SC_DISPLAY_EXPRESSIVE,
    "aujournuit": SC_BRUTALIST_EXP,
    "archivo-black": SC_DISPLAY_EXPRESSIVE,
    "shrikhand": SC_DISPLAY_EXPRESSIVE,
    "righteous": SC_DISPLAY_EXPRESSIVE,
    "nippo": SC_DISPLAY_EXPRESSIVE,
    "technor": SC_DISPLAY_EXPRESSIVE,
    "anybody": SC_DISPLAY_EXPRESSIVE,
    "sligoil": SC_BRUTALIST_EXP,
    "minipax": SC_BRUTALIST_EXP,
    "lineal": SC_BRUTALIST_EXP,
    "uncut-plan8": SC_BRUTALIST_EXP,
    "ortica-angular": SC_BRUTALIST_EXP,
    "shantell-sans": SC_HANDWRITTEN,
    "azeret-mono": SC_MONO_CODE,
    "sometype-mono": SC_MONO_CODE,
    "chivo-mono": SC_MONO_CODE,
    "cascadia-code": SC_MONO_CODE,
    "google-sans-code": SC_MONO_CODE,
    "lilex": SC_MONO_CODE,
    "victor-mono": SC_MONO_CODE,
    "courier-prime": SC_MONO_RETRO_PIXEL,
    "xanh-mono": SC_MONO_RETRO_PIXEL,
    "tiny5": SC_MONO_RETRO_PIXEL,
    "sixtyfour": SC_MONO_RETRO_PIXEL,
    "roboto": SC_NEO_GROTESK,
    "open-sans": SC_HUMANIST_SANS,
    "poppins": SC_GEOMETRIC_SANS,
    "montserrat": SC_GEOMETRIC_SANS,
    "raleway": SC_GEOMETRIC_SANS,
    "nunito-sans": SC_HUMANIST_SANS,
    "pt-sans": SC_HUMANIST_SANS,
    "ubuntu": SC_HUMANIST_SANS,
    "ubuntu-sans": SC_HUMANIST_SANS,
    "ubuntu-mono": SC_MONO_CODE,
    "roboto-mono": SC_MONO_CODE,
    "roboto-condensed": SC_CONDENSED_SANS,
    "archivo-narrow": SC_CONDENSED_SANS,
    "fjalla-one": SC_CONDENSED_SANS,
    "six-caps": SC_CONDENSED_SANS,
    "teko": SC_CONDENSED_SANS,
    "antonio": SC_CONDENSED_SANS,
    "staatliches": SC_CONDENSED_SANS,
    "pathway-gothic-one": SC_CONDENSED_SANS,
    "saira-condensed": SC_CONDENSED_SANS,
    "sofia-sans-condensed": SC_CONDENSED_SANS,
    "sofia-sans-extra-condensed": SC_CONDENSED_SANS,
    "special-gothic-condensed-one": SC_CONDENSED_SANS,
    "special-gothic-expanded-one": SC_DISPLAY_EXPRESSIVE,
    "comfortaa": SC_ROUNDED_SANS,
    "baloo-2": SC_ROUNDED_SANS,
    "m-plus-rounded-1c": SC_ROUNDED_SANS,
    "pilcrow-rounded": SC_ROUNDED_SANS,
    "pramukh-rounded": SC_ROUNDED_SANS,
    "dosis": SC_ROUNDED_SANS,
    "sniglet": SC_ROUNDED_SANS,
    "dynapuff": SC_ROUNDED_SANS,
    "sour-gummy": SC_ROUNDED_SANS,
    "cormorant": SC_OLD_STYLE_SERIF,
    "cormorant-upright": SC_OLD_STYLE_SERIF,
    "crimson-text": SC_OLD_STYLE_SERIF,
    "im-fell-english": SC_OLD_STYLE_SERIF,
    "goudy-bookletter-1911": SC_OLD_STYLE_SERIF,
    "fanwood": SC_OLD_STYLE_SERIF,
    "fanwood-text": SC_OLD_STYLE_SERIF,
    "old-standard-tt": SC_DIDONE_SERIF,
    "antic-didone": SC_DIDONE_SERIF,
    "oranienbaum": SC_DIDONE_SERIF,
    "vidaloka": SC_DIDONE_SERIF,
    "yeseva-one": SC_DIDONE_SERIF,
    "rozha-one": SC_DIDONE_SERIF,
    "rufina": SC_DIDONE_SERIF,
    "playfair": SC_DIDONE_SERIF,
    "dm-serif-text": SC_EDITORIAL_SERIF,
    "calistoga": SC_EDITORIAL_SERIF,
    "marcellus": SC_OLD_STYLE_SERIF,
    "forum": SC_OLD_STYLE_SERIF,
    "castoro": SC_TRANSITIONAL_SERIF,
    "domine": SC_TRANSITIONAL_SERIF,
    "faustina": SC_TRANSITIONAL_SERIF,
    "neuton": SC_TRANSITIONAL_SERIF,
    "tinos": SC_TRANSITIONAL_SERIF,
    "stix-two-text": SC_TRANSITIONAL_SERIF,
    "libertinus-serif": SC_OLD_STYLE_SERIF,
    "rokkitt": SC_SLAB_SERIF,
    "aleo": SC_SLAB_SERIF,
    "sanchez": SC_SLAB_SERIF,
    "crete-round": SC_SLAB_SERIF,
    "josefin-slab": SC_SLAB_SERIF,
    "alfa-slab-one": SC_SLAB_SERIF,
    "ultra": SC_SLAB_SERIF,
    "bevan": SC_SLAB_SERIF,
    "bree-serif": SC_SLAB_SERIF,
    "patua-one": SC_SLAB_SERIF,
    "chunk-five": SC_SLAB_SERIF,
    "trench-slab": SC_SLAB_SERIF,
    "special-elite": SC_MONO_RETRO_PIXEL,
    "cutive-mono": SC_MONO_RETRO_PIXEL,
    "syne-mono": SC_MONO_RETRO_PIXEL,
    "major-mono-display": SC_MONO_RETRO_PIXEL,
    "workbench": SC_MONO_RETRO_PIXEL,
    "micro-5": SC_MONO_RETRO_PIXEL,
    "handjet": SC_MONO_RETRO_PIXEL,
    "jersey-10": SC_MONO_RETRO_PIXEL,
    "jersey-25": SC_MONO_RETRO_PIXEL,
    "dotgothic16": SC_MONO_RETRO_PIXEL,
    "bytesized": SC_MONO_RETRO_PIXEL,
    "coral-pixels": SC_MONO_RETRO_PIXEL,
    "rubik-pixels": SC_MONO_RETRO_PIXEL,
    "bitcount": SC_MONO_RETRO_PIXEL,
    "bitcount-grid-single": SC_MONO_RETRO_PIXEL,
    "bitcount-prop-single": SC_MONO_RETRO_PIXEL,
    "kode-mono": SC_MONO_CODE,
    "unifrakturmaguntia": SC_BLACKLETTER_DECOR,
    "unifrakturcook": SC_BLACKLETTER_DECOR,
    "pirata-one": SC_BLACKLETTER_DECOR,
    "medievalsharp": SC_BLACKLETTER_DECOR,
    "germania-one": SC_BLACKLETTER_DECOR,
    "grenze-gotisch": SC_BLACKLETTER_DECOR,
    "new-rocker": SC_BLACKLETTER_DECOR,
    "metal-mania": SC_BLACKLETTER_DECOR,
    "jacquard-12": SC_BLACKLETTER_DECOR,
    "jacquard-24": SC_BLACKLETTER_DECOR,
    "jacquarda-bastarda-9": SC_BLACKLETTER_DECOR,
    "manufacturing-consent": SC_BLACKLETTER_DECOR,
    "great-vibes": SC_SCRIPT,
    "alex-brush": SC_SCRIPT,
    "allura": SC_SCRIPT,
    "tangerine": SC_SCRIPT,
    "parisienne": SC_SCRIPT,
    "italianno": SC_SCRIPT,
    "petit-formal-script": SC_SCRIPT,
    "sacramento": SC_SCRIPT,
    "dancing-script": SC_SCRIPT,
    "pacifico": SC_SCRIPT,
    "lobster": SC_SCRIPT,
    "satisfy": SC_SCRIPT,
    "yellowtail": SC_SCRIPT,
    "kaushan-script": SC_SCRIPT,
    "mrs-saint-delafield": SC_SCRIPT,
    "monsieur-la-doulaise": SC_SCRIPT,
    "herr-von-muellerhoff": SC_SCRIPT,
    "kalam": SC_HANDWRITTEN,
    "patrick-hand": SC_HANDWRITTEN,
    "reenie-beanie": SC_HANDWRITTEN,
    "permanent-marker": SC_HANDWRITTEN,
    "rock-salt": SC_HANDWRITTEN,
    "indie-flower": SC_HANDWRITTEN,
    "shadows-into-light": SC_HANDWRITTEN,
    "architects-daughter": SC_HANDWRITTEN,
    "gloria-hallelujah": SC_HANDWRITTEN,
    "amatic-sc": SC_HANDWRITTEN,
    "orbitron": SC_DISPLAY_EXPRESSIVE,
    "michroma": SC_DISPLAY_EXPRESSIVE,
    "syncopate": SC_DISPLAY_EXPRESSIVE,
    "audiowide": SC_DISPLAY_EXPRESSIVE,
    "oxanium": SC_GEOMETRIC_SANS,
    "rajdhani": SC_CONDENSED_SANS,
    "bungee": SC_BRUTALIST_EXP,
    "rubik-mono-one": SC_BRUTALIST_EXP,
    "rubik-glitch": SC_BRUTALIST_EXP,
    "rubik-distressed": SC_BRUTALIST_EXP,
    "rubik-dirt": SC_BRUTALIST_EXP,
    "rubik-burned": SC_BRUTALIST_EXP,
    "black-ops-one": SC_BRUTALIST_EXP,
    "basement-grotesque": SC_BRUTALIST_EXP,
    "blackout-midnight": SC_BRUTALIST_EXP,
    "typefesse": SC_BRUTALIST_EXP,
    "commune-nuit-debout": SC_BRUTALIST_EXP,
    "resistance-generale": SC_BRUTALIST_EXP,
    "format-1452": SC_BRUTALIST_EXP,
    "bagel-fat-one": SC_DISPLAY_EXPRESSIVE,
    "modak": SC_DISPLAY_EXPRESSIVE,
    "oi": SC_DISPLAY_EXPRESSIVE,
    "monoton": SC_DISPLAY_EXPRESSIVE,
    "poiret-one": SC_DISPLAY_EXPRESSIVE,
    "limelight": SC_DISPLAY_EXPRESSIVE,
    "bangers": SC_DISPLAY_EXPRESSIVE,
    "creepster": SC_BLACKLETTER_DECOR,
    "nosifer": SC_BLACKLETTER_DECOR,
    "eater": SC_BLACKLETTER_DECOR,
    "rye": SC_BLACKLETTER_DECOR,
    "ewert": SC_BLACKLETTER_DECOR,
    "sancreek": SC_BLACKLETTER_DECOR,
    "smokum": SC_BLACKLETTER_DECOR,
    "geist-sans": SC_NEO_GROTESK,
    "b612": SC_HUMANIST_SANS,
    "b612-mono": SC_MONO_CODE,
    "cooper-hewitt": SC_NEO_GROTESK,
    "hk-grotesk": SC_NEO_GROTESK,
    "monaspace-argon": SC_MONO_CODE,
    "monaspace-krypton": SC_MONO_CODE,
    "monaspace-radon": SC_MONO_CODE,
    "monaspace-xenon": SC_MONO_CODE,
    "cascadia-mono": SC_MONO_CODE,
    "juliamono": SC_MONO_CODE,
    "hack": SC_MONO_CODE,
    "anonymous-pro": SC_MONO_CODE,
    "cousine": SC_MONO_CODE,
    "pt-mono": SC_MONO_CODE,
    "fantasque-sans-mono": SC_MONO_CODE,
    "reddit-mono": SC_MONO_CODE,
    "reddit-sans": SC_NEO_GROTESK,
    "overpass-mono": SC_MONO_CODE,
    "asap": SC_HUMANIST_SANS,
    "kumbh-sans": SC_GEOMETRIC_SANS,
    "questrial": SC_GEOMETRIC_SANS,
    "prompt": SC_GEOMETRIC_SANS,
    "kanit": SC_GEOMETRIC_SANS,
    "opendyslexic": SC_HUMANIST_SANS,
    "parkinsans": SC_HUMANIST_SANS,
    "afacad": SC_NEO_GROTESK,
    "afacad-flux": SC_NEO_GROTESK,
    "national-park": SC_ROUNDED_SANS,
    "array": SC_MONO_RETRO_PIXEL,
    "bespoke-stencil": SC_DISPLAY_EXPRESSIVE,
    "pally": SC_ROUNDED_SANS,
    "tabular": SC_MONO_CODE,
    "sharpie": SC_HANDWRITTEN,
    "comico": SC_HANDWRITTEN,
    "britney": SC_SCRIPT,
    "rosaline": SC_SCRIPT,
    "aktura": SC_BLACKLETTER_DECOR,
    "chubbo": SC_DISPLAY_EXPRESSIVE,
    "kola": SC_DISPLAY_EXPRESSIVE,
    "new-title": SC_CONDENSED_SANS,
    "boxing": SC_DISPLAY_EXPRESSIVE,
    "bevellier": SC_DISPLAY_EXPRESSIVE,
    "bonny": SC_EDITORIAL_SERIF,
    "neco": SC_EDITORIAL_SERIF,
    "paquito": SC_SLAB_SERIF,
    "hoover": SC_DISPLAY_EXPRESSIVE,
    "zina": SC_DIDONE_SERIF,
    "excon": SC_GEOMETRIC_SANS,
    "expose": SC_DISPLAY_EXPRESSIVE,
    "plein": SC_NEO_GROTESK,
    "quilon": SC_HUMANIST_SANS,
    "amulya": SC_HUMANIST_SANS,
    "rx-100": SC_CONDENSED_SANS,
    "striper": SC_DISPLAY_EXPRESSIVE,
    "styro": SC_DISPLAY_EXPRESSIVE,
    "kihim": SC_DISPLAY_EXPRESSIVE,
    "kohinoor-zerone": SC_GEOMETRIC_SANS,
    "courrrier": SC_MONO_RETRO_PIXEL,
    "boeticher": SC_OLD_STYLE_SERIF,
    "victorianna": SC_BLACKLETTER_DECOR,
    "jones": SC_TRANSITIONAL_SERIF,
    "gnomon": SC_DISPLAY_EXPRESSIVE,
    "redaction-10": SC_BRUTALIST_EXP,
    "redaction-20": SC_BRUTALIST_EXP,
    "redaction-35": SC_BRUTALIST_EXP,
    "redaction-50": SC_BRUTALIST_EXP,
    "redaction-70": SC_BRUTALIST_EXP,
    "redaction-100": SC_BRUTALIST_EXP,
    "corben": SC_DISPLAY_EXPRESSIVE,
    "chicle": SC_DISPLAY_EXPRESSIVE,
    "spicy-rice": SC_DISPLAY_EXPRESSIVE,
    "titan-one": SC_DISPLAY_EXPRESSIVE,
    "lilita-one": SC_DISPLAY_EXPRESSIVE,
    "paytone-one": SC_DISPLAY_EXPRESSIVE,
    "bowlby-one": SC_DISPLAY_EXPRESSIVE,
    "luckiest-guy": SC_DISPLAY_EXPRESSIVE,
    "cherry-bomb-one": SC_ROUNDED_SANS,
    "darumadrop-one": SC_ROUNDED_SANS,
    "chewy": SC_ROUNDED_SANS,
    "kalnia": SC_DIDONE_SERIF,
    "faculty-glyphic": SC_EDITORIAL_SERIF,
    "sedan": SC_OLD_STYLE_SERIF,
    "platypi": SC_EDITORIAL_SERIF,
    "wittgenstein": SC_EDITORIAL_SERIF,
    "andada-pro": SC_EDITORIAL_SERIF,
    "averia-serif-libre": SC_EDITORIAL_SERIF,
    "grenze": SC_EDITORIAL_SERIF,
    "caudex": SC_OLD_STYLE_SERIF,
    "shippori-mincho": SC_EDITORIAL_SERIF,
    "zen-old-mincho": SC_EDITORIAL_SERIF,
    "noto-serif-jp": SC_TRANSITIONAL_SERIF,
    "noto-sans-jp": SC_NEO_GROTESK,
    "zen-kaku-gothic-new": SC_NEO_GROTESK,
    "sawarabi-mincho": SC_OLD_STYLE_SERIF,
    "tektur": SC_GEOMETRIC_SANS,
    "jura": SC_GEOMETRIC_SANS,
    "bruno-ace": SC_DISPLAY_EXPRESSIVE,
    "anta": SC_GEOMETRIC_SANS,
    "quantico": SC_GEOMETRIC_SANS,
    "zen-dots": SC_DISPLAY_EXPRESSIVE,
    "saira": SC_NEO_GROTESK,
    "encode-sans": SC_NEO_GROTESK,
    "encode-sans-expanded": SC_GEOMETRIC_SANS,
    "zalando-sans": SC_NEO_GROTESK,
    "zalando-sans-expanded": SC_DISPLAY_EXPRESSIVE,
    "science-gothic": SC_BRUTALIST_EXP,
    "stack-sans-notch": SC_DISPLAY_EXPRESSIVE,
    "stack-sans-headline": SC_NEO_GROTESK,
    "stack-sans-text": SC_NEO_GROTESK,
    "mozilla-headline": SC_NEO_GROTESK,
    "mozilla-text": SC_NEO_GROTESK,
    "radio-canada": SC_NEO_GROTESK,
    "radio-canada-big": SC_NEO_GROTESK,
    "pathway-extreme": SC_NEO_GROTESK,
    "tiktok-sans": SC_NEO_GROTESK,
    "google-sans": SC_GEOMETRIC_SANS,
    "comic-neue": SC_HANDWRITTEN,
    "comic-relief": SC_HANDWRITTEN,
    "balsamiq-sans": SC_HANDWRITTEN,
    "playpen-sans": SC_HANDWRITTEN,
    "gaegu": SC_HANDWRITTEN,
    "pangolin": SC_HANDWRITTEN,
}

OVERUSED_AI_DEFAULTS = {
    "inter",
    "roboto",
    "open-sans",
    "poppins",
    "montserrat",
    "space-grotesk",
}

# Known non-text / symbol / wireframe / barcode / icon fonts to force tier=0
FORCE_SYMBOL_RE = re.compile(
    r"(^adobe-blank$|^flow-(block|circular|rounded)$|^redacted(-script)?$|"
    r"^linefont$|^wavefont$|^libre-barcode|barcode|code39|code128|ean13|"
    r"material-(icons|symbols)|noto-(color-)?emoji|openmoji|twemoji|"
    r"fontawesome|font-awesome|devicon|weather-icons|dingbat|wingding|"
    r"ornament|pictograph|pictogram|braille|morse|signwriting|blodip|"
    r"^yarndings|^nabla$|^honk$|^kalnia-glaze$|^sixtyfour-convergence$|"
    r"^bungee-spice$|^foldit$|^noto-color|^asap-symbol$|^entypo$|"
    r"^androidicons$|^alphanumericqr$|^chess$|^cjk-symbols$|^bpmn$|^cmmn$|"
    r"^bravura(-text)?$|^dseg-weather$|^micrograms|^icons?$|-icons?$|^symbol$|-symbols?$)",
    re.I,
)

PIXEL_NAME_RE = re.compile(
    r"(pixel|pixl|8[- ]?bit|16[- ]?bit|bitmap|vt323|silkscreen|press-start|"
    r"^tiny5|^micro-5|^sixtyfour|^bitcount|^doto$|^bytesized|^workbench$|"
    r"^handjet$|^jersey-\d+|^dotgothic|^jacquard|departure-mono|^array$|"
    r"arcade|commodore|c64|atari|dos-|vga|unifont|terminus|fixedsys|proggy|"
    r"monobit|cozette|spleen|tamzen|gohu|mplus-bitmap|galmuri|fusion-pixel|"
    r"zpix|ark-pixel|minecraft|gameboy|tetris|retro-gaming|cubic-11)",
    re.I,
)

STENCIL_NAME_RE = re.compile(r"(stencil|black-ops-one|wallpoet|stardos|allerta-stencil|saira-stencil|sirin-stencil|emblema)", re.I)

BLACKLETTER_NAME_RE = re.compile(
    r"(fraktur|blackletter|gotisch|gothic-?medieval|medieval|textura|bastarda|"
    r"schwabacher|old-english|unifraktur|pirata|germania|cloister|flemish|"
    r"canterbury|chomsky|manufacturing-consent|bokor|new-rocker|metal-mania|"
    r"creepster|nosifer|eater|butcherman|griffy|jolly-lodger|metal-lord|"
    r"uncial|celtic|gaelic|irish-grover|almendra|im-fell-dw|astloch|ruthie)",
    re.I,
)

KEEP_NOTO_TIER2 = {
    "noto-sans", "noto-serif", "noto-sans-mono", "noto-sans-display", "noto-serif-display",
    "noto-sans-jp", "noto-serif-jp", "noto-sans-kr", "noto-serif-kr",
    "noto-sans-sc", "noto-serif-sc", "noto-sans-tc", "noto-serif-tc",
    "noto-sans-hk", "noto-serif-hk", "noto-rashi-hebrew", "noto-kufi-arabic",
}
KEEP_IOSEVKA_TIER2 = {
    "iosevka", "iosevka-aile", "iosevka-etoile", "iosevka-charon", "iosevka-charon-mono",
    "iosevka-slab", "iosevka-curly",
}
KEEP_PLAYWRITE_TIER2 = {"playwrite-us-trad", "playwrite-us-modern"}
KEEP_BITCOUNT_TIER2 = {"bitcount", "bitcount-grid-single", "bitcount-prop-single"}


def _is_redundant_sibling(fid: str) -> bool:
    """True for regional-script / ruled-guide / minor-variant clones that share near-identical Latin."""
    if fid.endswith("-guides") or "-guides-" in fid or fid.endswith("-arrows") or fid.endswith("-dots"):
        return True
    if fid.startswith("noto-") and fid not in KEEP_NOTO_TIER2:
        return True
    if fid.startswith("playwrite-") and fid not in KEEP_PLAYWRITE_TIER2:
        return True
    if fid.startswith("edu-") and fid != "edu-au-vic-wa-nt-hand":
        return True
    if fid.startswith("iosevka-") and fid not in KEEP_IOSEVKA_TIER2:
        return True
    if fid.startswith("bitcount-") and fid not in KEEP_BITCOUNT_TIER2:
        return True
    if fid.startswith("ibm-plex-sans-") and fid not in {"ibm-plex-sans-condensed", "ibm-plex-sans-jp", "ibm-plex-sans-kr"}:
        return True
    if fid.startswith("baloo-") and fid != "baloo-2":
        return True
    if fid.startswith("anek-") and fid != "anek-latin":
        return True
    if fid.startswith("hind-") and fid != "hind":
        return True
    if fid.startswith("tiro-") and fid not in {"tiro-devanagari-hindi"}:
        return True
    if fid.startswith("big-shoulders-") and fid.endswith("-sc"):
        return True
    if fid.startswith("dseg") and fid not in {"dseg7-classic"}:
        return True
    return False

# ---------------------------------------------------------------------------
# 16 Bipolar SigLIP prompt ensembles (lowercase for SigLIP 2)
# ---------------------------------------------------------------------------

AXIS_PROMPTS: dict[str, tuple[list[str], list[str]]] = {
    "warmth": (
        [
            "text set in a cold, sterile, clinical, detached typeface",
            "an icy, austere, impersonal, mechanical font specimen",
            "stark, aloof, chilly, neutral corporate typography",
            "cold, rigid, unemotional, surgical sans-serif lettering",
            "strict, frigid, harsh, unsentimental technical font",
        ],
        [
            "text set in a warm, friendly, inviting, cozy typeface",
            "a welcoming, approachable, human, comforting font specimen",
            "warm, charming, affectionate, cozy cafe and bakery typography",
            "gentle, hospitable, soulful, organic humanist lettering",
            "sunny, kind, heartwarming, personable typeface",
        ],
    ),
    "sharpness": (
        [
            "text set in a soft, rounded, pillowy, smooth typeface",
            "a bubbly, puffy, cushiony font with round stroke terminals",
            "gentle, plump, curved, blunted, soft-edged lettering",
            "smooth, squishy, circular, rounded-corner typography",
            "mellow, supple, velvety, softly rounded font",
        ],
        [
            "text set in a sharp, crisp, angular, razor-edged typeface",
            "a spiky, pointed, chiseled, knife-sharp font specimen",
            "taut, incisive, jagged, faceted, sharp-cornered lettering",
            "cutting, crisp, precise, acute-angled typography",
            "angular, edgy, pointed-terminal, blade-like font",
        ],
    ),
    "expressive": (
        [
            "text set in a quiet, neutral, understated, invisible typeface",
            "a plain, restrained, calm, conventional, ordinary text font",
            "subtle, unassuming, sober, minimal everyday typography",
            "standard, straightforward, unobtrusive, modest lettering",
            "quiet, muted, simple, workhorse typeface with no quirks",
        ],
        [
            "text set in a loud, quirky, eccentric, expressive display typeface",
            "a wild, flamboyant, distinctive, characterful, unusual font",
            "dramatic, playful, eye-catching, idiosyncratic lettering",
            "boldly stylized, theatrical, eccentric, statement typography",
            "weird, inventive, attention-grabbing, funky display font",
        ],
    ),
    "era": (
        [
            "text set in a historic, ancient, classical, old-world typeface",
            "a renaissance, antique, traditional 17th century book font",
            "archaic, heritage, historical, old-fashioned print typography",
            "centuries-old classical serif and medieval lettering",
            "traditional, timeless, antique, archival engraving font",
        ],
        [
            "text set in a futuristic, ultra-modern, sci-fi, next-gen typeface",
            "a cutting-edge, 21st century, space-age, forward-looking font",
            "sleek, contemporary, cybernetic, avant-garde modern typography",
            "futuristic, progressive, high-tech, sci-fi lettering",
            "brand-new, hyper-modern, digital-age typeface",
        ],
    ),
    "formality": (
        [
            "text set in a playful, casual, informal, carefree typeface",
            "a fun, silly, relaxed, lighthearted, cheerful font specimen",
            "goofy, whimsical, bouncy, kid-friendly, casual lettering",
            "laid-back, goofy, comic, youthful, informal typography",
            "breezy, humorous, charmingly casual, everyday doodle font",
        ],
        [
            "text set in a formal, serious, authoritative, dignified typeface",
            "a prestigious, solemn, official, institutional font specimen",
            "commanding, respectable, stately, legal and banking typography",
            "ceremonial, grave, disciplined, aristocratic lettering",
            "serious, trustworthy, executive, buttoned-up formal font",
        ],
    ),
    "luxury": (
        [
            "text set in a utilitarian, plain, rugged, everyday workwear typeface",
            "a cheap, scrappy, pragmatic, no-frills, industrial font",
            "functional, humble, basic, budget, utilitarian typography",
            "rough, unpolished, workmanlike, street-sign lettering",
            "ordinary, practical, bare-bones, economy typeface",
        ],
        [
            "text set in a refined, luxurious, haute couture, upscale typeface",
            "an opulent, elegant, sophisticated, high-fashion font specimen",
            "quiet luxury, boutique perfume, jewelry and skincare typography",
            "graceful, exquisite, poised, aristocratic, bespoke lettering",
            "expensive, glamorous, glossy vogue magazine serif font",
        ],
    ),
    "tech": (
        [
            "text set in an organic, literary, handmade, calligraphic typeface",
            "a natural, poetic, botanical, artisanal, bookish font specimen",
            "hand-crafted, earthy, painterly, warm literary typography",
            "flowing, biological, inked-by-hand, storybook lettering",
            "human, tactile, folk, traditional novel typeface",
        ],
        [
            "text set in an engineered, technical, digital, computer typeface",
            "a robotic, algorithmic, software, coding, precision font",
            "electronic, hardware, aerospace, cyberpunk, sci-fi typography",
            "machine-made, synthetic, programmatic, terminal lettering",
            "high-tech, industrial, schematic, data-driven typeface",
        ],
    ),
    "contrast": (
        [
            "text set in a monoline, uniform-stroke, zero-contrast typeface",
            "a font where every vertical and horizontal stroke has equal thickness",
            "even-weight, monolinear, flat-thickness lettering",
            "low-contrast, consistent-stroke-width typography",
        ],
        [
            "text set in a high-contrast typeface with thick stems and razor-thin hairlines",
            "a didone or bodoni font with dramatic thick and thin strokes",
            "extreme stroke contrast, delicate hairlines and bold vertical stems",
            "high-contrast calligraphic or fashion-serif typography",
        ],
    ),
    "width": (
        [
            "text set in a very condensed, narrow, compressed, tall skinny typeface",
            "tightly squeezed, slender, ultra-condensed narrow lettering",
            "compressed vertical proportions, narrow-width font",
            "tall and skinny condensed poster typography",
        ],
        [
            "text set in a very wide, extended, expanded, stretched typeface",
            "broad, ultra-wide, horizontally expanded lettering",
            "spacious, wide-proportioned, extended display font",
            "wide, stretched, expansive horizontal typography",
        ],
    ),
    "weight_feel": (
        [
            "text set in a delicate, thin, airy, light, wispy, fragile typeface",
            "an ultra-light, slender, gossamer, featherweight font",
            "fine, dainty, fragile, hairline-weight lettering",
            "lightweight, ethereal, slender-stroke typography",
        ],
        [
            "text set in a heavy, chunky, ultra-bold, black, massive typeface",
            "a thick, fat, weighty, bulky, muscular, dense font",
            "extra-bold, beefy, solid, block-heavy lettering",
            "massive, thunderous, chunky, heavy-ink typography",
        ],
    ),
    "x_height": (
        [
            "text set in a typeface with a very small low x-height and tall ascenders",
            "tiny lowercase letters compared to tall capital letters",
            "low x-height classical proportions font",
        ],
        [
            "text set in a typeface with a very tall large x-height and short ascenders",
            "big tall lowercase letters almost as tall as the capitals",
            "large x-height modern screen font",
        ],
    ),
    "serifness": (
        [
            "text set in a pure sans-serif typeface with no serifs at all",
            "clean sans serif font with plain flat stroke ends",
            "grotesque sans-serif lettering without any feet or serifs",
            "modern sans-serif typography, completely serifless",
        ],
        [
            "text set in a serif typeface with prominent serifs and feet on every letter",
            "classic roman serif or slab serif font with clear terminal serifs",
            "traditional serifed book lettering with bracketed serifs",
            "distinctly serif typography with crisp horizontal serifs",
        ],
    ),
    "geometric": (
        [
            "text set in a humanist, calligraphic, organic, varied-proportion typeface",
            "a font derived from handwriting and broad-nib pen strokes",
            "humanist sans or old-style serif with open apertures and natural rhythm",
            "warm calligraphic, asymmetrical, organic letterforms",
        ],
        [
            "text set in a strictly geometric typeface built from pure circles and straight lines",
            "a bauhaus futura-style geometric font constructed with compass and ruler",
            "mathematical, modular, circular, monoline geometric lettering",
            "grid-based, symmetrical, perfectly circular geometric typography",
        ],
    ),
    "readability": (
        [
            "text set in an illegible, decorative, display-only novelty headline typeface",
            "an ornate, distorted, hard-to-read poster font only for giant titles",
            "extreme decorative lettering completely unsuitable for body paragraphs",
            "busy, unreadable, stylized display-only typography",
        ],
        [
            "text set in a super legible, crystal-clear, readable body text and ui typeface",
            "an effortless-to-read font designed for small screens, apps, and long books",
            "clean, accessible, clear, balanced, highly readable paragraph typography",
            "crisp user-interface and reading-text workhorse font",
        ],
    ),
    "retro": (
        [
            "text set in a sleek, contemporary, current, modern 2020s typeface",
            "a fresh, present-day, up-to-date, modern digital startup font",
            "clean contemporary typography with zero nostalgia",
            "current, crisp, modern-day, non-retro typeface",
            "fresh, today's minimalist contemporary design font",
        ],
        [
            "text set in a vintage, retro, nostalgic, throwback typeface",
            "a 1970s groovy, 1980s arcade, or mid-century retro font specimen",
            "old-school, nostalgic, vintage signage and retro poster typography",
            "retro 1950s, 1960s, 1970s, or 1990s throwback lettering",
            "aged, vintage, classic retro packaging and diner font",
        ],
    ),
    "brutal": (
        [
            "text set in a gentle, delicate, polite, harmonious, graceful typeface",
            "a soothing, refined, soft, elegant, serene font specimen",
            "pleasant, peaceful, tender, smooth, polished typography",
            "sweet, mild, balanced, calm, dainty lettering",
            "graceful, courteous, soft-spoken, lovely typeface",
        ],
        [
            "text set in a raw, brutalist, aggressive, harsh, confrontational typeface",
            "a punk, gritty, stark, heavy, anti-design, brutalist poster font",
            "distressed, rebellious, uncompromising, monolithic, savage lettering",
            "harsh, jagged, brutal, underground zine and concrete-architecture typography",
            "fierce, blunt, loud, unapologetic, neo-brutalist font",
        ],
    ),
}

# ---------------------------------------------------------------------------
# Rich ~1,600-term domain-authentic typography / vibe vocabulary
# ---------------------------------------------------------------------------

RAW_VOCAB_GROUPS: list[str] = [
    # 1. Core typographic classifications & anatomy
    """
    serif, sans, sans serif, sans-serif, grotesk, grotesque, neo-grotesk, neo grotesk,
    neo-grotesque, humanist, humanist sans, geometric, geometric sans, rounded, rounded sans,
    condensed, condensed sans, compressed, extra condensed, ultra condensed, semi condensed,
    narrow, skinny, slender, tall, wide, extended, expanded, ultra wide, broad, stretched,
    old style, old-style, oldstyle, garalde, venetian, renaissance serif, garamond, caslon,
    jenson, goudy, palatino, bembo, sabon, transitional, transitional serif, baskerville,
    times, georgia, didone, modern serif, bodoni, didot, fatface, fat face, high contrast,
    high-contrast, low contrast, monoline, monolinear, editorial serif, display serif,
    text serif, book serif, newspaper serif, newsprint, slab, slab serif, slab-serif,
    egyptian, clarendon, typewriter, display, display font, headline, title, titling,
    subhead, caption, micro, body, body text, body copy, paragraph, longform, reading, prose,
    ui, user interface, interface, system font, workhorse, versatile, neutral,
    monospace, monospaced, mono, fixed width, fixed-width, tabular, tabular numbers,
    lining figures, oldstyle figures, code, coding, programming, ide, terminal, console,
    cli, shell, script, cursive, calligraphy, calligraphic, copperplate, formal script,
    casual script, brush script, italic, oblique, slanted, upright, roman, handwritten,
    handwriting, hand lettered, hand-lettered, hand drawn, hand-drawn, brush, dry brush,
    marker, felt tip, sharpie, pen, ink, fountain pen, pencil, crayon, chalk, chalkboard,
    doodle, sketch, sketchy, scribble, notebook, journal, diary, signature, blackletter,
    fraktur, textura, gothic, old english, uncial, celtic, medieval, stencil, cutout,
    pixel, pixelated, bitmap, dot matrix, dot-matrix, led, lcd, 8-bit, 8bit, 16-bit,
    low-res, lo-fi, lofi, inline, outline, outlined, hollow, shadow, shaded, engraved,
    engraving, chiseled, carved, inscribed, embossed, 3d, beveled, flared, flared serif,
    wedge serif, glyphic, bracketed, hairline, thin, ultralight, extra light, light,
    book, regular, medium, semibold, bold, extrabold, black, heavy, ultra black, fat,
    chunky, thick, bulky, massive, beefy, plump, inktrap, ink trap, optical, optical size,
    variable, ligatures, swash, flourish, ornate, ornamental, decorative, small caps,
    all caps, uppercase, lowercase, unicase, reverse contrast, tall x-height, high x-height,
    low x-height, crisp, legible, readable, hyperlegible, accessible, accessibility,
    dyslexia, dyslexic, low vision, clear, scannable, compact, dense, airy, spacious,
    balanced, proportional, symmetrical, asymmetrical, modular, grid, constructed, rational,
    swiss, international style, helvetica, akzidenz, univers, futura, avant garde,
    gill sans, frutiger, din, eurostile, cooper, cooper black, recoleta, optima, minion,
    courier, impact, rockwell, franklin gothic, trade gothic, windsor, bookman, century,
    woodblock, wood type, letterpress, metal type, linotype, broadsheet, squared,
    superellipse, squircle, tubular, blunt, spiky, pointed, angled, diagonal, faceted,
    polygonal, serifless, contrasty, slabby, quirky serif, soft serif, warm serif,
    sharp serif, chunky serif, tall serif, condensed serif, delicate serif, sleek sans,
    warm sans, crisp sans, sharp sans, soft sans, friendly sans, technical sans,
    quirky sans, clean sans, neutral sans, bold sans, chunky sans, wide sans, narrow sans,
    tall sans, cute rounded, soft rounded, bold display, chunky display, weird display,
    quirky display, loud display, experimental display, expressive display, playful display,
    elegant script, modern calligraphy, brush lettering, messy handwriting, neat handwriting,
    casual handwriting, marker lettering, clean mono, coding mono, quirky mono, retro mono,
    humanist mono, editorial mono, warm mono, technical mono, crisp mono
    """,
    # 2. High-signal compound vibe phrases (2-3 words)
    """
    quiet luxury, dark luxury, warm minimal, soft minimal, cold minimal, swiss minimal,
    swiss modern, swiss grotesque, swiss precision, swiss poster, industrial design,
    industrial hardware, german engineering, retro tech, retro terminal, retro pixel,
    pixel terminal, pixel art, retro gaming, retro arcade, retro computer, retro groovy,
    70s retro, 70s groovy, 70s serif, 80s retro, 80s synth, 80s neon, 90s grunge,
    90s retro, 90s rave, 90s indie, early 2000s, vintage poster, vintage label,
    vintage serif, vintage signage, brutalist poster, raw brutalist, new brutalism,
    punk zine, indie zine, indie magazine, art magazine, fashion magazine,
    editorial magazine, luxury magazine, design magazine, literary journal, book typography,
    fine press, high fashion, luxury skincare, clean beauty, organic skincare,
    boutique hotel, specialty coffee, coffee roaster, artisan bakery, cozy bakery,
    warm bakery, french bakery, french bistro, italian restaurant, wine bar, wine label,
    natural wine, craft brewery, cocktail bar, cocktail menu, restaurant menu, fine dining,
    farm to table, ice cream shop, pizza shop, record store, vinyl sleeve, vinyl cover,
    jazz album, techno flyer, rave flyer, gig poster, concert poster, movie poster,
    movie title, film credits, indie film, horror movie, sci-fi movie, fintech saas,
    sharp fintech, modern saas, developer tools, dev tool, ai startup, tech startup,
    design system, ui kit, mobile banking, code terminal, hacker terminal, command line,
    data table, financial dashboard, design portfolio, architect portfolio, photo portfolio,
    art gallery, museum exhibition, museum catalog, wedding invite, wedding invitation,
    luxury wedding, children book, kids app, kids brand, toy brand, comic strip,
    streetwear brand, skate brand, outdoor brand, running club, fitness app, sports poster,
    racing team, watch brand, perfume bottle, jewelry brand, candle brand, ceramic studio,
    flower shop, plant shop, law firm, private bank, wealth management, medical clinic,
    health app, wellness brand, yoga studio, mental health, climate tech, space agency,
    hardware startup, audio gear, synth interface, sci-fi ui, cyberpunk ui, old newspaper,
    old book, antique book, fairy tale, dark fantasy, heavy metal, black metal,
    gothic horror, wild west, retro diner, mid century, midcentury modern, art deco poster,
    bauhaus poster, weird indie, indie experimental, gentle organic, earthy organic,
    calm editorial, modern editorial, cozy warm, sleek modern, crisp technical,
    bold athletic, friendly playful, serious formal, classic elegant, refined minimal,
    loud poster, chunky retro, dreamy romantic, dark moody, clean corporate, warm humanist,
    strict geometric, super legible, small text, big headline, hero headline,
    all-caps display, heavy poster, ultra thin, razor sharp, soft cozy, high tech,
    low tech, neo retro, gallery opening, coffee table book, annual report, pitch deck,
    product launch, landing page, brand identity, packaging design, beer can, soda can,
    hot sauce, olive oil, chocolate bar, matcha bar, ramen shop, sushi bar, bakery menu,
    cafe menu, podcast cover, book jacket, board game, fantasy rpg, retro rpg,
    space opera, noir thriller, true crime, scandinavian design, japanese minimal,
    parisian chic, milanese design, berlin techno, brooklyn indie, tokyo street,
    california surf, alpine outdoor, british heritage, american classic, french luxury,
    italian luxury, nordic minimal, dutch design, atomic retro, victorian gothic,
    medieval fantasy, psychedelic 60s, disco 70s, arcade 80s, grunge 90s, y2k chrome,
    acid rave, vaporwave neon, cottagecore cozy, dark academia, old money, stealth wealth
    """,
    # 3. Design movements, aesthetics & eras
    """
    bauhaus, art deco, art-deco, art nouveau, art-nouveau, midcentury, mid-century,
    mid century modern, modernism, modernist, postmodern, brutalist, brutalism,
    neo-brutalist, neo brutalist, neobrutalism, anti-design, anti design, de stijl,
    constructivist, constructivism, futurism, dada, memphis, minimal, minimalist,
    minimalism, ultra minimal, maximalist, maximalism, wabi-sabi, japandi, kinfolk,
    hygge, cottagecore, light academia, academia, normcore, gorpcore, techwear,
    streetwear, vaporwave, synthwave, retrowave, outrun, cyberpunk, solarpunk, steampunk,
    dieselpunk, cassette futurism, retrofuturism, retro-futuristic, space age, atomic age,
    googie, streamline, y2k, frutiger aero, cyber, webcore, early web, acid graphics,
    acid, rave, psychedelic, groovy, hippie, bohemian, boho, disco, funk, funky, grunge,
    punk, post-punk, hardcore, diy, zine, fanzine, indie, indie sleaze, underground,
    alternative, emo, goth, baroque, rococo, victorian, edwardian, regency, renaissance,
    classical, antique, ancient, archaic, neoclassical, belle epoque, 1920s, 20s, 1930s,
    30s, 1940s, 40s, 1950s, 50s, 1960s, 60s, 1970s, 70s, 1980s, 80s, 1990s, 90s, 2000s,
    2010s, 2020s, seventies, eighties, nineties, sixties, fifties, twenties, retro,
    vintage, nostalgic, nostalgia, throwback, old school, old-school, heritage, archival,
    archive, timeless, classic, traditional, heirloom, modern, contemporary, current,
    fresh, next-gen, futuristic, future, sci-fi, scifi, science fiction, dystopian,
    utopian, apocalyptic, noir, film noir, neo-noir, pulp, western, cowboy, saloon,
    frontier, americana, folk, rustic, pastoral, country, farmhouse, nautical, maritime,
    coastal, tropical, tiki, surf, skate, skateboard, kawaii, pop art, op art, surreal,
    surrealist, cubist, expressionist, abstract, conceptual, avant-garde, experimental,
    eccentric, quirky, weird, bizarre, odd, strange, uncanny, offbeat, unusual,
    unconventional, idiosyncratic, whimsical, fairytale, fantasy, mythic, folklore,
    enchanted, magical, mystical, occult, esoteric, tarot, astrology, celestial, cosmic,
    ethereal, dreamy, romantic, coquette, balletcore, preppy, ivy league, collegiate,
    varsity, athletic, utilitarian, industrial, workwear, military, tactical, brutal,
    raw, unpolished, high-tech, flat, editorial, swiss grid, typographic, risograph,
    riso, screenprint, xerox, photocopy, stamped, distressed, weathered, worn, eroded,
    rough, gritty, textured, scratched, cracked, glitch, glitchy, distorted, warped,
    melted, dripping, liquid, fluid, wavy, wobbly, organic, biomorphic, kinetic, dynamic,
    expressive, analog, analogue, halftone, graffiti, collage, kitsch, campy
    """,
    # 4. Iconic brand, studio & cultural references
    """
    braun, dieter rams, teenage engineering, apple, macintosh, classic mac, sony, walkman,
    leica, hasselblad, bang and olufsen, nothing, nothing phone, dyson, rimowa, porsche,
    ferrari, bmw, polestar, rivian, tesla, nasa, apollo, spacex, cern, ibm, bell labs,
    atari, nintendo, gameboy, sega, commodore, playstation, arcade, stripe, linear,
    vercel, notion, raycast, arc, openai, anthropic, cursor, github, supabase,
    framer, ramp, mercury, robinhood, coinbase, wise, revolut, airbnb, spotify, uber,
    dropbox, slack, discord, duolingo, mailchimp, gumroad, substack, are.na, aesop,
    byredo, le labo, glossier, rhode, diptyque, chanel, dior, celine, prada, gucci,
    balenciaga, loewe, bottega, hermes, acne studios, margiela, rick owens, jacquemus,
    cos, uniqlo, muji, ikea, hay, vitra, herman miller, knoll, patagonia, arcteryx,
    salomon, nike, adidas, new balance, supreme, off-white, stussy, carhartt, a24,
    criterion, mubi, hbo, netflix, pixar, ghibli, wes anderson, kubrick, blade runner,
    dune, star wars, alien, matrix, tron, akira, vogue, harpers bazaar, elle, gq, dazed,
    i-d, 032c, monocle, cereal, new yorker, new york times, economist, financial times,
    guardian, wired, vice, rolling stone, pitchfork, penguin books, taschen, phaidon,
    moma, tate, guggenheim, blue note, warp records, four seasons, aman, ace hotel,
    soho house, blue bottle, oatly, liquid death, chobani, sweetgreen, erewhon, tartine,
    wallpaper, dezeen, pentagram, studio dumbar, actual source, nyt, bbc, npr, mit,
    harvard, oxford, wikipedia, latex, computer modern, linux, unix, vim, dos, amiga,
    casio, roland, moog, fender, synthesizer, synth, modular synth, eames, le corbusier,
    tadao ando, vignelli, paul rand, saul bass, herb lubalin, wim crouwel, david carson,
    paula scher, kenya hara, london underground, nyc subway, swiss railway
    """,
    # 5. Geography, culture & regional design traditions
    """
    japanese, japan, tokyo, kyoto, mincho, scandinavian, scandi, nordic, swedish, danish,
    norwegian, finnish, copenhagen, stockholm, french, france, paris, parisian, italian,
    italy, milan, milanese, rome, florence, venice, german, germany, berlin, munich,
    switzerland, zurich, basel, dutch, amsterdam, british, english, london, scottish,
    irish, american, new york, nyc, brooklyn, california, los angeles, san francisco,
    portland, chicago, miami, texas, southern, spanish, barcelona, madrid, portuguese,
    lisbon, mediterranean, greek, mexican, mexico, brazilian, korean, seoul, chinese,
    hong kong, taipei, vietnamese, thai, indian, arabic, moroccan, turkish, istanbul,
    african, australian, melbourne, montreal, eastern european, slavic, cyrillic, polish,
    vienna, austrian, belgian, antwerp, global, international, multilingual, european,
    urban, city, metropolitan, rural, island, desert, mountain, forest, jungle, arctic,
    beach, seaside
    """,
    # 6. Industries, products, domains & use cases
    """
    fintech, finance, financial, bank, banking, investment, wealth, trading, stocks,
    crypto, blockchain, web3, bitcoin, payments, checkout, billing, accounting, insurance,
    venture capital, startup, saas, b2b, enterprise, software, app, mobile app, web app,
    ios, android, dashboard, analytics, data, data viz, spreadsheet, table, metrics,
    telemetry, devtools, dev tools, developer, engineering, api, docs, documentation,
    changelog, cloud, infrastructure, database, security, cybersecurity, privacy, hacker,
    ai, artificial intelligence, machine learning, robotics, biotech, pharma, medical,
    healthcare, health, clinic, hospital, dental, therapy, wellness, meditation, yoga,
    pilates, spa, sauna, skincare, cosmetics, beauty, makeup, perfume, fragrance,
    apothecary, botanical, herbal, soap, candle, haircare, salon, barbershop, grooming,
    fashion, apparel, clothing, haute couture, couture, runway, boutique, menswear,
    womenswear, activewear, sportswear, sneakers, footwear, eyewear, watches, horology,
    jewelry, accessories, retail, ecommerce, shop, store, marketplace, brand, branding,
    identity, logo, wordmark, logotype, monogram, packaging, label, sticker, badge,
    emblem, crest, magazine, publication, newspaper, press, news, journalism, media,
    blog, newsletter, essay, article, book cover, novel, fiction, nonfiction, literature,
    literary, poetry, publishing, bookstore, library, textbook, academic, scientific,
    science, research, thesis, university, college, school, education, edtech, learning,
    museum, gallery, exhibition, art, fine art, photography, photobook, portfolio,
    design studio, agency, creative studio, studio, architecture, architect,
    interior design, interiors, furniture, lighting, homeware, decor, ceramics, pottery,
    textiles, real estate, construction, hardware, electronics, gadget, audio, hifi,
    speaker, headphones, camera, optics, instrument, tools, machinery, manufacturing,
    factory, logistics, shipping, aviation, airline, airport, aerospace, space, rocket,
    astronomy, automotive, car, racing, motorsport, f1, motorcycle, cycling, transit,
    railway, train, subway, metro, wayfinding, signage, billboard, map, cartography,
    energy, solar, climate, sustainability, sustainable, eco, nature, outdoor, outdoors,
    camping, hiking, climbing, alpine, trail, ski, surfing, ocean, garden, florist,
    floral, plants, farm, grocery, market, farmers market, food, culinary, recipe,
    cookbook, kitchen, restaurant, dining, bistro, brasserie, trattoria, pizzeria, pizza,
    burger, diner, fast food, taco, ramen, sushi, izakaya, bbq, steakhouse, seafood,
    deli, bakery, bread, sourdough, pastry, patisserie, cake, dessert, ice cream, gelato,
    chocolate, candy, sweets, donut, coffee, coffee shop, cafe, espresso, roastery, tea,
    matcha, boba, juice, kombucha, beverage, soda, beer, brewery, craft beer, pub,
    tavern, bar, cocktail, speakeasy, spirits, whiskey, gin, mezcal, wine, winery,
    vineyard, champagne, menu, hospitality, hotel, resort, motel, travel, tourism,
    adventure, passport, ticket, boarding pass, postcard, wedding, invitation, stationery,
    greeting card, event, conference, festival, concert, flyer, poster, film, cinema,
    movie, documentary, theater, opera, ballet, comedy, broadcast, streaming, podcast,
    radio, youtube, thumbnail, social media, presentation, slides, deck, keynote, report,
    whitepaper, resume, cv, invoice, receipt, contract, legal, law, attorney, government,
    civic, public, politics, protest, activism, nonprofit, charity, community, church,
    spiritual, sacred, corporate, business, consulting, office, productivity, calendar,
    email, chat, notes, writing, editor, music, album, album cover, vinyl, record,
    record label, cassette, jazz, blues, soul, hip hop, rap, rock, indie rock, metal,
    doom, pop, k-pop, electronic, edm, techno, house, ambient, classical music, orchestra,
    acoustic, reggae, bossa nova, gaming, game, video game, indie game, rpg, esports,
    tabletop, dnd, dungeon, casino, sports, fitness, gym, workout, running, basketball,
    football, soccer, baseball, tennis, golf, boxing, jersey, scoreboard, kids, children,
    baby, nursery, toy, toys, storybook, picture book, cartoon, comic, comic book, manga,
    anime, animation, pet, dog, cat, horror, thriller, mystery, crime, detective,
    halloween, christmas, holiday, winter, autumn, spring, summer, birthday, party,
    tattoo, cannabis, lookbook, catalog, brochure, manual, handbook, spec sheet,
    datasheet, blueprint, schematic, diagram, infographic, chart, certificate, diploma,
    clock, watch face, calculator, hud, cockpit, subtitles, credits, title sequence,
    banner, hero, website, marketing, advertising, quote, pull quote, drop cap, footnote,
    code editor, logs, markdown, ledger, weather, navigation, kiosk, appliance, web, design
    """,
    # 7. Moods, personality, tactile & material adjectives
    """
    warm, cozy, inviting, welcoming, friendly, approachable, kind, gentle, tender, soft,
    sweet, charming, cheerful, happy, joyful, sunny, bright, upbeat, optimistic, bubbly,
    bouncy, lively, energetic, vibrant, playful, fun, funny, silly, goofy, cheeky, witty,
    clever, cute, adorable, squishy, plush, pillowy, fluffy, puffy, velvety, creamy,
    buttery, smooth, silky, mellow, soothing, calm, quiet, serene, peaceful, tranquil,
    zen, meditative, hushed, understated, subtle, restrained, modest, humble, delicate,
    dainty, fragile, wispy, gossamer, graceful, poised, elegant, refined, sophisticated,
    polished, tasteful, classy, chic, stylish, glamorous, opulent, lavish, sumptuous,
    luxurious, luxury, upscale, premium, exclusive, bespoke, elite, prestigious, posh,
    aristocratic, regal, royal, noble, majestic, grand, stately, monumental, imperial,
    dignified, solemn, formal, serious, sober, stern, strict, austere, stark, severe,
    stoic, disciplined, authoritative, commanding, powerful, dominant, confident,
    assertive, trustworthy, reliable, dependable, credible, honest, authentic, sincere,
    genuine, grounded, steady, stable, solid, sturdy, robust, durable, rugged, tough,
    muscular, strong, fierce, aggressive, savage, harsh, menacing, intimidating, ominous,
    sinister, dark, moody, brooding, gloomy, melancholic, somber, eerie, spooky, creepy,
    scary, haunting, ghostly, macabre, cold, icy, frigid, frosty, cool, chilly, sterile,
    clinical, surgical, detached, aloof, impersonal, mechanical, robotic, synthetic,
    rigid, stiff, sharp, razor, incisive, cutting, taut, tight, snappy, punchy, sleek,
    slick, streamlined, agile, fast, speedy, swift, aerodynamic, urgent, electric,
    dramatic, theatrical, epic, cinematic, heroic, passionate, fiery, intense, daring,
    fearless, rebellious, defiant, provocative, edgy, disruptive, radical, subversive,
    anarchic, chaotic, wild, untamed, feral, loud, noisy, explosive, jarring, abrasive,
    dirty, messy, sloppy, scrappy, awkward, naive, childlike, innocent, youthful, breezy,
    casual, relaxed, laid-back, chill, easygoing, informal, effortless, carefree,
    sensual, seductive, intimate, soulful, poetic, lyrical, sentimental, wistful,
    mysterious, enigmatic, cryptic, hypnotic, trippy, flamboyant, extravagant, showy,
    flashy, gaudy, festive, comforting, earthy, natural, wholesome, pure, clean, neat,
    tidy, orderly, precise, exact, meticulous, methodical, systematic, analytical,
    logical, objective, pragmatic, practical, functional, no-nonsense, straightforward,
    plain, simple, bare, sparse, essential, pared-back, unpretentious, smart, intelligent,
    intellectual, scholarly, erudite, literate, thoughtful, philosophical, wise, mature,
    cultured, cosmopolitan, urbane, hip, trendy, fashionable, iconic, memorable,
    distinctive, unique, original, inventive, creative, imaginative, artistic, artsy,
    tactile, handmade, handcrafted, artisanal, artisan, craft, crafted, tailored,
    sculptural, architectural, monolithic, structural, angular, boxy, blocky, square,
    rectangular, circular, round, curved, curvy, sinuous, flowing, sweeping, jagged,
    serrated, thorny, stubby, squat, open, expansive, weighty, fuzzy, blurry, hazy,
    grainy, dusty, rusty, patina, aged, faded, smoky, glossy, matte, metallic, chrome,
    steel, iron, brass, copper, gold, silver, bronze, aluminum, anodized, concrete,
    stone, marble, granite, slate, wood, timber, paper, parchment, vellum, cardboard,
    kraft, linen, cotton, canvas, denim, leather, suede, silk, velvet, ceramic, clay,
    terracotta, porcelain, glass, crystal, neon, plastic, acrylic, rubber, charcoal,
    graphite, watercolor, gouache, pastel, monochrome, muted, bubble, bubblegum, chubby,
    wonky, gummy, gooey, juicy, zany, wacky, kooky, dapper, suave, sassy,
    masculine, feminine, unisex, androgynous, deadpan, irreverent, pristine, immaculate,
    uncluttered, unadorned, spartan, stealth, gravitas, luminous, lush, swanky, bougie,
    quaint, folksy, homespun, homemade, homey, hearty, toasty, zippy, sporty, heavy-duty,
    wicked, witchy, demonic, vampiric, zombie, toxic, galactic, interstellar, quantum,
    cybernetic, bionic, digital, binary, algorithmic, engineered, calibrated, isometric,
    vector, crystalline, shattered, fractured, ragged, scratchy, scrawled, smudged, inky,
    chalky, painterly, swirly, squiggly, jittery, professional, executive, institutional,
    conservative, progressive, innovative, cutting-edge, ultramodern, visionary, elevated,
    discerning, nonchalant, sharp-edged, good, great, general, standard
    """,
]

# Hand-anchored axis_delta overrides: term -> dict of axis_name -> int (-127..127)
# Also optional subclass_hint and weight!
# Format: term -> (axis_dict, subclass_hint_or_None, weight_or_None)
VOCAB_ANCHORS: dict[str, tuple[dict[str, int], int | None, int | None]] = {
    # Direct axis poles
    "warm": ({"warmth": 115, "tech": -45, "brutal": -40}, None, 155),
    "cozy": ({"warmth": 115, "sharpness": -60, "formality": -25, "tech": -75, "brutal": -75, "serifness": 35, "retro": 25}, None, 165),
    "cozy warm": ({"warmth": 120, "sharpness": -65, "tech": -75, "brutal": -75, "serifness": 45, "retro": 30}, None, 185),
    "friendly": ({"warmth": 100, "sharpness": -60, "formality": -55, "brutal": -65, "readability": 35}, None, 150),
    "inviting": ({"warmth": 100, "sharpness": -40, "brutal": -55}, None, 140),
    "cold": ({"warmth": -115, "tech": 45, "sharpness": 45}, None, 155),
    "clinical": ({"warmth": -115, "expressive": -85, "tech": 65, "serifness": -85, "readability": 65}, SC_NEO_GROTESK, 165),
    "sterile": ({"warmth": -120, "expressive": -90, "tech": 60, "serifness": -80}, SC_NEO_GROTESK, 155),
    "sharp": ({"sharpness": 115, "warmth": -30}, None, 160),
    "razor sharp": ({"sharpness": 125, "contrast": 55, "warmth": -40}, None, 180),
    "angular": ({"sharpness": 115, "geometric": 45}, None, 160),
    "crisp": ({"sharpness": 75, "readability": 70, "expressive": -40, "retro": -45}, None, 145),
    "soft": ({"sharpness": -115, "warmth": 65, "brutal": -80}, None, 155),
    "rounded": ({"sharpness": -120, "warmth": 65, "serifness": -90, "brutal": -75}, SC_ROUNDED_SANS, 185),
    "rounded sans": ({"sharpness": -120, "warmth": 65, "serifness": -115, "brutal": -75}, SC_ROUNDED_SANS, 210),
    "soft rounded": ({"sharpness": -125, "warmth": 75, "serifness": -100, "brutal": -85}, SC_ROUNDED_SANS, 200),
    "bubble": ({"sharpness": -125, "weight_feel": 95, "expressive": 100, "formality": -105, "readability": -70}, SC_ROUNDED_SANS, 185),
    "bubbly": ({"sharpness": -115, "weight_feel": 75, "expressive": 85, "formality": -95, "warmth": 70}, SC_ROUNDED_SANS, 170),
    "quiet": ({"expressive": -105, "brutal": -80, "weight_feel": -35, "readability": 55}, None, 155),
    "calm": ({"expressive": -90, "brutal": -85, "warmth": 30, "weight_feel": -30, "readability": 50}, None, 150),
    "serene": ({"expressive": -85, "brutal": -90, "luxury": 50, "weight_feel": -45}, None, 155),
    "neutral": ({"expressive": -115, "brutal": -50, "readability": 75, "retro": -50, "serifness": -60}, SC_NEO_GROTESK, 160),
    "minimal": ({"expressive": -90, "serifness": -65, "retro": -60, "brutal": -40, "readability": 45}, None, 150),
    "minimalist": ({"expressive": -95, "serifness": -65, "retro": -65, "brutal": -40}, None, 155),
    "clean": ({"expressive": -80, "readability": 80, "retro": -55, "brutal": -55, "serifness": -55}, None, 130),
    "loud": ({"expressive": 115, "weight_feel": 95, "readability": -80, "brutal": 65}, SC_DISPLAY_EXPRESSIVE, 160),
    "expressive": ({"expressive": 115, "readability": -55}, SC_DISPLAY_EXPRESSIVE, 160),
    "weird": ({"expressive": 125, "formality": -50, "readability": -85, "brutal": 55}, SC_BRUTALIST_EXP, 185),
    "quirky": ({"expressive": 110, "formality": -55, "warmth": 35, "readability": -45}, SC_DISPLAY_EXPRESSIVE, 175),
    "experimental": ({"expressive": 125, "readability": -90, "brutal": 70, "era": 35, "formality": -30}, SC_BRUTALIST_EXP, 195),
    "avant-garde": ({"expressive": 115, "readability": -75, "brutal": 55, "luxury": 25}, SC_BRUTALIST_EXP, 190),
    "avant garde": ({"expressive": 115, "readability": -75, "brutal": 55, "luxury": 25}, SC_BRUTALIST_EXP, 190),
    "indie": ({"expressive": 70, "formality": -35, "warmth": 25, "tech": -30, "retro": 20}, None, 155),
    "weird indie": ({"expressive": 120, "readability": -75, "brutal": 55, "formality": -45}, SC_BRUTALIST_EXP, 210),
    "indie experimental": ({"expressive": 120, "readability": -80, "brutal": 65}, SC_BRUTALIST_EXP, 210),
    "historic": ({"era": -115, "serifness": 85, "retro": 70, "tech": -80}, SC_OLD_STYLE_SERIF, 165),
    "classic": ({"era": -85, "formality": 65, "serifness": 70, "expressive": -35, "tech": -50}, None, 145),
    "timeless": ({"era": -50, "formality": 55, "luxury": 50, "expressive": -45, "readability": 45}, None, 145),
    "modern": ({"era": 80, "retro": -80, "serifness": -50}, None, 120),
    "contemporary": ({"era": 70, "retro": -85}, None, 130),
    "futuristic": ({"era": 125, "tech": 105, "retro": -85, "serifness": -95, "geometric": 70, "sharpness": 55}, None, 185),
    "sci-fi": ({"era": 120, "tech": 110, "serifness": -95, "geometric": 70, "sharpness": 60, "expressive": 55}, None, 185),
    "cyberpunk": ({"era": 115, "tech": 120, "sharpness": 85, "brutal": 70, "serifness": -95, "expressive": 70}, None, 195),
    "space": ({"era": 95, "tech": 90, "geometric": 60, "serifness": -80}, None, 150),
    "playful": ({"formality": -115, "warmth": 80, "expressive": 75, "sharpness": -65, "brutal": -60}, None, 165),
    "casual": ({"formality": -100, "warmth": 55, "brutal": -40}, None, 145),
    "kids": ({"formality": -120, "warmth": 95, "sharpness": -95, "expressive": 75, "brutal": -85}, SC_ROUNDED_SANS, 180),
    "cute": ({"formality": -115, "warmth": 95, "sharpness": -100, "expressive": 60, "brutal": -90}, SC_ROUNDED_SANS, 175),
    "whimsical": ({"formality": -90, "expressive": 95, "warmth": 65, "tech": -70, "brutal": -60}, None, 165),
    "formal": ({"formality": 115, "expressive": -45, "brutal": -35}, None, 155),
    "serious": ({"formality": 105, "expressive": -65, "warmth": -25}, None, 145),
    "authoritative": ({"formality": 115, "weight_feel": 40, "expressive": -35}, None, 160),
    "trustworthy": ({"formality": 75, "readability": 80, "expressive": -65, "brutal": -55}, None, 145),
    "luxury": ({"luxury": 120, "formality": 75, "contrast": 75, "brutal": -80, "weight_feel": -35, "serifness": 55}, None, 180),
    "quiet luxury": ({"luxury": 120, "expressive": -50, "formality": 65, "contrast": 60, "weight_feel": -50, "brutal": -95, "serifness": 45, "warmth": 20, "tech": -45}, SC_EDITORIAL_SERIF, 225),
    "old money": ({"luxury": 115, "era": -75, "formality": 90, "serifness": 95, "contrast": 65, "brutal": -80}, SC_OLD_STYLE_SERIF, 200),
    "elegant": ({"luxury": 110, "contrast": 65, "weight_feel": -40, "brutal": -85, "formality": 60}, None, 160),
    "refined": ({"luxury": 105, "expressive": -35, "brutal": -80, "contrast": 50, "weight_feel": -30}, None, 155),
    "delicate": ({"weight_feel": -115, "luxury": 70, "brutal": -100, "contrast": 45}, None, 165),
    "romantic": ({"luxury": 75, "warmth": 70, "contrast": 55, "tech": -90, "brutal": -90, "weight_feel": -35}, None, 165),
    "utilitarian": ({"luxury": -105, "expressive": -70, "tech": 55, "serifness": -70, "readability": 50}, SC_NEO_GROTESK, 165),
    "tech": ({"tech": 110, "era": 75, "serifness": -90, "retro": -55, "warmth": -35}, None, 150),
    "technical": ({"tech": 115, "serifness": -85, "warmth": -55, "expressive": -45, "geometric": 45, "contrast": -55}, None, 165),
    "organic": ({"tech": -110, "warmth": 80, "geometric": -80, "sharpness": -45, "brutal": -55}, None, 160),
    "botanical": ({"tech": -100, "warmth": 55, "luxury": 65, "serifness": 65, "contrast": 45, "weight_feel": -35, "brutal": -80}, SC_EDITORIAL_SERIF, 175),
    "earthy": ({"tech": -95, "warmth": 85, "geometric": -60, "retro": 30}, None, 155),
    "high contrast": ({"contrast": 125, "luxury": 65, "serifness": 75, "readability": -30}, SC_DIDONE_SERIF, 200),
    "high-contrast": ({"contrast": 125, "luxury": 65, "serifness": 75, "readability": -30}, SC_DIDONE_SERIF, 200),
    "monoline": ({"contrast": -120, "geometric": 50}, None, 175),
    "low contrast": ({"contrast": -110}, None, 170),
    "condensed": ({"width": -125, "readability": -30}, SC_CONDENSED_SANS, 195),
    "compressed": ({"width": -127, "readability": -50, "expressive": 40}, SC_CONDENSED_SANS, 195),
    "narrow": ({"width": -115}, SC_CONDENSED_SANS, 175),
    "tall": ({"width": -105, "expressive": 25}, SC_CONDENSED_SANS, 155),
    "wide": ({"width": 120, "readability": -35}, None, 185),
    "extended": ({"width": 125, "readability": -45, "era": 40}, None, 195),
    "expanded": ({"width": 125, "readability": -45}, None, 195),
    "bold": ({"weight_feel": 100}, None, 145),
    "heavy": ({"weight_feel": 120, "brutal": 45, "readability": -40}, None, 165),
    "chunky": ({"weight_feel": 120, "sharpness": -35, "expressive": 65, "readability": -55}, None, 175),
    "fat": ({"weight_feel": 125, "expressive": 70, "readability": -60}, None, 165),
    "black": ({"weight_feel": 115, "readability": -35}, None, 140),
    "light": ({"weight_feel": -100, "brutal": -50}, None, 145),
    "thin": ({"weight_feel": -115, "brutal": -60}, None, 155),
    "hairline": ({"weight_feel": -125, "contrast": 55, "luxury": 60, "readability": -50}, None, 180),
    "tall x-height": ({"x_height": 120, "readability": 45}, None, 185),
    "high x-height": ({"x_height": 120, "readability": 45}, None, 185),
    "low x-height": ({"x_height": -120, "luxury": 35}, None, 185),
    "serif": ({"serifness": 125, "tech": -45}, None, 195),
    "sans": ({"serifness": -125}, None, 190),
    "sans serif": ({"serifness": -125}, None, 200),
    "sans-serif": ({"serifness": -125}, None, 200),
    "geometric": ({"geometric": 120, "contrast": -60, "serifness": -85}, SC_GEOMETRIC_SANS, 185),
    "geometric sans": ({"geometric": 125, "contrast": -65, "serifness": -120}, SC_GEOMETRIC_SANS, 215),
    "humanist": ({"geometric": -110, "warmth": 65, "readability": 60}, SC_HUMANIST_SANS, 185),
    "humanist sans": ({"geometric": -105, "warmth": 65, "serifness": -115, "readability": 75}, SC_HUMANIST_SANS, 215),
    "grotesk": ({"serifness": -115, "contrast": -45, "geometric": 15, "readability": 45}, SC_NEO_GROTESK, 190),
    "grotesque": ({"serifness": -115, "contrast": -40, "readability": 40}, SC_NEO_GROTESK, 190),
    "neo-grotesk": ({"serifness": -120, "expressive": -70, "contrast": -55, "readability": 75, "retro": -45}, SC_NEO_GROTESK, 215),
    "neo grotesk": ({"serifness": -120, "expressive": -70, "contrast": -55, "readability": 75, "retro": -45}, SC_NEO_GROTESK, 215),
    "old style": ({"serifness": 120, "era": -105, "geometric": -85, "warmth": 45, "tech": -80}, SC_OLD_STYLE_SERIF, 205),
    "old-style": ({"serifness": 120, "era": -105, "geometric": -85, "warmth": 45, "tech": -80}, SC_OLD_STYLE_SERIF, 205),
    "garamond": ({"serifness": 120, "era": -105, "luxury": 65, "geometric": -85, "tech": -85}, SC_OLD_STYLE_SERIF, 210),
    "transitional": ({"serifness": 120, "era": -55, "formality": 65, "contrast": 45, "readability": 55}, SC_TRANSITIONAL_SERIF, 200),
    "baskerville": ({"serifness": 120, "era": -65, "formality": 75, "contrast": 55, "luxury": 55}, SC_TRANSITIONAL_SERIF, 205),
    "didone": ({"serifness": 120, "contrast": 125, "luxury": 105, "formality": 75, "sharpness": 60, "readability": -45}, SC_DIDONE_SERIF, 220),
    "bodoni": ({"serifness": 120, "contrast": 125, "luxury": 105, "sharpness": 60}, SC_DIDONE_SERIF, 215),
    "didot": ({"serifness": 120, "contrast": 125, "luxury": 115, "weight_feel": -25}, SC_DIDONE_SERIF, 215),
    "slab": ({"serifness": 110, "contrast": -65, "weight_feel": 45, "geometric": 30}, SC_SLAB_SERIF, 200),
    "slab serif": ({"serifness": 115, "contrast": -65, "weight_feel": 45}, SC_SLAB_SERIF, 215),
    "editorial serif": ({"serifness": 115, "contrast": 65, "luxury": 70, "tech": -65, "expressive": 25}, SC_EDITORIAL_SERIF, 220),
    "script": ({"tech": -100, "geometric": -100, "expressive": 80, "readability": -65, "luxury": 50}, SC_SCRIPT, 205),
    "cursive": ({"tech": -100, "geometric": -100, "expressive": 75, "readability": -60}, SC_SCRIPT, 200),
    "calligraphy": ({"tech": -110, "geometric": -105, "contrast": 75, "luxury": 75, "era": -65, "readability": -70}, SC_SCRIPT, 205),
    "handwritten": ({"tech": -110, "geometric": -105, "formality": -95, "warmth": 75, "expressive": 65, "readability": -45}, SC_HANDWRITTEN, 205),
    "handwriting": ({"tech": -110, "geometric": -105, "formality": -95, "warmth": 75, "expressive": 65, "readability": -45}, SC_HANDWRITTEN, 205),
    "brush": ({"tech": -95, "geometric": -95, "expressive": 95, "formality": -70, "weight_feel": 45, "readability": -65}, SC_HANDWRITTEN, 185),
    "marker": ({"tech": -85, "formality": -100, "expressive": 85, "weight_feel": 55, "readability": -55}, SC_HANDWRITTEN, 185),
    "blackletter": ({"era": -125, "sharpness": 95, "contrast": 75, "expressive": 100, "readability": -95, "retro": 75, "brutal": 60}, SC_BLACKLETTER_DECOR, 225),
    "fraktur": ({"era": -125, "sharpness": 95, "contrast": 75, "expressive": 100, "readability": -95}, SC_BLACKLETTER_DECOR, 225),
    "gothic": ({"era": -90, "sharpness": 80, "brutal": 65, "expressive": 75, "warmth": -60}, SC_BLACKLETTER_DECOR, 180),
    "medieval": ({"era": -125, "tech": -105, "expressive": 80, "readability": -75, "retro": 70}, SC_BLACKLETTER_DECOR, 200),
    "stencil": ({"brutal": 70, "tech": 45, "expressive": 75, "sharpness": 60, "readability": -65}, None, 205),
    "mono": ({"tech": 105, "contrast": -75, "serifness": -55}, SC_MONO_CODE, 210),
    "monospace": ({"tech": 110, "contrast": -75, "serifness": -55}, SC_MONO_CODE, 215),
    "monospaced": ({"tech": 110, "contrast": -75, "serifness": -55}, SC_MONO_CODE, 215),
    "code": ({"tech": 115, "readability": 65, "contrast": -75, "serifness": -65, "expressive": -50}, SC_MONO_CODE, 205),
    "coding": ({"tech": 115, "readability": 70, "contrast": -75, "serifness": -65, "expressive": -50}, SC_MONO_CODE, 205),
    "developer": ({"tech": 110, "readability": 55, "serifness": -75, "retro": -35}, SC_MONO_CODE, 185),
    "terminal": ({"tech": 120, "contrast": -80, "retro": 40, "warmth": -45, "serifness": -65}, SC_MONO_RETRO_PIXEL, 205),
    "cli": ({"tech": 115, "contrast": -75, "retro": 20}, SC_MONO_CODE, 190),
    "hacker": ({"tech": 120, "retro": 45, "brutal": 45, "warmth": -55, "sharpness": 45}, SC_MONO_RETRO_PIXEL, 190),
    "pixel": ({"tech": 110, "retro": 115, "sharpness": 90, "geometric": 85, "expressive": 80, "readability": -65, "luxury": -85}, SC_MONO_RETRO_PIXEL, 230),
    "pixelated": ({"tech": 110, "retro": 115, "sharpness": 90, "geometric": 85, "readability": -65}, SC_MONO_RETRO_PIXEL, 220),
    "bitmap": ({"tech": 110, "retro": 110, "sharpness": 85, "geometric": 80, "readability": -55}, SC_MONO_RETRO_PIXEL, 215),
    "8-bit": ({"tech": 110, "retro": 120, "sharpness": 85, "formality": -70, "expressive": 85, "readability": -70}, SC_MONO_RETRO_PIXEL, 220),
    "arcade": ({"tech": 95, "retro": 115, "formality": -75, "expressive": 90, "readability": -65}, SC_MONO_RETRO_PIXEL, 200),
    "retro pixel": ({"tech": 115, "retro": 125, "sharpness": 90, "geometric": 85, "expressive": 80, "readability": -65}, SC_MONO_RETRO_PIXEL, 235),
    "pixel terminal": ({"tech": 125, "retro": 120, "sharpness": 85, "contrast": -75, "luxury": -85}, SC_MONO_RETRO_PIXEL, 235),
    "retro terminal": ({"tech": 120, "retro": 115, "contrast": -75, "luxury": -75}, SC_MONO_RETRO_PIXEL, 230),
    "typewriter": ({"retro": 105, "tech": 25, "serifness": 65, "contrast": -55, "era": -55}, SC_MONO_RETRO_PIXEL, 210),
    "readable": ({"readability": 125, "expressive": -75, "brutal": -65, "x_height": 45}, None, 175),
    "legible": ({"readability": 125, "expressive": -75, "brutal": -65, "x_height": 45}, None, 175),
    "accessible": ({"readability": 125, "expressive": -80, "x_height": 55, "contrast": -40, "serifness": -55}, SC_HUMANIST_SANS, 185),
    "dyslexia": ({"readability": 120, "expressive": -60, "warmth": 30, "serifness": -70}, SC_HUMANIST_SANS, 200),
    "ui": ({"readability": 120, "serifness": -105, "expressive": -90, "x_height": 55, "contrast": -55, "retro": -70, "tech": 45}, SC_NEO_GROTESK, 185),
    "body": ({"readability": 120, "expressive": -80, "brutal": -60, "weight_feel": -15}, None, 165),
    "body text": ({"readability": 125, "expressive": -85, "brutal": -65}, None, 190),
    "tabular": ({"tech": 70, "readability": 65, "expressive": -55}, None, 170),
    "retro": ({"retro": 120, "era": -45}, None, 175),
    "vintage": ({"retro": 120, "era": -75, "tech": -65, "warmth": 35}, None, 175),
    "nostalgic": ({"retro": 105, "warmth": 55, "era": -50}, None, 160),
    "brutalist": ({"brutal": 125, "expressive": 80, "weight_feel": 75, "sharpness": 70, "luxury": -80, "warmth": -55, "readability": -65}, SC_BRUTALIST_EXP, 215),
    "brutalism": ({"brutal": 125, "expressive": 75, "weight_feel": 75, "sharpness": 70, "luxury": -80, "readability": -65}, SC_BRUTALIST_EXP, 210),
    "neo-brutalist": ({"brutal": 110, "weight_feel": 80, "expressive": 75, "sharpness": 55, "serifness": -60, "era": 40}, SC_BRUTALIST_EXP, 210),
    "brutalist poster": ({"brutal": 125, "weight_feel": 95, "expressive": 95, "sharpness": 70, "readability": -85, "luxury": -80}, SC_BRUTALIST_EXP, 230),
    "raw": ({"brutal": 110, "luxury": -75, "expressive": 60, "sharpness": 45}, SC_BRUTALIST_EXP, 165),
    "grunge": ({"brutal": 115, "retro": 70, "luxury": -95, "readability": -85, "expressive": 85}, SC_BRUTALIST_EXP, 195),
    "distressed": ({"brutal": 105, "retro": 80, "luxury": -90, "readability": -85, "expressive": 85}, SC_BRUTALIST_EXP, 190),
    "punk": ({"brutal": 120, "formality": -80, "expressive": 95, "luxury": -95, "readability": -80}, SC_BRUTALIST_EXP, 195),
    "zine": ({"brutal": 75, "expressive": 80, "formality": -60, "retro": 40, "luxury": -60}, SC_BRUTALIST_EXP, 180),
    "poster": ({"expressive": 85, "weight_feel": 75, "readability": -65}, None, 155),
    "billboard": ({"weight_feel": 95, "expressive": 60, "readability": -40}, SC_CONDENSED_SANS, 165),
    "headline": ({"expressive": 45, "weight_feel": 40, "readability": -25}, None, 135),
    "display": ({"expressive": 65, "readability": -50}, SC_DISPLAY_EXPRESSIVE, 145),
    # Eras & movements
    "70s": ({"retro": 120, "warmth": 80, "sharpness": -70, "weight_feel": 65, "expressive": 85, "tech": -60, "brutal": -30}, SC_DISPLAY_EXPRESSIVE, 205),
    "1970s": ({"retro": 120, "warmth": 80, "sharpness": -70, "weight_feel": 65, "expressive": 85, "tech": -60}, SC_DISPLAY_EXPRESSIVE, 205),
    "groovy": ({"retro": 120, "warmth": 85, "sharpness": -85, "weight_feel": 75, "expressive": 105, "formality": -80, "tech": -65, "readability": -60}, SC_DISPLAY_EXPRESSIVE, 215),
    "70s retro": ({"retro": 125, "warmth": 85, "sharpness": -75, "weight_feel": 70, "expressive": 95, "tech": -60}, SC_DISPLAY_EXPRESSIVE, 225),
    "70s groovy": ({"retro": 125, "warmth": 90, "sharpness": -85, "weight_feel": 80, "expressive": 110, "formality": -80, "tech": -65}, SC_DISPLAY_EXPRESSIVE, 230),
    "retro groovy": ({"retro": 125, "warmth": 90, "sharpness": -85, "weight_feel": 80, "expressive": 110, "formality": -80}, SC_DISPLAY_EXPRESSIVE, 225),
    "psychedelic": ({"retro": 110, "expressive": 125, "sharpness": -80, "formality": -90, "readability": -95, "weight_feel": 65}, SC_DISPLAY_EXPRESSIVE, 205),
    "disco": ({"retro": 115, "expressive": 100, "formality": -60, "warmth": 45, "weight_feel": 55}, SC_DISPLAY_EXPRESSIVE, 190),
    "80s": ({"retro": 110, "tech": 65, "expressive": 75, "geometric": 50, "sharpness": 45}, None, 190),
    "90s": ({"retro": 95, "expressive": 55, "formality": -35}, None, 180),
    "y2k": ({"retro": 70, "era": 80, "tech": 90, "width": 55, "expressive": 85, "serifness": -80}, SC_DISPLAY_EXPRESSIVE, 200),
    "bauhaus": ({"geometric": 125, "serifness": -110, "contrast": -85, "retro": 55, "expressive": 35}, SC_GEOMETRIC_SANS, 205),
    "art deco": ({"geometric": 80, "luxury": 90, "retro": 95, "era": -40, "expressive": 75, "contrast": 45, "width": -30}, SC_DISPLAY_EXPRESSIVE, 210),
    "midcentury": ({"retro": 90, "geometric": 55, "warmth": 45, "serifness": -40}, None, 190),
    "mid-century": ({"retro": 90, "geometric": 55, "warmth": 45, "serifness": -40}, None, 190),
    "swiss": ({"serifness": -120, "expressive": -85, "contrast": -65, "readability": 75, "geometric": 30, "warmth": -40, "formality": 40, "tech": 35}, SC_NEO_GROTESK, 205),
    "western": ({"retro": 110, "serifness": 95, "expressive": 95, "era": -85, "weight_feel": 60, "readability": -75}, SC_SLAB_SERIF, 195),
    "horror": ({"brutal": 100, "expressive": 115, "sharpness": 75, "warmth": -90, "readability": -90}, SC_BLACKLETTER_DECOR, 195),
    "spooky": ({"expressive": 105, "warmth": -60, "readability": -80, "brutal": 65}, SC_BLACKLETTER_DECOR, 185),
    "metal": ({"brutal": 120, "sharpness": 105, "expressive": 105, "warmth": -85, "readability": -90, "weight_feel": 65}, SC_BLACKLETTER_DECOR, 195),
    "noir": ({"contrast": 65, "retro": 65, "warmth": -50, "formality": 50, "luxury": 45}, None, 180),
    "comic": ({"formality": -120, "expressive": 85, "warmth": 60, "sharpness": -50, "tech": -65}, SC_HANDWRITTEN, 190),
    "cartoon": ({"formality": -120, "expressive": 95, "weight_feel": 70, "sharpness": -75, "warmth": 75}, SC_ROUNDED_SANS, 190),
    # Brands & iconic references
    "braun": ({"serifness": -125, "expressive": -110, "tech": 45, "geometric": 45, "contrast": -85, "warmth": -35, "readability": 85, "luxury": -15, "brutal": -35, "formality": 40, "sharpness": 10, "retro": -10}, SC_NEO_GROTESK, 230),
    "dieter rams": ({"serifness": -120, "expressive": -95, "tech": 70, "geometric": 45, "contrast": -75, "readability": 75, "warmth": -30}, SC_NEO_GROTESK, 225),
    "teenage engineering": ({"serifness": -110, "tech": 105, "geometric": 65, "contrast": -80, "expressive": -25, "warmth": -20, "retro": 20, "sharpness": 35}, SC_NEO_GROTESK, 225),
    "industrial": ({"tech": 55, "serifness": -105, "luxury": -55, "contrast": -70, "warmth": -45, "sharpness": 25, "geometric": 35, "expressive": -45, "readability": 45}, SC_NEO_GROTESK, 180),
    "hardware": ({"tech": 65, "serifness": -105, "contrast": -75, "warmth": -40, "geometric": 45, "readability": 60, "expressive": -60}, SC_NEO_GROTESK, 180),
    "industrial hardware": ({"tech": 60, "serifness": -115, "contrast": -80, "warmth": -45, "geometric": 45, "expressive": -70, "luxury": -35, "readability": 65, "formality": 35}, SC_NEO_GROTESK, 220),
    "nasa": ({"tech": 100, "serifness": -105, "geometric": 60, "era": 60, "contrast": -65, "formality": 40}, SC_NEO_GROTESK, 195),
    "aesop": ({"luxury": 105, "expressive": -55, "warmth": 25, "tech": -50, "brutal": -80, "weight_feel": -35, "formality": 55}, SC_EDITORIAL_SERIF, 215),
    "skincare": ({"luxury": 95, "brutal": -95, "weight_feel": -45, "expressive": -35, "warmth": 30, "tech": -40, "contrast": 35, "formality": 35}, None, 190),
    "luxury skincare": ({"luxury": 120, "brutal": -100, "weight_feel": -50, "contrast": 60, "serifness": 55, "expressive": -35, "warmth": 20}, SC_EDITORIAL_SERIF, 225),
    "kinfolk": ({"luxury": 95, "serifness": 85, "expressive": -45, "warmth": 35, "weight_feel": -45, "brutal": -90, "tech": -70, "contrast": 55}, SC_EDITORIAL_SERIF, 215),
    "a24": ({"expressive": 35, "luxury": 55, "serifness": 45, "contrast": 55, "retro": 15, "tech": -35}, SC_EDITORIAL_SERIF, 200),
    "criterion": ({"luxury": 55, "formality": 45, "expressive": -10, "serifness": -20, "retro": 10}, None, 195),
    "vogue": ({"luxury": 125, "contrast": 120, "serifness": 115, "formality": 80, "sharpness": 55, "brutal": -75}, SC_DIDONE_SERIF, 220),
    "fashion": ({"luxury": 105, "contrast": 75, "formality": 50, "brutal": -55, "weight_feel": -25}, SC_DIDONE_SERIF, 175),
    "stripe": ({"serifness": -115, "tech": 75, "readability": 85, "expressive": -65, "retro": -80, "era": 75, "sharpness": 35, "contrast": -50, "formality": 40}, SC_NEO_GROTESK, 210),
    "linear": ({"serifness": -120, "tech": 90, "readability": 85, "expressive": -80, "retro": -90, "era": 85, "sharpness": 50, "warmth": -35, "contrast": -55}, SC_NEO_GROTESK, 215),
    "vercel": ({"serifness": -120, "tech": 95, "readability": 80, "expressive": -75, "retro": -90, "era": 85, "sharpness": 55, "warmth": -40}, SC_NEO_GROTESK, 210),
    "apple": ({"serifness": -115, "readability": 95, "expressive": -85, "retro": -75, "era": 70, "luxury": 40, "brutal": -65}, SC_NEO_GROTESK, 200),
    "fintech": ({"serifness": -105, "tech": 75, "formality": 55, "readability": 80, "expressive": -60, "retro": -80, "era": 75, "sharpness": 45, "brutal": -45}, SC_NEO_GROTESK, 200),
    "saas": ({"serifness": -110, "tech": 75, "readability": 85, "expressive": -65, "retro": -85, "era": 75, "brutal": -50}, SC_NEO_GROTESK, 190),
    "fintech saas": ({"serifness": -115, "tech": 85, "formality": 55, "readability": 85, "expressive": -65, "retro": -85, "era": 80, "sharpness": 50}, SC_NEO_GROTESK, 220),
    "sharp fintech": ({"serifness": -115, "tech": 80, "sharpness": 75, "formality": 55, "readability": 75, "expressive": -50, "retro": -85, "era": 80}, SC_NEO_GROTESK, 220),
    "startup": ({"serifness": -95, "tech": 65, "era": 70, "retro": -75, "readability": 65, "expressive": -30}, SC_GEOMETRIC_SANS, 160),
    # Industries & use cases
    "editorial": ({"serifness": 95, "contrast": 65, "luxury": 70, "tech": -65, "formality": 45, "brutal": -50, "readability": 25}, SC_EDITORIAL_SERIF, 195),
    "magazine": ({"serifness": 85, "contrast": 70, "luxury": 75, "tech": -55, "expressive": 25, "formality": 40}, SC_EDITORIAL_SERIF, 185),
    "editorial magazine": ({"serifness": 105, "contrast": 75, "luxury": 85, "tech": -65, "formality": 50, "brutal": -55, "expressive": 20}, SC_EDITORIAL_SERIF, 225),
    "newspaper": ({"serifness": 105, "formality": 75, "readability": 60, "contrast": 45, "era": -45, "tech": -55}, SC_TRANSITIONAL_SERIF, 190),
    "book": ({"serifness": 105, "readability": 85, "tech": -80, "era": -50, "expressive": -45, "warmth": 30}, SC_OLD_STYLE_SERIF, 175),
    "literary": ({"serifness": 110, "tech": -90, "readability": 60, "era": -55, "warmth": 35, "luxury": 45}, SC_OLD_STYLE_SERIF, 185),
    "poetry": ({"serifness": 105, "tech": -95, "luxury": 65, "weight_feel": -40, "warmth": 40, "brutal": -80}, SC_OLD_STYLE_SERIF, 185),
    "bakery": ({"warmth": 110, "sharpness": -65, "tech": -90, "formality": -10, "retro": 55, "brutal": -75, "serifness": 90, "expressive": 30, "weight_feel": 35, "readability": 15}, SC_EDITORIAL_SERIF, 205),
    "cozy bakery": ({"warmth": 120, "sharpness": -70, "tech": -95, "retro": 60, "brutal": -80, "serifness": 95, "expressive": 35, "weight_feel": 35, "readability": 15}, SC_EDITORIAL_SERIF, 225),
    "warm bakery": ({"warmth": 120, "sharpness": -70, "tech": -95, "retro": 55, "brutal": -80, "serifness": 95, "expressive": 35, "weight_feel": 35, "readability": 15}, SC_EDITORIAL_SERIF, 225),
    "artisan bakery": ({"warmth": 110, "tech": -90, "serifness": 65, "retro": 45, "luxury": 35, "brutal": -70}, SC_EDITORIAL_SERIF, 215),
    "coffee": ({"warmth": 90, "tech": -65, "retro": 35, "brutal": -55, "serifness": 25}, None, 170),
    "cafe": ({"warmth": 95, "tech": -70, "retro": 30, "brutal": -65, "formality": -20}, None, 170),
    "restaurant": ({"warmth": 60, "luxury": 50, "tech": -60, "serifness": 50}, None, 160),
    "menu": ({"serifness": 60, "luxury": 50, "warmth": 45, "tech": -60, "readability": 30}, None, 155),
    "wine": ({"luxury": 95, "serifness": 95, "era": -55, "contrast": 60, "tech": -80, "warmth": 35, "brutal": -75}, SC_EDITORIAL_SERIF, 185),
    "wedding": ({"luxury": 105, "contrast": 70, "warmth": 50, "tech": -95, "brutal": -95, "weight_feel": -45, "formality": 65}, SC_SCRIPT, 195),
    "legal": ({"formality": 115, "serifness": 75, "expressive": -75, "readability": 65, "brutal": -45}, SC_TRANSITIONAL_SERIF, 180),
    "bank": ({"formality": 110, "expressive": -75, "readability": 65, "brutal": -45}, None, 175),
    "corporate": ({"formality": 85, "expressive": -85, "readability": 80, "serifness": -60, "retro": -50}, SC_NEO_GROTESK, 165),
    "medical": ({"readability": 90, "warmth": -20, "expressive": -80, "serifness": -80, "tech": 45, "brutal": -65}, SC_HUMANIST_SANS, 170),
    "academic": ({"serifness": 95, "formality": 90, "readability": 70, "era": -50, "expressive": -60}, SC_TRANSITIONAL_SERIF, 180),
    "scientific": ({"tech": 70, "formality": 65, "readability": 70, "expressive": -65, "warmth": -40}, None, 170),
    "museum": ({"formality": 60, "luxury": 60, "expressive": -25, "brutal": -35}, None, 170),
    "gallery": ({"luxury": 60, "expressive": -10, "formality": 40, "brutal": -30}, None, 165),
    "architecture": ({"geometric": 55, "sharpness": 50, "expressive": -45, "serifness": -70, "formality": 45, "warmth": -30}, SC_NEO_GROTESK, 175),
    "automotive": ({"tech": 75, "era": 60, "sharpness": 55, "width": 45, "serifness": -90, "weight_feel": 35}, None, 170),
    "sports": ({"weight_feel": 80, "width": -55, "sharpness": 60, "serifness": -95, "expressive": 45, "era": 35}, SC_CONDENSED_SANS, 175),
    "fitness": ({"weight_feel": 75, "sharpness": 50, "serifness": -95, "era": 45, "width": -35}, SC_CONDENSED_SANS, 170),
    "streetwear": ({"brutal": 65, "weight_feel": 65, "expressive": 75, "era": 40, "formality": -45}, SC_BRUTALIST_EXP, 185),
    "gaming": ({"tech": 95, "expressive": 65, "sharpness": 60, "serifness": -85, "era": 55}, None, 170),
    "techno": ({"tech": 100, "brutal": 80, "sharpness": 70, "warmth": -70, "serifness": -90, "expressive": 65}, SC_BRUTALIST_EXP, 190),
    "jazz": ({"retro": 75, "warmth": 55, "expressive": 65, "tech": -55}, None, 175),
    "vinyl": ({"retro": 80, "warmth": 45, "expressive": 50}, None, 165),
    "craft": ({"warmth": 80, "tech": -80, "retro": 40, "geometric": -50}, None, 160),
    "artisan": ({"warmth": 80, "tech": -85, "luxury": 40, "retro": 40, "serifness": 45}, None, 170),
    "handmade": ({"tech": -105, "warmth": 85, "geometric": -90, "formality": -65}, SC_HANDWRITTEN, 175),
    "scandinavian": ({"expressive": -65, "warmth": 20, "serifness": -60, "brutal": -65, "readability": 55, "luxury": 30}, None, 175),
    "nordic": ({"expressive": -65, "warmth": -10, "serifness": -60, "brutal": -55, "readability": 55}, None, 170),
    "japanese": ({"expressive": -45, "brutal": -55, "luxury": 35, "weight_feel": -25}, None, 165),
    "french": ({"luxury": 80, "serifness": 65, "contrast": 55, "warmth": 30, "brutal": -60}, SC_EDITORIAL_SERIF, 170),
    "italian": ({"luxury": 85, "serifness": 65, "contrast": 65, "warmth": 25}, SC_DIDONE_SERIF, 170),
    "blocky": ({"sharpness": 70, "weight_feel": 80, "geometric": 75, "serifness": -75}, None, 165),
    "square": ({"sharpness": 70, "geometric": 85, "tech": 65, "serifness": -80}, None, 160),
    "sleek": ({"era": 80, "retro": -75, "sharpness": 45, "luxury": 45, "serifness": -65, "brutal": -55}, None, 155),
    "edgy": ({"sharpness": 80, "brutal": 75, "expressive": 70, "formality": -35}, None, 160),
    "rebellious": ({"brutal": 95, "expressive": 85, "formality": -75}, SC_BRUTALIST_EXP, 170),
    "compact": ({"width": -75, "readability": 35}, None, 150),
    "curved": ({"sharpness": -85, "warmth": 40}, None, 145),
    "inktrap": ({"tech": 65, "sharpness": 60, "expressive": 55, "era": 65, "serifness": -85}, SC_NEO_GROTESK, 195),
    "optical": ({"contrast": 55, "luxury": 50, "readability": 30}, None, 160),
    "soft serif": ({"serifness": 115, "sharpness": -65, "warmth": 85, "brutal": -75, "tech": -75}, SC_EDITORIAL_SERIF, 215),
    "warm serif": ({"serifness": 115, "warmth": 95, "tech": -80, "brutal": -70}, SC_EDITORIAL_SERIF, 215),
    "chunky serif": ({"serifness": 110, "weight_feel": 100, "warmth": 60, "expressive": 65, "retro": 55}, SC_EDITORIAL_SERIF, 215),
    "delicate serif": ({"serifness": 115, "weight_feel": -90, "luxury": 95, "contrast": 70, "brutal": -90}, SC_EDITORIAL_SERIF, 215),
    "clean mono": ({"tech": 110, "readability": 80, "expressive": -65, "contrast": -75}, SC_MONO_CODE, 215),
    "coding mono": ({"tech": 115, "readability": 85, "expressive": -65, "contrast": -75}, SC_MONO_CODE, 220),
    "retro mono": ({"tech": 105, "retro": 105, "contrast": -70}, SC_MONO_RETRO_PIXEL, 220),
    "diner": ({"retro": 105, "warmth": 75, "formality": -65, "expressive": 70}, None, 180),
    "outdoor": ({"warmth": 30, "weight_feel": 40, "luxury": -35, "serifness": -40}, None, 155),
    "music": ({"expressive": 45}, None, 125),
    "perfume": ({"luxury": 120, "contrast": 75, "weight_feel": -50, "brutal": -90, "serifness": 60}, SC_DIDONE_SERIF, 195),
    "jewelry": ({"luxury": 120, "contrast": 70, "weight_feel": -50, "brutal": -90, "serifness": 60}, SC_DIDONE_SERIF, 190),
    "cosmetics": ({"luxury": 95, "brutal": -85, "weight_feel": -35, "contrast": 45}, None, 180),
    "beauty": ({"luxury": 95, "brutal": -85, "weight_feel": -35, "warmth": 25}, None, 170),
    "spa": ({"luxury": 80, "brutal": -95, "expressive": -55, "weight_feel": -50, "warmth": 40}, None, 175),
    "wellness": ({"warmth": 60, "brutal": -85, "expressive": -40, "weight_feel": -30, "luxury": 45}, None, 165),
    "clean beauty": ({"luxury": 95, "brutal": -90, "expressive": -50, "weight_feel": -45, "warmth": 30}, None, 200),
    "futura": ({"geometric": 125, "serifness": -120, "contrast": -80}, SC_GEOMETRIC_SANS, 205),
    "helvetica": ({"serifness": -125, "expressive": -95, "contrast": -65, "readability": 80}, SC_NEO_GROTESK, 205),
    "din": ({"serifness": -120, "tech": 85, "geometric": 55, "contrast": -75, "width": -25, "expressive": -65}, SC_NEO_GROTESK, 200),
    "eurostile": ({"serifness": -120, "tech": 105, "geometric": 90, "width": 55, "era": 65, "sharpness": 45}, SC_GEOMETRIC_SANS, 200),
    "cooper black": ({"retro": 115, "warmth": 100, "sharpness": -95, "weight_feel": 115, "serifness": 75, "expressive": 85}, SC_DISPLAY_EXPRESSIVE, 215),
    "recoleta": ({"retro": 85, "warmth": 100, "sharpness": -70, "serifness": 95, "expressive": 60, "luxury": 50}, SC_EDITORIAL_SERIF, 215),
    "caslon": ({"serifness": 120, "era": -90, "formality": 70, "warmth": 35, "tech": -80}, SC_OLD_STYLE_SERIF, 205),
    "courier": ({"retro": 95, "tech": 45, "serifness": 65, "contrast": -60}, SC_MONO_RETRO_PIXEL, 200),
    "impact": ({"weight_feel": 120, "width": -105, "serifness": -110, "brutal": 65}, SC_CONDENSED_SANS, 195),
    "pastry": ({"warmth": 105, "sharpness": -60, "tech": -85, "luxury": 35, "brutal": -75, "serifness": 45}, SC_EDITORIAL_SERIF, 180),
    "patisserie": ({"warmth": 90, "luxury": 75, "tech": -85, "serifness": 70, "contrast": 45, "brutal": -80}, SC_EDITORIAL_SERIF, 195),
    "sourdough": ({"warmth": 105, "tech": -90, "retro": 45, "serifness": 55, "brutal": -60}, SC_EDITORIAL_SERIF, 185),
    "bread": ({"warmth": 100, "tech": -85, "retro": 35, "serifness": 40, "brutal": -60}, None, 165),
    "ice cream": ({"warmth": 100, "formality": -90, "sharpness": -85, "weight_feel": 55, "expressive": 75, "retro": 40}, SC_ROUNDED_SANS, 185),
    "chocolate": ({"warmth": 85, "luxury": 65, "serifness": 55, "tech": -75, "brutal": -65}, None, 170),
    "chobani": ({"warmth": 100, "serifness": 85, "sharpness": -60, "retro": 55, "expressive": 55, "tech": -70}, SC_EDITORIAL_SERIF, 200),
    "oatly": ({"formality": -80, "expressive": 90, "weight_feel": 75, "warmth": 45, "brutal": 30}, SC_DISPLAY_EXPRESSIVE, 195),
    "mailchimp": ({"warmth": 95, "serifness": 75, "sharpness": -60, "expressive": 55, "retro": 45}, SC_EDITORIAL_SERIF, 190),
    "duolingo": ({"formality": -105, "warmth": 95, "sharpness": -110, "weight_feel": 55, "serifness": -100}, SC_ROUNDED_SANS, 195),
    "notion": ({"readability": 80, "expressive": -60, "warmth": 20, "brutal": -60}, None, 175),
    "substack": ({"serifness": 85, "readability": 75, "tech": -55, "warmth": 25}, SC_EDITORIAL_SERIF, 185),
    "new yorker": ({"serifness": 65, "luxury": 65, "expressive": 45, "formality": 50, "retro": 40}, SC_EDITORIAL_SERIF, 195),
    "new york times": ({"serifness": 110, "formality": 90, "contrast": 55, "era": -55}, SC_TRANSITIONAL_SERIF, 195),
    "monocle": ({"serifness": -20, "formality": 50, "luxury": 60, "expressive": -35, "readability": 55}, None, 190),
    "cereal": ({"luxury": 95, "expressive": -55, "weight_feel": -50, "brutal": -85, "warmth": 15}, SC_EDITORIAL_SERIF, 190),
    "glossier": ({"luxury": 70, "warmth": 40, "brutal": -75, "expressive": -25, "retro": -30}, None, 185),
    "byredo": ({"luxury": 100, "expressive": -60, "serifness": -60, "warmth": -20, "brutal": -60}, None, 190),
    "le labo": ({"luxury": 65, "retro": 65, "tech": 25, "expressive": -30, "contrast": -40}, SC_MONO_RETRO_PIXEL, 195),
    "nothing": ({"tech": 105, "retro": 55, "geometric": 75, "serifness": -90, "expressive": 45}, SC_MONO_RETRO_PIXEL, 185),
    "nothing phone": ({"tech": 110, "retro": 65, "geometric": 80, "serifness": -90, "expressive": 55}, SC_MONO_RETRO_PIXEL, 210),
    "leica": ({"serifness": -100, "tech": 75, "luxury": 55, "expressive": -65, "contrast": -55, "formality": 50}, SC_NEO_GROTESK, 200),
    "sony": ({"tech": 80, "serifness": -70, "geometric": 45, "expressive": -40, "retro": 15}, SC_NEO_GROTESK, 180),
    "muji": ({"expressive": -95, "serifness": -90, "warmth": 15, "brutal": -75, "readability": 75, "luxury": -10}, SC_NEO_GROTESK, 195),
    "wes anderson": ({"geometric": 95, "retro": 65, "warmth": 40, "expressive": 25, "serifness": -65}, SC_GEOMETRIC_SANS, 200),
    "dune": ({"era": 85, "geometric": 75, "weight_feel": -45, "luxury": 55, "serifness": -75, "expressive": 55}, None, 190),
    "blade runner": ({"era": 105, "tech": 110, "sharpness": 75, "retro": 40, "warmth": -65, "width": 45}, None, 195),
    "dot matrix": ({"tech": 110, "retro": 105, "geometric": 85, "expressive": 70, "readability": -55}, SC_MONO_RETRO_PIXEL, 215),
    "dot-matrix": ({"tech": 110, "retro": 105, "geometric": 85, "expressive": 70, "readability": -55}, SC_MONO_RETRO_PIXEL, 215),
    "synth": ({"tech": 105, "retro": 50, "geometric": 60, "serifness": -90, "contrast": -60}, None, 185),
    "synthesizer": ({"tech": 105, "retro": 50, "geometric": 60, "serifness": -90, "contrast": -60}, None, 185),
    "audio gear": ({"tech": 95, "serifness": -100, "contrast": -70, "geometric": 50, "expressive": -40}, SC_NEO_GROTESK, 205),
    "german engineering": ({"serifness": -115, "tech": 90, "contrast": -70, "expressive": -75, "formality": 50, "warmth": -40}, SC_NEO_GROTESK, 215),
    "swiss precision": ({"serifness": -120, "tech": 70, "contrast": -70, "expressive": -85, "readability": 75, "warmth": -40}, SC_NEO_GROTESK, 215),
    "acid": ({"expressive": 120, "brutal": 90, "era": 50, "readability": -90}, SC_BRUTALIST_EXP, 195),
    "acid graphics": ({"expressive": 125, "brutal": 95, "era": 55, "readability": -95}, SC_BRUTALIST_EXP, 215),
    "rave": ({"expressive": 115, "brutal": 85, "tech": 65, "readability": -85}, SC_BRUTALIST_EXP, 195),
    "anti-design": ({"brutal": 120, "expressive": 115, "luxury": -90, "readability": -90}, SC_BRUTALIST_EXP, 210),
    "wonky": ({"expressive": 115, "formality": -70, "warmth": 40, "readability": -60}, SC_DISPLAY_EXPRESSIVE, 185),
    "funky": ({"expressive": 105, "retro": 85, "formality": -75, "warmth": 60, "weight_feel": 50}, SC_DISPLAY_EXPRESSIVE, 185),
    "dark academia": ({"serifness": 115, "era": -90, "formality": 75, "warmth": -15, "luxury": 60, "tech": -85}, SC_OLD_STYLE_SERIF, 205),
    "cottagecore": ({"warmth": 105, "tech": -100, "serifness": 65, "retro": 60, "brutal": -85, "sharpness": -45}, SC_OLD_STYLE_SERIF, 195),
    "vaporwave": ({"retro": 100, "tech": 75, "expressive": 85, "era": 35}, None, 190),
    "synthwave": ({"retro": 105, "tech": 90, "expressive": 85, "sharpness": 55, "serifness": -75}, None, 195),
    "cassette futurism": ({"retro": 100, "tech": 105, "geometric": 65, "serifness": -90, "contrast": -60}, SC_MONO_RETRO_PIXEL, 210),
    "retrofuturism": ({"retro": 95, "era": 75, "tech": 85, "geometric": 65, "expressive": 70}, SC_DISPLAY_EXPRESSIVE, 200),
    "good": ({}, None, 60),
    "great": ({}, None, 60),
    "general": ({}, None, 60),
    "standard": ({"expressive": -70, "readability": 60}, None, 80),
    "simple": ({"expressive": -75, "readability": 60}, None, 100),
    "design": ({}, None, 65),
    "brand": ({}, None, 75),
    "website": ({"readability": 50, "retro": -40}, None, 80),
    "app": ({"readability": 75, "serifness": -75, "retro": -55, "tech": 45}, None, 95),
    "web": ({"readability": 55, "retro": -40}, None, 80),
}


# Visual-typography descriptions for brand/cultural/domain terms so SigLIP 2
# encodes what the typography *actually looks like* rather than literal nouns.
VOCAB_PROMPT_EXPANSIONS: dict[str, str] = {
    "braun": "dieter rams braun minimalist swiss neo-grotesk akzidenz helvetica clean neutral monoline sans-serif",
    "dieter rams": "dieter rams minimalist swiss neo-grotesk univers helvetica functional neutral sans-serif",
    "teenage engineering": "minimalist swiss technical neo-grotesk and crisp monospace industrial synthesizer label sans-serif",
    "industrial hardware": "clean functional swiss neo-grotesk din technical product-label monoline sans-serif",
    "industrial design": "minimalist swiss neo-grotesk functional rational product-design sans-serif",
    "german engineering": "precise rational din and swiss neo-grotesk clean technical sans-serif",
    "swiss": "classic swiss international style helvetica akzidenz neo-grotesk neutral sans-serif",
    "swiss precision": "classic swiss international style crisp neutral monoline neo-grotesk sans-serif",
    "leica": "refined minimalist german neo-grotesk clean precision camera-label sans-serif",
    "muji": "quiet understated minimalist neutral sans-serif with calm simple proportions",
    "aesop": "quiet luxury apothecary refined classic minimalist serif and understated humanist typography",
    "kinfolk": "calm serene quiet-luxury editorial magazine delicate classic serif with airy spacing",
    "quiet luxury": "understated refined high-fashion delicate editorial serif and poised minimalist luxury",
    "luxury skincare": "refined delicate serene high-contrast editorial serif for boutique skincare and perfume",
    "skincare": "clean serene refined delicate boutique beauty and cosmetic editorial serif",
    "byredo": "stark minimalist luxury perfume clean geometric uppercase sans-serif",
    "le labo": "minimalist apothecary vintage typewriter monospace label",
    "vogue": "dramatic high-contrast didone bodoni didot haute couture fashion magazine serif",
    "old money": "prestigious classic heritage garamond baskerville aristocratic serif",
    "a24": "stylish indie cinema refined quirky editorial serif and sharp contemporary display",
    "criterion": "classic cinephile modernist film-archive clean grotesque and refined editorial",
    "wes anderson": "symmetrical retro mid-century futura geometric sans-serif",
    "stripe": "crisp modern sleek neo-grotesk and geometric sans-serif for clean fintech software ui",
    "linear": "ultra-crisp sharp modern minimalist neo-grotesk dark-mode software interface sans-serif",
    "vercel": "sharp stark minimalist modern neo-grotesk developer-platform sans-serif",
    "apple": "clean balanced neutral ultra-legible modern neo-grotesk interface sans-serif",
    "fintech": "crisp sharp trustworthy modern neo-grotesk sans-serif for financial software and banking apps",
    "saas": "clean crisp modern readable neo-grotesk and geometric sans-serif for software interfaces",
    "fintech saas": "sharp crisp modern neutral neo-grotesk sans-serif for fintech software ui",
    "sharp fintech": "sharp crisp precise modern neo-grotesk sans-serif with taut clean terminals",
    "bakery": "warm friendly soft-rounded vintage serif and plump charming artisan bread packaging serif",
    "cozy bakery": "warm cozy inviting soft plump rounded serif like cooper or old-style artisan bakery lettering",
    "warm bakery": "warm inviting soft-edged friendly editorial serif for an artisan sourdough bakery and cafe",
    "artisan bakery": "warm handcrafted classic soft serif and charming vintage bakery packaging lettering",
    "sourdough": "warm rustic artisan soft-rounded vintage serif for a neighborhood bakery",
    "pastry": "warm charming soft rounded french patisserie editorial serif",
    "patisserie": "refined warm charming french editorial serif for a boutique pastry shop",
    "chobani": "warm friendly soft rounded nostalgic 1970s-inspired plump serif",
    "mailchimp": "warm quirky friendly soft rounded chunky serif",
    "recoleta": "warm soft rounded nostalgic 1970s editorial serif with gentle curves",
    "cooper black": "heavy chunky plump soft-rounded warm 1970s retro serif display",
    "duolingo": "friendly playful cute plump rounded-terminal bold sans-serif",
    "70s": "warm nostalgic 1970s retro soft chunky rounded groovy serif and display lettering",
    "70s retro": "warm nostalgic 1970s retro groovy chunky curvy rounded display lettering",
    "70s groovy": "funky groovy 1970s psychedelic chunky curvy rounded retro display lettering",
    "groovy": "funky groovy 1970s chunky wavy rounded playful retro display lettering",
    "retro groovy": "funky groovy 1970s chunky curvy bubbly retro display lettering",
    "brutalist": "raw harsh heavy monolithic aggressive neo-brutalist stark poster display",
    "brutalist poster": "massive heavy blunt aggressive raw brutalist underground poster display lettering",
    "weird indie": "eccentric bizarre unconventional avant-garde experimental indie foundry display lettering",
    "indie experimental": "avant-garde quirky unusual experimental independent type-foundry display lettering",
    "editorial magazine": "sophisticated high-contrast contemporary editorial magazine headline serif",
    "retro pixel": "blocky 8-bit bitmap pixel-grid retro computer and arcade terminal font",
    "pixel terminal": "crisp blocky monospace 8-bit bitmap pixel retro crt computer terminal font",
    "retro terminal": "vintage monospace crt computer terminal and blocky bitmap pixel font",
    "nothing phone": "minimalist retro-futuristic dot-matrix pixel grid display typography",
    "cassette futurism": "1970s 1980s retro-futuristic analog computer monospace and technical geometric sans",
    "substack": "warm readable thoughtful contemporary editorial newsletter serif",
    "dark academia": "moody scholarly antique classic old-style garamond and caslon book serif",
    "cottagecore": "gentle warm nostalgic vintage storybook old-style serif",
    "acid graphics": "wild distorted warped spiky avant-garde rave and acid-graphics experimental display",
    "bauhaus": "strict modernist 1920s bauhaus circular monoline geometric sans-serif",
    "art deco": "glamorous 1920s art deco sleek geometric tall stylized luxury display",
    "cozy": "warm soft friendly comforting gentle rounded serif and inviting bookish lettering",
    "cozy warm": "warm cozy soft friendly inviting gentle rounded serif and charming lettering",
    "hardware": "clean crisp functional technical neo-grotesk and din sans-serif for product labels",
    "industrial": "functional sturdy rational neo-grotesk and din utilitarian sans-serif",
}


def build_vocab_list(max_terms: int = 1800) -> list[str]:
    """Return a clean, deduplicated, sorted list of 1-3 word lowercase terms, balanced across groups."""
    seen: set[str] = set()
    ordered: list[str] = []

    def norm_term(raw: str) -> str | None:
        t = re.sub(r"\s+", " ", raw.strip().lower())
        if not t or len(t) < 2 or len(t) > 36:
            return None
        if len(t.split(" ")) > 3:
            return None
        return t

    def add(raw: str) -> bool:
        t = norm_term(raw)
        if t and t not in seen:
            seen.add(t)
            ordered.append(t)
            return True
        return False

    # 1. All hand-anchored terms & prompt-expanded terms first
    for k in VOCAB_ANCHORS:
        add(k)
    for k in VOCAB_PROMPT_EXPANSIONS:
        add(k)

    # 2. All core typography terms (group 0)
    if RAW_VOCAB_GROUPS:
        for item in RAW_VOCAB_GROUPS[0].split(","):
            add(item)

    # 3. Collect remaining groups and draw in weighted round-robin so no category
    #    (compounds, eras, brands, geo, industries, moods) is starved by max_terms.
    queues: list[list[str]] = []
    for grp in RAW_VOCAB_GROUPS[1:]:
        q: list[str] = []
        local_seen: set[str] = set()
        for item in grp.split(","):
            t = norm_term(item)
            if t and t not in seen and t not in local_seen:
                local_seen.add(t)
                q.append(t)
        queues.append(q)

    # Weights matching groups 1..6: compounds, eras, brands, geo, industries, moods
    g_weights = [2, 3, 2, 1, 5, 6]
    cursors = [0] * len(queues)
    while len(ordered) < max_terms:
        progressed = False
        for gi, q in enumerate(queues):
            step = g_weights[gi] if gi < len(g_weights) else 2
            taken = 0
            while taken < step and cursors[gi] < len(q) and len(ordered) < max_terms:
                cand = q[cursors[gi]]
                cursors[gi] += 1
                if cand not in seen:
                    seen.add(cand)
                    ordered.append(cand)
                    taken += 1
                    progressed = True
        if not progressed:
            break

    return sorted(ordered[:max_terms])


# ---------------------------------------------------------------------------
# Stage 1: Fetch 1 representative font file per family
# ---------------------------------------------------------------------------

def pick_target_weight(entry: dict[str, Any]) -> int:
    weights = sorted({int(w) for w in (entry.get("weights") or [400])})
    if not weights:
        return 400
    cat = entry.get("category", "sans")
    if cat == "display":
        if 400 not in weights:
            return min(weights, key=lambda w: (abs(w - 600), -w))
        if 500 in weights:
            return 500
        return 400
    return min(weights, key=lambda w: (abs(w - 400), -w))


def pick_file_keys(files: dict[str, str], target_w: int, italic_only: bool) -> list[str]:
    upright_num = []
    italic_num = []
    for k in files:
        if k.isdigit():
            upright_num.append((int(k), k))
        elif k.endswith("i") and k[:-1].isdigit():
            italic_num.append((int(k[:-1]), k))
    upright_num.sort(key=lambda x: (abs(x[0] - target_w), -x[0]))
    italic_num.sort(key=lambda x: (abs(x[0] - target_w), -x[0]))
    out: list[str] = []
    if italic_only:
        out.extend(k for _, k in italic_num)
        if "vfi" in files:
            out.append("vfi")
        out.extend(k for _, k in upright_num)
        if "vf" in files:
            out.append("vf")
    else:
        out.extend(k for _, k in upright_num)
        if "vf" in files:
            out.append("vf")
        out.extend(k for _, k in italic_num)
        if "vfi" in files:
            out.append("vfi")
    for k in files:
        if k not in out:
            out.append(k)
    return out


def is_valid_font_bytes(data: bytes) -> bool:
    return len(data) >= 64 and data[:4] in FONT_MAGICS


def candidate_urls(entry: dict[str, Any], resolvers: dict[str, Any]) -> tuple[list[str], str | None]:
    """Return (direct_font_urls, optional_css_url)."""
    src = entry["source"]
    fid = entry["id"]
    w = pick_target_weight(entry)
    italic_only = bool(entry.get("italicOnly"))
    style = "italic" if italic_only else "normal"
    subsets = entry.get("subsets") or ["latin"]
    def_sub = entry.get("defSubset") or "latin"
    subset = "latin" if "latin" in subsets else def_sub
    is_var = bool(entry.get("variable"))
    vf = entry.get("vf") or "wght"
    axes = entry.get("axes") or (["wght"] if is_var else [])

    urls: list[str] = []
    css_url: str | None = None

    if src == "google":
        urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}@latest/{subset}-{w}-{style}.woff2")
        if is_var:
            urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}:vf@latest/{subset}-{vf}-{style}.woff2")
            if vf != "wght" and "wght" in axes:
                urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}:vf@latest/{subset}-wght-{style}.woff2")
        if not entry.get("noBunny"):
            urls.append(f"https://fonts.bunny.net/{fid}/files/{fid}-{subset}-{w}-{style}.woff2")
        if subset != def_sub:
            urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}@latest/{def_sub}-{w}-{style}.woff2")
        name_plus = urllib.parse.quote_plus(entry["name"])
        ital = 1 if italic_only else 0
        css_url = f"https://fonts.googleapis.com/css2?family={name_plus}:ital,wght@{ital},{w}&display=swap"
    elif src == "bunny":
        urls.append(f"https://fonts.bunny.net/{fid}/files/{fid}-{subset}-{w}-{style}.woff2")
        urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}@latest/{subset}-{w}-{style}.woff2")
        if is_var:
            urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}:vf@latest/{subset}-{vf}-{style}.woff2")
    elif src == "fontsource":
        urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}@latest/{subset}-{w}-{style}.woff2")
        if is_var:
            urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}:vf@latest/{subset}-{vf}-{style}.woff2")
            if vf != "wght" and "wght" in axes:
                urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}:vf@latest/{subset}-wght-{style}.woff2")
        if subset != def_sub:
            urls.append(f"https://cdn.jsdelivr.net/fontsource/fonts/{fid}@latest/{def_sub}-{w}-{style}.woff2")
    elif src == "fontshare":
        files = entry.get("files") or {}
        base = resolvers["fontshare"]["woff2Base"]
        suf = resolvers["fontshare"]["woff2Suffix"]
        for k in pick_file_keys(files, w, italic_only)[:2]:
            urls.append(f"{base}{files[k]}{suf}")
    elif src in ("velvetyne", "collletttivo", "league", "indie"):
        files = entry.get("files") or {}
        base = resolvers[src]["base"]
        for k in pick_file_keys(files, w, italic_only)[:2]:
            urls.append(f"{base}{files[k]}")
    elif src == "fontlibrary":
        css_url = f"https://fontlibrary.org/face/{urllib.parse.quote(fid, safe='-_')}"
    return urls, css_url


_FONT_FACE_RE = re.compile(r"@font-face\s*\{([^}]+)\}", re.S | re.I)
_URL_RE = re.compile(r"url\(\s*['\"]?([^'\")]+)['\"]?\s*\)", re.I)


def parse_css_font_urls(css: str, base_url: str, prefer_latin: bool = True) -> list[str]:
    """Extract ranked font file URLs from a @font-face stylesheet."""
    candidates: list[tuple[float, str]] = []
    # Split keeping preceding comment (for Google Fonts /* latin */)
    for m in _FONT_FACE_RE.finditer(css):
        block = m.group(1)
        prefix = css[max(0, m.start() - 60) : m.start()].lower()
        fam_m = re.search(r"font-family\s*:\s*['\"]?([^'\";]+)", block, re.I)
        fam = (fam_m.group(1) if fam_m else "").lower()
        st_m = re.search(r"font-style\s*:\s*([^;\s]+)", block, re.I)
        st = (st_m.group(1) if st_m else "normal").lower()
        wt_m = re.search(r"font-weight\s*:\s*([^;\s]+)", block, re.I)
        wt_raw = (wt_m.group(1) if wt_m else "400").lower()
        if wt_raw == "normal":
            wt = 400
        elif wt_raw == "bold":
            wt = 700
        elif wt_raw.isdigit():
            wt = int(wt_raw)
        else:
            wt = 400

        # Score lower = better
        score = 0.0
        if prefer_latin and "/*" in prefix:
            if "/* latin */" in prefix:
                score -= 50.0
            elif "latin-ext" in prefix:
                score -= 10.0
            else:
                score += 20.0
        if st in ("italic", "oblique") or "italic" in fam or "oblique" in fam:
            score += 40.0
        score += abs(wt - 400) / 25.0
        if any(tok in fam for tok in ("regular", "roman", "book", "normal")):
            score -= 8.0
        if any(tok in fam for tok in ("bold", "black", "heavy", "thin", "hairline", "light", "extra")):
            score += 6.0
        if any(tok in fam for tok in ("outline", "shadow", "alt", "ornament", "dingbat", "sc")):
            score += 12.0

        for um in _URL_RE.finditer(block):
            raw_u = um.group(1).strip()
            if raw_u.startswith("data:"):
                continue
            low = raw_u.lower().split("?")[0].split("#")[0]
            if low.endswith((".eot", ".svg")):
                continue
            fmt_pen = 0.0
            if low.endswith(".woff2"):
                fmt_pen = 0.0
            elif low.endswith(".woff"):
                fmt_pen = 1.0
            elif low.endswith(".ttf"):
                fmt_pen = 2.0
            elif low.endswith(".otf"):
                fmt_pen = 2.5
            else:
                fmt_pen = 3.0
            full = urllib.parse.urljoin(base_url, raw_u.replace(" ", "%20"))
            candidates.append((score + fmt_pen, full))

    candidates.sort(key=lambda x: x[0])
    seen: set[str] = set()
    out: list[str] = []
    for _, u in candidates:
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out


async def _fetch_bytes(
    client: httpx.AsyncClient,
    url: str,
    deadline: float,
    max_bytes: int = 12 * 1024 * 1024,
    retries: int = 1,
) -> bytes | None:
    for attempt in range(retries + 1):
        if time.monotonic() >= deadline:
            return None
        try:
            async with client.stream("GET", url) as resp:
                if resp.status_code == 404:
                    return None
                if resp.status_code in (429, 500, 502, 503, 504):
                    if attempt < retries:
                        await asyncio.sleep(0.6 * (attempt + 1))
                        continue
                    return None
                if resp.status_code != 200:
                    return None
                cl = resp.headers.get("content-length")
                if cl and cl.isdigit() and int(cl) > max_bytes:
                    return None
                chunks: list[bytes] = []
                total = 0
                async for ch in resp.aiter_bytes(65536):
                    total += len(ch)
                    if total > max_bytes:
                        return None
                    chunks.append(ch)
                return b"".join(chunks)
        except (httpx.HTTPError, asyncio.TimeoutError, OSError):
            if attempt < retries:
                await asyncio.sleep(0.35 * (attempt + 1))
                continue
            return None
    return None


async def _run_fetch(
    catalog: dict[str, Any],
    repo_root: Path,
    fonts_dir: Path,
    manifest_path: Path,
    cap_seconds: float,
) -> dict[str, Any]:
    fonts_dir.mkdir(parents=True, exist_ok=True)
    resolvers = catalog["resolvers"]
    entries = catalog["fonts"]
    manifest: dict[str, Any] = {}
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text())
        except Exception:
            manifest = {}

    t0 = time.monotonic()
    deadline = t0 + cap_seconds
    sem_cdn = asyncio.Semaphore(24)
    sem_fl = asyncio.Semaphore(6)
    done = 0
    ok_count = 0
    total = len(entries)
    by_src_ok: dict[str, int] = {}
    by_src_tot: dict[str, int] = {}

    limits = httpx.Limits(max_connections=40, max_keepalive_connections=32, keepalive_expiry=20.0)
    timeout = httpx.Timeout(6.0, connect=4.5)
    headers = {"User-Agent": CHROME_UA, "Accept": "*/*"}

    async with httpx.AsyncClient(limits=limits, timeout=timeout, headers=headers, follow_redirects=True) as client:

        async def fetch_one(entry: dict[str, Any]) -> None:
            nonlocal done, ok_count
            fid = entry["id"]
            src = entry["source"]
            by_src_tot[src] = by_src_tot.get(src, 0) + 1
            dest = fonts_dir / f"{fid}.bin"
            tw = pick_target_weight(entry)

            # Reuse existing valid file
            if dest.exists() and dest.stat().st_size >= 64:
                with dest.open("rb") as fh:
                    head = fh.read(4)
                if head in FONT_MAGICS:
                    manifest[fid] = {"ok": True, "source": src, "weight": tw, "bytes": dest.stat().st_size, "cached": True}
                    ok_count += 1
                    by_src_ok[src] = by_src_ok.get(src, 0) + 1
                    done += 1
                    return

            if src == "bundled":
                files = entry.get("files") or {}
                keys = pick_file_keys(files, tw, bool(entry.get("italicOnly")))
                for k in keys:
                    lp = repo_root / "web" / "public" / "fonts" / files[k]
                    if lp.exists():
                        data = lp.read_bytes()
                        if is_valid_font_bytes(data):
                            dest.write_bytes(data)
                            manifest[fid] = {"ok": True, "source": src, "weight": tw, "bytes": len(data), "url": str(lp)}
                            ok_count += 1
                            by_src_ok[src] = by_src_ok.get(src, 0) + 1
                            done += 1
                            return
                manifest[fid] = {"ok": False, "source": src, "reason": "missing_bundled"}
                done += 1
                return

            sem = sem_fl if src == "fontlibrary" else sem_cdn
            async with sem:
                if time.monotonic() >= deadline:
                    manifest[fid] = {"ok": False, "source": src, "reason": "deadline"}
                    done += 1
                    return
                urls, css_url = candidate_urls(entry, resolvers)
                saved = False
                for u in urls:
                    data = await _fetch_bytes(client, u, deadline, retries=1)
                    if data and is_valid_font_bytes(data):
                        dest.write_bytes(data)
                        manifest[fid] = {"ok": True, "source": src, "weight": tw, "bytes": len(data), "url": u}
                        saved = True
                        break
                if not saved and css_url and time.monotonic() < deadline:
                    css_bytes = await _fetch_bytes(client, css_url, deadline, max_bytes=512 * 1024, retries=1)
                    if css_bytes:
                        css_text = css_bytes.decode("utf-8", errors="replace")
                        base = "https://fontlibrary.org" if src == "fontlibrary" else css_url
                        f_urls = parse_css_font_urls(css_text, base, prefer_latin=(src != "fontlibrary"))
                        for fu in f_urls[:2]:
                            data = await _fetch_bytes(client, fu, deadline, retries=1)
                            if data and is_valid_font_bytes(data):
                                dest.write_bytes(data)
                                manifest[fid] = {"ok": True, "source": src, "weight": tw, "bytes": len(data), "url": fu}
                                saved = True
                                break
                if saved:
                    ok_count += 1
                    by_src_ok[src] = by_src_ok.get(src, 0) + 1
                else:
                    manifest[fid] = {"ok": False, "source": src, "reason": "fetch_failed"}
                done += 1
                if done % 500 == 0 or done == total:
                    elapsed = time.monotonic() - t0
                    print(f"  [fetch] {done}/{total} (ok={ok_count}) in {elapsed:.1f}s", flush=True)

        await asyncio.gather(*(fetch_one(e) for e in entries))

    manifest_path.write_text(json.dumps(manifest))
    elapsed = time.monotonic() - t0
    print(f"[fetch] Done: {ok_count}/{total} in {elapsed:.1f}s", flush=True)
    for s in sorted(by_src_tot):
        print(f"    {s:14s}: {by_src_ok.get(s, 0):4d} / {by_src_tot[s]:4d}", flush=True)
    return manifest


# ---------------------------------------------------------------------------
# Stage 2: fontTools inspection, 384x384 specimen rendering, geom8 extraction
# ---------------------------------------------------------------------------

def _load_pil_font(
    raw_bytes: bytes,
    decomp_bytes: bytes | None,
    size: int,
    fvar_axes: list[tuple[str, float, float, float]],
    target_w: int,
) -> ImageFont.FreeTypeFont:
    src = decomp_bytes if decomp_bytes is not None else raw_bytes
    font = ImageFont.truetype(io.BytesIO(src), size=max(6, int(round(size))), index=0)
    if fvar_axes:
        vals: list[float] = []
        for tag, mn, df, mx in fvar_axes:
            if tag == "wght":
                v = min(mx, max(mn, float(target_w)))
            elif tag == "wdth":
                v = min(mx, max(mn, 100.0)) if mn <= 100.0 <= mx else df
            elif tag == "opsz":
                # Moderate display-text optical size so optical serifs show crisp character
                v = min(mx, max(mn, max(df, 24.0)))
            elif tag in ("slnt", "ital"):
                v = min(mx, max(mn, 0.0))
            else:
                v = df
            vals.append(v)
        try:
            font.set_variation_by_axes(vals)
        except Exception:
            pass
    return font


def _render_glyph_crop(font: ImageFont.FreeTypeFont, ch: str, pad: int = 16) -> np.ndarray | None:
    """Render a single string/glyph to a tight grayscale ink array (0=white, 1=black)."""
    try:
        bb = font.getbbox(ch)
    except Exception:
        return None
    if not bb:
        return None
    x0, y0, x1, y1 = bb
    w = max(1, int(x1 - x0))
    h = max(1, int(y1 - y0))
    if w > 1200 or h > 1200:
        return None
    cw, ch_h = w + pad * 2, h + pad * 2
    img = Image.new("L", (cw, ch_h), 255)
    draw = ImageDraw.Draw(img)
    try:
        draw.text((pad - x0, pad - y0), ch, fill=0, font=font)
    except Exception:
        return None
    arr = (255.0 - np.asarray(img, dtype=np.float32)) / 255.0
    ys, xs = np.where(arr > 0.15)
    if len(ys) < 4:
        return None
    return arr[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]


def _norm_thumb(crop: np.ndarray, sz: int = 32) -> np.ndarray:
    im = Image.fromarray(np.clip(crop * 255.0, 0, 255).astype(np.uint8), mode="L")
    im = im.resize((sz, sz), Image.Resampling.BILINEAR)
    return (np.asarray(im, dtype=np.float32) / 255.0) > 0.35


def _iou(a: np.ndarray, b: np.ndarray) -> float:
    inter = float(np.logical_and(a, b).sum())
    union = float(np.logical_or(a, b).sum())
    return inter / union if union > 0 else 0.0


def _padded_edt_thickness(mask: np.ndarray) -> np.ndarray:
    """Exact 2*EDT stroke thickness with 0-padded border so edge-touching stems aren't doubled."""
    pm = np.pad(mask, 2, mode="constant", constant_values=False)
    edt = ndimage.distance_transform_edt(pm)[2:-2, 2:-2]
    return np.maximum(0.0, edt * 2.0 - 0.5)


def _measure_o_stems(crop: np.ndarray) -> tuple[float, float] | None:
    """Return (horiz_thickness, vert_thickness) on an O or o glyph."""
    h, w = crop.shape
    if h < 16 or w < 12:
        return None
    mask = crop > 0.45
    if mask.sum() < 16:
        return None
    edt = _padded_edt_thickness(mask)
    ym0, ym1 = int(h * 0.42), max(int(h * 0.58), int(h * 0.42) + 1)
    xm = w // 2
    v_left = float(edt[ym0:ym1, :xm].max()) if xm > 1 else 0.0
    v_right = float(edt[ym0:ym1, xm:].max()) if w - xm > 1 else 0.0
    xm0, xm1 = int(w * 0.42), max(int(w * 0.58), int(w * 0.42) + 1)
    ym = h // 2
    h_top = float(edt[:ym, xm0:xm1].max()) if ym > 1 else 0.0
    h_bot = float(edt[ym:, xm0:xm1].max()) if h - ym > 1 else 0.0
    # Subpixel grayscale run-sum for thin hairlines (< 4.5 px)
    if h_top < 4.5 and ym > 2:
        h_top = float(np.median(crop[:ym, xm0:xm1].sum(axis=0)))
    if h_bot < 4.5 and h - ym > 2:
        h_bot = float(np.median(crop[ym:, xm0:xm1].sum(axis=0)))
    if v_left < 4.5 and xm > 2:
        v_left = float(np.median(crop[ym0:ym1, :xm].sum(axis=1)))
    if v_right < 4.5 and w - xm > 2:
        v_right = float(np.median(crop[ym0:ym1, xm:].sum(axis=1)))
    vs = [x for x in (v_left, v_right) if x > 0.2]
    hs = [x for x in (h_top, h_bot) if x > 0.2]
    if not vs or not hs:
        return None
    return float(np.median(hs)), float(np.median(vs))


def _measure_h_stems(crop: np.ndarray) -> tuple[float, float] | None:
    """Return (crossbar_thickness, vertical_stem_thickness) on H."""
    h, w = crop.shape
    if h < 20 or w < 14:
        return None
    mask = crop > 0.45
    edt = _padded_edt_thickness(mask)
    xm = w // 2
    v_vals = []
    for a, b in ((0.22, 0.34), (0.66, 0.78)):
        y0, y1 = int(h * a), max(int(h * b), int(h * a) + 1)
        vl = float(edt[y0:y1, :xm].max())
        vr = float(edt[y0:y1, xm:].max())
        if vl < 4.5:
            vl = float(np.median(crop[y0:y1, :xm].sum(axis=1)))
        if vr < 4.5:
            vr = float(np.median(crop[y0:y1, xm:].sum(axis=1)))
        if vl > 0.3:
            v_vals.append(vl)
        if vr > 0.3:
            v_vals.append(vr)
    x0, x1 = int(w * 0.44), max(int(w * 0.56), int(w * 0.44) + 1)
    y0, y1 = int(h * 0.28), int(h * 0.72)
    bar = float(edt[y0:y1, x0:x1].max())
    if bar < 4.5:
        bar = float(np.median(crop[y0:y1, x0:x1].sum(axis=0)))
    if not v_vals or bar <= 0.15:
        return None
    return bar, float(np.median(v_vals))


def _measure_serif_and_caps(
    crop_H: np.ndarray | None,
    crop_I: np.ndarray | None,
    crop_n: np.ndarray | None,
) -> tuple[float, float, float]:
    """Return (serif_energy 0..1, slab_score 0..1, cap_roundness 0..1)."""
    f_h_val: float | None = None
    f_n_val: float | None = None
    f_i_val: float | None = None
    slab_vals: list[float] = []
    round_vals: list[float] = []

    def row_ink(c: np.ndarray) -> np.ndarray:
        return c.sum(axis=1)

    def _cap_taper(ri: np.ndarray, mid: float, stem_w: float, from_top: bool) -> float | None:
        h = len(ri)
        k = max(2, int(min(h * 0.045, stem_w * 0.32)))
        if k + 3 >= h // 2:
            return None
        seg = ri[:k] if from_top else ri[-k:]
        tip = float(ri[0] if from_top else ri[-1]) / mid
        shoulder = float(ri[k + 1] if from_top else ri[-(k + 2)]) / mid
        if shoulder < 0.72 or tip < 0.10:
            return None
        taper = max(0.0, 1.0 - float(seg.mean()) / mid)
        return float(min(1.0, max(0.0, (taper - 0.10) / 0.32)))

    if crop_H is not None and crop_H.shape[0] >= 24 and crop_H.shape[1] >= 12:
        h = crop_H.shape[0]
        ri = row_ink(crop_H)
        mid_rows = np.concatenate([ri[int(h * 0.24) : int(h * 0.36)], ri[int(h * 0.64) : int(h * 0.76)]])
        mid = float(np.median(mid_rows)) if len(mid_rows) else 0.0
        if mid > 2.0:
            top_band = ri[: max(2, int(h * 0.13))]
            bot_band = ri[min(h - 2, int(h * 0.87)) :]
            f_top = max(0.0, (float(np.max(top_band)) - mid) / mid)
            f_bot = max(0.0, (float(np.max(bot_band)) - mid) / mid)
            f_h_val = 0.5 * (f_top + f_bot)
            stem_w = max(2.0, mid * 0.5)
            thresh = mid * 1.28
            if f_h_val > 0.30:
                top_thick = float((top_band > thresh).sum())
                bot_thick = float((bot_band > thresh).sum())
                slab_vals.append(min(1.0, (0.5 * (top_thick + bot_thick)) / (stem_w * 0.85)))
            if f_top < 0.08 and f_bot < 0.08 and h >= 40:
                for side in (True, False):
                    tv = _cap_taper(ri, mid, stem_w, side)
                    if tv is not None:
                        round_vals.append(tv)

    if crop_n is not None and crop_n.shape[0] >= 20 and crop_n.shape[1] >= 10:
        h = crop_n.shape[0]
        ri = row_ink(crop_n)
        mid_rows = ri[int(h * 0.52) : int(h * 0.72)]
        mid = float(np.median(mid_rows)) if len(mid_rows) else 0.0
        if mid > 2.0:
            bot_band = ri[min(h - 2, int(h * 0.84)) :]
            f_bot = max(0.0, (float(np.max(bot_band)) - mid) / mid)
            f_n_val = f_bot
            stem_w = max(2.0, mid * 0.5)
            if f_bot > 0.30:
                bot_thick = float((bot_band > mid * 1.28).sum())
                slab_vals.append(min(1.0, bot_thick / (stem_w * 0.85)))
            if f_bot < 0.08 and h >= 32:
                tv = _cap_taper(ri, mid, stem_w, False)
                if tv is not None:
                    round_vals.append(tv)

    if crop_I is not None and crop_I.shape[0] >= 24:
        h = crop_I.shape[0]
        ri = row_ink(crop_I)
        mid_rows = ri[int(h * 0.35) : int(h * 0.65)]
        mid = float(np.median(mid_rows)) if len(mid_rows) else 0.0
        if mid > 1.0:
            top_band = ri[: max(2, int(h * 0.13))]
            bot_band = ri[min(h - 2, int(h * 0.87)) :]
            f_i_val = 0.5 * (max(0.0, (float(top_band.max()) - mid) / mid) + max(0.0, (float(bot_band.max()) - mid) / mid))
            if f_i_val < 0.08 and h >= 40:
                for side in (True, False):
                    tv = _cap_taper(ri, mid, mid, side)
                    if tv is not None:
                        round_vals.append(tv)

    # Damp barred-I sans/mono (e.g. IBM Plex Sans, JetBrains Mono) where H and n have no serifs
    if f_i_val is not None and (f_h_val is not None and f_h_val < 0.12) and (f_n_val is None or f_n_val < 0.12):
        f_i_val *= 0.18

    flares: list[tuple[float, float]] = []
    if f_h_val is not None:
        flares.append((0.45, min(f_h_val, 1.8)))
    if f_n_val is not None:
        flares.append((0.35, min(f_n_val, 1.8)))
    if f_i_val is not None:
        flares.append((0.20, min(f_i_val, 1.8)))
    if not flares:
        return 0.0, 0.0, 0.0
    wsum = sum(w for w, _ in flares)
    raw_flare = sum(w * f for w, f in flares) / wsum
    serif_energy = float(np.clip((raw_flare - 0.05) / 0.95, 0.0, 1.0))
    slab_score = float(np.mean(slab_vals)) if slab_vals else 0.0
    cap_round = float(np.mean(round_vals)) if round_vals else 0.0
    return serif_energy, slab_score, cap_round

def _measure_slant(crop_I: np.ndarray | None, crop_l: np.ndarray | None, crop_H: np.ndarray | None) -> float:
    """Estimate dx/(-dy) slant (>0 means leaning right like standard italic)."""
    slopes: list[float] = []
    for c in (crop_I, crop_l, crop_H):
        if c is None or c.shape[0] < 24:
            continue
        h, w = c.shape
        y0, y1 = int(h * 0.22), int(h * 0.78)
        sub = c[y0:y1, :]
        rs = sub.sum(axis=1)
        valid = rs > max(1.0, 0.3 * float(np.median(rs)))
        if valid.sum() < 8:
            continue
        xs = np.arange(w, dtype=np.float32)
        cx = (sub[valid] @ xs) / rs[valid]
        ys = np.arange(y0, y1, dtype=np.float32)[valid]
        # Positive slant: as y decreases (going up), cx increases -> -dcx/dy
        ym = ys - ys.mean()
        denom = float((ym * ym).sum())
        if denom > 1.0:
            slope = -float((ym * (cx - cx.mean())).sum()) / denom
            if abs(slope) < 0.8:
                slopes.append(slope)
    if not slopes:
        return 0.0
    return float(np.median(slopes))


def _measure_roundness(crops: list[np.ndarray | None]) -> tuple[float, float]:
    """Return (roundness 0..1 on O/o/e, o_circularity 0..1 on O/o)."""
    scores: list[float] = []
    circs: list[float] = []
    for idx, c in enumerate(crops):
        if c is None or c.shape[0] < 16 or c.shape[1] < 12:
            continue
        h, w = c.shape
        if idx < 2:
            circs.append(min(w, h) / max(w, h))
        p = np.pad(c, 2, mode="constant", constant_values=0.0)
        gx = ndimage.sobel(p, axis=1)
        gy = ndimage.sobel(p, axis=0)
        mag = np.hypot(gx, gy)
        m = mag > (0.25 * float(mag.max()) if mag.max() > 0 else 1.0)
        if m.sum() < 20:
            continue
        ang = np.arctan2(np.abs(gy[m]), np.abs(gx[m]))
        rad10 = math.radians(10.0)
        curved_frac = float(((ang > rad10) & (ang < (math.pi / 2 - rad10))).mean())
        hist, _ = np.histogram(ang, bins=8, range=(0.0, math.pi / 2), weights=mag[m])
        hp = hist / max(float(hist.sum()), 1e-8)
        hp = hp[hp > 1e-8]
        ent = float(-(hp * np.log(hp)).sum() / math.log(8.0))
        filled = ndimage.binary_fill_holes(c > 0.4)
        fill_ratio = float(filled.mean())
        if idx < 2:
            box_pen = float(np.clip(1.0 - max(0.0, fill_ratio - 0.80) / 0.15, 0.0, 1.0))
            sc = 0.35 * np.clip(curved_frac / 0.78, 0.0, 1.0) + 0.35 * np.clip((ent - 0.45) / 0.50, 0.0, 1.0) + 0.30 * box_pen
        else:
            sc = 0.50 * np.clip(curved_frac / 0.70, 0.0, 1.0) + 0.50 * np.clip((ent - 0.45) / 0.50, 0.0, 1.0)
        scores.append(float(sc))
    return (float(np.mean(scores)) if scores else 0.5, float(np.mean(circs)) if circs else 0.7)

def _measure_hv_edge_ratio(arr_ink: np.ndarray) -> float:
    """Sobel axis-aligned vs diagonal edge ratio in [0, 1]."""
    p = np.pad(arr_ink, 2, mode="constant", constant_values=0.0)
    gx = np.abs(ndimage.sobel(p, axis=1))
    gy = np.abs(ndimage.sobel(p, axis=0))
    s = gx + gy
    mx = float(s.max())
    if mx <= 1e-5:
        return 0.5
    m = s > 0.18 * mx
    if m.sum() < 20:
        return 0.5
    # |gx - gy| / (gx + gy): 1.0 for pure H/V, 0.0 for pure 45-deg diagonal
    diff = np.abs(gx[m] - gy[m])
    return float(np.clip(diff.sum() / (s[m].sum() + 1e-8), 0.0, 1.0))


def _check_glyf_pixel(tt: TTFont, cmap: dict[int, str]) -> float:
    """Return fraction of outline segments that are strictly orthogonal with 0 off-curve pts."""
    if "glyf" not in tt:
        return 0.0
    try:
        glyf = tt["glyf"]
        total_pts = 0
        off_curve = 0
        total_segs = 0
        ortho_segs = 0
        for ch in ("O", "S", "e", "a", "g", "R"):
            gn = cmap.get(ord(ch))
            if not gn or gn not in glyf:
                continue
            g = glyf[gn]
            if g.isComposite() or g.numberOfContours <= 0:
                continue
            coords, end_pts, flags = g.getCoordinates(glyf)
            total_pts += len(flags)
            off_curve += sum(1 for fl in flags if not (fl & 1))
            start = 0
            for ep in end_pts:
                cnt = ep - start + 1
                if cnt >= 3:
                    for i in range(cnt):
                        x0, y0 = coords[start + i]
                        x1, y1 = coords[start + (i + 1) % cnt]
                        if x0 == x1 and y0 == y1:
                            continue
                        total_segs += 1
                        if abs(x0 - x1) <= 1 or abs(y0 - y1) <= 1:
                            ortho_segs += 1
                start = ep + 1
        if total_pts < 40 or total_segs < 30:
            return 0.0
        if off_curve / total_pts > 0.02:
            return 0.0
        return ortho_segs / total_segs
    except Exception:
        return 0.0


def _check_stencil(crops: list[np.ndarray | None]) -> float:
    """Fraction of normally-single-component closed-counter glyphs (O, B, D, P, R) split into >=2 pieces."""
    hits = 0
    tot = 0
    for c in crops:
        if c is None or c.shape[0] < 20 or c.shape[1] < 12:
            continue
        tot += 1
        mask = c > 0.25
        lbl, n = ndimage.label(mask)
        if n >= 2:
            sizes = np.bincount(lbl.ravel())[1:]
            big = int((sizes >= max(16, 0.08 * mask.sum())).sum())
            if 2 <= big <= 4:
                hits += 1
    return hits / tot if tot >= 3 else 0.0


def _render_one_worker(args: tuple[dict[str, Any], str, str, int]) -> tuple[str, dict[str, Any]]:
    entry, font_path_s, spec_path_s, target_w = args
    fid = entry["id"]
    font_path = Path(font_path_s)
    spec_path = Path(spec_path_s)
    meta: dict[str, Any] = {"ok": False, "id": fid, "target_w": target_w}

    if not font_path.exists():
        meta["reason"] = "missing_file"
        return fid, meta

    try:
        raw_bytes = font_path.read_bytes()
        if not is_valid_font_bytes(raw_bytes):
            meta["reason"] = "bad_magic"
            return fid, meta

        tt = TTFont(io.BytesIO(raw_bytes), fontNumber=0, lazy=True)
        try:
            upem = int(tt["head"].unitsPerEm) if "head" in tt else 1000
            upem = max(64, upem)

            # OS/2
            os2_x = os2_cap = 0
            os2_width = 5
            os2_weight = target_w
            os2_fs = 0
            panose = [0] * 10
            if "OS/2" in tt:
                os2 = tt["OS/2"]
                os2_x = int(getattr(os2, "sxHeight", 0) or 0)
                os2_cap = int(getattr(os2, "sCapHeight", 0) or 0)
                os2_width = int(getattr(os2, "usWidthClass", 5) or 5)
                os2_weight = int(getattr(os2, "usWeightClass", target_w) or target_w)
                os2_fs = int(getattr(os2, "fsSelection", 0) or 0)
                p = getattr(os2, "panose", None)
                if p is not None:
                    panose = [
                        int(getattr(p, k, 0) or 0)
                        for k in (
                            "bFamilyType", "bSerifStyle", "bWeight", "bProportion",
                            "bContrast", "bStrokeVariation", "bArmStyle", "bLetterform",
                            "bMidline", "bXHeight",
                        )
                    ]

            # post
            italic_angle = 0.0
            is_fixed_pitch = False
            if "post" in tt:
                post = tt["post"]
                italic_angle = float(getattr(post, "italicAngle", 0.0) or 0.0)
                is_fixed_pitch = bool(getattr(post, "isFixedPitch", 0))

            # fvar
            fvar_axes: list[tuple[str, float, float, float]] = []
            if "fvar" in tt:
                for ax in tt["fvar"].axes:
                    fvar_axes.append((str(ax.axisTag), float(ax.minValue), float(ax.defaultValue), float(ax.maxValue)))

            # GSUB
            gsub_tags: set[str] = set()
            if "GSUB" in tt:
                try:
                    fl = tt["GSUB"].table.FeatureList
                    if fl and fl.FeatureRecord:
                        for rec in fl.FeatureRecord:
                            gsub_tags.add(str(rec.FeatureTag))
                except Exception:
                    pass

            has_kern = ("GPOS" in tt) or ("kern" in tt)
            glyph_count = len(tt.getGlyphOrder())
            has_color = any(t in tt for t in ("COLR", "CBDT", "sbix", "SVG "))

            # cmap
            cmap = tt.getBestCmap() or {}
            # Filter out mappings to .notdef
            upper_present = [c for c in range(65, 91) if cmap.get(c) and cmap[c] != ".notdef"]
            lower_present = [c for c in range(97, 123) if cmap.get(c) and cmap[c] != ".notdef"]
            digit_present = [c for c in range(48, 58) if cmap.get(c) and cmap[c] != ".notdef"]
            n_upper = len(upper_present)
            n_lower = len(lower_present)
            n_digit = len(digit_present)

            same_case_glyph = sum(
                1 for i in range(26)
                if cmap.get(65 + i) and cmap.get(97 + i) and cmap[65 + i] == cmap[97 + i]
            )
            cmap_cyr = sum(1 for cp in range(0x0410, 0x0450) if cp in cmap and cmap[cp] != ".notdef") >= 48
            cmap_cjk = sum(
                1 for cp in cmap
                if (0x4E00 <= cp <= 0x9FFF or 0x3040 <= cp <= 0x30FF or 0xAC00 <= cp <= 0xD7AF)
            ) >= 50

            # Measure monospace via hmtx advance widths
            is_mono_measured = False
            if "hmtx" in tt and n_upper >= 20:
                try:
                    hmtx = tt["hmtx"].metrics
                    probe_chars = "ilmwIMWHno" if n_lower >= 20 else "ILMWHO"
                    advs = [hmtx[cmap[ord(c)]][0] for c in probe_chars if ord(c) in cmap and cmap[ord(c)] in hmtx]
                    if len(advs) >= 5 and min(advs) > 0:
                        if (max(advs) - min(advs)) / max(advs) <= 0.015:
                            is_mono_measured = True
                except Exception:
                    pass

            glyf_ortho = _check_glyf_pixel(tt, cmap)

            # Check if Pillow can open raw_bytes directly; else decompress woff/woff2
            decomp_bytes: bytes | None = None
            try:
                _ = ImageFont.truetype(io.BytesIO(raw_bytes), size=32, index=0)
            except Exception:
                tt_full = TTFont(io.BytesIO(raw_bytes), fontNumber=0)
                tt_full.flavor = None
                buf = io.BytesIO()
                tt_full.save(buf)
                tt_full.close()
                decomp_bytes = buf.getvalue()
                _ = ImageFont.truetype(io.BytesIO(decomp_bytes), size=32, index=0)
        finally:
            tt.close()

        meta.update({
            "upem": upem,
            "os2_x_ratio": (os2_x / os2_cap) if (os2_x > 0 and os2_cap > 0) else None,
            "os2_width": os2_width,
            "os2_weight": os2_weight,
            "os2_fs": os2_fs,
            "panose": panose,
            "italic_angle": italic_angle,
            "is_fixed_pitch": is_fixed_pitch,
            "is_mono_measured": is_mono_measured,
            "fvar_tags": [a[0] for a in fvar_axes],
            "has_tnum": "tnum" in gsub_tags,
            "has_liga": ("liga" in gsub_tags) or ("clig" in gsub_tags) or ("calt" in gsub_tags and entry.get("category") == "mono"),
            "has_ss01": "ss01" in gsub_tags,
            "has_kern": has_kern,
            "has_color": has_color,
            "glyph_count": glyph_count,
            "n_upper": n_upper,
            "n_lower": n_lower,
            "n_digit": n_digit,
            "same_case_glyph": same_case_glyph,
            "cmap_cyr": cmap_cyr,
            "cmap_cjk": cmap_cjk,
            "glyf_ortho": round(glyf_ortho, 4),
        })

        missing_lower = n_upper >= 24 and n_lower < 10
        if n_upper < 24 and (n_upper + n_lower) < 40:
            meta["reason"] = "missing_ascii"
            return fid, meta

        # Probe font at reference size 120 to get cap height
        f_ref = _load_pil_font(raw_bytes, decomp_bytes, 120, fvar_axes, target_w)
        crop_H_ref = _render_glyph_crop(f_ref, "H")
        if (crop_H_ref is None or crop_H_ref.shape[0] < 8) and decomp_bytes is None:
            try:
                tt_full = TTFont(io.BytesIO(raw_bytes), fontNumber=0)
                tt_full.flavor = None
                buf = io.BytesIO()
                tt_full.save(buf)
                tt_full.close()
                decomp_bytes = buf.getvalue()
                f_ref = _load_pil_font(raw_bytes, decomp_bytes, 120, fvar_axes, target_w)
                crop_H_ref = _render_glyph_crop(f_ref, "H")
            except Exception:
                pass
        if crop_H_ref is None or crop_H_ref.shape[0] < 8:
            meta["reason"] = "blank_H"
            return fid, meta
        cap_ref = float(crop_H_ref.shape[0])
        # Scale so cap height is ~110 px for crisp geom8 measurement
        g_size = int(np.clip(round(120.0 * 110.0 / cap_ref), 24, 260))
        f_g = _load_pil_font(raw_bytes, decomp_bytes, g_size, fvar_axes, target_w)

        probe_set = ["A", "B", "D", "E", "G", "H", "I", "N", "O", "P", "R", "S"]
        if not missing_lower:
            probe_set += ["a", "e", "g", "l", "n", "o", "r", "x"]
        crops: dict[str, np.ndarray | None] = {ch: _render_glyph_crop(f_g, ch) for ch in probe_set}

        # Blank / tofu detection
        distinct_keys = ["A", "H", "O", "R", "S", "B", "E"] if missing_lower else ["A", "H", "O", "R", "S", "e", "g", "n"]
        present_crops = [(k, crops[k]) for k in distinct_keys if crops.get(k) is not None]
        if len(present_crops) < len(distinct_keys) - 1:
            meta["reason"] = "blank_glyphs"
            return fid, meta

        gthumbs = []
        for k, c in present_crops:
            if c is None:
                continue
            im_t = Image.fromarray(np.clip(c * 255.0, 0, 255).astype(np.uint8), mode="L").resize((32, 32), Image.Resampling.BILINEAR)
            gthumbs.append((k, np.asarray(im_t, dtype=np.float32) / 255.0, c.shape[1] / max(1.0, float(c.shape[0]))))
        ident_pairs = 0
        for i in range(len(gthumbs)):
            for j in range(i + 1, len(gthumbs)):
                ar_ratio = min(gthumbs[i][2], gthumbs[j][2]) / max(gthumbs[i][2], gthumbs[j][2], 1e-4)
                if ar_ratio > 0.96 and float(np.abs(gthumbs[i][1] - gthumbs[j][1]).mean()) < 0.018:
                    ident_pairs += 1
        if ident_pairs >= 4:
            meta["reason"] = "tofu_identical"
            return fid, meta

        # Detect all-caps (missing a-z, same glyph mapping, or visually identical uppercase/lowercase)
        is_all_caps = missing_lower or (same_case_glyph >= 20)
        if not is_all_caps and not missing_lower:
            case_matches = 0
            case_tot = 0
            for lc, uc in (("a", "A"), ("e", "E"), ("g", "G"), ("r", "R"), ("n", "N")):
                cl, cu = crops.get(lc), crops.get(uc)
                if cl is not None and cu is not None:
                    case_tot += 1
                    if _iou(_norm_thumb(cl, 32), _norm_thumb(cu, 32)) > 0.88:
                        case_matches += 1
            if case_tot >= 4 and case_matches >= 4:
                is_all_caps = True
        meta["is_all_caps"] = is_all_caps

        # --- Compute geom8 ---
        cH = crops.get("H")
        cap_h = float(cH.shape[0]) if cH is not None else cap_ref
        cap_h = max(10.0, cap_h)

        # 0: x_height_ratio
        cx = crops.get("x")
        if cx is not None and not missing_lower:
            xr_raster = float(cx.shape[0]) / cap_h
        else:
            xr_raster = 0.95
        os2_xr = meta["os2_x_ratio"]
        if os2_xr is not None and 0.25 <= os2_xr <= 1.05 and abs(os2_xr - xr_raster) < 0.08:
            x_height_ratio = 0.5 * os2_xr + 0.5 * xr_raster
        else:
            x_height_ratio = xr_raster

        # 1: stroke_contrast = 1 - min_stem / max_stem
        thin_list: list[float] = []
        thick_list: list[float] = []
        for ch in ("O", "o"):
            cc = crops.get(ch)
            if cc is not None:
                res = _measure_o_stems(cc)
                if res is not None:
                    thin_list.append(min(res[0], res[1]))
                    thick_list.append(max(res[0], res[1]))
        if cH is not None:
            res_h = _measure_h_stems(cH)
            if res_h is not None:
                thin_list.append(min(res_h[0], res_h[1]))
                thick_list.append(max(res_h[0], res_h[1]))
        if thin_list and thick_list:
            min_s = float(np.median(thin_list))
            max_s = float(np.median(thick_list))
            stroke_contrast = float(np.clip(1.0 - min_s / max(max_s, 1e-4), 0.0, 0.95))
        else:
            stroke_contrast = 0.15

        # 2: avg_aspect = glyph_w / cap_h
        asp_chars = ["H", "O", "R", "S", "E", "N", "A", "B"] if missing_lower else ["H", "O", "R", "S", "n", "o", "e", "a"]
        asps = [float(crops[ch].shape[1]) / cap_h for ch in asp_chars if crops.get(ch) is not None]
        avg_aspect = float(np.mean(asps)) if asps else 0.60

        # 3: ink_density (tight bbox of "Hamburgefonstiv" at moderate size)
        word = "HAMBURGEFONSTIV" if missing_lower else "Hamburgefonstiv"
        f_w = _load_pil_font(raw_bytes, decomp_bytes, max(16, g_size // 2), fvar_axes, target_w)
        crop_word = _render_glyph_crop(f_w, word, pad=8)
        if crop_word is not None:
            ink_density = float(crop_word.mean())
            hv_edge_ratio = _measure_hv_edge_ratio(crop_word)
        else:
            ink_density = float(np.mean([crops[ch].mean() for ch in asp_chars if crops.get(ch) is not None]))
            hv_edge_ratio = 0.6

        # 4: serif_energy (+ slab_score, cap_roundness)
        serif_energy, slab_score, cap_roundness = _measure_serif_and_caps(
            crops.get("H"), crops.get("I"), None if missing_lower else crops.get("n")
        )

        # 5: slant
        slant = _measure_slant(crops.get("I"), None if missing_lower else crops.get("l"), crops.get("H"))
        if abs(slant) < 0.015 and abs(italic_angle) > 2.0:
            slant = float(np.clip(-math.tan(math.radians(italic_angle)), -0.3, 0.4))

        # 6: roundness (on O, o, e)
        roundness, o_circ = _measure_roundness([crops.get("O"), crops.get("o"), crops.get("e")])

        # Stencil & pixel checks
        stencil_score = _check_stencil([crops.get("O"), crops.get("B"), crops.get("D"), crops.get("P"), crops.get("R")])
        # Note: for O in pixel font, hv_edge_ratio is very high too
        o_hv = _measure_hv_edge_ratio(crops["O"]) if crops.get("O") is not None else 0.5

        geom8_raw = [
            round(x_height_ratio, 4),
            round(stroke_contrast, 4),
            round(avg_aspect, 4),
            round(ink_density, 4),
            round(serif_energy, 4),
            round(slant, 4),
            round(roundness, 4),
            round(hv_edge_ratio, 4),
        ]
        geom8_u8 = [
            map_range_u8(x_height_ratio, 0.30, 0.95),
            map_range_u8(stroke_contrast, 0.0, 0.90),
            map_range_u8(avg_aspect, 0.25, 1.30),
            map_range_u8(ink_density, 0.05, 0.60),
            map_range_u8(serif_energy, 0.0, 1.0),
            map_range_u8(slant, -0.30, 0.40),
            map_range_u8(roundness, 0.0, 1.0),
            map_range_u8(hv_edge_ratio, 0.0, 1.0),
        ]
        # Ensure exact 0 slant maps cleanly near 110
        if abs(slant) < 0.008:
            geom8_u8[5] = 110

        # --- Render crisp 384x384 neutral specimen ---
        line1 = "AG RK ES" if missing_lower else "Ag Rk eS"
        line2 = "HAMBURGEFONSTIV" if missing_lower else "Hamburgefonstiv"
        line3 = "0123456789 &?!" if n_digit >= 8 else ("MNOPQRSTUV" if missing_lower else "mnopqrstuv")

        max_w = SPECIMEN_SIZE - 40  # 344 px usable width (20 px margin each side)

        def fit_size(text: str, target_cap: float, max_h: float, max_px: int = 160) -> tuple[ImageFont.FreeTypeFont, np.ndarray | None]:
            sz = int(np.clip(round(120.0 * target_cap / cap_ref), 12, max_px))
            for _ in range(4):
                fn = _load_pil_font(raw_bytes, decomp_bytes, sz, fvar_axes, target_w)
                try:
                    bb = fn.getbbox(text)
                except Exception:
                    bb = None
                if not bb:
                    break
                bw = max(1, bb[2] - bb[0])
                bh = max(1, bb[3] - bb[1])
                scale = min(max_w / bw, max_h / bh, 1.0)
                if scale >= 0.96:
                    break
                new_sz = max(10, int(math.floor(sz * scale * 0.97)))
                if new_sz >= sz:
                    break
                sz = new_sz
            fn = _load_pil_font(raw_bytes, decomp_bytes, sz, fvar_axes, target_w)
            cr = _render_glyph_crop(fn, text, pad=10)
            # If rendered ink still exceeds max_w/max_h (e.g. overhanging swashes), downscale cleanly
            if cr is not None and (cr.shape[1] > max_w or cr.shape[0] > max_h):
                sc = min(max_w / cr.shape[1], max_h / cr.shape[0])
                nw = max(1, int(round(cr.shape[1] * sc)))
                nh = max(1, int(round(cr.shape[0] * sc)))
                im_c = Image.fromarray(np.clip(cr * 255.0, 0, 255).astype(np.uint8), mode="L")
                im_c = im_c.resize((nw, nh), Image.Resampling.LANCZOS)
                cr = np.asarray(im_c, dtype=np.float32) / 255.0
            return fn, cr

        _, cr1 = fit_size(line1, target_cap=68.0, max_h=124.0, max_px=165)
        fn2, cr2 = fit_size(line2, target_cap=36.0, max_h=78.0, max_px=96)
        # Match line 3 cap height to line 2 (shrink only if wider)
        l2_cap = 36.0 * (fn2.size / max(1.0, 120.0 * 36.0 / cap_ref))
        _, cr3 = fit_size(line3, target_cap=max(18.0, min(36.0, l2_cap)), max_h=72.0, max_px=96)

        if cr1 is None or cr2 is None:
            meta["reason"] = "blank_specimen"
            return fid, meta

        canvas = np.zeros((SPECIMEN_SIZE, SPECIMEN_SIZE), dtype=np.float32)
        bands = [(cr1, 102), (cr2, 224), (cr3, 308)]
        for cr, cy in bands:
            if cr is None:
                continue
            rh, rw = cr.shape
            y0 = int(np.clip(cy - rh // 2, 10, SPECIMEN_SIZE - 10 - rh))
            x0 = int(np.clip((SPECIMEN_SIZE - rw) // 2, 10, SPECIMEN_SIZE - 10 - rw))
            canvas[y0 : y0 + rh, x0 : x0 + rw] = np.maximum(canvas[y0 : y0 + rh, x0 : x0 + rw], cr)

        spec_ink = float(canvas.mean())
        if spec_ink < 0.006 or spec_ink > 0.72:
            meta["reason"] = f"bad_ink_{spec_ink:.4f}"
            return fid, meta

        # Save crisp black-on-white grayscale PNG
        out_u8 = np.clip(np.round((1.0 - canvas) * 255.0), 0, 255).astype(np.uint8)
        Image.fromarray(out_u8, mode="L").save(spec_path, format="PNG", compress_level=1)

        meta.update({
            "ok": True,
            "geom8_raw": geom8_raw,
            "geom8_u8": geom8_u8,
            "slab_score": round(slab_score, 4),
            "cap_roundness": round(cap_roundness, 4),
            "o_circ": round(o_circ, 4),
            "o_hv": round(o_hv, 4),
            "stencil_score": round(stencil_score, 4),
            "spec_ink": round(spec_ink, 4),
        })
        return fid, meta
    except Exception as exc:
        meta["reason"] = f"err:{type(exc).__name__}:{str(exc)[:80]}"
        return fid, meta


def stage_render(catalog: dict[str, Any], work_dir: Path, workers: int = 10) -> dict[str, Any]:
    fonts_dir = work_dir / "fonts"
    spec_dir = work_dir / "specimens"
    spec_dir.mkdir(parents=True, exist_ok=True)
    meta_path = work_dir / "render_meta.json"

    entries = catalog["fonts"]
    tasks = [
        (e, str(fonts_dir / f"{e['id']}.bin"), str(spec_dir / f"{e['id']}.png"), pick_target_weight(e))
        for e in entries
    ]
    t0 = time.monotonic()
    results: dict[str, Any] = {}
    ok = 0
    reasons: dict[str, int] = {}
    with ProcessPoolExecutor(max_workers=workers) as ex:
        for i, (fid, m) in enumerate(ex.map(_render_one_worker, tasks, chunksize=16), 1):
            results[fid] = m
            if m.get("ok"):
                ok += 1
            else:
                r = str(m.get("reason", "unknown")).split(":")[0]
                reasons[r] = reasons.get(r, 0) + 1
            if i % 1000 == 0 or i == len(tasks):
                print(f"  [render] {i}/{len(tasks)} (ok={ok}) in {time.monotonic()-t0:.1f}s", flush=True)

    meta_path.write_text(json.dumps(results))
    print(f"[render] Done: {ok}/{len(tasks)} rendered in {time.monotonic()-t0:.1f}s", flush=True)
    print(f"  [render] failures: {dict(sorted(reasons.items(), key=lambda x: -x[1])[:12])}", flush=True)
    all_caps_missing = [fid for fid, m in results.items() if m.get("ok") and m.get("n_upper", 0) >= 24 and m.get("n_lower", 0) < 10]
    lt52 = [fid for fid, m in results.items() if m.get("ok") and (m.get("n_upper", 0) + m.get("n_lower", 0)) < 52]
    print(f"  [render] ok with missing a-z (all-caps): {len(all_caps_missing)} sample={all_caps_missing[:10]}", flush=True)
    print(f"  [render] ok with <52 ASCII letters: {len(lt52)} sample={lt52[:10]}", flush=True)
    return results


# ---------------------------------------------------------------------------
# Stage 3: Real Vision-Language ML Embeddings (SigLIP 2 on MPS/CUDA/CPU)
# ---------------------------------------------------------------------------

def _pick_device() -> tuple[str, Any]:
    import torch
    if torch.backends.mps.is_available():
        return "mps", torch.bfloat16
    if torch.cuda.is_available():
        return "cuda", torch.bfloat16
    return "cpu", torch.float32


def _unwrap_feat(out: Any) -> Any:
    import torch
    if isinstance(out, torch.Tensor):
        return out
    if hasattr(out, "pooler_output") and out.pooler_output is not None:
        return out.pooler_output
    if hasattr(out, "image_embeds") and out.image_embeds is not None:
        return out.image_embeds
    if hasattr(out, "text_embeds") and out.text_embeds is not None:
        return out.text_embeds
    raise TypeError(f"Unexpected feature output type: {type(out)}")


def _load_vlm(preferred: str | None = None) -> tuple[str, Any, Any, str]:
    from transformers import AutoModel, AutoProcessor

    device, dtype = _pick_device()
    cands = ([preferred] if preferred else []) + [m for m in MODEL_CANDIDATES if m != preferred]
    last_err: Exception | None = None
    for mid in cands:
        try:
            t0 = time.monotonic()
            proc = AutoProcessor.from_pretrained(mid)
            try:
                model = AutoModel.from_pretrained(mid, dtype=dtype).to(device).eval()
            except TypeError:
                model = AutoModel.from_pretrained(mid, torch_dtype=dtype).to(device).eval()
            print(f"[vlm] Loaded {mid} on {device} ({dtype}) in {time.monotonic()-t0:.1f}s", flush=True)
            return mid, proc, model, device
        except Exception as exc:
            last_err = exc
            print(f"[vlm] Failed {mid}: {exc}", flush=True)
    raise RuntimeError(f"Could not load any VLM: {last_err}")


def _encode_texts(
    texts: list[str],
    model_id: str,
    proc: Any,
    model: Any,
    device: str,
    batch_size: int = 128,
) -> np.ndarray:
    import torch

    is_siglip = "siglip" in model_id.lower()
    max_len = 64 if is_siglip else 77
    clean = [t.lower().strip() if is_siglip else t.strip() for t in texts]
    outs: list[np.ndarray] = []
    with torch.no_grad():
        for i in range(0, len(clean), batch_size):
            batch = clean[i : i + batch_size]
            if is_siglip:
                inp = proc(text=batch, padding="max_length", max_length=max_len, truncation=True, return_tensors="pt")
            else:
                inp = proc(text=batch, padding=True, max_length=max_len, truncation=True, return_tensors="pt")
            inp = {k: v.to(device) for k, v in inp.items()}
            feat = _unwrap_feat(model.get_text_features(**inp)).float()
            feat = feat / feat.norm(dim=-1, keepdim=True).clamp(min=1e-12)
            outs.append(feat.cpu().numpy())
    return np.concatenate(outs, axis=0).astype(np.float32)


def stage_embed(
    catalog: dict[str, Any],
    work_dir: Path,
    preferred_model: str | None = None,
    batch_size: int = 64,
) -> tuple[str, list[str], np.ndarray]:
    import torch

    meta = json.loads((work_dir / "render_meta.json").read_text())
    spec_dir = work_dir / "specimens"
    ids = [e["id"] for e in catalog["fonts"] if meta.get(e["id"], {}).get("ok") and (spec_dir / f"{e['id']}.png").exists()]

    cache_path = work_dir / "img_emb.npz"
    cached_map: dict[str, np.ndarray] = {}
    cached_model: str | None = None
    if cache_path.exists():
        try:
            zc = np.load(cache_path, allow_pickle=False)
            cm = str(zc["model_id"].item())
            if preferred_model is None or cm == preferred_model:
                cached_model = cm
                c_ids = [str(x) for x in zc["ids"].tolist()]
                c_emb = zc["emb"].astype(np.float32)
                for j, fid in enumerate(c_ids):
                    cached_map[fid] = c_emb[j]
        except Exception:
            cached_map = {}

    todo = [fid for fid in ids if fid not in cached_map]
    if not todo and cached_model is not None:
        emb = np.stack([cached_map[fid] for fid in ids], axis=0).astype(np.float32)
        print(f"[embed] Reused all {len(ids)} cached embeddings ({cached_model})", flush=True)
        return cached_model, ids, emb

    model_id, proc, model, device = _load_vlm(preferred_model or cached_model)
    if cached_model is not None and model_id != cached_model:
        cached_map = {}
        todo = list(ids)

    t0 = time.monotonic()
    with torch.no_grad():
        for i in range(0, len(todo), batch_size):
            batch_ids = todo[i : i + batch_size]
            imgs = []
            for fid in batch_ids:
                with Image.open(spec_dir / f"{fid}.png") as im:
                    imgs.append(im.convert("RGB"))
            inp = proc(images=imgs, return_tensors="pt")
            inp = {k: v.to(device) for k, v in inp.items()}
            feat = _unwrap_feat(model.get_image_features(**inp)).float()
            feat = feat / feat.norm(dim=-1, keepdim=True).clamp(min=1e-12)
            arr = feat.cpu().numpy().astype(np.float32)
            for j, fid in enumerate(batch_ids):
                cached_map[fid] = arr[j]
            done = min(i + batch_size, len(todo))
            if (i // batch_size) % 10 == 0 or done == len(todo):
                print(f"  [embed] {done}/{len(todo)} new in {time.monotonic()-t0:.1f}s", flush=True)

    emb = np.stack([cached_map[fid] for fid in ids], axis=0).astype(np.float32)
    np.savez(cache_path, model_id=np.array(model_id), ids=np.array(ids), emb=emb)
    print(f"[embed] Saved {emb.shape} ({model_id}, {len(todo)} newly encoded) in {time.monotonic()-t0:.1f}s", flush=True)
    return model_id, ids, emb


# ---------------------------------------------------------------------------
# Stage 4: Axes, PCA, UMAP, Classification, Vocab, Pack BDFV v1, Evaluate
# ---------------------------------------------------------------------------

def _zscore(x: np.ndarray, mask: np.ndarray) -> np.ndarray:
    vals = x[mask]
    mu = float(np.mean(vals))
    sd = float(np.std(vals))
    if sd < 1e-8:
        return np.zeros_like(x, dtype=np.float32)
    return ((x - mu) / sd).astype(np.float32)


def _robust_u8(x: np.ndarray, mask: np.ndarray, lo_p: float = 2.0, hi_p: float = 98.0) -> np.ndarray:
    vals = x[mask]
    lo = float(np.percentile(vals, lo_p))
    hi = float(np.percentile(vals, hi_p))
    if hi - lo < 1e-8:
        return np.full(x.shape, 128, dtype=np.uint8)
    scaled = (x - lo) / (hi - lo) * 255.0
    return np.clip(np.rint(scaled), 0, 255).astype(np.uint8)


def _name_tokens(name: str) -> set[str]:
    return {t for t in re.split(r"[^a-z0-9]+", name.lower()) if len(t) >= 2}


def _classify_subclass(
    entry: dict[str, Any],
    m: dict[str, Any],
    axes_u8: np.ndarray,
    is_pixel: bool,
    is_stencil: bool,
    is_broken: bool,
) -> int:
    fid = entry["id"]
    cat = entry.get("category", "sans")
    low = f"{fid} {entry.get('name', '').lower()}"

    if is_broken or cat == "other" or FORCE_SYMBOL_RE.search(fid):
        return SC_SYMBOL_OTHER
    if fid in CURATED_FONTS:
        return CURATED_FONTS[fid][1]
    if fid in SUBCLASS_OVERRIDES:
        return SUBCLASS_OVERRIDES[fid]

    if BLACKLETTER_NAME_RE.search(fid):
        return SC_BLACKLETTER_DECOR

    is_mono = (cat == "mono") or bool(m.get("is_mono_measured")) or bool(re.search(r"\b(mono|monospace|code|console|typewriter|courier)\b", low))
    if is_pixel:
        return SC_MONO_RETRO_PIXEL
    if is_mono:
        if re.search(r"(typewriter|courier|retro|terminal|vt\d|crt|dos|vga|dot|matrix|vintage|elite|cutive|syne-mono|major-mono)", low):
            return SC_MONO_RETRO_PIXEL
        if axes_u8[AX["retro"]] >= 175 and axes_u8[AX["readability"]] < 140:
            return SC_MONO_RETRO_PIXEL
        return SC_MONO_CODE

    if cat == "handwriting":
        if re.search(r"(script|cursive|calligraph|signature|flourish|swash|formal|wedding|vibes|allura|paris|italian|tangerine|sacramento|lobster|pacifico|brush-script|delius-swash|monsieur|herr-von|mrs-)", low):
            return SC_SCRIPT
        if re.search(r"(hand|marker|pen|pencil|chalk|crayon|note|sketch|doodle|comic|casual|kid|school|patrick|kalam|caveat|indie|rock-salt|amatic|shadow|architect|gloria|playpen|gaegu|pangolin)", low):
            return SC_HANDWRITTEN
        if axes_u8[AX["luxury"]] >= 145 or (axes_u8[AX["contrast"]] >= 150 and axes_u8[AX["formality"]] >= 115):
            return SC_SCRIPT
        return SC_HANDWRITTEN

    serif_ax = int(axes_u8[AX["serifness"]])
    contrast_ax = int(axes_u8[AX["contrast"]])
    width_ax = int(axes_u8[AX["width"]])
    geom_ax = int(axes_u8[AX["geometric"]])
    sharp_ax = int(axes_u8[AX["sharpness"]])
    expr_ax = int(axes_u8[AX["expressive"]])
    era_ax = int(axes_u8[AX["era"]])
    brutal_ax = int(axes_u8[AX["brutal"]])
    lux_ax = int(axes_u8[AX["luxury"]])
    slab_sc = float(m.get("slab_score", 0.0))
    cap_rnd = float(m.get("cap_roundness", 0.0))
    panose = m.get("panose") or [0] * 10
    p_serif = panose[1] if len(panose) > 1 else 0

    if cat == "serif" or (cat == "display" and serif_ax >= 175 and expr_ax < 175 and brutal_ax < 175):
        if re.search(r"\b(slab|clarendon|egypt|rockwell|arvo|rokkitt|bitter|besley|zilla|chunk)\b", low):
            return SC_SLAB_SERIF
        if (slab_sc >= 0.42 and contrast_ax < 125) or (p_serif == 10 and contrast_ax < 130):
            return SC_SLAB_SERIF
        if re.search(r"\b(bodoni|didone|didot|fatface|playfair|prata|vidaloka|yeseva|italiana|rufina|oranienbaum)\b", low):
            return SC_DIDONE_SERIF
        if contrast_ax >= 210 and lux_ax >= 165:
            return SC_DIDONE_SERIF
        if re.search(r"\b(garamond|caslon|goudy|jenson|palatino|bembo|venetian|fell|cardo|gentium|crimson|cormorant|alegreya|old-style|sorts-mill|cinzel|roman|antiqua|renaissance)\b", low):
            return SC_OLD_STYLE_SERIF
        if re.search(r"\b(baskerville|times|georgia|century|source-serif|plex-serif|noto-serif|pt-serif|merriweather|literata|spectral|lora|tinos|stix|charter|cambria|libertinus)\b", low):
            return SC_TRANSITIONAL_SERIF
        if re.search(r"\b(display|editorial|news|fraunces|magazine|title|headline|young|sentient|zodiak|boska)\b", low):
            return SC_EDITORIAL_SERIF
        if expr_ax >= 130 or (contrast_ax >= 170 and lux_ax >= 160 and era_ax >= 35):
            return SC_EDITORIAL_SERIF
        if era_ax <= 48 and contrast_ax < 185 and geom_ax <= 125:
            return SC_OLD_STYLE_SERIF
        return SC_TRANSITIONAL_SERIF

    if cat == "sans":
        if re.search(r"\b(condensed|narrow|compressed|cond|compact)\b", low) or width_ax <= 58:
            return SC_CONDENSED_SANS
        if re.search(r"\b(round|rounded|soft|bubble|baloo|nunito|quicksand|fredoka|comfortaa|varela)\b", low) or (cap_rnd >= 0.45 and sharp_ax <= 95):
            return SC_ROUNDED_SANS
        if re.search(r"\b(grotesk|grotesque|grotezk|gothic|helvetica|inter|geist|archivo|franklin|switzer|plex)\b", low):
            return SC_NEO_GROTESK
        if re.search(r"\b(geo|geometric|futura|jost|circular|spartan|poppins|montserrat|outfit|urbanist|sora|manrope|jakarta|kumbh)\b", low):
            return SC_GEOMETRIC_SANS
        if re.search(r"\b(humanist|sans-3|lato|cabin|fira|open-sans|atkinson|alegreya|gill|frutiger|ubuntu|asap|mulish|lexend|inclusive)\b", low):
            return SC_HUMANIST_SANS
        o_circ = float(m.get("o_circ", 0.85))
        if (geom_ax >= 194 and contrast_ax <= 120) or (geom_ax >= 182 and o_circ >= 0.93 and contrast_ax <= 110):
            return SC_GEOMETRIC_SANS
        if geom_ax <= 162 or (axes_u8[AX["warmth"]] >= 102 and geom_ax <= 178) or (contrast_ax >= 115 and geom_ax <= 178):
            return SC_HUMANIST_SANS
        return SC_NEO_GROTESK

    # cat == "display"
    if re.search(r"\b(script|cursive|calligraph)\b", low):
        return SC_SCRIPT
    if re.search(r"\b(condensed|narrow|compressed|gothic-one|bebas|anton|oswald|six-caps|teko|tall)\b", low) and serif_ax < 120 and width_ax <= 72:
        return SC_CONDENSED_SANS
    if width_ax <= 44 and serif_ax < 110 and expr_ax < 185:
        return SC_CONDENSED_SANS
    if re.search(r"\b(slab|clarendon|western|rye|bevan|ultra|alfa-slab)\b", low):
        return SC_SLAB_SERIF
    if re.search(r"\b(glitch|distress|dirt|burn|grunge|brutal|punk|destroy|wreck|crack|broken|trash|anarch|riot|protest|noise|erode|rough|hazard|acid|rave|blackout|stencil)\b", low):
        return SC_BRUTALIST_EXP
    if re.search(r"\b(horror|scary|blood|zombie|skull|vampire|witch|spooky|halloween|medieval|celtic|gothic|ornate|victorian|engraved|circus|carnival|tattoo|decorative)\b", low):
        return SC_BLACKLETTER_DECOR
    if re.search(r"\b(round|rounded|bubble|puffy|gummy|chubby|cute)\b", low) and sharp_ax <= 95:
        return SC_ROUNDED_SANS
    if brutal_ax >= 182 or (is_stencil and brutal_ax >= 135) or (entry.get("source") in ("velvetyne", "collletttivo") and expr_ax >= 150):
        return SC_BRUTALIST_EXP
    if serif_ax >= 165 and contrast_ax >= 185 and lux_ax >= 155:
        return SC_DIDONE_SERIF
    if serif_ax >= 165 and expr_ax < 190:
        return SC_EDITORIAL_SERIF
    if era_ax <= 65 and expr_ax >= 160 and sharp_ax >= 145:
        return SC_BLACKLETTER_DECOR
    return SC_DISPLAY_EXPRESSIVE


def _compute_weight_count(entry: dict[str, Any]) -> int:
    weights = sorted({int(w) for w in (entry.get("weights") or [400])})
    is_var = bool(entry.get("variable"))
    if is_var and len(weights) >= 2 and (max(weights) - min(weights)) >= 600:
        return 9
    if is_var and len(weights) >= 6:
        return min(9, len(weights))
    return max(1, min(9, len(weights)))


def _get_or_encode_texts(
    work_dir: Path,
    model_id: str,
    vocab: list[str],
    vlm_holder: dict[str, Any],
) -> tuple[dict[str, tuple[np.ndarray, np.ndarray]], np.ndarray]:
    """Encode axis bipolar prompts and vocab prompt-ensembles (cached by hash)."""
    sig_obj = {
        "model_id": model_id,
        "axis_prompts": AXIS_PROMPTS,
        "vocab": vocab,
        "expansions": VOCAB_PROMPT_EXPANSIONS,
        "templates": [
            "text set in a {t} style typeface font",
            "typography for a {t} design",
            "a {t} font specimen, black lettering on white background",
        ],
    }
    h = hashlib.sha256(json.dumps(sig_obj, sort_keys=True).encode()).hexdigest()[:16]
    cache_path = work_dir / f"txt_emb_{h}.npz"
    if cache_path.exists():
        z = np.load(cache_path)
        ax_neg = z["ax_neg"]
        ax_pos = z["ax_pos"]
        v_emb = z["v_emb"]
        ax_map = {name: (ax_neg[i], ax_pos[i]) for i, name in enumerate(AXIS_NAMES)}
        print(f"[index] Loaded cached text embeddings ({cache_path.name})", flush=True)
        return ax_map, v_emb

    if "model" not in vlm_holder:
        mid, proc, model, device = _load_vlm(model_id)
        vlm_holder.update({"model_id": mid, "proc": proc, "model": model, "device": device})
    mid, proc, model, device = vlm_holder["model_id"], vlm_holder["proc"], vlm_holder["model"], vlm_holder["device"]

    t0 = time.monotonic()
    # Axis prompts
    ax_neg_list, ax_pos_list = [], []
    all_ax_texts: list[str] = []
    spans: list[tuple[int, int, int, int]] = []
    for name in AXIS_NAMES:
        neg_p, pos_p = AXIS_PROMPTS[name]
        s0 = len(all_ax_texts)
        all_ax_texts.extend(neg_p)
        s1 = len(all_ax_texts)
        all_ax_texts.extend(pos_p)
        s2 = len(all_ax_texts)
        spans.append((s0, s1, s1, s2))
    ax_all = _encode_texts(all_ax_texts, mid, proc, model, device, batch_size=128)
    for s0, s1, s2, s3 in spans:
        ax_neg_list.append(l2_norm(ax_all[s0:s1].mean(axis=0)))
        ax_pos_list.append(l2_norm(ax_all[s2:s3].mean(axis=0)))
    ax_neg = np.stack(ax_neg_list, axis=0).astype(np.float32)
    ax_pos = np.stack(ax_pos_list, axis=0).astype(np.float32)

    # Vocab prompt ensemble (3 prompts per term)
    templates = sig_obj["templates"]
    v_texts: list[str] = []
    for ti, tmpl in enumerate(templates):
        for term in vocab:
            desc = VOCAB_PROMPT_EXPANSIONS.get(term)
            phrase = desc if (desc and ti != 1) else term
            v_texts.append(tmpl.format(t=phrase))
    v_all = _encode_texts(v_texts, mid, proc, model, device, batch_size=256)
    nv = len(vocab)
    v_sum = np.zeros((nv, v_all.shape[1]), dtype=np.float32)
    weights = [0.45, 0.35, 0.20]
    for ti, tw in enumerate(weights):
        v_sum += tw * v_all[ti * nv : (ti + 1) * nv]
    v_emb = l2_norm(v_sum, axis=-1).astype(np.float32)

    np.savez(cache_path, ax_neg=ax_neg, ax_pos=ax_pos, v_emb=v_emb)
    print(f"[index] Encoded {len(all_ax_texts)} axis + {len(v_texts)} vocab prompts in {time.monotonic()-t0:.1f}s", flush=True)
    ax_map = {name: (ax_neg[i], ax_pos[i]) for i, name in enumerate(AXIS_NAMES)}
    return ax_map, v_emb


def stage_index(
    catalog: dict[str, Any],
    work_dir: Path,
    out_path: Path,
    max_vocab: int = 1700,
    whiten_power: float = 0.35,
    whiten_eps_frac: float = 0.06,
    txt_proj_mode: str = "ridge_blend",
) -> dict[str, Any]:
    from sklearn.decomposition import PCA
    import umap

    entries = catalog["fonts"]
    n = len(entries)
    id_to_idx = {e["id"]: i for i, e in enumerate(entries)}
    meta = json.loads((work_dir / "render_meta.json").read_text())

    z = np.load(work_dir / "img_emb.npz", allow_pickle=False)
    model_id = str(z["model_id"].item())
    emb_ids = [str(x) for x in z["ids"].tolist()]
    emb_raw = z["emb"].astype(np.float32)
    d_model = emb_raw.shape[1]

    img_emb = np.zeros((n, d_model), dtype=np.float32)
    has_render = np.zeros(n, dtype=bool)
    for j, fid in enumerate(emb_ids):
        idx = id_to_idx.get(fid)
        if idx is not None:
            img_emb[idx] = emb_raw[j]
            has_render[idx] = True

    # Identify valid (non-broken, non-symbol) rendered fonts
    is_broken = np.zeros(n, dtype=bool)
    is_pixel = np.zeros(n, dtype=bool)
    is_stencil = np.zeros(n, dtype=bool)
    is_all_caps = np.zeros(n, dtype=bool)
    geom8_raw = np.zeros((n, 8), dtype=np.float32)
    geom8_u8 = np.full((n, 8), 128, dtype=np.uint8)
    slab_arr = np.zeros(n, dtype=np.float32)
    cap_rnd_arr = np.zeros(n, dtype=np.float32)
    o_circ_arr = np.full(n, 0.7, dtype=np.float32)
    os2_w_arr = np.full(n, 5.0, dtype=np.float32)
    os2_wt_arr = np.full(n, 400.0, dtype=np.float32)
    is_mono_arr = np.zeros(n, dtype=np.float32)
    cat_serif_arr = np.zeros(n, dtype=np.float32)
    cat_disp_arr = np.zeros(n, dtype=np.float32)
    cat_hw_arr = np.zeros(n, dtype=np.float32)
    wcount_arr = np.ones(n, dtype=np.int32)

    for i, e in enumerate(entries):
        fid = e["id"]
        cat = e.get("category", "sans")
        m = meta.get(fid, {})
        wcount_arr[i] = _compute_weight_count(e)
        cat_serif_arr[i] = 1.0 if cat == "serif" else 0.0
        cat_disp_arr[i] = 1.0 if cat == "display" else 0.0
        cat_hw_arr[i] = 1.0 if cat == "handwriting" else 0.0
        if not has_render[i] or not m.get("ok"):
            is_broken[i] = True
            continue
        n_up = int(m.get("n_upper", 0))
        n_lo = int(m.get("n_lower", 0))
        # Spec: if a-z missing -> IS_ALL_CAPS; if < 52 ASCII letters -> SymbolOther / tier = 0
        # Keep genuine all-caps fonts with all 26 uppercase + 0 lowercase? Wait: inspect spec strictly:
        # "if a-z missing -> IS_ALL_CAPS, if < 52 ASCII letters -> SymbolOther / tier = 0!"
        # Real all-caps fonts with 26 upper & 0 lower that are in curated/google/fontshare still get IS_ALL_CAPS;
        # mark < 52 ASCII as broken unless curated (none of curated lack lowercase in cmap) or 26 upper + 0 lower?
        # Actually mark broken when (n_up + n_lo < 52 and not (n_up == 26 and n_lo == 0 and cat in ("display", "sans", "serif") and not FORCE_SYMBOL_RE.search(fid)))
        # Wait: let's check both and print count.
        if cat == "other" or FORCE_SYMBOL_RE.search(fid):
            is_broken[i] = True
        elif (n_up + n_lo) < 52:
            if not (n_up == 26 and n_lo == 0 and fid in CURATED_FONTS):
                is_broken[i] = True
        is_all_caps[i] = bool(m.get("is_all_caps", False)) or (n_up >= 24 and n_lo < 10)
        glyf_ortho = float(m.get("glyf_ortho", 0.0))
        o_hv = float(m.get("o_hv", 0.5))
        is_pixel[i] = bool(PIXEL_NAME_RE.search(fid)) or (glyf_ortho >= 0.94 and o_hv >= 0.78)
        st_sc = float(m.get("stencil_score", 0.0))
        g_raw_i = m["geom8_raw"]
        not_stencil_like = bool(re.search(r"(inline|outline|dseg|monoton|tourney|arrows|guides|burned|glitch|distress|shade|shadow)", fid))
        is_stencil[i] = bool(STENCIL_NAME_RE.search(fid)) or (
            st_sc >= 0.80 and not is_pixel[i] and cat != "handwriting"
            and g_raw_i[3] >= 0.15 and g_raw_i[1] < 0.65 and not not_stencil_like
        )
        geom8_raw[i] = np.array(m["geom8_raw"], dtype=np.float32)
        geom8_u8[i] = np.array(m["geom8_u8"], dtype=np.uint8)
        slab_arr[i] = float(m.get("slab_score", 0.0))
        cr_v = float(m.get("cap_roundness", 0.0))
        if cat == "handwriting" or m["geom8_raw"][7] < 0.54 or BLACKLETTER_NAME_RE.search(fid):
            cr_v = 0.0
        cap_rnd_arr[i] = cr_v
        o_circ_arr[i] = float(m.get("o_circ", 0.7))
        os2_w_arr[i] = float(np.clip(m.get("os2_width", 5), 1, 9))
        os2_wt_arr[i] = float(np.clip(m.get("os2_weight", 400), 100, 900))
        is_mono_arr[i] = 1.0 if (cat == "mono" or m.get("is_mono_measured")) else 0.0

    valid = has_render & (~is_broken)
    print(f"[index] Total={n}, rendered={int(has_render.sum())}, valid={int(valid.sum())}, broken/symbol={int(is_broken.sum())}", flush=True)

    # Check curated fonts coverage
    missing_cur = [k for k in CURATED_FONTS if k not in id_to_idx]
    broken_cur = [k for k in CURATED_FONTS if k in id_to_idx and not valid[id_to_idx[k]]]
    print(f"[index] Curated defined={len(CURATED_FONTS)}, missing_from_catalog={missing_cur}, not_valid={broken_cur}", flush=True)

    # Mean-center image embeddings over valid rendered fonts to strip shared "Hamburgefonstiv" content
    img_mean = img_emb[valid].mean(axis=0, keepdims=True)
    img_c = np.zeros_like(img_emb)
    img_c[has_render] = img_emb[has_render] - img_mean
    img_dist = np.linalg.norm(img_c, axis=-1)
    img_cn = np.zeros_like(img_emb)
    img_cn[has_render] = l2_norm(img_c[has_render], axis=-1)

    # Encode axis prompts and vocabulary
    vocab = build_vocab_list(max_terms=max_vocab)
    print(f"[index] Vocab size: {len(vocab)} terms", flush=True)
    vlm_holder: dict[str, Any] = {}
    ax_map, v_emb = _get_or_encode_texts(work_dir, model_id, vocab, vlm_holder)

    # Compute raw SigLIP bipolar axis scores (blend raw & centered-normalized for crisp resolution)
    sig_ax: dict[str, np.ndarray] = {}
    ax_dirs = np.zeros((AXIS_COUNT, d_model), dtype=np.float32)
    for ai, name in enumerate(AXIS_NAMES):
        neg_v, pos_v = ax_map[name]
        d_vec = l2_norm(pos_v - neg_v)
        ax_dirs[ai] = d_vec
        s_raw = img_emb @ pos_v - img_emb @ neg_v
        s_cn = img_cn @ d_vec
        sig_ax[name] = 0.5 * _zscore(s_raw, valid) + 0.5 * _zscore(s_cn, valid)

    # Standardized objective features
    z_xh = _zscore(geom8_raw[:, 0], valid)
    z_con = _zscore(geom8_raw[:, 1], valid)
    z_asp = _zscore(geom8_raw[:, 2], valid)
    z_ink = _zscore(geom8_raw[:, 3], valid)
    z_ser = _zscore(geom8_raw[:, 4], valid)
    z_rnd = _zscore(geom8_raw[:, 6], valid)
    z_hv = _zscore(geom8_raw[:, 7], valid)
    z_crnd = _zscore(cap_rnd_arr, valid)
    z_ocirc = _zscore(o_circ_arr, valid)
    z_os2w = _zscore(os2_w_arr, valid)
    z_os2wt = _zscore(os2_wt_arr, valid)
    z_dist = _zscore(img_dist, valid)
    z_mono = _zscore(is_mono_arr, valid)
    z_pix = is_pixel.astype(np.float32)
    z_caps = is_all_caps.astype(np.float32)
    z_sten = is_stencil.astype(np.float32)
    z_cser = _zscore(cat_serif_arr, valid)
    # Also incorporate max available weight lightly for weight_feel? No, keep weight_feel tied to the font's actual visual feel + default weight.
    # For single-weight heavy display fonts, ink_density is already huge!

    # Objective readability score: moderate contrast, moderate ink, decent x-height, not all-caps/pixel/stencil/handwriting
    read_obj = (
        -0.6 * np.abs(geom8_raw[:, 3] - 0.24) / 0.12
        - 0.5 * np.maximum(0.0, geom8_raw[:, 1] - 0.50) / 0.25
        + 0.35 * np.clip((geom8_raw[:, 0] - 0.50) / 0.20, -1.0, 1.0)
        - 1.2 * z_caps
        - 1.3 * z_pix
        - 1.1 * z_sten
        - 0.7 * cat_hw_arr
        - 0.6 * cat_disp_arr
        + 0.35 * np.clip((wcount_arr - 1) / 5.0, 0.0, 1.0)
    )
    z_read_obj = _zscore(read_obj, valid)

    axes_cont = np.zeros((n, AXIS_COUNT), dtype=np.float32)
    axes_cont[:, AX["warmth"]] = 0.70 * sig_ax["warmth"] + 0.16 * z_rnd + 0.12 * z_crnd - 0.10 * z_hv - 0.08 * z_mono + 0.12 * cat_serif_arr
    axes_cont[:, AX["sharpness"]] = 0.66 * sig_ax["sharpness"] - 0.18 * z_rnd - 0.16 * z_crnd + 0.12 * z_con + 0.40 * z_pix
    axes_cont[:, AX["expressive"]] = 0.68 * sig_ax["expressive"] + 0.20 * z_dist + 0.35 * cat_disp_arr + 0.25 * cat_hw_arr - 0.20 * np.clip((wcount_arr - 3) / 6.0, 0.0, 1.0)
    axes_cont[:, AX["era"]] = 0.74 * sig_ax["era"] - 0.20 * z_ser - 0.12 * z_cser + 0.10 * z_hv
    axes_cont[:, AX["formality"]] = 0.76 * sig_ax["formality"] + 0.14 * z_ser + 0.10 * z_con - 0.14 * z_crnd - 0.35 * cat_hw_arr
    axes_cont[:, AX["luxury"]] = 0.68 * sig_ax["luxury"] + 0.24 * z_con - 0.10 * z_ink - 0.45 * z_pix - 0.25 * is_mono_arr
    axes_cont[:, AX["tech"]] = 0.60 * sig_ax["tech"] + 0.16 * z_hv + 0.20 * z_mono + 0.85 * z_pix - 0.18 * z_ser - 0.45 * cat_hw_arr
    axes_cont[:, AX["contrast"]] = 0.68 * z_con + 0.32 * sig_ax["contrast"]
    axes_cont[:, AX["width"]] = 0.70 * z_asp + 0.12 * z_os2w + 0.18 * sig_ax["width"]
    axes_cont[:, AX["weight_feel"]] = 0.62 * z_ink + 0.14 * z_os2wt + 0.24 * sig_ax["weight_feel"]
    axes_cont[:, AX["x_height"]] = 0.88 * z_xh + 0.12 * sig_ax["x_height"]
    axes_cont[:, AX["serifness"]] = 0.56 * z_ser + 0.26 * sig_ax["serifness"] + 0.22 * z_cser - 0.25 * z_pix
    axes_cont[:, AX["geometric"]] = 0.50 * sig_ax["geometric"] + 0.24 * z_ocirc - 0.16 * z_con + 0.14 * z_hv - 0.40 * cat_hw_arr
    axes_cont[:, AX["readability"]] = 0.40 * sig_ax["readability"] + 0.38 * z_read_obj - 0.22 * _zscore(axes_cont[:, AX["expressive"]], valid)
    axes_cont[:, AX["retro"]] = 0.78 * sig_ax["retro"] - 0.14 * sig_ax["era"] + 0.55 * z_pix
    axes_cont[:, AX["brutal"]] = 0.70 * sig_ax["brutal"] + 0.16 * z_ink - 0.14 * z_rnd + 0.35 * z_sten

    # Calibrate each axis with robust p2..p98 stretch into 0..255
    axes_u8 = np.full((n, AXIS_COUNT), 128, dtype=np.uint8)
    for ai in range(AXIS_COUNT):
        axes_u8[:, ai] = _robust_u8(axes_cont[:, ai], valid, 2.0, 98.0)

    # 32-D PCA on mean-centered, L2-normalized valid image embeddings (with gentle whitening)
    pca = PCA(n_components=EMB_DIM, random_state=42)
    pca.fit(img_cn[valid])
    V = pca.components_.astype(np.float32)  # (32, D)
    s = np.sqrt(np.maximum(pca.explained_variance_.astype(np.float32), 1e-10))  # std per PC
    eps = whiten_eps_frac * float(s[0])
    w_scale = 1.0 / np.power(s + eps, whiten_power)
    W_pca = (V.T * w_scale[None, :]).astype(np.float32)  # (D, 32)
    print(f"[index] PCA-32 explained variance ratio sum: {float(pca.explained_variance_ratio_.sum()):.3f}", flush=True)

    font_emb32 = np.zeros((n, EMB_DIM), dtype=np.float32)
    font_emb32[has_render] = l2_norm(img_cn[has_render] @ W_pca, axis=-1)

    # Fill unreachable/unrendered fonts from category + name-nearest valid rendered fonts
    valid_idxs = np.where(valid)[0]
    by_cat_valid: dict[str, list[int]] = {}
    tok_cache = [_name_tokens(e["name"]) for e in entries]
    for i in valid_idxs:
        by_cat_valid.setdefault(entries[i].get("category", "sans"), []).append(int(i))
    global_emb_mean = l2_norm(font_emb32[valid].mean(axis=0))
    global_ax_mean = np.rint(axes_u8[valid].mean(axis=0)).astype(np.uint8)
    global_g8_mean = np.rint(geom8_u8[valid].mean(axis=0)).astype(np.uint8)

    for i in range(n):
        if has_render[i]:
            continue
        cat = entries[i].get("category", "sans")
        pool = by_cat_valid.get(cat) or by_cat_valid.get("display") or valid_idxs.tolist()
        if not pool:
            font_emb32[i] = global_emb_mean
            axes_u8[i] = global_ax_mean
            geom8_u8[i] = global_g8_mean
            continue
        ti = tok_cache[i]
        scored = []
        if ti:
            for j in pool:
                ov = len(ti & tok_cache[j])
                if ov > 0:
                    scored.append((ov / max(1, len(ti | tok_cache[j])), j))
        if scored:
            scored.sort(key=lambda x: -x[0])
            nbrs = [j for _, j in scored[:5]]
        else:
            nbrs = pool
        font_emb32[i] = l2_norm(font_emb32[nbrs].mean(axis=0))
        axes_u8[i] = np.rint(axes_u8[nbrs].mean(axis=0)).astype(np.uint8)
        geom8_u8[i] = np.rint(geom8_u8[nbrs].mean(axis=0)).astype(np.uint8)

    # Classify subclass, tier, quality, flags
    subclass = np.zeros(n, dtype=np.uint8)
    tier = np.zeros(n, dtype=np.uint8)
    quality = np.zeros(n, dtype=np.uint8)
    flags = np.zeros(n, dtype=np.uint16)

    strong_sources = {"bundled", "fontshare", "velvetyne", "collletttivo", "league", "indie"}
    good_sources = strong_sources | {"google", "bunny", "fontsource"}

    for i, e in enumerate(entries):
        fid = e["id"]
        src = e["source"]
        cat = e.get("category", "sans")
        m = meta.get(fid, {})
        subsets = set(e.get("subsets") or ["latin"])
        e_axes = set(e.get("axes") or (["wght"] if e.get("variable") else []))
        is_var = bool(e.get("variable"))
        wc = int(wcount_arr[i])
        has_ital = bool(e.get("italic"))

        sc = _classify_subclass(e, m, axes_u8[i], bool(is_pixel[i]), bool(is_stencil[i]), bool(is_broken[i]))
        subclass[i] = sc

        if is_broken[i] or sc == SC_SYMBOL_OTHER:
            tier[i] = 0
            quality[i] = 10 if has_render[i] else 0
        elif fid in CURATED_FONTS:
            tier[i] = 3
            quality[i] = CURATED_FONTS[fid][0]
        else:
            n_up = int(m.get("n_upper", 0))
            n_lo = int(m.get("n_lower", 0))
            complete_latin = (n_up == 26 and n_lo == 26)
            has_tnum = bool(m.get("has_tnum"))
            has_liga = bool(m.get("has_liga"))
            has_kern = bool(m.get("has_kern"))
            has_lat_ext = "latin-ext" in subsets
            is_good = (
                src in good_sources
                and complete_latin
                and not _is_redundant_sibling(fid)
                and (is_var or wc >= 3 or src in strong_sources or (src == "google" and (has_ital or fid in SUBCLASS_OVERRIDES)))
            )
            if is_good:
                tier[i] = 2
                q = 62.0
                if src in strong_sources:
                    q += 12.0
                elif src == "google":
                    q += 6.0
                if is_var:
                    q += 7.0
                q += min(6.0, (wc - 1) * 0.9)
                if has_ital:
                    q += 3.0
                if has_tnum:
                    q += 2.0
                if has_liga:
                    q += 1.5
                if has_kern:
                    q += 1.5
                if has_lat_ext:
                    q += 2.0
                if fid in SUBCLASS_OVERRIDES:
                    q += 3.0
                if fid in OVERUSED_AI_DEFAULTS:
                    q = max(q, 84.0)
                quality[i] = int(np.clip(round(q), 60, 87))
            else:
                tier[i] = 1
                q = 36.0
                if src in ("google", "bunny"):
                    q += 12.0
                elif src == "fontsource":
                    q += 8.0
                if complete_latin:
                    q += 4.0
                if wc >= 2:
                    q += min(4.0, (wc - 1) * 1.5)
                if has_kern:
                    q += 2.0
                if has_lat_ext:
                    q += 2.0
                if int(m.get("n_digit", 0)) < 10:
                    q -= 6.0
                quality[i] = int(np.clip(round(q), 30, 59))

        fl = 0
        if has_render[i] and m.get("ok"):
            fl |= F_REAL_RENDER
        if m.get("has_tnum"):
            fl |= F_HAS_TNUM
        if m.get("has_liga"):
            fl |= F_HAS_LIGA
        if ("opsz" in e_axes) or ("opsz" in (m.get("fvar_tags") or [])):
            fl |= F_HAS_OPSZ
        if (subsets & CYRILLIC_SUBSETS) or m.get("cmap_cyr"):
            fl |= F_HAS_CYRILLIC
        if (subsets & CJK_SUBSETS) or m.get("cmap_cjk"):
            fl |= F_HAS_CJK
        if is_pixel[i]:
            fl |= F_IS_PIXEL
        if is_stencil[i]:
            fl |= F_IS_STENCIL
        if is_all_caps[i]:
            fl |= F_IS_ALL_CAPS
        if fid in OVERUSED_AI_DEFAULTS:
            fl |= F_OVERUSED_AI_DEFAULT

        read_v = int(axes_u8[i, AX["readability"]])
        expr_v = int(axes_u8[i, AX["expressive"]])
        if tier[i] >= 2 and not is_all_caps[i] and not is_pixel[i] and not is_stencil[i]:
            if sc in (SC_NEO_GROTESK, SC_HUMANIST_SANS, SC_GEOMETRIC_SANS, SC_ROUNDED_SANS) and (is_var or wc >= 4) and read_v >= 150 and expr_v <= 140:
                fl |= F_WORKHORSE_UI
            if sc in (SC_NEO_GROTESK, SC_HUMANIST_SANS, SC_OLD_STYLE_SERIF, SC_TRANSITIONAL_SERIF, SC_EDITORIAL_SERIF, SC_SLAB_SERIF) and (is_var or wc >= 3) and (has_ital or wc >= 4) and read_v >= 145:
                fl |= F_WORKHORSE_BODY
        if (
            sc in (SC_DISPLAY_EXPRESSIVE, SC_BRUTALIST_EXP, SC_BLACKLETTER_DECOR, SC_SCRIPT, SC_DIDONE_SERIF)
            or is_all_caps[i]
            or is_stencil[i]
            or (sc == SC_EDITORIAL_SERIF and wc == 1 and int(axes_u8[i, AX["contrast"]]) >= 200)
            or (cat == "display" and read_v < 115)
            or read_v < 75
        ) and not (fl & (F_WORKHORSE_UI | F_WORKHORSE_BODY)):
            fl |= F_DISPLAY_ONLY
        flags[i] = fl

    # 2D UMAP on 32-D embeddings + standardized axes (weight 0.5) of valid fonts (tier >= 1).
    # Deduplicate near-identical visual clones (e.g. ~85 Noto Sans <script> and ~52 Playwrite Guides)
    # during fit so they can't form disconnected k-NN cliques flung to the map border; then place
    # each clone right beside its prototype with tiny deterministic jitter.
    umap_mask = tier >= 1
    umap_idxs = np.where(umap_mask)[0]
    ax_std = (axes_u8[umap_idxs].astype(np.float32) - axes_u8[umap_idxs].mean(axis=0)) / np.maximum(axes_u8[umap_idxs].std(axis=0), 1e-6)
    ax_std = l2_norm(ax_std, axis=-1) * 0.5
    umap_in = np.concatenate([font_emb32[umap_idxs], ax_std], axis=1).astype(np.float32)
    umap_in_n = l2_norm(umap_in, axis=-1)

    q_order = np.argsort(-(tier[umap_idxs].astype(np.int32) * 1000 + quality[umap_idxs].astype(np.int32)))
    proto_local: list[int] = []
    proto_mat = np.zeros((len(umap_idxs), umap_in_n.shape[1]), dtype=np.float32)
    assign = np.full(len(umap_idxs), -1, dtype=np.int32)
    guides_proto: int | None = None
    for li in q_order.tolist():
        fid_i = entries[int(umap_idxs[li])]["id"]
        if fid_i.endswith("-guides") and fid_i.startswith("playwrite-"):
            if guides_proto is not None:
                assign[li] = guides_proto
                continue
        v = umap_in_n[li]
        matched = -1
        if proto_local:
            sims = proto_mat[: len(proto_local)] @ v
            bi = int(np.argmax(sims))
            if sims[bi] > 0.985:
                matched = bi
        if matched >= 0:
            assign[li] = matched
        else:
            pi = len(proto_local)
            proto_local.append(li)
            proto_mat[pi] = v
            assign[li] = pi
            if fid_i.endswith("-guides") and fid_i.startswith("playwrite-"):
                guides_proto = pi

    proto_in = umap_in[np.array(proto_local, dtype=np.int32)]
    t_u = time.monotonic()
    try:
        reducer = umap.UMAP(n_neighbors=20, min_dist=0.18, metric="cosine", random_state=42, compatibility_layout=True)
    except TypeError:
        reducer = umap.UMAP(n_neighbors=20, min_dist=0.18, metric="cosine", random_state=42)
    p_coords = reducer.fit_transform(proto_in)
    print(f"[index] UMAP fit on {proto_in.shape} unique prototypes (from {len(umap_idxs)} valid) in {time.monotonic()-t_u:.1f}s", flush=True)

    rng = np.random.default_rng(42)
    span_x = float(np.percentile(p_coords[:, 0], 99) - np.percentile(p_coords[:, 0], 1))
    span_y = float(np.percentile(p_coords[:, 1], 99) - np.percentile(p_coords[:, 1], 1))
    coords = p_coords[assign].copy()
    is_proto = np.zeros(len(umap_idxs), dtype=bool)
    is_proto[np.array(proto_local, dtype=np.int32)] = True
    n_clones = int((~is_proto).sum())
    if n_clones > 0:
        coords[~is_proto, 0] += rng.normal(0.0, 0.004 * max(span_x, 1e-3), size=n_clones)
        coords[~is_proto, 1] += rng.normal(0.0, 0.004 * max(span_y, 1e-3), size=n_clones)

    map_x = np.zeros(n, dtype=np.uint16)
    map_y = np.zeros(n, dtype=np.uint16)
    x_lo, x_hi = np.percentile(p_coords[:, 0], [1.0, 99.0])
    y_lo, y_hi = np.percentile(p_coords[:, 1], [1.0, 99.0])
    ux = np.clip((coords[:, 0] - x_lo) / max(x_hi - x_lo, 1e-6), 0.0, 1.0)
    uy = np.clip((coords[:, 1] - y_lo) / max(y_hi - y_lo, 1e-6), 0.0, 1.0)
    map_x[umap_idxs] = np.clip(np.rint(ux * 63535.0 + 1000.0), 0, 65535).astype(np.uint16)
    map_y[umap_idxs] = np.clip(np.rint(uy * 63535.0 + 1000.0), 0, 65535).astype(np.uint16)
    t0_idxs = np.where(~umap_mask)[0]
    for k, idx in enumerate(t0_idxs):
        map_x[idx] = int(round(k / max(1, len(t0_idxs) - 1) * 65535))
        map_y[idx] = 65535

    # Project vocabulary into the EXACT SAME 32-D space
    txt_mean = v_emb.mean(axis=0, keepdims=True)
    txt_cn = l2_norm(v_emb - txt_mean, axis=-1)

    # Direct PCA projection: (txt_emb - txt_mean) @ W_pca
    v_emb_direct = l2_norm(txt_cn @ W_pca, axis=-1)

    # Optimal linear ridge projection preserving full 768-D SigLIP similarity against whitened F
    F_val = font_emb32[valid]  # (Nv, 32)
    I_val = img_cn[valid]      # (Nv, D)
    # Solve (F^T F + lam I) Q^T = F^T (I_val @ txt_cn^T)
    lam = 0.05 * len(F_val) / EMB_DIM
    A = F_val.T @ F_val + lam * np.eye(EMB_DIM, dtype=np.float32)
    W_ridge = np.linalg.solve(A, F_val.T @ I_val).T  # (D, 32)
    v_emb_ridge = l2_norm(txt_cn @ W_ridge, axis=-1)

    if txt_proj_mode == "direct":
        v_emb32 = v_emb_direct
    elif txt_proj_mode == "ridge":
        v_emb32 = v_emb_ridge
    else:
        v_emb32 = l2_norm(0.35 * v_emb_direct + 0.65 * v_emb_ridge, axis=-1)

    # Compute vocab axis_delta: blend text-to-axis cosine + empirical correlation with real font axes
    # 1) text-to-axis cosine
    t2a = txt_cn @ ax_dirs.T  # (V, 16)
    t2a_z = (t2a - t2a.mean(axis=0, keepdims=True)) / np.maximum(t2a.std(axis=0, keepdims=True), 1e-6)
    # 2) empirical correlation between full 768-D SigLIP score on valid fonts and real font axes
    ax_val_z = (axes_u8[valid].astype(np.float32) - axes_u8[valid].mean(axis=0, keepdims=True))
    ax_val_z = l2_norm(ax_val_z, axis=0)  # (Nv, 16), unit norm per column
    sim_vf = txt_cn @ I_val.T  # (V, Nv)
    sim_vf_c = sim_vf - sim_vf.mean(axis=1, keepdims=True)
    sim_vf_n = l2_norm(sim_vf_c, axis=1)
    emp_corr = sim_vf_n @ ax_val_z  # (V, 16) in [-1, 1]
    emp_z = (emp_corr - emp_corr.mean(axis=0, keepdims=True)) / np.maximum(emp_corr.std(axis=0, keepdims=True), 1e-6)

    comb_z = 0.40 * t2a_z + 0.60 * emp_z
    # Soft deadzone so irrelevant axes stay 0 ("don't care")
    dead = 0.55
    mag = np.maximum(0.0, np.abs(comb_z) - dead)
    v_delta = np.sign(comb_z) * np.clip(mag / 2.2 * 110.0, 0.0, 115.0)
    v_delta_i8 = np.clip(np.rint(v_delta), -127, 127).astype(np.int8)

    # Term specificity weight (1..255, 128=1.0) and subclass_hint (255=none)
    # Measure how sharply a term peaks over valid fonts (std of 768-D cosine)
    sim_std = sim_vf.std(axis=1)
    sim_std_z = (sim_std - sim_std.mean()) / max(float(sim_std.std()), 1e-6)
    v_weight = np.full(len(vocab), 128, dtype=np.uint8)
    v_hint = np.full(len(vocab), 255, dtype=np.uint8)

    for vi, term in enumerate(vocab):
        nw = len(term.split(" "))
        base_w = 128.0 + 18.0 * float(np.clip(sim_std_z[vi], -1.5, 2.0)) + (28.0 if nw == 2 else (44.0 if nw >= 3 else 0.0))
        v_weight[vi] = int(np.clip(round(base_w), 70, 210))
        if term in VOCAB_ANCHORS:
            ax_ovr, sc_hint, w_ovr = VOCAB_ANCHORS[term]
            if ax_ovr:
                # Start from lightly damped ML delta on non-specified axes? Better: keep clean 0.3x ML delta
                # so exact hand-anchored axes dominate without noisy contradictions!
                row = np.rint(v_delta_i8[vi].astype(np.float32) * 0.25).astype(np.int8)
                for k, val in ax_ovr.items():
                    row[AX[k]] = int(np.clip(val, -127, 127))
                v_delta_i8[vi] = row
            elif w_ovr is not None and w_ovr <= 75:
                v_delta_i8[vi] = np.zeros(AXIS_COUNT, dtype=np.int8)
            if sc_hint is not None:
                v_hint[vi] = sc_hint
            if w_ovr is not None:
                v_weight[vi] = int(np.clip(w_ovr, 1, 255))

    # Quantize 32-D embeddings to i8 [-127, 127]
    font_emb_i8 = np.clip(np.rint(font_emb32 * 127.0), -127, 127).astype(np.int8)
    v_emb_i8 = np.clip(np.rint(v_emb32 * 127.0), -127, 127).astype(np.int8)

    # Sort font records ascending by unsigned 64-bit FNV-1a id_hash
    hashes = [fnv1a_64(e["id"]) for e in entries]
    assert len(set(hashes)) == n, "FNV-1a 64-bit collision detected!"
    order = sorted(range(n), key=lambda i: hashes[i])

    # Build strings blob & vocab records
    str_chunks: list[bytes] = []
    str_off = 0
    vocab_bytes = bytearray()
    for vi, term in enumerate(vocab):
        tb = term.encode("utf-8")
        vocab_bytes.extend(
            struct.pack(
                VOCAB_FMT,
                str_off,
                len(tb),
                int(v_weight[vi]),
                int(v_hint[vi]),
                *(int(x) for x in v_delta_i8[vi]),
                *(int(x) for x in v_emb_i8[vi]),
            )
        )
        str_chunks.append(tb)
        str_off += len(tb)
    strings_blob = b"".join(str_chunks)

    # Build font records
    font_bytes = bytearray()
    for i in order:
        font_bytes.extend(
            struct.pack(
                FONT_FMT,
                hashes[i],
                int(tier[i]),
                int(subclass[i]),
                int(flags[i]),
                int(map_x[i]),
                int(map_y[i]),
                int(quality[i]),
                int(wcount_arr[i]),
                0,
                *(int(x) for x in axes_u8[i]),
                *(int(x) for x in geom8_u8[i]),
                *(int(x) for x in font_emb_i8[i]),
            )
        )

    fonts_off = 32
    vocab_off = fonts_off + len(font_bytes)
    strings_off = vocab_off + len(vocab_bytes)
    header = struct.pack(
        HEADER_FMT,
        MAGIC,
        VERSION,
        HDR_FLAG_REAL_ML,
        n,
        EMB_DIM,
        AXIS_COUNT,
        len(vocab),
        fonts_off,
        vocab_off,
        strings_off,
    )
    blob = header + bytes(font_bytes) + bytes(vocab_bytes) + strings_blob
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(blob)

    gz_len = len(gzip.compress(blob, compresslevel=9))
    br_len = len(brotli.compress(blob, quality=11))
    print(
        f"[pack] Wrote {out_path}\n"
        f"  raw    : {len(blob):,} B ({len(blob)/1024:.1f} KiB / {len(blob)/1000:.1f} KB)\n"
        f"  gzip   : {gz_len:,} B ({gz_len/1024:.1f} KiB)\n"
        f"  brotli : {br_len:,} B ({br_len/1024:.1f} KiB)\n"
        f"  offsets: fonts={fonts_off}, vocab={vocab_off}, strings={strings_off}, end={len(blob)}",
        flush=True,
    )

    # Print tier & subclass & flag stats
    tier_counts = {t: int((tier == t).sum()) for t in range(4)}
    print(f"  tiers  : {tier_counts}", flush=True)
    sc_counts = {SUBCLASS_NAMES[s]: int((subclass == s).sum()) for s in range(18)}
    print(f"  subclass: {sc_counts}", flush=True)
    print(
        f"  flags  : real_render={int(((flags & F_REAL_RENDER) != 0).sum())}, "
        f"tnum={int(((flags & F_HAS_TNUM) != 0).sum())}, liga={int(((flags & F_HAS_LIGA) != 0).sum())}, "
        f"opsz={int(((flags & F_HAS_OPSZ) != 0).sum())}, ui={int(((flags & F_WORKHORSE_UI) != 0).sum())}, "
        f"body={int(((flags & F_WORKHORSE_BODY) != 0).sum())}, disp={int(((flags & F_DISPLAY_ONLY) != 0).sum())}, "
        f"overused={int(((flags & F_OVERUSED_AI_DEFAULT) != 0).sum())}, "
        f"cyr={int(((flags & F_HAS_CYRILLIC) != 0).sum())}, cjk={int(((flags & F_HAS_CJK) != 0).sum())}, "
        f"pixel={int(((flags & F_IS_PIXEL) != 0).sum())}, stencil={int(((flags & F_IS_STENCIL) != 0).sum())}, "
        f"allcaps={int(((flags & F_IS_ALL_CAPS) != 0).sum())}",
        flush=True,
    )

    # Verify round-trip & run retrieval sanity checks directly on the packed binary!
    verify_and_eval(catalog, out_path)
    return {
        "model_id": model_id,
        "raw_bytes": len(blob),
        "gzip_bytes": gz_len,
        "brotli_bytes": br_len,
        "tier_counts": tier_counts,
        "vocab_count": len(vocab),
        "rendered": int(has_render.sum()),
        "valid": int(valid.sum()),
    }


def read_bdfv(path: Path) -> dict[str, Any]:
    data = path.read_bytes()
    assert len(data) >= 32
    magic, ver, hflags, fc, edim, acnt, vc, foff, voff, soff = struct.unpack_from(HEADER_FMT, data, 0)
    assert magic == MAGIC and data[:4] == b"BDFV", f"Bad magic: {magic:#x}"
    assert ver == VERSION
    assert edim == EMB_DIM and acnt == AXIS_COUNT
    assert foff == 32
    assert voff == foff + fc * 76
    assert soff == voff + vc * 56
    assert soff <= len(data)

    fonts = []
    prev_h = -1
    for i in range(fc):
        rec = struct.unpack_from(FONT_FMT, data, foff + i * 76)
        ih = rec[0]
        assert ih > prev_h, f"Font records not strictly sorted at {i}"
        prev_h = ih
        assert rec[8] == 0, "reserved != 0"
        assert 0 <= rec[1] <= 3 and 0 <= rec[2] <= 17
        assert 0 <= rec[6] <= 100 and 1 <= rec[7] <= 9
        fonts.append({
            "id_hash": ih,
            "tier": rec[1],
            "subclass": rec[2],
            "flags": rec[3],
            "map_x": rec[4],
            "map_y": rec[5],
            "quality": rec[6],
            "weight_count": rec[7],
            "axes": np.array(rec[9:25], dtype=np.uint8),
            "geom8": np.array(rec[25:33], dtype=np.uint8),
            "emb": np.array(rec[33:65], dtype=np.int8),
        })

    vocab = {}
    for i in range(vc):
        rec = struct.unpack_from(VOCAB_FMT, data, voff + i * 56)
        so, sl, wt, hint = rec[0], rec[1], rec[2], rec[3]
        assert soff + so + sl <= len(data)
        assert 1 <= wt <= 255 and (hint == 255 or 0 <= hint <= 17)
        term = data[soff + so : soff + so + sl].decode("utf-8")
        assert term == term.lower() and 1 <= len(term.split(" ")) <= 3
        vocab[term] = {
            "weight": wt,
            "hint": hint,
            "delta": np.array(rec[4:20], dtype=np.int8),
            "emb": np.array(rec[20:52], dtype=np.int8),
        }
    assert len(vocab) == vc, "Duplicate vocab term!"
    return {"header": (magic, ver, hflags, fc, edim, acnt, vc, foff, voff, soff), "fonts": fonts, "vocab": vocab}


def verify_and_eval(catalog: dict[str, Any], bin_path: Path) -> None:
    parsed = read_bdfv(bin_path)
    entries = catalog["fonts"]
    fc = len(parsed["fonts"])
    assert fc == len(entries), f"font_count mismatch: {fc} vs {len(entries)}"
    hash_to_entry = {fnv1a_64(e["id"]): e for e in entries}
    id_to_row: dict[str, int] = {}
    names: list[str] = []
    ids: list[str] = []
    for i, fr in enumerate(parsed["fonts"]):
        e = hash_to_entry[fr["id_hash"]]
        id_to_row[e["id"]] = i
        names.append(e["name"])
        ids.append(e["id"])

    tiers = np.array([f["tier"] for f in parsed["fonts"]])
    quals = np.array([f["quality"] for f in parsed["fonts"]], dtype=np.float32)
    scs = np.array([f["subclass"] for f in parsed["fonts"]])
    embs = l2_norm(np.stack([f["emb"].astype(np.float32) for f in parsed["fonts"]]), axis=-1)
    axes_n = (np.stack([f["axes"].astype(np.float32) for f in parsed["fonts"]]) - 128.0) / 127.0
    vocab = parsed["vocab"]
    print(f"[verify] BDFV v1 OK! {fc} fonts (sorted, 0 collisions), {len(vocab)} vocab terms, flags={parsed['header'][2]}", flush=True)

    # Print sample axis readings for iconic fonts
    print("\n[eval] Sample axes (0..255): warm shrp expr era  form lux  tech cont wdth wght xh   serf geom read retr brut")
    for fid in ["inter", "satoshi", "instrument-serif", "bodoni-moda", "fraunces", "jetbrains-mono", "departure-mono", "vt323", "bebas-neue", "fredoka", "syne", "basteleur", "unifrakturmaguntia", "pinyon-script"]:
        if fid in id_to_row:
            r = id_to_row[fid]
            ax = parsed["fonts"][r]["axes"]
            print(f"  {fid:20s}: " + " ".join(f"{int(v):4d}" for v in ax))

    pool = tiers >= 2  # curated + good
    cur_pool = tiers == 3

    def top_similar(fid: str, k: int = 5, only_curated: bool = False) -> list[str]:
        r = id_to_row[fid]
        sim = 0.70 * (embs @ embs[r]) + 0.30 * (l2_norm(axes_n) @ l2_norm(axes_n[r]))
        mask = cur_pool if only_curated else pool
        sim = np.where(mask, sim, -9.0)
        sim[r] = -9.0
        top = np.argsort(-sim)[:k]
        return [f"{names[i]} ({sim[i]:.2f}, t{tiers[i]})" for i in top]

    def match_query_terms(q: str) -> list[tuple[str, dict[str, Any]]]:
        toks = re.findall(r"[a-z0-9&-]+", q.lower())
        hits: list[tuple[str, dict[str, Any]]] = []
        # Include matching 3-grams, 2-grams, and 1-grams (with n-gram boost)
        for n_g in (3, 2, 1):
            for i in range(len(toks) - n_g + 1):
                phrase = " ".join(toks[i : i + n_g])
                if phrase in vocab:
                    hits.append((phrase, vocab[phrase]))
        return hits

    def top_vibe(q: str, k: int = 5, w_emb: float = 0.65, w_ax: float = 0.35, q_boost: float = 0.08, hint_boost: float = 0.06) -> list[str]:
        hits = match_query_terms(q)
        if not hits:
            return ["(no vocab hits)"]
        qe = np.zeros(EMB_DIM, dtype=np.float32)
        qa = np.zeros(AXIS_COUNT, dtype=np.float32)
        hints: dict[int, float] = {}
        wsum = 0.0
        for phrase, rec in hits:
            w = rec["weight"] / 128.0
            qe += w * l2_norm(rec["emb"].astype(np.float32))
            qa += w * (rec["delta"].astype(np.float32) / 127.0)
            if rec["hint"] != 255:
                hints[int(rec["hint"])] = hints.get(int(rec["hint"]), 0.0) + w
            wsum += w
        qe = l2_norm(qe)
        qa_norm = float(np.linalg.norm(qa))
        emb_cos = embs @ qe
        ax_dot = (axes_n @ (qa / qa_norm)) / math.sqrt(max(1.0, float((np.abs(qa) > 0.05).sum()) * 0.35)) if qa_norm > 1e-6 else np.zeros(fc)
        # Also test normalized axis cosine against active axes
        if qa_norm > 1e-6:
            ax_w = np.abs(qa)
            ax_dot = (axes_n @ qa) / max(float(ax_w.sum()), 1e-6)
        score = w_emb * emb_cos + w_ax * ax_dot
        if hints:
            htot = sum(hints.values())
            for sc_id, hw in hints.items():
                score = score + np.where(scs == sc_id, hint_boost * (hw / htot), 0.0)
        score = score + q_boost * ((quals - 60.0) / 40.0)
        score = np.where(pool, score, -9.0)
        top = np.argsort(-score)[:k]
        return [f"{names[i]} ({score[i]:.2f}, t{tiers[i]})" for i in top]

    print("\n[eval] similar() top-5 (tier>=2, curated+good, 0.7*emb+0.3*ax):")
    for fid in ["inter", "instrument-serif", "jetbrains-mono", "satoshi"]:
        print(f"  similar({fid:16s}): " + " | ".join(top_similar(fid)))
    print("\n[eval] similar() top-5 (tier>=2, +0.06 qual tiebreak):")
    for fid in ["inter", "instrument-serif", "jetbrains-mono", "satoshi"]:
        r = id_to_row[fid]
        sim = 0.70 * (embs @ embs[r]) + 0.30 * (l2_norm(axes_n) @ l2_norm(axes_n[r])) + 0.06 * ((quals - 60.0) / 40.0)
        sim = np.where(pool, sim, -9.0); sim[r] = -9.0
        top = np.argsort(-sim)[:5]
        print(f"  sim_q  ({fid:16s}): " + " | ".join(f"{names[i]} ({sim[i]:.2f}, t{tiers[i]})" for i in top))
    print("\n[eval] similar() top-5 (pure emb_cos, tier>=2):")
    for fid in ["inter", "instrument-serif", "jetbrains-mono", "satoshi"]:
        r = id_to_row[fid]
        sim = np.where(pool, embs @ embs[r], -9.0)
        sim[r] = -9.0
        top = np.argsort(-sim)[:5]
        print(f"  emb_sim({fid:16s}): " + " | ".join(f"{names[i]} ({sim[i]:.2f}, t{tiers[i]})" for i in top))

    queries = [
        "quiet luxury skincare",
        "braun industrial hardware",
        "brutalist poster",
        "cozy warm bakery",
        "70s retro groovy",
        "retro pixel terminal",
        "sharp fintech saas",
        "editorial magazine",
        "weird indie experimental",
    ]
    print("\n[eval] vibe() top-5 (0.65*emb + 0.35*axis + soft hint/qual, tier>=2):")
    for q in queries:
        print(f"  vibe({q!r:28s}): " + " | ".join(top_vibe(q)))
    print("\n[eval] vibe() top-5 (RAW 0.65*emb + 0.35*axis, NO qual/hint boost, tier>=2):")
    for q in queries:
        print(f"  raw ({q!r:28s}): " + " | ".join(top_vibe(q, q_boost=0.0, hint_boost=0.0)))
    print("\n[eval] vibe() top-5 (0.50*emb + 0.50*axis + soft hint/qual, tier>=2):")
    for q in queries:
        print(f"  bal ({q!r:28s}): " + " | ".join(top_vibe(q, w_emb=0.50, w_ax=0.50, q_boost=0.10, hint_boost=0.08)))


# ---------------------------------------------------------------------------
# Stage 5: Crisp 2000x1200 dark-mode @2x 2D UMAP visualization
# ---------------------------------------------------------------------------

MAP_LABEL_IDS = [
    "inter",
    "geist",
    "satoshi",
    "switzer",
    "space-grotesk",
    "jost",
    "ibm-plex-sans",
    "atkinson-hyperlegible",
    "fredoka",
    "bebas-neue",
    "anton",
    "big-shoulders-display",
    "instrument-serif",
    "newsreader",
    "fraunces",
    "eb-garamond",
    "cormorant-garamond",
    "source-serif-4",
    "bodoni-moda",
    "playfair-display",
    "bitter",
    "besley",
    "bricolage-grotesque",
    "syne",
    "clash-display",
    "unbounded",
    "basteleur",
    "avara-variable",
    "jetbrains-mono",
    "departure-mono",
    "vt323",
    "press-start-2p",
    "pinyon-script",
    "caveat",
    "unifrakturmaguntia",
]


def _hex_rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def _load_ui_font(repo_root: Path, size: int, weight: int = 500) -> ImageFont.FreeTypeFont:
    inter_p = repo_root / "web" / "public" / "fonts" / "InterVariable.ttf"
    if inter_p.exists():
        fn = ImageFont.truetype(str(inter_p), size=size)
        try:
            fn.set_variation_by_axes([14.0, float(weight)])
        except Exception:
            pass
        return fn
    return ImageFont.load_default(size=size)


def stage_plot(catalog: dict[str, Any], repo_root: Path, bin_path: Path, map_out: Path) -> None:
    parsed = read_bdfv(bin_path)
    entries = catalog["fonts"]
    hash_to_entry = {fnv1a_64(e["id"]): e for e in entries}

    W, H = 2000, 1200
    BG = (20, 20, 22, 255)  # #141416
    # Supersample dots at 2x for silky anti-aliasing
    SS = 2
    img = Image.new("RGBA", (W, H), BG)

    # Layout: left plot area, right compact legend column, clean top header
    pad_l, pad_t, pad_b = 56, 108, 52
    legend_w = 276
    plot_x0, plot_y0 = pad_l, pad_t
    plot_x1, plot_y1 = W - legend_w - 36, H - pad_b
    pw, ph = plot_x1 - plot_x0, plot_y1 - plot_y0

    # Subtle frame and faint crosshair grid
    grid = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    gd.rounded_rectangle([plot_x0 - 14, plot_y0 - 14, plot_x1 + 14, plot_y1 + 14], radius=14, fill=(24, 24, 27, 255), outline=(42, 42, 48, 255), width=1)
    for frac in (0.25, 0.5, 0.75):
        gx = int(plot_x0 + pw * frac)
        gy = int(plot_y0 + ph * frac)
        gd.line([(gx, plot_y0 - 10), (gx, plot_y1 + 10)], fill=(34, 34, 40, 180), width=1)
        gd.line([(plot_x0 - 10, gy), (plot_x1 + 10, gy)], fill=(34, 34, 40, 180), width=1)
    img = Image.alpha_composite(img, grid)

    # Collect valid points (tier >= 1)
    pts = []
    sc_counts = [0] * 18
    tier_counts = [0] * 4
    id_to_pt: dict[str, tuple[float, float, int, str]] = {}
    for fr in parsed["fonts"]:
        t = fr["tier"]
        tier_counts[t] += 1
        sc = fr["subclass"]
        sc_counts[sc] += 1
        if t == 0:
            continue
        e = hash_to_entry[fr["id_hash"]]
        nx = (fr["map_x"] - 1000.0) / 63535.0
        ny = (fr["map_y"] - 1000.0) / 63535.0
        nx = float(np.clip(nx, 0.0, 1.0))
        ny = float(np.clip(ny, 0.0, 1.0))
        px = plot_x0 + 28 + nx * (pw - 56)
        py = plot_y0 + 28 + (1.0 - ny) * (ph - 56)
        pts.append((t, sc, px, py, e["id"], e["name"]))
        id_to_pt[e["id"]] = (px, py, sc, e["name"])

    # Draw dots supersampled: tier 1 -> tier 2 -> tier 3 (with soft glow halo)
    dot_ss = Image.new("RGBA", (W * SS, H * SS), (0, 0, 0, 0))
    dd = ImageDraw.Draw(dot_ss)
    for t_pass in (1, 2, 3):
        for t, sc, px, py, fid, _ in pts:
            if t != t_pass:
                continue
            r, g, b = _hex_rgb(SUBCLASS_COLORS[sc])
            sx, sy = px * SS, py * SS
            if t == 1:
                rad = 2.6 * SS
                dd.ellipse([sx - rad, sy - rad, sx + rad, sy + rad], fill=(r, g, b, 78))
            elif t == 2:
                rad = 3.5 * SS
                dd.ellipse([sx - rad, sy - rad, sx + rad, sy + rad], fill=(r, g, b, 155))
            else:
                hr = 8.5 * SS
                dd.ellipse([sx - hr, sy - hr, sx + hr, sy + hr], fill=(r, g, b, 42))
                rad = 5.0 * SS
                dd.ellipse([sx - rad, sy - rad, sx + rad, sy + rad], fill=(r, g, b, 245), outline=(245, 245, 250, 210), width=int(1.2 * SS))
    dot_layer = dot_ss.resize((W, H), Image.Resampling.LANCZOS)
    img = Image.alpha_composite(img, dot_layer)

    # Fonts for crisp typography
    f_title = _load_ui_font(repo_root, 30, 650)
    f_sub = _load_ui_font(repo_root, 16, 400)
    f_lbl = _load_ui_font(repo_root, 15, 560)
    f_leg_h = _load_ui_font(repo_root, 13, 650)
    f_leg = _load_ui_font(repo_root, 15, 450)
    f_leg_n = _load_ui_font(repo_root, 13, 450)

    # Place ~35 famous font labels cleanly with deterministic force-repulsion + greedy fallback (zero overlap!)
    chosen = []
    for fid in MAP_LABEL_IDS:
        if fid in id_to_pt:
            px, py, sc, name = id_to_pt[fid]
            bb = f_lbl.getbbox(name)
            tw = (bb[2] - bb[0]) + 14
            th = (bb[3] - bb[1]) + 8
            chosen.append({"id": fid, "name": name, "ax": px, "ay": py, "sc": sc, "w": float(tw), "h": float(th)})

    # Initialize label centers radially away from local crowd
    m = len(chosen)
    cx = np.array([c["ax"] for c in chosen], dtype=np.float64)
    cy = np.array([c["ay"] for c in chosen], dtype=np.float64)
    ax = cx.copy()
    ay = cy.copy()
    lw = np.array([c["w"] for c in chosen], dtype=np.float64)
    lh = np.array([c["h"] for c in chosen], dtype=np.float64)

    for i in range(m):
        ang = (i * 2.39996) % (2 * math.pi)
        # Bias outward from plot centroid
        dx = ax[i] - (plot_x0 + pw * 0.5)
        dy = ay[i] - (plot_y0 + ph * 0.5)
        if abs(dx) + abs(dy) > 1:
            ang = math.atan2(dy, dx) + ((i % 5) - 2) * 0.35
        cx[i] = ax[i] + math.cos(ang) * (lw[i] * 0.5 + 16.0)
        cy[i] = ay[i] + math.sin(ang) * (lh[i] * 0.5 + 14.0)

    # Iterative overlap-removal + anchor-spring relaxation
    bx0, by0, bx1, by1 = plot_x0 + 4, plot_y0 + 4, plot_x1 - 4, plot_y1 - 4
    margin = 5.0
    for it in range(600):
        # Gentle pull toward anchor (outside a small clearance ring)
        for i in range(m):
            dx = ax[i] - cx[i]
            dy = ay[i] - cy[i]
            dist = math.hypot(dx, dy)
            target = min(lw[i] * 0.5 + 14.0, 56.0)
            if dist > target:
                pull = 0.045 * (dist - target) / dist
                cx[i] += dx * pull
                cy[i] += dy * pull
            # Repel label box from ALL anchor dots so labels don't cover pinned dots
            for j in range(m):
                ox = (lw[i] * 0.5 + 9.0) - abs(cx[i] - ax[j])
                oy = (lh[i] * 0.5 + 8.0) - abs(cy[i] - ay[j])
                if ox > 0 and oy > 0:
                    if ox < oy:
                        cx[i] += (1.0 if cx[i] >= ax[j] else -1.0) * min(ox * 0.5, 4.0)
                    else:
                        cy[i] += (1.0 if cy[i] >= ay[j] else -1.0) * min(oy * 0.5, 4.0)
        # Pairwise box-box separation
        moved = False
        for i in range(m):
            for j in range(i + 1, m):
                dx = cx[j] - cx[i]
                dy = cy[j] - cy[i]
                ox = (lw[i] + lw[j]) * 0.5 + margin - abs(dx)
                oy = (lh[i] + lh[j]) * 0.5 + margin - abs(dy)
                if ox > 0 and oy > 0:
                    moved = True
                    if ox < oy:
                        sgn = 1.0 if dx >= 0 else -1.0
                        push = ox * 0.52 + 0.3
                        cx[i] -= sgn * push
                        cx[j] += sgn * push
                    else:
                        sgn = 1.0 if dy >= 0 else -1.0
                        push = oy * 0.52 + 0.3
                        cy[i] -= sgn * push
                        cy[j] += sgn * push
        # Clamp inside plot box
        for i in range(m):
            cx[i] = min(bx1 - lw[i] * 0.5, max(bx0 + lw[i] * 0.5, cx[i]))
            cy[i] = min(by1 - lh[i] * 0.5, max(by0 + lh[i] * 0.5, cy[i]))
        if it > 180 and not moved:
            break

    # Final hard de-overlap pass (no anchor pull)
    for _ in range(120):
        any_ov = False
        for i in range(m):
            for j in range(i + 1, m):
                dx = cx[j] - cx[i]
                dy = cy[j] - cy[i]
                ox = (lw[i] + lw[j]) * 0.5 + 4.0 - abs(dx)
                oy = (lh[i] + lh[j]) * 0.5 + 4.0 - abs(dy)
                if ox > 0 and oy > 0:
                    any_ov = True
                    if ox < oy:
                        sgn = 1.0 if dx >= 0 else -1.0
                        cx[i] -= sgn * (ox * 0.55)
                        cx[j] += sgn * (ox * 0.55)
                    else:
                        sgn = 1.0 if dy >= 0 else -1.0
                        cy[i] -= sgn * (oy * 0.55)
                        cy[j] += sgn * (oy * 0.55)
            cx[i] = min(bx1 - lw[i] * 0.5, max(bx0 + lw[i] * 0.5, cx[i]))
            cy[i] = min(by1 - lh[i] * 0.5, max(by0 + lh[i] * 0.5, cy[i]))
        if not any_ov:
            break

    # Draw leader lines, anchor rings, and crisp pill labels
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(ov)
    for i, c in enumerate(chosen):
        r, g, b = _hex_rgb(SUBCLASS_COLORS[c["sc"]])
        rx0, ry0 = cx[i] - lw[i] * 0.5, cy[i] - lh[i] * 0.5
        rx1, ry1 = cx[i] + lw[i] * 0.5, cy[i] + lh[i] * 0.5
        # Nearest point on pill rect to anchor
        nx = min(rx1, max(rx0, ax[i]))
        ny = min(ry1, max(ry0, ay[i]))
        od.line([(ax[i], ay[i]), (nx, ny)], fill=(r, g, b, 150), width=1)
        od.ellipse([ax[i] - 5.5, ay[i] - 5.5, ax[i] + 5.5, ay[i] + 5.5], fill=(r, g, b, 255), outline=(255, 255, 255, 240), width=2)

    for i, c in enumerate(chosen):
        r, g, b = _hex_rgb(SUBCLASS_COLORS[c["sc"]])
        rx0, ry0 = cx[i] - lw[i] * 0.5, cy[i] - lh[i] * 0.5
        rx1, ry1 = cx[i] + lw[i] * 0.5, cy[i] + lh[i] * 0.5
        od.rounded_rectangle([rx0, ry0, rx1, ry1], radius=5, fill=(18, 18, 21, 224), outline=(r, g, b, 165), width=1)
        bb = f_lbl.getbbox(c["name"])
        tx = cx[i] - (bb[2] - bb[0]) * 0.5 - bb[0]
        ty = cy[i] - (bb[3] - bb[1]) * 0.5 - bb[1]
        od.text((tx, ty), c["name"], font=f_lbl, fill=(244, 244, 247, 255))

    # Header
    valid_n = tier_counts[1] + tier_counts[2] + tier_counts[3]
    od.text((pad_l - 12, 28), "Bleed — Font Vibe Map (2D UMAP)", font=f_title, fill=(244, 244, 246, 255))
    od.text(
        (pad_l - 12, 66),
        f"SigLIP 2 (384×384) · 32-D PCA + 16 calibrated axes · {valid_n:,} valid rendered fonts ({tier_counts[3]} curated, {tier_counts[2]:,} good, {tier_counts[1]:,} catalog)",
        font=f_sub,
        fill=(152, 152, 164, 255),
    )

    # Legend (right column)
    lx = W - legend_w
    ly = plot_y0 - 6
    od.text((lx, ly), "SUBCLASSES", font=f_leg_h, fill=(140, 140, 152, 255))
    ly += 28
    for sc in range(17):  # 0..16 plotted (17 = hidden/symbol)
        r, g, b = _hex_rgb(SUBCLASS_COLORS[sc])
        od.ellipse([lx, ly + 4, lx + 11, ly + 15], fill=(r, g, b, 245))
        od.text((lx + 20, ly), SUBCLASS_NAMES[sc], font=f_leg, fill=(224, 224, 230, 255))
        cnt_s = str(sc_counts[sc])
        cbb = f_leg_n.getbbox(cnt_s)
        od.text((W - 42 - (cbb[2] - cbb[0]), ly + 2), cnt_s, font=f_leg_n, fill=(130, 130, 142, 255))
        ly += 34

    # Tier key
    ly += 26
    od.line([(lx, ly - 12), (W - 42, ly - 12)], fill=(42, 42, 48, 255), width=1)
    od.text((lx, ly), "QUALITY TIERS", font=f_leg_h, fill=(140, 140, 152, 255))
    ly += 30
    tier_items = [
        ("Tier 3 · Curated", tier_counts[3], 5.5, (235, 235, 245, 250), True),
        ("Tier 2 · Good", tier_counts[2], 3.8, (185, 185, 200, 175), False),
        ("Tier 1 · Catalog", tier_counts[1], 2.8, (140, 140, 155, 95), False),
        ("Tier 0 · Hidden / Symbol", tier_counts[0], 0.0, (90, 90, 100, 140), False),
    ]
    for label, cnt, rad, col, ring in tier_items:
        if rad > 0:
            od.ellipse(
                [lx + 6 - rad, ly + 10 - rad, lx + 6 + rad, ly + 10 + rad],
                fill=col,
                outline=(255, 255, 255, 230) if ring else None,
                width=1 if ring else 0,
            )
        else:
            od.line([(lx + 2, ly + 10), (lx + 10, ly + 10)], fill=col, width=2)
        od.text((lx + 20, ly), label, font=f_leg, fill=(210, 210, 218, 255))
        cnt_s = str(cnt)
        cbb = f_leg_n.getbbox(cnt_s)
        od.text((W - 42 - (cbb[2] - cbb[0]), ly + 2), cnt_s, font=f_leg_n, fill=(130, 130, 142, 255))
        ly += 32

    img = Image.alpha_composite(img, ov).convert("RGB")
    map_out.parent.mkdir(parents=True, exist_ok=True)
    img.save(map_out, format="PNG", optimize=True)
    print(f"[plot] Saved {map_out} ({W}x{H}, {len(chosen)} labels, {map_out.stat().st_size:,} B)", flush=True)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description="Build BDFV v1 font-vibe ML index")
    ap.add_argument("--catalog", type=Path, default=repo_root / "web/public/data/fonts-catalog.json")
    ap.add_argument("--out", type=Path, default=repo_root / "web/public/data/fonts-vibe.bin")
    ap.add_argument("--map-out", type=Path, default=repo_root / ".qa/font-vibe-map.png")
    ap.add_argument("--work-dir", type=Path, required=True, help="Temporary cache directory (fonts, PNGs, embeddings)")
    ap.add_argument("--stage", default="all", help="Comma-separated: fetch,render,embed,index,plot or all")
    ap.add_argument("--model", default=None, help="Preferred HuggingFace VLM model id")
    ap.add_argument("--fetch-cap", type=float, default=220.0, help="Max total fetch time in seconds")
    ap.add_argument("--render-workers", type=int, default=10)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--max-vocab", type=int, default=1800)
    ap.add_argument("--whiten-power", type=float, default=0.35)
    ap.add_argument("--whiten-eps", type=float, default=0.06)
    ap.add_argument("--txt-proj", choices=["direct", "ridge", "ridge_blend"], default="ridge_blend")
    ap.add_argument("--clean", action="store_true", help="Remove --work-dir on completion")
    args = ap.parse_args()

    stages = ["fetch", "render", "embed", "index", "plot"] if args.stage == "all" else [s.strip() for s in args.stage.split(",") if s.strip()]
    args.work_dir.mkdir(parents=True, exist_ok=True)
    catalog = json.loads(args.catalog.read_text())
    print(f"[init] Catalog: {len(catalog['fonts'])} fonts | stages={stages} | work={args.work_dir}", flush=True)

    if "fetch" in stages:
        asyncio.run(
            _run_fetch(
                catalog,
                repo_root,
                args.work_dir / "fonts",
                args.work_dir / "fetch_manifest.json",
                args.fetch_cap,
            )
        )
    if "render" in stages:
        stage_render(catalog, args.work_dir, workers=args.render_workers)
    if "embed" in stages:
        stage_embed(catalog, args.work_dir, preferred_model=args.model, batch_size=args.batch_size)
    if "index" in stages:
        stage_index(
            catalog,
            args.work_dir,
            args.out,
            max_vocab=args.max_vocab,
            whiten_power=args.whiten_power,
            whiten_eps_frac=args.whiten_eps,
            txt_proj_mode=args.txt_proj,
        )
    if "plot" in stages:
        stage_plot(catalog, repo_root, args.out, args.map_out)

    if args.clean:
        shutil.rmtree(args.work_dir, ignore_errors=True)
        print(f"[clean] Removed {args.work_dir}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())