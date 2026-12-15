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
//   6. a Java runtime only as RUNTIME_LICENSES says, with every notice in
//      it reviewed; fonts only under a font licence;
//   7. every file in a Java archive belongs to a known, allowed library
//      (toolkit.json's "jar"; CDDL-1.1 only as JAR_LICENSES says), whose
//      licence texts are all shipped.
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ROOT, dirs, machO, read, readToolkit } from './lib.mjs';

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
 * A Java runtime's licence, accepted only for the runtime itself: shipped
 * as a program of its own, in a folder of its own, in a toolkit named in
 * RUNTIME_TOOLKITS, and never linked into anything. Its toolkit.json entry
 * says which folder ("runtime") and covers no compiled file; every notice
 * in that folder's legal/ is listed ("reviewed"); and on a Mac no program
 * or library outside the folder may link to anything but macOS. GPL code
 * anywhere else is still refused.
 */
export const RUNTIME_LICENSES = new Set(['GPL-2.0-only WITH Classpath-exception-2.0']);
export const RUNTIME_TOOLKITS = new Set(['documents']);

/** Licences accepted for font files only (.ttf, .otf, .ttc): never code. */
export const FONT_LICENSES = new Set(['OFL-1.1']);
const FONT_FILE = /\.(ttf|otf|ttc)$/i;

/**
 * Licences accepted only for a library inside a Java archive (toolkit.json's
 * "jar"), and only in a toolkit named in JAR_TOOLKITS: never for compiled
 * code, a program or a library of its own. CDDL-1.1 asks that the source of
 * what it covers be available to whoever gets the binary, and its text go
 * with it: both are shipped (the source in the source archive, the text in
 * licenses/jar/). The jar is Stirling Office Convert's, whose PDF/A part
 * uses JAXB, JavaBeans Activation and istack-commons.
 */
export const JAR_LICENSES = new Set(['CDDL-1.1']);
export const JAR_TOOLKITS = new Set(['documents']);

/** True when an SPDX expression is allowed: OR takes any allowed choice,
 *  AND needs every part, AND binds tighter than OR, and parentheses group.
 *  `relink`: in a toolkit that may hold RELINKABLE code; `runtime`: for a
 *  Java runtime as RUNTIME_LICENSES says; `fonts`: for font files only;
 *  `jar`: for a library in a Java archive as JAR_LICENSES says. (A boolean
 *  is `relink`, as before.) An expression that doesn't parse isn't. */
export function allowed(expression, context = {}) {
  const { relink = false, runtime = false, fonts = false, jar = false } =
    typeof context === 'boolean' ? { relink: context } : context;
  const known = (id) =>
    ALLOWED.has(id) ||
    (relink && RELINKABLE.has(id)) ||
    (runtime && RUNTIME_LICENSES.has(id)) ||
    (fonts && FONT_LICENSES.has(id)) ||
    (jar && JAR_LICENSES.has(id));
  const tokens = String(expression).match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  function any() {
    let ok = every();
    while (peek() === 'OR') {
      at++;
      ok = every() || ok;
    }
    return ok;
  }
  function every() {
    let ok = one();
    while (peek() === 'AND') {
      at++;
      ok = one() && ok;
    }
    return ok;
  }
  function one() {
    const token = tokens[at++];
    if (token === '(') {
      const ok = any();
      if (tokens[at++] !== ')') throw new Error('unbalanced');
      return ok;
    }
    if (!token || ['(', ')', 'AND', 'OR', 'WITH'].includes(token)) throw new Error('no licence');
    if (peek() === 'WITH') {
      at++;
      const exception = tokens[at++];
      if (!exception || ['(', ')', 'AND', 'OR', 'WITH'].includes(exception)) throw new Error('no exception');
      return known(`${token} WITH ${exception}`);
    }
    return known(token);
  }
  try {
    const ok = any();
    return at === tokens.length && ok;
  } catch {
    return false;
  }
}

/** What a toolkit.json licence entry may be allowed under, from what it
 *  says it is and which toolkit it is in. */
export function entryContext(toolkit, entry) {
  return {
    relink: mayRelink(toolkit),
    runtime:
      RUNTIME_TOOLKITS.has(toolkit.id) &&
      typeof entry.runtime === 'string' &&
      /^[a-z][a-z0-9-]*$/.test(entry.runtime) &&
      !entry.covers,
    fonts:
      Array.isArray(entry.fonts) &&
      entry.fonts.length > 0 &&
      entry.fonts.every((file) => FONT_FILE.test(file)) &&
      !entry.covers,
  };
}

/**
 * Checks what is inside a Java archive against toolkit.json's "jar":
 * every file in it must belong to a library listed there, whose licence is
 * allowed; every library's Maven description in the archive
 * (META-INF/maven/<group>/<artifact>/pom.properties) must be listed, at
 * its version; and every licence or notice file in it must be shipped by a
 * library. A library under a font licence may hold only fonts. Nothing in
 * a jar may be under the runtime's licence or a relinkable one: a jar is
 * linked into the program that loads it. JAR_LICENSES are allowed only in
 * the jar of a toolkit in JAR_TOOLKITS.
 *
 *   entries: every file name in the archive; poms: Map of
 *   "<group>:<artifact>" to the version its pom.properties says;
 *   toolkitId: the toolkit the jar is in.
 *   Returns { problems, owners: Map of file name to library }.
 */
export function jarProblems(spec, entries, poms, toolkitId = '') {
  const jarLicences = JAR_TOOLKITS.has(toolkitId);
  const problems = [];
  const libraries = spec.libraries.map((library) => ({
    library,
    take: (library.paths ?? []).filter((g) => !g.startsWith('!')).map(globToRegExp),
    leave: (library.paths ?? []).filter((g) => g.startsWith('!')).map((g) => globToRegExp(g.slice(1))),
    maven: new Map((library.maven ?? []).map((gav) => {
      const [group, artifact, version] = gav.split(':');
      return [`${group}:${artifact}`, version];
    })),
    texts: new Set(library.texts ?? []),
  }));
  for (const { library } of libraries) {
    const fonts = (library.paths ?? []).length > 0 && library.paths.every((p) => p.startsWith('!') || FONT_FILE.test(p));
    if (!allowed(library.license, { fonts, jar: jarLicences })) {
      problems.push(`${library.component}, in the jar: ${library.license} isn’t a licence Offlane allows there.`);
    }
    if (!library.source) problems.push(`${library.component}, in the jar: say where its licence was settled ("source").`);
  }
  // Each library's Maven description, at the version listed.
  for (const [ga, version] of poms) {
    const owner = libraries.find((l) => l.maven.has(ga));
    if (!owner) problems.push(`The jar holds ${ga} ${version}, which no library in toolkit.json lists.`);
    else if (owner.maven.get(ga) !== version) {
      problems.push(`The jar holds ${ga} ${version}, not the ${owner.maven.get(ga)} toolkit.json lists.`);
    }
  }
  for (const { library, maven } of libraries) {
    for (const ga of maven.keys()) {
      if (!poms.has(ga)) problems.push(`${library.component} lists ${ga}, which the jar doesn’t hold.`);
    }
  }
  const owners = new Map();
  const isNotice = (name) =>
    /(^|\/)[^/]*(licen[cs]e|notice|copying)[^/]*$/i.test(name) && !name.endsWith('.class') && !name.endsWith('.xsb');
  for (const name of entries) {
    if (name.endsWith('/')) continue;
    const maven = name.match(/^META-INF\/maven\/([^/]+)\/([^/]+)\/pom\.(properties|xml)$/);
    const owner =
      (maven && libraries.find((l) => l.maven.has(`${maven[1]}:${maven[2]}`))) ||
      libraries.find((l) => l.texts.has(name)) ||
      libraries.find(({ take, leave }) => take.some((p) => p.test(name)) && !leave.some((p) => p.test(name)));
    if (!owner) {
      problems.push(`${name}, in the jar, belongs to no library in toolkit.json.`);
      continue;
    }
    owners.set(name, owner.library);
    if (isNotice(name) && !owner.texts.has(name)) {
      problems.push(`${name}, in the jar, is a licence or notice that isn’t shipped: list it in a library’s "texts".`);
    }
  }
  const owning = new Set(owners.values());
  for (const { library, texts } of libraries) {
    if (!owning.has(library)) problems.push(`${library.component} is listed for the jar, but nothing in it is theirs.`);
    for (const text of texts) {
      if (!entries.includes(text)) problems.push(`${library.component}: ${text} isn’t in the jar.`);
    }
    if (texts.size === 0 && !(library.files ?? []).length) {
      problems.push(`${library.component}, in the jar: its licence’s text isn’t in the jar, so name it ("files").`);
    }
  }
  return { problems, owners };
}

/** The runtime's legal/ notices not listed in its entry's "reviewed", and
 *  those listed that it no longer has. */
export function runtimeProblems(entry, legalFiles) {
  const problems = [];
  const reviewed = new Set(entry.reviewed ?? []);
  for (const file of legalFiles) {
    if (!reviewed.has(file)) problems.push(`A notice in the Java runtime no one has reviewed: ${entry.runtime}/legal/${file}`);
  }
  for (const file of reviewed) {
    if (!legalFiles.includes(file)) problems.push(`${entry.runtime}/legal/${file} is listed but the runtime doesn’t have it.`);
  }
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

/** Every file under `dir`, relative to it. */
const listFiles = (dir) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => lstatSync(path.join(dir, f)).isFile() || lstatSync(path.join(dir, f)).isSymbolicLink());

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
          : name.startsWith('STAGE/')
            ? path.join(stage, name.slice('STAGE/'.length))
            : path.join(sources, name);

  const problems = [];
  for (const entry of toolkit.licenses) {
    // A notices file as a project ships it (its own list of the code it
    // took from others), copied whole: its parts are each checked above.
    if (entry.notices) continue;
    if (!allowed(entry.license, entryContext(toolkit, entry))) {
      problems.push(`${entry.component}: ${entry.license} isn’t a licence Offlane allows.`);
    }
  }

  // Fonts: each listed is there, and each font staged is listed.
  const fontFiles = new Set(toolkit.licenses.flatMap((entry) => entry.fonts ?? []));
  for (const file of fontFiles) {
    if (!existsSync(path.join(stage, file))) problems.push(`${file} is listed as a font but wasn’t staged.`);
  }
  for (const file of listFiles(stage)) {
    if (FONT_FILE.test(file) && !fontFiles.has(file)) problems.push(`${file} is a font no licence lists.`);
  }

  // A Java runtime: a program of its own, every notice in it reviewed, and
  // nothing outside its folder linked to it.
  for (const entry of toolkit.licenses.filter((e) => e.runtime)) {
    if (!entryContext(toolkit, entry).runtime) {
      problems.push(`${entry.component}: a Java runtime is allowed only in its own folder, in ${[...RUNTIME_TOOLKITS].join(', ')}.`);
      continue;
    }
    const legal = path.join(stage, entry.runtime, 'legal');
    const legalFiles = existsSync(legal)
      ? listFiles(legal).filter((file) => !lstatSync(path.join(legal, file)).isSymbolicLink())
      : [];
    if (legalFiles.length === 0) problems.push(`${entry.runtime}/legal is missing: the runtime’s notices must ship with it.`);
    problems.push(...runtimeProblems(entry, legalFiles));
    if (process.platform === 'darwin') {
      for (const file of machO(stage)) {
        if (file.startsWith(path.join(stage, entry.runtime) + '/')) continue;
        for (const line of read('otool', ['-L', file]).split('\n').slice(1)) {
          const lib = line.trim().split(' ')[0];
          if (lib && !/^(\/usr\/lib\/|\/System\/Library\/)/.test(lib)) {
            problems.push(`${path.relative(stage, file)} links to ${lib}: nothing may be linked to the Java runtime.`);
          }
        }
      }
    }
  }

  // A Java archive: every library in it known and allowed.
  let jar = null;
  if (toolkit.jar) {
    const file = path.join(stage, toolkit.jar.file);
    const entries = read('unzip', ['-Z1', file], { maxBuffer: 1 << 28 }).split('\n').filter(Boolean);
    const poms = new Map();
    for (const name of entries.filter((n) => /^META-INF\/maven\/[^/]+\/[^/]+\/pom\.properties$/.test(n))) {
      const text = read('unzip', ['-p', file, name]);
      const value = (key) => text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1].trim();
      poms.set(`${value('groupId')}:${value('artifactId')}`, value('version'));
    }
    const result = jarProblems(toolkit.jar, entries, poms, toolkit.id);
    problems.push(...result.problems);
    jar = { file, entries, owners: result.owners };
  }

  // 1. Every compiled file covered.
  const deps = depsFiles(readFileSync(path.join(build, 'deps.txt'), 'utf8'));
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
    let text = readFileSync(located(entry.file), 'utf8');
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
  // The libraries in a Java archive: their texts, from the archive itself
  // or as toolkit.json names them.
  if (jar) {
    await fs.mkdir(path.join(out, 'jar'), { recursive: true });
    for (const library of toolkit.jar.libraries) {
      const names = [];
      for (const text of library.texts ?? []) {
        const name = `jar/${slug(library.component)}--${slug(text)}.txt`;
        await fs.writeFile(
          path.join(out, name),
          `${library.component}\n${library.url}\n(${text}, in ${toolkit.jar.file})\n\n${read('unzip', ['-p', jar.file, text]).trim()}\n`,
        );
        names.push(name);
      }
      for (const file of library.files ?? []) {
        const name = `jar/${slug(library.component)}--${slug(path.basename(file))}.txt`;
        await fs.writeFile(
          path.join(out, name),
          `${library.component}\n${library.url}\n\n${readFileSync(located(file), 'utf8').trim()}\n`,
        );
        names.push(name);
      }
      rows.push(`| ${library.component} (in ${toolkit.jar.file}) | ${library.license} | ${library.url} | ${names.join(', ')} |`);
    }
  }
  if (toolkit.relink) {
    await fs.copyFile(path.join(ROOT, toolkit.relink), path.join(out, 'REBUILDING.txt'));
  }
  // Every copyright line in the compiled code, as it is written there: a
  // binary carries its holders' notices, whatever the licence asks.
  const holders = [...seen.keys()]
    .filter((line) => /^(\(c\)|copyright\b|spdx-filecopyrighttext)/i.test(line))
    .sort();
  await fs.writeFile(
    path.join(out, 'NOTICES.txt'),
    `Copyright notices in the source files compiled into ${toolkit.name} ${toolkit.version}.\n\n${holders.join('\n')}\n`,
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
    `${toolkit.licenses.length} licences, ${compiled.length} compiled files covered` +
      (jar ? `, ${jar.entries.length} files in ${toolkit.jar.file} from ${toolkit.jar.libraries.length} libraries.` : '.'),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
