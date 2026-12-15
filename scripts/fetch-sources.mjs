#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Fetches a toolkit's sources at their pinned commits, with the submodules
// it names, and applies its patches.
//
//   node scripts/fetch-sources.mjs <toolkit>
//
// A tag that no longer points at its pinned commit stops it: sources are
// only ever built as they were reviewed.
//
// A source can also come from Software Heritage's archive ("swh"), for a
// project whose own repository is gone: its tree is checked against the
// archived directory's hash, which is the commit's own Git tree hash. And
// a source can name the dependency downloads its build would make
// ("deps"): they are fetched and checked against the SHA-1s its own list
// pins, so the build makes none and the source archive holds them all.
//
// A toolkit copied rather than built ("copied") has its makers' release
// file fetched too, checked against its pinned size and SHA-256 and
// unpacked into sources/<dir>; it never goes into the source archive.
// Its sources are what that file was built from: Git sources as above,
// Hackage packages ("hackage", each checked against its SHA-256), and
// patches its makers applied to a Git source ("patch", a file in another
// source, applied as `patch -N -p1` in that source's folder).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, read, readToolkit, run } from './lib.mjs';

const id = process.argv[2];
const toolkit = readToolkit(id);
const { sources } = dirs(id, 'any');

await fs.rm(sources, { recursive: true, force: true });
await fs.mkdir(sources, { recursive: true });

const SWH = 'https://archive.softwareheritage.org/api/1';

/** Fetches an archived directory into `dir` and checks its tree hash. */
async function fromArchive(source, dir) {
  const { directory, gitlinks = {} } = source.swh;
  const hash = directory.replace(/^swh:1:dir:/, '');
  const cook = `${SWH}/vault/flat/swh:1:dir:${hash}/`;
  let state = await (await fetch(cook, { method: 'POST' })).json();
  for (let i = 0; state.status !== 'done'; i++) {
    if (state.status === 'failed' || i > 180) {
      throw new Error(`The archive couldn't make ${source.name}'s source: ${state.progress_message ?? state.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    state = await (await fetch(cook)).json();
  }
  const tarball = `${dir}.tar.gz`;
  run('curl', ['-fsSL', '--retry', '3', '-o', tarball, state.fetch_url]);
  const unpacked = `${dir}.unpacked`;
  await fs.mkdir(unpacked);
  run('tar', ['-xzf', tarball, '-C', unpacked]);
  await fs.rename(path.join(unpacked, directory), dir);
  await fs.rm(unpacked, { recursive: true });
  await fs.rm(tarball);
  // The tree as Git would hash it: no line-ending changes, and the
  // submodules as links, as the archive records them.
  const git = (...args) => run('git', ['-C', dir, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  git('init', '--quiet');
  await fs.writeFile(path.join(dir, '.git', 'info', 'attributes'), '* -text -filter -diff\n');
  git('-c', 'core.autocrlf=false', 'add', '-A', '-f');
  for (const [where, commit] of Object.entries(gitlinks)) {
    git('update-index', '--add', '--cacheinfo', `160000,${commit},${where}`);
  }
  const tree = read('git', ['-C', dir, 'write-tree']).trim();
  if (tree !== hash) {
    throw new Error(`${source.name} from the archive is tree ${tree}, not the pinned ${hash}.`);
  }
  console.log(`${source.name} ${source.tag ?? ''} from Software Heritage, tree ${tree}`);
}

/** Fetches the downloads a build's own list names, into the mirror layout
 *  it reads (<into>/<host>/<path>), each checked against its SHA-1. */
async function dependencies(source, dir) {
  const { list, names, into } = source.deps;
  const wanted = new Set(names);
  const mirror = path.join(sources, into);
  for (const line of readFileSync(path.join(dir, list), 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [name, url, sha1] = line.split(';');
    if (!wanted.has(name)) continue;
    wanted.delete(name);
    const file = path.join(mirror, url.replace(/^https:\/\//, ''));
    await fs.mkdir(path.dirname(file), { recursive: true });
    run('curl', ['-fsSL', '--retry', '3', '-o', file, url]);
    const got = createHash('sha1').update(readFileSync(file)).digest('hex');
    if (got !== sha1) throw new Error(`${name} isn't the file ${list} pins.`);
    console.log(`  ${name}: ${url}`);
  }
  if (wanted.size > 0) throw new Error(`${list} doesn't list ${[...wanted].join(', ')}.`);
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Downloads a file and checks it against its pinned SHA-256 (and size). */
function fetchPinned(url, file, pin) {
  run('curl', ['-fsSL', '--retry', '3', '-o', file, url]);
  const size = statSync(file).size;
  if (pin.size !== undefined && size !== pin.size) {
    throw new Error(`${url} is ${size} bytes, not the pinned ${pin.size}.`);
  }
  if (sha256(file) !== pin.sha256) throw new Error(`${url} isn't the file that was pinned.`);
}

if (toolkit.copied) {
  const { url, dir } = toolkit.copied;
  const into = path.join(sources, dir);
  const file = `${into}.zip`;
  await fs.mkdir(into);
  fetchPinned(url, file, toolkit.copied);
  run('unzip', ['-q', file, '-d', into]);
  await fs.rm(file);
  console.log(`${toolkit.name} ${toolkit.version}, copied from ${url}`);
}

for (const source of toolkit.sources) {
  const dir = path.join(sources, source.dir);
  if (source.hackage) {
    await fs.mkdir(dir);
    for (const { name, version, sha256: pin } of source.hackage) {
      const id = `${name}-${version}`;
      const tarball = path.join(dir, `${id}.tar.gz`);
      fetchPinned(`https://hackage.haskell.org/package/${id}/${id}.tar.gz`, tarball, { sha256: pin });
      run('tar', ['-xzf', tarball, '-C', dir]);
      await fs.rm(tarball);
    }
    console.log(`${source.hackage.length} Hackage packages`);
    continue;
  }
  if (source.swh) {
    await fromArchive(source, dir);
    if (source.deps) await dependencies(source, dir);
    continue;
  }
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
  if (source.deps) await dependencies(source, dir);
}

// Patches a toolkit's makers applied, from another of its sources.
for (const source of toolkit.sources.filter((s) => s.patch)) {
  run('patch', ['-N', '-p1', '-s', '-i', path.join(sources, source.patch)], {
    cwd: path.join(sources, source.dir),
  });
  console.log(`Applied ${source.patch} to ${source.name}`);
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
