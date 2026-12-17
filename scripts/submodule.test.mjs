// SPDX-License-Identifier: GPL-3.0-or-later
// Where a mirrored submodule may come from, and what it must be: run with
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { fetchSubmodule } from './submodule.mjs';

let dir;
let upstream; // the submodule's own host, as .gitmodules names it
let mirror; // a mirror of the same repository
let other; // a repository that is not the same
let pinned; // { commit, tree } of the commit the project records
let project;

const sh = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commitIn = (repo, file, text) => {
  writeFileSync(path.join(repo, file), text);
  sh('git', ['add', '-A'], repo);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', file], repo);
  return sh('git', ['rev-parse', 'HEAD'], repo);
};
const repo = (name) => {
  const at = path.join(dir, name);
  mkdirSync(at);
  sh('git', ['init', '-q', '-b', 'main'], at);
  // Fetching a commit by its hash, as a submodule is.
  sh('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], at);
  return at;
};

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'submodule-'));
  // Local repositories stand for the hosts; submodules from local paths
  // need leave to use the file protocol.
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'protocol.file.allow',
    GIT_CONFIG_VALUE_0: 'always',
  });

  upstream = repo('upstream');
  commitIn(upstream, 'config.guess', '#! /bin/sh\necho guessed\n');
  const commit = commitIn(upstream, 'config.sub', '#! /bin/sh\necho sub\n');
  pinned = { commit, tree: sh('git', ['rev-parse', `${commit}^{tree}`], upstream) };
  // The pinned commit, and one after it.
  commitIn(upstream, 'ChangeLog', 'later\n');
  mirror = path.join(dir, 'mirror');
  sh('git', ['clone', '-q', '--mirror', upstream, mirror]);
  sh('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], mirror);

  // A repository with the same files but another history: another commit.
  other = repo('other');
  writeFileSync(path.join(other, 'config.guess'), '#! /bin/sh\necho guessed\n');
  commitIn(other, 'config.sub', '#! /bin/sh\necho sub\n');

  // The project, recording the submodule at the pinned commit.
  project = repo('project');
  writeFileSync(
    path.join(project, '.gitmodules'),
    `[submodule "src/config"]\n\tpath = src/config\n\turl = ${upstream}\n`,
  );
  sh('git', ['add', '.gitmodules'], project);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${commit},src/config`], project);
  sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'project'], project);
});

after(() => rmSync(dir, { recursive: true, force: true }));

let checkout;
let n = 0;
// A fresh checkout of the project, as fetch-sources makes it, with
// .gitmodules pointing at `host`.
beforeEach(() => {
  checkout = path.join(dir, `checkout-${n++}`);
  sh('git', ['clone', '-q', project, checkout]);
});
const pointAt = (host) => sh('git', ['config', '-f', '.gitmodules', 'submodule.src/config.url', host], checkout);
const head = (at) => sh('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], path.join(at, 'src', 'config')).split('\n');

test('the submodule comes from its own host when that host gives it', async () => {
  const from = await fetchSubmodule(checkout, 'src/config', { ...pinned, mirror });
  assert.equal(from, upstream);
  assert.deepEqual(head(checkout), [pinned.commit, pinned.tree]);
});

test('when its own host refuses it, the pinned commit comes from the mirror', async () => {
  pointAt(path.join(dir, 'gone'));
  const from = await fetchSubmodule(checkout, 'src/config', { ...pinned, mirror });
  assert.equal(from, mirror);
  assert.deepEqual(head(checkout), [pinned.commit, pinned.tree]);
});

test('when its own host does not answer in time, the mirror is used', async () => {
  // A host that never answers: a transport that waits.
  const slow = path.join(dir, 'slow.sh');
  writeFileSync(slow, '#! /bin/sh\nexec sleep 60\n', { mode: 0o755 });
  pointAt(`ext::${slow}`);
  Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'protocol.ext.allow', GIT_CONFIG_VALUE_1: 'always' });
  try {
    const started = Date.now();
    const from = await fetchSubmodule(checkout, 'src/config', { ...pinned, mirror }, { timeout: 2000 });
    assert.equal(from, mirror);
    assert.ok(Date.now() - started < 30_000);
    assert.deepEqual(head(checkout), [pinned.commit, pinned.tree]);
  } finally {
    process.env.GIT_CONFIG_COUNT = '1';
  }
});

test('a mirror without the pinned commit, though with the same files, is refused', async () => {
  // Its last commit has the pinned tree, under another commit.
  assert.equal(sh('git', ['rev-parse', 'HEAD^{tree}'], other), pinned.tree);
  pointAt(path.join(dir, 'gone'));
  await assert.rejects(fetchSubmodule(checkout, 'src/config', { ...pinned, mirror: other }));
  // Nothing is left that a build could take for the submodule.
  assert.throws(() => head(checkout));
});

test('a commit or tree other than the pinned one is refused, from either host', async () => {
  // The commit the project records is not the one pinned.
  const later = sh('git', ['rev-parse', 'main'], upstream);
  await assert.rejects(
    fetchSubmodule(checkout, 'src/config', { ...pinned, commit: later, mirror }),
    /records src\/config at .*not the pinned/,
  );
  // The host's commit has another tree than the one pinned.
  await assert.rejects(
    fetchSubmodule(checkout, 'src/config', { ...pinned, tree: '0'.repeat(40), mirror }),
    /gave tree .*not the pinned/,
  );
  pointAt(path.join(dir, 'gone'));
  await assert.rejects(
    fetchSubmodule(checkout, 'src/config', { ...pinned, tree: '1'.repeat(40), mirror }),
    /gave tree .*not the pinned/,
  );
});

test('a pin needs a full commit, a full tree and a mirror', async () => {
  await assert.rejects(fetchSubmodule(checkout, 'src/config', { ...pinned, commit: pinned.commit.slice(0, 12), mirror }), /full SHA-1/);
  await assert.rejects(fetchSubmodule(checkout, 'src/config', { commit: pinned.commit, mirror }), /full SHA-1/);
  await assert.rejects(fetchSubmodule(checkout, 'src/config', pinned), /no mirror/);
  await assert.rejects(fetchSubmodule(checkout, 'src/other', { ...pinned, mirror }), /not a submodule/);
});
