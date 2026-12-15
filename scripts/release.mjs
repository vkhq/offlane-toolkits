#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Publishes a toolkit build as a GitHub release: every zip in out/, the
// source archive, a manifest with each file's size and SHA-256, and
// SHA256SUMS. A tag that exists already stops it: a published build is
// never replaced, only followed by the next build number.
//
//   node scripts/release.mjs <toolkit> <build>
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { ROOT, dirs, names, readToolkit, run } from './lib.mjs';

const [id, build] = process.argv.slice(2);
const toolkit = readToolkit(id);
const files = names(toolkit, build);
const { out } = dirs(id, 'any');

const exists = spawnSync('gh', ['release', 'view', files.tag], { stdio: 'ignore' });
if (exists.status === 0) throw new Error(`${files.tag} is published already.`);

const hash = (file) =>
  new Promise((resolve, reject) => {
    const sum = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => sum.update(chunk))
      .on('end', () => resolve(sum.digest('hex')))
      .on('error', reject);
  });

const expected = [...toolkit.targets.map((t) => files.zip(t)), files.source];
const present = readdirSync(out);
for (const name of expected) {
  if (!present.includes(name)) throw new Error(`${name} is missing from out/.`);
}
const assets = [];
for (const name of expected) {
  const file = path.join(out, name);
  assets.push({ name, size: statSync(file).size, sha256: await hash(file) });
}

const commit = process.env.GITHUB_SHA ?? '';
const manifest = {
  toolkit: id,
  name: toolkit.name,
  version: toolkit.version,
  build: Number(build),
  commit,
  // A copied toolkit: its makers' release file, as pinned.
  ...(toolkit.copied
    ? { copied: { url: toolkit.copied.url, size: toolkit.copied.size, sha256: toolkit.copied.sha256 } }
    : {}),
  sources: toolkit.sources.map(({ name, url, tag, commit: c, hackage }) =>
    hackage ? { name, url, packages: hackage } : { name, url, tag, commit: c },
  ),
  licenses: toolkit.licenses.map(({ component, license }) => ({ component, license })),
  assets,
};
await fs.writeFile(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
await fs.writeFile(
  path.join(out, 'SHA256SUMS'),
  assets.map((a) => `${a.sha256}  ${a.name}`).join('\n') + '\n',
);

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
const notes = [
  `${toolkit.summary}`,
  '',
  toolkit.copied
    ? `${toolkit.name} ${toolkit.version}, build r${build}, copied unchanged from ${toolkit.copied.url} ` +
      `and checked by this repository at ${commit || 'this commit'}.`
    : `${toolkit.name} ${toolkit.version}, build r${build}, built by this repository at ${commit || 'this commit'}.`,
  '',
  '| File | Size | SHA-256 |',
  '| --- | --- | --- |',
  ...assets.map((a) => `| ${a.name} | ${mb(a.size)} | \`${a.sha256}\` |`),
  '',
  '**Sources:** ' +
    toolkit.sources
      .map((s) =>
        s.hackage ? `${s.hackage.length} Hackage packages` : `${s.name} ${s.tag ?? ''} (${s.commit.slice(0, 12)})`,
      )
      .join(', ') +
    `. The source archive holds all of them as built, with the patches and scripts.`,
  '',
  '**Licences:** ' +
    [...new Set(toolkit.licenses.map((l) => l.license))].join(', ') +
    '. Every zip carries `licenses/` (each part, its licence and full text) and `SOURCE.md`.',
  '',
  ...toolkit.notes.map((n) => `- ${n}`),
  '',
];
const notesFile = path.join(out, 'notes.md');
await fs.writeFile(notesFile, notes.join('\n'));

run('gh', [
  'release',
  'create',
  files.tag,
  ...expected.map((n) => path.join(out, n)),
  path.join(out, 'manifest.json'),
  path.join(out, 'SHA256SUMS'),
  '--title',
  `${toolkit.name} ${toolkit.version} (build ${build})`,
  '--notes-file',
  notesFile,
  ...(commit ? ['--target', commit] : []),
], { cwd: ROOT });
