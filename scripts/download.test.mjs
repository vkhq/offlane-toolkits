// SPDX-License-Identifier: GPL-3.0-or-later
// Where a download comes from, and what a copy of one must be: run with
//   node --test scripts/*.test.mjs
// A stand-in serves the files: nothing here reaches the network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { COPIES, copyOf, fetchDownload } from './download.mjs';
import { RELEASES } from './git-source.mjs';

const MAVEN = 'https://repo1.maven.org/maven2/org/example/lib/1.0/lib-1.0-sources.jar';
const KEY = 'https://keys.example/maker.asc';
const OTHER_KEY = 'https://keys.example/other.asc';

let dir;
const keys = {};
const gpg = (home, ...args) => {
  const r = spawnSync('gpg', ['--homedir', home, '--batch', '--no-tty', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

const jar = Buffer.from('the source jar, as its makers published it\n');
const wrong = Buffer.from('the source jar, as its makers published it?\n');
let sha256;
let signature; // the maker's signature of jar
let otherSignature; // another key's signature of jar
let wrongSignature; // the maker's signature of other bytes

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'download-'));
  for (const name of ['maker', 'other']) {
    const home = mkdtempSync(path.join(os.tmpdir(), 'gpg-'));
    gpg(home, '--passphrase', '', '--quick-gen-key', `offlane-toolkits test key: ${name}`, 'ed25519', 'sign', 'never');
    const fingerprint = gpg(home, '--with-colons', '--list-keys').split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
    keys[name] = { home, fingerprint, armored: gpg(home, '--armor', '--export', fingerprint) };
  }
  const file = path.join(dir, 'jar');
  writeFileSync(file, jar);
  writeFileSync(`${file}.wrong`, wrong);
  const sign = (name, what = file) => {
    const r = spawnSync('gpg', ['--homedir', keys[name].home, '--batch', '--no-tty', '--armor', '--detach-sign', '-o', '-', what]);
    assert.equal(r.status, 0, String(r.stderr));
    return r.stdout;
  };
  signature = sign('maker');
  otherSignature = sign('other');
  wrongSignature = sign('maker', `${file}.wrong`);
  sha256 = spawnSync('sha256sum', [file], { encoding: 'utf8' }).stdout.split(' ')[0];
});

after(() => {
  for (const { home } of Object.values(keys)) rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const item = (url = MAVEN) => ({
  name: 'lib 1.0, its source',
  url,
  file: 'lib-1.0-sources.jar',
  size: jar.length,
  sha256,
  signature: { url: `${url}.asc`, key: KEY, fingerprint: keys.maker.fingerprint },
});

/** A stand-in for the hosts: `files` maps a URL to what it serves; any
 *  other URL is missing, as a 404 is. Every URL asked for is in `asked`. */
function host(files) {
  const served = { [KEY]: keys.maker.armored, [OTHER_KEY]: keys.other.armored, ...files };
  const asked = [];
  const get = (to, url) => {
    asked.push(url);
    if (!(url in served)) throw Object.assign(new Error(`${url} answered HTTP 404.`), { missing: true });
    writeFileSync(to, served[url]);
  };
  return { get, asked };
}

const into = () => mkdtempSync(path.join(dir, 'into-'));
const quietly = async (run) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
  }
};

test('a copy is found from the pin alone, for hosts with copies only', () => {
  assert.deepEqual(COPIES, { 'repo1.maven.org': 'sources-1' });
  assert.equal(copyOf(item()), `${RELEASES}sources-1/sha256-${sha256}`);
  assert.equal(copyOf(item('https://github.com/example/lib/releases/download/v1/lib.jar')), undefined);
  assert.equal(copyOf(item('https://repo1.maven.org.example/lib.jar')), undefined);
  assert.equal(copyOf({ ...item(), sha256: 'not a sha-256' }), undefined);
});

test('the copy is taken, with its signature, and the original is never asked for', async () => {
  const copy = copyOf(item());
  const { get, asked } = host({ [copy]: jar, [`${copy}.asc`]: signature, [MAVEN]: wrong });
  const file = path.join(into(), 'lib-1.0-sources.jar');
  assert.equal(await quietly(() => fetchDownload(item(), file, get)), copy);
  assert.deepEqual(readFileSync(file), jar);
  assert.deepEqual(readFileSync(`${file}.sig`), Buffer.from(signature));
  assert.deepEqual(asked, [copy, `${copy}.asc`, KEY]);
});

test('a missing copy: the original is taken, as before', async () => {
  const { get, asked } = host({ [MAVEN]: jar, [`${MAVEN}.asc`]: signature });
  const file = path.join(into(), 'lib-1.0-sources.jar');
  assert.equal(await quietly(() => fetchDownload(item(), file, get)), MAVEN);
  assert.deepEqual(readFileSync(file), jar);
  assert.deepEqual(asked, [copyOf(item()), MAVEN, `${MAVEN}.asc`, KEY]);
});

test('a copy whose signature is missing takes the original signature, still checked', async () => {
  const copy = copyOf(item());
  const { get, asked } = host({ [copy]: jar, [`${MAVEN}.asc`]: signature });
  const file = path.join(into(), 'lib-1.0-sources.jar');
  assert.equal(await quietly(() => fetchDownload(item(), file, get)), copy);
  assert.deepEqual(asked, [copy, `${copy}.asc`, `${MAVEN}.asc`, KEY]);
});

test('a copy with other bytes is refused, and the original is not taken in its place', async () => {
  const copy = copyOf(item());
  const { get, asked } = host({ [copy]: wrong, [`${copy}.asc`]: signature, [MAVEN]: jar, [`${MAVEN}.asc`]: signature });
  const file = path.join(into(), 'lib-1.0-sources.jar');
  await assert.rejects(quietly(() => fetchDownload(item(), file, get)), (error) => {
    assert.equal(error.pinned, true);
    assert.match(error.message, new RegExp(`copy of lib-1\\.0-sources\\.jar at ${copy} is ${wrong.length} bytes with SHA-256 [0-9a-f]{64}, not the pinned ${jar.length} bytes with SHA-256 ${sha256}`));
    assert.match(error.message, /nothing is taken in its place/);
    return true;
  });
  assert.deepEqual(asked, [copy]);
});

test('a copy of the same size with other bytes is refused too', async () => {
  const copy = copyOf(item());
  const same = Buffer.from(jar);
  same[0] ^= 1;
  const { get } = host({ [copy]: same, [MAVEN]: jar });
  await assert.rejects(quietly(() => fetchDownload(item(), path.join(into(), 'f'), get)), /not the pinned/);
});

test("a copy's signature is checked: another key's is refused, and nothing is taken in its place", async () => {
  const copy = copyOf(item());
  const { get, asked } = host({ [copy]: jar, [`${copy}.asc`]: otherSignature, [MAVEN]: jar, [`${MAVEN}.asc`]: signature });
  await assert.rejects(quietly(() => fetchDownload(item(), path.join(into(), 'f'), get)), /signature isn't good, or isn't by/);
  assert.ok(!asked.includes(MAVEN) && !asked.includes(`${MAVEN}.asc`));
});

test("the maker's signature of other bytes is refused for a copy", async () => {
  const copy = copyOf(item());
  const { get } = host({ [copy]: jar, [`${copy}.asc`]: wrongSignature });
  await assert.rejects(quietly(() => fetchDownload(item(), path.join(into(), 'f'), get)), /signature isn't good/);
});

test('the key must still be the pinned one', async () => {
  const copy = copyOf(item());
  const { get } = host({ [copy]: jar, [`${copy}.asc`]: signature });
  const pinnedOther = { ...item(), signature: { ...item().signature, key: OTHER_KEY } };
  await assert.rejects(quietly(() => fetchDownload(pinnedOther, path.join(into(), 'f'), get)), /isn't the pinned/);
});

test('a host without copies is fetched as before, and no copy is asked for', async () => {
  const url = 'https://github.com/example/lib/releases/download/v1/lib-1.0-sources.jar';
  const { get, asked } = host({ [url]: jar, [`${url}.asc`]: signature });
  assert.equal(await quietly(() => fetchDownload(item(url), path.join(into(), 'f'), get)), url);
  assert.deepEqual(asked, [url, `${url}.asc`, KEY]);
});

test('an original with other bytes is refused, as before', async () => {
  const { get } = host({ [MAVEN]: wrong });
  await assert.rejects(quietly(() => fetchDownload(item(), path.join(into(), 'f'), get)), /lib-1\.0-sources\.jar is \d+ bytes with SHA-256 [0-9a-f]{64}, not the pinned/);
});

test('a download whose copy is in a later release names it, and only a release of copies', () => {
  assert.equal(copyOf({ ...item(), copy: 'sources-3' }), `${RELEASES}sources-3/sha256-${sha256}`);
  for (const copy of ['sources', 'sources-0', 'sources-03', 'pandoc-3.14-r1', '../sources-3', 'sources-3/x']) {
    assert.throws(() => copyOf({ ...item(), copy }), /isn't a release of copies/);
  }
  // A host without copies has none, whatever the download says.
  assert.equal(copyOf({ ...item('https://example.org/lib.jar'), copy: 'sources-3' }), undefined);
});

test('the copy a download names is taken, checked as any other', async () => {
  const pinned = { ...item(), copy: 'sources-3' };
  const copy = copyOf(pinned);
  const { get, asked } = host({ [copy]: jar, [`${copy}.asc`]: signature, [MAVEN]: wrong });
  assert.equal(await quietly(() => fetchDownload(pinned, path.join(into(), 'f'), get)), copy);
  assert.deepEqual(asked, [copy, `${copy}.asc`, KEY]);
  const { get: getWrong } = host({ [copy]: wrong, [MAVEN]: jar });
  await assert.rejects(quietly(() => fetchDownload(pinned, path.join(into(), 'f'), getWrong)), /nothing is taken in its place/);
});

test('when a copy is being made, only the original is fetched', async () => {
  const copy = copyOf(item());
  const { get, asked } = host({ [copy]: jar, [`${copy}.asc`]: signature, [MAVEN]: jar, [`${MAVEN}.asc`]: signature });
  assert.equal(await quietly(() => fetchDownload(item(), path.join(into(), 'f'), get, { copies: false })), MAVEN);
  assert.deepEqual(asked, [MAVEN, `${MAVEN}.asc`, KEY]);
});
