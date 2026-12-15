# How pandoc.wasm is built

`pandoc.wasm` is built here, by `build.sh`, from pandoc 3.14's source and
the packages and toolchain its own release build uses, with one change:
skylighting leaves out 12 syntax definitions whose licences Offlane can't
pass on (`patches/pandoc/`). Nothing is downloaded while it builds:
`scripts/fetch-sources.mjs` fetches every source and tool first and checks
each against its pin in `toolkit.json`.

## What pandoc's makers run

pandoc 3.14 (commit `3dde36a9ddd68b8677397d9c59c891d9b8763b89`) builds its
WebAssembly release in its CircleCI workflow (`.circleci/config.yml`, jobs
`wasm_deps` and `wasm`), in a shell with the toolchain its `flake.lock`
pins (ghc-wasm-meta `ded427a58615ce21597f945af25c778f9107e5f7`):

```sh
wasm32-wasi-cabal update
wasm32-wasi-cabal build --dependencies-only pandoc
make pandoc.wasm   # wasm32-wasi-cabal build pandoc-cli, then wasm-opt -Oz
```

`cabal.project` (in pandoc's source) sets the flags and options for
WebAssembly, and takes six packages from Git with pandoc's patches in
`wasm/patches/`: conduit-extra, ram (memory), streaming-commons,
xml-conduit, splitmix and lua.

## The toolchain

ghc-wasm-meta `ded427a58615` pins, by SHA-256, the toolchain's builds that
haskell-wasm publishes; `toolkit.json` (`downloads`) pins the same files,
for 64-bit Intel Linux, where this build runs:

- GHC 9.14.1.20260731 for `wasm32-wasi`, with GMP for big numbers
  (`wasm32-wasi-ghc-9.14`), built from haskell-wasm's GHC at
  `e8c751198a5123e81eabbc3aaea1272bac43271c`, which the compiler reports
  as its commit. Its runtime and libraries, and GMP 6.3.0 (from
  `libraries/ghc-internal/gmp/gmp-tarballs`), are in `pandoc.wasm`.
- wasi-sdk 29.0 (LLVM 21.1.8 from haskell-wasm's llvm-project
  `abacb164cdfb155c778c9fd197682353415bce5b`, wasi-libc
  `951e93b336cb0ffac3ab2874640b70ed854fdf27`), as its `VERSION` file
  says. Its C library, libc++, libc++abi and compiler-rt's built-in
  functions are in `pandoc.wasm`. Its `VERSION` doesn't name the build
  scripts' own commit (its `config: a2287c3041a3` is GNU config's, whose
  `config.guess` and `config.sub` they use); the source archive has
  haskell-wasm's published scripts from the same day,
  `881f679eed49fad24fe56609c1fea54f97580b37`, whose submodules are those
  three commits.
- libffi for wasm32-wasi, which ghc-wasm-meta's `setup.sh` puts beside
  wasi-sdk's C library.
- Tools, nothing of which is in `pandoc.wasm`: cabal-install 3.14.2.0,
  binaryen (`wasm-opt`) version 133, and Node.js 26.10.0, in which GHC
  runs Template Haskell while compiling.
- alex 3.5.4.2 and happy 2.2, which make Haskell code from grammars for
  some packages (toml-parser, for one) while they build. pandoc's makers
  have them from their Nix shell; `build.sh` builds them for Linux from
  the versions in cabal's plan (`sources/hackage-plan/`), with GHC 9.6.7
  for 64-bit Intel Linux as GHC's makers publish it on
  downloads.haskell.org (`sources/downloads/ghc-linux.tar.xz`, its source
  beside it as `ghc-linux-source.tar.xz`). The code they write comes from
  their own templates, in those sources; nothing that GHC compiles is in
  `pandoc.wasm`.

Each tool taken as its makers publish it is pinned by size and SHA-256.
Where its makers sign a list of checksums, `fetch-sources.mjs` also checks
that list's signature against their key, whose fingerprint is pinned, and
that the list gives the file the pinned SHA-256: GHC 9.6.7 and its source
(downloads.haskell.org's `SHA256SUMS`), cabal-install (the same, for
cabal-install 3.14.2.0) and Node.js's source (nodejs.org's
`SHASUMS256.txt`). The lists and their signatures are kept beside the
files, in the source archive. haskell-wasm's own builds (GHC for
WebAssembly, wasi-sdk, libffi, binaryen and its static Node.js) are
published with no signature: they are pinned by size and SHA-256, as
ghc-wasm-meta pins them.

`build.sh` installs them as ghc-wasm-meta's `setup.sh` does, with the same
settings, in the build folder.

## Which packages

pandoc's makers ran `cabal update` with no frozen plan, so the Hackage
packages were whatever cabal chose on the day (their release's files are
dated 2026-11-12, 03:24 UTC). `cabal.project.freeze` here is that plan:
cabal's choice from Hackage's index as of `2026-11-12T02:13:17Z`, written by

```sh
wasm32-wasi-cabal freeze --index-state=2026-11-12T03:00:00Z
```

in pandoc's source with the toolchain above. GHC writes each package's
name, version and build hash into the program; their `pandoc.wasm` names 71
such packages, and the hashes of this plan are the same for all 71, so it
is the plan they built. `toolkit.json` lists every package the plan links
into `pandoc-cli` (`cabal.units`), and `scripts/licenses.mjs` checks that
each has its licence and that the program names no package outside that
list.

## How it is built here

`build.sh`, on 64-bit Intel Linux:

1. installs the toolchain from `sources/downloads/`;
2. makes a package repository of its own (`file+noindex`) from
   `sources/hackage/`, every package as fetched, with the revision of its
   `.cabal` file that Hackage's index held at that time (38 of them have
   been revised, mostly to allow newer versions of `base`; `toolkit.json`
   pins each revision's SHA-256) and skylighting as patched, and from the
   six Git packages, with pandoc's patches applied; `sources/hackage-plan/`
   adds the 69 packages cabal's plan names that nothing links into
   `pandoc.wasm` (pandoc-server's, test and benchmark libraries, alex and
   happy), which cabal needs to settle the same plan;
3. builds alex and happy for Linux from that repository;
4. writes a `cabal.project` that is pandoc's, but takes those six packages
   from that repository rather than from Git, plus the frozen plan;
5. runs `cabal build pandoc-cli` and `wasm-opt -Oz`, as pandoc's
   `make pandoc.wasm` does.

## Syntax definitions taken out

skylighting 0.15.0.1 compiles syntax definitions from KDE's
syntax-highlighting into pandoc. `patches/pandoc/` takes 12 of them out of
its modules and `syntaxMap`, and removes their modules and XML from the
sources, so neither `pandoc.wasm` nor the source archive holds them:

- GPL-3.0-or-later: SystemVerilog;
- "GPL v2", which may mean version 2 only: R;
- the GNU Free Documentation License: Jira, MediaWiki;
- no licence stated anywhere: Eiffel, JavaScript, Makefile, Pike, Python,
  SQL (MySQL), SQL (PostgreSQL), Verilog.

pandoc converts code blocks in those languages without syntax colouring.
So it does code in a language whose definition includes one of them by
name, such as HTML with a script in it, LaTeX with a `pythoncode`
environment or Markdown with a Python block: skylighting can't finish
highlighting it, and pandoc warns that it could not highlight that block.
The names stay in those definitions, and in pandoc's own tables of
languages; only the definitions themselves are gone.
`scripts/licenses.mjs` stops the build if `pandoc.wasm` still holds any of
them (`cabal.removed` in `toolkit.json`). Every definition left is listed
in `syntax.json`, with its licence, and in the release's
`licenses/SYNTAX.md`.

## Building it again

From the source archive, on 64-bit Intel Linux with Node.js 24 or later
and GMP's library for building against (Ubuntu's `libgmp-dev`), which
GHC links alex and happy with:
put `sources/` at `work/pandoc/sources/` and run

```sh
node scripts/build.mjs pandoc wasm
```

The toolchain's own source is in the archive too, to build it rather
than use haskell-wasm's builds of it:

- GHC (`sources/ghc`), with every submodule its build for wasm32-wasi
  uses: the libraries built into `pandoc.wasm`, and Cabal, haskeline,
  hpc, semaphore-compat, terminfo, xhtml, hsc2hs and hpc's tool, which
  the compiler and its tools are built from;
- LLVM with clang, clang-tools-extra and lld, libc++, libc++abi and
  compiler-rt (`sources/llvm-project`), and LLVM's libc, whose shared
  number-parsing code libc++ compiles in; wasi-libc
  (`sources/wasi-libc`); and wasi-sdk's build scripts
  (`sources/wasi-sdk`), with GNU config (`sources/wasi-sdk/src/config`);
- libffi for wasm32-wasi at the commit its published build was made
  from (`sources/libffi-wasm`);
- binaryen at `version_133` (`sources/binaryen`);
- Node.js 26.10.0's source (`sources/downloads/nodejs-source.tar.xz`)
  and the scripts that built the static Node.js from it
  (`sources/node-static`);
- cabal-install 3.14.2.0 with Cabal, Cabal-syntax and
  cabal-install-solver (`sources/hackage-tools`); its other libraries
  are ordinary Hackage packages;
- which of these ghc-wasm-meta chose (`sources/ghc-wasm-meta`).

- GHC 9.6.7, which builds alex and happy, as published and as its source
  (`sources/downloads/ghc-linux.tar.xz` and `ghc-linux-source.tar.xz`).

Not in it: the systems GHC's makers and haskell-wasm built their tools on,
and the C compiler and GMP of the Linux machine that builds.
