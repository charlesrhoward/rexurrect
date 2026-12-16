#!/bin/zsh
# Builds Rexurrect.app into ~/Applications, ad-hoc signs it, and relaunches it.
#
# Optional icons, picked up from ../icons/ when present:
#   AppIcon.png              1024x1024 full-color app icon (Dock, Finder, Login Items)
#   MenuBarIcon.pdf|svg|png  black-on-transparent menu bar icon, 18x18 pt (PNG at 36x36 px)
#
#   build.sh --stamp   print a hash of everything the app is built from, and build nothing. install.sh compares it with
#                      RexurrectSource in the installed app to skip a rebuild that would change nothing.
set -euo pipefail
source_dir=${0:A:h}
icons_dir="$source_dir/../icons"
source_stamp() {
  cat "$source_dir/build.sh" "$source_dir/Rexurrect.swift" "$source_dir/../bin/rexurrect-argv.c" \
    "$icons_dir"/{AppIcon.png,MenuBarIcon.{pdf,svg,png}}(N) | shasum -a 256 | cut -c1-16
}
if [[ "${1:-}" == --stamp ]]; then source_stamp; exit 0; fi
app="$HOME/Applications/Rexurrect.app"
bundle_id=io.github.charlesrhoward.rexurrect
build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT

# The app runs the CLI in ~/.local/bin; install the one from this checkout so the two match.
bin_dir="$HOME/.local/bin"
mkdir -p "$bin_dir"
clang -Wall -Wextra -O2 "$source_dir/../bin/rexurrect-argv.c" -o "$build_dir/rexurrect-argv"

arch=$(uname -m)
swiftc -parse-as-library -O -swift-version 5 -target "${arch}-apple-macos14.0" \
  "$source_dir/Rexurrect.swift" -o "$build_dir/Rexurrect"

icon_plist_entry=""
if [[ -f "$icons_dir/AppIcon.png" ]]; then
  iconset="$build_dir/AppIcon.iconset"
  mkdir -p "$iconset"
  for size in 16 32 128 256 512; do
    sips -z $size $size "$icons_dir/AppIcon.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    sips -z $((size * 2)) $((size * 2)) "$icons_dir/AppIcon.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$iconset" -o "$build_dir/AppIcon.icns"
  icon_plist_entry="<key>CFBundleIconFile</key><string>AppIcon</string>"
fi

mv "$build_dir/rexurrect-argv" "$bin_dir/rexurrect-argv"
cp "$source_dir/../bin/rexurrect.ts" "$source_dir/../bin/rexurrect-run" "$bin_dir/"
ln -sf "$bin_dir/rexurrect-run" "$bin_dir/rexurrect"

# Quit the running copy before replacing it.
if pgrep -x Rexurrect >/dev/null; then
  osascript -e "tell application id \"$bundle_id\" to quit" || true
  for _ in {1..20}; do pgrep -x Rexurrect >/dev/null || break; perl -e 'select(undef,undef,undef,0.25)'; done
fi

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$build_dir/Rexurrect" "$app/Contents/MacOS/Rexurrect"
[[ -f "$build_dir/AppIcon.icns" ]] && cp "$build_dir/AppIcon.icns" "$app/Contents/Resources/"
for menu_icon in "$icons_dir"/MenuBarIcon.{pdf,svg,png}(N); do
  cp "$menu_icon" "$app/Contents/Resources/"
done

# The app's LaunchAgents, registered by the app with SMAppService, so System Settings lists
# them under "Rexurrect" instead of as loose "rexurrect-run" items. They call the CLI in
# ~/.local/bin, so updating rexurrect.ts there needs no rebuild.
mkdir -p "$app/Contents/Library/LaunchAgents"
cat > "$app/Contents/Resources/rexurrect-agent" <<'AGENT'
#!/bin/zsh
exec "$HOME/.local/bin/rexurrect-run" "$@"
AGENT
chmod +x "$app/Contents/Resources/rexurrect-agent"
state_dir="$HOME/.local/state/rexurrect"
write_agent() {
  local name=$1 command=$2 schedule=$3
  cat > "$app/Contents/Library/LaunchAgents/$bundle_id.$name.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$bundle_id.$name</string>
  <key>BundleProgram</key><string>Contents/Resources/rexurrect-agent</string>
  <key>ProgramArguments</key><array><string>rexurrect-agent</string><string>$command</string></array>
  <key>AssociatedBundleIdentifiers</key><array><string>$bundle_id</string></array>
  $schedule
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$state_dir/$name.log</string>
  <key>StandardErrorPath</key><string>$state_dir/$name.log</string>
</dict>
</plist>
PLIST
}
write_agent autosave save "<key>StartInterval</key><integer>900</integer><key>RunAtLoad</key><false/><key>LowPriorityIO</key><true/>"
write_agent autorestore autorestore "<key>RunAtLoad</key><true/>"

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>$bundle_id</string>
  <key>CFBundleName</key><string>Rexurrect</string>
  <key>CFBundleDisplayName</key><string>Rexurrect</string>
  <key>CFBundleExecutable</key><string>Rexurrect</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.2</string>
  <key>CFBundleVersion</key><string>3</string>
  <key>RexurrectBuild</key><string>$(date -u +%Y%m%dT%H%M%SZ)</string>
  <key>RexurrectSource</key><string>$(source_stamp)</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  $icon_plist_entry
</dict>
</plist>
PLIST
codesign --force --sign - "$app"
# Tell Finder and the Dock the icon may have changed.
touch "$app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
open "$app"
echo "Built and launched $app"
