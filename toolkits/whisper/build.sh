#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds whisper-cli, one program with no network features, for a Mac.
# Run by scripts/build.mjs, which sets SOURCES, BUILD, STAGE and TARGET.
set -euo pipefail

case "$TARGET" in
  mac-arm64) arch=arm64 metal=ON cpu=() ;;
  # Intel: no Metal (ggml's Metal is for Apple's own GPUs); AVX2, which
  # every Intel Mac from 2013 on has, except the 2013 Mac Pro.
  mac-x64) arch=x86_64 metal=OFF cpu=(-DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON) ;;
  *) echo "No build for $TARGET" >&2; exit 1 ;;
esac

cmake -S "$SOURCES/whisper.cpp" -B "$BUILD" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES="$arch" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF \
  -DGGML_METAL="$metal" \
  -DGGML_METAL_EMBED_LIBRARY="$metal" \
  -DGGML_BLAS=ON \
  -DGGML_OPENMP=OFF \
  ${cpu[@]+"${cpu[@]}"} \
  -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_SERVER=OFF \
  -DWHISPER_CURL=OFF \
  -DWHISPER_SDL2=OFF
cmake --build "$BUILD" --target whisper-cli

mkdir -p "$STAGE/bin"
cp "$BUILD/bin/whisper-cli" "$STAGE/bin/"
strip -x "$STAGE/bin/whisper-cli"
