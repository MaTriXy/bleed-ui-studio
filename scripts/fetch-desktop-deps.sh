#!/usr/bin/env bash
# Downloads and SHA-256-verifies the pinned Dawn (WebGPU) release for macOS ARM64
# or Linux x86_64, and stages real files (no symlinks) into
# apps/desktop/bleed/third_party/dawn. Blood refuses symlink components in
# include_dirs/lib_dirs and link paths outside the package directory.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DAWN_TAG="v20261208.191541"
DAWN_REV="7e347c06066e20a4a670bb428a65c675ea0bcf5f"
DAWN_BASE_URL="https://github.com/google/dawn/releases/download/${DAWN_TAG}"

DAWN_MACOS_ARM64_ARCHIVE="Dawn-${DAWN_REV}-macos-latest-Release.tar.gz"
DAWN_MACOS_ARM64_SHA256="5da4258523ce90fff1b81ac405f01a31965cb09a369d1d6b84cfd2ff9444fd50"

DAWN_LINUX_X64_ARCHIVE="Dawn-${DAWN_REV}-ubuntu-latest-Release.tar.gz"
DAWN_LINUX_X64_SHA256="474cba0ceda436542886c0c253f4a0d0ddb5342a9d015b841314697302a79821"

CACHE_DIR="${BLEED_DEPS_CACHE:-${ROOT}/.blood/deps-cache}"
DEST_DIR="${ROOT}/apps/desktop/bleed/third_party/dawn"
FORCE=0
PLATFORM=""

while (($#)); do
    case "$1" in
        --cache-dir) CACHE_DIR="${2:?expected directory}"; shift ;;
        --dest) DEST_DIR="${2:?expected directory}"; shift ;;
        --platform) PLATFORM="${2:?expected macos-arm64 or linux-x86_64}"; shift ;;
        --force) FORCE=1 ;;
        -h|--help)
            echo "usage: scripts/fetch-desktop-deps.sh [--platform macos-arm64|linux-x86_64] [--cache-dir DIR] [--dest DIR] [--force]"
            exit 0
            ;;
        *) echo "error: unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

if [[ -z "$PLATFORM" ]]; then
    os="$(uname -s)"
    arch="$(uname -m)"
    case "${os}:${arch}" in
        Darwin:arm64) PLATFORM="macos-arm64" ;;
        Linux:x86_64) PLATFORM="linux-x86_64" ;;
        *) echo "error: unsupported host ${os}/${arch} (expected macOS arm64 or Linux x86_64)" >&2; exit 1 ;;
    esac
fi

case "$PLATFORM" in
    macos-arm64)
        ARCHIVE="$DAWN_MACOS_ARM64_ARCHIVE"
        EXPECTED_SHA="$DAWN_MACOS_ARM64_SHA256"
        PREFIX="Dawn-${DAWN_REV}-macos-latest-Release"
        ;;
    linux-x86_64)
        ARCHIVE="$DAWN_LINUX_X64_ARCHIVE"
        EXPECTED_SHA="$DAWN_LINUX_X64_SHA256"
        PREFIX="Dawn-${DAWN_REV}-ubuntu-latest-Release"
        ;;
    *) echo "error: unsupported --platform: $PLATFORM" >&2; exit 2 ;;
esac

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print tolower($1)}'
    else
        shasum -a 256 "$1" | awk '{print tolower($1)}'
    fi
}

verify_sha() {
    local file="$1" want="$2" got
    got="$(sha256_of "$file")"
    if [[ "$got" != "$want" ]]; then
        echo "error: SHA-256 mismatch for $file (expected $want, got $got)" >&2
        return 1
    fi
}

# Optional direct peer transport. The relay works without a native WebRTC library.
if [[ "${BLEED_DESKTOP_RTC:-0}" == 1 ]]; then
    RTC_REV=af4d275e6a61ba3da7ed83dec8d2edb63f51a2bc
    RTC_SRC="$CACHE_DIR/libdatachannel-$RTC_REV"
    RTC_LIB=libdatachannel.so
    [[ "$PLATFORM" != macos-arm64 ]] || RTC_LIB=libdatachannel.dylib
    mkdir -p "$CACHE_DIR"
    if [[ ! -d "$RTC_SRC/.git" ]]; then
        git clone --quiet --depth 1 --branch v0.25.0 https://github.com/paullouisageneau/libdatachannel.git "$RTC_SRC"
    fi
    [[ "$(git -C "$RTC_SRC" rev-parse HEAD)" == "$RTC_REV" ]] || { echo "error: unexpected libdatachannel revision" >&2; exit 1; }
    git -C "$RTC_SRC" submodule update --init --depth 1 -- deps/plog deps/libjuice deps/usrsctp
    cmake -S "$RTC_SRC" -B "$RTC_SRC/build" -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=ON -DOPENSSL_USE_STATIC_LIBS=ON -DNO_MEDIA=ON -DNO_WEBSOCKET=ON -DNO_TESTS=ON -DNO_EXAMPLES=ON
    cmake --build "$RTC_SRC/build" --target datachannel --parallel 4
    mkdir -p "$(dirname "$DEST_DIR")"
    cp -fL "$RTC_SRC/build/$RTC_LIB" "$(dirname "$DEST_DIR")/$RTC_LIB"
fi

STAMP="${DAWN_TAG}:${PLATFORM}:${EXPECTED_SHA}"
if (( ! FORCE )) && [[ ! -L "$DEST_DIR" ]] && [[ -f "$DEST_DIR/lib/libwebgpu_dawn.a" ]] \
   && [[ -f "$DEST_DIR/include/webgpu/webgpu.h" ]] \
   && [[ "$(cat "$DEST_DIR/.stamp" 2>/dev/null || true)" == "$STAMP" ]]; then
    echo "dawn already staged: $DEST_DIR ($DAWN_TAG, $PLATFORM)"
    exit 0
fi

mkdir -p "$CACHE_DIR"
TAR_PATH="${CACHE_DIR}/${ARCHIVE}"
if [[ -f "$TAR_PATH" ]]; then
    if ! verify_sha "$TAR_PATH" "$EXPECTED_SHA"; then
        rm -f "$TAR_PATH"
    fi
fi
if [[ ! -f "$TAR_PATH" ]]; then
    PART="${TAR_PATH}.part.$$"
    trap 'rm -f "$PART"' EXIT
    echo "downloading ${DAWN_BASE_URL}/${ARCHIVE}"
    curl -fsSL --retry 3 --retry-delay 2 -o "$PART" "${DAWN_BASE_URL}/${ARCHIVE}"
    verify_sha "$PART" "$EXPECTED_SHA"
    mv "$PART" "$TAR_PATH"
    trap - EXIT
fi

TMP_DIR="$(mktemp -d "${CACHE_DIR}/extract.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
tar -xzf "$TAR_PATH" -C "$TMP_DIR"

SRC="${TMP_DIR}/${PREFIX}"
LIB="$SRC/lib"
if [[ "$PLATFORM" == linux-x86_64 ]]; then LIB="$SRC/lib64"; fi
if [[ ! -f "$LIB/libwebgpu_dawn.a" ]]; then
    echo "error: libwebgpu_dawn.a missing from ${ARCHIVE}" >&2
    exit 1
fi

if [[ -L "$DEST_DIR" ]]; then rm -f "$DEST_DIR"; else rm -rf "$DEST_DIR"; fi
mkdir -p "$DEST_DIR/include" "$DEST_DIR/lib"
cp -RL "$SRC/include/dawn" "$DEST_DIR/include/dawn"
cp -RL "$SRC/include/webgpu" "$DEST_DIR/include/webgpu"
cp -fL "$LIB/libwebgpu_dawn.a" "$DEST_DIR/lib/libwebgpu_dawn.a"
if [[ -d "$LIB/cmake" ]]; then
    cp -RL "$LIB/cmake" "$DEST_DIR/lib/cmake"
fi

# Verify zero symlinks remain inside the staged directory.
if [[ -n "$(find "$DEST_DIR" -type l -print -quit)" ]]; then
    echo "error: unexpected symlink inside $DEST_DIR" >&2
    exit 1
fi

printf '%s\n' "$STAMP" > "$DEST_DIR/.stamp"
echo "staged $DEST_DIR ($DAWN_TAG, $PLATFORM, sha256=${EXPECTED_SHA})"