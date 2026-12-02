#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs ONNX Runtime's own test model mul_1.onnx (Y = X * a constant 3x2
# tensor) through ort-run and checks the answer. Run by scripts/check.mjs,
# which sets STAGE and SOURCES.
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# X = 1, 2, 3, 4, 5, 6 as little-endian float32.
python3 -c "import struct,sys; sys.stdout.buffer.write(struct.pack('<6f', 1, 2, 3, 4, 5, 6))" > "$work/x.f32"
shape=$("$STAGE/bin/ort-run" "$SOURCES/onnxruntime/onnxruntime/test/testdata/mul_1.onnx" \
  "$work/x.f32" 3x2 "$work/y.f32")
echo "$shape"
[ "$shape" = '{"shape":[3,2]}' ]
python3 - "$work/y.f32" <<'PY'
import struct, sys
y = struct.unpack('<6f', open(sys.argv[1], 'rb').read())
print('Y =', y)
expected = (1, 4, 9, 16, 25, 36)
assert all(abs(a - b) < 1e-5 for a, b in zip(y, expected)), f'expected {expected}'
PY
