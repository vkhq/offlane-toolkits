// SPDX-License-Identifier: GPL-3.0-or-later
// A source fetched with Git at its pinned commit, with the submodules it
// names. A source can say where some of its submodules come from instead
// of the hosts its .gitmodules names:
//
// - "submoduleUrls": another host with the same repository, fetched at
//   the commit the source's tree records for that path, as Git always
//   fetches a submodule;
// - "submoduleCopies": this repository's copy of the commit's files, a
//   tarball on one of its releases, pinned by commit, Git tree and
//   SHA-256. The commit must be the one the source's tree records for that
//   path, the tarball must have the pinned SHA-256, and its files, once
//   unpacked, the pinned tree; anything else is refused, and nothing is
//   taken in its place;
// - "mirrors": its own host first, a mirror when that host fails
//   (scripts/submodule.mjs).
//
// "upstream" names a source's own repository when it is fetched from
// another copy of it ("url"), for the notes that go with a build.
import fs from 'node:fs/promises';
import path from 'node:path';

import { read, refuse, run, sha256 } from './lib.mjs';
import { declared, fetchSubmodule, recorded } from './submodule.mjs';
import { treeWithLinks } from './tree.mjs';

/** Where copies of submodules may be kept: this repository's releases. */
export const RELEASES = 'https://github.com/vkhq/offlane-toolkits/releases/download/';

const SHA1 = /^[0-9a-f]{40}$/;

/** Stops unless what a source says of its submodules is whole and fits together. */
function checkSubmodules(source, releases) {
  const fetched = new Set(source.submodules ?? []);
  const seen = new Set();
  for (const key of ['submoduleUrls', 'submoduleCopies', 'mirrors']) {
    for (const where of Object.keys(source[key] ?? {})) {
      if (!fetched.has(where)) throw new Error(`${source.name}'s ${key} names ${where}, which it doesn't fetch.`);
      if (seen.has(where)) throw new Error(`${source.name} says twice where ${where} comes from.`);
      seen.add(where);
    }
  }
  for (const [where, url] of Object.entries(source.submoduleUrls ?? {})) {
    if (typeof url !== 'string' || !url) throw new Error(`${source.name}'s URL for ${where} is empty.`);
  }
  for (const [where, pin] of Object.entries(source.submoduleCopies ?? {})) {
    if (!SHA1.test(pin.commit ?? '') || !SHA1.test(pin.tree ?? '') || !/^[0-9a-f]{64}$/.test(pin.sha256 ?? '')) {
      throw new Error(`${source.name}'s copy of ${where} needs its commit, tree and SHA-256.`);
    }
    if (!pin.url?.startsWith(releases)) throw new Error(`${source.name}'s copy of ${where} isn't on ${releases}.`);
  }
}

/**
 * Unpacks a copy of a commit's files (`tarball`) into the new folder
 * `unpacked` and stops unless its files are the pinned tree, with no .git
 * anywhere. `what` names the copy in what it says.
 */
export async function unpackCopy(tarball, unpacked, pin, what) {
  // A fresh folder, the archive's files, and the tree they make.
  await fs.mkdir(unpacked);
  run('tar', ['--no-same-owner', '-xzf', tarball, '-C', unpacked]);
  // Git skips a .git folder, and one could carry settings of its own:
  // a copy holds none, anywhere.
  const named = (await fs.readdir(unpacked, { recursive: true })).find((entry) => path.basename(entry) === '.git');
  if (named) throw refuse(`${what} holds ${named}, which a copy of a commit's files never does.`);
  const tree = await treeWithLinks(unpacked);
  if (tree !== pin.tree) {
    throw refuse(`${what} unpacks to tree ${tree}, not the pinned ${pin.tree} of commit ${pin.commit}.`);
  }
  return tree;
}

/**
 * Puts this repository's copy of the submodule at `where` into the Git
 * checkout `dir`, checked as the header says.
 */
export async function submoduleCopy(dir, where, pin) {
  const wanted = recorded(dir, where);
  if (wanted !== pin.commit) {
    throw refuse(`${where}: ${dir} records commit ${wanted}, but its copy is pinned to commit ${pin.commit}.`);
  }
  const sub = path.join(dir, where);
  // An unfetched submodule is an empty folder in the checkout.
  const held = await fs.readdir(sub).catch(() => []);
  if (held.length) throw new Error(`${where} isn't empty, so its copy can't go there.`);
  const tarball = `${sub}.copy.tar.gz`;
  const unpacked = `${sub}.copy`;
  await fs.rm(unpacked, { recursive: true, force: true });
  try {
    try {
      run('curl', ['-fsSL', '--retry', '3', '-o', tarball, pin.url]);
    } catch (error) {
      throw refuse(`${where}: its copy can't be downloaded from ${pin.url}, and nothing is taken in its place. (${error.message.split('\n')[0]})`);
    }
    const got = sha256(tarball);
    if (got !== pin.sha256) throw refuse(`${where}: ${pin.url} has SHA-256 ${got}, not the pinned ${pin.sha256}.`);
    await unpackCopy(tarball, unpacked, pin, `${where}: ${pin.url}`);
    await fs.rm(sub, { recursive: true, force: true });
    await fs.rename(unpacked, sub);
  } finally {
    await fs.rm(tarball, { force: true });
    await fs.rm(unpacked, { recursive: true, force: true });
  }
  console.log(`  ${where} from ${pin.url}: commit ${pin.commit}, tree ${pin.tree}`);
}

/** Fetches a Git source into `dir`. Returns the URL it came from. */
export async function fetchGitSource(source, dir, { releases = RELEASES } = {}) {
  checkSubmodules(source, releases);
  const git = (...args) => run('git', ['-C', dir, ...args]);
  await fs.mkdir(dir);
  git('init', '--quiet');
  git('remote', 'add', 'origin', source.url);
  // A project with no release tag for what is built is pinned by commit.
  const ref = source.tag ? `refs/tags/${source.tag}` : source.commit;
  git('fetch', '--quiet', '--depth', '1', 'origin', ref);
  const tagged = read('git', ['-C', dir, 'rev-parse', 'FETCH_HEAD^{commit}']).trim();
  if (tagged !== source.commit) {
    throw refuse(`${source.name} ${source.tag} is now ${tagged}, not the pinned ${source.commit}.`);
  }
  git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', tagged);
  console.log(`${source.name} ${source.tag ?? ''} at ${tagged}, from ${source.url}`);

  const urls = source.submoduleUrls ?? {};
  const copies = source.submoduleCopies ?? {};
  const mirrors = source.mirrors ?? {};
  const direct = (source.submodules ?? []).filter((where) => !copies[where] && !mirrors[where]);
  if (direct.length) {
    // Registered from .gitmodules, then pointed at another host where the
    // source says so, before anything is fetched.
    git('submodule', '--quiet', 'init', '--', ...direct);
    for (const [where, url] of Object.entries(urls)) {
      git('config', `submodule.${declared(dir, where).name}.url`, url);
    }
    // --init again for the submodules inside these, which keeps the URLs
    // set above.
    git('submodule', 'update', '--init', '--recursive', '--depth', '1', '--', ...direct);
    for (const where of direct) console.log(`  ${where} at ${recorded(dir, where)}, from ${urls[where] ?? declared(dir, where).url}`);
  }
  for (const [where, pin] of Object.entries(copies)) await submoduleCopy(dir, where, pin);
  for (const [where, pin] of Object.entries(mirrors)) await fetchSubmodule(dir, where, pin);
  return source.url;
}
