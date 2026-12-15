#!/bin/zsh
# Installs rexurrect.
#   ./install.sh                  CLI + Rexurrect.app (the app turns on auto-save and Open at Login;
#                                 System Settings shows its schedules as one "Rexurrect" switch)
#   ./install.sh --cli            CLI + auto-save every 15 minutes, no app (no Swift toolchain needed)
#   ./install.sh --auto-restore   also resume the panes by itself at login after a reboot,
#                                 for a Mac nobody sits at (a Mac mini that loses power)
# Flags combine: ./install.sh --cli --auto-restore
set -euo pipefail
repo=${0:A:h}
bin_dir="$HOME/.local/bin"
state_dir="$HOME/.local/state/rexurrect"
agents_dir="$HOME/Library/LaunchAgents"
label_prefix=io.github.charlesrhoward.rexurrect
want_app=1
want_auto_restore=0
for arg in "$@"; do
  case $arg in
    --cli) want_app=0 ;;
    --auto-restore) want_auto_restore=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

node_version=$(PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" node -v 2>/dev/null || echo none)
if [[ $node_version == v22.[0-5].* || ( $node_version != v2[2-9].* && $node_version != v[3-9][0-9].* ) ]]; then
  echo "rexurrect needs Node 22.6+ (type stripping and node:sqlite). Found: $node_version" >&2
  exit 1
fi

mkdir -p "$bin_dir" "$state_dir" "$agents_dir"

# Writes a LaunchAgent that runs `rexurrect <command>` and (re)loads it.
install_agent() {
  local name=$1 command=$2 schedule=$3
  local label="$label_prefix.$name" plist="$agents_dir/$label_prefix.$name.plist"
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$bin_dir/rexurrect-run</string><string>$command</string></array>
  $schedule
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$state_dir/$name.log</string>
  <key>StandardErrorPath</key><string>$state_dir/$name.log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "Loaded LaunchAgent $label"
}

if (( want_app )); then
  # The app registers its own copies of both agents (one "Rexurrect" switch in System
  # Settings) and moves any loose ones from an older install into itself.
  if (( want_auto_restore )); then defaults write io.github.charlesrhoward.rexurrect wantsAutoRestore -bool true; fi
  "$repo/app/build.sh"
else
  if xcode-select -p >/dev/null 2>&1; then
    clang -Wall -Wextra -O2 "$repo/bin/rexurrect-argv.c" -o "$bin_dir/rexurrect-argv.$$"
    mv "$bin_dir/rexurrect-argv.$$" "$bin_dir/rexurrect-argv"
  else
    echo "Command Line Tools unavailable. Codex launch options will not be copied." >&2
  fi
  cp "$repo/bin/rexurrect.ts" "$repo/bin/rexurrect-run" "$bin_dir/"
  ln -sf "$bin_dir/rexurrect-run" "$bin_dir/rexurrect"
  echo "Installed $bin_dir/rexurrect"
  install_agent autosave save "<key>StartInterval</key><integer>900</integer><key>RunAtLoad</key><false/><key>LowPriorityIO</key><true/>"
  if (( want_auto_restore )); then install_agent autorestore autorestore "<key>RunAtLoad</key><true/>"; fi
fi
