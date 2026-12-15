// SPDX-License-Identifier: GPL-3.0-or-later
// What a signed list of checksums lets through: run with
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkSignature, listedSha256 } from './signed.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

test('a list of checksums gives a file its SHA-256, by its name there', () => {
  const list = [`${A}  ./ghc-9.6.7-src.tar.xz`, `${B}  node-v26.10.0.tar.xz`, `${A.toUpperCase()} *tool.zip`, ''].join('\n');
  assert.equal(listedSha256(list, './ghc-9.6.7-src.tar.xz'), A);
  assert.equal(listedSha256(list, 'ghc-9.6.7-src.tar.xz'), A);
  assert.equal(listedSha256(list, 'node-v26.10.0.tar.xz'), B);
  assert.equal(listedSha256(list, 'tool.zip'), A);
  assert.equal(listedSha256(list.replaceAll('\n', '\r\n'), 'node-v26.10.0.tar.xz'), B);
});

test('a list that does not name the file, or names it twice, or badly, gives nothing', () => {
  assert.throws(() => listedSha256(`${A}  other.tar.xz\n`, 'node-v26.10.0.tar.xz'), /doesn't name/);
  // A name that only ends like it isn't it.
  assert.throws(() => listedSha256(`${A}  win-x64/node-v26.10.0.tar.xz\n`, 'node-v26.10.0.tar.xz'), /doesn't name/);
  assert.throws(() => listedSha256(`${A}  f.tar.xz\n${B}  f.tar.xz\n`, 'f.tar.xz'), /different/);
  assert.throws(() => listedSha256(`${'a'.repeat(40)}  f.tar.xz\n`, 'f.tar.xz'), /not a SHA-256/);
  // The same sum twice is still one answer.
  assert.equal(listedSha256(`${A}  f.tar.xz\n${A}  ./f.tar.xz\n`, 'f.tar.xz'), A);
});

// Two keys of our own, made for the test, with no passphrase.
let dir;
const keys = {};
const gpg = (home, ...args) => {
  const r = spawnSync('gpg', ['--homedir', home, '--batch', '--no-tty', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'signed-'));
  for (const name of ['maker', 'other']) {
    const home = mkdtempSync(path.join(os.tmpdir(), 'gpg-'));
    gpg(home, '--passphrase', '', '--quick-gen-key', `offlane-toolkits test key: ${name}`, 'ed25519', 'sign', 'never');
    const fingerprint = gpg(home, '--with-colons', '--list-keys').split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
    const keyFile = path.join(dir, `${name}.asc`);
    writeFileSync(keyFile, gpg(home, '--armor', '--export', fingerprint));
    keys[name] = { home, fingerprint, keyFile };
  }
});

after(() => {
  for (const { home } of Object.values(keys)) rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const signed = (by, text, name) => {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  gpg(keys[by].home, '--yes', '--detach-sign', '-o', `${file}.sig`, file);
  return file;
};

test('a list signed by the pinned key passes', async () => {
  const file = signed('maker', `${A}  ./f.tar.xz\n`, 'good.sums');
  await checkSignature({ file, signature: `${file}.sig`, keyFile: keys.maker.keyFile, fingerprint: keys.maker.fingerprint });
  assert.equal(listedSha256(readFileSync(file, 'utf8'), 'f.tar.xz'), A);
});

test('a list changed after it was signed is refused', async () => {
  const file = signed('maker', `${A}  ./f.tar.xz\n`, 'changed.sums');
  writeFileSync(file, `${B}  ./f.tar.xz\n`);
  await assert.rejects(
    checkSignature({ file, signature: `${file}.sig`, keyFile: keys.maker.keyFile, fingerprint: keys.maker.fingerprint }),
    /isn't good/,
  );
});

test('a list signed by another key is refused', async () => {
  const file = signed('other', `${A}  ./f.tar.xz\n`, 'other.sums');
  // With the pinned maker's key: the signature isn't by it.
  await assert.rejects(
    checkSignature({ file, signature: `${file}.sig`, keyFile: keys.maker.keyFile, fingerprint: keys.maker.fingerprint }),
    /isn't good/,
  );
  // With the signer's own key fetched in its place: not the pinned key.
  await assert.rejects(
    checkSignature({ file, signature: `${file}.sig`, keyFile: keys.other.keyFile, fingerprint: keys.maker.fingerprint }),
    /isn't the pinned/,
  );
});

test('each list of checksums pandoc pins names a signature with a key and a fingerprint', () => {
  const toolkit = JSON.parse(readFileSync(new URL('../toolkits/pandoc/toolkit.json', import.meta.url), 'utf8'));
  const listed = toolkit.downloads.filter((d) => d.checksums);
  assert.deepEqual(listed.map((d) => d.file).sort(), [
    'cabal.tar.xz', 'ghc-linux-source.tar.xz', 'ghc-linux.tar.xz', 'nodejs-source.tar.xz',
  ]);
  for (const d of listed) {
    const { url, name, signature } = d.checksums;
    assert.match(url, /^https:\/\//, d.file);
    assert.ok(name, d.file);
    assert.match(signature.url, /^https:\/\//, d.file);
    assert.match(signature.key, /^https:\/\//, d.file);
    assert.match(signature.fingerprint, /^[0-9A-F]{40}$/, d.file);
    assert.ok(signature.key.includes(signature.fingerprint), `${d.file}'s key is fetched by its fingerprint`);
  }
});
