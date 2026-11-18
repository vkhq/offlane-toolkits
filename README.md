# Offlane Toolkits

Build scripts, pinned sources and CI for the toolkits that [Offlane](https://github.com/vkhq/offlane-app) downloads on demand: the programs and libraries behind its media, PDF, OCR and AI tools.

**This repository never contains binaries.** Every built toolkit is published only as an asset of a [GitHub Release](https://github.com/vkhq/offlane-toolkits/releases), next to a source archive of everything that went into it. Releases are immutable: once published, their files and tags can't change.

## Toolkits

| Toolkit | Contents | Status |
| --- | --- | --- |
| `media` | FFmpeg and FFprobe | planned |
| `pdf` | MuPDF | planned |
| `ocr` | Tesseract | planned |
| `ai` | whisper.cpp, llama.cpp and models | planned |

## Layout

```text
toolkits/<id>/      pins.json, build scripts, configure flags, checks and licence map
patches/<id>/       any change made to upstream code
scripts/            fetch sources, package, sign, make the source bundle
.github/workflows/  the reusable build and the release workflow
```

## Licences

The scripts in this repository are licensed under the [GNU General Public License v3.0 or later](LICENSE).

Each toolkit release carries its own licences: every zip includes a `licenses/` folder and a `SOURCE.md` naming the exact upstream versions, patches and configure flags used, and the release includes the matching source archive.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Working on this repository

Turn on the secret check before your first commit (needs [gitleaks](https://github.com/gitleaks/gitleaks#installing)):

```sh
git config core.hooksPath .githooks
```
