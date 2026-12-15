// SPDX-License-Identifier: GPL-3.0-or-later
// Checking what makers sign: a signature by a pinned key, and a signed list
// of checksums (such as SHA256SUMS) that names a file with its SHA-256.
// Used by fetch-sources.mjs; scripts/signed.test.mjs shows what passes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { read, run } from './lib.mjs';

/**
 * The SHA-256 a list of checksums gives `name`, as sha256sum writes one:
 * "<64 hex digits>  <name>", the name maybe after "*" (binary mode) or
 * "./". A list that doesn't name it, or names it twice with different
 * sums, or names it with something that isn't a SHA-256, gives nothing to
 * trust: it throws.
 */
export function listedSha256(text, name) {
  const want = name.replace(/^\.\//, '');
  const sums = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([0-9A-Fa-f]+) [ *](.+)$/);
    if (!m || m[2].replace(/^\.\//, '') !== want) continue;
    if (!/^[0-9a-fA-F]{64}$/.test(m[1])) throw new Error(`The list names ${name} with “${m[1]}”, not a SHA-256.`);
    sums.add(m[1].toLowerCase());
  }
  if (sums.size === 0) throw new Error(`The list doesn't name ${name}.`);
  if (sums.size > 1) throw new Error(`The list names ${name} with ${sums.size} different SHA-256s.`);
  return [...sums][0];
}

/**
 * Whether `signature` (a detached signature, a file) is a good signature
 * of `file` by the key whose fingerprint is pinned, `keyFile` being that
 * key as published. Throws if the key isn't the pinned one, or the
 * signature isn't good, or is by another key. A subkey's signature counts
 * as its primary key's, which gpgv's status line names.
 */
export async function checkSignature({ file, signature, keyFile, fingerprint, what = path.basename(file) }) {
  // A short path of its own: gpg's sockets can't be deep in a folder on a
  // Mac, and gpgv, which checks the signature, needs none.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'gnupg-'));
  try {
    const gpg = ['--homedir', home, '--batch', '--no-tty', '--no-autostart'];
    const prints = read('gpg', [...gpg, '--with-colons', '--show-keys', keyFile])
      .split('\n')
      .filter((l) => l.startsWith('fpr:'))
      .map((l) => l.split(':')[9]);
    if (!prints.includes(fingerprint)) throw new Error(`The key for ${what} isn't the pinned ${fingerprint}.`);
    const keyring = path.join(home, 'key.gpg');
    run('gpg', [...gpg, '--yes', '-o', keyring, '--dearmor', keyFile]);
    const status = spawnSync('gpgv', ['--keyring', keyring, '--status-fd', '1', signature, file], { encoding: 'utf8' });
    const valid = status.stdout.split('\n').find((l) => l.startsWith('[GNUPG:] VALIDSIG '));
    if (status.status !== 0 || !valid || valid.split(' ').at(-1) !== fingerprint) {
      throw new Error(`${what}'s signature isn't good, or isn't by ${fingerprint}: ${status.stderr}`);
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}
