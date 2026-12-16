// SPDX-License-Identifier: GPL-3.0-or-later
// What a source taken from a published source archive must be: run with
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { checkTree, fromCopy, treeHash } from './tree.mjs';

const LINK = '2bb50465112feca9003e1ed654d77f01ff1415ca';
let dir;
let tarball;
let pinned;

const sh = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

// A small project as a release's source archive holds it, and the tree
// hash Git gives its commit, with a submodule as a link.
before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tree-'));
  const project = path.join(dir, 'repo');
  mkdirSync(path.join(project, 'src'), { recursive: true });
  writeFileSync(path.join(project, 'src', 'main.c'), 'int main(void) { return 0; }\r\n');
  writeFileSync(path.join(project, 'README'), 'A project.\n');
  sh('git', ['init', '--quiet'], project);
  writeFileSync(path.join(project, '.git', 'info', 'attributes'), '* -text\n');
  sh('git', ['add', '-A'], project);
  sh('git', ['update-index', '--add', '--cacheinfo', `160000,${LINK},external/onnx`], project);
  pinned = sh('git', ['write-tree'], project);
  rmSync(path.join(project, '.git'), { recursive: true });

  const archive = path.join(dir, 'archive');
  mkdirSync(path.join(archive, 'toolkit-1.0-r1-source', 'sources'), { recursive: true });
  sh('cp', ['-R', project, path.join(archive, 'toolkit-1.0-r1-source', 'sources', 'repo')]);
  writeFileSync(path.join(archive, 'toolkit-1.0-r1-source', 'README.md'), 'Not part of the tree.\n');
  tarball = path.join(dir, 'source.tar.gz');
  sh('tar', ['-czf', tarball, '-C', archive, 'toolkit-1.0-r1-source']);
});

after(() => rmSync(dir, { recursive: true, force: true }));

test('the folder taken from a published source archive is the pinned tree', async () => {
  const out = path.join(dir, 'taken');
  await fromCopy(tarball, 'toolkit-1.0-r1-source/sources/repo', out);
  assert.equal(await checkTree(out, pinned, { 'external/onnx': LINK }, 'repo'), pinned);
  rmSync(out, { recursive: true });
});

test('a tree with one byte changed, a file more, or a submodule elsewhere is refused', async () => {
  const take = async (name) => {
    const out = path.join(dir, name);
    await fromCopy(tarball, 'toolkit-1.0-r1-source/sources/repo', out);
    return out;
  };
  const changed = await take('changed');
  appendFileSync(path.join(changed, 'README'), ' ');
  await assert.rejects(checkTree(changed, pinned, { 'external/onnx': LINK }, 'repo'), /not the pinned/);

  const added = await take('added');
  writeFileSync(path.join(added, 'extra.txt'), '');
  await assert.rejects(checkTree(added, pinned, { 'external/onnx': LINK }, 'repo'), /not the pinned/);

  const moved = await take('moved');
  const other = '7a2ed51a6b682a83e345ff49fc4cfd7ca47550db';
  assert.notEqual(await treeHash(moved, { 'external/onnx': other }), pinned);
});

test('only a folder inside the archive can be taken', async () => {
  await assert.rejects(fromCopy(tarball, '../repo', path.join(dir, 'x')), /not a folder inside/);
  await assert.rejects(fromCopy(tarball, '/etc', path.join(dir, 'y')), /not a folder inside/);
  // A folder the archive doesn't hold stops it.
  await assert.rejects(fromCopy(tarball, 'toolkit-1.0-r1-source/sources/other', path.join(dir, 'z')));
});
