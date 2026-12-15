// SPDX-License-Identifier: GPL-3.0-or-later
// What scripts/licenses.mjs allows, and above all what it refuses:
//
//   node --test scripts/licenses.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ROOT, readToolkit } from './lib.mjs';
import {
  NONE_STATED,
  RELINKABLE,
  allowed,
  copiedProblems,
  definitionNotices,
  definitionProblems,
  hashedUnits,
  isPandoc,
  licenseIds,
  licenseProblems,
} from './licenses.mjs';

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
  // Built here, not pandoc's own program copied unchanged.
  const built = copy(pandoc);
  delete built.copied;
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
    assert.equal(allowed(expression, false, true), true, expression);
  }
  // Each a licence that GPL-3.0-or-later can't hold, or not a GPL at all.
  for (const expression of [
    'GPL-2.0-only',
    'GPL-3.0-only',
    'GPL-2.0-or-later AND GPL-3.0-only',
    'SSPL-1.0',
  ]) {
    assert.equal(allowed(expression, false, true), false, expression);
    const toolkit = copy(pandoc);
    toolkit.licenses.push(gpl(expression));
    assert.equal(licenseProblems(toolkit).length, 1, expression);
  }
});

test('AGPL is refused everywhere, pandoc too', () => {
  for (const expression of ['AGPL-1.0-only', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'AGPL-3.0-or-later AND MIT']) {
    for (const relink of [false, true]) {
      for (const inPandoc of [false, true]) {
        assert.equal(allowed(expression, relink, inPandoc), false, expression);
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
    'GFDL-1.1-or-later',
    'ISC',
    'WTFPL',
    'CC-BY-SA-3.0',
    'Unicode-3.0',
  ]) {
    assert.equal(allowed(expression, false, true), true, expression);
    assert.equal(allowed(expression), false, expression);
    // The LGPL 2.1 is also allowed in a program to relink: its own rule.
    if (!RELINKABLE.has(expression)) assert.equal(allowed(expression, true), false, expression);
  }
});

test('everything inside pandoc is accounted for', () => {
  const units = pandoc.copied.units;
  // A program naming only listed packages passes.
  const named = Buffer.from(`\0aeson-2.3.2.0-${'a'.repeat(64)}\0texmath-0.13.3.5-${'b'.repeat(64)}\0`);
  assert.deepEqual(hashedUnits(named), ['aeson-2.3.2.0', 'texmath-0.13.3.5']);
  assert.deepEqual(copiedProblems(pandoc, named), []);
  // A package the list leaves out, found in the program, stops it.
  const unknown = Buffer.from(`\0readline-8.2-${'c'.repeat(64)}\0`);
  assert.equal(copiedProblems(pandoc, unknown).length, 1);
  // A package with no licence stops it.
  const uncovered = copy(pandoc);
  uncovered.licenses = uncovered.licenses.filter((e) => !(e.parts ?? []).includes('texmath'));
  assert.ok(copiedProblems(uncovered, named).some((p) => p.startsWith('texmath ')));
  // So does a licence for a package that isn't there.
  const stale = copy(pandoc);
  stale.copied.units = units.filter((u) => !u.startsWith('erf-'));
  assert.ok(copiedProblems(stale, named).some((p) => p.startsWith('erf ')));
});

test("every syntax definition in pandoc is listed under an allowed licence, with its text", () => {
  const list = JSON.parse(readFileSync(path.join(ROOT, pandoc.copied.definitions), 'utf8'));
  assert.equal(list.definitions.length, 195);
  const shipped = new Set(pandoc.licenses.flatMap((e) => e.definitions ?? []));
  for (const d of list.definitions) {
    assert.equal(allowed(d.license, false, true, true), true, d.file);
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
  const real = JSON.parse(readFileSync(path.join(ROOT, pandoc.copied.definitions), 'utf8'));
  assert.equal(real.definitions.filter((d) => d.license === NONE_STATED).length, 29);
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
  assert.equal(allowed(NONE_STATED, false, true), false);
  assert.equal(allowed(NONE_STATED, true, false, true), false);
  const marked = copy(pandoc);
  marked.licenses.push(gpl(NONE_STATED));
  assert.equal(licenseProblems(marked).length, 1);
});
