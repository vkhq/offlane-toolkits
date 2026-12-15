#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Converts the pinned documents with pandoc.wasm in Node.js and Electron,
# checks every result opens and holds its text, and that damaged documents
# end with an error (see check-pandoc.mjs). Run by scripts/check.mjs, which
# sets STAGE and FIXTURES.
set -euo pipefail
node "$(dirname "$0")/check-pandoc.mjs"
