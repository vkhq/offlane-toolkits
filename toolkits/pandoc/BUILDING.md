# How pandoc.wasm was built

`pandoc.wasm` is copied, not built: it is the file in `pandoc-3.14-wasm.zip`
from pandoc's 3.14 release, unchanged. This says how pandoc's makers built
it, so it can be built again from the source archive beside each release.

## What they ran

pandoc 3.14 (commit `3dde36a9ddd68b8677397d9c59c891d9b8763b89`) builds it in
its CircleCI release workflow (`.circleci/config.yml`, jobs `wasm_deps` and
`wasm`), on 64-bit Arm Linux, in a shell with the toolchain its `flake.lock`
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

ghc-wasm-meta `ded427a58615` pins, for 64-bit Arm Linux:

- GHC 9.14.1.20260731 for `wasm32-wasi`, with GMP for big numbers
  (`wasm32-wasi-ghc-gmp-aarch64-linux-9.14`), built from haskell-wasm's GHC
  at `e8c751198a5123e81eabbc3aaea1272bac43271c`, which the compiler
  reports as its commit. Its runtime and libraries, and GMP 6.3.0 (from
  `libraries/ghc-internal/gmp/gmp-tarballs`), are in `pandoc.wasm`.
- wasi-sdk 29.0 (LLVM 21.1.8 from haskell-wasm's llvm-project
  `abacb164cdfb155c778c9fd197682353415bce5b`, wasi-libc
  `951e93b336cb0ffac3ab2874640b70ed854fdf27`), as its `VERSION` file
  says. Its C library, libc++, libc++abi and compiler-rt's built-in
  functions are in `pandoc.wasm`. Its `VERSION` names the build scripts'
  commit as `a2287c3041a3`, which haskell-wasm no longer publishes; the
  source archive has their published scripts from the same day,
  `881f679eed49fad24fe56609c1fea54f97580b37`.
- cabal-install 3.14.2.0 and binaryen (`wasm-opt`) version 133: tools,
  nothing of which is in `pandoc.wasm`.

## Which packages

Their build ran `cabal update` with no frozen plan, so the Hackage
packages are whatever cabal chose on the day (the zip's files are dated
2026-11-12, 03:24 UTC). `cabal.project.freeze` here is that plan: cabal's
choice from Hackage's index as of `2026-11-12T02:13:17Z`, written by

```sh
wasm32-wasi-cabal freeze --index-state=2026-11-12T03:00:00Z
```

in pandoc's source with the toolchain above. GHC writes each package's
name, version and build hash (which covers its flags and all it depends on)
into the program, and `pandoc.wasm` names 71 such packages: the hashes of
this plan are the same for all 71, so it is the plan they built.
`toolkit.json` lists every package the plan links into `pandoc-cli`
(`copied.units`), and `scripts/licenses.mjs` checks that each has its
licence and that the program names no package outside that list.

## Building it again

From the source archive: install the toolchain ghc-wasm-meta `ded427a58615`
pins (`sources/ghc-wasm-meta/setup.sh`, or build it from `sources/ghc`,
`sources/llvm-project`, `sources/wasi-libc` and `sources/wasi-sdk`); put
`toolkits/pandoc/cabal.project.freeze` in `sources/pandoc/`; and run, in
`sources/pandoc/`:

```sh
wasm32-wasi-cabal build pandoc-cli
wasm-opt -Oz "$(wasm32-wasi-cabal list-bin pandoc-cli | tail -1)" -o pandoc.wasm
```

The Hackage packages are in `sources/hackage/`, each with the revision of
its `.cabal` file that Hackage's index held at that time in place of the
one in its tarball, as cabal uses it (38 of them have been revised, mostly
to allow newer versions of `base`; `toolkit.json` pins each revision's
SHA-256), and the Git packages, with
pandoc's patches applied, in `sources/conduit`, `sources/ram`,
`sources/streaming-commons`, `sources/xml`, `sources/splitmix` and
`sources/hslua`, so no download is needed: point cabal at them with a
`cabal.project.local` (`packages: ../hackage/*/*.cabal ../conduit/conduit-extra …`),
or let it fetch the same pinned versions.
