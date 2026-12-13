#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds offlane-raw, the small program Offlane reads camera RAW files with:
# LibRaw, and libjpeg-turbo for lossy DNGs, linked in, so it needs only what
# macOS has. No H.265: LibRaw has no decoder for it, and the previews some
# cameras save in it are never taken out. Run by scripts/build.mjs, which
# sets SOURCES, BUILD, STAGE and TARGET.
#
# TARGET=fuzz builds the fuzzer instead, with Clang's sanitizers, into
# STAGE/offlane-raw-fuzz (see fuzz.sh).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
settings=(-G Ninja -DCMAKE_BUILD_TYPE=Release)
extra=()
case "$TARGET" in
  mac-arm64) settings+=(-DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0) ;;
  # LibRaw's decoders let numbers shift and overflow, as dcraw's did, and
  # read them from odd addresses: no fault here. What reads or writes out
  # of bounds always is.
  fuzz) extra=(-DFUZZ=ON "-DFUZZ_ALLOW=alignment,shift,signed-integer-overflow,float-cast-overflow,float-divide-by-zero,enum,bool") ;;
  *) echo "No build for $TARGET" >&2; exit 1 ;;
esac

cmake -S "$SOURCES/libjpeg-turbo" -B "$BUILD/jpeg" "${settings[@]}" \
  -DCMAKE_INSTALL_PREFIX="$BUILD/jpeg-installed" \
  -DCMAKE_INSTALL_LIBDIR=lib \
  -DENABLE_SHARED=OFF \
  -DWITH_TURBOJPEG=OFF \
  -DWITH_TOOLS=OFF \
  -DWITH_TESTS=OFF \
  -DREQUIRE_SIMD=OFF
cmake --build "$BUILD/jpeg" --target install

cmake -S "$here/offlane-raw" -B "$BUILD/raw" "${settings[@]}" ${extra[@]+"${extra[@]}"} \
  -DLIBRAW="$SOURCES/LibRaw" \
  -DJPEG_INCLUDE_DIR="$BUILD/jpeg-installed/include" \
  -DJPEG_LIBRARY="$BUILD/jpeg-installed/lib/libjpeg.a"
cmake --build "$BUILD/raw"

if [ "$TARGET" = fuzz ]; then
  mkdir -p "$STAGE"
  cp "$BUILD/raw/offlane-raw" "$STAGE/offlane-raw-fuzz"
  exit 0
fi
mkdir -p "$STAGE/bin"
cp "$BUILD/raw/offlane-raw" "$STAGE/bin/"
strip -x "$STAGE/bin/offlane-raw"
# Stripping undoes the linker's ad hoc signature, without which Apple
# silicon won't run it; publishing signs it with the Developer ID.
codesign --force --sign - "$STAGE/bin/offlane-raw"
