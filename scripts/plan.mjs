#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Which builds a workflow run makes, for GitHub Actions' matrix: one
// toolkit's targets, or every toolkit's when none is named.
//
//   node scripts/plan.mjs [toolkit]   (prints builds=… and toolkits=…)
import { readdirSync } from 'node:fs';
import path from 'node:path';

import { ROOT, readToolkit } from './lib.mjs';

/** The runner each target is built and checked on: Intel Macs on an
 *  Intel runner, so their check really runs them. */
const RUNNERS = {
  'mac-arm64': 'macos-15',
  'mac-x64': 'macos-15-intel',
  wasm: 'ubuntu-24.04',
};

const named = process.argv[2];
const ids = named
  ? [named]
  : readdirSync(path.join(ROOT, 'toolkits')).sort();
const builds = [];
for (const id of ids) {
  for (const target of readToolkit(id).targets) {
    builds.push({ toolkit: id, target, runner: RUNNERS[target] });
  }
}
console.log(`builds=${JSON.stringify(builds)}`);
console.log(`toolkits=${JSON.stringify(ids)}`);
