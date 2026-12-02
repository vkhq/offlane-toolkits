#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Sends a zip of signed Mac programs to Apple's notary service, waits, and
// stops unless Apple accepted it. A program can't carry its ticket (only
// apps, disk images and installers can), so Gatekeeper finds it online.
//
//   node scripts/notarize.mjs <zip>
//
// With an App Store Connect API key (NOTARY_KEY_PATH, NOTARY_KEY_ID,
// NOTARY_ISSUER), or credentials saved by `xcrun notarytool
// store-credentials` (NOTARY_PROFILE).
import { spawnSync } from 'node:child_process';

const zip = process.argv[2];
const { NOTARY_KEY_PATH, NOTARY_KEY_ID, NOTARY_ISSUER, NOTARY_PROFILE } = process.env;
let credentials;
if (NOTARY_KEY_PATH && NOTARY_KEY_ID && NOTARY_ISSUER) {
  credentials = ['--key', NOTARY_KEY_PATH, '--key-id', NOTARY_KEY_ID, '--issuer', NOTARY_ISSUER];
} else if (NOTARY_PROFILE) {
  credentials = ['--keychain-profile', NOTARY_PROFILE];
} else {
  throw new Error('No notary credentials: set NOTARY_KEY_PATH, NOTARY_KEY_ID and NOTARY_ISSUER, or NOTARY_PROFILE.');
}

const notary = (...args) =>
  spawnSync('xcrun', ['notarytool', ...args, ...credentials, '--output-format', 'json'], {
    encoding: 'utf8',
  });

const submitted = notary('submit', zip, '--wait', '--timeout', '30m');
let result;
try {
  result = JSON.parse(submitted.stdout);
} catch {
  throw new Error(`notarytool failed: ${submitted.stderr || submitted.stdout}`);
}
console.log(`${zip}: ${result.status} (${result.id})`);
if (result.status !== 'Accepted') {
  if (result.id) console.error(notary('log', result.id).stdout);
  process.exit(1);
}
