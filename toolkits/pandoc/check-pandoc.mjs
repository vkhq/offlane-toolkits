// SPDX-License-Identifier: GPL-3.0-or-later
// Runs pandoc.wasm as Offlane will, in Node.js 26 (the newest), Node.js 24
// and Electron 44's own Node.js (24.23.0), on Linux x64 where the check
// runs: each turns the pinned DOCX files into Markdown, HTML, ODT, RTF and
// EPUB, and Markdown back into DOCX; check-output.py opens every result
// with Python's own readers and finds its text, and pandoc reads each back.
// Markdown with a Python code block (a language whose syntax definition
// this build leaves out) must still convert, its code uncoloured, while
// Haskell code is still coloured.
// Damaged documents must end with pandoc's error, not hang or crash. Each
// conversion runs in a process of its own, with a time limit; its time and
// peak memory go in the log. Node.js 22 and 20 are tried too, and the log
// says what they do; Offlane needs neither.
//
// Run by check.sh, with STAGE and FIXTURES set (scripts/check.mjs).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const stage = process.env.STAGE;
const fixtures = process.env.FIXTURES;
const wasm = path.join(stage, 'pandoc.wasm');
const TIME_LIMIT = 120_000;

/** Unpacks a pinned runtime from the fixtures, once; returns its program. */
function runtime(archive, program) {
  const into = path.join(fixtures, 'runtimes', archive.replace(/\.(tar\.xz|zip)$/, ''));
  if (!existsSync(path.join(into, program))) {
    rmSync(into, { recursive: true, force: true });
    mkdirSync(into, { recursive: true });
    const file = path.join(fixtures, archive);
    const result = archive.endsWith('.zip')
      ? spawnSync('unzip', ['-q', file, '-d', into], { stdio: 'inherit' })
      : spawnSync('tar', ['-xJf', file, '-C', into, '--strip-components=1'], { stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`Couldn't unpack ${archive}.`);
  }
  return path.join(into, program);
}

const linuxX64 = process.platform === 'linux' && process.arch === 'x64';
const runtimes = linuxX64
  ? [
      { name: 'Node.js 26.15.0', program: runtime('node-v26.15.0-linux-x64.tar.xz', 'bin/node') },
      { name: 'Node.js 24.24.0', program: runtime('node-v24.24.0-linux-x64.tar.xz', 'bin/node') },
      {
        name: 'Electron 44.12.2 (Node.js 24.23.0)',
        program: runtime('electron-v44.12.2-linux-x64.zip', 'electron'),
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    ]
  : [{ name: `this Node.js, ${process.version}`, program: process.execPath }];
if (!linuxX64) console.log(`Not on Linux x64: only ${runtimes[0].name} is checked.`);

const rows = [];
let failures = 0;
const fail = (why) => {
  failures++;
  console.log(`✗ ${why}`);
};

/** One conversion, in a process of its own, in a fresh folder holding
 *  `inputs` ({name: bytes}). Returns pandoc's result and the folder. */
function convert(rt, label, options, inputs) {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'pandoc-check-'));
  for (const [name, bytes] of Object.entries(inputs)) writeFileSync(path.join(folder, name), bytes);
  const child = spawnSync(
    rt.program,
    ['--no-warnings', path.join(here, 'run-pandoc.mjs'), wasm, folder, JSON.stringify(options)],
    { encoding: 'utf8', timeout: TIME_LIMIT, env: { ...process.env, ...rt.env }, maxBuffer: 1 << 28 },
  );
  let result;
  try {
    result = JSON.parse(child.stdout.trim().split('\n').pop());
  } catch {
    result = {
      ok: false,
      crashed: true,
      stderr: child.error?.code === 'ETIMEDOUT'
        ? `still running after ${TIME_LIMIT / 1000} s`
        : `ended with ${child.signal ?? `exit ${child.status}`} and no result. ${child.stderr.slice(-300)}`,
    };
  }
  result.exit = child.signal ?? child.status;
  rows.push({ runtime: rt.name, label, ...result });
  return { result, folder };
}

const read = (folder, name) => readFileSync(path.join(folder, name));
const docxFixtures = [
  {
    file: 'pandoc-lists.docx',
    phrases: ['Some nested lists', 'Sub paragraph', 'Different list adjacent to the one above.'],
  },
  {
    file: 'pandoc-inline_images.docx',
    phrases: ['This picture', 'is an identicon.', 'Here is'],
  },
];
const written = '# Grüße aus Zürich\n\nA table, a list and some *emphasis*: 東京, ½, ✓.\n\n' +
  '| Fruit | Count |\n| --- | --- |\n| Apple | 3 |\n\n- first item\n- second item\n';
const writtenPhrases = ['Grüße aus Zürich', '東京, ½, ✓', 'second item', 'Apple'];

const formats = [
  { to: 'markdown', ext: 'md', check: 'markdown' },
  { to: 'html', ext: 'html', check: 'html', standalone: true },
  { to: 'odt', ext: 'odt', check: 'odt' },
  { to: 'rtf', ext: 'rtf', check: 'rtf', standalone: true },
  { to: 'epub', ext: 'epub', check: 'epub' },
];

/** Checks a written document with check-output.py, then reads it back
 *  with pandoc and finds its text again. */
function checkOutput(rt, kind, readAs, file, bytes, phrases) {
  const checked = spawnSync('python3', ['-I', path.join(here, 'check-output.py'), kind, file, JSON.stringify(phrases)], {
    encoding: 'utf8',
  });
  const said = (checked.stdout + checked.stderr).trim();
  if (checked.status !== 0) return fail(`${rt.name}: ${path.basename(file)}: ${said}`);
  console.log(`  ${path.basename(file)}: ${said}`);
  const back = convert(rt, `${readAs} → plain (read back)`, { from: readAs, to: 'plain', 'input-files': [`in.${readAs}`] }, {
    [`in.${readAs}`]: bytes,
  });
  const text = back.result.stdout?.replace(/\s+/g, ' ') ?? '';
  const missing = phrases.filter((p) => !text.includes(p.replace(/\s+/g, ' ')));
  if (!back.result.ok || missing.length) {
    fail(`${rt.name}: pandoc couldn't read ${path.basename(file)} back (${back.result.stderr || `missing ${missing.join(', ')}`})`);
  }
  rmSync(back.folder, { recursive: true, force: true });
}

for (const rt of runtimes) {
  console.log(`\n== ${rt.name}`);
  const outputs = mkdtempSync(path.join(os.tmpdir(), 'pandoc-outputs-'));

  for (const fixture of docxFixtures) {
    const docx = readFileSync(path.join(fixtures, fixture.file));
    const base = fixture.file.replace(/\.docx$/, '');
    let markdown;
    for (const f of formats) {
      const output = `out.${f.ext}`;
      const options = {
        from: 'docx',
        to: f.to,
        'input-files': ['in.docx'],
        'output-file': output,
        standalone: Boolean(f.standalone),
        metadata: { title: base },
      };
      const { result, folder } = convert(rt, `docx → ${f.to}`, options, { 'in.docx': docx });
      if (!result.ok) {
        fail(`${rt.name}: ${fixture.file} → ${f.to}: ${result.stderr}`);
        continue;
      }
      const bytes = read(folder, output);
      const file = path.join(outputs, `${base}.${f.ext}`);
      writeFileSync(file, bytes);
      if (f.to === 'markdown') markdown = bytes;
      checkOutput(rt, f.check, f.to === 'markdown' ? 'markdown' : f.to, file, bytes, fixture.phrases);
      rmSync(folder, { recursive: true, force: true });
    }

    // Markdown back into DOCX: what pandoc made of this DOCX.
    if (markdown) {
      const { result, folder } = convert(
        rt,
        'markdown → docx',
        { from: 'markdown', to: 'docx', 'input-files': ['in.md'], 'output-file': 'out.docx' },
        { 'in.md': markdown },
      );
      if (!result.ok) fail(`${rt.name}: ${base}.md → docx: ${result.stderr}`);
      else {
        const file = path.join(outputs, `${base}-from-markdown.docx`);
        writeFileSync(file, read(folder, 'out.docx'));
        checkOutput(rt, 'docx', 'docx', file, read(folder, 'out.docx'), fixture.phrases);
      }
      rmSync(folder, { recursive: true, force: true });
    }
  }

  // Markdown written here, with letters beyond ASCII, a table and a list.
  {
    const { result, folder } = convert(
      rt,
      'markdown → docx',
      { from: 'markdown', to: 'docx', 'input-files': ['in.md'], 'output-file': 'out.docx' },
      { 'in.md': written },
    );
    if (!result.ok) fail(`${rt.name}: written Markdown → docx: ${result.stderr}`);
    else {
      const file = path.join(outputs, 'written.docx');
      writeFileSync(file, read(folder, 'out.docx'));
      checkOutput(rt, 'docx', 'docx', file, read(folder, 'out.docx'), writtenPhrases);
    }
    rmSync(folder, { recursive: true, force: true });
  }

  // Code blocks: one in Python, whose syntax definition this build leaves
  // out, still converts (its code as it is, without colouring); so does
  // HTML with a script in it, whose definition needs JavaScript's; one in
  // Haskell is still coloured.
  {
    const code = '# Code\n\n```python\ndef greet(name):\n    return f"Hello, {name}!"\n```\n\n' +
      '```haskell\nmain :: IO ()\nmain = putStrLn "Hello"\n```\n\n' +
      '```html\n<p>Hi</p>\n<script>let answer = 42;</script>\n```\n';
    const html = convert(rt, 'markdown with code → html', {
      from: 'markdown', to: 'html', 'input-files': ['in.md'], 'output-file': 'out.html', standalone: true,
      metadata: { title: 'Code' },
    }, { 'in.md': code });
    if (!html.result.ok) fail(`${rt.name}: Markdown with a Python code block → html: ${html.result.stderr}`);
    else {
      const out = read(html.folder, 'out.html').toString('utf8');
      const python = out.match(/<pre[^>]*class="[^"]*python[^"]*"[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? '';
      const haskell = out.match(/<pre[^>]*class="[^"]*haskell[^"]*"[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? '';
      const text = (s) => s.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      if (!text(python).includes('def greet(name):') || !text(python).includes('return f"Hello, {name}!"')) {
        fail(`${rt.name}: the Python code block lost its code: ${python.slice(0, 200)}`);
      } else if (/<span class="(kw|fu|bu)"/.test(python)) {
        fail(`${rt.name}: the Python code block is coloured, so Python's syntax definition is still in pandoc.wasm.`);
      } else if (!out.includes('&lt;script&gt;let answer = 42;&lt;/script&gt;')) {
        fail(`${rt.name}: the HTML code block with a script lost its code.`);
      } else if (!/<span class="(kw|dt|fu)"/.test(haskell)) {
        fail(`${rt.name}: the Haskell code block isn't coloured: ${haskell.slice(0, 200)}`);
      } else {
        console.log('  Python code block, and HTML with a script: converted, uncoloured; Haskell code block: coloured');
      }
    }
    rmSync(html.folder, { recursive: true, force: true });
    const docx = convert(rt, 'markdown with code → docx', {
      from: 'markdown', to: 'docx', 'input-files': ['in.md'], 'output-file': 'out.docx',
    }, { 'in.md': code });
    if (!docx.result.ok) fail(`${rt.name}: Markdown with a Python code block → docx: ${docx.result.stderr}`);
    else {
      const file = path.join(outputs, 'code.docx');
      writeFileSync(file, read(docx.folder, 'out.docx'));
      checkOutput(rt, 'docx', 'docx', file, read(docx.folder, 'out.docx'), ['def greet(name):', 'putStrLn']);
    }
    rmSync(docx.folder, { recursive: true, force: true });
  }

  // Damaged documents: each must end with pandoc's error, in time.
  const good = readFileSync(path.join(fixtures, docxFixtures[0].file));
  const scrambled = Buffer.from(good);
  for (let i = 1200; i < 1400 && i < scrambled.length; i++) scrambled[i] ^= 0x5a;
  const noise = Buffer.concat(
    Array.from({ length: 64 }, (_, i) => createHash('sha256').update(`pandoc-check-${i}`).digest()),
  );
  const odt = readFileSync(path.join(outputs, 'pandoc-lists.odt'));
  const damaged = [
    { label: 'DOCX cut in half', from: 'docx', bytes: good.subarray(0, Math.floor(good.length / 2)) },
    { label: 'DOCX with scrambled bytes', from: 'docx', bytes: scrambled },
    { label: 'noise named .docx', from: 'docx', bytes: noise },
    { label: 'ODT cut short', from: 'odt', bytes: odt.subarray(0, Math.floor(odt.length * 0.7)) },
    { label: 'noise named .epub', from: 'epub', bytes: noise },
  ];
  for (const d of damaged) {
    const { result, folder } = convert(rt, `damaged: ${d.label}`, { from: d.from, to: 'markdown', 'input-files': [`in.${d.from}`] }, {
      [`in.${d.from}`]: d.bytes,
    });
    if (result.ok) fail(`${rt.name}: ${d.label} was converted, not refused.`);
    else if (result.crashed) fail(`${rt.name}: ${d.label}: ${result.stderr}`);
    else console.log(`  ${d.label}: refused in ${result.ms} ms: ${result.stderr.trim().split('\n')[0]}`);
    rmSync(folder, { recursive: true, force: true });
  }
  rmSync(outputs, { recursive: true, force: true });
}

// Older Node.js: what they do with pandoc.wasm, for the record.
if (linuxX64) {
  console.log('\n== Older Node.js, for the record (not needed by Offlane)');
  for (const [name, archive] of [
    ['Node.js 22.24.0', 'node-v22.24.0-linux-x64.tar.xz'],
    ['Node.js 20.20.2', 'node-v20.20.2-linux-x64.tar.xz'],
  ]) {
    const rt = { name, program: runtime(archive, 'bin/node') };
    const { result, folder } = convert(rt, 'docx → markdown (record only)', { from: 'docx', to: 'markdown', 'input-files': ['in.docx'] }, {
      'in.docx': readFileSync(path.join(fixtures, docxFixtures[0].file)),
    });
    rows.pop();
    const what = result.ok
      ? 'converted it'
      : result.crashed
        ? `could not: ${result.stderr.trim().split('\n')[0].slice(0, 160)} (exit ${result.exit})`
        : `refused it: ${result.stderr.trim().split('\n')[0]}`;
    console.log(`  ${name}: ${what}`);
    rmSync(folder, { recursive: true, force: true });
  }
}

console.log('\n== Time and memory of each conversion (wall time; of it, after pandoc.wasm was compiled; peak memory of the process; the WebAssembly memory)');
console.log('| Runtime | Conversion | Result | Time | After compiling | Peak memory | Wasm memory |');
console.log('| --- | --- | --- | ---: | ---: | ---: | ---: |');
for (const r of rows) {
  const result = r.ok ? 'ok' : r.crashed ? 'crashed' : 'pandoc error';
  console.log(
    `| ${r.runtime} | ${r.label} | ${result} | ${r.ms ?? '–'} ms | ${r.convertMs ?? '–'} ms | ${r.peakRssMiB ?? '–'} MiB | ${r.wasmMemoryMiB ?? '–'} MiB |`,
  );
}
const peak = Math.max(...rows.map((r) => r.peakRssMiB ?? 0));
const slowest = Math.max(...rows.map((r) => r.ms ?? 0));
console.log(`\n${rows.length} conversions; slowest ${slowest} ms; most memory ${peak} MiB. pandoc.wasm is ${statSync(wasm).size} bytes.`);

if (failures > 0) {
  console.log(`\n✗ ${failures} problem${failures === 1 ? '' : 's'}.`);
  process.exit(1);
}
