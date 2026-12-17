// SPDX-License-Identifier: GPL-3.0-or-later
// How pinned files are downloaded: run with
//   node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { curlArgs } from './lib.mjs';

test('Hackage downloads use HTTP/1.1 and retry every error, after a short wait', () => {
  const url = 'https://hackage.haskell.org/package/hsc2hs-0.68.10/revision/5.cabal';
  assert.deepEqual(curlArgs(url, 'out.cabal'), [
    '-fsSL', '--retry', '3', '--http1.1', '--retry-all-errors', '--retry-delay', '2', '-o', 'out.cabal', url,
  ]);
});

test('other hosts are downloaded as before', () => {
  for (const url of [
    'https://github.com/vkhq/offlane-toolkits/releases/download/sources-2/tree-x.tar.gz',
    // Only Hackage itself, not a host that merely names it.
    'https://hackage.haskell.org.example.com/package/x.tar.gz',
    'https://example.com/hackage.haskell.org/x.tar.gz',
  ]) {
    assert.deepEqual(curlArgs(url, 'f'), ['-fsSL', '--retry', '3', '-o', 'f', url]);
  }
});
