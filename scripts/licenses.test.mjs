// SPDX-License-Identifier: GPL-3.0-or-later
// Tests what licenses.mjs allows and refuses.
//
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ROOT } from './lib.mjs';
import { allowed, entryContext, jarProblems, runtimeProblems } from './licenses.mjs';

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
