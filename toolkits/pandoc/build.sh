#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds pandoc.wasm from source: pandoc 3.14 with the Haskell packages
# cabal.project.freeze pins, compiled with the WebAssembly toolchain
# ghc-wasm-meta ded427a58615 pins, then shrunk with wasm-opt -Oz, as
# pandoc's own release build does (toolkits/pandoc/BUILDING.md).
#
# Everything comes from SOURCES, which scripts/fetch-sources.mjs filled and
# checked: the toolchain as ghc-wasm-meta publishes it (sources/downloads,
# each at its pinned SHA-256), every Hackage package (sources/hackage, with
# skylighting patched: patches/pandoc/), and the six Git packages with
# pandoc's patches applied. Nothing is downloaded here. Run by
# scripts/build.mjs, which sets SOURCES, BUILD, STAGE and TARGET.
set -euo pipefail

[ "$TARGET" = wasm ] || { echo "No build for $TARGET" >&2; exit 1; }
[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || {
  echo "pandoc.wasm is built on 64-bit Intel Linux, with ghc-wasm-meta's toolchain for it." >&2
  exit 1
}
DL="$SOURCES/downloads"
# The PATH this started with: the tools for Linux below use it, not the
# WebAssembly toolchain's.
LINUX_PATH="$PATH"
# Runs a command for Linux, without the WebAssembly toolchain's compilers,
# flags and PATH set below.
for_linux() {
  env -u CC -u CXX -u LD -u AR -u NM -u RANLIB -u OBJCOPY -u OBJDUMP -u SIZE -u STRINGS -u STRIP \
    -u CC_FOR_BUILD -u LLC -u OPT \
    -u CONF_CC_OPTS_STAGE1 -u CONF_CC_OPTS_STAGE2 -u CONF_CXX_OPTS_STAGE1 -u CONF_CXX_OPTS_STAGE2 \
    -u CONF_GCC_LINKER_OPTS_STAGE1 -u CONF_GCC_LINKER_OPTS_STAGE2 PATH="$LINUX_PATH" "$@"
}
TOOLS="$BUILD/toolchain"
rm -rf "$BUILD"
mkdir -p "$TOOLS" "$STAGE"

# The toolchain, installed as ghc-wasm-meta's setup.sh installs it.
mkdir -p "$TOOLS/wasi-sdk" "$TOOLS/binaryen" "$TOOLS/nodejs" "$TOOLS/cabal/bin" "$BUILD/unpack"
tar -xzf "$DL/wasi-sdk.tar.gz" -C "$TOOLS/wasi-sdk" --no-same-owner --strip-components=1
unzip -q "$DL/libffi-wasm.zip" -d "$BUILD/unpack"
cp -a "$BUILD/unpack/out/libffi-wasm/include/." "$TOOLS/wasi-sdk/share/wasi-sysroot/include/wasm32-wasi"
cp -a "$BUILD/unpack/out/libffi-wasm/lib/." "$TOOLS/wasi-sdk/share/wasi-sysroot/lib/wasm32-wasi"
tar -xzf "$DL/binaryen.tar.gz" -C "$TOOLS/binaryen" --no-same-owner --strip-components=1
# Template Haskell runs in Node.js while compiling; nothing of it is in
# pandoc.wasm.
tar -xJf "$DL/nodejs.tar.xz" -C "$TOOLS/nodejs" --no-same-owner --strip-components=1
tar -xJf "$DL/cabal.tar.xz" -C "$TOOLS/cabal/bin" --no-same-owner cabal

export PATH="$TOOLS/wasm32-wasi-ghc/bin:$TOOLS/wasi-sdk/bin:$TOOLS/nodejs/bin:$TOOLS/binaryen/bin:$TOOLS/cabal/bin:$PATH"
export AR="$TOOLS/wasi-sdk/bin/llvm-ar" CC="$TOOLS/wasi-sdk/bin/wasm32-wasi-clang" CC_FOR_BUILD=cc \
  CXX="$TOOLS/wasi-sdk/bin/wasm32-wasi-clang++" LD="$TOOLS/wasi-sdk/bin/wasm-ld" \
  NM="$TOOLS/wasi-sdk/bin/llvm-nm" OBJCOPY="$TOOLS/wasi-sdk/bin/llvm-objcopy" \
  OBJDUMP="$TOOLS/wasi-sdk/bin/llvm-objdump" RANLIB="$TOOLS/wasi-sdk/bin/llvm-ranlib" \
  SIZE="$TOOLS/wasi-sdk/bin/llvm-size" STRINGS="$TOOLS/wasi-sdk/bin/llvm-strings" \
  STRIP="$TOOLS/wasi-sdk/bin/llvm-strip" LLC=/bin/false OPT=/bin/false
export CONF_CC_OPTS_STAGE2="-Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_CXX_OPTS_STAGE2="-fno-exceptions -Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_GCC_LINKER_OPTS_STAGE2="-Wl,--error-limit=0,--keep-section=ghc_wasm_jsffi,--keep-section=target_features,--stack-first,--strip-debug "
export CONF_CC_OPTS_STAGE1="$CONF_CC_OPTS_STAGE2" CONF_CXX_OPTS_STAGE1="$CONF_CXX_OPTS_STAGE2" \
  CONF_GCC_LINKER_OPTS_STAGE1="$CONF_GCC_LINKER_OPTS_STAGE2"

mkdir "$BUILD/unpack/ghc"
tar -xJf "$DL/wasm32-wasi-ghc.tar.xz" -C "$BUILD/unpack/ghc" --no-same-owner --strip-components=1
(cd "$BUILD/unpack/ghc" &&
  ./configure --host=x86_64-linux --target=wasm32-wasi --with-intree-gmp --with-system-libffi \
    --prefix="$TOOLS/wasm32-wasi-ghc" >/dev/null &&
  RelocatableBuild=YES make install >/dev/null)
rm -rf "$BUILD/unpack"
wasm32-wasi-ghc --info | grep -E '"(Project version|Project Git commit id)"'

# cabal, offline: a package repository of its own, made from
# sources/hackage, each package as it was fetched (with its pinned .cabal revision, and
# skylighting as patched), with ghc-wasm-meta's settings for a GHC with
# Template Haskell (cabal.th.config).
REPO="$BUILD/repository"
mkdir -p "$REPO"
# sources/hackage-plan holds the packages cabal's plan names but nothing
# links into pandoc.wasm (pandoc-server's, test and benchmark libraries):
# cabal needs them to settle the plan pandoc's makers had.
for from in hackage hackage-plan; do
  for dir in "$SOURCES/$from"/*/; do
    name="$(basename "$dir")"
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
      -czf "$REPO/$name.tar.gz" -C "$SOURCES/$from" "$name"
  done
done
# The Git packages, with pandoc's patches applied, as the packages they are.
for dir in conduit/conduit-extra ram streaming-commons xml/xml-conduit splitmix hslua/lua; do
  cabal_file="$(ls "$SOURCES/$dir"/*.cabal)"
  name="$(basename "$cabal_file" .cabal)"
  version="$(sed -n -E 's/^version:[[:space:]]*([0-9.]+).*/\1/Ip' "$cabal_file" | head -1)"
  mkdir -p "$BUILD/git/$name-$version"
  # Links followed: a package's LICENSE can be a link to its repository's.
  (cd "$SOURCES/$dir" && tar --exclude=.git --dereference -cf - .) | tar -xf - -C "$BUILD/git/$name-$version"
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
    -czf "$REPO/$name-$version.tar.gz" -C "$BUILD/git" "$name-$version"
done
export CABAL_DIR="$BUILD/cabal"
mkdir -p "$CABAL_DIR"
cat >"$CABAL_DIR/config" <<EOF
repository offline
  url: file+noindex://$REPO

executable-stripping: False
jobs: \$ncpus
library-stripping: False
minimize-conflict-set: True
optimization: True
shared: True
library-for-ghci: False
EOF
# alex and happy, which make Haskell code from grammars while building (in
# pandoc's own build they come with its Nix shell): built for this Linux,
# from the versions cabal's plan names, with GHC 9.6.7 for Linux as GHC's
# makers publish it (sources/downloads/ghc-linux.tar.xz, its checksum
# signed by them), installed in the build folder. Nothing it compiles is
# in pandoc.wasm.
mkdir -p "$BUILD/unpack/ghc-linux"
tar -xJf "$DL/ghc-linux.tar.xz" -C "$BUILD/unpack/ghc-linux" --no-same-owner --strip-components=1
(cd "$BUILD/unpack/ghc-linux" &&
  for_linux ./configure --prefix="$TOOLS/ghc-linux" >/dev/null &&
  for_linux make install >/dev/null)
rm -rf "$BUILD/unpack"
"$TOOLS/ghc-linux/bin/ghc" --version
command cabal update
for_linux "$TOOLS/cabal/bin/cabal" install --ignore-project --with-compiler="$TOOLS/ghc-linux/bin/ghc" \
  --install-method=copy --installdir="$TOOLS/native/bin" \
  --constraint='alex ==3.5.4.2' --constraint='happy ==2.2' alex happy
export PATH="$TOOLS/native/bin:$PATH"
alex --version
happy --version | head -1

cabal() {
  command cabal --with-compiler=wasm32-wasi-ghc --with-hc-pkg=wasm32-wasi-ghc-pkg \
    --with-hsc2hs=wasm32-wasi-hsc2hs --with-haddock=wasm32-wasi-haddock "$@"
}

# pandoc's cabal.project, without the Git packages it would fetch (they are
# in the repository above), and the frozen plan, without its index-state
# (the repository has no index).
PROJECT="$BUILD/project"
mkdir -p "$PROJECT"
{
  echo "packages: $SOURCES/pandoc"
  echo "          $SOURCES/pandoc/pandoc-lua-engine"
  echo "          $SOURCES/pandoc/pandoc-server"
  echo "          $SOURCES/pandoc/pandoc-cli"
  echo "active-repositories: offline"
  awk '
    /^packages:/ { skip_packages = 1; next }
    skip_packages && /^[[:space:]]/ { next }
    { skip_packages = 0 }
    /^[[:space:]]*source-repository-package/ { skip = 1; next }
    skip && /^[[:space:]]{4,}/ { next }
    skip && /^[[:space:]]*$/ { next }
    { skip = 0; print }
  ' "$SOURCES/pandoc/cabal.project"
  grep -v -E '^(active-repositories|index-state):' "$(dirname "$0")/cabal.project.freeze"
} >"$PROJECT/cabal.project"
cd "$PROJECT"
cabal build --dry-run pandoc-cli | tee "$BUILD/plan.txt"
cabal build pandoc-cli
wasm-opt -Oz "$(cabal list-bin pandoc-cli | tail -1)" -o "$STAGE/pandoc.wasm"
ls -l "$STAGE/pandoc.wasm"
sha256sum "$STAGE/pandoc.wasm"
