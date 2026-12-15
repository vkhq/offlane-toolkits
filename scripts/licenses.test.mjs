// SPDX-License-Identifier: GPL-3.0-or-later
// Tests what licenses.mjs allows and refuses.
//
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ROOT, readToolkit } from './lib.mjs';
import {
  ALLOWED,
  NONE_STATED,
  PANDOC,
  RELINKABLE,
  allowed,
  definitionNotices,
  definitionProblems,
  entryContext,
  hashedUnits,
  isPandoc,
  jarProblems,
  licenseIds,
  licenseProblems,
  removedProblems,
  runtimeProblems,
  unitProblems,
} from './licenses.mjs';

const RUNTIME = 'GPL-2.0-only WITH Classpath-exception-2.0';
const toolkits = readdirSync(path.join(ROOT, 'toolkits')).map((id) =>
  JSON.parse(readFileSync(path.join(ROOT, 'toolkits', id, 'toolkit.json'), 'utf8')),
);
const documents = toolkits.find((t) => t.id === 'documents');
const runtimeEntry = documents.licenses.find((e) => e.runtime);

test('GPL code is refused, whatever the toolkit', () => {
  for (const id of ['GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'AGPL-3.0-only', 'CDDL-1.1']) {
    assert.equal(allowed(id), false, id);
    assert.equal(allowed(id, { relink: true, runtime: true, fonts: true }), false, id);
  }
  assert.equal(allowed(`MIT AND ${RUNTIME}`), false);
  assert.equal(allowed('CDDL-1.1 OR GPL-2.0-only WITH Classpath-exception-2.0'), false);
  // A jar's library in the documents toolkit may be CDDL, never GPL.
  for (const id of ['GPL-2.0-only', 'GPL-3.0-or-later', 'AGPL-3.0-only', 'LGPL-2.1-only', RUNTIME]) {
    assert.equal(allowed(id, { jar: true }), false, id);
  }
});

test('licence expressions: AND binds tighter than OR, parentheses group', () => {
  assert.equal(allowed('GPL-3.0-only AND (MIT OR Apache-2.0)'), false);
  assert.equal(allowed('(MIT OR Apache-2.0) AND GPL-3.0-only'), false);
  assert.equal(allowed('GPL-3.0-only AND MIT OR Apache-2.0'), true);
  assert.equal(allowed('GPL-3.0-or-later OR MPL-2.0'), true);
  assert.equal(allowed('(GPL-3.0-or-later OR MPL-2.0) AND BSD-3-Clause'), true);
  assert.equal(allowed('(GPL-3.0-or-later OR LGPL-2.1-only) AND BSD-3-Clause'), false);
  assert.equal(allowed('Apache-2.0 WITH LLVM-exception'), true);
  assert.equal(allowed('MIT WITH Classpath-exception-2.0'), false);
  for (const broken of ['', 'MIT AND', '(MIT', 'MIT)', 'OR MIT', 'MIT MIT', 'MIT WITH']) {
    assert.equal(allowed(broken), false, JSON.stringify(broken));
  }
});

test('CDDL only for a library in the documents toolkit’s jar', () => {
  const cddl = 'CDDL-1.1 OR GPL-2.0-only WITH Classpath-exception-2.0';
  assert.equal(allowed(cddl, { jar: true }), true);
  assert.equal(allowed(cddl, { relink: true, fonts: true }), false);
  assert.equal(allowed('CDDL-1.1', { relink: true, runtime: true, fonts: true }), false);
  assert.equal(allowed('CDDL-1.0', { jar: true }), false);
  // In documents' jar: allowed. In any other toolkit's jar: refused.
  assert.deepEqual(jarProblems({ libraries: [lib({ license: cddl })] }, entries, poms, 'documents').problems, []);
  for (const other of toolkits.filter((t) => t.id !== 'documents')) {
    const { problems } = jarProblems({ libraries: [lib({ license: cddl })] }, entries, poms, other.id);
    assert.ok(problems.some((p) => p.includes('isn’t a licence Offlane allows')), other.id);
  }
  // As a licence of the documents toolkit itself, outside the jar: refused.
  const entry = { component: 'some library', license: 'CDDL-1.1', covers: ['x/**'] };
  assert.equal(allowed(entry.license, entryContext(documents, entry)), false);
});

test('the Java runtime’s licence is allowed only for a runtime', () => {
  assert.equal(allowed(RUNTIME), false);
  assert.equal(allowed(RUNTIME, true), false);
  assert.equal(allowed(RUNTIME, { relink: true }), false);
  assert.equal(allowed(RUNTIME, { fonts: true }), false);
  assert.equal(allowed(RUNTIME, { runtime: true }), true);
});

test('a runtime only in the documents toolkit, in its own folder, compiled into nothing', () => {
  assert.equal(entryContext(documents, runtimeEntry).runtime, true);
  // Another toolkit, the same entry: refused.
  for (const other of toolkits.filter((t) => t.id !== 'documents')) {
    assert.equal(entryContext({ ...documents, id: other.id }, runtimeEntry).runtime, false, other.id);
  }
  // Covering compiled files means it is linked into something: refused.
  assert.equal(entryContext(documents, { ...runtimeEntry, covers: ['jdk/**'] }).runtime, false);
  // No folder of its own: refused.
  assert.equal(entryContext(documents, { ...runtimeEntry, runtime: undefined }).runtime, false);
  assert.equal(entryContext(documents, { ...runtimeEntry, runtime: '../bin' }).runtime, false);
  // A library that isn't marked as the runtime, in the same toolkit: refused.
  const library = { component: 'some library', license: RUNTIME, covers: ['x/**'] };
  assert.equal(allowed(library.license, entryContext(documents, library)), false);
});

test('a font licence only for fonts', () => {
  assert.equal(allowed('OFL-1.1'), false);
  const fonts = { license: 'OFL-1.1', fonts: ['fonts/A.ttf', 'fonts/B.otf'] };
  assert.equal(allowed(fonts.license, entryContext(documents, fonts)), true);
  for (const entry of [
    { license: 'OFL-1.1', fonts: ['fonts/A.ttf', 'bin/tool'] },
    { license: 'OFL-1.1', fonts: [] },
    { license: 'OFL-1.1', fonts: ['fonts/A.ttf'], covers: ['src/**'] },
    { license: 'OFL-1.1', covers: ['src/**'] },
  ]) {
    assert.equal(allowed(entry.license, entryContext(documents, entry)), false, JSON.stringify(entry));
  }
});

test('every toolkit’s licences pass, and the runtime’s only in documents', () => {
  for (const toolkit of toolkits) {
    for (const entry of toolkit.licenses.filter((e) => !e.notices)) {
      assert.equal(allowed(entry.license, entryContext(toolkit, entry)), true, `${toolkit.id}: ${entry.component}`);
    }
  }
  const moved = { ...documents, id: 'raw' };
  assert.equal(allowed(runtimeEntry.license, entryContext(moved, runtimeEntry)), false);
});

const lib = (over = {}) => ({
  component: 'Example',
  license: 'MIT',
  url: 'https://example.org',
  source: 'its LICENSE',
  paths: ['org/example/**'],
  maven: ['org.example:example:1.0'],
  texts: ['META-INF/LICENSE'],
  ...over,
});
const entries = ['META-INF/LICENSE', 'META-INF/maven/org.example/example/pom.properties', 'org/example/A.class'];
const poms = new Map([['org.example:example', '1.0']]);

test('a jar of known, allowed libraries passes', () => {
  assert.deepEqual(jarProblems({ libraries: [lib()] }, entries, poms).problems, []);
});

test('a GPL library in a jar is refused, the runtime’s licence too', () => {
  for (const license of ['GPL-2.0-only', 'GPL-3.0-or-later', RUNTIME, 'LGPL-2.1-only', 'OFL-1.1', 'CC-BY-NC-4.0', 'LicenseRef-Unknown']) {
    for (const toolkit of ['documents', 'raw']) {
      const { problems } = jarProblems({ libraries: [lib({ license })] }, entries, poms, toolkit);
      assert.ok(problems.some((p) => p.includes('isn’t a licence Offlane allows')), `${license} in ${toolkit}`);
    }
  }
  // CDDL is refused outside the documents toolkit's jar.
  const { problems } = jarProblems({ libraries: [lib({ license: 'CDDL-1.1' })] }, entries, poms);
  assert.ok(problems.some((p) => p.includes('isn’t a licence Offlane allows')));
});

test('a jar’s fonts may be under a font licence, its code may not', () => {
  const font = lib({ component: 'A font', license: 'OFL-1.1', paths: ['fonts/*.ttf'], maven: [], texts: [], files: ['x'] });
  const withFont = [...entries, 'fonts/A.ttf'];
  assert.deepEqual(jarProblems({ libraries: [lib(), font] }, withFont, poms).problems, []);
  const code = { ...font, paths: ['fonts/**'] };
  assert.ok(jarProblems({ libraries: [lib(), code] }, withFont, poms).problems.length > 0);
});

test('anything in a jar no library claims is refused', () => {
  const { problems } = jarProblems({ libraries: [lib()] }, [...entries, 'com/unknown/B.class'], poms);
  assert.ok(problems.some((p) => p.startsWith('com/unknown/B.class')));
});

test('a library’s Maven description must be listed, at its version', () => {
  const more = [...entries, 'META-INF/maven/org.other/other/pom.properties'];
  let { problems } = jarProblems({ libraries: [lib()] }, more, new Map([...poms, ['org.other:other', '2.0']]));
  assert.ok(problems.some((p) => p.includes('org.other:other 2.0, which no library')));
  ({ problems } = jarProblems({ libraries: [lib()] }, entries, new Map([['org.example:example', '1.1']])));
  assert.ok(problems.some((p) => p.includes('not the 1.0')));
});

test('a licence or notice in a jar must be shipped', () => {
  const { problems } = jarProblems({ libraries: [lib()] }, [...entries, 'org/example/NOTICE.txt'], poms);
  assert.ok(problems.some((p) => p.startsWith('org/example/NOTICE.txt')));
});

test('a library must say where its licence was settled, and have its text', () => {
  let { problems } = jarProblems({ libraries: [lib({ source: undefined })] }, entries, poms);
  assert.ok(problems.some((p) => p.includes('"source"')));
  ({ problems } = jarProblems({ libraries: [lib({ texts: [] })] }, entries, poms));
  assert.ok(problems.some((p) => p.includes('"files"')));
});

test('a library listed for a jar must have something in it', () => {
  const ghost = lib({ component: 'Ghost', paths: ['org/ghost/**'], maven: [], texts: [], files: ['x'] });
  const { problems } = jarProblems({ libraries: [lib(), ghost] }, entries, poms);
  assert.ok(problems.some((p) => p.startsWith('Ghost is listed')));
});

test('a notice in the runtime no one reviewed stops the build', () => {
  const files = [...runtimeEntry.reviewed, 'java.desktop/newlib.md'];
  assert.deepEqual(runtimeProblems(runtimeEntry, runtimeEntry.reviewed), []);
  assert.equal(runtimeProblems(runtimeEntry, files).length, 1);
});

test('every library in the documents jar is allowed there, and only there', () => {
  for (const library of documents.jar.libraries) {
    const fonts = library.paths?.every((p) => /\.ttf$/.test(p));
    assert.equal(allowed(library.license, { fonts, jar: true }), true, library.component);
  }
  const cddl = documents.jar.libraries.filter((l) => l.license.includes('CDDL'));
  assert.ok(cddl.length > 0);
  for (const library of cddl) assert.equal(allowed(library.license, {}), false, library.component);
});

// pandoc: its narrow GPL exception, what it holds, and its syntax definitions.

const pandoc = readToolkit('pandoc');
const copy = (toolkit) => structuredClone(toolkit);
const gpl = (license = 'GPL-2.0-or-later') => ({
  component: 'some library',
  license,
  url: 'https://example.org',
  file: 'LICENSE',
});
const others = readdirSync(path.join(ROOT, 'toolkits')).filter((id) => id !== 'pandoc');

test('every toolkit, as it is, has only licences it may have', () => {
  for (const id of readdirSync(path.join(ROOT, 'toolkits'))) {
    assert.deepEqual(licenseProblems(readToolkit(id)), [], id);
  }
});

test('GPL code, of any version, is refused outside the pandoc toolkit', () => {
  for (const expression of [
    'GPL-1.0-or-later',
    'GPL-2.0-or-later',
    'GPL-2.0-only',
    'GPL-3.0-or-later',
    'GPL-3.0-only',
    'AGPL-3.0-only',
  ]) {
    assert.equal(allowed(expression), false, expression);
    // Not even where LGPL code may be, in a program of its own.
    assert.equal(allowed(expression, true), false, expression);
    for (const id of others) {
      const toolkit = readToolkit(id);
      toolkit.licenses.push(gpl(expression));
      assert.equal(licenseProblems(toolkit).length, 1, `${id}: ${expression}`);
    }
  }
});

test('a GPL library is refused, even beside pandoc or named pandoc', () => {
  // Linked into something: a library beside the program.
  const library = copy(pandoc);
  library.files.push('lib/libpandoc.dylib');
  // Not the Haskell program built with cabal (built some other way).
  const built = copy(pandoc);
  delete built.cabal;
  // A Mac build rather than the one WebAssembly program.
  const mac = copy(pandoc);
  mac.targets = ['mac-arm64'];
  // A program to relink, which is the LGPL's rule, not this one.
  const relink = copy(pandoc);
  relink.relink = 'toolkits/pandoc/REBUILDING.txt';
  // The same thing under another toolkit's name.
  const other = copy(pandoc);
  other.id = 'documents';
  for (const toolkit of [library, built, mac, relink, other]) {
    assert.equal(isPandoc(toolkit), false);
    for (const license of ['GPL-2.0-or-later', 'GPL-3.0-or-later']) {
      assert.ok(licenseProblems(toolkit).some((p) => p.includes(license)), license);
    }
  }
});

test("pandoc's program may be GPL-2.0-or-later or GPL-3.0-or-later, and no other GPL", () => {
  assert.equal(isPandoc(pandoc), true);
  for (const expression of [
    'GPL-2.0-or-later',
    'GPL-3.0-or-later',
    'LGPL-3.0-or-later OR GPL-2.0-or-later',
  ]) {
    assert.equal(allowed(expression, { pandoc: true }), true, expression);
  }
  // Each a licence that GPL-3.0-or-later can't hold, or not a GPL at all.
  for (const expression of [
    'GPL-2.0-only',
    'GPL-3.0-only',
    'GPL-2.0-or-later AND GPL-3.0-only',
    'SSPL-1.0',
  ]) {
    assert.equal(allowed(expression, { pandoc: true }), false, expression);
    const toolkit = copy(pandoc);
    toolkit.licenses.push(gpl(expression));
    assert.equal(licenseProblems(toolkit).length, 1, expression);
  }
});

test('AGPL is refused everywhere, pandoc too', () => {
  for (const expression of ['AGPL-1.0-only', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'AGPL-3.0-or-later AND MIT']) {
    for (const relink of [false, true]) {
      for (const inPandoc of [false, true]) {
        assert.equal(allowed(expression, { relink, pandoc: inPandoc }), false, expression);
      }
    }
    const toolkit = copy(pandoc);
    toolkit.licenses.push(gpl(expression));
    assert.equal(licenseProblems(toolkit).length, 1, expression);
  }
});

test('the licences of what is inside pandoc are allowed there only', () => {
  for (const expression of [
    'GPL-1.0-or-later',
    'LGPL-2.0-only',
    'LGPL-2.0-or-later',
    'LGPL-2.1-only',
    'LGPL-2.1-or-later',
    'LGPL-3.0-only',
    'LGPL-3.0-or-later',
    'ISC',
    'WTFPL',
    'CC-BY-SA-3.0',
    'Unicode-3.0',
  ]) {
    assert.equal(allowed(expression, { pandoc: true }), true, expression);
    assert.equal(allowed(expression), false, expression);
    // The LGPL 2.1 is also allowed in a program to relink: its own rule.
    if (!RELINKABLE.has(expression)) assert.equal(allowed(expression, true), false, expression);
  }
});

test('the pandoc exception names exactly the licences pandoc holds beyond the general list', () => {
  const list = JSON.parse(readFileSync(path.join(ROOT, pandoc.cabal.definitions), 'utf8'));
  // Each licence an expression names, "X WITH Y" as one.
  const terms = (expression) =>
    licenseIds(expression.replace(/(\S+) WITH (\S+)/g, '$1+WITH+$2')).map((id) => id.replace('+WITH+', ' WITH '));
  const held = new Set([
    ...pandoc.licenses.flatMap((e) => terms(e.license)),
    ...list.definitions.flatMap((d) => terms(d.license)),
  ]);
  held.delete(NONE_STATED);
  const beyond = [...held].filter((id) => !ALLOWED.has(id)).sort();
  // Nothing it holds goes unnamed, and nothing named is unused.
  assert.deepEqual(beyond, [...PANDOC].sort());
});

test('pandoc.wasm is passed on under GPL-3.0-or-later because of J, and that is said', () => {
  const list = JSON.parse(readFileSync(path.join(ROOT, pandoc.cabal.definitions), 'utf8'));
  const gpl3 = (expression) => licenseIds(expression).includes('GPL-3.0-or-later');
  // The one part under GPL-3.0-or-later is J's syntax definition.
  assert.deepEqual(list.definitions.filter((d) => gpl3(d.license)).map((d) => d.file), ['j.xml']);
  // Its licence's text is shipped for it, and the only other entry under
  // GPL-3.0-or-later is the program as a whole: no package is.
  const entries = pandoc.licenses.filter((e) => gpl3(e.license));
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1].definitions, ['GPL-3.0-or-later']);
  assert.equal(entries[0].parts, undefined);
  assert.equal(entries[0].definitions, undefined);
  // The licence list's first line says the program as a whole is passed on
  // under it, and why; so do the notes and the README.
  const whole = pandoc.licenses[0];
  assert.equal(whole.license, 'GPL-3.0-or-later');
  assert.match(whole.component, /^pandoc\.wasm, as a whole: .*GPL-3\.0-or-later syntax definition it holds \(J\)/);
  assert.ok(pandoc.notes.some((n) => /pandoc\.wasm, is passed on under the GNU GPL, version 3 or later, because .*J's, is GPL-3\.0-or-later/.test(n)));
  assert.match(readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /pandoc\.wasm is passed on under GPL-3\.0-or-later because of J/);
});

test('the 23 syntax definitions in pandoc that state no licence are each marked so', () => {
  const list = JSON.parse(readFileSync(path.join(ROOT, pandoc.cabal.definitions), 'utf8'));
  const none = list.definitions.filter((d) => licenseIds(d.license).includes(NONE_STATED)).map((d) => d.file);
  assert.deepEqual(none, [
    'ada.xml', 'c.xml', 'coldfusion.xml', 'cs.xml', 'debiancontrol.xml', 'desktop.xml', 'diff.xml', 'dot.xml',
    'gd-script.xml', 'idl.xml', 'lua.xml', 'matlab.xml', 'noweb.xml', 'objectivec.xml', 'objectivecpp.xml',
    'opencl.xml', 'pascal.xml', 'php.xml', 'postscript.xml', 'rest.xml', 'sci.xml', 'sgml.xml', 'vhdl.xml',
  ]);
  for (const d of list.definitions.filter((x) => none.includes(x.file))) assert.ok(d.why, d.file);
});

test('everything inside pandoc is accounted for', () => {
  const units = pandoc.cabal.units;
  // A program naming only listed packages passes.
  const named = Buffer.from(`\0aeson-2.3.2.0-${'a'.repeat(64)}\0texmath-0.13.3.5-${'b'.repeat(64)}\0`);
  assert.deepEqual(hashedUnits(named), ['aeson-2.3.2.0', 'texmath-0.13.3.5']);
  assert.deepEqual(unitProblems(pandoc, named), []);
  // A package the list leaves out, found in the program, stops it.
  const unknown = Buffer.from(`\0readline-8.2-${'c'.repeat(64)}\0`);
  assert.equal(unitProblems(pandoc, unknown).length, 1);
  // A package with no licence stops it.
  const uncovered = copy(pandoc);
  uncovered.licenses = uncovered.licenses.filter((e) => !(e.parts ?? []).includes('texmath'));
  assert.ok(unitProblems(uncovered, named).some((p) => p.startsWith('texmath ')));
  // So does a licence for a package that isn't there.
  const stale = copy(pandoc);
  stale.cabal.units = units.filter((u) => !u.startsWith('erf-'));
  assert.ok(unitProblems(stale, named).some((p) => p.startsWith('erf ')));
});

test("every syntax definition in pandoc is listed under an allowed licence, with its text", () => {
  const list = JSON.parse(readFileSync(path.join(ROOT, pandoc.cabal.definitions), 'utf8'));
  assert.equal(list.definitions.length, 183);
  const shipped = new Set(pandoc.licenses.flatMap((e) => e.definitions ?? []));
  for (const d of list.definitions) {
    assert.equal(allowed(d.license, { pandoc: true, noneStated: true }), true, d.file);
    for (const id of licenseIds(d.license).filter((id) => id !== NONE_STATED)) {
      assert.ok(shipped.has(id), `${d.file}: ${id}`);
    }
    // One that states no licence says why it is passed on as listed.
    if (!d.stated) assert.ok(d.why, d.file);
  }
});

test('a syntax definition that changes, or is new, stops the build until it is read', () => {
  const xml = (license, comment = '') =>
    `<?xml version="1.0"?>\n<!-- ${comment} -->\n<language name="X" license="${license}" author="A">\n</language>\n`;
  const notices = (text) => definitionNotices(text).notices;
  const mit = xml('MIT', 'Copyright 2020 A');
  const gpl3 = xml('GPLv3+', 'Copyright 2021 B');
  const list = {
    dir: 'xml',
    definitions: [
      { file: 'a.xml', stated: 'MIT', license: 'MIT', from: 'x', notices: notices(mit) },
      { file: 'b.xml', stated: 'GPLv3+', license: 'GPL-3.0-or-later', from: 'x', notices: notices(gpl3) },
    ],
  };
  const toolkit = copy(pandoc);
  toolkit.licenses = [
    { component: 'MIT', license: 'MIT', url: 'x', file: 'x', definitions: ['MIT'] },
    { component: 'GPL 3', license: 'GPL-3.0-or-later', url: 'x', file: 'x', definitions: ['GPL-3.0-or-later'] },
  ];
  const texts = new Map([['a.xml', mit], ['b.xml', gpl3]]);
  assert.deepEqual(definitionProblems(toolkit, list, texts), []);

  const problems = (change) => {
    const t = copy(toolkit);
    const l = copy(list);
    const x = new Map(texts);
    change(t, l, x);
    return definitionProblems(t, l, x);
  };
  // A new definition.
  assert.equal(problems((t, l, x) => x.set('c.xml', mit)).length, 1);
  // One gone (and with it, the only use of its licence's text).
  assert.ok(problems((t, l, x) => x.delete('b.xml')).some((p) => p.startsWith('b.xml is in')));
  // One that now states another licence.
  assert.equal(problems((t, l, x) => x.set('a.xml', xml('GPL', 'Copyright 2020 A'))).length, 1);
  // A new notice in one.
  assert.equal(problems((t, l, x) => x.set('a.xml', mit.replace('-->', 'Copyright 2024 C -->'))).length, 1);
  // A licence with no text shipped for it.
  assert.ok(problems((t) => t.licenses.pop()).some((p) => p.includes('no licence text')));
  // AGPL, even in pandoc.
  assert.ok(problems((t, l) => { l.definitions[1].license = 'AGPL-3.0-or-later'; }).some((p) => p.includes('AGPL')));
  // GPL in any other toolkit.
  assert.ok(problems((t) => { t.id = 'documents'; }).some((p) => p.includes('GPL-3.0-or-later isn’t')));
});

test('a definition’s licence is read from its <language> tag, not from one quoted in a comment', () => {
  const text = '<?xml version="1.0"?>\n<!--\n- <language>\n-->\n<language name="X" license="MIT" author="A">\n</language>\n';
  const read = definitionNotices(text);
  assert.equal(read.stated, 'MIT');
  assert.equal(read.name, 'X');
  assert.equal(read.author, 'A');
});

test('a syntax definition with no licence stated anywhere is accepted in pandoc only', () => {
  const text = '<?xml version="1.0"?>\n<language name="X">\n</language>\n';
  const texts = new Map([['a.xml', text]]);
  const list = {
    dir: 'xml',
    definitions: [
      { file: 'a.xml', stated: null, license: NONE_STATED, from: 'x', why: 'Looked for in x.', notices: [] },
    ],
  };
  const real = JSON.parse(readFileSync(path.join(ROOT, pandoc.cabal.definitions), 'utf8'));
  assert.equal(real.definitions.filter((d) => d.license === NONE_STATED).length, 22);
  // pandoc, with no licence texts for definitions, which this list needs none of.
  const bare = copy(pandoc);
  bare.licenses = bare.licenses.filter((e) => !e.definitions);
  // In pandoc, listed as such and saying where it was looked for.
  assert.deepEqual(definitionProblems(bare, list, texts), []);
  // Not without saying where it was looked for.
  const unexplained = copy(list);
  delete unexplained.definitions[0].why;
  assert.equal(definitionProblems(bare, unexplained, texts).length, 1);
  // In every other toolkit, refused.
  for (const id of others) {
    const toolkit = readToolkit(id);
    assert.ok(definitionProblems(toolkit, list, texts).some((p) => p.includes('only pandoc')), id);
  }
  // Nor beside a library, or under pandoc's name elsewhere.
  for (const change of [(t) => t.files.push('lib/libpandoc.dylib'), (t) => { t.id = 'documents'; }]) {
    const toolkit = copy(bare);
    change(toolkit);
    assert.ok(definitionProblems(toolkit, list, texts).some((p) => p.includes('only pandoc')));
  }
  // Never as a licence in toolkit.json, pandoc's included.
  assert.equal(allowed(NONE_STATED, { pandoc: true }), false);
  assert.equal(allowed(NONE_STATED, { relink: true, noneStated: true }), false);
  const marked = copy(pandoc);
  marked.licenses.push(gpl(NONE_STATED));
  assert.equal(licenseProblems(marked).length, 1);
});

test('the GNU FDL is refused everywhere, pandoc too, now that no syntax definition there is under it', () => {
  for (const expression of ['GFDL-1.1-or-later', 'GFDL-1.3-only', 'GFDL-1.3-or-later']) {
    assert.equal(allowed(expression), false, expression);
    assert.equal(allowed(expression, { pandoc: true, noneStated: true }), false, expression);
    const toolkit = copy(pandoc);
    toolkit.licenses.push(gpl(expression));
    assert.equal(licenseProblems(toolkit).length, 1, expression);
  }
});

test('the 12 syntax definitions taken out of pandoc are listed, and none is left in it', () => {
  const removed = pandoc.cabal.removed;
  assert.deepEqual(removed.map((d) => d.name).sort(), [
    'Eiffel', 'JavaScript', 'Jira', 'Makefile', 'MediaWiki', 'Pike', 'Python', 'R Script',
    'SQL (MySQL)', 'SQL (PostgreSQL)', 'SystemVerilog', 'Verilog',
  ]);
  const list = JSON.parse(readFileSync(path.join(ROOT, pandoc.cabal.definitions), 'utf8'));
  for (const d of removed) {
    assert.ok(d.why, d.file);
    assert.ok(!list.definitions.some((l) => l.file === d.file), `${d.file} is still listed`);
  }
  // How skylighting puts a definition into the program: each text after
  // its length.
  const counted = (text) => Buffer.concat([Buffer.from([text.length]), Buffer.from(text)]);
  const clean = Buffer.concat([Buffer.from('\0'), counted('Haskell'), counted('haskell.xml'), Buffer.from('JavaScript Python')]);
  assert.deepEqual(removedProblems(pandoc, clean), []);
  // A program that still holds one stops the check: by its file…
  for (const file of ['systemverilog.xml', 'python.xml', 'r.xml', 'sql-postgresql.xml']) {
    const left = Buffer.concat([clean, counted(file)]);
    assert.equal(removedProblems(pandoc, left).length, 1, file);
  }
  // …or by its name, where nothing else in pandoc uses that name.
  const postgres = removed.find((d) => d.name === 'SQL (PostgreSQL)');
  assert.equal(postgres.nameElsewhere, undefined);
  for (const left of [Buffer.from(' SQL (PostgreSQL) '), counted('SQL (PostgreSQL)')]) {
    assert.equal(removedProblems(pandoc, Buffer.concat([clean, left])).length, 1);
  }
  // A name that a definition left in uses only lets the name through, and
  // only with a reason: SystemVerilog is still found by its file.
  assert.ok(removed.find((d) => d.name === 'SystemVerilog').nameElsewhere);
  assert.deepEqual(removedProblems(pandoc, Buffer.concat([clean, counted('SystemVerilog')])), []);
  assert.equal(removedProblems(pandoc, Buffer.concat([clean, counted('systemverilog.xml')])).length, 1);
  // An entry that doesn't say why, or names nothing, stops it too.
  const vague = copy(pandoc);
  delete vague.cabal.removed[0].why;
  assert.equal(removedProblems(vague, clean).length, 1);
});
