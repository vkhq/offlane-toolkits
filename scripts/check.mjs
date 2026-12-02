#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks a staged build: each Mac program is for the right processor,
// runs on macOS 12, and links to nothing but macOS itself; then the
// toolkit's check.sh runs it on a fixture.
//
//   node scripts/check.mjs <toolkit> <target>
//
// Fixtures are downloaded once into work/fixtures and checked against the
// SHA-256 toolkit.json pins. They are only for checking: never packed.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, WORK, dirs, machO, read, readToolkit, run } from './lib.mjs';

const [id, target] = process.argv.slice(2);
const toolkit = readToolkit(id);
const { sources, stage } = dirs(id, target);

const sha256 = (file) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

if (target.startsWith('mac-')) {
  const arch = { 'mac-arm64': 'arm64', 'mac-x64': 'x86_64' }[target];
  const programs = machO(stage);
  if (programs.length === 0) throw new Error('No Mac programs were staged.');
  for (const file of programs) {
    const name = path.relative(stage, file);
    const archs = read('lipo', ['-archs', file]).trim();
    if (archs !== arch) throw new Error(`${name} is for ${archs}, not ${arch}.`);
    for (const line of read('otool', ['-L', file]).split('\n').slice(1)) {
      const lib = line.trim().split(' ')[0];
      if (!lib) continue;
      if (!/^(\/usr\/lib\/|\/System\/Library\/|@rpath\/|@loader_path\/)/.test(lib)) {
        throw new Error(`${name} needs ${lib}, which isn't part of macOS.`);
      }
    }
    const minos = read('vtool', ['-show-build', file]).match(/minos (\d+)/);
    if (!minos || Number(minos[1]) > 12) {
      throw new Error(`${name} needs macOS ${minos?.[1] ?? '?'}, not 12.`);
    }
    console.log(`✓ ${name}: ${arch}, macOS 12, links only to macOS`);
  }
}

const fixtures = path.join(WORK, 'fixtures');
await fs.mkdir(fixtures, { recursive: true });
for (const fixture of toolkit.check?.fixtures ?? []) {
  const file = path.join(fixtures, fixture.name);
  if (!existsSync(file) || sha256(file) !== fixture.sha256) {
    run('curl', ['-fsSL', '--retry', '3', '-o', file, fixture.url]);
  }
  if (sha256(file) !== fixture.sha256) {
    throw new Error(`${fixture.name} isn't the file that was pinned.`);
  }
}

run('bash', [path.join(ROOT, 'toolkits', id, 'check.sh')], {
  env: { ...process.env, SOURCES: sources, STAGE: stage, FIXTURES: fixtures, TARGET: target },
});
console.log(`✓ ${toolkit.name} ${toolkit.version} for ${target} works.`);
