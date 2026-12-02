// SPDX-License-Identifier: GPL-3.0-or-later
// node check-engine.cjs <stage>: loads bergamot-translator.js and .wasm
// and makes a BlockingService, or exits with an error.
const fs = require('node:fs');
const path = require('node:path');

const stage = process.argv[2];
const code = fs.readFileSync(path.join(stage, 'bergamot-translator.js'), 'utf8');
const timer = setTimeout(() => {
  console.error('The engine didn’t start within a minute.');
  process.exit(1);
}, 60_000);

const Module = {
  wasmBinary: fs.readFileSync(path.join(stage, 'bergamot-translator.wasm')),
  print: (line) => console.log(line),
  printErr: (line) => console.error(line),
  onAbort: (what) => {
    console.error(`The engine stopped: ${what}`);
    process.exit(1);
  },
  onRuntimeInitialized() {
    clearTimeout(timer);
    for (const name of ['BlockingService', 'TranslationModel', 'AlignedMemory', 'VectorResponseOptions']) {
      if (typeof Module[name] !== 'function') {
        console.error(`The engine has no ${name}.`);
        process.exit(1);
      }
    }
    const service = new Module.BlockingService({ cacheSize: 0 });
    service.delete();
    console.log('The engine loaded and started its translation service.');
  },
};
// The engine's script expects Module in scope, as a page would give it.
new Function('Module', 'require', '__dirname', '__filename', 'process', code)(
  Module,
  require,
  stage,
  path.join(stage, 'bergamot-translator.js'),
  process,
);
