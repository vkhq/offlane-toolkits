#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Makes this repository's copy of a Git source's pinned commit, for the
// "sources" release: the commit's tree as Git stores it (no line-ending,
// filter or export rules applied), with the submodules the source fetches
// at the commits it records, in a folder <dir>-<commit>, as
// out/<dir>-<commit>.tar.gz. The same commit always gives the same file.
//
//   node scripts/source-copy.mjs <toolkit> <dir> <url> [<submodule>=<url> ...]
//
// <url> is any host that has the pinned commit (a mirror will do); each
// submodule's, any host that has the commit recorded for it. Nothing is
// trusted: the commits are Git's own hashes. It prints the "copy" entry
// for toolkit.json, and if that source has one already, checks the file
// against it as scripts/fetch-sources.mjs would.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { COPIES, fromSourceCopy } from './git-source.mjs';
import { ROOT, read, readToolkit, run, sha256 } from './lib.mjs';

const [id, dir, url, ...more] = process.argv.slice(2);
if (!url) throw new Error('Usage: node scripts/source-copy.mjs <toolkit> <dir> <url> [<submodule>=<url> ...]');
const source = readToolkit(id).sources.find((s) => s.dir === dir && s.commit);
if (!source) throw new Error(`${id} has no Git source in ${dir}.`);
const hosts = Object.fromEntries(more.map((arg) => arg.split(/=(.*)/s).slice(0, 2)));
for (const where of source.submodules ?? []) {
  if (!hosts[where]) throw new Error(`Name a host for the submodule ${where}: ${where}=<url>.`);
}

const RAW = '* -text -eol -filter -ident -export-ignore -export-subst -working-tree-encoding\n';
const work = mkdtempSync(path.join(os.tmpdir(), 'source-copy-'));
try {
  /** Fetches `commit` from `host` into a repository of its own. */
  const fetchCommit = async (name, host, commit) => {
    const repo = path.join(work, name);
    run('git', ['init', '--quiet', repo]);
    await fs.writeFile(path.join(repo, '.git', 'info', 'attributes'), RAW);
    run('git', ['-C', repo, 'fetch', '--quiet', '--depth', '1', host, commit]);
    const got = read('git', ['-C', repo, 'rev-parse', 'FETCH_HEAD^{commit}']).trim();
    if (got !== commit) throw new Error(`${host} gave ${got}, not ${commit}.`);
    return repo;
  };
  const unpack = (repo, commit, into) =>
    run('sh', ['-c', 'mkdir -p "$2" && git -C "$1" archive --format=tar "$3" | tar -xf - -C "$2"', 'sh', repo, into, commit]);

  const repo = await fetchCommit('repo', url, source.commit);
  const top = `${dir}-${source.commit}`;
  const tree = path.join(work, 'tree', top);
  unpack(repo, source.commit, tree);
  const gitlinks = {};
  for (const line of read('git', ['-C', repo, 'ls-tree', '-r', source.commit], { maxBuffer: 1 << 30 }).split('\n')) {
    const [, commit, where] = line.match(/^160000 commit ([0-9a-f]{40})\t(.*)$/) ?? [];
    if (commit) gitlinks[where] = commit;
  }
  const submodules = {};
  for (const where of source.submodules ?? []) {
    const commit = gitlinks[where];
    if (!commit) throw new Error(`${source.commit} records no submodule ${where}.`);
    const sub = await fetchCommit(`sub-${Object.keys(submodules).length}`, hosts[where], commit);
    unpack(sub, commit, path.join(tree, where));
    submodules[where] = read('git', ['-C', sub, 'rev-parse', `${commit}^{tree}`]).trim();
  }

  const out = path.join(ROOT, 'out');
  await fs.mkdir(out, { recursive: true });
  const file = path.join(out, `${top}.tar.gz`);
  const when = read('git', ['-C', repo, 'log', '-1', '--format=%ct', source.commit]).trim();
  run('sh', [
    '-c',
    'tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$1" --format=gnu -C "$2" -cf - "$3" | gzip -n -9 > "$4"',
    'sh', when, path.join(work, 'tree'), top, file,
  ]);
  const copy = {
    url: `${COPIES}${top}.tar.gz`,
    size: statSync(file).size,
    sha256: sha256(file),
    path: top,
    tree: read('git', ['-C', repo, 'rev-parse', `${source.commit}^{tree}`]).trim(),
    gitlinks,
    ...(Object.keys(submodules).length ? { submodules } : {}),
  };
  console.log(`${file}\n"copy": ${JSON.stringify(copy, null, 2)}`);

  // The file, checked as a fetch would check it.
  const check = { ...source, copy: { ...copy, url: `file://${file}` } };
  await fromSourceCopy(check, path.join(work, 'check'));
  console.log(`Checked: the folder in it is tree ${copy.tree}, with every submodule as pinned.`);
  if (source.copy) {
    const same = ['url', 'size', 'sha256', 'path', 'tree'].every((key) => source.copy[key] === copy[key]);
    if (!same || JSON.stringify(source.copy.gitlinks) !== JSON.stringify(copy.gitlinks)) {
      throw new Error(`It isn't the copy ${id}'s toolkit.json pins for ${dir}.`);
    }
    console.log(`It is the copy toolkit.json pins. Upload it with:\n  gh release upload sources ${path.relative(ROOT, file)} --repo vkhq/offlane-toolkits`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
