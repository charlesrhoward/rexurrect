#!/bin/zsh
# install.sh and `rexurrect update` in a throwaway HOME. launchctl, open, osascript, pgrep and defaults are stubs, so
# nothing here touches the real launchd jobs or the running app.   Run: tests/install.zsh
set -u
REPO=${0:A:h:h}; T=$(mktemp -d); export HOME=$T/home; mkdir -p $HOME $T/stub
FAILED=0; check() { if eval "$2"; then print "ok    $1"; else print "FAIL  $1"; FAILED=1; fi }
cat > $T/stub/launchctl <<'S'
#!/bin/zsh
print -r -- "$*" >> $HOME/launchctl.log
case $1 in
  print) grep -qxF "${2##*/}" $HOME/loaded 2>/dev/null ;;
  bootstrap) /usr/libexec/PlistBuddy -c 'Print :Label' "$3" >> $HOME/loaded ;;
  bootout) l=${2##*/}; [[ -f $HOME/loaded ]] && { grep -vxF "$l" $HOME/loaded > $HOME/l2; mv $HOME/l2 $HOME/loaded; }; true ;;
esac
S
for c in open osascript defaults; do print "#!/bin/sh\necho \"$c \$*\" >> \$HOME/calls.log" > $T/stub/$c; done
print '#!/bin/sh\n[ -f "$HOME/running" ]' > $T/stub/pgrep
chmod +x $T/stub/*; export PATH=$T/stub:$PATH
run() { "$REPO/install.sh" "$@" > $T/out 2>&1; print $? > $T/rc; }

# 1. CLI-only fresh install
run --cli --auto-restore
check "cli install exits 0"                    '[[ $(<$T/rc) == 0 ]]'
check "cli: both agents loaded"                'grep -qx io.github.charlesrhoward.rexurrect.autosave $HOME/loaded && grep -qx io.github.charlesrhoward.rexurrect.autorestore $HOME/loaded'
check "cli: summary line"                      'grep -q "CLI, saving every 15 minutes, restore at login on" $T/out'
check "cli: install.json + source"             '[[ $(<$HOME/.local/state/rexurrect/source) == $REPO ]] && grep -q "\"mode\":\"cli\"" $HOME/.local/state/rexurrect/install.json'
check "cli: version command"                   '$HOME/.local/bin/rexurrect version | grep -q "CLI, from $REPO"'
check "cli: status has installed"              '$HOME/.local/bin/rexurrect status --json | grep -q "\"installed\":{\"commit\""'
n=$(grep -c bootstrap $HOME/launchctl.log)
# 2. rerun, no flags: stays CLI, nothing reloaded
run
check "rerun keeps cli mode"                   'grep -q ": CLI, saving" $T/out'
check "rerun reloads nothing unchanged"        '[[ $(grep -c bootstrap $HOME/launchctl.log) == $n ]]'
# 3. app mode, app already built from this source and running: no build, CLI refreshed
rm -f $HOME/Library/LaunchAgents/*.plist(N); : > $HOME/loaded
mkdir -p $HOME/Applications/Rexurrect.app/Contents
/usr/libexec/PlistBuddy -c "Add :RexurrectSource string $($REPO/app/build.sh --stamp)" $HOME/Applications/Rexurrect.app/Contents/Info.plist >/dev/null
print io.github.charlesrhoward.rexurrect.autosave > $HOME/loaded; touch $HOME/running; rm -f $HOME/.local/bin/rexurrect.ts; : > $HOME/calls.log
run
check "app current: exits 0, no rebuild"       '[[ $(<$T/rc) == 0 ]] && ! grep -q "Built and launched" $T/out'
check "app current: CLI refreshed"             'cmp -s $REPO/bin/rexurrect.ts $HOME/.local/bin/rexurrect.ts'
check "app current: running app left alone"    '! grep -q "^open\|^osascript" $HOME/calls.log'
check "app current: summary"                   'grep -q "app + CLI, saving every 15 minutes, restore at login off" $T/out'
# 4. --auto-restore asked while the app runs without it: app is relaunched to pick it up
run --auto-restore
check "auto-restore: default written"          'grep -q "defaults write io.github.charlesrhoward.rexurrect wantsAutoRestore -bool true" $HOME/calls.log'
check "auto-restore: app quit to relaunch"     'grep -q "^osascript" $HOME/calls.log'
# 5. update: the recorded checkout is one commit behind GitHub
git clone -q $REPO $T/origin; git clone -q $REPO $T/co; git -C $T/co remote set-url origin $T/origin
git -C $T/origin -c user.email=t@t -c user.name=t commit -q --allow-empty -m "newer upstream"
rm -rf $HOME/Applications/Rexurrect.app; rm -f $HOME/running $HOME/Library/LaunchAgents/*.plist(N); : > $HOME/loaded
print -r -- $T/co > $HOME/.local/state/rexurrect/source
$HOME/.local/bin/rexurrect update --cli > $T/out 2>&1; print $? > $T/rc
check "update: pulls and reinstalls"           '[[ $(<$T/rc) == 0 ]] && grep -q "Updated to" $T/out && grep -q "newer upstream" $T/out && grep -q ": CLI, saving" $T/out'
check "update: checkout at upstream"           '[[ $(git -C $T/co rev-parse HEAD) == $(git -C $T/origin rev-parse HEAD) ]]'
$HOME/.local/bin/rexurrect update --cli > $T/out 2>&1
check "update again: already the latest"       'grep -q "Already the latest" $T/out'
print dirty >> $T/co/README.md; git -C $T/origin -c user.email=t@t -c user.name=t commit -q --allow-empty -m again
print change >> $T/co/install.sh; git -C $T/co -c user.email=t@t -c user.name=t commit -qam local
$HOME/.local/bin/rexurrect update --cli > $T/out 2>&1; print $? > $T/rc
check "update: diverged checkout explained"    '[[ $(<$T/rc) != 0 ]] && grep -q "Could not update .*Git said:" $T/out'
# 6. the app does not build (swiftc fails)
print '#!/bin/sh\nexit 1' > $T/stub/swiftc; chmod +x $T/stub/swiftc
rm -rf $HOME/Applications/Rexurrect.app; rm -f $HOME/Library/LaunchAgents/*.plist(N) $HOME/running; : > $HOME/loaded
run
check "first build fails: falls back to the CLI"     '[[ $(<$T/rc) == 1 ]] && grep -q "Installing the CLI alone instead" $T/out && grep -q "rerun with --app" $T/out && grep -qx io.github.charlesrhoward.rexurrect.autosave $HOME/loaded && grep -q ": CLI, saving" $T/out'
rm -f $HOME/Library/LaunchAgents/*.plist(N); : > $HOME/loaded; rm -f $HOME/.local/bin/rexurrect.ts
mkdir -p $HOME/Applications/Rexurrect.app/Contents; print old-app > $HOME/Applications/Rexurrect.app/Contents/marker
run
check "rebuild fails: old app kept, CLI refreshed"   '[[ $(<$T/rc) == 1 ]] && grep -q "rerun with --rebuild" $T/out && [[ -f $HOME/Applications/Rexurrect.app/Contents/marker ]] && cmp -s $REPO/bin/rexurrect.ts $HOME/.local/bin/rexurrect.ts && grep -q "app + CLI" $T/out && [[ ! -f $HOME/Library/LaunchAgents/io.github.charlesrhoward.rexurrect.autosave.plist ]]'
rm -f $T/stub/swiftc
print '{broken' > $HOME/.local/state/rexurrect/install.json
check "damaged install record is named"              '$REPO/bin/rexurrect-run version | grep -q "install record unreadable"'

# 7. help
check "help prints usage"                      '$REPO/install.sh --help | grep -q -- "--update"'
check "unknown flag refused"                   '! $REPO/install.sh --nope 2>/dev/null'
[[ $FAILED == 0 ]] && rm -rf $T || print "kept $T"
exit $FAILED
