#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Loads the engine in Node.js, as Offlane's worker does, and starts its
# translation service. Translating needs a model, a separate download, so
# models are checked where they are published. Run by scripts/check.mjs,
# which sets STAGE.
set -euo pipefail
node "$(dirname "$0")/check-engine.cjs" "$STAGE"
