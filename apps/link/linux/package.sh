#!/usr/bin/env bash
# Builds the Linux package of SuperAgent Link: SuperAgentLink-linux.tar.gz (Link's own files, no dependencies),
# install.sh, and their checksums, in apps/link/dist-linux. Usage: linux/package.sh <version>
set -euo pipefail
VERSION="${1:?version, for example 0.1.48}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$HERE/dist-linux"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/app" "$OUT"
for file in "$HERE"/*.mjs; do
  case "$file" in *.test.mjs) continue ;; esac
  cp "$file" "$STAGE/app/"
done
cp "$HERE/README.md" "$STAGE/app/"
# The tray icon for desktops (linux/tray.py and its icons).
mkdir -p "$STAGE/app/linux/icons"
cp "$HERE/linux/tray.py" "$STAGE/app/linux/"
cp "$HERE"/linux/icons/*.svg "$STAGE/app/linux/icons/"
printf '%s\n' "$VERSION" > "$STAGE/app/VERSION"
tar -C "$STAGE" -czf "$OUT/SuperAgentLink-linux.tar.gz" app
cp "$HERE/linux/install.sh" "$OUT/install.sh"
(cd "$OUT" && sha256sum SuperAgentLink-linux.tar.gz install.sh > SHA256SUMS-linux.txt)
echo "Built $OUT/SuperAgentLink-linux.tar.gz ($VERSION)"
