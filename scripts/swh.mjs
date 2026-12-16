#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Sources kept by Software Heritage's archive ("swh" in toolkit.json), for
// projects whose own repository is gone.
//
// A source is fetched as the archive's bundle of a directory (its "flat"
// vault bundle: a .tar.gz holding one folder named by the directory's
// SWHID), from this repository's own copy first: an asset of the release
// tagged "sources", named by that SWHID (swh_1_dir_<hash>.tar.gz). If the
// copy is missing, or isn't the pinned tree, it comes from the archive
// itself. Either way its tree is checked against the directory's hash,
// which is the commit's own Git tree hash, so the copy is trusted for
// nothing.
//
//   node scripts/swh.mjs <toolkit> <folder>
//
// fetches each of a toolkit's archived sources from Software Heritage into
// <folder>, as the bundle the copy holds, checked: for the workflow that
// keeps the copy. The archive asks for SWH_TOKEN (a Software Heritage API
// token), if set.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { read, readToolkit, run } from './lib.mjs';

export const SWH = 'https://archive.softwareheritage.org/api/1';
export const COPY = 'https://github.com/vkhq/offlane-toolkits/releases/download/sources';

/** The hash an SWHID of a directory names. */
function hashOf(directory) {
  const hash = directory.match(/^swh:1:dir:([0-9a-f]{40})$/)?.[1];
  if (!hash) throw new Error(`“${directory}” isn't the SWHID of a directory.`);
  return hash;
}

/** The name of a directory's bundle in the copy: its SWHID, with the colons
 *  that release assets can't hold made underscores. */
export const bundleName = (directory) => `swh_1_dir_${hashOf(directory)}.tar.gz`;

/** Asks the archive for a directory's bundle, waits until it is made, and
 *  downloads it to `file`. */
export async function fromSoftwareHeritage(directory, file, { swh = SWH, token = process.env.SWH_TOKEN, wait = 10_000 } = {}) {
  const hash = hashOf(directory);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const cook = `${swh}/vault/flat/swh:1:dir:${hash}/`;
  const ask = async (method) => {
    const response = await fetch(cook, { method, headers });
    if (!response.ok) {
      throw new Error(`Software Heritage answered ${response.status} to ${method} ${cook}${token ? '' : ' (no SWH_TOKEN was given)'}.`);
    }
    return response.json();
  };
  let state = await ask('POST');
  for (let i = 0; state.status !== 'done'; i++) {
    if (state.status === 'failed' || i > 180) {
      throw new Error(`Software Heritage couldn't make the bundle of ${directory}: ${state.progress_message ?? state.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    state = await ask('GET');
  }
  // The token goes to curl on its input, not on its command line.
  const args = ['-fsSL', '--retry', '3', '-o', file];
  if (token) args.push('-H', '@-');
  const result = spawnSync('curl', [...args, state.fetch_url], {
    input: token ? `Authorization: Bearer ${token}\n` : '',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (result.status !== 0) {
    throw new Error(`Software Heritage refused the bundle, ${state.fetch_url}${token ? '' : ' (no SWH_TOKEN was given)'}.`);
  }
}

/** Unpacks a bundle into `dir` and checks that its tree, as Git would hash
 *  it, is the pinned directory. `dir` is left only if it is. */
export async function unpackChecked(tarball, { directory, gitlinks = {} }, dir) {
  const hash = hashOf(directory);
  const unpacked = `${dir}.unpacked`;
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(unpacked, { recursive: true, force: true });
  await fs.mkdir(unpacked, { recursive: true });
  try {
    run('tar', ['-xzf', tarball, '-C', unpacked]);
    const top = path.join(unpacked, directory);
    if (!existsSync(top)) throw new Error(`${path.basename(tarball)} holds no folder ${directory}.`);
    await fs.rename(top, dir);
  } finally {
    await fs.rm(unpacked, { recursive: true, force: true });
  }
  // No Git tree holds a ".git" (Git refuses one, in any case), and one in
  // the bundle would be read by the git commands below (its config can
  // name commands git runs), so a bundle holding one is refused unread.
  const dotGit = (await fs.readdir(dir, { recursive: true }))
    .find((entry) => path.basename(entry).toLowerCase() === '.git');
  if (dotGit !== undefined) {
    await fs.rm(dir, { recursive: true, force: true });
    throw new Error(`The bundle holds ${dotGit}, which no Git tree can.`);
  }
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
    await fs.rm(dir, { recursive: true, force: true });
    throw new Error(`The bundle is tree ${tree}, not the pinned ${hash}.`);
  }
  return tree;
}

/** Fetches an archived source into `dir`, from the copy or else from the
 *  archive, checked. Says which it came from. */
export async function fromArchive(source, dir, { copy = COPY, swh = SWH, token, wait } = {}) {
  const { directory } = source.swh;
  const tarball = `${dir}.tar.gz`;
  const url = `${copy}/${bundleName(directory)}`;
  try {
    run('curl', ['-fsSL', '--retry', '3', '-o', tarball, url]);
    const tree = await unpackChecked(tarball, source.swh, dir);
    console.log(`${source.name} ${source.tag ?? ''} from this repository's copy of Software Heritage's bundle, ${url}, tree ${tree}`);
    return 'copy';
  } catch (error) {
    console.log(`::warning::${source.name}: not from the copy (${error.message}); asking Software Heritage.`);
  } finally {
    await fs.rm(tarball, { force: true });
  }
  try {
    await fromSoftwareHeritage(directory, tarball, { swh, token, wait });
    const tree = await unpackChecked(tarball, source.swh, dir);
    console.log(`${source.name} ${source.tag ?? ''} from Software Heritage, tree ${tree}`);
    return 'archive';
  } finally {
    await fs.rm(tarball, { force: true });
  }
}

// node scripts/swh.mjs <toolkit> <folder>: the bundles for the copy.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [id, folder] = process.argv.slice(2);
  if (!id || !folder) throw new Error('Usage: node scripts/swh.mjs <toolkit> <folder>');
  const archived = readToolkit(id).sources.filter((s) => s.swh);
  if (archived.length === 0) throw new Error(`${id} has no source from Software Heritage.`);
  await fs.mkdir(folder, { recursive: true });
  for (const source of archived) {
    const file = path.join(folder, bundleName(source.swh.directory));
    await fromSoftwareHeritage(source.swh.directory, file);
    const check = await fs.mkdtemp(path.join(folder, '.check-'));
    try {
      const tree = await unpackChecked(file, source.swh, path.join(check, 'tree'));
      const { size } = await fs.stat(file);
      console.log(`${path.basename(file)}: ${source.name} ${source.tag ?? ''}, tree ${tree}, ${size} bytes`);
    } finally {
      await fs.rm(check, { recursive: true, force: true });
    }
  }
}
