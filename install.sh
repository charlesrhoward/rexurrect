#!/bin/zsh
# Installs the rexurrect CLI into ~/.local/bin and builds Rexurrect.app into ~/Applications.
#   ./install.sh          CLI + app
#   ./install.sh --cli    CLI only (no Swift toolchain needed)
set -euo pipefail
repo=${0:A:h}
bin_dir="$HOME/.local/bin"

node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if (( node_major < 22 )); then
  echo "rexurrect needs Node 22.18+ (type stripping and node:sqlite). Found: $(node -v 2>/dev/null || echo none)" >&2
  exit 1
fi

mkdir -p "$bin_dir"
cp "$repo/bin/rexurrect.ts" "$repo/bin/rexurrect-run" "$bin_dir/"
ln -sf "$bin_dir/rexurrect-run" "$bin_dir/rexurrect"
echo "Installed $bin_dir/rexurrect"

[[ ${1:-} == --cli ]] && exit 0
"$repo/app/build.sh"
