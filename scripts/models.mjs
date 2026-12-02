#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Fetches, checks and packs one family of models (models/<family>.json)
// for a release; and publishes it.
//
//   node scripts/models.mjs fetch <family> <build>    download, check, pack into out/models/<family>/
//   node scripts/models.mjs release <family> <build>  publish what fetch packed
//
// What fetch checks, or nothing is packed:
//   - the family's licence is one Offlane allows (scripts/licenses.mjs);
//   - its maker still says that licence: the model card's licence on
//     Hugging Face, the repository's licence on GitHub, or the sentence in
//     the maker's own text;
//   - every file, licence text and card is the one pinned (SHA-256, or the
//     Git blob hash for files in a Git repository).
// Models are copied unchanged. A file over GitHub's 2 GiB limit for a
// release file is published in parts; the manifest gives each part's and
// the whole file's SHA-256, so it is joined and checked again on the Mac.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { allowed } from './licenses.mjs';
import { ROOT, run } from './lib.mjs';

/** Under GitHub's 2 GiB limit for one release file. */
export const PART_SIZE = 1_900_000_000;

const [command, id, build] = process.argv.slice(2);
if (!/^[a-z0-9-]+$/.test(id ?? '') || !/^[1-9][0-9]*$/.test(build ?? '')) {
  throw new Error('Usage: node scripts/models.mjs fetch|release <family> <build>');
}
const family = JSON.parse(readFileSync(path.join(ROOT, 'models', `${id}.json`), 'utf8'));
const tag = `models-${id}-${family.version}-r${build}`;
const out = path.join(ROOT, 'out', 'models', id);

function hashFile(file, algorithm, prefix) {
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm);
    if (prefix) hash.update(prefix);
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}
const sha256 = (file) => hashFile(file, 'sha256');
/** Git's blob hash of a file: how a Git repository pins it. */
const gitSha1 = (file) => hashFile(file, 'sha1', `blob ${statSync(file).size}\0`);

async function download(url, file) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok) throw new Error(`${response.status}`);
      await pipeline(response.body, createWriteStream(file));
      return;
    } catch (error) {
      if (attempt === 4) throw new Error(`${url}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5000 * attempt));
    }
  }
}

/** Downloads a pinned file and checks it; returns its SHA-256. */
async function fetchPinned(entry, file) {
  await download(entry.url, file);
  const size = statSync(file).size;
  if (entry.size !== undefined && size !== entry.size) {
    throw new Error(`${entry.as} is ${size} bytes, not the pinned ${entry.size}.`);
  }
  const sum = await sha256(file);
  if (entry.sha256 && sum !== entry.sha256) throw new Error(`${entry.as} isn't the pinned file.`);
  if (entry.gitSha1 && (await gitSha1(file)) !== entry.gitSha1) {
    throw new Error(`${entry.as} isn't the pinned file.`);
  }
  return sum;
}

/** The maker still says the licence the family names. */
async function checkLicense(check) {
  if (Array.isArray(check)) {
    for (const one of check) await checkLicense(one);
    return;
  }
  if (check.huggingface) {
    const response = await fetch(
      `https://huggingface.co/api/models/${check.huggingface}/revision/${check.revision}`,
    );
    const card = await response.json();
    const said = String(card.cardData?.license ?? '').toLowerCase();
    if (said !== check.expect) {
      throw new Error(`${check.huggingface}'s card says “${said}”, not ${check.expect}.`);
    }
  } else if (check.github) {
    const response = await fetch(`https://api.github.com/repos/${check.github}/license`, {
      headers: process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {},
    });
    const said = (await response.json()).license?.spdx_id;
    if (said !== check.expect) throw new Error(`${check.github} says ${said}, not ${check.expect}.`);
  } else if (check.text) {
    const body = await (await fetch(check.text)).text();
    if (!body.includes(check.expect)) throw new Error(`${check.text} no longer says “${check.expect}”.`);
  }
}

async function fetchFamily() {
  if (!allowed(family.license)) throw new Error(`${family.license} isn’t a licence Offlane allows.`);
  await checkLicense(family.licenseCheck);
  console.log(`✓ ${family.name}: ${family.license}, as its maker says`);

  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });
  const assets = [];
  for (const notice of family.notices) {
    const sum = await fetchPinned(notice, path.join(out, notice.as));
    assets.push({ name: notice.as, size: notice.size, sha256: sum });
  }

  const packages = [];
  for (const pkg of family.packages) {
    const files = [];
    for (const entry of pkg.files) {
      const file = path.join(out, entry.as);
      const sum = await fetchPinned(entry, file);
      const size = statSync(file).size;
      const record = { name: entry.as, size, sha256: sum, from: entry.url };
      if (entry.type) record.type = entry.type;
      if (size > PART_SIZE) {
        record.parts = [];
        const handle = await fs.open(file);
        for (let offset = 0, n = 1; offset < size; offset += PART_SIZE, n++) {
          const name = `${entry.as}.part${n}`;
          const length = Math.min(PART_SIZE, size - offset);
          await pipeline(
            handle.createReadStream({ start: offset, end: offset + length - 1, autoClose: false }),
            createWriteStream(path.join(out, name)),
          );
          const partSum = await sha256(path.join(out, name));
          record.parts.push({ name, size: length, sha256: partSum });
          assets.push({ name, size: length, sha256: partSum });
        }
        await handle.close();
        await fs.rm(file);
      } else {
        assets.push({ name: entry.as, size, sha256: sum });
      }
      files.push(record);
    }
    packages.push({ id: pkg.id, name: pkg.name, ...(pkg.version ? { version: pkg.version } : {}), files });
    console.log(`✓ ${pkg.name}`);
  }

  const manifest = {
    family: id,
    name: family.name,
    version: family.version,
    build: Number(build),
    license: family.license,
    made: family.made,
    notices: family.notices.map((n) => n.as),
    packages,
  };
  await fs.writeFile(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(
    path.join(out, 'SHA256SUMS'),
    assets.map((a) => `${a.sha256}  ${a.name}`).join('\n') + '\n',
  );
  const total = assets.reduce((n, a) => n + a.size, 0);
  await fs.writeFile(
    path.join(out, 'SOURCE.md'),
    [
      `# ${family.name}`,
      '',
      `${family.summary}`,
      '',
      `${family.made} Copied unchanged from where their makers publish them, each checked against the hash pinned in this repository's \`models/${id}.json\`. Licence: **${family.license}**: its full text, and the makers' cards, are in this release (${family.notices.map((n) => `\`${n.as}\``).join(', ')}).`,
      '',
      '| File | Size | SHA-256 | From |',
      '| --- | --- | --- | --- |',
      ...packages.flatMap((p) =>
        p.files.map((f) => `| ${f.name}${f.parts ? ` (in ${f.parts.length} parts)` : ''} | ${f.size} | \`${f.sha256}\` | ${f.from} |`),
      ),
      '',
    ].join('\n'),
  );
  console.log(`Packed ${assets.length} files, ${(total / 1e9).toFixed(2)} GB, for ${tag}.`);
}

async function release() {
  const names = [
    ...readFileSync(path.join(out, 'SHA256SUMS'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('  ')[1]),
    'manifest.json',
    'SHA256SUMS',
    'SOURCE.md',
  ];
  const notes = path.join(out, 'notes.md');
  const manifest = JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  await fs.writeFile(
    notes,
    [
      family.summary,
      '',
      `${family.made} Copied unchanged, each file checked against its pinned hash. Licence: **${family.license}**; its full text and the makers' cards are attached.`,
      '',
      `${manifest.packages.length} ${manifest.packages.length === 1 ? 'model' : 'models'}. \`manifest.json\` lists every file with its size and SHA-256 (a file in parts: each part's and the whole's); \`SOURCE.md\` says where each came from.`,
      '',
    ].join('\n'),
  );
  // Created as a draft, filled, then published: an immutable release can't
  // gain files after it is out, and a release this size is many uploads.
  run('gh', ['release', 'create', tag, '--draft', '--title', `${family.name} (build ${build})`, '--notes-file', notes, ...(process.env.GITHUB_SHA ? ['--target', process.env.GITHUB_SHA] : [])]);
  for (let i = 0; i < names.length; i += 50) {
    run('gh', ['release', 'upload', tag, ...names.slice(i, i + 50).map((n) => path.join(out, n))]);
  }
  run('gh', ['release', 'edit', tag, '--draft=false']);
}

if (command === 'fetch') await fetchFamily();
else if (command === 'release') await release();
else throw new Error(`No command “${command}”.`);
