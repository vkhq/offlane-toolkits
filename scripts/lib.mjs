// SPDX-License-Identifier: GPL-3.0-or-later
// Shared by the scripts: where things are, reading a toolkit's description,
// running a program.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

/**
 * Runs a program as `run` does, but gives up after `timeout` ms. It runs
 * in a process group of its own, so that what it started (such as Git's
 * transport to a host) is stopped with it, rather than hold on to the
 * output.
 */
export function runFor(command, args, { timeout, env = process.env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env, detached: true });
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }, timeout);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} failed (${signal ? `no answer in ${timeout / 1000} s` : code}).`));
    });
  });
}

/**
 * An error saying that what was fetched isn't what was pinned. Unlike a
 * host that fails, it is never a reason to fetch it from elsewhere.
 */
export function refuse(message) {
  return Object.assign(new Error(message), { pinned: true });
}

export const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * curl's arguments to download `url` into `file`. Hackage now and then
 * resets an HTTP/2 stream mid-file, which --retry alone doesn't retry:
 * from hackage.haskell.org, HTTP/1.1, and every error tried again, after
 * a short wait. What comes is checked against its pins all the same.
 */
export function curlArgs(url, file) {
  const args = ['-fsSL', '--retry', '3'];
  if (new URL(url).hostname === 'hackage.haskell.org') {
    args.push('--http1.1', '--retry-all-errors', '--retry-delay', '2');
  }
  return [...args, '-o', file, url];
}

/** Downloads a file and checks it against its pinned SHA-256 (and size). */
export function fetchPinned(url, file, pin) {
  run('curl', curlArgs(url, file));
  const size = statSync(file).size;
  if (pin.size !== undefined && size !== pin.size) {
    throw refuse(`${url} is ${size} bytes, not the pinned ${pin.size}.`);
  }
  if (sha256(file) !== pin.sha256) throw refuse(`${url} isn't the file that was pinned.`);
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
