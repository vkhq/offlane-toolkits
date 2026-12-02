#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Writes a few words with a tiny model, and counts a sentence's tokens.
# Run by scripts/check.mjs, which sets STAGE and FIXTURES.
set -euo pipefail
model="$FIXTURES/stories260K-f32.gguf"

out=$("$STAGE/bin/llama-completion" -m "$model" -p "Once upon a time" \
  -n 12 -no-cnv --temp 0 --seed 1 -t 2 2>/dev/null)
echo "$out"
grep -q "Once upon a time" <<<"$out"
[ "$(wc -w <<<"$out")" -gt 5 ]

ids=$("$STAGE/bin/llama-tokenize" -m "$model" -p "Hello there" --ids --log-disable 2>/dev/null)
echo "$ids"
grep -Eq '^\[[0-9]+(, [0-9]+)+\]$' <<<"$ids"
