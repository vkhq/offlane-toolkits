// SPDX-License-Identifier: GPL-3.0-or-later
// Where a Git source with a copy may come from, and what the copy must
// be: run with
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { fetchGitSource } from './git-source.mjs';
import { sha256 } from './lib.mjs';

const OTHER = '7a2ed51a6b682a83e345ff49fc4cfd7ca47550db'; // a submodule it doesn't fetch
let dir;
let host; // the source's own host
let sub; // its submodule's host
let commit;
let pins; // the copy's tree pins
let good; // the copy, as made from the commit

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
const repo = (name) => {
  const at = path.join(dir, name);
  mkdirSync(at);
  sh('git', ['init', '-q', '-b', 'main'], at);
  sh('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], at);
  return at;
};

/** A tarball holding `folder` (made by `fill`), and its pins. */
function tarball(name, folder, fill) {
  const stage = path.join(dir, `${name}.stage`);
  mkdirSync(path.join(stage, folder), { recursive: true });
  fill(path.join(stage, folder));
  const file = path.join(dir, `${name}.tar.gz`);
  sh('tar', ['-czf', file, '-C', stage, folder]);
  return { url: `file://${file}`, size: statSync(file).size, sha256: sha256(file), path: folder };
}

/** The commit's files, with the submodule's, as a copy holds them. */
const tree = (into) => {
  sh('sh', ['-c', `git -C "${host}" archive ${commit} | tar -xf - -C "${into}"`]);
  mkdirSync(path.join(into, 'lib', 'sub'), { recursive: true });
  sh('sh', ['-c', `git -C "${sub}" archive HEAD | tar -xf - -C "${into}/lib/sub"`]);
};

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'git-source-'));
  // Local repositories stand for the hosts; submodules from local paths
  // need leave to use the file protocol.
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' });

  sub = repo('sub');
  writeFileSync(path.join(sub, 'sub.c'), 'int sub;\n');
  const subCommit = commitAll(sub, 'sub');

  host = repo('host');
  mkdirSync(path.join(host, 'src'));
  writeFileSync(path.join(host, 'src', 'main.c'), 'int main(void) { return 0; }\n');
  writeFileSync(path.join(host, 'run.sh'), '#! /bin/sh\n', { mode: 0o755 });
  writeFileSync(path.join(host, '.gitmodules'), `[submodule "lib/sub"]\n\tpath = lib/sub\n\turl = ${sub}\n`);
  sh('git', ['add', '-A'], host);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${subCommit},lib/sub`], host);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${OTHER},lib/other`], host);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'project'], host);
  commit = sh('git', ['rev-parse', 'HEAD'], host);
  sh('git', ['tag', 'v1'], host);

  pins = {
    tree: sh('git', ['rev-parse', `${commit}^{tree}`], host),
    gitlinks: { 'lib/sub': subCommit, 'lib/other': OTHER },
    submodules: { 'lib/sub': sh('git', ['rev-parse', 'HEAD^{tree}'], sub) },
  };
  good = tarball('good', `project-${commit}`, tree);
});

after(() => rmSync(dir, { recursive: true, force: true }));

let out;
let n = 0;
beforeEach(() => {
  out = path.join(dir, `out-${n++}`);
});

const source = (over = {}) => ({
  name: 'project',
  url: host,
  tag: 'v1',
  commit,
  dir: 'project',
  submodules: ['lib/sub'],
  copy: { ...good, ...pins },
  ...over,
});
const fetch = (s, options = {}) => fetchGitSource(s, out, { copies: 'file://', ...options });

test('the source comes from its own host when that host gives it', async () => {
  assert.equal(await fetch(source()), host);
  assert.ok(existsSync(path.join(out, '.git')));
  assert.equal(readFileSync(path.join(out, 'lib', 'sub', 'sub.c'), 'utf8'), 'int sub;\n');
});

test('when its own host refuses it, it comes from the copy, checked', async () => {
  const s = source({ url: path.join(dir, 'gone') });
  assert.equal(await fetch(s), good.url);
  assert.equal(readFileSync(path.join(out, 'src', 'main.c'), 'utf8'), 'int main(void) { return 0; }\n');
  assert.equal(readFileSync(path.join(out, 'lib', 'sub', 'sub.c'), 'utf8'), 'int sub;\n');
  assert.ok(!existsSync(path.join(out, '.git')));
});

test('when a submodule\'s host refuses it, the source comes from the copy', async () => {
  // The project's own host gives it, but its submodule's host is gone.
  const away = `${sub}.away`;
  sh('mv', [sub, away]);
  try {
    assert.equal(await fetch(source()), good.url);
    assert.equal(readFileSync(path.join(out, 'lib', 'sub', 'sub.c'), 'utf8'), 'int sub;\n');
  } finally {
    sh('mv', [away, sub]);
  }
});

test('when its own host does not answer in time, it comes from the copy', async () => {
  const slow = path.join(dir, 'slow.sh');
  writeFileSync(slow, '#! /bin/sh\nexec sleep 60\n', { mode: 0o755 });
  Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'protocol.ext.allow', GIT_CONFIG_VALUE_1: 'always' });
  try {
    const started = Date.now();
    assert.equal(await fetch(source({ url: `ext::${slow}` }), { timeout: 2000 }), good.url);
    assert.ok(Date.now() - started < 30_000);
  } finally {
    process.env.GIT_CONFIG_COUNT = '1';
  }
});

test('a copy with another SHA-256 or size is refused', async () => {
  const gone = path.join(dir, 'gone');
  await assert.rejects(fetch(source({ url: gone, copy: { ...good, ...pins, sha256: '0'.repeat(64) } })), /isn't the file that was pinned/);
  await assert.rejects(fetch(source({ url: gone, copy: { ...good, ...pins, size: good.size + 1 } })), /not the pinned/);
});

test('a copy that is not the commit\'s tree is refused, even with its own SHA-256 and size', async () => {
  const gone = path.join(dir, 'gone');
  // One byte changed.
  const changed = tarball('changed', `project-${commit}`, (into) => {
    tree(into);
    appendFileSync(path.join(into, 'src', 'main.c'), ' ');
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...changed, ...pins } })), /project is tree .*not the pinned/);
  // A file more.
  const more = tarball('more', `project-${commit}`, (into) => {
    tree(into);
    writeFileSync(path.join(into, 'extra'), '');
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...more, ...pins } })), /project is tree .*not the pinned/);
  // A program that lost its mode.
  const mode = tarball('mode', `project-${commit}`, (into) => {
    tree(into);
    sh('chmod', ['-x', path.join(into, 'run.sh')]);
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...mode, ...pins } })), /project is tree .*not the pinned/);
  // The submodule changed.
  const inner = tarball('inner', `project-${commit}`, (into) => {
    tree(into);
    appendFileSync(path.join(into, 'lib', 'sub', 'sub.c'), '\n');
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...inner, ...pins } })), /lib\/sub is tree .*not the pinned/);
  // The submodule missing.
  const missing = tarball('missing', `project-${commit}`, (into) => {
    tree(into);
    rmSync(path.join(into, 'lib', 'sub'), { recursive: true });
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...missing, ...pins } })), /holds no folder lib\/sub/);
  // The submodule a link to a folder elsewhere with its files.
  const linked = tarball('linked', `project-${commit}`, (into) => {
    tree(into);
    sh('mv', [path.join(into, 'lib', 'sub'), path.join(dir, 'elsewhere')]);
    sh('ln', ['-s', path.join(dir, 'elsewhere'), path.join(into, 'lib', 'sub')]);
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...linked, ...pins } })), /holds no folder lib\/sub|project is tree/);
  // Files in the folder of a submodule it doesn't fetch, which no tree covers.
  const unfetched = tarball('unfetched', `project-${commit}`, (into) => {
    tree(into);
    mkdirSync(path.join(into, 'lib', 'other'), { recursive: true });
    writeFileSync(path.join(into, 'lib', 'other', 'extra.c'), '');
  });
  await assert.rejects(fetch(source({ url: gone, copy: { ...unfetched, ...pins } })), /lib\/other holds files/);
  // A link to another commit than the project records.
  const links = { ...pins.gitlinks, 'lib/other': '1'.repeat(40) };
  await assert.rejects(fetch(source({ url: gone, copy: { ...good, ...pins, gitlinks: links } })), /project is tree .*not the pinned/);
  // Nothing is left that a build could take for the source.
  assert.ok(!existsSync(path.join(out, 'src')));
});

test('a copy that was never uploaded stops the fetch, saying so, and nothing is left', async () => {
  const gone = path.join(dir, 'gone');
  const missing = { ...good, ...pins, url: `file://${path.join(dir, 'never-uploaded.tar.gz')}` };
  await assert.rejects(fetch(source({ url: gone, copy: missing })), /copy can't be downloaded .*"sources" release/);
  assert.ok(!existsSync(out));
});

test('another commit from its own host is refused, not replaced by the copy', async () => {
  await assert.rejects(fetch(source({ commit: '1'.repeat(40) })), /is now .*not the pinned/);
});

test('a copy needs its pins, on the sources release, covering every submodule fetched', async () => {
  const gone = path.join(dir, 'gone');
  await assert.rejects(fetchGitSource(source({ url: gone }), out), /isn't on https:\/\/github.com\/vkhq\/offlane-toolkits\/releases\/download\/sources\//);
  await assert.rejects(fetch(source({ copy: { ...good, ...pins, sha256: undefined } })), /needs its URL, SHA-256 and size/);
  await assert.rejects(fetch(source({ copy: { ...good, ...pins, tree: undefined } })), /needs the commit's tree/);
  await assert.rejects(fetch(source({ copy: { ...good, ...pins, submodules: {} } })), /needs lib\/sub's commit and tree/);
  await assert.rejects(
    fetch(source({ copy: { ...good, ...pins, submodules: { ...pins.submodules, 'lib/other': '2'.repeat(40) } } })),
    /holds lib\/other, which it doesn't fetch/,
  );
  await assert.rejects(
    fetch(source({ mirrors: { 'lib/sub': { commit: pins.gitlinks['lib/sub'], tree: '3'.repeat(40), mirror: sub } } })),
    /otherwise than its mirror/,
  );
});
