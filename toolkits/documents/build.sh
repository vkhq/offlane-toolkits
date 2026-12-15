#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Puts the documents toolkit together: office-convert (built here), the
# converter's jar without its PDF/A part, a Java runtime made with jlink
# from Temurin, and the Carlito and Caladea fonts. Run by scripts/build.mjs,
# which sets SOURCES, BUILD, STAGE and TARGET; fetch-sources.mjs has
# checked every download against its pinned SHA-256 and signature.
#
#   STAGE/bin/office-convert       the launcher
#   STAGE/lib/office-convert.jar   the converter
#   STAGE/runtime/                 Java 25, only the modules it needs
#   STAGE/fonts/                   Carlito and Caladea
set -euo pipefail

[ "$TARGET" = mac-arm64 ] || { echo "No build for $TARGET" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
downloads="$SOURCES/downloads"
setting() { node -e "const t = require('$here/toolkit.json'); console.log([].concat($1).join('$2'))"; }

# The launcher, with Ninja, so its compiled files are listed for the
# licence check.
cmake -S "$here/office-convert" -B "$BUILD/launcher" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0
cmake --build "$BUILD/launcher"
mkdir -p "$STAGE/bin"
cp "$BUILD/launcher/office-convert" "$STAGE/bin/"
strip -x "$STAGE/bin/office-convert"

# The runtime: only the modules the converter needs (its notes name five;
# running it showed java.logging too, for old PowerPoint files), without
# debug information, manuals or headers, and with a class-data archive so
# each conversion starts sooner. jlink makes it from the JDK itself.
mkdir -p "$BUILD/jdk"
tar -xzf "$downloads/OpenJDK25U-jdk_aarch64_mac_hotspot_25.0.5.1_2.tar.gz" -C "$BUILD/jdk"
jdk="$BUILD/jdk/jdk-25.0.5.1+2/Contents/Home"
"$jdk/bin/jlink" \
  --add-modules "$(setting 't.runtime.modules' ,)" \
  --strip-debug --no-man-pages --no-header-files --compress zip-9 \
  --generate-cds-archive \
  --output "$STAGE/runtime"
# keytool comes with java.base; nothing here uses it.
rm -f "$STAGE/runtime/bin/keytool"
"$STAGE/runtime/bin/java" --list-modules

# The converter, as its makers published it, less its PDF/A part (see
# toolkit.json's "jar"): zip -d leaves every other file as it was.
mkdir -p "$STAGE/lib"
cp "$downloads/stirling-office-convert-cli.jar" "$STAGE/lib/office-convert.jar"
remove=()
while IFS= read -r pattern; do remove+=("$pattern"); done < <(setting 't.jar.remove' '\n')
zip -q -d "$STAGE/lib/office-convert.jar" "${remove[@]}"

mkdir -p "$STAGE/fonts"
cp "$downloads"/Carlito-*.ttf "$downloads"/Caladea-*.ttf "$STAGE/fonts/"

# Signed ad hoc so it runs here (Apple silicon runs nothing unsigned);
# publishing signs every program and library with the Developer ID, the
# hardened runtime and java's entitlements (scripts/sign.mjs).
while IFS= read -r -d '' file; do
  if [ "$(head -c 4 "$file" | xxd -p)" = cffaedfe ]; then
    codesign --force --sign - "$file"
  fi
done < <(find "$STAGE" -type f -print0)
