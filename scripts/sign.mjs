#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Signs every Mac program in a staged build with the Developer ID, the
// hardened runtime and a secure timestamp, as notarizing asks.
//
//   APPLE_SIGNING_IDENTITY=<name or hash> node scripts/sign.mjs <toolkit> <target>
import path from 'node:path';

import { dirs, machO, readToolkit, run } from './lib.mjs';

const [id, target] = process.argv.slice(2);
readToolkit(id);
const identity = process.env.APPLE_SIGNING_IDENTITY;
if (!identity) throw new Error('Set APPLE_SIGNING_IDENTITY to sign.');
const { stage } = dirs(id, target);

for (const file of machO(stage)) {
  run('codesign', [
    '--force',
    '--timestamp',
    '--options',
    'runtime',
    '--sign',
    identity,
    file,
  ]);
  run('codesign', ['--verify', '--strict', '--verbose=2', file]);
  console.log(`Signed ${path.relative(stage, file)}`);
}
