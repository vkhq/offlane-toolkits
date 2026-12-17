#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Which builds a workflow run makes, for GitHub Actions' matrix.
//
//   node scripts/plan.mjs <toolkit>             that toolkit
//   node scripts/plan.mjs --changed <base> <head>
//                                               the toolkits a push changed
//
// Prints builds=… and toolkits=… for $GITHUB_OUTPUT. What a change
// rebuilds:
//   toolkits/<id>/**, patches/<id>/**   that toolkit;
//   licenses/<file>                      the toolkits whose toolkit.json
//                                        names it;
//   scripts/**, the workflow             every toolkit, as every build
//                                        runs through them (but for the
//                                        model scripts and
//                                        copy-to-release.mjs);
//   anything else (README, …)            nothing.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT, read, readToolkit } from './lib.mjs';

/** The runner each target is built and checked on: Intel Macs on an
 *  Intel runner, so their check really runs them. */
const RUNNERS = {
  'mac-arm64': 'macos-15',
  'mac-x64': 'macos-15-intel',
  wasm: 'ubuntu-24.04',
};

const all = readdirSync(path.join(ROOT, 'toolkits')).sort();

/** The toolkits a list of changed files affects. */
export function affected(files) {
  const ids = new Set();
  for (const file of files) {
    const [top, second] = file.split('/');
    // The model scripts, and the one that copies sources into a release,
    // build no toolkit.
    if (/^scripts\/(models|pin-models|copy-to-release(\.test)?)\.mjs$/.test(file)) continue;
    if (top === 'scripts' || file === '.github/workflows/toolkit.yml') {
      return all;
    }
    if ((top === 'toolkits' || top === 'patches') && all.includes(second)) {
      ids.add(second);
    }
    if (top === 'licenses') {
      for (const id of all) {
        const text = readFileSync(path.join(ROOT, 'toolkits', id, 'toolkit.json'), 'utf8');
        if (text.includes(`REPO/${file}`)) ids.add(id);
      }
    }
  }
  return all.filter((id) => ids.has(id));
}

let ids;
if (process.argv[2] === '--changed') {
  let [base, head] = process.argv.slice(3);
  // A new branch has no "before": compare with where it left main.
  if (!base || /^0+$/.test(base)) {
    base = read('git', ['-C', ROOT, 'merge-base', 'origin/main', head]).trim();
  }
  const files = read('git', ['-C', ROOT, 'diff', '--name-only', base, head])
    .split('\n')
    .filter(Boolean);
  ids = affected(files);
  console.error(`Changed: ${files.join(', ') || 'nothing'}\nBuilding: ${ids.join(', ') || 'nothing'}`);
} else {
  ids = [process.argv[2]];
}

const builds = [];
for (const id of ids) {
  for (const target of readToolkit(id).targets) {
    builds.push({ toolkit: id, target, runner: RUNNERS[target] });
  }
}
console.log(`builds=${JSON.stringify(builds)}`);
console.log(`toolkits=${JSON.stringify(ids)}`);
