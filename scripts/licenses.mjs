#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Puts every licence a build owes into its licenses/ folder, and refuses a
// build whose licences aren't all known and allowed.
//
//   node scripts/licenses.mjs <toolkit> <target> [--update-notices]
//
// What it checks, from the list of every file the compiler read (build.sh
// saves it as deps.txt):
//   1. every compiled file is covered by one of toolkit.json's licences;
//   2. every licence is one Offlane allows (ALLOWED below);
//   3. every copyright or licence line in a compiled file is in the
//      toolkit's notices.txt, so a new version that brings in someone
//      else's code stops here until a person has read it and listed its
//      licence (--update-notices rewrites the file, for that review);
//   4. every NOTICE file above a compiled file is listed, as Apache-2.0
//      asks;
//   5. LGPL code is only in a toolkit made for it (see RELINKABLE);
//   6. GPL code is only pandoc, in the pandoc toolkit (see PANDOC).
//
// A toolkit copied rather than built ("copied" in toolkit.json) compiles
// nothing, so 1, 3 and 4 become: every package its makers built into it
// (copied.units) is covered by one of its licences, and every Haskell
// package the copied program names is one of those.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, readToolkit } from './lib.mjs';

/** The licences Offlane accepts in what it downloads: permissive ones and
 *  MPL-2.0, which the app (GPL-3.0-or-later) may sit beside. Never a
 *  custom licence, never GPL code; LGPL code only as RELINKABLE says. */
export const ALLOWED = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'MPL-2.0',
  'Zlib',
  'libpng-2.0',
  'Unlicense',
  'CC0-1.0',
  'NCSA',
  // Boost (mp11, in ONNX Runtime): asks nothing of a binary.
  'BSL-1.0',
  // "Redistribution and use … are permitted", with no conditions at all
  // (Fabian Giesen's half-precision code, in Eigen): looser than MIT.
  'LicenseRef-Permission-Without-Conditions',
  // Permission to use, copy, modify and distribute, whose only condition is
  // that the notice itself goes with every copy: read one by one, and each
  // shipped word for word. Intel's 2001 matrix inverse (in Eigen), Xerox's
  // SuperLU and the University of Florida's COLAMD (in Eigen), Lucent's
  // rune.c (in RE2), and Stephen Moshier's Cephes, by his permission (in
  // Eigen).
  'LicenseRef-Keep-Notice',
  // The Independent JPEG Group's (libjpeg-turbo): its README goes with
  // every copy, and what is built on it says so.
  'IJG',
]);

/**
 * Licences accepted only in a toolkit that is a program of its own, never a
 * library the app or another toolkit would link, and that says how to build
 * it again with another version of the library: toolkit.json's "relink"
 * names that text, which every zip carries as licenses/REBUILDING.txt. The
 * source archive beside each release holds all that building it needs.
 */
export const RELINKABLE = new Set(['LGPL-2.1-only', 'LGPL-2.1-or-later']);

/** Whether `toolkit` may hold RELINKABLE code. */
export const mayRelink = (toolkit) =>
  Boolean(toolkit.relink) &&
  toolkit.files.every((file) => file.startsWith('bin/'));

/**
 * The one exception to "never GPL code": pandoc, under GPL-2.0-or-later, as
 * a separate download of its own, never linked into anything. Only in the
 * toolkit "pandoc", and only while it is pandoc's own program copied
 * unchanged from its makers' release (its one file, pandoc.wasm, for the
 * one target wasm), which Offlane runs as a program and links nothing to.
 *
 * With it, there only, the licences of the other parts pandoc's makers built
 * into that program which ALLOWED doesn't name, each read: ISC (Haskell
 * packages), WTFPL (dzslides, in pandoc's templates), CC-BY-SA-3.0 (the
 * citation styles and locales pandoc carries) and Unicode-3.0 (Unicode's
 * data). GPL-3.0, GPL-2.0-only, AGPL and any other licence are still
 * refused, in pandoc as everywhere.
 */
export const PANDOC = new Set(['GPL-2.0-or-later', 'ISC', 'WTFPL', 'CC-BY-SA-3.0', 'Unicode-3.0']);

/** Whether `toolkit` is pandoc, copied as a program of its own, and so may
 *  hold PANDOC's licences. */
export const isPandoc = (toolkit) =>
  toolkit.id === 'pandoc' &&
  Boolean(toolkit.copied) &&
  !toolkit.relink &&
  JSON.stringify(toolkit.targets) === '["wasm"]' &&
  JSON.stringify(toolkit.files) === '["pandoc.wasm"]';

/** True when an SPDX expression ("A OR B", "A AND B") is allowed;
 *  `relink`, in a toolkit that may hold RELINKABLE code; `pandoc`, in the
 *  pandoc toolkit (isPandoc). */
export function allowed(expression, relink = false, pandoc = false) {
  if (expression.includes(' OR ')) {
    return expression.split(' OR ').some((part) => allowed(part.trim(), relink, pandoc));
  }
  if (expression.includes(' AND ')) {
    return expression.split(' AND ').every((part) => allowed(part.trim(), relink, pandoc));
  }
  const id = expression.replace(/^\(|\)$/g, '').trim();
  return ALLOWED.has(id) || (relink && RELINKABLE.has(id)) || (pandoc && PANDOC.has(id));
}

/** The licence problems of a toolkit's licences, as toolkit.json lists them:
 *  each must be allowed there. */
export function licenseProblems(toolkit) {
  const problems = [];
  for (const entry of toolkit.licenses) {
    // A notices file as a project ships it (its own list of the code it
    // took from others), copied whole: its parts are each checked.
    if (entry.notices) continue;
    if (!allowed(entry.license, mayRelink(toolkit), isPandoc(toolkit))) {
      problems.push(`${entry.component}: ${entry.license} isn’t a licence Offlane allows.`);
    }
  }
  return problems;
}

/** Haskell packages a program names, as GHC writes them into it:
 *  name-version-<the build's 64-hex-digit hash>. */
export function hashedUnits(bytes) {
  const found = new Set();
  const text = bytes.toString('latin1');
  for (const m of text.matchAll(/(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z][A-Za-z0-9]*)*-[0-9]+(?:\.[0-9]+)*)-[0-9a-f]{64}(?![0-9a-f])/g)) {
    found.add(m[1]);
  }
  return [...found];
}

/** For a copied toolkit: every unit its makers built in is covered by a
 *  licence's "parts", every part is one of them, and every package the
 *  program (`bytes`) names is one of them. */
export function copiedProblems(toolkit, bytes) {
  const problems = [];
  const units = toolkit.copied.units ?? [];
  const unitName = (unit) => unit.replace(/-[0-9]+(\.[0-9]+)*$/, '');
  const names = new Set(units.map(unitName));
  const parts = new Set(toolkit.licenses.flatMap((entry) => entry.parts ?? []));
  for (const name of names) {
    if (!parts.has(name)) problems.push(`${name} is in ${toolkit.name} but no licence in toolkit.json covers it.`);
  }
  for (const part of parts) {
    if (!names.has(part)) problems.push(`${part} is covered by a licence but isn't one of ${toolkit.name}'s packages.`);
  }
  const listed = new Set(units);
  for (const unit of hashedUnits(bytes)) {
    if (!listed.has(unit)) problems.push(`${unit} is in the program but not in toolkit.json's list of what it holds.`);
  }
  if (units.length === 0) problems.push('toolkit.json lists nothing the program holds.');
  return problems;
}

/** A glob ("a/**", "a/*.h") as a regular expression. */
export function globToRegExp(glob) {
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      pattern += '.*';
      i++;
    } else if (c === '*') pattern += '[^/]*';
    else if (c === '?') pattern += '[^/]';
    else pattern += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${pattern}$`);
}

/** Every file the compiler read, from `ninja -t deps`. */
export function depsFiles(text) {
  const files = new Set();
  for (const line of text.split('\n')) {
    if (/^\s+\//.test(line)) files.add(line.trim());
  }
  return [...files];
}

/** A copyright or licence line, as it is compared: no comment marks, no
 *  runs of spaces. */
export function noticeLines(text) {
  const found = new Set();
  for (const raw of text.split('\n')) {
    if (!/copyright|\(c\) *[0-9]|spdx-license-identifier|licen[cs]ed under|public license|\blgpl|\bgpl\b/i.test(raw)) continue;
    const line = raw
      .replace(/^[\s/*#;!-]+/, '')
      .replace(/[\s*/]+$/, '')
      .replace(/\s+/g, ' ')
      .slice(0, 160);
    if (line) found.add(line);
  }
  return found;
}

const slug = (text) =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function main() {
  const [id, target, flag] = process.argv.slice(2);
  const toolkit = readToolkit(id);
  const { sources, build, stage } = dirs(id, target);
  const toolchain = process.env.TOOLCHAIN_ROOT;

  // Where a file the compiler read is, as toolkit.json names it.
  const named = (file) => {
    if (file.startsWith(`${sources}/`)) return path.relative(sources, file);
    if (file.startsWith(`${build}/`)) return `BUILD/${path.relative(build, file)}`;
    if (toolchain && file.startsWith(`${toolchain}/`)) {
      return `TOOLCHAIN/${path.relative(toolchain, file)}`;
    }
    // Code of this repository's own, such as ort-run.
    if (file.startsWith(`${ROOT}/toolkits/`)) return `REPO/${path.relative(ROOT, file)}`;
    return null;
  };
  // Where toolkit.json's file is on this computer.
  // REPO/ is this repository: a licence text copied from a project that
  // isn't fetched whole, with where it came from in its entry's url.
  const located = (name) =>
    name.startsWith('TOOLCHAIN/')
      ? path.join(toolchain ?? '/nonexistent', name.slice('TOOLCHAIN/'.length))
      : name.startsWith('REPO/')
        ? path.join(ROOT, name.slice('REPO/'.length))
        : name.startsWith('BUILD/')
          ? path.join(build, name.slice('BUILD/'.length))
          : path.join(sources, name);

  const problems = licenseProblems(toolkit);
  // A copied toolkit compiled nothing: what is in it is checked instead.
  if (toolkit.copied) {
    for (const file of toolkit.files) {
      problems.push(...copiedProblems(toolkit, readFileSync(path.join(stage, file))));
    }
  }

  // 1. Every compiled file covered.
  const deps = toolkit.copied
    ? []
    : depsFiles(readFileSync(path.join(build, 'deps.txt'), 'utf8'));
  const compiled = [];
  for (const file of deps) {
    const name = named(file);
    if (name === null) {
      // Apple's SDK: part of macOS, never shipped.
      if (/\/(Xcode[^/]*\.app|CommandLineTools)\//.test(file)) continue;
      problems.push(`${file} is outside the sources, the build and the toolchain.`);
      continue;
    }
    compiled.push({ file, name });
  }
  // A pattern starting with ! takes files back out of an entry: a
  // project's licence never covers the code it bundles from others.
  const covers = toolkit.licenses.map((entry) => {
    const globs = entry.covers ?? [];
    return {
      entry,
      take: globs.filter((g) => !g.startsWith('!')).map(globToRegExp),
      leave: globs.filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1))),
    };
  });
  const isCovered = (name) =>
    covers.some(
      ({ take, leave }) =>
        take.some((p) => p.test(name)) && !leave.some((p) => p.test(name)),
    );
  for (const { name } of compiled) {
    if (!isCovered(name)) {
      problems.push(`${name} isn’t covered by any licence in toolkit.json.`);
    }
  }

  // 3. Every notice reviewed.
  const seen = new Map();
  for (const { file, name } of compiled) {
    if (!existsSync(file)) {
      problems.push(`${name} was compiled but isn't there to read.`);
      continue;
    }
    for (const line of noticeLines(readFileSync(file, 'utf8'))) {
      if (!seen.has(line)) seen.set(line, name);
    }
  }
  const noticesFile = path.join(ROOT, 'toolkits', id, 'notices.txt');
  if (flag === '--update-notices') {
    const kept = existsSync(noticesFile)
      ? readFileSync(noticesFile, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
      : [];
    const all = [...new Set([...kept, ...seen.keys()])].sort();
    await fs.writeFile(
      noticesFile,
      `# Every copyright and licence line in the files compiled into this toolkit,\n` +
        `# each read and matched to a licence in toolkit.json. Rewritten by\n` +
        `# scripts/licenses.mjs --update-notices; review every new line.\n` +
        all.join('\n') +
        '\n',
    );
  } else {
    const reviewed = existsSync(noticesFile)
      ? new Set(readFileSync(noticesFile, 'utf8').split('\n'))
      : new Set();
    for (const [line, name] of seen) {
      if (!reviewed.has(line)) {
        problems.push(`A notice no one has reviewed, in ${name}: “${line}”`);
      }
    }
  }

  // 4. NOTICE files above compiled files.
  const declared = new Set(toolkit.licenses.map((entry) => entry.file));
  const notices = new Set();
  // In the sources, or in libraries the build unpacked into its folder.
  for (const { file } of compiled) {
    const root = [sources, build].find((r) => file.startsWith(`${r}/`));
    if (!root) continue;
    for (let dir = path.dirname(file); dir.startsWith(root) && dir !== root; dir = path.dirname(dir)) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (/^NOTICE(\.[a-z]+)?$/i.test(f)) {
          const where = path.relative(root, path.join(dir, f));
          notices.add(root === build ? `BUILD/${where}` : where);
        }
      }
    }
  }
  for (const notice of notices) {
    if (!declared.has(notice)) problems.push(`${notice} must be listed in toolkit.json.`);
  }

  if (problems.length > 0) {
    console.error(problems.map((p) => `✗ ${p}`).join('\n'));
    process.exit(1);
  }

  // 2. The texts, and an index.
  const out = path.join(stage, 'licenses');
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });
  const rows = [];
  for (const entry of toolkit.licenses) {
    // A licence inside a tarball a source keeps whole (GMP's, in GHC's).
    let text = entry.inTar
      ? tarMember(located(entry.file), entry.inTar)
      : readFileSync(located(entry.file), 'utf8');
    if (entry.extract) {
      const lines = text.split('\n');
      const from = lines.findIndex((l) => new RegExp(entry.extract.from).test(l));
      const to = lines.findIndex((l, i) => i > from && new RegExp(entry.extract.to).test(l));
      if (from < 0 || to < 0) throw new Error(`The licence in ${entry.file} wasn’t found.`);
      text = lines.slice(from, to + 1).join('\n');
    }
    const name = entry.as ?? `${slug(entry.component)}.txt`;
    if (rows.some((row) => row.endsWith(`| ${name} |`))) {
      throw new Error(`Two licences are named ${name}.`);
    }
    await fs.writeFile(path.join(out, name), `${entry.component}\n${entry.url}\n\n${text.trim()}\n`);
    rows.push(`| ${entry.component} | ${entry.license} | ${entry.url} | ${name} |`);
  }
  if (toolkit.relink) {
    await fs.copyFile(path.join(ROOT, toolkit.relink), path.join(out, 'REBUILDING.txt'));
  }
  // Every copyright line in the compiled code, as it is written there: a
  // binary carries its holders' notices, whatever the licence asks. A
  // copied toolkit compiled nothing here: the lines of its licence texts.
  if (toolkit.copied) {
    for (const name of readdirSync(out)) {
      for (const line of noticeLines(readFileSync(path.join(out, name), 'utf8'))) seen.set(line, name);
    }
  }
  const holders = [...seen.keys()]
    .filter((line) => /^(\(c\)|copyright\b|spdx-filecopyrighttext)/i.test(line))
    .sort();
  await fs.writeFile(
    path.join(out, 'NOTICES.txt'),
    toolkit.copied
      ? `Copyright notices in the licences of what ${toolkit.name} ${toolkit.version} holds.\n\n${holders.join('\n')}\n`
      : `Copyright notices in the source files compiled into ${toolkit.name} ${toolkit.version}.\n\n${holders.join('\n')}\n`,
  );
  await fs.writeFile(
    path.join(out, 'README.md'),
    `# Licences\n\n` +
      `Everything in ${toolkit.name} ${toolkit.version}, as built by Offlane Toolkits, ` +
      `and the licence each part is used under. Each file here is the licence's ` +
      `full text, as its authors ship it. SOURCE.md says where the source of every part is.\n\n` +
      `| Part | Licence | From | Text |\n| --- | --- | --- | --- |\n${rows.join('\n')}\n`,
  );
  console.log(
    toolkit.copied
      ? `${toolkit.licenses.length} licences, ${toolkit.copied.units.length} packages covered.`
      : `${toolkit.licenses.length} licences, ${compiled.length} compiled files covered.`,
  );
}

/** One file from a tarball, as text. */
function tarMember(tarball, member) {
  const result = spawnSync('tar', ['-xOf', tarball, member], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (result.status !== 0) throw new Error(`${member} isn't in ${tarball}.`);
  return result.stdout;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
