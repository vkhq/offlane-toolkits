#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Fuzzes offlane-raw with Clang's sanitizers, starting from the real RAW
# files it is checked on. Needs Clang, zlib's headers, the sources
# fetch-sources.mjs got and the fixtures (check-files.mjs --fetch gets them).
#
#   toolkits/raw/fuzz.sh [seconds]
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
export SOURCES="$root/work/raw/sources" BUILD="$root/work/raw/build-fuzz" STAGE="$root/work/raw/stage-fuzz"
rm -rf "$BUILD" "$STAGE"
TARGET=fuzz bash "$root/toolkits/raw/build.sh"

cd "$STAGE"
mkdir -p corpus found
# The start of each, which holds what is parsed and some picture.
for file in "$root"/work/fixtures/raw-*; do
  for size in 65536 1500000; do
    head -c "$size" "$file" > "corpus/$(basename "$file").$size"
  done
done
export UBSAN_OPTIONS=print_stacktrace=1
export ASAN_OPTIONS=allocator_may_return_null=1:detect_leaks=0
jobs="$(getconf _NPROCESSORS_ONLN)"
./offlane-raw-fuzz corpus -artifact_prefix=found/ \
  -max_total_time="${1:-600}" -max_len=1500000 -timeout=60 \
  -rss_limit_mb=6000 -jobs="$jobs" -workers="$jobs" > fuzz.log 2>&1 ||
  { tail -n 120 fuzz-*.log fuzz.log; exit 1; }
grep -hE '^#.*(DONE|pulse)' fuzz-*.log | tail -n 8
