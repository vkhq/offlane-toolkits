#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds llama-completion and llama-tokenize for a Mac: no server, no RPC,
# no HTTPS (so no model downloads). Run by scripts/build.mjs, which sets
# SOURCES, BUILD, STAGE and TARGET.
set -euo pipefail

case "$TARGET" in
  mac-arm64) arch=arm64 metal=ON cpu=() ;;
  # Intel: no Metal; AVX2, as for whisper.
  mac-x64) arch=x86_64 metal=OFF cpu=(-DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON) ;;
  *) echo "No build for $TARGET" >&2; exit 1 ;;
esac

cmake -S "$SOURCES/llama.cpp" -B "$BUILD" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES="$arch" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF \
  -DGGML_METAL="$metal" \
  -DGGML_METAL_EMBED_LIBRARY="$metal" \
  -DGGML_BLAS=ON \
  -DGGML_OPENMP=OFF \
  -DGGML_RPC=OFF \
  ${cpu[@]+"${cpu[@]}"} \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF \
  -DLLAMA_BUILD_SERVER=OFF \
  -DLLAMA_BUILD_APP=OFF \
  -DLLAMA_BUILD_UI=OFF \
  -DLLAMA_CONNECT=OFF \
  -DLLAMA_OPENSSL=OFF \
  -DLLAMA_SUBPROCESS=OFF \
  -DLLAMA_LLGUIDANCE=OFF
cmake --build "$BUILD" --target llama-completion llama-tokenize

mkdir -p "$STAGE/bin"
for program in llama-completion llama-tokenize; do
  cp "$BUILD/bin/$program" "$STAGE/bin/"
  strip -x "$STAGE/bin/$program"
done
