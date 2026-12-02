#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds ONNX Runtime's library (CPU only) and ort-run, the small program
# Offlane runs it with, for an Apple silicon Mac. Every download its build
# would make comes from the mirror fetch-sources.mjs filled, each checked
# against the SHA-1 its own cmake/deps.txt pins. Run by scripts/build.mjs,
# which sets SOURCES, BUILD, STAGE and TARGET.
set -euo pipefail

[ "$TARGET" = mac-arm64 ] || { echo "No build for $TARGET" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
ort="$SOURCES/onnxruntime"

cmake -S "$ort/cmake" -B "$BUILD/ort" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 \
  -DPython_EXECUTABLE="$(command -v python3)" \
  -DFETCHCONTENT_TRY_FIND_PACKAGE_MODE=NEVER \
  -DFETCHCONTENT_FULLY_DISCONNECTED=OFF \
  -Donnxruntime_CMAKE_DEPS_MIRROR_DIR="$SOURCES/onnxruntime-deps" \
  -Donnxruntime_BUILD_SHARED_LIB=ON \
  -Donnxruntime_BUILD_UNIT_TESTS=OFF \
  -Donnxruntime_BUILD_BENCHMARKS=OFF \
  -Donnxruntime_RUN_ONNX_TESTS=OFF \
  -Donnxruntime_ENABLE_PYTHON=OFF \
  -Donnxruntime_USE_TELEMETRY=OFF \
  -Donnxruntime_USE_XNNPACK=OFF \
  -Donnxruntime_USE_COREML=OFF \
  -Donnxruntime_USE_KLEIDIAI=OFF \
  -Donnxruntime_USE_WEBGPU=OFF
cmake --build "$BUILD/ort" --target onnxruntime

cmake -S "$here/ort-run" -B "$BUILD/ort-run" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 \
  -DORT_INCLUDE="$ort/include/onnxruntime/core/session" \
  -DORT_LIBRARY="$BUILD/ort/libonnxruntime.dylib"
cmake --build "$BUILD/ort-run"

mkdir -p "$STAGE/bin" "$STAGE/lib"
cp "$BUILD/ort-run/ort-run" "$STAGE/bin/"
# The library under the name it records for itself (its install name).
library="$(otool -D "$BUILD/ort/libonnxruntime.dylib" | tail -1)"
cp -L "$BUILD/ort/libonnxruntime.dylib" "$STAGE/lib/$(basename "$library")"
strip -x "$STAGE/bin/ort-run" "$STAGE/lib/$(basename "$library")"
