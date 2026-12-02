#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds tesseract for a Mac as one program: libpng and Leptonica (PNG
# only) linked in, macOS's own zlib; no training tools, no network (curl),
# no archives, no TIFF, no OpenMP. Run by scripts/build.mjs, which sets
# SOURCES, BUILD, STAGE and TARGET.
set -euo pipefail

case "$TARGET" in
  mac-arm64) arch=arm64 processor=arm64 ;;
  # Tesseract picks AVX, AVX2 or FMA at run time, so Intel needs no more.
  mac-x64) arch=x86_64 processor=x86_64 ;;
  *) echo "No build for $TARGET" >&2; exit 1 ;;
esac

prefix="$BUILD/prefix"
# Tesseract picks its SIMD code by the processor it is built on, and its
# checks run what they build: build each target on its own kind of Mac.
if [ "$(uname -m)" != "$processor" ]; then
  echo "Build Tesseract for $TARGET on a $processor Mac." >&2
  exit 1
fi
common=(
  -G Ninja
  -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_OSX_ARCHITECTURES="$arch"
  -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0
  -DBUILD_SHARED_LIBS=OFF
  -DCMAKE_INSTALL_PREFIX="$prefix"
  -DCMAKE_PREFIX_PATH="$prefix"
  -DCMAKE_MAKE_PROGRAM="$(command -v ninja)"
  # Only what is built here: never a library Homebrew has on the runner
  # (scripts/check.mjs refuses a program that links to one anyway).
  -DCMAKE_IGNORE_PREFIX_PATH="/opt/homebrew;/usr/local"
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5
)

cmake -S "$SOURCES/libpng" -B "$BUILD/libpng" "${common[@]}" \
  -DPNG_SHARED=OFF -DPNG_TESTS=OFF -DPNG_TOOLS=OFF -DPNG_FRAMEWORK=OFF
cmake --build "$BUILD/libpng" --target install

cmake -S "$SOURCES/leptonica" -B "$BUILD/leptonica" "${common[@]}" \
  -DSW_BUILD=OFF -DBUILD_PROG=OFF \
  -DENABLE_PNG=ON -DENABLE_ZLIB=ON \
  -DENABLE_JPEG=OFF -DENABLE_TIFF=OFF -DENABLE_WEBP=OFF \
  -DENABLE_OPENJPEG=OFF -DENABLE_GIF=OFF
cmake --build "$BUILD/leptonica" --target install

cmake -S "$SOURCES/tesseract" -B "$BUILD/tesseract" "${common[@]}" \
  -DLeptonica_DIR="$prefix/lib/cmake/leptonica" \
  -DBUILD_TRAINING_TOOLS=OFF -DBUILD_TESTS=OFF \
  -DDISABLE_CURL=ON -DDISABLE_ARCHIVE=ON -DDISABLE_TIFF=ON \
  -DGRAPHICS_DISABLED=ON -DOPENMP_BUILD=OFF -DENABLE_OPENCL=OFF -DSW_BUILD=OFF
cmake --build "$BUILD/tesseract" --target tesseract

mkdir -p "$STAGE/bin"
cp "$BUILD/tesseract/bin/tesseract" "$STAGE/bin/"
strip -x "$STAGE/bin/tesseract"
