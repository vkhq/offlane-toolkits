// SPDX-License-Identifier: GPL-3.0-or-later
// Where a source kept by Software Heritage comes from, and what is let
// through: run with
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { COPY, bundleName, fromArchive, releaseTag } from './swh.mjs';

const LINK = 'c0bb220cb6e6f4e0fabb6f6db9efd53390ef5e56';

let dir;
let server;
let base;
let source;

/** Serves <folder>/copy as the copy's bundle (the one asset of the release
 *  swh-dir-<hash>) and <folder>/swh as the
 *  vault's, when there; else answers as the vault now answers GitHub's
 *  runners (403), and the copy, 404. Logs each request to
 *  <folder>/asked.log. */
const SERVER = `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const [folder, directory] = process.argv.slice(1);
const name = 'swh-dir-' + directory.slice(10) + '/swh_1_dir_' + directory.slice(10) + '.tar.gz';
const server = http.createServer((request, response) => {
  fs.appendFileSync(path.join(folder, 'asked.log'),
    (request.method + ' ' + request.url + ' ' + (request.headers.authorization || '')).trim() + '\\n');
  const file = (where) => fs.existsSync(path.join(folder, where)) ? fs.readFileSync(path.join(folder, where)) : null;
  const port = server.address().port;
  if (request.url === '/copy/' + name && file('copy')) {
    response.end(file('copy'));
  } else if (request.url === '/swh/vault/flat/' + directory + '/' && file('swh')) {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'done', fetch_url: 'http://127.0.0.1:' + port + '/swh/vault/flat/' + directory + '/raw/' }));
  } else if (request.url === '/swh/vault/flat/' + directory + '/raw/' && file('swh')) {
    response.end(file('swh'));
  } else {
    response.statusCode = request.url.startsWith('/swh/') ? 403 : 404;
    response.end();
  }
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`;

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** A bundle as Software Heritage makes one: a .tar.gz holding one folder
 *  named by the directory's SWHID. */
function bundle(directory, files) {
  const work = mkdtempSync(path.join(dir, 'bundle-'));
  const top = path.join(work, directory);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(top, name)), { recursive: true });
    writeFileSync(path.join(top, name), text);
  }
  const file = path.join(work, 'bundle.tar.gz');
  const r = spawnSync('tar', ['-czf', file, '-C', work, directory]);
  assert.equal(r.status, 0);
  return readFileSync(file);
}

const FILES = { 'README.md': 'A project.\r\n', 'src/a.c': 'int a;\n' };

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'swh-'));
  // The tree the source pins, as Git hashes it, with a submodule link.
  const repo = path.join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '--quiet');
  writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* -text -filter -diff\n');
  for (const [name, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), text);
  }
  git(repo, '-c', 'core.autocrlf=false', 'add', '-A');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${LINK},external/sub`);
  const hash = git(repo, 'write-tree');
  const directory = `swh:1:dir:${hash}`;
  source = { name: 'Project', tag: 'v1', dir: 'project', swh: { directory, gitlinks: { 'external/sub': LINK } } };

  // This repository's copy and Software Heritage's vault, both stand-ins,
  // in a process of their own, as the fetch waits on curl.
  server = spawn(process.execPath, ['-e', SERVER, path.join(dir, 'served'), directory], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(String(d).trim())));
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
});

const serve = (where, bytes) => {
  const file = path.join(dir, 'served', where);
  if (bytes) writeFileSync(file, bytes);
  else rmSync(file, { force: true });
};
const asked = () => {
  const log = path.join(dir, 'served', 'asked.log');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
};

beforeEach(() => {
  rmSync(path.join(dir, 'served'), { recursive: true, force: true });
  mkdirSync(path.join(dir, 'served'));
});

const fetchInto = async (name, options = {}) => {
  const into = path.join(dir, name);
  const from = await fromArchive(source, into, { copy: `${base}/copy`, swh: `${base}/swh`, wait: 1, ...options });
  return { into, from };
};

test("a copy's bundle is named by its SWHID, in a release of its own", () => {
  const hash = '0a'.repeat(20);
  assert.equal(bundleName(`swh:1:dir:${hash}`), `swh_1_dir_${hash}.tar.gz`);
  assert.equal(releaseTag(`swh:1:dir:${hash}`), `swh-dir-${hash}`);
  for (const name of [bundleName, releaseTag]) {
    assert.throws(() => name('swh:1:rev:6af1a932e2286d5c58166085d24c68783033edee'), /isn't the SWHID of a directory/);
    assert.throws(() => name('swh:1:dir:../../x'), /isn't the SWHID of a directory/);
  }
  assert.equal(COPY, 'https://github.com/vkhq/offlane-toolkits/releases/download');
});

test("onnxruntime's copy is the release of its tree", () => {
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'swh.mjs'), 'onnxruntime'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'swh-dir-09cbb8c89aa69e1c8dfbcc1779e36335f9b679fc\n');
});

test('the source comes from the copy, checked, without asking Software Heritage', async () => {
  const good = bundle(source.swh.directory, FILES);
  serve('copy', good);
  serve('swh', good);
  const { into, from } = await fetchInto('from-copy');
  assert.equal(from, 'copy');
  assert.equal(readFileSync(path.join(into, 'README.md'), 'utf8'), FILES['README.md']);
  // From the release of its tree, and nowhere else.
  const hash = source.swh.directory.slice(10);
  assert.deepEqual(asked(), [`GET /copy/swh-dir-${hash}/swh_1_dir_${hash}.tar.gz`]);
  assert.ok(!existsSync(`${into}.tar.gz`));
});

test('with no copy, the source comes from Software Heritage, with the token if there is one', async () => {
  serve('swh', bundle(source.swh.directory, FILES));
  const { into, from } = await fetchInto('from-archive', { token: 'test-token' });
  assert.equal(from, 'archive');
  assert.equal(readFileSync(path.join(into, 'src/a.c'), 'utf8'), FILES['src/a.c']);
  assert.ok(asked().includes(`POST /swh/vault/flat/${source.swh.directory}/ Bearer test-token`), asked().join('\n'));
  assert.ok(asked().includes(`GET /swh/vault/flat/${source.swh.directory}/raw/ Bearer test-token`), asked().join('\n'));
});

test('a copy that is not the pinned tree is passed over for Software Heritage', async () => {
  serve('copy', bundle(source.swh.directory, { ...FILES, 'src/a.c': 'int b;\n' }));
  serve('swh', bundle(source.swh.directory, FILES));
  const { into, from } = await fetchInto('tampered-copy');
  assert.equal(from, 'archive');
  assert.equal(readFileSync(path.join(into, 'src/a.c'), 'utf8'), FILES['src/a.c']);
});

test('nothing gets through that is not the pinned tree', async () => {
  // A copy and an archive that both hold another tree.
  const other = bundle(source.swh.directory, { ...FILES, 'extra.txt': 'more\n' });
  serve('copy', other);
  serve('swh', other);
  await assert.rejects(fetchInto('both-wrong'), /not the pinned/);
  assert.ok(!existsSync(path.join(dir, 'both-wrong')));
  // A bundle of some other folder.
  serve('copy', bundle(`swh:1:dir:${'1'.repeat(40)}`, FILES));
  serve('swh', null);
  await assert.rejects(fetchInto('other-folder'), /answered 403/);
  // A bundle holding a .git, whose config would have git run a command.
  for (const where of ['.git', 'src/.GIT']) {
    const ran = path.join(dir, 'ran');
    serve('copy', bundle(source.swh.directory, {
      ...FILES,
      [`${where}/config`]: `[core]\n\tfsmonitor = "touch '${ran}'; false"\n`,
      [`${where}/HEAD`]: 'ref: refs/heads/main\n',
    }));
    serve('swh', null);
    await assert.rejects(fetchInto('dot-git'), /answered 403/);
    assert.ok(!existsSync(ran), `git ran the command a bundle's ${where}/config names`);
    assert.ok(!existsSync(path.join(dir, 'dot-git')));
  }
  // A bundle whose folder is a link to a folder elsewhere, which git would
  // otherwise write into.
  const elsewhere = path.join(dir, 'elsewhere');
  mkdirSync(elsewhere, { recursive: true });
  const linked = mkdtempSync(path.join(dir, 'linked-'));
  symlinkSync(elsewhere, path.join(linked, source.swh.directory));
  const linkedTar = path.join(linked, 'bundle.tar.gz');
  assert.equal(spawnSync('tar', ['-czf', linkedTar, '-C', linked, source.swh.directory]).status, 0);
  serve('copy', readFileSync(linkedTar));
  serve('swh', null);
  await assert.rejects(fetchInto('linked'), /answered 403/);
  assert.ok(!existsSync(path.join(elsewhere, '.git')), 'git wrote into the folder a link in the bundle names');
  assert.ok(!existsSync(path.join(dir, 'linked')));
  // No copy, and the archive refuses.
  serve('copy', null);
  await assert.rejects(fetchInto('refused'), /answered 403 .*no SWH_TOKEN/);
  assert.ok(!existsSync(path.join(dir, 'refused')));
});
