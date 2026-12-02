// SPDX-License-Identifier: GPL-3.0-or-later
// Shared by the scripts: where things are, reading a toolkit's description,
// running a program.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

/** Where each toolkit's sources, builds and staged files go; all ignored
 *  by git. */
export const WORK = path.join(ROOT, 'work');

export const dirs = (id, target) => ({
  sources: path.join(WORK, id, 'sources'),
  build: path.join(WORK, id, `build-${target}`),
  stage: path.join(WORK, id, `stage-${target}`),
  out: path.join(ROOT, 'out'),
});

/** A toolkit's description: toolkits/<id>/toolkit.json. */
export function readToolkit(id) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`No toolkit “${id}”.`);
  const file = path.join(ROOT, 'toolkits', id, 'toolkit.json');
  const toolkit = JSON.parse(readFileSync(file, 'utf8'));
  if (toolkit.id !== id) throw new Error(`${file} names another toolkit.`);
  return toolkit;
}

/** The release tag and file names for one build of a toolkit. */
export function names(toolkit, build) {
  if (!/^[1-9][0-9]*$/.test(String(build))) {
    throw new Error(`The build number must be 1 or more, not “${build}”.`);
  }
  const base = `${toolkit.id}-${toolkit.version}-r${build}`;
  return {
    tag: base,
    zip: (target) => `${base}-${target}.zip`,
    source: `${base}-source.tar.gz`,
  };
}

/** Runs a program, showing its output, and stops on failure. */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status ?? result.signal}).`,
    );
  }
}

/** Runs a program and returns what it printed. */
export function read(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed: ${result.stderr || result.status}`,
    );
  }
  return result.stdout;
}

/** Every Mach-O file under `dir`. */
export function machO(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, entry);
    if (!statSync(file).isFile()) continue;
    const head = readFileSync(file).subarray(0, 4).toString('hex');
    if (['cffaedfe', 'cefaedfe', 'cafebabe'].includes(head)) found.push(file);
  }
  return found;
}
