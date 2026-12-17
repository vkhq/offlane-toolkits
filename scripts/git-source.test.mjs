// SPDX-License-Identifier: GPL-3.0-or-later
// Where a Git source's submodules may come from, and what a copy of one
// must be: run with
//   node --test scripts/*.test.mjs
// Local repositories stand for the hosts and a local tarball for the copy:
// nothing here reaches the network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { fetchGitSource } from './git-source.mjs';
import { sha256 } from './lib.mjs';

let dir;
let host; // the source's own host
let lib; // a submodule's host, as .gitmodules names it
let moved; // another submodule's repository, on another host than .gitmodules names
let gone; // a host that has nothing
let copied; // the commit and tree of the submodule taken from a copy
let good; // that copy: { url, sha256 }
let commit;

const sh = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commitAll = (repo, message) => {
  sh('git', ['add', '-A'], repo);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message], repo);
  return sh('git', ['rev-parse', 'HEAD'], repo);
};
const repo = (name, files) => {
  const at = path.join(dir, name);
  mkdirSync(at);
  sh('git', ['init', '-q', '-b', 'main'], at);
  sh('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], at);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
    writeFileSync(path.join(at, file), text, { mode: file.endsWith('.sh') ? 0o755 : 0o644 });
  }
  return at;
};

/** A tarball of the files `fill` makes in a fresh folder, as a copy holds them: no .git, no top folder. */
function tarball(name, fill) {
  const stage = path.join(dir, `${name}.stage`);
  mkdirSync(stage);
  fill(stage);
  const file = path.join(dir, `${name}.tar.gz`);
  sh('tar', ['-czf', file, '-C', stage, '.']);
  return { url: `file://${file}`, sha256: sha256(file) };
}
/** The copied submodule's files, as its commit has them. */
const theFiles = (into) => sh('sh', ['-c', `git -C "${path.join(dir, 'copied')}" archive HEAD | tar -xf - -C "${into}"`]);

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'git-source-'));
  // Submodules from local paths need leave to use the file protocol.
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' });
  gone = path.join(dir, 'gone');

  // A submodule with a submodule of its own.
  const inner = repo('inner', { 'inner.c': 'int inner;\n' });
  const innerCommit = commitAll(inner, 'inner');
  lib = repo('lib', { 'lib.c': 'int lib;\n', '.gitmodules': `[submodule "inner"]\n\tpath = inner\n\turl = ${inner}\n` });
  sh('git', ['add', '-A'], lib);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${innerCommit},inner`], lib);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'lib'], lib);
  const libCommit = sh('git', ['rev-parse', 'HEAD'], lib);
  moved = repo('moved', { 'moved.c': 'int moved;\n' });
  const movedCommit = commitAll(moved, 'moved');
  const copiedRepo = repo('copied', { 'src/copied.c': 'int copied;\n', 'run.sh': '#! /bin/sh\n' });
  copied = { commit: commitAll(copiedRepo, 'copied') };
  copied.tree = sh('git', ['rev-parse', 'HEAD^{tree}'], copiedRepo);

  // The source, whose .gitmodules sends two of its three submodules to a
  // host that has nothing.
  host = repo('host', {
    'main.c': 'int main(void) { return 0; }\n',
    '.gitmodules':
      `[submodule "lib"]\n\tpath = lib\n\turl = ${lib}\n` +
      `[submodule "moved"]\n\tpath = moved\n\turl = ${gone}\n` +
      `[submodule "copied"]\n\tpath = copied\n\turl = ${gone}\n`,
  });
  sh('git', ['add', '-A'], host);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${libCommit},lib`], host);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${movedCommit},moved`], host);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${copied.commit},copied`], host);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'project'], host);
  commit = sh('git', ['rev-parse', 'HEAD'], host);
  sh('git', ['tag', 'v1'], host);

  good = tarball('good', theFiles);
});

after(() => rmSync(dir, { recursive: true, force: true }));

let out;
let n = 0;
beforeEach(() => {
  out = path.join(dir, `out-${n++}`);
});

const source = ({ copy = {}, ...over } = {}) => ({
  name: 'project',
  url: host,
  commit,
  dir: 'project',
  submodules: ['lib', 'moved', 'copied'],
  submoduleUrls: { moved },
  submoduleCopies: { copied: { ...copied, ...good, ...copy } },
  ...over,
});
const fetchTo = (s, to) => fetchGitSource(s, to, { releases: 'file://' });
const fetch = (s) => fetchTo(s, out);
const elsewhere = () => path.join(dir, `elsewhere-${n++}`);
const read = (file) => readFileSync(path.join(out, file), 'utf8');

test('a copy that passes its checks is put in place, with the other submodules from their hosts', async () => {
  await fetch(source());
  assert.equal(read('lib/lib.c'), 'int lib;\n');
  assert.equal(read('lib/inner/inner.c'), 'int inner;\n');
  assert.equal(read('moved/moved.c'), 'int moved;\n');
  assert.equal(read('copied/src/copied.c'), 'int copied;\n');
  assert.ok(!existsSync(path.join(out, 'copied', '.git')));
  // Nothing of the download is left beside it.
  assert.ok(!existsSync(path.join(out, 'copied.copy')) && !existsSync(path.join(out, 'copied.copy.tar.gz')));
});

test('a submodule\'s URL can be overridden: it comes from the host the source names', async () => {
  await fetch(source());
  // .gitmodules names a host with nothing; the override is what was used.
  assert.equal(sh('git', ['config', 'submodule.moved.url'], out), moved);
  assert.equal(sh('git', ['config', '-f', '.gitmodules', 'submodule.moved.url'], out), gone);
  // Without the override, the host .gitmodules names is asked, and fails.
  await assert.rejects(fetchTo(source({ submoduleUrls: {} }), elsewhere()));
});

test('a copy with another SHA-256 is refused, naming the path and both SHA-256s', async () => {
  const wrong = '0'.repeat(64);
  await assert.rejects(
    fetch(source({ copy: { sha256: wrong } })),
    (error) => error.message.startsWith('copied: ') && error.message.includes(good.sha256) && error.message.includes(wrong),
  );
  assert.ok(!existsSync(path.join(out, 'copied', 'src')));
});

test('a copy whose files are not the pinned tree is refused, naming the path and both trees', async () => {
  const changed = tarball('changed', (into) => {
    theFiles(into);
    appendFileSync(path.join(into, 'src', 'copied.c'), ' ');
  });
  await assert.rejects(
    fetch(source({ copy: changed })),
    (error) => /^copied: .* unpacks to tree [0-9a-f]{40}, not the pinned/.test(error.message) && error.message.includes(copied.tree),
  );
  assert.ok(!existsSync(path.join(out, 'copied', 'src')));
  // A file more, a program that lost its mode, a .git of its own.
  const more = tarball('more', (into) => {
    theFiles(into);
    writeFileSync(path.join(into, 'extra'), '');
  });
  await assert.rejects(fetchTo(source({ copy: more }), elsewhere()), /unpacks to tree/);
  const mode = tarball('mode', (into) => {
    theFiles(into);
    sh('chmod', ['-x', path.join(into, 'run.sh')]);
  });
  await assert.rejects(fetchTo(source({ copy: mode }), elsewhere()), /unpacks to tree/);
  const withGit = tarball('with-git', (into) => {
    theFiles(into);
    sh('git', ['init', '-q'], into);
  });
  await assert.rejects(fetchTo(source({ copy: withGit }), elsewhere()), /^Error: copied: .* holds \.git/);
  const nestedGit = tarball('nested-git', (into) => {
    theFiles(into);
    sh('git', ['init', '-q'], path.join(into, 'src'));
  });
  await assert.rejects(fetchTo(source({ copy: nestedGit }), elsewhere()), /holds src\/\.git/);
});

test('a copy pinned to another commit than the source records is refused', async () => {
  await assert.rejects(
    fetch(source({ copy: { commit: '1'.repeat(40) } })),
    new RegExp(`^Error: copied: .* records commit ${copied.commit}, but its copy is pinned to commit ${'1'.repeat(40)}`),
  );
});

test('a copy that can\'t be downloaded stops the fetch: nothing is taken in its place', async () => {
  await assert.rejects(fetch(source({ copy: { url: `file://${path.join(dir, 'never.tar.gz')}` } })), /can't be downloaded/);
  assert.ok(!existsSync(path.join(out, 'copied', 'src')));
});

test('what a source says of its submodules must be whole and fit together', async () => {
  await assert.rejects(
    fetchGitSource(source(), elsewhere()),
    /isn't on https:\/\/github.com\/vkhq\/offlane-toolkits\/releases\/download\//,
  );
  await assert.rejects(fetchTo(source({ copy: { tree: undefined } }), elsewhere()), /needs its commit, tree and SHA-256/);
  await assert.rejects(fetchTo(source({ submoduleUrls: { moved, other: lib } }), elsewhere()), /names other, which it doesn't fetch/);
  await assert.rejects(fetchTo(source({ submoduleUrls: { moved, copied: lib } }), elsewhere()), /says twice where copied comes from/);
});

test('another commit from the source\'s host is refused', async () => {
  // Its tag now names another commit than the pinned one.
  await assert.rejects(fetch(source({ tag: 'v1', commit: '1'.repeat(40) })), /v1 is now .*not the pinned/);
});
