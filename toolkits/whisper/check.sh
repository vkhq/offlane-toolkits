#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Transcribes whisper.cpp's own sample with a tiny model. Run by
# scripts/check.mjs, which sets STAGE, SOURCES and FIXTURES.
set -euo pipefail

out=$("$STAGE/bin/whisper-cli" -m "$FIXTURES/ggml-tiny.en-q5_1.bin" \
  -f "$SOURCES/whisper.cpp/samples/jfk.wav" -nt -np -t 2)
echo "$out"
grep -qi "ask not what your country can do for you" <<<"$out"
