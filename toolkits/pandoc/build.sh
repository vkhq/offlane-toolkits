#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# pandoc is copied, not built: this takes pandoc.wasm, unchanged, from
# pandoc's own release, which scripts/fetch-sources.mjs fetched and checked
# against its pinned size and SHA-256 (toolkit.json, "copied"). Run by
# scripts/build.mjs, which sets SOURCES, STAGE and TARGET.
set -euo pipefail

[ "$TARGET" = wasm ] || { echo "No build for $TARGET" >&2; exit 1; }
mkdir -p "$STAGE"
cp "$SOURCES/release/pandoc-3.14-wasm/pandoc.wasm" "$STAGE/pandoc.wasm"
