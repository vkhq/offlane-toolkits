#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks offlane-raw on real RAW files from raw.pixls.us (CC0), each pinned
// by its SHA-256, and on damaged and made-up ones. Each picture's size is
// compared with macOS's own. Run by check.sh, with STAGE and FIXTURES set.
//
//   node toolkits/raw/check-files.mjs          everything
//   node toolkits/raw/check-files.mjs --fetch  only downloads the files
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILES = process.env.FIXTURES ?? path.join(ROOT, 'work', 'fixtures');
const PROGRAM = path.join(process.env.STAGE ?? path.join(ROOT, 'work/raw/stage-mac-arm64'), 'bin/offlane-raw');

/**
 * Real files: what each is, its picture's size, and the largest JPEG in it.
 * `mac` is macOS's size where it differs: LibRaw starts Fujifilm's pattern at
 * a whole tile, which costs three rows; null where macOS can't open it.
 */
const files = [
  {
    name: 'raw-canon-r5.cr3',
    page: '4692/nice/Canon - EOS R5 - 3:2.CR3',
    sha256: 'dc3ef975ef029fe527ba6cafa0f899720cfdcbcfb4f590edcff81f26d499c2f0',
    make: 'Canon',
    model: 'EOS R5',
    taken: '2021-05-15T13:03:47',
    size: [5088, 3392],
    preview: [5088, 3392],
  },
  {
    name: 'raw-sony-a7m4.arw',
    page: '6930/nice/Sony - ILCE-7M4 - 4:3.ARW',
    sha256: 'd453005714327addd75bcb99c1c6223173dc92f2a59542d82e6761ef0e0e7571',
    make: 'Sony',
    model: 'ILCE-7M4',
    taken: '2023-10-19T16:14:16',
    size: [4608, 3072],
    preview: [4608, 3072],
    // A smaller RAW, with every colour at every point: there is no half.
    half: [4608, 3072],
  },
  {
    name: 'raw-iphone7.dng',
    page: '939/nice/Apple - iPhone 7 Plus - 16bit (4:3).DNG',
    sha256: 'e8c7ebd8f22f7281d165496b91c8fea8a8e79c8113172fb499e1d66d6045332e',
    make: 'Apple',
    model: 'iPhone9,4 back camera',
    taken: '2017-01-12T09:31:42',
    size: [4032, 3024],
    preview: [852, 640],
  },
  {
    name: 'raw-panasonic-s5.rw2',
    page: '4096/nice/Panasonic - DC-S5 - 3:2.RW2',
    sha256: '350f4ad0839383b3e7bcb0feb2dda827fc81e97ab59917df2a1d824bb979234d',
    make: 'Panasonic',
    model: 'DC-S5',
    taken: '2020-09-22T15:18:23',
    size: [6000, 4000],
    preview: [1920, 1280],
  },
  {
    name: 'raw-dji.dng',
    page: '1052/nice/DJI - FC220 - 16bit (4:3).DNG',
    sha256: '85a4fc27cca3c1358abd22898d6426dc3448060ca5143e7bd255cb5fff64392d',
    make: 'DJI',
    model: 'FC220',
    taken: '2017-02-02T16:39:10',
    size: [3992, 2992],
    preview: [960, 720],
  },
  {
    name: 'raw-fuji-xt5.raf',
    page: '6123/nice/Fujifilm - X-T5 - 14bit 14bit compressed (3:2).RAF',
    sha256: 'cddd7ae0c43f9280876e5fdcbdf8878718972ebd3d034d8affc8cfc6752d33dc',
    make: 'Fujifilm',
    model: 'X-T5',
    taken: '2022-11-20T15:38:58',
    size: [7728, 5149],
    mac: [7728, 5152],
    preview: [4416, 2944],
  },
  {
    name: 'raw-nikon-z8.nef',
    page: '6616/nice/Nikon - Z 8 - 8bit 8bit compressed (3:2).NEF',
    sha256: '82df041542b8d328738443bb5ff3373b396e406ecc8cbe7dc3b35252790c53e7',
    make: 'Nikon',
    model: 'Z 8',
    taken: '2023-06-02T18:53:25',
    size: [8256, 5504],
    preview: [8256, 5504],
    decodable: false,
  },
  {
    name: 'raw-olympus-c5050z.orf',
    page: '254/nice/Olympus - C5050Z - 12bit (4:3).ORF',
    sha256: 'f4b013e78204ebaadd740d93416080856b3c51ec154760e2e2de0e552873044a',
    make: 'Olympus',
    model: 'C5050Z',
    taken: '2005-05-29T11:50:06',
    size: [1926, 2576],
    mac: null,
    preview: [160, 120],
    orientation: 8,
  },
  {
    name: 'raw-pentax-k10d.pef',
    page: '2239/nice/Pentax - K10D - 12bit 12bit compressed (3:2).PEF',
    sha256: 'e35ae4154a468be3154f5f462e884ba5941f010d3e8f23d347fbec14809f44d3',
    make: 'Pentax',
    model: 'K10D',
    taken: '2014-08-13T13:01:27',
    size: [3872, 2592],
    preview: [3872, 2592],
  },
];

let failed = 0;
const ok = (good, what, detail = '') => {
  if (!good) failed++;
  console.log(
    `${good ? '  ✓' : '  ✗'} ${what}${good || !detail ? '' : `: ${detail}`}`,
  );
};
const same = (got, wanted, what) =>
  ok(
    JSON.stringify(got) === JSON.stringify(wanted),
    what,
    `${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`,
  );

async function fetchFiles() {
  fs.mkdirSync(FILES, { recursive: true });
  for (const { name, page, sha256 } of files) {
    const file = path.join(FILES, name);
    const good = () =>
      fs.existsSync(file) &&
      createHash('sha256').update(fs.readFileSync(file)).digest('hex') ===
        sha256;
    for (let tries = 0; !good(); tries++) {
      if (tries === 3) throw new Error(`Couldn't get ${name} as pinned`);
      const answer = await fetch(
        encodeURI(`https://raw.pixls.us/getfile.php/${page}`),
      );
      if (answer.ok) {
        fs.writeFileSync(file, Buffer.from(await answer.arrayBuffer()));
      } else {
        console.log(`  ${name}: ${answer.status}`);
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'check-raw-'));
let made = 0;
const fresh = (ending = 'out') => path.join(temp, `${made++}.${ending}`);

function raw(...args) {
  const started = performance.now();
  const result = spawnSync(PROGRAM, args, { encoding: 'utf8' });
  const said = (result.stderr ?? '')
    .split('\n')
    .filter((line) => line && !line.startsWith('{"progress":'));
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // Not every answer is JSON.
  }
  return {
    code: result.status,
    signal: result.signal,
    out: result.stdout,
    json,
    said,
    seconds: (performance.now() - started) / 1000,
  };
}

/** Every command on a file none should read: the right code, one plain line
 *  with no path in it, and nothing left behind. */
function refused(file, what, codes) {
  for (const command of ['identify', 'preview', 'render']) {
    const out = fresh();
    const args = command === 'identify' ? [file] : [file, out];
    const { code, signal, said, out: printed } = raw(command, ...args);
    const good =
      codes.includes(code) &&
      said.length === 1 &&
      !said[0].includes(temp) &&
      printed === '' &&
      !fs.existsSync(out);
    ok(good, `${what}: ${command} is refused`, `${code} ${signal} ${said}`);
  }
}

/** A TIFF's fields, for the one strip this program writes. */
function readTiff(file) {
  const bytes = fs.readFileSync(file);
  const at = bytes.readUInt32LE(4);
  const fields = {};
  for (let i = 0; i < bytes.readUInt16LE(at); i++) {
    const entry = at + 2 + i * 12;
    const type = bytes.readUInt16LE(entry + 2);
    fields[bytes.readUInt16LE(entry)] = {
      count: bytes.readUInt32LE(entry + 4),
      value:
        type === 3
          ? bytes.readUInt16LE(entry + 8)
          : bytes.readUInt32LE(entry + 8),
    };
  }
  return { bytes, fields };
}

/** The size macOS decodes `file` to, or null. Asked up to three times: on a
 *  busy runner sips now and then gives nothing for a file it can open. */
function macSize(file) {
  for (let tries = 0; tries < 3; tries++) {
    const out = fresh('tiff');
    const { status, signal, stderr } = spawnSync(
      'sips',
      ['-s', 'format', 'tiff', file, '--out', out],
      { encoding: 'utf8' },
    );
    if (status === 0 && fs.existsSync(out)) {
      const said = spawnSync(
        'sips',
        ['-g', 'pixelWidth', '-g', 'pixelHeight', out],
        { encoding: 'utf8' },
      ).stdout;
      fs.rmSync(out);
      const size = [...said.matchAll(/pixel\w+: (\d+)/g)].map((m) =>
        Number(m[1]),
      );
      if (size.length === 2) return size;
    }
    console.log(`    sips gave nothing: ${status} ${signal} ${stderr.trim()}`);
  }
  return null;
}

async function checkReal() {
  await fetchFiles();
  for (const one of files) {
    console.log(one.name);
    const file = path.join(FILES, one.name);
    const decodable = one.decodable !== false;

    const { json, code } = raw('identify', file);
    ok(code === 0 && json !== null, 'identify answers', String(code));
    if (!json) continue;
    same([json.make, json.model], [one.make, one.model], 'camera');
    same(json.takenAt, one.taken, 'date taken');
    same([json.width, json.height], one.size, 'size');
    same(json.decodable, decodable, 'decodable');
    same(json.orientation, one.orientation ?? 1, 'orientation');

    const jpeg = fresh('jpg');
    const preview = raw('preview', file, jpeg);
    same(
      [preview.json?.width, preview.json?.height],
      one.preview,
      'the largest preview',
    );
    same(preview.json?.orientation, one.orientation ?? 1, 'its orientation');
    const bytes = fs.existsSync(jpeg) ? fs.readFileSync(jpeg) : Buffer.alloc(0);
    ok(
      bytes.length === preview.json?.bytes &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8,
      'it is a JPEG of the size said',
    );

    const tiff = fresh('tiff');
    const render = raw('render', file, tiff);
    if (!decodable) {
      same(render.code, 2, 'render says it can’t');
      ok(!fs.existsSync(tiff), 'and leaves nothing');
      continue;
    }
    same([render.json?.width, render.json?.height], one.size, 'render’s size');
    console.log(`    ${render.seconds.toFixed(1)} s`);
    if (!fs.existsSync(tiff)) continue;
    const { bytes: picture, fields } = readTiff(tiff);
    ok(
      fields[256].value === one.size[0] &&
        fields[257].value === one.size[1] &&
        picture.length === fields[273].value + one.size[0] * one.size[1] * 6,
      'a whole TIFF',
    );
    // Neither black nor blown out: every picture here has some of both.
    let sum = 0;
    let count = 0;
    for (let at = fields[273].value; at + 1 < picture.length; at += 2002) {
      sum += picture.readUInt16LE(at);
      count++;
    }
    const mean = sum / count / 65535;
    ok(mean > 0.04 && mean < 0.9, 'a picture', `mean ${mean.toFixed(3)}`);
    if (process.platform === 'darwin') {
      const said = spawnSync('sips', ['-g', 'profile', tiff], {
        encoding: 'utf8',
      }).stdout;
      ok(/profile: Display P3/.test(said), 'macOS reads its profile', said);
      const mac = macSize(file);
      const wanted = one.mac === undefined ? one.size : one.mac;
      // macOS giving nothing says nothing of this program, whose own size
      // was checked above: a runner's macOS fails on some files some days.
      if (wanted && mac) same(mac, wanted, 'macOS’s size');
      else console.log(`    macOS: ${mac ?? 'can’t open it'}`);
    }
    fs.rmSync(tiff);
    const half = raw('render', file, tiff, '--half');
    const [wide] = one.half ?? [one.size[0] / 2];
    ok(
      half.code === 0 && Math.abs(half.json.width - wide) <= 8,
      'half size',
      JSON.stringify(half.json),
    );
    fs.rmSync(tiff, { force: true });
  }

  console.log('damaged copies');
  // Pentax keeps its preview last, so losing the end of that isn't damage to
  // the picture.
  for (const [name, parts] of [
    ['raw-canon-r5.cr3', [0.0001, 0.01, 0.5, 0.97]],
    ['raw-dji.dng', [0.0001, 0.01, 0.5, 0.97]],
    ['raw-pentax-k10d.pef', [0.0001, 0.01, 0.5]],
  ]) {
    const whole = fs.readFileSync(path.join(FILES, name));
    for (const part of parts) {
      const cut = fresh(path.extname(name).slice(1));
      const out = fresh();
      fs.writeFileSync(cut, whole.subarray(0, Math.round(whole.length * part)));
      const { code, said } = raw('render', cut, out);
      ok(
        [2, 3].includes(code) && said.length === 1 && !fs.existsSync(out),
        `${name} cut to ${part * 100}% is refused`,
        `${code} ${said}`,
      );
    }
  }

  console.log('stopping and other files');
  const file = path.join(FILES, 'raw-panasonic-s5.rw2');
  // While it is read, put together and finished.
  for (const wait of [30, 300, 800, 1500]) {
    const out = fresh();
    const child = spawn(PROGRAM, ['render', file, out], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, wait));
    const asked = performance.now();
    child.kill('SIGTERM');
    const [code, signal] = await new Promise((resolve) =>
      child.once('exit', (...how) => resolve(how)),
    );
    const took = performance.now() - asked;
    // A stop before the program is ready ends it as any program.
    ok(
      (code === 5 || signal === 'SIGTERM') &&
        !fs.existsSync(out) &&
        took < 1500,
      `stopped after ${wait} ms, leaving nothing`,
      `${code} ${signal} ${Math.round(took)} ms`,
    );
  }
  const there = fresh();
  fs.writeFileSync(there, 'mine');
  for (const command of ['preview', 'render']) {
    const { code } = raw(command, file, there);
    ok(
      code === 1 && fs.readFileSync(there, 'utf8') === 'mine',
      `${command} never writes over a file`,
      String(code),
    );
  }
  const link = fresh();
  fs.symlinkSync(fresh(), link);
  ok(raw('preview', file, link).code === 1, 'nor through a link');
}

/** A little-endian TIFF directory at 8 with these [tag, type, count, value]. */
function tiff(entries, rest = Buffer.alloc(0)) {
  const head = Buffer.alloc(8 + 2 + entries.length * 12 + 4);
  head.write('II*\0', 0, 'latin1');
  head.writeUInt32LE(8, 4);
  head.writeUInt16LE(entries.length, 8);
  entries.forEach(([tag, type, count, value], i) => {
    head.writeUInt16LE(tag, 10 + i * 12);
    head.writeUInt16LE(type, 12 + i * 12);
    head.writeUInt32LE(count, 14 + i * 12);
    head.writeUInt32LE(value >>> 0, 18 + i * 12);
  });
  return Buffer.concat([head, rest]);
}

function checkMadeUp() {
  console.log('the program');
  same(raw('--version').out, 'offlane-raw 2 (LibRaw 0.22.3)\n', 'its version');
  for (const args of [
    [],
    ['what'],
    ['identify'],
    ['identify', 'a', 'b'],
    ['render', 'a', 'b', '--full'],
    ['preview', '-a', 'b'],
    ['preview', 'a', '-b'],
  ]) {
    ok(raw(...args).code === 1, `refuses “${args.join(' ')}”`);
  }

  console.log('files that are no RAW');
  const file = (bytes) => {
    const at = fresh('dng');
    fs.writeFileSync(at, bytes);
    return at;
  };
  refused(path.join(temp, 'none'), 'a missing file', [1]);
  refused(temp, 'a folder', [1]);
  refused(file(''), 'an empty file', [3]);
  refused(file(randomBytes(200_000)), 'random bytes', [2, 3]);
  refused(
    file(
      Buffer.concat([
        Buffer.from('ffd8ffe000104a46494600', 'hex'),
        Buffer.alloc(5000),
      ]),
    ),
    'a JPEG',
    [2, 3, 6],
  );
  const fifo = fresh();
  if (spawnSync('mkfifo', [fifo]).status === 0) refused(fifo, 'a pipe', [1]);
  const dng = (width, height, extra = []) =>
    tiff(
      [
        [254, 4, 1, 0],
        [256, 4, 1, width],
        [257, 4, 1, height],
        [258, 3, 1, 16],
        [259, 3, 1, 1],
        [262, 3, 1, 32803],
        [273, 4, 1, 4096],
        [277, 3, 1, 1],
        [278, 4, 1, height],
        [279, 4, 1, 0xfffffff0],
        ...extra,
        [50706, 1, 4, 0x0401],
      ],
      Buffer.alloc(8192, 0x5a),
    );
  refused(file(dng(60000, 60000)), 'a picture of 3,600 megapixels', [2, 3, 4]);
  refused(file(dng(0, 0)), 'a picture of no size', [2, 3, 6]);
  refused(
    file(dng(0xffffffff, 0xffffffff)),
    'an impossible size',
    [2, 3, 4, 6],
  );
  refused(
    file(tiff([[330, 4, 0xffffffff, 8]])),
    'a file that loops',
    [2, 3, 6],
  );

  const big = fresh('dng');
  fs.writeFileSync(big, dng(100, 100));
  fs.truncateSync(big, 2 ** 30 + 1);
  refused(big, 'a file over 1 GB', [4]);
}

try {
  if (process.argv.includes('--fetch')) {
    await fetchFiles();
  } else {
    checkMadeUp();
    await checkReal();
    console.log(failed ? `\n${failed} failed` : '\nAll as they should be');
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
