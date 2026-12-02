#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Reads a line of text drawn by macOS, with the English language file.
# Run by scripts/check.mjs, which sets STAGE and FIXTURES.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

"$STAGE/bin/tesseract" --version
mkdir "$work/tessdata"
cp "$FIXTURES/eng.traineddata" "$work/tessdata/"
swiftc -O "$here/render.swift" -o "$work/render"
"$work/render" "Offlane reads every word on this page" "$work/line.png"
out=$("$STAGE/bin/tesseract" "$work/line.png" stdout --tessdata-dir "$work/tessdata" -l eng 2>/dev/null)
echo "$out"
grep -q "Offlane reads every word on this page" <<<"$out"
