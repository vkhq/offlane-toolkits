#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs offlane-raw on real camera RAW files, and on damaged and made-up ones
# (see check-files.mjs). Run by scripts/check.mjs, which sets STAGE and
# FIXTURES.
set -euo pipefail
node "$(dirname "$0")/check-files.mjs"
