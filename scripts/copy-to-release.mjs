#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copies pinned sources from their own hosts into a new release of copies
// (sources-<n>), for hosts that often refuse GitHub's runners. Run by a
// person, on a Mac where the host answers, before a change that pins
// something new from such a host is merged:
//
//   node scripts/copy-to-release.mjs [--dry-run] [--from <url>] <toolkit> <pin>...
//
// A pin is named as its toolkit.json names it:
//
// - a download's "file" (a file pinned by size and SHA-256, from a host in
//   scripts/download.mjs's COPIES): it is fetched from its own URL and
//   checked as fetch-sources.mjs checks it, signature and key included,
//   and copied as sha256-<its SHA-256>, with its signature, as its makers
//   published it, as sha256-<its SHA-256>.asc;
// - a submodule's path in a source's "submoduleCopies" (a commit whose Git
//   tree is pinned): the source must record that commit for that path; the
//   commit is fetched from the URL the source's .gitmodules gives (or from
//   --from, the source still checked), its files are packed without .git, and the tarball is checked
//   as fetch-sources.mjs checks a copy (unpacked, no .git anywhere, and the
//   tree recomputed from the files is the pinned one). It is copied as
//   tree-<tree>.tar.gz.
//
// Anything that isn't what was pinned is refused, and nothing is copied.
// A file already in one of this repository's releases of copies is left
// out. The rest go into the next free sources-<n>: made as a draft, filled,
// published, and each file then downloaded again and checked. --dry-run
// does all but make the release and upload. It ends by saying what to
// write in toolkit.json so the build takes the new copies.
//
// Needs git, curl, gpg (for signed files) and gh, signed in to an account
// that may publish releases here. scripts/copy-to-release.test.mjs shows
// what passes; it never reaches GitHub or the network.
import { createReadStream, createWriteStream, mkdirSync, statSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

import { COPIES, COPY_RELEASE, curlGet, fetchDownload } from './download.mjs';
import { RELEASES, unpackCopy } from './git-source.mjs';
import { WORK, read, readToolkit, refuse, run, sha256 } from './lib.mjs';

/** This repository, whose releases hold the copies. */
export const REPO = new URL(RELEASES).pathname.split('/').slice(1, 3).join('/');

const SHA1 = /^[0-9a-f]{40}$/;

/**
 * What `name` pins in `toolkit`: a download, by its file name, or a
 * submodule copy, by its path. Refuses one whose copy fetch-sources.mjs
 * would never look for.
 */
export function findPin(toolkit, name) {
  const found = [];
  for (const item of toolkit.downloads ?? []) {
    if (item.file === name) found.push({ kind: 'file', item });
  }
  for (const source of toolkit.sources ?? []) {
    const pin = source.submoduleCopies?.[name];
    if (pin) found.push({ kind: 'tree', source, where: name, pin });
  }
  if (found.length === 0) {
    const files = (toolkit.downloads ?? []).filter((item) => COPIES[new URL(item.url).hostname]).map((item) => item.file);
    const trees = (toolkit.sources ?? []).flatMap((source) => Object.keys(source.submoduleCopies ?? {}));
    const known = [...files, ...trees];
    throw new Error(`${toolkit.id} pins nothing named ${name} that can be copied.` +
      (known.length ? ` It can copy: ${known.join(', ')}.` : ''));
  }
  if (found.length > 1) throw new Error(`${toolkit.id} pins more than one thing named ${name}.`);
  const [pin] = found;
  if (pin.kind === 'file') {
    const { item } = pin;
    const host = new URL(item.url).hostname;
    if (!COPIES[host]) {
      throw new Error(`${item.file} comes from ${host}, whose files are never taken from copies (COPIES in scripts/download.mjs).`);
    }
    if (!/^[0-9a-f]{64}$/.test(item.sha256 ?? '') || !Number.isSafeInteger(item.size)) {
      throw new Error(`${item.file} needs its pinned size and SHA-256.`);
    }
    return { ...pin, name: `sha256-${item.sha256}` };
  }
  if (!SHA1.test(pin.pin.commit ?? '') || !SHA1.test(pin.pin.tree ?? '')) {
    throw new Error(`${pin.where}'s copy needs its pinned commit and tree.`);
  }
  if (!SHA1.test(pin.source.commit ?? '')) throw new Error(`${pin.source.name} isn't pinned by commit.`);
  return { ...pin, name: `tree-${pin.pin.tree}.tar.gz` };
}

/** A submodule URL from .gitmodules, made whole if it is relative to its
 *  project's own URL, as Git does. */
export function wholeUrl(url, base) {
  if (!url.startsWith('./') && !url.startsWith('../')) return url;
  let at = base.replace(/\/+$/, '');
  let rest = url;
  for (;;) {
    if (rest.startsWith('./')) rest = rest.slice(2);
    else if (rest.startsWith('../')) {
      rest = rest.slice(3);
      at = at.slice(0, at.lastIndexOf('/'));
    } else break;
  }
  return `${at}/${rest}`;
}

const git = (dir, ...args) => run('git', ['-C', dir, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
const gitRead = (dir, ...args) => read('git', ['-C', dir, ...args], { maxBuffer: 1 << 30 }).trim();

/** Fetches one commit, shallow, into a new repository at `dir`. */
function fetchCommit(dir, url, commit, extra = []) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet');
  git(dir, 'remote', 'add', 'origin', url);
  git(dir, 'fetch', '--quiet', '--depth', '1', ...extra, 'origin', commit);
  const got = gitRead(dir, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}');
  if (got !== commit) throw refuse(`${url} gave commit ${got}, not the pinned ${commit}.`);
}

/**
 * Where a submodule's own repository is: the URL its source's
 * .gitmodules gives at the source's pinned commit, which must record the
 * pinned commit for that path.
 */
function origin(source, where, pin, dir) {
  // The source's trees and .gitmodules only: no other file's contents.
  fetchCommit(dir, source.url, source.commit, ['--filter=blob:none']);
  const line = gitRead(dir, 'ls-tree', source.commit, '--', where);
  const [, mode, commit, at] = line.match(/^(\d+) \w+ ([0-9a-f]+)\t(.*)$/) ?? [];
  if (mode !== '160000' || at !== where) throw new Error(`${source.name} has no submodule at ${where}.`);
  if (commit !== pin.commit) {
    throw refuse(`${source.name} records ${where} at ${commit}, not at its copy's pinned commit ${pin.commit}.`);
  }
  const modules = path.join(dir, 'gitmodules');
  writeFileSync(modules, read('git', ['-C', dir, 'cat-file', 'blob', `${source.commit}:.gitmodules`]));
  const paths = read('git', ['config', '-f', modules, '--get-regexp', '^submodule\\..*\\.path$']).trim();
  for (const entry of paths.split('\n')) {
    const [, name, declared] = entry.match(/^submodule\.(.*)\.path (.*)$/) ?? [];
    if (declared === where) {
      return wholeUrl(read('git', ['config', '-f', modules, `submodule.${name}.url`]).trim(), source.url);
    }
  }
  throw new Error(`${source.name}'s .gitmodules doesn't name ${where}.`);
}

/** Copies a file pinned by size and SHA-256, from its own URL. */
async function copyFile({ item, name }, work, get) {
  const dir = path.join(work, name);
  await fs.mkdir(dir);
  const file = path.join(dir, item.file);
  // Fetched and checked as fetch-sources.mjs does, but never from a copy.
  await fetchDownload(item, file, get, { copies: false });
  const files = [{ name, file }];
  if (item.signature) files.push({ name: `${name}.asc`, file: `${file}.sig` });
  return { from: item.url, what: item.name, files };
}

/**
 * Copies a commit's files, as a tarball without .git, from its own
 * repository (or `from`), and checks the tarball as a copy is checked.
 */
async function copyTree({ source, where, pin, name }, work, from) {
  const dir = path.join(work, name);
  await fs.mkdir(dir);
  // The source must record the pinned commit, wherever it is fetched from.
  const declared = origin(source, where, pin, path.join(dir, 'source'));
  const url = from ?? declared;
  const repo = path.join(dir, 'repo');
  fetchCommit(repo, url, pin.commit);
  const tree = gitRead(repo, 'rev-parse', '--verify', `${pin.commit}^{tree}`);
  if (tree !== pin.tree) throw refuse(`${url} gives commit ${pin.commit} tree ${tree}, not the pinned ${pin.tree}.`);
  // Every file of the commit as committed: no .gitattributes may leave one
  // out (export-ignore) or change it (export-subst, line endings, ident,
  // filters, encodings).
  await fs.writeFile(
    path.join(repo, '.git', 'info', 'attributes'),
    '* -export-ignore -export-subst -text -eol -ident -filter -working-tree-encoding\n',
  );
  const tar = path.join(dir, 'files.tar');
  git(repo, 'archive', '--format=tar', '-o', tar, pin.commit);
  const tarball = path.join(dir, name);
  await pipeline(createReadStream(tar), createGzip({ level: 9 }), createWriteStream(tarball));
  await fs.rm(tar);
  // As fetch-sources.mjs checks the copy: the tree its files make.
  await unpackCopy(tarball, path.join(dir, 'unpacked'), pin, `${name}, packed from ${url}`);
  return { from: url, what: `${source.name}: ${where} at commit ${pin.commit}`, files: [{ name, file: tarball }] };
}

/** The next free release of copies, after every sources-<n> there is,
 *  published or draft. */
export function nextRelease(releases) {
  let last = 0;
  for (const { tag } of releases) {
    if (COPY_RELEASE.test(tag)) last = Math.max(last, Number(tag.slice('sources-'.length)));
  }
  return `sources-${last + 1}`;
}

/**
 * The real releases, through gh: list, make a draft, upload, publish.
 * The tests use a stand-in with the same four calls.
 */
export const github = {
  async list() {
    const all = [];
    for (let page = 1; ; page++) {
      const got = JSON.parse(read('gh', ['api', `repos/${REPO}/releases?per_page=100&page=${page}`], { maxBuffer: 1 << 28 }));
      all.push(...got.map((r) => ({ tag: r.tag_name, draft: r.draft, assets: r.assets.map((a) => a.name) })));
      if (got.length < 100) return all;
    }
  },
  async draft(tag, notes) {
    run('gh', ['release', 'create', tag, '--repo', REPO, '--draft', '--title', tag, '--notes', notes]);
  },
  async upload(tag, files) {
    run('gh', ['release', 'upload', tag, '--repo', REPO, ...files]);
  },
  async publish(tag) {
    run('gh', ['release', 'edit', tag, '--repo', REPO, '--draft=false']);
  },
};

const size = (file) => statSync(file).size;

/** What to write in toolkit.json for a copy in `tag`. */
function pinFor(pin, tag, files) {
  if (pin.kind === 'file') {
    const host = COPIES[new URL(pin.item.url).hostname];
    return tag === host
      ? `${pin.item.file}: nothing to change (its host's copies are in ${tag})`
      : `${pin.item.file}: "copy": "${tag}"`;
  }
  const [{ file }] = files;
  return `${pin.where}: "sha256": "${sha256(file)}", "url": "${RELEASES}${tag}/${pin.name}"`;
}

/**
 * Copies the pins named `names` of `toolkit` (its description) into the
 * next free sources-<n>, or, with `dryRun`, does all but that. `get`
 * downloads a file (curlGet), `releases` lists and makes releases
 * (github), `from` is where a single tree pin's repository is, if not
 * where its source says. Returns the release and every file copied.
 */
export async function copyToRelease(toolkit, names, { dryRun = false, from, work = path.join(WORK, 'copies'), get = curlGet, releases = github, log = console.log } = {}) {
  if (names.length === 0) throw new Error('Name at least one pin to copy.');
  const pins = [...new Set(names)].map((name) => findPin(toolkit, name));
  if (from !== undefined && (pins.length !== 1 || pins[0].kind !== 'tree')) {
    throw new Error('--from is only for a single submodule copy.');
  }

  // Each checked against its pin before anything is made.
  await fs.rm(work, { recursive: true, force: true });
  await fs.mkdir(work, { recursive: true });
  const copies = [];
  for (const pin of pins) {
    const copy = pin.kind === 'file' ? await copyFile(pin, work, get) : await copyTree(pin, work, from);
    copies.push({ pin, ...copy });
  }

  // Left out: what a release of copies holds already.
  const existing = await releases.list();
  const held = new Map();
  for (const release of existing) {
    if (!COPY_RELEASE.test(release.tag) && release.tag !== 'sources') continue;
    for (const asset of release.assets) if (!held.has(asset)) held.set(asset, release.tag);
  }
  const fresh = [];
  for (const copy of copies) {
    const there = held.get(copy.pin.name);
    if (there) log(`${copy.pin.name} (${copy.what}) is already in ${there}: left out.`);
    else fresh.push(copy);
  }
  if (fresh.length === 0) {
    log('Nothing to copy.');
    return { tag: undefined, files: [] };
  }

  const tag = nextRelease(existing);
  const files = fresh.flatMap((copy) => copy.files);
  log(`${dryRun ? 'Would make' : 'Making'} ${tag}, with:`);
  for (const { name, file } of files) log(`  ${name}  ${size(file)} bytes  SHA-256 ${sha256(file)}`);
  const notes = [
    'Copies of sources that toolkits in this repository pin, from hosts that often refuse GitHub\'s runners. ' +
      'Each was checked against its pin before it was copied, and is checked again whenever it is used.',
    '',
    ...fresh.map((copy) => `- \`${copy.pin.name}\`: ${copy.what}, from ${copy.from}`),
  ].join('\n');

  if (!dryRun) {
    const upload = path.join(work, 'upload');
    await fs.mkdir(upload);
    for (const { name, file } of files) await fs.copyFile(file, path.join(upload, name));
    await releases.draft(tag, notes);
    try {
      await releases.upload(tag, files.map(({ name }) => path.join(upload, name)));
      await releases.publish(tag);
    } catch (error) {
      throw new Error(`${tag} is left as a draft, which nothing uses: delete it before trying again. (${error.message})`);
    }
    // What anyone downloads now is what was checked.
    const again = path.join(work, 'again');
    await fs.mkdir(again);
    for (const { name, file } of files) {
      const to = path.join(again, name);
      await get(to, `${RELEASES}${tag}/${name}`, { copy: true });
      if (sha256(to) !== sha256(file)) throw new Error(`${RELEASES}${tag}/${name} isn't the file that was uploaded.`);
    }
    log(`Published ${tag}; every file downloaded again and checked.`);
  }

  log(`In toolkits/${toolkit.id}/toolkit.json${dryRun ? ', once it is published' : ''}:`);
  for (const copy of fresh) log(`  ${pinFor(copy.pin, tag, copy.files)}`);
  return { tag, files: files.map(({ name, file }) => ({ name, file, size: size(file), sha256: sha256(file) })) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  let dryRun = false;
  let from;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') dryRun = true;
    else if (args[i] === '--from') from = args[++i] ?? '';
    else rest.push(args[i]);
  }
  const [id, ...names] = rest;
  if (!id || rest.some((a) => a.startsWith('--')) || (from !== undefined && !from)) {
    console.error('Usage: node scripts/copy-to-release.mjs [--dry-run] [--from <url>] <toolkit> <pin>...');
    process.exit(2);
  }
  await copyToRelease(readToolkit(id), names, { dryRun, from });
}
