#!/bin/zsh
# Installs or updates rexurrect. Safe to rerun: it changes only what is out of date.
#   ./install.sh                  Rexurrect.app + CLI. The app turns on auto-save and Open at Login; System Settings
#                                 shows its schedules as one "Rexurrect" switch. Without a Swift toolchain, or on a
#                                 Mac that already runs the CLI alone, it installs the CLI alone.
#   ./install.sh --cli            CLI + auto-save every 15 minutes, no app (no Swift toolchain needed)
#   ./install.sh --app            the app, even on a Mac that runs the CLI alone today
#   ./install.sh --auto-restore   also resume the panes by itself at login after a reboot,
#                                 for a Mac nobody sits at (a Mac mini that loses power)
#   ./install.sh --update         pull the latest rexurrect into this checkout first (what `rexurrect update` runs)
#   ./install.sh --rebuild        rebuild the app even when its source has not changed
# Flags combine: ./install.sh --cli --auto-restore
set -euo pipefail
repo=${0:A:h}
bin_dir="$HOME/.local/bin"
state_dir="$HOME/.local/state/rexurrect"
agents_dir="$HOME/Library/LaunchAgents"
app="$HOME/Applications/Rexurrect.app"
label_prefix=io.github.charlesrhoward.rexurrect
uid=$(id -u)
mode=auto want_auto_restore=0 want_update=0 want_rebuild=0
pass=()
for arg in "$@"; do
  case $arg in
    --cli) mode=cli; pass+=("$arg") ;;
    --app) mode=app; pass+=("$arg") ;;
    --auto-restore) want_auto_restore=1; pass+=("$arg") ;;
    --rebuild) want_rebuild=1; pass+=("$arg") ;;
    --update) want_update=1 ;;
    -h|--help) sed -n '2,/^set /{/^set /d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 1 ;;
  esac
done

version() { git -C "$repo" log -1 --format='%h (%cs)' 2>/dev/null || echo "unknown version"; }

# ---------------------------------------------------------------- update this checkout, then run the new installer
if (( want_update )); then
  git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || { echo "$repo is not a git checkout, so it cannot update itself. Clone https://github.com/charlesrhoward/rexurrect" >&2; exit 1; }
  before=$(git -C "$repo" rev-parse HEAD)
  if ! pulled=$(git -C "$repo" pull -q --ff-only 2>&1); then
    echo "Could not update $repo (offline, local changes that conflict with the update, or a branch that moved away from GitHub's main). Git said:" >&2
    print -r -- "$pulled" | tail -3 | sed 's/^/  /' >&2
    exit 1
  fi
  if [[ "$(git -C "$repo" rev-parse HEAD)" == "$before" ]]; then echo "Already the latest: $(version)"
  else echo "Updated to $(version)"; git -C "$repo" log --format='  %s' "$before..HEAD" | head -10; fi
  # This file may have just changed: let the new copy do the install.
  exec "$repo/install.sh" "${pass[@]}"
fi

# Test the actual launchd runner and imports, without relying on a login PATH.
if ! "$repo/bin/rexurrect-run" --check-runtime; then
  echo "Rexurrect needs Node 22.6+ available to background jobs via ~/.local/bin, nvm, Homebrew or Volta." >&2
  exit 1
fi
mkdir -p "$bin_dir" "$state_dir" "$agents_dir"

loaded() { launchctl print "gui/$uid/$label_prefix.$1" >/dev/null 2>&1; }
can_build_app() { xcrun --find swiftc >/dev/null 2>&1 && xcrun --find clang >/dev/null 2>&1; }

# ---------------------------------------------------------------- app or CLI alone?
if [[ $mode == auto ]]; then
  if [[ -d "$app" ]]; then mode=app
  elif [[ -f "$agents_dir/$label_prefix.autosave.plist" ]]; then mode=cli   # runs the CLI alone today: keep it that way
  elif can_build_app; then mode=app
  else mode=cli; echo "No Swift toolchain (xcode-select --install adds one), so this installs the CLI without the app."
  fi
fi

# Copies the CLI into ~/.local/bin. The app and the LaunchAgents run it from there.
install_cli() {
  if [[ -x "$bin_dir/rexurrect-argv" && ! "$repo/bin/rexurrect-argv.c" -nt "$bin_dir/rexurrect-argv" ]]; then :
  elif xcode-select -p >/dev/null 2>&1; then
    clang -Wall -Wextra -O2 "$repo/bin/rexurrect-argv.c" -o "$bin_dir/rexurrect-argv.$$"
    mv "$bin_dir/rexurrect-argv.$$" "$bin_dir/rexurrect-argv"
  else
    echo "Command Line Tools unavailable. Codex launch options will not be copied." >&2
  fi
  cp "$repo/bin/rexurrect.ts" "$repo/bin/rexurrect-run" "$bin_dir/"
  ln -sf "$bin_dir/rexurrect-run" "$bin_dir/rexurrect"
}

# Writes a LaunchAgent that runs `rexurrect <command>` and (re)loads it. CLI-only installs.
install_agent() {
  local name=$1 command=$2 schedule=$3
  local label="$label_prefix.$name" plist="$agents_dir/$label_prefix.$name.plist" new
  new=$(cat <<PLIST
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
)
  # Unchanged and loaded: leave it running.
  [[ -f "$plist" && "$(<"$plist")" == "$new" ]] && loaded "$name" && return
  print -r -- "$new" > "$plist"
  launchctl bootout "gui/$uid/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$uid" "$plist"
}

failed=0
if [[ $mode == app ]]; then
  # The app registers its own copies of both agents (one "Rexurrect" switch in System Settings) and moves any loose
  # ones from an older install into itself. It reads wantsAutoRestore when it starts.
  (( want_auto_restore )) && defaults write io.github.charlesrhoward.rexurrect wantsAutoRestore -bool true
  stamp=$("$repo/app/build.sh" --stamp)
  built=$(/usr/libexec/PlistBuddy -c 'Print :RexurrectSource' "$app/Contents/Info.plist" 2>/dev/null || true)
  if (( ! want_rebuild )) && [[ "$built" == "$stamp" ]]; then
    # Same app source: replacing a running app for nothing can stop at a macOS permission prompt. Refresh the CLI only.
    install_cli
    if (( want_auto_restore )) && ! loaded autorestore && pgrep -x Rexurrect >/dev/null; then
      osascript -e "tell application id \"$label_prefix\" to quit" >/dev/null 2>&1 || true
      for _ in {1..20}; do pgrep -x Rexurrect >/dev/null || break; perl -e 'select(undef,undef,undef,0.25)'; done
    fi
    pgrep -x Rexurrect >/dev/null || opened=$(open -g "$app" 2>&1) || echo "Could not open $app: ${opened:-no reason given}. It opens at the next login." >&2
  elif ! "$repo/app/build.sh"; then
    failed=1
    if [[ ! -d "$app" ]]; then
      echo "Rexurrect.app did not build. Once the error above is fixed, rerun with --app to switch this Mac to the app." >&2
      # Nothing was replaced yet: fall back to saving from the CLI, so this Mac is covered tonight.
      echo "Installing the CLI alone instead." >&2
      mode=cli
    else
      echo "Rexurrect.app did not rebuild. Once the error above is fixed, rerun with --rebuild." >&2
      install_cli   # the existing app keeps running and uses the new CLI
    fi
  fi
fi
if [[ $mode == cli ]]; then
  [[ -d "$app" ]] && echo "Rexurrect.app is installed too. Remove it, or both schedule saves: rm -rf $app" >&2
  install_cli
  install_agent autosave save "<key>StartInterval</key><integer>900</integer><key>RunAtLoad</key><false/><key>LowPriorityIO</key><true/>"
  (( want_auto_restore )) && install_agent autorestore autorestore "<key>RunAtLoad</key><true/>"
fi

# ---------------------------------------------------------------- what is installed (rexurrect version / update read it)
print -r -- "$repo" > "$state_dir/source"
esc() { local s=${1//[[:cntrl:]]/}; s=${s//\\/\\\\}; print -r -- "${s//\"/\\\"}"; }
print -r -- "{\"commit\":\"$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || true)\",\"date\":\"$(git -C "$repo" log -1 --format=%cs 2>/dev/null || true)\",\"mode\":\"$mode\",\"source\":\"$(esc "$repo")\",\"installedAt\":\"$(date -u +%FT%TZ)\"}" \
  > "$state_dir/install.json"

# ---------------------------------------------------------------- one line that says what this Mac now does
# The app registers its agents a moment after it opens.
for _ in {1..20}; do loaded autosave && break; [[ $mode == app ]] || break; perl -e 'select(undef,undef,undef,0.5)'; done
saving="auto-save OFF (turn it on in the Rexurrect menu)"; loaded autosave && saving="saving every 15 minutes"
restoring="restore at login off"; loaded autorestore && restoring="restore at login on"
echo "Rexurrect $(version): $([[ $mode == app ]] && echo "app + CLI" || echo "CLI"), $saving, $restoring."
exit $failed
