#!/usr/bin/env bash
# Installs a project-local Node.js into .tools/node when the machine has none.
# This machine ships Bun but no node/npm, so package scripts need a real Node.
# The download is gitignored; nothing outside the project is modified.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_DIR="$ROOT/.tools/node"
VERSION="${NODE_VERSION:-v24.23.0}"

if [ -x "$NODE_DIR/node.exe" ] || [ -x "$NODE_DIR/bin/node" ]; then
  echo "Node already installed at $NODE_DIR"
  exit 0
fi

case "$(uname -s)" in
  MINGW* | MSYS* | CYGWIN*) OS=win; EXT=zip ;;
  Darwin) OS=darwin; EXT=tar.gz ;;
  Linux) OS=linux; EXT=tar.xz ;;
  *) echo "Unsupported operating system: $(uname -s)" >&2; exit 1 ;;
esac

case "$(uname -m)" in
  x86_64 | AMD64) ARCH=x64 ;;
  aarch64 | arm64 | ARM64) ARCH=arm64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

URL="https://nodejs.org/dist/$VERSION/node-$VERSION-$OS-$ARCH.$EXT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading $URL"
curl -fsSL "$URL" -o "$TMP/node.$EXT"

if [ "$EXT" = "zip" ]; then
  unzip -q "$TMP/node.$EXT" -d "$TMP"
else
  tar -xf "$TMP/node.$EXT" -C "$TMP"
fi

mkdir -p "$ROOT/.tools"
mv "$TMP/node-$VERSION-$OS-$ARCH" "$NODE_DIR"

if [ -x "$NODE_DIR/node.exe" ]; then
  "$NODE_DIR/node.exe" -v
else
  "$NODE_DIR/bin/node" -v
fi

echo "Installed. Add it to PATH for this shell:"
echo "  export PATH=\"$NODE_DIR:\$PATH\""
