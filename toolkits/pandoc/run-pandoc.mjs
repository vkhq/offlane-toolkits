// SPDX-License-Identifier: GPL-3.0-or-later
// Runs one conversion with pandoc.wasm in Node, as Offlane's worker would:
//
//   node run-pandoc.mjs <pandoc.wasm> <folder> '<options as JSON>'
//
// <folder> is all pandoc sees, as "/": its input files are put there first,
// and its output file is left there. The options are pandoc's, as in its
// defaults files ("from", "to", "input-files", "output-file", …). Prints
// one line of JSON: whether pandoc said it succeeded, what it wrote to
// stdout and stderr, how long it took, and the most memory it used. Exits
// 1 if pandoc reports an error, 2 if it couldn't run at all.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WASI } from 'node:wasi';

const [wasmFile, folder, optionsJson] = process.argv.slice(2);
const options = JSON.parse(optionsJson);
const started = performance.now();
let compiledAt = started;
let memory = 0;

function finish(result, code) {
  const usage = process.resourceUsage();
  console.log(JSON.stringify({
    ...result,
    ms: Math.round(performance.now() - started),
    convertMs: Math.round(performance.now() - compiledAt),
    peakRssMiB: Math.round(usage.maxRSS / 1024),
    wasmMemoryMiB: Math.round(memory / 1048576),
  }));
  process.exit(code);
}

try {
  // The heap size pandoc's own JavaScript interface asks for.
  const args = ['pandoc.wasm', '+RTS', '-H64m', '-RTS'];
  const wasi = new WASI({ version: 'preview1', args, env: {}, preopens: { '/': folder }, returnOnExit: true });
  const imports = wasi.getImportObject();
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmFile), imports);
  compiledAt = performance.now();
  const ex = instance.exports;
  // pandoc.wasm is a library ("reactor") with a _start it never needs:
  // WASI is given its memory alone, and pandoc's constructors are run, as
  // pandoc's own JavaScript does.
  wasi.initialize({ exports: { memory: ex.memory } });
  ex.__wasm_call_ctors();

  const view = () => new DataView(ex.memory.buffer);
  const cString = (text) => {
    const bytes = Buffer.from(text, 'utf8');
    const at = ex.malloc(bytes.length + 1);
    new Uint8Array(ex.memory.buffer, at, bytes.length).set(bytes);
    view().setUint8(at + bytes.length, 0);
    return at;
  };
  const argc = ex.malloc(4);
  view().setUint32(argc, args.length, true);
  const argv = ex.malloc(4 * (args.length + 1));
  args.forEach((arg, i) => view().setUint32(argv + 4 * i, cString(arg), true));
  view().setUint32(argv + 4 * args.length, 0, true);
  const argvAt = ex.malloc(4);
  view().setUint32(argvAt, argv, true);
  ex.hs_init_with_rtsopts(argc, argvAt);

  // pandoc reads "stdin" and writes "stdout", "stderr" and "warnings" in
  // its folder.
  for (const name of ['stdin', 'stdout', 'stderr', 'warnings']) {
    writeFileSync(path.join(folder, name), '');
  }
  const json = Buffer.from(JSON.stringify(options), 'utf8');
  const at = ex.malloc(json.length);
  new Uint8Array(ex.memory.buffer, at, json.length).set(json);
  ex.convert(at, json.length);
  memory = ex.memory.buffer.byteLength;

  const read = (name) => readFileSync(path.join(folder, name), 'utf8');
  const stderr = read('stderr');
  const warnings = read('warnings');
  // pandoc's convert reports an error only by writing it to stderr.
  const ok = stderr.trim() === '';
  finish({ ok, stdout: read('stdout'), stderr, warnings: warnings ? JSON.parse(warnings) : [] }, ok ? 0 : 1);
} catch (error) {
  finish({ ok: false, crashed: true, stderr: String(error?.stack ?? error) }, 2);
}
