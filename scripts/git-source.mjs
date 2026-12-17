// SPDX-License-Identifier: GPL-3.0-or-later
// A source fetched with Git at its pinned commit, with the submodules it
// names; or, when its host refuses it or doesn't answer in time, from
// this repository's own copy of that commit ("copy"): a tarball on the
// "sources" release, checked against its pinned size and SHA-256, and,
// once unpacked, against the commit's Git tree, each submodule against
// its own. Anything else is refused.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { fetchPinned, read, refuse, run, runFor } from './lib.mjs';
import { fetchSubmodule } from './submodule.mjs';
import { fromCopy, treeWithLinks } from './tree.mjs';

/** Where copies are kept: this repository's "sources" release. */
export const COPIES = 'https://github.com/vkhq/offlane-toolkits/releases/download/sources/';

/** How long a host with a copy has to give a source, and its submodules. */
const TIMEOUT = 20 * 60_000;

/** Fetches `source` with Git into `dir`, as it always was. */
async function fromGit(source, dir, timeout) {
  // Only a source with somewhere else to come from is given up on.
  const options = {
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '60' },
  };
  const net = (...args) =>
    source.copy ? runFor('git', ['-C', dir, ...args], options) : run('git', ['-C', dir, ...args]);
  const git = (...args) => run('git', ['-C', dir, ...args]);
  await fs.mkdir(dir);
  git('init', '--quiet');
  git('remote', 'add', 'origin', source.url);
  // A project with no release tag for what is built is pinned by commit.
  const ref = source.tag ? `refs/tags/${source.tag}` : source.commit;
  await net('fetch', '--quiet', '--depth', '1', 'origin', ref);
  const tagged = read('git', ['-C', dir, 'rev-parse', 'FETCH_HEAD^{commit}']).trim();
  if (tagged !== source.commit) {
    throw refuse(`${source.name} ${source.tag} is now ${tagged}, not the pinned ${source.commit}.`);
  }
  git('-c', 'advice.detachedHead=false', 'checkout', '--quiet', tagged);
  // A submodule with a mirror ("mirrors": its pinned commit and tree, and
  // the mirror's URL) is fetched on its own, from the mirror if its own
  // host fails (scripts/submodule.mjs).
  const mirrors = source.mirrors ?? {};
  const direct = (source.submodules ?? []).filter((where) => !mirrors[where]);
  if (direct.length) await net('submodule', 'update', '--init', '--recursive', '--depth', '1', '--', ...direct);
  for (const [where, pin] of Object.entries(mirrors)) await fetchSubmodule(dir, where, pin);
}

/**
 * Takes `source` from its copy into `dir`: the tarball, checked against
 * its pins, and the folder in it, checked against the commit's tree, with
 * every submodule the commit records as a link to its pinned commit
 * ("gitlinks"), and each submodule fetched ("submodules": its tree) as
 * that tree.
 */
export async function fromSourceCopy(source, dir) {
  const { copy } = source;
  await fs.rm(dir, { recursive: true, force: true });
  const tarball = `${dir}.copy.tar.gz`;
  try {
    try {
      fetchPinned(copy.url, tarball, copy);
    } catch (error) {
      if (error.pinned) throw error;
      // Most likely a copy pinned here that was never uploaded.
      throw refuse(
        `${source.name}'s copy can't be downloaded from ${copy.url}: is it on the "sources" release? ` +
          `Nothing else is taken in its place. (${error.message.split('\n')[0]})`,
      );
    }
    await fromCopy(tarball, copy.path, dir);
  } finally {
    await fs.rm(tarball, { force: true });
  }
  const check = async (where, tree, links) => {
    // A folder, not a link to one elsewhere.
    const at = path.join(dir, where);
    const stat = await fs.lstat(at).catch(() => null);
    if (!stat?.isDirectory()) throw refuse(`${copy.url} holds no folder ${where === '.' ? copy.path : where}.`);
    const got = await treeWithLinks(at, links);
    if (got !== tree) throw refuse(`${copy.url}'s ${where === '.' ? source.name : where} is tree ${got}, not the pinned ${tree}.`);
  };
  try {
    await check('.', copy.tree, copy.gitlinks);
    // A submodule it doesn't fetch is only a link in the tree: its folder,
    // which no tree is checked against, must hold nothing.
    for (const where of Object.keys(copy.gitlinks ?? {})) {
      if (copy.submodules?.[where]) continue;
      const held = await fs.readdir(path.join(dir, where)).catch(() => []);
      if (held.length) throw refuse(`${copy.url}'s ${where} holds files, though ${source.name} doesn't fetch that submodule.`);
    }
    for (const [where, tree] of Object.entries(copy.submodules ?? {})) {
      // The submodules inside this one, relative to it.
      const inner = Object.fromEntries(
        Object.entries(copy.gitlinks)
          .filter(([at]) => at.startsWith(`${where}/`))
          .map(([at, commit]) => [at.slice(where.length + 1), commit]),
      );
      await check(where, tree, inner);
    }
  } catch (error) {
    // Nothing that was refused is left where a build would take it.
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Stops unless a copy's pins cover what the source fetches. */
function checkPins(source, copies) {
  const { copy } = source;
  const sha1 = /^[0-9a-f]{40}$/;
  if (!copy.url?.startsWith(copies)) throw new Error(`${source.name}'s copy isn't on ${copies}.`);
  if ( !/^[0-9a-f]{64}$/.test(copy.sha256 ?? '') || !Number.isInteger(copy.size)) {
    throw new Error(`${source.name}'s copy needs its URL, SHA-256 and size.`);
  }
  if (!sha1.test(copy.tree ?? '')) throw new Error(`${source.name}'s copy needs the commit's tree.`);
  const links = copy.gitlinks ?? {};
  for (const where of source.submodules ?? []) {
    if (!sha1.test(links[where] ?? '') || !sha1.test(copy.submodules?.[where] ?? '')) {
      throw new Error(`${source.name}'s copy needs ${where}'s commit and tree.`);
    }
    const mirror = source.mirrors?.[where];
    if (mirror && (mirror.commit !== links[where] || mirror.tree !== copy.submodules[where])) {
      throw new Error(`${source.name}'s copy pins ${where} otherwise than its mirror does.`);
    }
  }
  for (const where of Object.keys(copy.submodules ?? {})) {
    if (!source.submodules?.includes(where)) throw new Error(`${source.name}'s copy holds ${where}, which it doesn't fetch.`);
  }
}

/**
 * Fetches a Git source into `dir`, from its own host or else its copy.
 * Returns where it came from.
 */
export async function fetchGitSource(source, dir, { timeout = TIMEOUT, copies = COPIES } = {}) {
  for (const where of Object.keys(source.mirrors ?? {})) {
    if (!source.submodules?.includes(where)) throw new Error(`${source.name} mirrors ${where}, which it doesn't fetch.`);
  }
  if (source.copy) checkPins(source, copies);
  try {
    await fromGit(source, dir, timeout);
    console.log(`${source.name} ${source.tag ?? ''} at ${source.commit}, from ${source.url}`);
    return source.url;
  } catch (error) {
    if (!source.copy || error.pinned) throw error;
    console.log(`${source.url} didn't give ${source.name} (${error.message.split('\n')[0]}); taking it from ${source.copy.url}.`);
  }
  if (existsSync(dir)) await fs.rm(dir, { recursive: true, force: true });
  await fromSourceCopy(source, dir);
  console.log(`${source.name} ${source.tag ?? ''} at ${source.commit}, from ${source.copy.url}: tree ${source.copy.tree}`);
  return source.copy.url;
}
