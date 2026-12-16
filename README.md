<p align="center">
  <img src="icons/AppIcon.png" width="160" alt="Rexurrect icon">
</p>

<h1 align="center">rexurrect</h1>

<p align="center"><b>Reboot your Mac. Keep your agents.</b></p>

You run twenty coding agents in [Rex](https://rex.superlogical.com) panes. Claude in one, Codex in four more, Antigravity off to the side, each deep in a conversation. Then macOS wants an update, WindowServer has been leaking for 81 days, and a reboot means losing all of them.

Rexurrect records which conversation each pane is running, every 15 minutes. After the reboot, one click types the right `--resume` command back into every pane.

```
$ rexurrect restore
Dry run of checkpoint from 2026-12-13T18:42:10.118Z

api            refactor-auth            would run: cd /Users/you/code/api && claude --resume 0193b2… --model opus
api            flaky-tests              would run: cd /Users/you/code/api && codex resume 019a7c… --yolo
web            landing-page             would run (new tab): cd /Users/you/code/web && codex resume 019a81…
infra          terraform-drift          skip: already running claude

Nothing was sent. Add --apply to run these.
```

## What it does

- **Saves on a schedule.** A LaunchAgent records every pane every 15 minutes. If nothing changed, it writes nothing.
- **Doesn't let a bad moment replace a good save.** A pane Rex stops listing while its program is still running on that pane's terminal stays in the save. If the Rex server restarted and most agent panes are gone or back to bare shells, the save is held and the last one stands for 20 minutes, so you can still restore it (with a save every 15 minutes, the first two auto-saves after the restart are held; restoring the panes lifts the hold at the next save). The menu shows the hold with a **Save Anyway** button; `rexurrect save --force` does the same. Tabs you close while Rex keeps running are saved as closed straight away. Telling the two apart needs `rex whoami --json` to report when the server started (Rex 1.0 does); without it nothing is held.
- **Restores the right checkpoint.** It restores the last checkpoint saved *before* the reboot, so an auto-save of your empty shells after boot can't overwrite it.
- **Resumes each conversation, not just the program.**
  - Claude and Kimi: Rex's own resume record, minus the original prompt, so the agent isn't sent it twice.
    A Claude started before Rex's hook was installed has no record; its conversation ID comes from Claude's own session file if the process start time matches. Otherwise select the conversation manually. Rexurrect also skips older Claude relaunch commands that could repeat a prompt.
  - Codex uses the pane title and working directory to look up the current thread in `~/.codex/state_5.sqlite` (the blinking "Action Required" marker is ignored). If there is no unique match, choose the conversation manually. Rexurrect also skips guesses from older checkpoints. It keeps supported model, profile, sandbox and approval options and omits prompts, attachments, arbitrary config overrides and remote connection details.
  - Antigravity: the conversation each pane has open, read from the log that process writes (`--conversation <id>`), so several Antigravity panes each get their own conversation back. A pane whose log can't be read falls back to `--continue`.
  - Anything else is relaunched with its original command line.
- **Never interrupts running work, never opens a conversation twice.** A pane that is already busy is skipped, and so is any conversation already open in any tab. Missing tabs and sessions are recreated. Only one restore runs at a time: the app waits while Restore at Login is working, and a manual Resume counts as this boot's restore. A tab you close after the reboot stays closed: Resume only recreates tabs that haven't been open since the boot (`rexurrect restore --apply --reopen-closed` brings closed ones back).
- **Puts tabs back the way they were.** A tab you named keeps its name. An unnamed tab stays unnamed, so Rex shows the program's own title again instead of a placeholder. Panes that shared a split tab are put back side by side at the saved sizes; a pane that wasn't resumed (a bare shell, a conversation already open elsewhere) is left out of the split.
- **Starts Rex for you.** The menu bar and Dock app opens Rex if it's closed, shows the restore plan, and resumes everything in one click.

## Install

Requires macOS 14+, [Rex](https://rex.superlogical.com), Node 22.6+, and the Xcode Command Line Tools to build the app.

```sh
git clone https://github.com/charlesrhoward/rexurrect.git
cd rexurrect
./install.sh                  # Rexurrect.app + CLI (auto-save and Open at Login turn on)
./install.sh --auto-restore   # also resume the panes by itself at login after a reboot
./install.sh --cli            # CLI + auto-save, no app
```

`install.sh` is safe to rerun and changes only what is out of date. It picks the app when this Mac can build it (Xcode Command Line Tools) and the CLI alone otherwise, and a Mac that runs the CLI alone keeps doing so unless you pass `--app`. The app is rebuilt only when its source changed, so a rerun doesn't restart a running app for nothing (`--rebuild` forces it). It ends with one line that says what the Mac now does:

```
Rexurrect 004c0e7 (2026-12-16): app + CLI, saving every 15 minutes, restore at login on.
```

### Updating

```sh
rexurrect update      # pull the latest into the checkout it was installed from, reinstall what changed
rexurrect version     # which commit is installed, app or CLI, and from where
```

`rexurrect update` only fast-forwards: if local changes conflict with the update, or the checkout moved away from GitHub's main, it stops and shows what git said. Restore at Login and the app-or-CLI choice carry over.

With the app, both schedules live inside Rexurrect.app, so System Settings → General → Login Items & Extensions shows one **Rexurrect** switch under Allow in Background. Turn auto-save and Restore at Login on or off from the app's menu. Opening the new app moves the loose `rexurrect-run` agents from an older install into it.

### A Mac nobody sits at

With `--auto-restore`, a LaunchAgent runs `rexurrect autorestore` at login. If the Mac booted within the last 30 minutes and there's a checkpoint from before the boot, it opens Rex, waits for its server, and resumes the panes once. Pair it with `sudo pmset -a autorestart 1` so the Mac powers on when the power comes back, and automatic login.

### Leaving panes alone

Agents that something else restarts (a supervisor, a respawn script) should not be resumed twice. List them in `~/.config/rexurrect/exclude`, one per line: a session label glob or the end of a block id.

```
# restarted fresh by our respawn script
rs-*
309977d5f370
```

Excluded panes are never saved and never typed into. Exclusions apply to the original pane and the current destination, including a replacement tab with the same name.

## Use

| | |
|---|---|
| `rexurrect save` | Record every pane now |
| `rexurrect save --force` | Record now even if most agent panes are gone |
| `rexurrect restore` | Dry run of the restore |
| `rexurrect restore --apply` | Type the resume commands into the panes |
| `rexurrect show [FILE]` | Print a checkpoint |
| `rexurrect status` | Last save, boot time, and which checkpoint a restore would use |
| `rexurrect autorestore` | Right after a boot: open Rex, wait, restore once (used by `--auto-restore`) |
| `rexurrect update` | Pull the latest rexurrect and reinstall what changed |
| `rexurrect version` | Installed commit, app or CLI, and the checkout it came from |

After a reboot, click **Rexurrect** in the Dock and press **Resume**.

Checkpoints are kept in `~/.local/state/rexurrect/`. Anything older than 14 days is pruned, but the newest 50 are always kept.

## Recovery and retries

Restore skips shell scripts, shells reading line input and finished tabs. Before sending a command it checks the directory, shell invocation, terminal mode and current exclusions. After delivery it checks for a successful shell exit or a stable foreground process. An error reported by the shell within the first 30 seconds also makes an observed launch eligible for retry.

If delivery is uncertain, inspect the tab before retrying. Switching checkpoints does not release a pending command's reservation. If the program never started, close that tab and use **Refresh** and **Resume** in the app, or repeat the CLI command. Until then the tab stays reserved to prevent a duplicate. A failed launch with a confirmed error can be retried directly.

Automatic selection skips damaged snapshots and prefers the newest readable checkpoint from before boot. A good `latest.json` can repair its damaged dated copy. If a save was interrupted before updating `latest.json`, the next save checks the newest readable dated copy too. Each save replaces both files atomically, one file at a time. Naming a specific damaged file returns an error.

## Development

Run `node --test tests/*.test.mjs` with Node 22.18 or later. These tests use temporary home directories and a simulated Rex server. `tests/install.zsh` checks `install.sh` and `rexurrect update` in a throwaway home with launchd stubbed out.

The menu bar uses a 36 × 36 PNG to avoid macOS rendering errors with the SVG mask. After editing the SVG, regenerate the PNG with `rsvg-convert -w 36 -h 36 -o icons/MenuBarIcon.png icons/MenuBarIcon.svg`.

## How it works

Node runs the TypeScript CLI directly. The installer compiles a small macOS helper to preserve argument boundaries, including paths with spaces. A CLI-only installation without Command Line Tools omits Codex options and optional flags from Claude session-file recovery. The installer checks that the scheduled launcher can load the CLI with its own Node search path. The CLI asks Rex about each pane and always passes `--autostart=false`, so a scheduled save cannot start a Rex server on its own. Rexurrect.app is one SwiftUI file with a small build script.

Rexurrect is not affiliated with Rex or Superlogical.

## License

MIT
