#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds Mozilla's translation engine (Bergamot, with Marian) as
# WebAssembly, one build for every Mac, as Firefox's is built, with two
# patches (see patches/translation). Run by scripts/build.mjs, which sets
# SOURCES, BUILD, STAGE and TARGET.
#
# Emscripten 3.1.8 is what Mozilla builds with. It is installed into
# $EMSDK (by default work/emsdk) from the emsdk commit pinned below, and
# its licences are collected with the engine's: its C and C++ libraries
# are compiled in.
set -euo pipefail

[ "$TARGET" = wasm ] || { echo "No build for $TARGET" >&2; exit 1; }
EMSDK_COMMIT=2346baa7bb44a4a0571cc75f1986ab9aaa35aa03
EMSCRIPTEN_VERSION=3.1.8
EMSDK="${EMSDK:-$(cd "$SOURCES/../.." && pwd)/emsdk}"

if [ ! -x "$EMSDK/upstream/emscripten/emcc" ]; then
  rm -rf "$EMSDK"
  git clone --quiet https://github.com/emscripten-core/emsdk.git "$EMSDK"
  git -C "$EMSDK" -c advice.detachedHead=false checkout --quiet "$EMSDK_COMMIT"
  "$EMSDK/emsdk" install "$EMSCRIPTEN_VERSION"
fi
"$EMSDK/emsdk" activate "$EMSCRIPTEN_VERSION" >/dev/null
# shellcheck disable=SC1091
source "$EMSDK/emsdk_env.sh" >/dev/null 2>&1
# On a Mac without Rosetta, Emscripten 3.1.8's own Node (Intel only) can't
# run: NODE names another.
[ -n "${NODE:-}" ] && export EM_NODE_JS="$NODE"

inference="$SOURCES/translations/inference"
emcmake cmake -S "$inference" -B "$BUILD" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
  -DCOMPILE_WASM=on \
  -DWORMHOLE=off
cmake --build "$BUILD"
# Lets the engine find its matrix multiplication, as Mozilla's build does.
bash "$inference/wasm/patch-artifacts-import-gemm-module.sh" "$BUILD"

mkdir -p "$STAGE"
cp "$BUILD/bergamot-translator.js" "$BUILD/bergamot-translator.wasm" "$STAGE/"
