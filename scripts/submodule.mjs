// SPDX-License-Identifier: GPL-3.0-or-later
// A submodule fetched from where its project records it, or, when that
// host refuses it or doesn't answer in time, from a mirror of the same
// repository: at the very commit the project pins, with the pinned Git
// tree, whichever host gave it.
import fs from 'node:fs/promises';
import path from 'node:path';

import { read, refuse, run, runFor } from './lib.mjs';

/** The commit `dir`'s checked-out tree records for the submodule at `where`. */
export function recorded(dir, where) {
  const line = read('git', ['-C', dir, 'ls-tree', 'HEAD', '--', where]).trim();
  const [, mode, , commit, at] = line.match(/^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/) ?? [];
  if (mode !== '160000' || at !== where) throw new Error(`${where} is not a submodule of ${dir}.`);
  return commit;
}

/** The submodule's name and URL in `dir`'s .gitmodules. */
export function declared(dir, where) {
  const lines = read('git', ['-C', dir, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
  for (const line of lines.trim().split('\n')) {
    const [, name, at] = line.match(/^submodule\.(.*)\.path (.*)$/) ?? [];
    if (at === where) {
      const url = read('git', ['-C', dir, 'config', '-f', '.gitmodules', `submodule.${name}.url`]).trim();
      return { name, url };
    }
  }
  throw new Error(`${dir}'s .gitmodules doesn't name ${where}.`);
}

/** Stops unless the checkout at `sub` is the pinned commit and tree, unchanged. */
function check(sub, pin, from) {
  const at = (rev) => read('git', ['-C', sub, 'rev-parse', '--verify', rev]).trim();
  const commit = at('HEAD^{commit}');
  if (commit !== pin.commit) throw refuse(`${from} gave commit ${commit}, not the pinned ${pin.commit}.`);
  const tree = at('HEAD^{tree}');
  if (tree !== pin.tree) throw refuse(`${from} gave tree ${tree}, not the pinned ${pin.tree}.`);
  const changed = read('git', ['-C', sub, 'status', '--porcelain', '--ignored']).trim();
  if (changed) throw refuse(`${from}'s checkout isn't its commit as committed:\n${changed}`);
}

/**
 * Fetches the submodule at `where` in the Git checkout `dir`, pinned as
 * `pin`: { commit, tree, mirror }. The commit must be the one `dir`
 * records for it. It is fetched from the URL in .gitmodules first; if
 * that fails or takes longer than `timeout` ms, from `pin.mirror`. Either
 * way it must be the pinned commit with the pinned tree, or it stops.
 * Returns the URL it came from.
 */
export async function fetchSubmodule(dir, where, pin, { timeout = 300_000 } = {}) {
  for (const key of ['commit', 'tree']) {
    if (!/^[0-9a-f]{40}$/.test(pin[key] ?? '')) throw new Error(`${where}'s pinned ${key} isn't a full SHA-1.`);
  }
  if (!pin.mirror) throw new Error(`${where} has no mirror.`);
  const wanted = recorded(dir, where);
  if (wanted !== pin.commit) {
    throw refuse(`${dir} records ${where} at ${wanted}, not the pinned ${pin.commit}.`);
  }
  const { name, url } = declared(dir, where);
  const sub = path.join(dir, where);
  // A host that stops sending is given up on as one that refuses.
  const options = {
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '60' },
  };
  let from = url;
  try {
    await runFor('git', ['-C', dir, 'submodule', 'update', '--init', '--depth', '1', '--', where], options);
  } catch (error) {
    console.log(`${url} didn't give ${where} (${error.message.split('\n')[0]}); taking ${pin.commit} from ${pin.mirror}.`);
    await fs.rm(sub, { recursive: true, force: true });
    await fs.rm(path.join(dir, '.git', 'modules', name), { recursive: true, force: true });
    await fs.mkdir(sub, { recursive: true });
    run('git', ['-C', sub, 'init', '--quiet']);
    await runFor('git', ['-C', sub, 'fetch', '--quiet', '--depth', '1', pin.mirror, pin.commit], options);
    const got = read('git', ['-C', sub, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}']).trim();
    if (got !== pin.commit) throw refuse(`${pin.mirror} gave commit ${got}, not the pinned ${pin.commit}.`);
    run('git', ['-C', sub, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', got]);
    from = pin.mirror;
  }
  check(sub, pin, from);
  console.log(`  ${where} from ${from}: commit ${pin.commit}, tree ${pin.tree}`);
  return from;
}
