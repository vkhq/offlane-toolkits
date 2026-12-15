#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Builds one toolkit for one target, from sources fetch-sources.mjs got,
// into work/<toolkit>/stage-<target>/, and keeps the list of every file
// the compiler read (deps.txt) for licenses.mjs.
//
//   node scripts/build.mjs <toolkit> <target>
//
// The toolkit's own build.sh does the building, with SOURCES, BUILD, STAGE
// and TARGET set; it must use Ninja, so its deps can be listed. A toolkit
// copied rather than built ("copied" in toolkit.json) compiles nothing: its
// build.sh only takes its files from its makers' release, and licenses.mjs
// accounts for what is in them instead.
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, read, readToolkit, run } from './lib.mjs';

const [id, target] = process.argv.slice(2);
const toolkit = readToolkit(id);
if (!toolkit.targets.includes(target)) {
  throw new Error(`${toolkit.name} isn’t built for ${target}.`);
}
const { sources, build, stage } = dirs(id, target);
await fs.rm(build, { recursive: true, force: true });
await fs.rm(stage, { recursive: true, force: true });
await fs.mkdir(stage, { recursive: true });

run('bash', [path.join(ROOT, 'toolkits', id, 'build.sh')], {
  env: { ...process.env, SOURCES: sources, BUILD: build, STAGE: stage, TARGET: target },
});

if (toolkit.copied) {
  await checkFiles();
  console.log(`Copied ${toolkit.name} ${toolkit.version} for ${target}.`);
  process.exit(0);
}

// One Ninja build, or one per library in folders of its own.
const ninjaDirs = existsSync(path.join(build, 'build.ninja'))
  ? [build]
  : readdirSync(build)
      .map((dir) => path.join(build, dir))
      .filter((dir) => existsSync(path.join(dir, 'build.ninja')));
if (ninjaDirs.length === 0) throw new Error('The build left no Ninja files.');
await fs.writeFile(
  path.join(build, 'deps.txt'),
  ninjaDirs
    .map((dir) => read('ninja', ['-C', dir, '-t', 'deps'], { maxBuffer: 1 << 28 }))
    .join('\n'),
);

async function checkFiles() {
  for (const file of toolkit.files) {
    await fs.access(path.join(stage, file)).catch(() => {
      throw new Error(`The build didn’t make ${file}.`);
    });
  }
}
await checkFiles();
console.log(`Built ${toolkit.name} ${toolkit.version} for ${target}.`);
