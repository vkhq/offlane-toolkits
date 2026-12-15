#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Converts the pinned test files with office-convert, to PDF and back, with
# the network refused; shows a damaged and an empty file failing plainly;
# shows the network refused, to office-convert and to Java in its
# confinement; and tries java signed with the hardened runtime, with and
# without its entitlement. Run by scripts/check.mjs, which sets STAGE and
# FIXTURES. Each check's time and peak memory go into the log.
set -euo pipefail
node "$(dirname "$0")/check-files.mjs"
