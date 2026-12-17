# Contributing

Thanks for your interest in Offlane Toolkits.

Outside contributions will require signing the Offlane Contributor License Agreement. Until it is published, external pull requests are welcome for discussion but will not be merged.

- Individuals: [CLA.md](CLA.md)
- Contributors whose employer owns their work: [CLA-corporate.md](CLA-corporate.md)

The scripts in this repository are licensed under the [GNU General Public License v3.0 or later](LICENSE). Offlane stays available under the GPL-3.0-or-later whatever else is added.

Please never add built binaries, downloaded sources or signing keys to a pull request. Built toolkits are published only as release assets.

## Sources taken from this repository's copies

Some hosts often refuse or slow down GitHub's runners, so toolkit builds take what is pinned there from this repository's own copies, kept in releases named `sources-<n>`:

| Host | Pinned there | Copied as |
| --- | --- | --- |
| repo1.maven.org | Maven source jars, by size and SHA-256, with their makers' signatures | `sha256-<SHA-256>`, and `sha256-<SHA-256>.asc` |
| gitlab.haskell.org | Git submodules, by commit and Git tree | `tree-<tree>.tar.gz`: the commit's files, without `.git` |

`sources-1` holds Maven source jars and `sources-2` GHC's submodules found only on gitlab.haskell.org; the older `sources` holds a copy of ONNX Runtime's tree. A copy is checked against the same pins as the original whenever it is used, and one that doesn't match is refused; nothing is taken in its place. Two other sources come from copies the same way: GNU config, a submodule pinned from git.savannah.gnu.org, comes from a GitHub mirror when Savannah fails, checked against the same commit and tree; and ONNX Runtime, pinned from archive.softwareheritage.org, comes from a source archive this repository published when the archive refuses it, checked against the same tree.

Releases here can't change once published, so new copies go into a new release. **A change that pins something new from repo1.maven.org or gitlab.haskell.org** (most often a version bump) needs its copy made before it is merged, by someone on a Mac where the host answers:

```sh
node scripts/copy-to-release.mjs --dry-run <toolkit> <pin>...
node scripts/copy-to-release.mjs <toolkit> <pin>...
```

A pin is named as `toolkit.json` names it: a download's `file`, or a submodule's path in `submoduleCopies` (with its `commit` and `tree` already pinned). The script fetches each from its own host, checks it as a build would, and refuses anything that isn't what was pinned. It leaves out what a release of copies holds already, and puts the rest into the next free `sources-<n>`, made as a draft, filled, then published; each file is then downloaded again and checked. `--dry-run` does all but make the release. `--from <url>` fetches a single submodule from another URL than its source's `.gitmodules` gives. It needs `git`, `curl`, `gpg` and `gh`, signed in to an account that may publish releases here.

It ends by saying what to write in `toolkit.json`: for a Maven jar in a release after `sources-1`, `"copy": "sources-<n>"`; for a submodule, the tarball's `sha256` and `url`. Commit that with the change.
