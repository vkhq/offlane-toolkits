# Offlane Toolkits

Build scripts, pinned sources and CI for the toolkits that [Offlane](https://github.com/vkhq/offlane-app) downloads on demand: the programs and libraries behind its media, text and speech tools when a person chooses them over macOS's own.

**This repository never contains binaries.** Every built toolkit is published only as an asset of a [GitHub Release](https://github.com/vkhq/offlane-toolkits/releases), next to a source archive of everything that went into it. Releases are immutable: once published, their files and tags can't change.

## Toolkits

| Toolkit | Contents | For | Status |
| --- | --- | --- | --- |
| `whisper` | whisper.cpp 1.9.6 (`whisper-cli`) | Transcribe | builds |
| `llama` | llama.cpp 1.1.0 (`llama-completion`, `llama-tokenize`) | Summarize | builds |
| `tesseract` | Tesseract 5.5.5 with Leptonica 1.87.0 and libpng 1.6.59 | Extract Text | builds |
| `translation` | Mozilla's translation engine (Bergamot 0.6.0, with Marian), as WebAssembly | Translate | builds |
| `onnxruntime` | ONNX Runtime 1.31.1 (library, CPU only) and `ort-run` | Remove Background | builds; its source comes from Software Heritage's archive, as Microsoft's repository is gone, or, when the archive refuses it, from this toolkit's first published source archive, checked against the same Git tree |
| `raw` | `offlane-raw`, made with LibRaw 0.22.3 and libjpeg-turbo 3.2.1 | camera RAW files, in the Media toolkit | builds |
| `documents` | Stirling Office Convert 0.5.0, a Java 25 runtime made from Eclipse Temurin 25.0.5.1, the Carlito and Caladea fonts, and `office-convert` | Office files to PDF and back, and PDF/A copies | builds |
| `pandoc` | pandoc 3.14, as WebAssembly, without 12 syntax definitions whose licences Offlane can't pass on | converting documents (Word, OpenDocument, RTF, HTML, Markdown, EPUB and more) | builds; the toolchain's sources come from gitlab.haskell.org or, when it refuses them or doesn't answer, from this repository's copies of the same commits (see below), all but GHC's so far; GNU config, a submodule of wasi-sdk's build scripts, comes from Savannah or, when Savannah fails, from a GitHub mirror, checked against the same commit and Git tree |
| `media` | FFmpeg and FFprobe | media tools | planned |

Each is built for Apple silicon Macs (`mac-arm64`), macOS 12 or later, except `translation` and `pandoc`, each one WebAssembly build for every Mac. `pandoc` is built on Linux, from pandoc's source, its pinned Haskell packages and the WebAssembly toolchain pandoc's own build uses (`toolkits/pandoc/BUILDING.md`); it runs in Node.js 24 or later, and in Electron 44's Node.js. The build scripts also know `mac-x64` (Intel Macs, built on an Intel runner); add it to a toolkit's `targets` to build it.

## Models

Models aren't built: they are copied unchanged from their makers. `models/<family>.json` pins each file (where its maker publishes it, at a fixed revision, with its size and hash) with the licence's full text and the makers' cards, written by `scripts/pin-models.mjs`. The **Models** workflow checks every file against its pin and every licence against what its maker says (the model card, the repository's licence, or the maker's own words), and publishes a family as `models-<family>-<version>-r<build>`, with `manifest.json`, `SHA256SUMS` and `SOURCE.md`. A file over GitHub's 2 GiB limit is published in parts, with each part's and the whole file's SHA-256.

| Family | What | Licence |
| --- | --- | --- |
| `whisper` | Whisper Base, Small, Large v3 Turbo (5-bit), in ggml | MIT (OpenAI) |
| `birefnet` | BiRefNet Lite, in ONNX | MIT |
| `qwen` | Qwen3.5 4B, 4-bit GGUF | Apache-2.0 (Qwen) |
| `tessdata-fast`, `tessdata-best` | Tesseract's language and script files | Apache-2.0 |
| `translation-models` | Mozilla's translation models, every direction to and from English | MPL-2.0 |

## Layout

```text
toolkits/<id>/      toolkit.json (sources, downloads, licences, checks), build.sh, check.sh, notices.txt
models/             <family>.json: every model file, pinned, with its licence
patches/<id>/       any change made to upstream code, each saying why at its top
licenses/           licence texts for parts whose project isn't fetched whole
scripts/            fetch sources, build, check licences, check, sign, pack, notarize, publish
.github/workflows/  toolkit.yml: a branch push builds only the toolkits it changes; publishes by hand from main
```

## Building one

Needs CMake, Ninja and Node.js (and Xcode for the Mac toolkits):

```sh
node scripts/fetch-sources.mjs whisper
node scripts/build.mjs whisper mac-arm64
node scripts/licenses.mjs whisper mac-arm64
node scripts/check.mjs whisper mac-arm64
```

## Copies of sources

A Git source whose host is often out of reach can name this repository's own copy of its pinned commit (`toolkit.json`'s `copy`, next to the source): a tarball on the **Source copies** release (tag `sources`), pinned by size and SHA-256, with the commit's Git tree hash, the commit each submodule the commit records is linked to (`gitlinks`), and the tree of each submodule the source fetches (`submodules`). `scripts/fetch-sources.mjs` fetches the source from its own host first; only when the host refuses it or doesn't answer in time does it take the copy, check it against its size and SHA-256, unpack it and check the folder against the commit's tree and each submodule against its own. Anything else is refused, and the log names where each source came from. A host that gives another commit than the pinned one is refused too, and never replaced by the copy. A copy that is pinned but not on the release (or not yet) stops the fetch with a message saying so; nothing is taken in its place. The folder of a submodule the source doesn't fetch must be empty in a copy, as no tree covers it.

`scripts/source-copy.mjs` makes a copy from any host that has the pinned commit (such as a mirror; the commits are Git's own hashes, and the copy is checked against the tree all the same), as Git stores it, the same file each time, and checks it as a fetch would:

```sh
node scripts/source-copy.mjs pandoc wasi-sdk https://github.com/haskell-wasm/wasi-sdk.git src/config=https://github.com/autotools-mirror/config.git
gh release upload sources out/wasi-sdk-<commit>.tar.gz
```

If it prints another size or SHA-256 than `toolkit.json` pins (another tar or gzip can pack the same tree into other bytes), its tree is still the pinned one: pin the new size and SHA-256 with it.

## Publishing

Run the **Toolkit** workflow from `main` with *publish* on. It builds every target, checks it, then, in the `release` environment (which needs approval), takes each build job's files as they were made (each checked against the SHA-256 its build job wrote, before anything signs or packs it), signs each Mac program and library with the Developer ID and the hardened runtime (with only the entitlements `toolkit.json` names, each file saying why: `documents`' `java` has `allow-jit`, for its JIT compiler), notarizes it, and publishes `<toolkit>-<version>-r<build>` with a zip per target, the source archive, `manifest.json` and `SHA256SUMS`. A WebAssembly build (`translation`, `pandoc`) is not signed or run on the Mac: it is packed as its build job made it, and nothing is fetched, patched or built for it there; sources are fetched on the Mac only to check the Mac programs again once signed. A published build is never replaced: a rebuild gets the next build number.

The `release` environment's secrets: `APPLE_DEVELOPER_ID_P12` (the Developer ID Application certificate and its key, base64) and `APPLE_DEVELOPER_ID_P12_PASSWORD`; `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` (an App Store Connect API key, for notarizing).

## Licences

The scripts in this repository are licensed under the [GNU General Public License v3.0 or later](LICENSE).

Each toolkit release carries its own licences: every zip includes a `licenses/` folder and a `SOURCE.md` naming the exact upstream versions, patches and configure flags used, and the release includes the matching source archive.

What a toolkit may contain, and how that is kept true:

- **Only these licences:** MIT, MIT-0, Apache-2.0 (with or without the LLVM exception), BSD-2-Clause, BSD-3-Clause, MPL-2.0, Zlib, libpng-2.0, BSL-1.0, Unlicense, CC0-1.0, NCSA and IJG; and a few older permissions, each read and named in `scripts/licenses.mjs`, that ask nothing, or only that their notice go with every copy (it does, word for word). Never GPL code, but for the two exceptions below. `scripts/licenses.mjs` refuses any other.
- **LGPL 2.1 only in a program of its own,** never in a library that the app or another toolkit would link. Its zip says how to build the program again with another version of that library (`licenses/REBUILDING.txt`), and its source archive holds everything that needs. Only `raw` has any: LibRaw.
- **A Java runtime under GPL-2.0 with the Classpath exception (`GPL-2.0-only WITH Classpath-exception-2.0`) only as a program of its own, in the `documents` toolkit only, never linked into anything.** It sits in a folder of its own (`runtime/`), which its entry in `toolkit.json` names; the entry covers no compiled file; every notice in the runtime's `legal/` folder is listed as reviewed, so a new one stops the build; and no program or library outside that folder links to anything but macOS. Its source is in the source archive beside the release. A GPL library anywhere else, the runtime's licence on anything but the runtime, and the runtime in any other toolkit are refused, and `scripts/licenses.test.mjs` shows it.
- **The other exception: pandoc's program,** as a separate download of its own in the `pandoc` toolkit only, never linked into anything: pandoc built here as WebAssembly with cabal, which Offlane runs as a program. pandoc itself is GPL-2.0-or-later, but pandoc.wasm is passed on under GPL-3.0-or-later because of J: skylighting compiles in J's syntax definition, which is GPL-3.0-or-later, so the program as a whole can only be passed on under that licence, which is also Offlane's own. The licence list in its zip says so on its first line. With it, in that toolkit only, the licences of the parts built into it that the list above doesn't name, each read: the GPL and LGPL versions that GPL-3.0-or-later can hold (LGPL parts carried under the GPL), ISC, WTFPL, CC-BY-SA-3.0 (citation styles and locales) and Unicode-3.0 (Unicode's data); and, for syntax definitions only, "no licence stated anywhere" (23 of them; see below). The exception names exactly the licences pandoc holds, no more: `scripts/licenses.test.mjs` checks each is used there. GPL of any version in any other toolkit, a GPL library beside pandoc, GPL-2.0-only, GPL-3.0-only and the GNU FDL even in `pandoc`, and AGPL anywhere are refused; `scripts/licenses.test.mjs` checks that. Its release carries pandoc's complete corresponding source: pandoc at its tag, every package, the compiler, C library and runtime built into it, from their makers, and the toolchain that built it.
- **Syntax definitions taken out of pandoc:** skylighting, which pandoc highlights code with, is patched (`patches/pandoc/`) to leave out 12 definitions whose licences Offlane can't pass on: SystemVerilog (GPL-3.0-or-later), R ("GPL v2", maybe version 2 only), Jira and MediaWiki (GNU FDL), and Eiffel, JavaScript, Makefile, Pike, Python, SQL (MySQL), SQL (PostgreSQL) and Verilog (no licence stated anywhere); code in those languages converts without colouring. Only those 12 are taken out: the 23 others that state no licence (ada, c, coldfusion, cs, debiancontrol, desktop, diff, dot, gd-script, idl, lua, matlab, noweb, objectivec, objectivecpp, opencl, pascal, php, postscript, rest, sci, sgml, vhdl) stay, each marked "no licence stated anywhere" in `licenses/SYNTAX.md`, and so does J. `toolkit.json` lists them (`cabal.removed`), each with why, and the licence check stops if the built `pandoc.wasm` still holds any of them (its file's name, as skylighting stores it; and its language's name, unless the entry says which part left in still names that language, as LaTeX's definition names SystemVerilog), or if a source still carries one.
- **CDDL-1.1 only for a library inside the `documents` toolkit's Java archive** (Stirling Office Convert's, whose PDF/A part uses JAXB, JavaBeans Activation and istack-commons), never for compiled code or a program or library of its own, and never in another toolkit. Each such library is listed with its licence, its text is shipped, and its source is in the source archive, as CDDL asks. `scripts/licenses.test.mjs` shows CDDL refused anywhere else.
- **OFL-1.1 for fonts only:** an entry under it lists the font files it covers (`.ttf`, `.otf`, `.ttc`) and nothing else, and every font staged must be listed.
- **Every file in a Java archive is accounted for.** A toolkit that ships a jar lists every library in it (`toolkit.json`'s `jar`): which files are its, by package and path; its Maven description in the jar, at its version; its licence, and where that was settled. A file no library claims, a library the jar describes that isn't listed or is at another version, a licence that isn't allowed (a jar is linked into what loads it, so neither LGPL nor the runtime's licence; CDDL-1.1 only as above), or a licence or notice file in the jar that isn't shipped stops the build. Each library's texts go into `licenses/jar/`.
- **Files taken as their makers publish them** (`toolkit.json`'s `downloads`) are pinned by size and SHA-256, and those their makers sign are checked against the key whose fingerprint is pinned: a signature of the file itself, or a signed list of checksums (`checksums`: such as `SHA256SUMS` or `SHASUMS256.txt`), whose signature must be by that key and which must give the file its pinned SHA-256 (`scripts/signed.test.mjs`).
- **Every compiled file is accounted for.** The build keeps the list of every file the compiler read; each must be covered by a licence in the toolkit's `toolkit.json`, or the build stops.
- **What a Haskell program holds is accounted for.** `pandoc` is built with cabal, not Ninja: its `toolkit.json` lists every package linked into it (`cabal.units`), each with its licence, and the check stops if the program names a package that list doesn't. The syntax definitions it compiles in are listed one by one in `toolkits/pandoc/syntax.json`, each with its licence, where it came from and its notices; one that is new, or states another licence or a new notice, stops the check until a person has read it. A syntax definition that states no licence, and that no file of the project it came from grants one to, is listed as "no licence stated anywhere", never given a licence it doesn't have; only `pandoc` may hold such a definition, and `scripts/licenses.test.mjs` checks that every other toolkit refuses it.
- **Every notice has been read.** Every copyright or licence line in those files must be in the toolkit's `notices.txt`, so a new upstream version that brings in someone else's code stops the build until a person has read the new lines and listed the licence they need.
- **Apache-2.0's NOTICE files** above any compiled file must be listed, so they are shipped.
- **Each zip carries** every licence's full text, `licenses/NOTICES.txt` (every copyright line in the compiled code) and `SOURCE.md`; **each release carries** the complete source as built, so the source of MPL-2.0 code (Bergamot, Eigen, and Saxon-HE, Rhino and veraPDF in `documents`), of CDDL-1.1 code and of the Java runtime is always beside the binary.
- **Patches** in `patches/` are under the licence of the file they change.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Working on this repository

Turn on the secret check before your first commit (needs [gitleaks](https://github.com/gitleaks/gitleaks#installing)):

```sh
git config core.hooksPath .githooks
```
