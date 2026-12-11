#!/usr/bin/env bash
# Installs or updates SuperAgent Link on Linux (Ubuntu / Debian), for the account that runs it. No root needed for
# Link itself; the system packages for the employees' screen are installed with sudo when they are missing.
#
#   curl -fsSL https://github.com/robinAKL/superagent/releases/download/link-latest/install.sh | bash
#
# SUPERAGENT_LINK_VERSION=0.1.48 picks a version; SUPERAGENT_SKIP_PACKAGES=1 leaves the system packages alone.
set -euo pipefail

REPO="robinAKL/superagent"
VERSION="${SUPERAGENT_LINK_VERSION:-latest}"
if [ "$VERSION" = "latest" ]; then TAG="link-latest"; else TAG="link-v$VERSION"; fi
BASE="https://github.com/$REPO/releases/download/$TAG"
DIR="${XDG_DATA_HOME:-$HOME/.local/share}/superagent-link"
BIN="$HOME/.local/bin"
PACKAGES="xvfb xauth xdotool wmctrl imagemagick xclip openbox x11vnc"

say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || fail "This installer is for Linux."
case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) fail "Unsupported processor: $(uname -m)" ;;
esac
command -v curl >/dev/null || fail "curl is needed: sudo apt install -y curl"
command -v tar >/dev/null || fail "tar is needed."

# 1. The employees' screen: a virtual display, a window manager, the input tools, and VNC to look at it.
if [ "${SUPERAGENT_SKIP_PACKAGES:-0}" != "1" ] && command -v apt-get >/dev/null && command -v dpkg >/dev/null; then
  MISSING=""
  for package in $PACKAGES; do
    dpkg -s "$package" >/dev/null 2>&1 || MISSING="$MISSING $package"
  done
  if [ -n "$MISSING" ]; then
    say "Installing system packages:$MISSING"
    if ! { sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y $MISSING; }; then
      say "! The packages were not installed. Install them later with: sudo apt install -y$MISSING"
    fi
  fi
elif [ "${SUPERAGENT_SKIP_PACKAGES:-0}" != "1" ]; then
  say "! Not a Debian/Ubuntu system: install these yourself: $PACKAGES"
fi

mkdir -p "$DIR" "$BIN"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 2. Node.js 22 or newer: the one on this computer, or Link's own copy from nodejs.org (checksum verified).
NODE=""
if command -v node >/dev/null && [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 22' 2>/dev/null)" = "true" ]; then
  NODE="$(command -v node)"
elif [ -x "$DIR/node/bin/node" ] && [ "$("$DIR/node/bin/node" -p 'Number(process.versions.node.split(".")[0]) >= 22' 2>/dev/null)" = "true" ]; then
  NODE="$DIR/node/bin/node"
else
  say "Getting Node.js 22…"
  NODE_BASE="https://nodejs.org/dist/latest-v22.x"
  curl -fsSL "$NODE_BASE/SHASUMS256.txt" -o "$TMP/node.sums"
  NODE_FILE="$(grep -o "node-v[0-9.]*-linux-$ARCH\.tar\.gz" "$TMP/node.sums" | head -n 1)"
  [ -n "$NODE_FILE" ] || fail "Could not find Node.js for linux-$ARCH."
  curl -fsSL "$NODE_BASE/$NODE_FILE" -o "$TMP/$NODE_FILE"
  (cd "$TMP" && grep " $NODE_FILE\$" node.sums | sha256sum -c - >/dev/null) || fail "The Node.js download did not match its checksum."
  rm -rf "$DIR/node"
  mkdir -p "$DIR/node"
  tar -xzf "$TMP/$NODE_FILE" -C "$DIR/node" --strip-components=1
  NODE="$DIR/node/bin/node"
fi

# 3. Link itself.
say "Getting SuperAgent Link ($TAG)…"
curl -fsSL "$BASE/SuperAgentLink-linux.tar.gz" -o "$TMP/SuperAgentLink-linux.tar.gz"
curl -fsSL "$BASE/SHA256SUMS-linux.txt" -o "$TMP/SHA256SUMS-linux.txt"
(cd "$TMP" && grep ' SuperAgentLink-linux.tar.gz$' SHA256SUMS-linux.txt | sha256sum -c - >/dev/null) || fail "The download did not match its checksum."
rm -rf "$DIR/app.new"
mkdir -p "$DIR/app.new"
tar -xzf "$TMP/SuperAgentLink-linux.tar.gz" -C "$DIR/app.new" --strip-components=1
rm -rf "$DIR/app.old"
[ -d "$DIR/app" ] && mv "$DIR/app" "$DIR/app.old"
mv "$DIR/app.new" "$DIR/app"
rm -rf "$DIR/app.old"

cat > "$BIN/superagent-link" <<WRAPPER
#!/bin/sh
exec "$NODE" "$DIR/app/cli.mjs" "\$@"
WRAPPER
chmod +x "$BIN/superagent-link"

say "SuperAgent Link $("$BIN/superagent-link" version) is installed."
# An update: the running service picks up the new files.
if command -v systemctl >/dev/null && systemctl --user is-enabled superagent-link >/dev/null 2>&1; then
  "$BIN/superagent-link" service install >/dev/null 2>&1 && say "The service was restarted with the new version."
else
  say ""
  say "Next: superagent-link setup"
  case ":$PATH:" in
    *":$BIN:"*) ;;
    *) say "(If the command is not found, use the full path: $BIN/superagent-link setup)" ;;
  esac
fi
