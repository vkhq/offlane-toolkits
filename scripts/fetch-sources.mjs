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
// archived directory's hash, which is the commit's own Git tree hash. If
// the archive refuses it, the same tree can come from a source archive
// this repository already published ("copy"), checked the same way. And
// a source can name the dependency downloads its build would make
// ("deps"): they are fetched and checked against the SHA-1s its own list
// pins, so the build makes none and the source archive holds them all.
// A submodule whose host is often out of reach can name a mirror of the
// same repository ("mirrors"), used only when its host fails, and only
// for the pinned commit with the pinned tree.
//
// A Haskell program's sources can also be Hackage packages ("hackage",
// each checked against its SHA-256, with the revision of its .cabal file
// that Hackage served when it was built, if Hackage has revised it:
// "revision", checked against "cabalSha256", put in place of the one in
// its tarball, as cabal does), and patches its makers applied to a Git
// source ("patch", a file in another source, applied as `patch -N -p1` in
// that source's folder).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, read, readToolkit, run } from './lib.mjs';
import { checkSignature, listedSha256 } from './signed.mjs';
import { fetchSubmodule } from './submodule.mjs';
import { checkTree, fromCopy } from './tree.mjs';

const id = process.argv[2];
const toolkit = readToolkit(id);
const { sources } = dirs(id, 'any');

await fs.rm(sources, { recursive: true, force: true });
await fs.mkdir(sources, { recursive: true });

const SWH = 'https://archive.softwareheritage.org/api/1';

/** Fetches an archived directory into `dir`. */
async function fromArchive(source, dir) {
  const { directory } = source.swh;
  const hash = directory.replace(/^swh:1:dir:/, '');
  const cook = `${SWH}/vault/flat/swh:1:dir:${hash}/`;
  const ask = async (method) => {
    const response = await fetch(cook, { method });
    if (!response.ok) throw new Error(`The archive answered ${response.status} ${response.statusText}.`);
    return response.json();
  };
  let state = await ask('POST');
  for (let i = 0; state.status !== 'done'; i++) {
    if (state.status === 'failed' || i > 180) {
      throw new Error(`The archive couldn't make ${source.name}'s source: ${state.progress_message ?? state.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    state = await ask('GET');
  }
  const tarball = `${dir}.tar.gz`;
  try {
    run('curl', ['-fsSL', '--retry', '3', '-o', tarball, state.fetch_url]);
    await fromCopy(tarball, directory, dir);
  } finally {
    await fs.rm(tarball, { force: true });
  }
}

/**
 * Fetches an archived source and checks its tree hash. If the archive
 * won't give it, the same tree is taken from a source archive this
 * repository published ("copy": its URL, size, SHA-256 and the folder in
 * it), and checked against the same hash: it is the pinned tree either way.
 */
async function archived(source, dir) {
  const { directory, gitlinks = {}, copy } = source.swh;
  const hash = directory.replace(/^swh:1:dir:/, '');
  let from = 'Software Heritage';
  try {
    await fromArchive(source, dir);
  } catch (error) {
    if (!copy) throw error;
    console.log(`Software Heritage didn't give ${source.name}'s source (${error.message.split('\n')[0]}); taking it from ${copy.url}.`);
    await fs.rm(dir, { recursive: true, force: true });
    const tarball = `${dir}.copy.tar.gz`;
    try {
      fetchPinned(copy.url, tarball, copy);
      await fromCopy(tarball, copy.path, dir);
    } finally {
      await fs.rm(tarball, { force: true });
    }
    from = copy.url;
  }
  const tree = await checkTree(dir, hash, gitlinks, `${source.name} from ${from}`);
  console.log(`${source.name} ${source.tag ?? ''} from ${from}, tree ${tree}`);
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

for (const source of toolkit.sources) {
  const dir = path.join(sources, source.dir);
  if (source.hackage) {
    await fs.mkdir(dir);
    for (const { name, version, sha256: pin, revision, cabalSha256 } of source.hackage) {
      const id = `${name}-${version}`;
      const tarball = path.join(dir, `${id}.tar.gz`);
      fetchPinned(`https://hackage.haskell.org/package/${id}/${id}.tar.gz`, tarball, { sha256: pin });
      run('tar', ['-xzf', tarball, '-C', dir]);
      await fs.rm(tarball);
      if (revision) {
        const cabal = path.join(dir, id, `${name}.cabal`);
        if (!existsSync(cabal)) throw new Error(`${id} has no ${name}.cabal to replace with revision ${revision}.`);
        fetchPinned(`https://hackage.haskell.org/package/${id}/revision/${revision}.cabal`, cabal, {
          sha256: cabalSha256,
        });
      }
    }
    console.log(`${source.hackage.length} Hackage packages`);
    continue;
  }
  if (source.swh) {
    await archived(source, dir);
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
  // A submodule with a mirror ("mirrors": its pinned commit and tree, and
  // the mirror's URL) is fetched on its own, from the mirror if its own
  // host fails (scripts/submodule.mjs).
  const mirrors = source.mirrors ?? {};
  for (const where of Object.keys(mirrors)) {
    if (!source.submodules?.includes(where)) throw new Error(`${source.name} mirrors ${where}, which it doesn't fetch.`);
  }
  const direct = (source.submodules ?? []).filter((where) => !mirrors[where]);
  if (direct.length) {
    git(
      'submodule',
      'update',
      '--init',
      '--recursive',
      '--depth',
      '1',
      '--',
      ...direct,
    );
  }
  for (const [where, pin] of Object.entries(mirrors)) await fetchSubmodule(dir, where, pin);
  console.log(`${source.name} ${source.tag ?? ''} at ${tagged}`);
  if (source.deps) await dependencies(source, dir);
}

/**
 * Files a toolkit takes as their makers publish them ("downloads"): each
 * into sources/downloads/, checked against its pinned size and SHA-256.
 * One with a "signature" is also checked against its makers' key, fetched
 * from "key" and accepted only if it is the pinned fingerprint; one with
 * "checksums", against its makers' signed list of checksums, the same way.
 * "unzip" takes files out of a zip, beside it, into <file>.d/.
 */
async function download(item) {
  const into = path.join(sources, 'downloads');
  await fs.mkdir(into, { recursive: true });
  const file = path.join(into, item.file);
  // Package hosts refuse a burst of requests for a while (429), and their
  // caches now and then answer 404 for a file they hold: curl tries again,
  // waiting longer each time, before it gives up. What it gets is checked
  // against the pins all the same.
  const fetchTo = (to, url) => run('curl', ['-fsSL', '--retry', '8', '--retry-all-errors', '-o', to, url]);
  fetchTo(file, item.url);
  const bytes = readFileSync(file);
  const sum = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== item.size || sum !== item.sha256) {
    throw new Error(`${item.file} is ${bytes.length} bytes with SHA-256 ${sum}, not the pinned ${item.size} and ${item.sha256}.`);
  }
  // Fetches a key as published, into a folder of its own.
  const withKey = async (key, use) => {
    const dir = await fs.mkdtemp(path.join(into, '.key-'));
    try {
      const keyFile = path.join(dir, 'key.asc');
      fetchTo(keyFile, key);
      return await use(keyFile);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
  if (item.signature) {
    const { url, key, fingerprint } = item.signature;
    fetchTo(`${file}.sig`, url);
    await withKey(key, (keyFile) =>
      checkSignature({ file, signature: `${file}.sig`, keyFile, fingerprint, what: item.file }));
    console.log(`  signature by ${fingerprint}: good`);
  }
  // A file its makers list in a signed list of checksums ("checksums":
  // SHA256SUMS, SHASUMS256.txt): the list's signature must be good and by
  // the pinned key, and the list must give the file, by its name there,
  // the SHA-256 pinned above. The list and its signature are kept beside
  // it, so the source archive carries them.
  if (item.checksums) {
    const { url, name, signature } = item.checksums;
    const list = `${file}.sums`;
    fetchTo(list, url);
    fetchTo(`${list}.sig`, signature.url);
    await withKey(signature.key, (keyFile) =>
      checkSignature({ file: list, signature: `${list}.sig`, keyFile, fingerprint: signature.fingerprint, what: url }));
    const listed = listedSha256(readFileSync(list, 'utf8'), name);
    if (listed !== item.sha256) {
      throw new Error(`${url}, signed by ${signature.fingerprint}, gives ${name} SHA-256 ${listed}, not the pinned ${item.sha256}.`);
    }
    console.log(`  in ${url}, signed by ${signature.fingerprint}: good`);
  }
  for (const member of item.unzip ?? []) {
    const to = path.join(into, `${item.file}.d`);
    await fs.mkdir(to, { recursive: true });
    run('unzip', ['-q', '-o', file, member, '-d', to]);
  }
  console.log(`${item.file}: ${item.size} bytes, SHA-256 ${sum}`);
}

for (const item of toolkit.downloads ?? []) await download(item);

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
    const where = path.join(sources, dir, into);
    // A source fetched with Git is patched by Git; one that isn't (Hackage
    // packages) by patch, as Git would take this repository's own checkout
    // for it and skip every path.
    if (existsSync(path.join(sources, dir, '.git'))) {
      run('git', ['-C', where, 'apply', path.join(patches, patch)]);
    } else {
      run('patch', ['-p1', '--forward', '--batch', '-s', '-i', path.join(patches, patch)], { cwd: where });
    }
    // Files a patch takes out whole, rather than carry their text in the
    // patch: "# remove: <path>", from where it applies. They are gone from
    // the build and from the source archive alike.
    for (const [, file] of text.matchAll(/^# remove: (\S+)$/gm)) {
      const target = path.join(where, file);
      if (!path.resolve(target).startsWith(path.resolve(where) + path.sep)) {
        throw new Error(`${patch} removes ${file}, outside where it applies.`);
      }
      if (!existsSync(target)) throw new Error(`${patch} removes ${file}, which isn't there.`);
      await fs.rm(target);
    }
    console.log(`Applied ${patch}`);
  }
}
