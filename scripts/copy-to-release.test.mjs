// SPDX-License-Identifier: GPL-3.0-or-later
// Copying a pinned source into a new release of copies: run with
//   node --test scripts/*.test.mjs
// A stand-in serves the files, local repositories stand for the Git hosts,
// and a stand-in keeps the releases: nothing here reaches GitHub or the
// network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { copyToRelease, findPin, nextRelease, wholeUrl } from './copy-to-release.mjs';
import { copyOf } from './download.mjs';
import { RELEASES, fetchGitSource } from './git-source.mjs';
import { readToolkit, sha256 } from './lib.mjs';

const MAVEN = 'https://repo1.maven.org/maven2/org/example/lib/1.0/lib-1.0-sources.jar';
const KEY = 'https://keys.example/maker.asc';

let dir;
let gpgHome;
let fingerprint;
let armored;
let signature;
const jar = Buffer.from('the source jar, as its makers published it\n');
const wrong = Buffer.from('the source jar, as its makers published it?\n');

let parent; // the source, which records the submodule
let parentCommit;
let lib; // the submodule's own repository
let libCommit;
let libTree;

const sh = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commitAll = (repo) => {
  sh('git', ['add', '-A'], repo);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'c'], repo);
  return sh('git', ['rev-parse', 'HEAD'], repo);
};
const newRepo = (name) => {
  const at = path.join(dir, name);
  mkdirSync(at);
  sh('git', ['init', '-q', '-b', 'main'], at);
  sh('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], at);
  sh('git', ['config', 'uploadpack.allowFilter', 'true'], at);
  return at;
};

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'copy-'));
  gpgHome = mkdtempSync(path.join(os.tmpdir(), 'gpg-'));
  const gpg = (...args) => sh('gpg', ['--homedir', gpgHome, '--batch', '--no-tty', ...args]);
  gpg('--passphrase', '', '--quick-gen-key', 'offlane-toolkits test key', 'ed25519', 'sign', 'never');
  fingerprint = gpg('--with-colons', '--list-keys').split('\n').find((l) => l.startsWith('fpr:')).split(':')[9];
  armored = gpg('--armor', '--export', fingerprint);
  writeFileSync(path.join(dir, 'jar'), jar);
  signature = gpg('--armor', '--detach-sign', '-o', '-', path.join(dir, 'jar'));

  // The submodule: an executable, a link, and a .gitattributes that would
  // leave a file out of `git archive` and change another, if it were heeded.
  lib = newRepo('lib');
  writeFileSync(path.join(lib, 'README'), 'lib\n');
  writeFileSync(path.join(lib, 'build.sh'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(path.join(lib, 'crlf.txt'), 'a\r\nb\r\n');
  writeFileSync(path.join(lib, 'secret-test'), 'kept\n');
  writeFileSync(path.join(lib, 'version'), '$Format:%H$\n');
  writeFileSync(path.join(lib, 'lf.txt'), 'a\nb\n');
  writeFileSync(path.join(lib, 'ident.txt'), '$Id$\n');
  writeFileSync(path.join(lib, '.gitattributes'), 'secret-test export-ignore\nversion export-subst\nlf.txt eol=crlf\nident.txt ident\n');
  mkdirSync(path.join(lib, 'sub'));
  writeFileSync(path.join(lib, 'sub', 'a.c'), 'int a;\n');
  symlinkSync('sub/a.c', path.join(lib, 'link'));
  libCommit = commitAll(lib);
  libTree = sh('git', ['rev-parse', 'HEAD^{tree}'], lib);
  // A later commit, which the source doesn't record.
  writeFileSync(path.join(lib, 'README'), 'lib, later\n');
  commitAll(lib);

  parent = newRepo('parent');
  writeFileSync(path.join(parent, 'main.c'), 'int main;\n');
  writeFileSync(path.join(parent, '.gitmodules'), '[submodule "lib"]\n\tpath = deps/lib\n\turl = ../lib\n');
  sh('git', ['add', '-A'], parent);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${libCommit},deps/lib`], parent);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'c'], parent);
  parentCommit = sh('git', ['rev-parse', 'HEAD'], parent);
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(gpgHome, { recursive: true, force: true });
});

const item = (over = {}) => ({
  name: 'lib 1.0, its source',
  url: MAVEN,
  file: 'lib-1.0-sources.jar',
  size: jar.length,
  sha256: sha256(path.join(dir, 'jar')),
  signature: { url: `${MAVEN}.asc`, key: KEY, fingerprint },
  ...over,
});

const toolkit = ({ download = item(), copy = {} } = {}) => ({
  id: 'example',
  downloads: [download, { name: 'elsewhere', url: 'https://example.org/x.tar.gz', file: 'x.tar.gz', size: 1, sha256: 'a'.repeat(64) }],
  sources: [{
    name: 'parent',
    url: `file://${parent}`,
    commit: parentCommit,
    dir: 'parent',
    submodules: ['deps/lib'],
    submoduleCopies: { 'deps/lib': { commit: libCommit, tree: libTree, ...copy } },
  }],
});

/** The hosts and this repository's releases, as stand-ins. A published
 *  release's files are served from RELEASES, as GitHub serves them. */
function world({ files = {}, releases = [] } = {}) {
  const served = { [KEY]: armored, [MAVEN]: jar, [`${MAVEN}.asc`]: signature, ...files };
  const asked = [];
  const calls = [];
  const list = releases.map((r) => ({ draft: false, assets: [], ...r }));
  const get = (to, url) => {
    asked.push(url);
    if (!(url in served)) throw Object.assign(new Error(`${url} answered HTTP 404.`), { missing: true });
    writeFileSync(to, served[url]);
  };
  const stand = {
    async list() {
      calls.push(['list']);
      return list;
    },
    async draft(tag, notes) {
      calls.push(['draft', tag]);
      assert.ok(!list.some((r) => r.tag === tag), `${tag} exists`);
      list.push({ tag, draft: true, assets: [], files: {}, notes });
    },
    async upload(tag, paths) {
      calls.push(['upload', tag, paths.map((p) => path.basename(p))]);
      const release = list.find((r) => r.tag === tag);
      assert.ok(release?.draft, 'uploads go to a draft');
      for (const p of paths) {
        release.assets.push(path.basename(p));
        release.files[path.basename(p)] = readFileSync(p);
      }
    },
    async publish(tag) {
      calls.push(['publish', tag]);
      const release = list.find((r) => r.tag === tag);
      release.draft = false;
      for (const [name, bytes] of Object.entries(release.files)) served[`${RELEASES}${tag}/${name}`] = bytes;
    },
  };
  return { get, asked, calls, releases: stand, list };
}

const EXISTING = [{ tag: 'sources' }, { tag: 'sources-1', assets: ['sha256-old'] }, { tag: 'sources-2' }, { tag: 'pandoc-3.14-r1' }, { tag: 'sources-x' }];

const work = () => mkdtempSync(path.join(dir, 'work-'));
const run = (tk, names, w, options = {}) => {
  const lines = [];
  return copyToRelease(tk, names, { work: work(), get: w.get, releases: w.releases, log: (l) => lines.push(l), ...options })
    .then((result) => ({ ...result, lines }));
};
const quiet = async (promise) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await promise;
  } finally {
    console.log = log;
  }
};

test('the next release of copies comes after every sources-<n>, drafts too', () => {
  assert.equal(nextRelease([]), 'sources-1');
  assert.equal(nextRelease(EXISTING), 'sources-3');
  assert.equal(nextRelease([{ tag: 'sources-9', draft: true }, { tag: 'sources-10' }]), 'sources-11');
  assert.equal(nextRelease([{ tag: 'sources-07' }, { tag: 'sources' }]), 'sources-1');
});

test('relative submodule URLs are made whole as Git does', () => {
  assert.equal(wholeUrl('../lib', 'file:///x/parent'), 'file:///x/lib');
  assert.equal(wholeUrl('../../a/b.git', 'https://h.example/g/p.git/'), 'https://h.example/a/b.git');
  assert.equal(wholeUrl('./c', 'https://h.example/g/p'), 'https://h.example/g/p/c');
  assert.equal(wholeUrl('https://h.example/x.git', 'https://other.example/y'), 'https://h.example/x.git');
});

test('pins are named as toolkit.json names them, and only those whose copies are looked for', () => {
  assert.equal(findPin(toolkit(), 'lib-1.0-sources.jar').name, `sha256-${item().sha256}`);
  assert.equal(findPin(toolkit(), 'deps/lib').name, `tree-${libTree}.tar.gz`);
  assert.throws(() => findPin(toolkit(), 'x.tar.gz'), /example\.org, whose files are never taken from copies/);
  assert.throws(() => findPin(toolkit(), 'nothing'), /pins nothing named nothing.*It can copy: lib-1\.0-sources\.jar, deps\/lib\./);
  assert.throws(() => findPin(toolkit({ copy: { tree: 'abc' } }), 'deps/lib'), /pinned commit and tree/);
});

test("every copy this repository's toolkits pin is named as its existing copy is", () => {
  let seen = 0;
  for (const id of ['documents', 'pandoc']) {
    const tk = readToolkit(id);
    for (const download of tk.downloads ?? []) {
      const copy = copyOf(download);
      if (!copy) continue;
      assert.equal(copy.split('/').pop(), findPin(tk, download.file).name);
      seen++;
    }
    for (const source of tk.sources) {
      for (const [where, pin] of Object.entries(source.submoduleCopies ?? {})) {
        assert.equal(pin.url.split('/').pop(), findPin(tk, where).name);
        seen++;
      }
    }
  }
  assert.ok(seen >= 10, `${seen} pins`);
});

test('a dry run of a signed file: fetched from its own host, checked, named, and nothing made', async () => {
  const w = world({ releases: EXISTING });
  const { tag, files, lines } = await quiet(run(toolkit(), ['lib-1.0-sources.jar'], w, { dryRun: true }));
  assert.equal(tag, 'sources-3');
  assert.deepEqual(files.map((f) => f.name), [`sha256-${item().sha256}`, `sha256-${item().sha256}.asc`]);
  assert.deepEqual(readFileSync(files[0].file), jar);
  assert.deepEqual(readFileSync(files[1].file, 'utf8'), signature);
  assert.equal(files[0].size, jar.length);
  // Never from a copy: from its own host only.
  assert.deepEqual(w.asked, [MAVEN, `${MAVEN}.asc`, KEY]);
  assert.deepEqual(w.calls, [['list']]);
  assert.ok(lines.includes('Would make sources-3, with:'));
  assert.ok(lines.includes('  lib-1.0-sources.jar: "copy": "sources-3"'));
});

test('a dry run of a tree: fetched from the URL its source gives, packed, and checked as fetching checks a copy', async () => {
  const w = world({ releases: EXISTING });
  const { tag, files, lines } = await quiet(run(toolkit(), ['deps/lib'], w, { dryRun: true }));
  assert.equal(tag, 'sources-3');
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file.name, `tree-${libTree}.tar.gz`);
  assert.deepEqual(w.calls, [['list']]);
  assert.ok(lines.includes(`  deps/lib: "sha256": "${file.sha256}", "url": "${RELEASES}sources-3/${file.name}"`));

  // No top folder, no .git, every file as committed.
  const listed = sh('tar', ['-tzf', file.file]).split('\n');
  assert.ok(listed.includes('secret-test') && listed.includes('link') && listed.includes('sub/a.c'), listed.join(' '));
  assert.ok(!listed.some((l) => l.split('/').includes('.git')));

  // The parent as fetch-sources.mjs fetches it, with that tarball as the
  // submodule's copy: it is taken.
  const tarballs = path.dirname(file.file);
  const into = path.join(work(), 'parent');
  const source = { ...toolkit().sources[0] };
  source.submoduleCopies = { 'deps/lib': { commit: libCommit, tree: libTree, sha256: file.sha256, url: `file://${file.file}` } };
  await quiet(fetchGitSource(source, into, { releases: `file://${tarballs}` }));
  assert.equal(readFileSync(path.join(into, 'deps/lib/version'), 'utf8'), '$Format:%H$\n');
  assert.equal(readFileSync(path.join(into, 'deps/lib/crlf.txt'), 'utf8'), 'a\r\nb\r\n');
  assert.equal(readFileSync(path.join(into, 'deps/lib/lf.txt'), 'utf8'), 'a\nb\n');
  assert.equal(readFileSync(path.join(into, 'deps/lib/ident.txt'), 'utf8'), '$Id$\n');
});

test('a copy is made: a draft, filled, published, and downloaded again', async () => {
  const w = world({ releases: EXISTING });
  const { tag, files, lines } = await quiet(run(toolkit(), ['lib-1.0-sources.jar', 'deps/lib'], w));
  assert.equal(tag, 'sources-3');
  const names = [`sha256-${item().sha256}`, `sha256-${item().sha256}.asc`, `tree-${libTree}.tar.gz`];
  assert.deepEqual(files.map((f) => f.name), names);
  assert.deepEqual(w.calls, [['list'], ['draft', 'sources-3'], ['upload', 'sources-3', names], ['publish', 'sources-3']]);
  const made = w.list.find((r) => r.tag === 'sources-3');
  assert.equal(made.draft, false);
  assert.deepEqual(made.files[names[0]], jar);
  assert.match(made.notes, /lib 1\.0, its source, from https:\/\/repo1\.maven\.org/);
  assert.match(made.notes, new RegExp(`parent: deps/lib at commit ${libCommit}, from file://`));
  for (const name of names) assert.ok(w.asked.includes(`${RELEASES}sources-3/${name}`));
  assert.ok(lines.includes('Published sources-3; every file downloaded again and checked.'));
});

test('what a release of copies holds already is left out', async () => {
  const name = `sha256-${item().sha256}`;
  const w = world({ releases: [...EXISTING, { tag: 'sources-2', assets: [name, `${name}.asc`] }] });
  const { tag, files, lines } = await quiet(run(toolkit(), ['lib-1.0-sources.jar'], w));
  assert.equal(tag, undefined);
  assert.deepEqual(files, []);
  assert.deepEqual(w.calls, [['list']]);
  assert.ok(lines.includes(`${name} (lib 1.0, its source) is already in sources-2: left out.`));
});

test('a file that is not what was pinned is refused, and nothing is made', async () => {
  for (const files of [{ [MAVEN]: wrong }, { [MAVEN]: Buffer.concat([jar, Buffer.from('x')]) }]) {
    const w = world({ files, releases: EXISTING });
    await assert.rejects(quiet(run(toolkit(), ['lib-1.0-sources.jar'], w)), (error) => error.pinned && /not the pinned/.test(error.message));
    assert.deepEqual(w.calls, []);
  }
});

test('a signature that is not good is refused, and nothing is made', async () => {
  const w = world({ files: { [`${MAVEN}.asc`]: signature.replace(/[A-Za-z](?=[A-Za-z0-9+/]{20}\n)/, (c) => (c === 'A' ? 'B' : 'A')) }, releases: EXISTING });
  await assert.rejects(quiet(run(toolkit(), ['lib-1.0-sources.jar'], w)));
  assert.deepEqual(w.calls, []);
});

test('a tree that is not what was pinned is refused, and nothing is made', async () => {
  const w = world({ releases: EXISTING });
  const otherTree = sh('git', ['rev-parse', 'HEAD^{tree}'], lib);
  await assert.rejects(quiet(run(toolkit({ copy: { tree: otherTree } }), ['deps/lib'], w)), /not the pinned/);
  assert.deepEqual(w.calls, []);
});

test('a commit the source does not record is refused, and nothing is made', async () => {
  const w = world({ releases: EXISTING });
  const later = sh('git', ['rev-parse', 'HEAD'], lib);
  const tree = sh('git', ['rev-parse', 'HEAD^{tree}'], lib);
  await assert.rejects(quiet(run(toolkit({ copy: { commit: later, tree } }), ['deps/lib'], w)), /records deps\/lib at [0-9a-f]{40}, not at its copy's pinned commit/);
  assert.deepEqual(w.calls, []);
});

test('--from is used in place of the URL the source gives, and is checked the same', async () => {
  const w = world({ releases: EXISTING });
  const { files } = await quiet(run(toolkit(), ['deps/lib'], w, { dryRun: true, from: `file://${lib}` }));
  assert.equal(files[0].name, `tree-${libTree}.tar.gz`);
  await assert.rejects(quiet(run(toolkit(), ['deps/lib', 'lib-1.0-sources.jar'], w, { from: `file://${lib}` })), /only for a single submodule copy/);
  // The source must still record the pinned commit.
  const later = sh('git', ['rev-parse', 'HEAD'], lib);
  const tree = sh('git', ['rev-parse', 'HEAD^{tree}'], lib);
  await assert.rejects(quiet(run(toolkit({ copy: { commit: later, tree } }), ['deps/lib'], w, { from: `file://${lib}` })), /not at its copy's pinned commit/);
});

test('a release that fails while filled is left as a draft, and says so', async () => {
  const w = world({ releases: EXISTING });
  w.releases.upload = async () => {
    throw new Error('upload failed');
  };
  await assert.rejects(quiet(run(toolkit(), ['lib-1.0-sources.jar'], w)), /sources-3 is left as a draft, which nothing uses/);
});
