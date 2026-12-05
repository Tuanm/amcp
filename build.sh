#!/bin/sh
# Compile amcp into standalone executables (no Bun needed on the target).
#   sh build.sh              -> dist/amcp-linux-x64 and dist/amcp-darwin-arm64
#   sh build.sh bun-linux-x64   (one target)
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$PATH"
mkdir -p dist
targets="${*:-bun-linux-x64 bun-darwin-arm64}"
for t in $targets; do
  out="dist/amcp-${t#bun-}"
  bun build --compile --minify --target="$t" amcp.ts --outfile "$out"
  echo "built $out"
done
