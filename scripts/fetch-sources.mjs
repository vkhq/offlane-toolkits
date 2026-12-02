#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Fetches a toolkit's sources at their pinned commits, with the submodules
// it names, and applies its patches.
//
//   node scripts/fetch-sources.mjs <toolkit>
//
// A tag that no longer points at its pinned commit stops it: sources are
// only ever built as they were reviewed.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, read, readToolkit, run } from './lib.mjs';

const id = process.argv[2];
const toolkit = readToolkit(id);
const { sources } = dirs(id, 'any');

await fs.rm(sources, { recursive: true, force: true });
await fs.mkdir(sources, { recursive: true });

for (const source of toolkit.sources) {
  const dir = path.join(sources, source.dir);
  const git = (...args) => run('git', ['-C', dir, ...args]);
  await fs.mkdir(dir);
  git('init', '--quiet');
  git('remote', 'add', 'origin', source.url);
  // A project with no release tag for what is built is pinned by commit.
  const ref = source.tag ? `refs/tags/${source.tag}` : source.commit;
  git('fetch', '--quiet', '--depth', '1', 'origin', ref);
  const tagged = read('git', ['-C', dir, 'rev-parse', 'FETCH_HEAD^{commit}'])
    .trim();
  if (tagged !== source.commit) {
    throw new Error(
      `${source.name} ${source.tag} is now ${tagged}, not the pinned ${source.commit}.`,
    );
  }
  git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', tagged);
  if (source.submodules?.length) {
    git(
      'submodule',
      'update',
      '--init',
      '--recursive',
      '--depth',
      '1',
      '--',
      ...source.submodules,
    );
  }
  console.log(`${source.name} ${source.tag ?? ''} at ${tagged}`);
}

const patches = path.join(ROOT, 'patches', id);
if (existsSync(patches)) {
  for (const patch of readdirSync(patches).filter((f) => f.endsWith('.patch')).sort()) {
    const [dir] = patch.split('--');
    const source = toolkit.sources.find((s) => s.dir === dir);
    if (!source) throw new Error(`${patch} doesn't start with a source's dir.`);
    // A patch to a submodule says where it applies: "# apply-in: <path>".
    const text = readFileSync(path.join(patches, patch), 'utf8');
    const into = text.match(/^# apply-in: (\S+)$/m)?.[1] ?? '.';
    run('git', ['-C', path.join(sources, dir, into), 'apply', path.join(patches, patch)]);
    console.log(`Applied ${patch}`);
  }
}
