// SPDX-License-Identifier: GPL-3.0-or-later
// A file a toolkit takes as its makers publish it ("downloads"), fetched
// and checked against its pinned size and SHA-256, and, if its makers sign
// it, its signature checked against the pinned key. Used by
// fetch-sources.mjs; scripts/download.test.mjs shows what passes.
//
// A host that often refuses GitHub's runners can have its files taken
// from this repository's copies first (COPIES): a release that holds each
// file, byte for byte, as sha256-<its pinned SHA-256>, and its signature,
// as its makers published it, as the same name with .asc added. A copy
// must pass the same checks as the original; one that doesn't is refused,
// and nothing is taken in its place. Only when the copy can't be
// downloaded at all (most often: it isn't there) is the original fetched.
// Releases are immutable, so copies made later are in later releases
// (sources-2, sources-3, ...): a download whose copy isn't in its host's
// first release names the one it is in ("copy": "sources-<n>").
// scripts/copy-to-release.mjs makes such a release.
import fs from 'node:fs/promises';
import path from 'node:path';

import { RELEASES } from './git-source.mjs';
import { read, refuse, run, sha256 } from './lib.mjs';
import { checkSignature } from './signed.mjs';

/** The hosts whose files are taken from a copy first, and the release of
 *  this repository that holds the copies. */
export const COPIES = {
  'repo1.maven.org': 'sources-1',
};

/** A release that holds copies: sources-<n>. */
export const COPY_RELEASE = /^sources-[1-9][0-9]*$/;

/** Where this repository's copy of a download is, if its host has copies:
 *  in the release the download names ("copy"), or else its host's. */
export function copyOf(item) {
  const release = COPIES[new URL(item.url).hostname];
  if (!release || !/^[0-9a-f]{64}$/.test(item.sha256 ?? '')) return undefined;
  if (item.copy !== undefined && !COPY_RELEASE.test(item.copy)) {
    throw new Error(`${item.file}'s copy is in “${item.copy}”, which isn't a release of copies (sources-<n>).`);
  }
  return `${RELEASES}${item.copy ?? release}/sha256-${item.sha256}`;
}

/**
 * Downloads `url` into `to`. Package hosts refuse a burst of requests for
 * a while (429), and their caches now and then answer 404 for a file they
 * hold: curl tries again, waiting longer each time, before it gives up.
 * A copy, on GitHub's releases, is tried again only when GitHub fails; a
 * copy GitHub doesn't have fails at once, as `missing`.
 */
export function curlGet(to, url, { copy = false } = {}) {
  if (!copy) {
    run('curl', ['-fsSL', '--retry', '8', '--retry-all-errors', '-o', to, url]);
    return;
  }
  const status = read('curl', ['-sSL', '--retry', '8', '-w', '%{http_code}', '-o', to, url]).trim();
  if (status === '200') return;
  const error = new Error(`${url} answered HTTP ${status}.`);
  if (status === '404') error.missing = true;
  throw error;
}

/**
 * Fetches a download into `file` and checks it: from its copy first, if
 * its host has copies, otherwise (or if the copy can't be downloaded) from
 * its URL. Its signature, if it has one, comes from where the file came
 * from (the copy's beside it, or, if the copy has none, the original's),
 * and is kept as <file>.sig. `get` downloads (curlGet; a stand-in in
 * tests). With `copies: false`, only the original is fetched, as when a
 * copy is made of it. Returns where the file came from, and logs it.
 */
export async function fetchDownload(item, file, get = curlGet, { copies = true } = {}) {
  const copy = copies ? copyOf(item) : undefined;
  let from = item.url;
  if (copy) {
    try {
      await get(file, copy, { copy: true });
      from = copy;
    } catch (error) {
      console.log(`  no copy of ${item.file} at ${copy} (${error.message.split('\n')[0]}): taking it from ${item.url}`);
    }
  }
  if (from === item.url) await get(file, item.url);

  const bytes = await fs.readFile(file);
  const sum = sha256(file);
  if (bytes.length !== item.size || sum !== item.sha256) {
    const found = `${bytes.length} bytes with SHA-256 ${sum}`;
    const pinned = `the pinned ${item.size} bytes with SHA-256 ${item.sha256}`;
    if (from === copy) {
      throw refuse(`The copy of ${item.file} at ${copy} is ${found}, not ${pinned}; nothing is taken in its place.`);
    }
    throw refuse(`${item.file} is ${found}, not ${pinned}.`);
  }
  console.log(`  ${item.file} from ${from}`);

  if (item.signature) {
    const { url, key, fingerprint } = item.signature;
    const signature = `${file}.sig`;
    let sigFrom = url;
    if (from === copy) {
      try {
        await get(signature, `${copy}.asc`, { copy: true });
        sigFrom = `${copy}.asc`;
      } catch (error) {
        console.log(`  no copy of ${item.file}'s signature (${error.message.split('\n')[0]}): taking it from ${url}`);
      }
    }
    if (sigFrom === url) await get(signature, url);
    await withKey(path.dirname(file), key, get, (keyFile) =>
      checkSignature({ file, signature, keyFile, fingerprint, what: item.file }));
    console.log(`  signature from ${sigFrom}, by ${fingerprint}: good`);
  }
  return from;
}

/** Fetches a key as published, into a folder of its own beside `into`. */
export async function withKey(into, key, get, use) {
  const dir = await fs.mkdtemp(path.join(into, '.key-'));
  try {
    const keyFile = path.join(dir, 'key.asc');
    await get(keyFile, key);
    return await use(keyFile);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
