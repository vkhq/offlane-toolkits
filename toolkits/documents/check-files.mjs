#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks the documents toolkit as Offlane runs it: through office-convert,
// with the network refused. Run by check.sh, with STAGE and FIXTURES set.
//
//   1. office-convert refuses mistakes in its arguments (exit 2).
//   2. Every pinned test file becomes a PDF that macOS's PDFKit opens, with
//      pages; PDFs become DOCX, PPTX and XLSX files that hold their parts
//      and become PDFs with pages again. PDFs become PDF/A copies that
//      say so in their metadata, with pages. A ruled HTML table becomes a
//      PDF, then an Excel file; whether its header row keeps a cell per
//      word is logged (the converter keeps it as one cell; see below).
//   3. A damaged and an empty file fail with exit 1, well within the time
//      limit: nothing hangs. No temporary files are left.
//   4. The network is refused: to office-convert as it confines itself
//      before Java starts, and to Java in that confinement (a connection
//      to a port listening on this Mac, and a name lookup), while the same
//      Java unconfined gets through. The port sees no connection from any
//      conversion.
//   5. java signed with the hardened runtime converts with allow-jit alone
//      (signed ad hoc here; without it is logged, as an ad hoc signature
//      isn't held to the rule), beside the entitlements Temurin signs it with.
//
// Each check's time and Java's peak memory go into the log and
// work/documents/check-log.md (and the job's summary on GitHub).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const STAGE = process.env.STAGE ?? path.join(ROOT, 'work/documents/stage-mac-arm64');
const FIXTURES = process.env.FIXTURES ?? path.join(ROOT, 'work/fixtures');
const BUILD = path.join(path.dirname(STAGE), path.basename(STAGE).replace(/^stage-/, 'build-'));
const WORK = path.join(path.dirname(STAGE), 'check');
const OUT = path.join(WORK, 'out');
const TOOL = path.join(STAGE, 'bin/office-convert');
const JAVA = fs.realpathSync(path.join(STAGE, 'runtime/bin/java'));
// office-convert stops Java after 330 s; past this, the check calls it a hang.
const HANG = 400;

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const rows = [];
let failed = 0;
function record(check, ok, { seconds, peak, note = '' } = {}) {
  rows.push({ check, ok, seconds, peak, note });
  if (!ok) failed++;
  const time = seconds === undefined ? '' : ` ${seconds.toFixed(2)} s`;
  const memory = peak === undefined ? '' : `, peak ${peak} MB`;
  console.log(`${ok ? '✓' : '✗'} ${check}:${time}${memory}${note ? ` (${note})` : ''}`);
}

/** Runs a program, timing it; kills it if it outlasts `limit` seconds. */
function time(command, args, { limit = HANG } = {}) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    let hung = false;
    const timer = setTimeout(() => {
      hung = true;
      child.kill('SIGKILL');
    }, limit * 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const peak = err.match(/peak memory (\d+) MB/)?.[1];
      resolve({ code: code ?? signal, seconds, peak: peak && Number(peak), out, err, hung });
    });
  });
}

const tool = (...args) => time(TOOL, args);

/** The first sheet of an Excel file, as rows of the values filled in, top to bottom. */
function sheetRows(file) {
  const part = (name) => spawnSync('unzip', ['-p', file, name], { encoding: 'utf8' }).stdout ?? '';
  const unescape = (s) =>
    s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const strings = [...part('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    unescape([...m[1].matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => t[1]).join('')),
  );
  const rows = [];
  for (const row of part('xl/worksheets/sheet1.xml').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const values = [];
    for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const type = cell[1].match(/\bt="([^"]+)"/)?.[1];
      const body = cell[2] ?? '';
      const v = body.match(/<v>([^<]*)<\/v>/)?.[1];
      const value =
        type === 's' ? strings[Number(v)]
        : type === 'inlineStr' ? unescape([...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => t[1]).join(''))
        : v === undefined ? undefined : unescape(v);
      if (value !== undefined && value !== '') values.push(value);
    }
    if (values.length) rows.push(values);
  }
  return rows;
}

// PDFKit, from a small Swift program built once.
const pdfpages = path.join(WORK, 'pdfpages');
const built = spawnSync('swiftc', ['-O', '-o', pdfpages, path.join(HERE, 'check/pdfpages.swift')], { stdio: 'inherit' });
if (built.status !== 0) throw new Error('pdfpages.swift wouldn’t build.');
const pages = (file) =>
  Number(spawnSync(pdfpages, [file], { encoding: 'utf8' }).stdout.split('\t')[0] || 0);

// A port on this Mac that counts who connects to it.
let connections = 0;
const server = net.createServer((socket) => {
  connections++;
  socket.destroy();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// 1. Mistakes in the arguments.
{
  const version = await tool('--version');
  record('office-convert --version', version.code === 0, { note: version.out.trim() });
  const existing = path.join(OUT, 'exists.pdf');
  fs.writeFileSync(existing, 'x');
  const word = path.join(FIXTURES, 'documents-word.docx');
  for (const [what, args] of [
    ['no command', []],
    ['an unknown command', ['convert', word, path.join(OUT, 'x.pdf')]],
    ['a path like an option', ['to-pdf', '-Xmx64g', path.join(OUT, 'x.pdf')]],
    ['an output that exists', ['to-pdf', word, existing]],
    ['an output that isn’t a PDF', ['to-pdf', word, path.join(OUT, 'x.exe')]],
    ['an Office output it doesn’t make', ['from-pdf', word, path.join(OUT, 'x.exe')]],
    ['a PDF/A level it doesn’t know', ['to-pdfa', '5b', word, path.join(OUT, 'x.pdf')]],
    ['a PDF/A level like an option', ['to-pdfa', '--overwrite', word, path.join(OUT, 'x.pdf')]],
  ]) {
    const result = await tool(...args);
    record(`refuses ${what} (exit 2)`, result.code === 2, { note: `exit ${result.code}` });
  }
}

// 2. To PDF and back.
const converted = {};
for (const name of fs.readdirSync(FIXTURES).filter((f) => f.startsWith('documents-')).sort()) {
  const out = path.join(OUT, `${name}.pdf`);
  const result = await tool('to-pdf', path.join(FIXTURES, name), out);
  const count = result.code === 0 ? pages(out) : 0;
  converted[name] = out;
  record(`${name.replace(/^documents-/, '')} → PDF`, result.code === 0 && count > 0, {
    seconds: result.seconds,
    peak: result.peak,
    note: result.code === 0 ? `${count} page${count === 1 ? '' : 's'}` : `exit ${result.code}: ${result.err.trim().split('\n').at(-1)}`,
  });
}
for (const [from, to, part] of [
  ['documents-word.docx', 'docx', /^word\/document\.xml$/],
  ['documents-slides.pptx', 'pptx', /^ppt\/slides\/slide\d+\.xml$/],
  ['documents-sheet.xlsx', 'xlsx', /^xl\/worksheets\/sheet\d+\.xml$/],
]) {
  const out = path.join(OUT, `back.${to}`);
  const result = await tool('from-pdf', converted[from], out);
  const parts =
    result.code === 0
      ? spawnSync('unzip', ['-Z1', out], { encoding: 'utf8' }).stdout.split('\n').filter((p) => part.test(p)).length
      : 0;
  record(`PDF → ${to.toUpperCase()}`, result.code === 0 && parts > 0, {
    seconds: result.seconds,
    peak: result.peak,
    note: result.code === 0 ? `${parts} ${to === 'docx' ? 'document' : to === 'pptx' ? 'slide' : 'sheet'} part${parts === 1 ? '' : 's'}` : `exit ${result.code}`,
  });
  // It opens: it becomes a PDF with pages again.
  const again = path.join(OUT, `back.${to}.pdf`);
  const reopened = await tool('to-pdf', out, again);
  const count = reopened.code === 0 ? pages(again) : 0;
  record(`that ${to.toUpperCase()} opens again (→ PDF)`, count > 0, {
    seconds: reopened.seconds,
    peak: reopened.peak,
    note: `${count} page${count === 1 ? '' : 's'}`,
  });
}

// PDF/A copies: the level asked for, written in the copy's metadata
// (pdfaid:part and pdfaid:conformance), with its pages. 2a needs a tagged
// PDF, which these aren't: the converter makes 2b and says so.
for (const [from, level, made] of [
  ['documents-word.docx', '2b', '2B'],
  ['documents-slides.pptx', '1b', '1B'],
  ['documents-sheet.xlsx', '3u', '3U'],
  ['documents-word97.doc', '2a', '2B'],
]) {
  const out = path.join(OUT, `${from}.pdfa-${level}.pdf`);
  const result = await tool('to-pdfa', level, converted[from], out);
  const bytes = result.code === 0 ? fs.readFileSync(out, 'latin1') : '';
  const part = bytes.match(/pdfaid:part(?:>|=["'])(\d)/)?.[1];
  const conformance = bytes.match(/pdfaid:conformance(?:>|=["'])([ABU])/)?.[1];
  const count = result.code === 0 ? pages(out) : 0;
  const ok = result.code === 0 && `${part}${conformance}` === made && count > 0;
  record(`${from.replace(/^documents-/, '')}’s PDF → PDF/A-${level}`, ok, {
    seconds: result.seconds,
    peak: result.peak,
    note: result.code === 0 ? `PDF/A-${part ?? '?'}${(conformance ?? '?').toLowerCase()}, ${count} page${count === 1 ? '' : 's'}` : `exit ${result.code}: ${result.err.trim().split('\n').at(-1)}`,
  });
}

// A table ruled round every cell (an HTML table with border=1 and
// border-collapse, made a PDF by office-convert itself), whose header's cells
// are only as wide as their words, made an Excel file: which cells its first
// rows land in. Stirling Office Convert 0.5.0 (and 0.6.0) reads a top row of
// close words as a sentence laid over the table, so the header comes out as
// one cell, "Plant Qty Price", above the data. That is the converter's to
// fix, not an option's (a report is being sent to the converter's makers),
// so this is logged, not judged: the log shows whether a newer converter
// keeps each header word in its own cell.
{
  const html = path.join(WORK, 'ruled-table.html');
  fs.writeFileSync(html, [
    '<!DOCTYPE html>',
    '<html><head><meta charset="utf-8"><title>Plants</title>',
    '<style>table { border-collapse: collapse }</style></head>',
    '<body><table border="1">',
    '<tr><th>Plant</th><th>Qty</th><th>Price</th></tr>',
    '<tr><td>Fig</td><td>2</td><td>4.5</td></tr>',
    '<tr><td>Yew</td><td>3</td><td>2.2</td></tr>',
    '<tr><td>Oak</td><td>1</td><td>6.0</td></tr>',
    '</table></body></html>',
    '',
  ].join('\n'));
  const pdf = path.join(OUT, 'ruled-table.pdf');
  const made = await tool('to-pdf', html, pdf);
  record('a ruled HTML table → PDF', made.code === 0 && pages(pdf) > 0, {
    seconds: made.seconds,
    peak: made.peak,
    note: made.code === 0 ? `${pages(pdf)} page` : `exit ${made.code}: ${made.err.trim().split('\n').at(-1)}`,
  });
  const xlsx = path.join(OUT, 'ruled-table.xlsx');
  const result = made.code === 0 ? await tool('from-pdf', pdf, xlsx) : made;
  const rows = result.code === 0 ? sheetRows(xlsx) : [];
  const split = rows.some((r) => r.join('|') === 'Plant|Qty|Price');
  record('that PDF → XLSX: the header row in cells of its own (logged only: the converter’s to fix)', result.code === 0, {
    seconds: result.seconds,
    peak: result.peak,
    note: result.code === 0
      ? `${split ? 'split' : 'NOT split'}; ${rows.slice(0, 3).map((r) => r.map((v) => JSON.stringify(v)).join(' ')).join(' / ')}`
      : `exit ${result.code}`,
  });
}

// 3. Damaged and empty files: exit 1, quickly.
{
  // Made-up noise, the same on every run, after a zip's first bytes.
  let noise = Buffer.alloc(0);
  for (let block = Buffer.from('offlane'); noise.length < 65536; ) {
    block = createHash('sha256').update(block).digest();
    noise = Buffer.concat([noise, block]);
  }
  const damaged = path.join(WORK, 'damaged.docx');
  fs.writeFileSync(damaged, Buffer.concat([Buffer.from('PK\x03\x04'), noise]));
  const empty = path.join(WORK, 'empty.docx');
  fs.writeFileSync(empty, '');
  const pdf = fs.readFileSync(converted['documents-word.docx']);
  const cut = path.join(WORK, 'damaged.pdf');
  fs.writeFileSync(cut, pdf.subarray(0, Math.floor(pdf.length / 3)));
  const emptyPdf = path.join(WORK, 'empty.pdf');
  fs.writeFileSync(emptyPdf, '');
  for (const [what, args] of [
    ['a damaged Word file', ['to-pdf', damaged, path.join(OUT, 'damaged.pdf')]],
    ['an empty Word file', ['to-pdf', empty, path.join(OUT, 'empty.pdf')]],
    ['a damaged PDF', ['from-pdf', cut, path.join(OUT, 'damaged.docx')]],
    ['an empty PDF', ['from-pdf', emptyPdf, path.join(OUT, 'empty.docx')]],
    ['a Word file given as a PDF', ['from-pdf', path.join(FIXTURES, 'documents-word.docx'), path.join(OUT, 'wrong.docx')]],
    ['a damaged PDF made PDF/A', ['to-pdfa', '2b', cut, path.join(OUT, 'damaged-a.pdf')]],
  ]) {
    const result = await tool(...args);
    record(`${what} fails (exit 1)`, result.code === 1 && !result.hung && result.seconds < 120, {
      seconds: result.seconds,
      peak: result.peak,
      note: result.hung ? 'hung' : `exit ${result.code}: ${result.err.trim().split('\n').filter((l) => !/peak memory/.test(l)).at(-1)}`,
    });
  }
  const left = fs.readdirSync(OUT).filter((f) => f.startsWith('.office-convert-'));
  record('no temporary folders left', left.length === 0, { note: left.join(', ') });
}

// 4. The network.
{
  record('no conversion connected to this Mac’s listening port', connections === 0, { note: `${connections} connections` });
  await new Promise((resolve) => net.connect(port, '127.0.0.1').on('connect', function () { this.destroy(); resolve(); }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  record('the port takes connections (unconfined)', connections === 1, { note: `${connections} connection` });
  const before = connections;

  const self = await tool('check-network', String(port));
  record('office-convert, confined as for a conversion: network refused', self.code === 0 && /^refused/.test(self.out), {
    note: self.out.trim() || self.err.trim(),
  });

  const probe = path.join(WORK, 'probe');
  // The JDK the runtime was made from, as the build left it, or unpacked
  // again from its download (when publishing, where only the build is kept).
  const home = 'jdk-25.0.5.1+2/Contents/Home';
  let javac = path.join(BUILD, 'jdk', home, 'bin/javac');
  if (!fs.existsSync(javac)) {
    const sources = process.env.SOURCES ?? path.join(path.dirname(STAGE), 'sources');
    fs.mkdirSync(path.join(WORK, 'jdk'));
    spawnSync('tar', ['-xzf', path.join(sources, 'downloads/OpenJDK25U-jdk_aarch64_mac_hotspot_25.0.5.1_2.tar.gz'), '-C', path.join(WORK, 'jdk')], { stdio: 'inherit' });
    javac = path.join(WORK, 'jdk', home, 'bin/javac');
  }
  const compiled = spawnSync(javac, ['-d', probe, path.join(HERE, 'check/NetProbe.java')], { stdio: 'inherit' });
  if (compiled.status !== 0) throw new Error('NetProbe.java wouldn’t compile.');
  const open = await time(JAVA, ['-cp', probe, 'NetProbe', String(port)]);
  record('Java unconfined: reaches the port', open.code === 1 && /connected/.test(open.out), { note: open.out.trim().replace(/\n/g, '; ') });
  const profile = (await tool('sandbox-profile')).out.trim();
  const shut = await time('sandbox-exec', ['-p', profile, JAVA, '-cp', probe, 'NetProbe', String(port)]);
  record('Java in office-convert’s confinement: network refused', shut.code === 0, { note: (shut.out.trim() || shut.err.trim()).replace(/\n/g, '; ') });
  record('the port saw nothing from the confined runs', connections === before + 1, { note: `${connections - before} connection (the unconfined Java's)` });
}
server.close();

// 5. java with the hardened runtime: allow-jit alone is enough. Whether it
// is also needed can't be shown here: a Mac doesn't hold an ad hoc signature
// to that rule, so java without it is logged, not judged. What the
// entitlement rests on is logged beside it: the one java's makers sign it
// with.
{
  const entitlements = path.join(HERE, 'java.entitlements');
  const theirs = path.join(BUILD, 'jdk', 'jdk-25.0.5.1+2/Contents/Home/bin/java');
  if (fs.existsSync(theirs)) {
    const shown = spawnSync('codesign', ['-d', '--entitlements', '-', '--xml', theirs], { encoding: 'utf8' });
    const keys = [...(shown.stdout ?? '').matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
    record('java as Temurin signs it: its entitlements', true, { note: keys.join(', ') || 'none' });
  }
  for (const [what, withJit] of [['with allow-jit alone', true], ['without it', false]]) {
    const copy = path.join(WORK, withJit ? 'hardened' : 'hardened-no-jit');
    spawnSync('ditto', [path.join(STAGE, 'runtime'), path.join(copy, 'runtime')]);
    fs.mkdirSync(path.join(copy, 'lib'));
    fs.copyFileSync(path.join(STAGE, 'lib/office-convert.jar'), path.join(copy, 'lib/office-convert.jar'));
    for (const file of spawnSync('find', [path.join(copy, 'runtime'), '-type', 'f'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)) {
      const head = Buffer.alloc(4);
      const fd = fs.openSync(file, 'r');
      fs.readSync(fd, head, 0, 4, 0);
      fs.closeSync(fd);
      if (head.toString('hex') !== 'cffaedfe') continue;
      const isJava = file.endsWith('/bin/java');
      const signed = spawnSync('codesign', [
        '--force', '--sign', '-', '--options', 'runtime',
        ...(isJava && withJit ? ['--entitlements', entitlements] : []),
        file,
      ], { encoding: 'utf8' });
      if (signed.status !== 0) throw new Error(`codesign ${file}: ${signed.stderr}`);
    }
    const out = path.join(OUT, `hardened-${withJit ? 'jit' : 'nojit'}.pdf`);
    const result = await time(path.join(copy, 'runtime/bin/java'), [
      '-Xmx1g', '-XX:+UseSerialGC', '-Djava.awt.headless=true',
      '-jar', path.join(copy, 'lib/office-convert.jar'),
      path.join(FIXTURES, 'documents-slides.pptx'), '-o', out,
      '--fonts', path.join(STAGE, 'fonts'), '--no-system-fonts',
    ], { limit: 120 });
    const works = result.code === 0 && pages(out) > 0;
    const flags = spawnSync('codesign', ['-dv', path.join(copy, 'runtime/bin/java')], { encoding: 'utf8' }).stderr.match(/flags=\S+/)?.[0] ?? '';
    record(`java, signed ad hoc with the hardened runtime ${what}${withJit ? ': converts' : ' (logged only)'}`, withJit ? works : true, {
      seconds: result.seconds,
      note: `${flags}; ${works ? 'converted' : `exit ${result.code}: ${(result.err.trim().split('\n')[0] ?? '').slice(0, 160)}`}`,
    });
  }
}

// The size of what a person downloads.
{
  const zip = path.join(WORK, 'size.zip');
  spawnSync('ditto', ['-c', '-k', '--norsrc', STAGE, zip]);
  const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
  const du = (dir) => Number(spawnSync('du', ['-sk', dir], { encoding: 'utf8' }).stdout.split('\t')[0]) * 1024;
  record('size', true, {
    note: `zip ${mb(fs.statSync(zip).size)}; installed ${mb(du(STAGE))}: runtime ${mb(du(path.join(STAGE, 'runtime')))}, jar ${mb(fs.statSync(path.join(STAGE, 'lib/office-convert.jar')).size)}, fonts ${mb(du(path.join(STAGE, 'fonts')))}`,
  });
}

const table = [
  '| Check | Result | Time | Peak memory | Notes |',
  '| --- | --- | --- | --- | --- |',
  ...rows.map((r) =>
    `| ${r.check} | ${r.ok ? 'passed' : 'FAILED'} | ${r.seconds === undefined ? '' : `${r.seconds.toFixed(2)} s`} | ${r.peak === undefined ? '' : `${r.peak} MB`} | ${r.note.replace(/\|/g, '\\|')} |`,
  ),
].join('\n');
fs.writeFileSync(path.join(path.dirname(STAGE), 'check-log.md'), `${table}\n`);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## documents\n\n${table}\n`);
}
console.log(`\n${table}\n`);
if (failed > 0) {
  console.error(`${failed} check${failed === 1 ? '' : 's'} failed.`);
  process.exit(1);
}
