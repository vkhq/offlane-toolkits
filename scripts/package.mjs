#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Writes SOURCE.md into a checked, signed build and zips it, for a
// release; or (with "source") packs the source archive that goes beside.
//
//   node scripts/package.mjs <toolkit> <target> <build>
//   node scripts/package.mjs <toolkit> source <build>
//
// The zip holds the toolkit's files at its top, licenses/ and SOURCE.md.
// The source archive holds every source the build used, as built (patches
// applied), with the patches on their own and this repository's scripts:
// everything needed to build the same zip again.
import { readFileSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, names, read, readToolkit, run } from './lib.mjs';

const [id, target, build] = process.argv.slice(2);
const toolkit = readToolkit(id);
const files = names(toolkit, build);
const { sources, stage, out } = dirs(id, target);
await fs.mkdir(out, { recursive: true });

const repo = process.env.GITHUB_REPOSITORY ?? 'vkhq/offlane-toolkits';
const commit =
  process.env.GITHUB_SHA ?? read('git', ['-C', ROOT, 'rev-parse', 'HEAD']).trim();
const releaseUrl = `https://github.com/${repo}/releases/tag/${files.tag}`;

/** The patches applied, each with what it says about itself: the lines
 *  before its diff. */
function patches() {
  const dir = path.join(ROOT, 'patches', id);
  let list;
  try {
    list = readdirSync(dir).filter((f) => f.endsWith('.patch')).sort();
  } catch {
    return [];
  }
  return list.map((file) => {
    const text = readFileSync(path.join(dir, file), 'utf8');
    const about = text
      .slice(0, text.indexOf('diff --git'))
      .replace(/^# apply-in: .*$/m, '')
      .trim();
    return { file, about };
  });
}

if (target === 'source') {
  const top = `${files.tag}-source`;
  const staging = path.join(path.dirname(sources), 'source-archive');
  await fs.rm(staging, { recursive: true, force: true });
  const into = path.join(staging, top);
  await fs.mkdir(path.join(into, 'sources'), { recursive: true });
  for (const source of toolkit.sources) {
    const from = path.join(sources, source.dir);
    const parts = source.archive ?? ['.'];
    for (const part of parts) {
      await fs.cp(path.join(from, part), path.join(into, 'sources', source.dir, part), {
        recursive: true,
        filter: (file) => path.basename(file) !== '.git',
      });
    }
    // The dependency downloads its build used, as they were fetched.
    if (source.deps) {
      await fs.cp(path.join(sources, source.deps.into), path.join(into, 'sources', source.deps.into), {
        recursive: true,
      });
    }
  }
  // Files taken as their makers publish them, each as it was checked.
  if (toolkit.downloads?.length) {
    await fs.cp(path.join(sources, 'downloads'), path.join(into, 'sources', 'downloads'), { recursive: true });
  }
  for (const part of ['scripts', 'licenses', 'LICENSE', `toolkits/${id}`, `patches/${id}`]) {
    await fs
      .cp(path.join(ROOT, part), path.join(into, part), { recursive: true })
      .catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
  }
  // A copied toolkit's zips hold its makers' build; its toolkit folder says
  // how they built it from these sources (toolkit.json, "copied.building").
  const copied = toolkit.copied;
  await fs.writeFile(
    path.join(into, 'README.md'),
    `# ${toolkit.name} ${toolkit.version}: the source of build r${build}\n\n` +
      (copied
        ? `The complete source of what ${files.tag}'s zips hold, which is copied unchanged from ` +
          `its makers' release (${copied.url}).\n\n`
        : `Everything ${files.tag}'s zips were built from.\n\n`) +
      `- \`sources/\`: each project at the commit in \`toolkits/${id}/toolkit.json\`, with the ` +
      `patches in \`patches/${id}/\`${copied ? ` and those its makers applied` : ''} already applied` +
      `${
        toolkit.sources.some((s) => s.hackage)
          ? ', and each Hackage package as Hackage publishes it, with the revision of its .cabal file that was built'
          : ''
      }.\n` +
      `- \`toolkits/${id}/\`, \`scripts/\`: how it was ${copied ? 'taken' : 'built'}, checked and packed ` +
      `(Offlane Toolkits ${commit}, GPL-3.0-or-later).\n` +
      (toolkit.downloads?.length
        ? `- \`sources/downloads/\`: the files taken as their makers publish them, each at the size and SHA-256 ` +
          `in \`toolkit.json\`${toolkit.downloads.some((d) => /source/i.test(d.name)) ? ', with the source of those that are built' : ''}.\n`
        : '') +
      `- \`licenses/\`: licence texts the build's licences/ folder takes from this repository.\n\n` +
      (copied
        ? `How its makers built it from these sources: \`${copied.building}\`.\n`
        : `To build it again: put \`sources/\` at \`work/${id}/sources/\` and run ` +
          `\`node scripts/build.mjs ${id} <target>\`.\n`),
  );
  const archive = path.join(out, files.source);
  run('tar', ['-czf', archive, '-C', staging, top]);
  console.log(`Packed ${path.basename(archive)}`);
  process.exit(0);
}

const { copied } = toolkit;
const hackage = toolkit.sources.flatMap((s) => s.hackage ?? []);
const makersPatches = toolkit.sources.filter((s) => s.patch);
const lines = [
  `# ${toolkit.name} ${toolkit.version}`,
  '',
  `Build r${build} for ${target}, made by [Offlane Toolkits](https://github.com/${repo}) ` +
    `at commit ${commit}, for [Offlane](https://github.com/vkhq/offlane-app) to download.`,
  '',
  toolkit.summary,
  '',
  // A toolkit copied rather than built: where it came from, and its pin.
  ...(copied
    ? [
        '## Copied, not built',
        '',
        `${toolkit.files.map((f) => `\`${f}\``).join(', ')} ${toolkit.files.length === 1 ? 'is' : 'are'} ` +
          `copied unchanged from its makers' release, ${copied.url} ` +
          `(${copied.size} bytes, SHA-256 ${copied.sha256}). The sources below are what they built it from.`,
        '',
      ]
    : []),
  '## Sources',
  '',
  '| Project | Version | Commit | From |',
  '| --- | --- | --- | --- |',
  ...toolkit.sources
    .filter((s) => !s.hackage)
    .map((s) => `| ${s.name} | ${s.tag ?? '(no tag)'} | ${s.commit} | ${s.url.replace(/\.git$/, '')} |`),
  '',
  ...(hackage.length === 0
    ? []
    : [
        '### Hackage packages',
        '',
        '| Package | Version | SHA-256 of its source | Revision of its .cabal file (SHA-256) |',
        '| --- | --- | --- | --- |',
        ...hackage.map(
          (h) =>
            `| [${h.name}](https://hackage.haskell.org/package/${h.name}-${h.version}) | ${h.version} | ${h.sha256} | ` +
            `${h.revision ? `${h.revision} (${h.cabalSha256})` : '0, as in its source'} |`,
        ),
        '',
      ]),
  ...(toolkit.downloads?.length
    ? [
        '## Taken as published',
        '',
        '| File | From | Size | SHA-256 | Signature |',
        '| --- | --- | --- | --- | --- |',
        ...toolkit.downloads.map(
          (d) =>
            `| ${d.name} | ${d.url} | ${d.size} | \`${d.sha256}\` | ${d.signature ? `checked, key ${d.signature.fingerprint}` : ''} |`,
        ),
        '',
      ]
    : []),
  '## Patches',
  '',
  ...(patches().length === 0 && makersPatches.length === 0
    ? ['None: every source is built as its authors published it.']
    : [
        ...patches().map((p) => `- \`${p.file}\`: ${p.about.replace(/^#\s?/gm, '').replace(/\n/g, ' ')}`),
        ...makersPatches.map((s) => `- \`${s.patch}\`, applied by ${toolkit.name}'s makers to ${s.name}.`),
      ]),
  '',
  copied ? '## How it was made' : '## How it was built',
  '',
  ...toolkit.notes.map((note) => `- ${note}`),
  '',
  copied
    ? `How it is taken from the release (\`toolkits/${id}/build.sh\`):`
    : `The build script, as run (\`toolkits/${id}/build.sh\`):`,
  '',
  '```bash',
  readFileSync(path.join(ROOT, 'toolkits', id, 'build.sh'), 'utf8').trim(),
  '```',
  '',
  '## Source code',
  '',
  `The complete source of everything in this zip, as built (patches applied), with the ` +
    `scripts that ${copied ? 'took and checked' : 'built'} it, is \`${files.source}\`, published beside this zip at ${releaseUrl}. ` +
    `Each project's own source is also at the address above.`,
  '',
  '## Licences',
  '',
  'Every part, its licence and the licence\'s full text are in `licenses/` (start with ' +
    '`licenses/README.md`). `licenses/NOTICES.txt` lists every copyright notice in the compiled code.',
  '',
];
await fs.writeFile(path.join(stage, 'SOURCE.md'), lines.join('\n'));

const zip = path.join(out, files.zip(target));
await fs.rm(zip, { force: true });
if (process.platform === 'darwin') {
  // ditto keeps signatures and permissions as they are.
  run('ditto', ['-c', '-k', '--norsrc', stage, zip]);
} else {
  run('zip', ['-q', '-r', '-X', zip, '.'], { cwd: stage });
}
console.log(`Packed ${path.basename(zip)}`);
