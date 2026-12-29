#!/usr/bin/env bash
# Builds and signs Bleed.app from the existing target/blood-design and dist/.
# Run scripts/build.sh first if either is missing. Never notarizes or installs.
set -euo pipefail
umask 022

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

OUT="target"
SLIM=0
ADHOC=0

usage() {
  cat <<'EOF'
usage: scripts/build-macos-app.sh [options]

  --slim       Leave out the high-quality background-removal model (43 MB)
  --adhoc      Sign ad hoc, even when a Developer ID identity is available
  --out DIR    Output directory for Bleed.app (default: target)
  -h, --help   Show this help

Environment:
  CODESIGN_IDENTITY  Signing identity (default: first Developer ID Application)
  NOTARIZE=1         Sign with a secure timestamp, ready for notarization
EOF
}

die() { echo "error: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --slim)  SLIM=1 ;;
    --adhoc) ADHOC=1 ;;
    --out)
      [ $# -ge 2 ] && [ -n "$2" ] || die "--out requires a directory"
      OUT="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown flag '$1'" ;;
  esac
  shift
done

SRC="apps/desktop/macos"
CLI="target/blood-design"
ICON_SVG="web/public/brand/app-icon.svg"
[ "$(uname -s)" = "Darwin" ] || die "Bleed.app can only be built on macOS"
[ -x "$CLI" ] || die "$CLI is missing; run scripts/build.sh"
[ -f dist/app.html ] && [ -f dist/editor.wasm ] || die "dist/ is missing; run scripts/build.sh"

IDENTITY="${CODESIGN_IDENTITY:-}"
if [ "$ADHOC" -eq 1 ]; then
  IDENTITY="-"
elif [ -z "$IDENTITY" ]; then
  IDENTITY="$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p' | head -n 1)"
  [ -n "$IDENTITY" ] || IDENTITY="-"
fi
TIMESTAMP="--timestamp=none"
if [ "${NOTARIZE:-0}" = "1" ]; then
  [ "$IDENTITY" != "-" ] || die "NOTARIZE=1 needs a Developer ID identity"
  TIMESTAMP="--timestamp"
fi

mkdir -p "$OUT"
WORK="$(mktemp -d "$OUT/.bleed-app.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
APP="$WORK/Bleed.app"
# The CLI lives in Helpers: MacOS/bleed and MacOS/Bleed are the same file on case-insensitive APFS.
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Helpers" "$APP/Contents/Resources"

echo "==> Compiling"
/usr/bin/swiftc -O -swift-version 6 -parse-as-library -module-name Bleed \
  -target arm64-apple-macos15.0 "$SRC"/*.swift -o "$APP/Contents/MacOS/Bleed"

echo "==> Drawing AppIcon.icns"
cat > "$WORK/icon.swift" <<'EOF'
import AppKit

// Renders the SVG at every iconset size on Apple's grid: an 824 pt body centered on a 1024 pt canvas.
let art = NSImage(contentsOfFile: CommandLine.arguments[1])!
let folder = URL(fileURLWithPath: CommandLine.arguments[2])
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = points * scale
        let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        )!.retagging(with: .sRGB)!
        let context = NSGraphicsContext(bitmapImageRep: bitmap)!
        NSGraphicsContext.current = context
        let side = CGFloat(pixels), inset = (side * 100 / 1024).rounded()
        art.draw(in: NSRect(x: inset, y: inset, width: side - 2 * inset, height: side - 2 * inset))
        context.flushGraphics()
        let name = "icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"
        try! bitmap.representation(using: .png, properties: [:])!.write(to: folder.appendingPathComponent(name))
    }
}
EOF
mkdir "$WORK/AppIcon.iconset"
/usr/bin/swiftc "$WORK/icon.swift" -o "$WORK/icon"
"$WORK/icon" "$ICON_SVG" "$WORK/AppIcon.iconset"
iconutil -c icns "$WORK/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

echo "==> Assembling"
cp "$SRC/Info.plist" "$APP/Contents/Info.plist"
plutil -lint -s "$APP/Contents/Info.plist"
cp "$CLI" "$APP/Contents/Helpers/bleed"
cp -R dist "$APP/Contents/Resources/dist"
find "$APP/Contents/Resources/dist" -name .DS_Store -delete
[ "$SLIM" -eq 0 ] || rm -f "$APP"/Contents/Resources/dist/data/models/birefnet-*
chmod -R u+rwX,go+rX "$APP"
xattr -cr "$APP"

echo "==> Signing with $IDENTITY"
codesign --force --options runtime "$TIMESTAMP" --identifier build.bleed.cli --sign "$IDENTITY" "$APP/Contents/Helpers/bleed"
codesign --force --options runtime "$TIMESTAMP" --sign "$IDENTITY" "$APP"
codesign --verify --deep --strict "$APP"

rm -rf "$OUT/Bleed.app"
mv "$APP" "$OUT/Bleed.app"
echo "==> $OUT/Bleed.app ($(du -sh "$OUT/Bleed.app" | cut -f1 | tr -d ' '))"
