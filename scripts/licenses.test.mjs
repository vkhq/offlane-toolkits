// SPDX-License-Identifier: GPL-3.0-or-later
// What scripts/licenses.mjs allows, and above all what it refuses:
//
//   node --test scripts/licenses.test.mjs
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ROOT, readToolkit } from './lib.mjs';
import { allowed, copiedProblems, hashedUnits, isPandoc, licenseProblems } from './licenses.mjs';

const pandoc = readToolkit('pandoc');
const copy = (toolkit) => structuredClone(toolkit);
const gpl = (component = 'some library') => ({
  component,
  license: 'GPL-2.0-or-later',
  url: 'https://example.org',
  file: 'LICENSE',
});

test('every toolkit, as it is, has only licences it may have', () => {
  for (const id of readdirSync(path.join(ROOT, 'toolkits'))) {
    assert.deepEqual(licenseProblems(readToolkit(id)), [], id);
  }
});

test('GPL code is refused outside the pandoc toolkit', () => {
  for (const expression of ['GPL-2.0-or-later', 'GPL-2.0-only', 'GPL-3.0-or-later', 'AGPL-3.0-only']) {
    assert.equal(allowed(expression), false, expression);
    // Not even where LGPL code may be, in a program of its own.
    assert.equal(allowed(expression, true), false, expression);
  }
  for (const id of readdirSync(path.join(ROOT, 'toolkits')).filter((id) => id !== 'pandoc')) {
    const toolkit = readToolkit(id);
    toolkit.licenses.push(gpl());
    assert.equal(licenseProblems(toolkit).length, 1, id);
  }
});

test('a GPL library is refused, even one named pandoc', () => {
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
    assert.ok(licenseProblems(toolkit).some((p) => p.includes('GPL-2.0-or-later')));
  }
});

test('pandoc itself may be GPL-2.0-or-later, and nothing more GPL than that', () => {
  assert.equal(isPandoc(pandoc), true);
  assert.equal(allowed('GPL-2.0-or-later', false, true), true);
  assert.equal(allowed('LGPL-3.0-or-later OR GPL-2.0-or-later', false, true), true);
  for (const expression of [
    'GPL-2.0-only',
    'GPL-3.0-or-later',
    'GPL-3.0-only',
    'AGPL-3.0-or-later',
    'LGPL-2.1-only',
    'LGPL-3.0-or-later',
    'GPL-2.0-or-later AND GPL-3.0-only',
    'SSPL-1.0',
  ]) {
    assert.equal(allowed(expression, false, true), false, expression);
    const toolkit = copy(pandoc);
    toolkit.licenses.push({ ...gpl(), license: expression });
    assert.equal(licenseProblems(toolkit).length, 1, expression);
  }
});

test("the licences of what is inside pandoc are allowed there only", () => {
  for (const expression of ['ISC', 'WTFPL', 'CC-BY-SA-3.0', 'Unicode-3.0']) {
    assert.equal(allowed(expression, false, true), true, expression);
    assert.equal(allowed(expression), false, expression);
    assert.equal(allowed(expression, true), false, expression);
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
