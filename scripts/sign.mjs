#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Signs every Mac program in a staged build with the Developer ID, the
// hardened runtime and a secure timestamp, as notarizing asks. A program
// that needs an exception from the hardened runtime gets only the
// entitlements toolkit.json's "entitlements" names for it, with the reason
// written in that file.
//
//   APPLE_SIGNING_IDENTITY=<name or hash> node scripts/sign.mjs <toolkit> <target>
import path from 'node:path';

import { ROOT, dirs, machO, readToolkit, run } from './lib.mjs';

const [id, target] = process.argv.slice(2);
const toolkit = readToolkit(id);
const entitlements = toolkit.entitlements ?? {};
const identity = process.env.APPLE_SIGNING_IDENTITY;
if (!identity) throw new Error('Set APPLE_SIGNING_IDENTITY to sign.');
const { stage } = dirs(id, target);

const files = machO(stage);
for (const name of Object.keys(entitlements)) {
  if (!files.includes(path.join(stage, name))) throw new Error(`${name} has entitlements but isn't a staged program.`);
}
for (const file of files) {
  const plist = entitlements[path.relative(stage, file)];
  run('codesign', [
    '--force',
    '--timestamp',
    '--options',
    'runtime',
    ...(plist ? ['--entitlements', path.join(ROOT, plist)] : []),
    '--sign',
    identity,
    file,
  ]);
  run('codesign', ['--verify', '--strict', '--verbose=2', file]);
  console.log(`Signed ${path.relative(stage, file)}`);
}
