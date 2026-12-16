// SPDX-License-Identifier: GPL-3.0-or-later
// A source tree checked against the Git tree hash of the commit it is
// pinned to, wherever it was fetched from.
import fs from 'node:fs/promises';
import path from 'node:path';

import { read, run } from './lib.mjs';

/**
 * The Git tree hash of `dir` as it stands: no line-ending changes, and the
 * submodules as links to their pinned commits ("gitlinks"), as Git records
 * them. It makes a Git repository in `dir` to work it out.
 */
export async function treeHash(dir, gitlinks = {}) {
  const git = (...args) => run('git', ['-C', dir, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  git('init', '--quiet');
  await fs.writeFile(path.join(dir, '.git', 'info', 'attributes'), '* -text -filter -diff\n');
  git('-c', 'core.autocrlf=false', 'add', '-A', '-f');
  for (const [where, commit] of Object.entries(gitlinks)) {
    git('update-index', '--add', '--cacheinfo', `160000,${commit},${where}`);
  }
  return read('git', ['-C', dir, 'write-tree']).trim();
}

/** Stops unless `dir` is the pinned tree. */
export async function checkTree(dir, hash, gitlinks, name) {
  const tree = await treeHash(dir, gitlinks);
  if (tree !== hash) throw new Error(`${name} is tree ${tree}, not the pinned ${hash}.`);
  return tree;
}

/**
 * Takes the folder `inner` out of a source archive this repository
 * published, into `dir`. The archive itself is checked against its pins
 * before this, and the tree against its hash after.
 */
export async function fromCopy(tarball, inner, dir) {
  if (path.isAbsolute(inner) || inner.split('/').includes('..')) {
    throw new Error(`${inner} is not a folder inside the archive.`);
  }
  const unpacked = `${dir}.unpacked`;
  await fs.rm(unpacked, { recursive: true, force: true });
  await fs.mkdir(unpacked);
  try {
    run('tar', ['--no-same-owner', '-xzf', tarball, '-C', unpacked, inner]);
    await fs.rename(path.join(unpacked, inner), dir);
  } finally {
    await fs.rm(unpacked, { recursive: true, force: true });
  }
}
