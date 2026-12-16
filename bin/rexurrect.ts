#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * rexurrect: record which agent conversation runs in each Rex pane, and
 * resume them after a reboot.
 *
 *   rexurrect save                 record every pane (default command)
 *   rexurrect show [FILE]          print a saved checkpoint
 *   rexurrect restore [FILE]       dry run: print what restore would do
 *   rexurrect restore [FILE] --apply   type the resume commands into the panes
 *   rexurrect status               last save, boot time, and the checkpoint restore would use
 *   rexurrect autorestore          at login after a reboot: wait for Rex, then restore --apply once
 *   Add --json to restore or status for machine-readable output (used by Rexurrect.app).
 *
 * Panes to leave alone (for example agents another tool restarts) go in
 * ~/.config/rexurrect/exclude, one per line: a session label glob such as
 * "rs-*", or the last 8+ hex characters of a block id. "#" starts a comment.
 * Excluded panes are never saved and never typed into.
 *
 * Checkpoints live in ~/.local/state/rexurrect/ (latest.json is the newest).
 * A save that matches the newest checkpoint writes nothing. Checkpoints older
 * than 14 days are pruned, keeping at least the newest 50.
 *
 * Restore without FILE uses the newest checkpoint saved before this Mac last
 * booted, so an auto-save that runs after a reboot (and records empty shells)
 * can't replace the layout you want back. With no reboot since, it uses latest.
 *
 * Where each resume command comes from:
 *   rex          Rex's own resume record (Claude, Kimi). Rex may relaunch these
 *                itself after a restart; restore skips a pane already running it.
 *   claude-file  No Rex record (Claude started before Rex's hook was installed): the
 *                conversation id from Claude's own ~/.claude/sessions/<pid>.json.
 *   codex-title  Codex pane title matched to a thread name in ~/.codex/state_5.sqlite.
 *   codex-guess  No unique match. Never resumed automatically, including older guesses.
 *   continue     Antigravity: continues its most recent conversation.
 *   relaunch     Unknown program: runs the same command line again.
 */
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

type ResumeSource = "rex" | "claude-file" | "claude-unverified" | "codex-title" | "codex-guess" | "continue" | "relaunch" | "shell";

interface PaneRecord {
  sessionId: string;
  sessionLabel: string;
  windowId: string;
  windowLabel: string;
  blockId: string;
  cwd: string;
  program: string;
  title: string;
  resume: string[] | null;
  source: ResumeSource;
  note?: string;
}

interface Checkpoint {
  savedAt: string;
  panes: PaneRecord[];
}

interface RexProcess {
  foreground?: { pid: number; name: string; cwd?: string; argv0?: string; path?: string };
  last_exit?: { exit_code: number } | null;
}

interface RexResumeRecord {
  chosen?: boolean;
  command: string[];
  cwd?: string;
}

const STATE_DIR = join(homedir(), ".local/state/rexurrect");
const EXCLUDE_FILE = join(homedir(), ".config/rexurrect/exclude");
const AUTORESTORE_MARKER = join(STATE_DIR, "autorestored-boot.txt");
const AUTORESTORE_WITHIN_MS = 30 * 60 * 1000;
const REX_WAIT_ATTEMPTS = 120;
const REX_WAIT_INTERVAL_MS = 5000;
const REX_BUNDLE_ID = "com.superlogical.rex";
const REX_CALL_TIMEOUT_MS = 20_000;
const LATEST = join(STATE_DIR, "latest.json");
const CODEX_DB = join(homedir(), ".codex/state_5.sqlite");
const CLAUDE_SESSIONS_DIR = join(homedir(), ".claude/sessions");
const SHELLS = new Set(["zsh", "bash", "sh", "fish", "login", "-zsh", "-bash", "-fish", "-sh"]);
const SPINNER_PREFIX = /^[\u2800-\u28ff] /u;

const CHECKPOINT_FILE = /^checkpoint-.*\.json$/;
const PRUNE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const KEEP_AT_LEAST = 50;

/**
 * Run a rex subcommand and return stdout ("" on failure). Never starts a Rex
 * server: a scheduled save must not launch one when Rex isn't running.
 */
/**
 * Calls to Rex that failed or timed out since the counter was last read. rex() answers "" on
 * failure, which callers would otherwise read as "no tabs" or "nothing running"; save and
 * restore check this counter so an unanswered call never becomes an empty answer.
 */
let rexFailures = 0;
let deliveryUncertain = false;

const rex = (...args: string[]): string => {
  try {
    // A stalled Rex server must not hang a save or the login restore.
    return execFileSync("rex", ["--autostart=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: REX_CALL_TIMEOUT_MS });
  } catch (error) {
    if (args[0] === "send") {
      const failure = error as NodeJS.ErrnoException & { signal?: string; status?: number };
      // A timeout, transport exit or killed client may have reached the server.
      deliveryUncertain = failure.code === "ETIMEDOUT" || !!failure.signal || !!failure.status;
    }
    rexFailures++;
    return "";
  }
};

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const stringList = (value: unknown): value is string[] =>
  Array.isArray(value) && nonempty(value[0]) && value.every((arg) => typeof arg === "string");

// A successful exit is insufficient. In particular, Rex omits foreground when it
// can't read a process. Only a positively identified shell may receive input.
const validReply = (args: string[], data: unknown): boolean => {
  if (!object(data)) return false;
  if (args[0] === "ls") return Array.isArray(data.sessions) &&
    data.sessions.every((s) => object(s) && nonempty(s.session_id) && typeof s.label === "string");
  if (args[0] === "block" && args[1] === "ls") return Array.isArray(data.blocks) &&
    data.blocks.every((b) => object(b) && nonempty(b.block_id) && nonempty(b.flavor) && nonempty(b.window_id));
  if (args[0] === "window" && args[1] === "ls") return Array.isArray(data.windows) &&
    data.windows.every((w) => object(w) && nonempty(w.window_id) && (w.label == null || typeof w.label === "string") &&
      Array.isArray(w.layers) && w.layers.every((l) => object(l) && Array.isArray(l.blocks) &&
        l.blocks.every((b) => object(b) && nonempty(b.block_id) && nonempty(b.flavor))));
  switch (args.at(-2)) {
    case "process": {
      const fg = data.foreground;
      if (fg == null && data.child == null && object(data.last_exit) && Number.isInteger(data.last_exit.exit_code)) return true;
      return object(fg) && nonempty(fg.name) && typeof fg.pid === "number" && Number.isSafeInteger(fg.pid) &&
        fg.pid > 0 && (fg.cwd == null || nonempty(fg.cwd));
    }
    case "title": return typeof data.title === "string";
    case "input_mode": return typeof data.canonical === "boolean" && typeof data.echo === "boolean" && typeof data.signals === "boolean";
    case "pwd": return data.pwd == null || nonempty(data.pwd);
    case "program_resume_records": return Array.isArray(data.records) &&
      data.records.every((r) => object(r) && (!r.chosen || (stringList(r.command) && (r.cwd == null || nonempty(r.cwd)))));
    default: return false;
  }
};

/** Count malformed responses just like timeouts, so callers never treat either as empty. */
const rexJson = <T>(...args: string[]): T | undefined => {
  const before = rexFailures;
  const output = rex(...args);
  try {
    const data: unknown = JSON.parse(output);
    if (validReply(args, data)) return data as T;
  } catch {
    // Empty or truncated stdout.
  }
  if (rexFailures === before) rexFailures++;
  return undefined;
};

const callBlock = <T>(sessionId: string, blockId: string, method: string): T | undefined =>
  rexJson<T>("block", "call", "-s", sessionId, "-b", blockId, method, "{}");

/** Prefer Darwin's actual argument boundaries. ps cannot distinguish flags from prompt text. */
const exactArgv = ({ pid, argv0 }: NonNullable<RexProcess["foreground"]>): string[] | undefined => {
  if (!argv0) return undefined;
  try {
    const raw = execFileSync(join(dirname(process.argv[1]), "rexurrect-argv"), [String(pid), argv0], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000,
    });
    if (raw.endsWith("\0") && raw.length > 1) return raw.slice(0, -1).split("\0");
  } catch {
    // A CLI-only install without Command Line Tools has no helper.
  }
  return undefined;
};

const processArgv = (pid: number): string[] => {
  try {
    const text = execFileSync("ps", ["-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return text ? text.split(/\s+/) : [];
  } catch {
    return [];
  }
};

/** Homebrew's agy wrapper runs a versioned executable named antigravity. */
const antigravityCommand = (argv: string[]): string[] => {
  const command = ["agy"];
  let selected = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const flag = arg.split("=")[0];
    if (["--conversation", "--resume", "-r", "--model", "--mode", "--effort", "--agent"].includes(flag)) {
      if (arg.includes("=")) command.push(arg);
      else if (argv[i + 1] && !argv[i + 1].startsWith("-")) command.push(arg, argv[++i]);
      else break;
      if (["--conversation", "--resume", "-r"].includes(flag)) selected = true;
    } else if (arg === "--dangerously-skip-permissions" || arg === "--sandbox") command.push(arg);
    else if (arg !== "-c" && arg !== "--continue") break;
  }
  if (!selected) command.push("--continue");
  return command;
};

const CODEX_VALUE_FLAGS = new Set([
  "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval",
  "--enable", "--disable", "--local-provider", "--env",
]);

/** Retain launch options and their operands. Never replay the selector, a prompt or its attachments. */
const codexFlags = (argv: string[]): string[] => {
  const flags: string[] = [];
  let selector = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "resume" || arg === "fork") { selector = true; continue; }
    if (arg === "--" || arg === "-") break;
    if (!arg.startsWith("-")) {
      if (!selector) break;
      selector = false;
      continue;
    }
    if (arg === "--last") { selector = false; continue; }
    if (["--all", "--include-non-interactive", "--worktree"].includes(arg)) continue;
    // Don't persist arbitrary config, remote credentials, attachments or paths:
    // ps flattens argv, and these operands may contain spaces or private values.
    if (["-C", "--cd", "-i", "--image", "-c", "--config", "--add-dir", "--remote", "--remote-auth-token-env"].includes(arg.split("=")[0])) {
      if (!arg.includes("=") && argv[i + 1] && !argv[i + 1].startsWith("-")) i++;
      continue;
    }
    if (/^-[cCi].+/.test(arg)) continue;
    if (CODEX_VALUE_FLAGS.has(arg)) {
      if (argv[i + 1] && !argv[i + 1].startsWith("-")) flags.push(arg, argv[++i]);
    } else if (CODEX_VALUE_FLAGS.has(arg.split("=")[0]) || /^-[mpsa].+/.test(arg) ||
      ["--strict-config", "--cloud", "--oss", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox",
        "--dangerously-bypass-hook-trust", "--yolo", "--full-auto", "--search", "--no-alt-screen", "--no-daemon"].includes(arg)) {
      flags.push(arg);
    }
  }
  return flags;
};

// Only flags that unconditionally require a following operand belong here.
// Optional-value flags (-d/--debug, -w/--worktree, --from-pr, --teleport,
// --remote-control, --prompt-suggestions) are omitted so `claude -w "prompt"`
// cannot swallow and replay the initial prompt as a flag value.
const CLAUDE_VALUE_FLAGS = new Set([
  "--resume", "-r", "--add-dir", "--model", "--permission-mode", "--settings", "--mcp-config", "--agent",
  "--agents", "--fallback-model", "--session-id", "--append-system-prompt", "--append-system-prompt-file",
  "--system-prompt", "--system-prompt-file", "--system-prompt-snapshot", "--allowedTools", "--allowed-tools",
  "--disallowedTools", "--disallowed-tools", "--tools", "--name", "-n", "--effort", "--plugin-dir",
  "--plugin-url", "--debug-file", "--max-budget-usd", "--max-turns", "--betas", "--autocompact", "--file",
  "--json-schema", "--input-format", "--output-format", "--setting-sources", "--environment",
  "--permission-prompts", "--permission-prompt-tool", "--remote-control-session-name-prefix",
]);

/**
 * Drop the initial prompt from a Claude command line, so resuming doesn't send
 * it to the agent a second time. Flags and their values are kept.
 */
const withoutClaudePrompt = (command: string[]): { command: string[]; dropped: boolean } => {
  const [program, ...args] = command;
  const kept = [program];
  let dropped = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--" || arg === "-") { dropped = true; break; }
    if (arg.startsWith("-")) {
      kept.push(arg);
      // A bare `--resume` (the picker) takes no value: never swallow the next flag.
      if (CLAUDE_VALUE_FLAGS.has(arg) && index + 1 < args.length && !args[index + 1].startsWith("-")) kept.push(args[++index]);
      continue;
    }
    dropped = true;
  }
  return { command: kept, dropped };
};

const CLAUDE_RESUME_FLAGS = new Set(["--resume", "-r", "--session-id"]);
/** Replaced by the one --resume we add; --fork-session would start a new conversation on every restore. */
const CLAUDE_DROPPED_FLAGS = new Set(["--continue", "-c", "--fork-session"]);

/** Claude's flags without any way of picking a conversation (--resume [id], --resume=id, --continue). */
const claudeFlagsWithoutResume = (args: string[]): string[] => {
  const flags: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (CLAUDE_RESUME_FLAGS.has(arg.split("=")[0])) {
      if (!arg.includes("=") && index + 1 < args.length && !args[index + 1].startsWith("-")) index++;
      continue;
    }
    if (!CLAUDE_DROPPED_FLAGS.has(arg)) flags.push(arg);
  }
  return flags;
};

/**
 * Use only exact arguments before Claude's prompt or end-of-options marker.
 */
const claudeFlagsBeforePrompt = ([program, ...args]: string[]): string[] => {
  const kept = [program];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("-") || arg === "-" || arg === "--") break;
    kept.push(arg);
    if (CLAUDE_VALUE_FLAGS.has(arg) && index + 1 < args.length && !args[index + 1].startsWith("-")) kept.push(args[++index]);
  }
  return kept;
};

/** Resume command for a running Claude, from the session file it keeps for its own pid. */
const claudeResumeFromFile = (pid: number, argv: string[]): { command: string[]; cwd?: string } | undefined => {
  try {
    const session = JSON.parse(readFileSync(join(CLAUDE_SESSIONS_DIR, `${pid}.json`), "utf8")) as { sessionId?: unknown; cwd?: unknown; procStart?: unknown };
    if (typeof session.sessionId !== "string" || !CONVERSATION_ID.test(session.sessionId) ||
        !sessionFileIsThisProcess(pid, session.procStart)) return undefined;
    const command = claudeFlagsBeforePrompt(argv.length > 0 ? argv : ["claude"]);
    return {
      command: [command[0], "--resume", session.sessionId, ...claudeFlagsWithoutResume(command.slice(1))],
      cwd: nonempty(session.cwd) ? session.cwd : undefined,
    };
  } catch {
    return undefined;
  }
};

/** "⠦ Fix the flaky login test | my-app" -> "Fix the flaky login test" */
const codexThreadName = (title: string): string =>
  title.replace(/^\[ ! \] Action Required \| (?=.+ \| )/, "")
    .replace(SPINNER_PREFIX, "").replace(/\s+\|\s+[^|]*$/, "").trim();

const openCodexDb = (): DatabaseSync | undefined => {
  if (!existsSync(CODEX_DB)) return undefined;
  try {
    return new DatabaseSync(CODEX_DB, { readOnly: true });
  } catch {
    return undefined;
  }
};

/** Only a unique title in the same directory identifies the current conversation. */
const codexMatches = (db: DatabaseSync | undefined, title: string, cwd: string): { id: string }[] => {
  const name = codexThreadName(title);
  if (!db || !name) return [];
  try {
    const rows = db.prepare("select id from threads where name = ? and cwd = ? and archived = 0 order by updated_at_ms desc")
      .all(name, cwd) as { id: string }[];
    return rows.every(({ id }) => nonempty(id) && CONVERSATION_ID.test(id)) ? rows : [];
  } catch {
    // A locked or incompatible Codex DB must not block recovery of other programs.
    return [];
  }
};

const VERSION_NAMED = /^\d+\.\d+/;

/**
 * The program's name. Some installers name the binary after its version
 * (Claude Code's native build runs as "2.1.346"); use argv[0] then.
 */
const programName = (foreground: RexProcess["foreground"]): string => {
  if (!foreground) return "shell";
  if (!VERSION_NAMED.test(foreground.name)) return foreground.name;
  // Native Claude can run under a versioned binary. ps flattens paths
  // containing spaces, so use the original executable name when available.
  if (typeof foreground.argv0 === "string" && foreground.argv0.split("/").pop() === "claude") return "claude";
  return processArgv(foreground.pid)[0]?.split("/").pop() || foreground.name;
};

/** Work out the resume command for one pane. */
const describePane = (
  base: Omit<PaneRecord, "cwd" | "program" | "title" | "resume" | "source">,
  codexDb: DatabaseSync | undefined,
): PaneRecord | undefined => {
  const { sessionId, blockId } = base;
  const foreground = callBlock<RexProcess>(sessionId, blockId, "process")?.foreground;
  if (!foreground) return undefined; // Exited --keep-open tab, or a failure counted by rexJson.
  const pwd = callBlock<{ pwd?: string | null }>(sessionId, blockId, "pwd")?.pwd || homedir();
  const title = callBlock<{ title?: string }>(sessionId, blockId, "title")?.title ?? "";
  const program = programName(foreground);
  const cwd = foreground?.cwd ?? pwd;
  const pane = { ...base, cwd, program, title };

  if (SHELLS.has(program)) return { ...pane, program: "shell", resume: null, source: "shell" };

  const records = callBlock<{ records?: RexResumeRecord[] }>(sessionId, blockId, "program_resume_records")?.records ?? [];
  const chosen = records.find((record) => record.chosen);
  if (chosen) {
    const resumeCwd = chosen.cwd ?? cwd;
    if (chosen.command[0].split("/").pop() !== "claude") return { ...pane, cwd: resumeCwd, resume: chosen.command, source: "rex" };
    const { command, dropped } = withoutClaudePrompt(chosen.command);
    return { ...pane, cwd: resumeCwd, resume: command, source: "rex", note: dropped ? "initial prompt dropped" : undefined };
  }

  if (program === "codex") {
    const matches = codexMatches(codexDb, title, cwd);
    const argv = exactArgv(foreground);
    const flags = argv ? codexFlags(argv) : [];
    if (matches.length === 1) {
      return { ...pane, resume: ["codex", "resume", matches[0].id, ...flags], source: "codex-title",
        note: argv ? undefined : "Could not read launch options" };
    }
    return { ...pane, resume: ["codex", "resume", ...flags], source: "codex-guess",
      note: "No unique Codex thread match. Select the conversation manually." };
  }
  if (program === "agy" || (program === "antigravity" && foreground.path?.includes("/antigravity-cli/"))) {
    const resume = antigravityCommand(exactArgv(foreground) ?? processArgv(foreground.pid));
    return { ...pane, resume, source: "continue",
      note: resume.includes("--continue") ? "most recent Antigravity conversation" : undefined };
  }
  if (program === "claude") {
    const argv = exactArgv(foreground);
    const found = claudeResumeFromFile(foreground.pid, argv ?? ["claude"]);
    if (found) return { ...pane, cwd: found.cwd ?? cwd, resume: found.command, source: "claude-file",
      note: argv ? "id from Claude's session file" : "id from Claude's session file, launch options unavailable" };
    // Never fall through to a generic relaunch. It would repeat the initial prompt.
    return { ...pane, resume: ["claude", "--resume"], source: "claude-unverified",
      note: "No verified Claude session. Select the conversation manually." };
  }
  const argv = processArgv(foreground.pid);
  return { ...pane, resume: argv.length > 0 ? argv : [program], source: "relaunch", note: "relaunches the program; no conversation resume known" };
};

/** Record every pane in every Rex session. */
interface ExcludeRules {
  sessionPatterns: RegExp[];
  blockSuffixes: string[];
}

const BLOCK_SUFFIX = /^[0-9a-f-]{8,}$/;

/** Turn a glob ("rs-*", "build?") into an anchored regular expression. */
const globToRegExp = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`);

/** Read ~/.config/rexurrect/exclude. Missing file means nothing is excluded. */
const loadExcludeRules = (): ExcludeRules => {
  const rules: ExcludeRules = { sessionPatterns: [], blockSuffixes: [] };
  if (!existsSync(EXCLUDE_FILE)) return rules;
  for (const raw of readFileSync(EXCLUDE_FILE, "utf8").split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (BLOCK_SUFFIX.test(line)) rules.blockSuffixes.push(line);
    else rules.sessionPatterns.push(globToRegExp(line));
  }
  return rules;
};

const isExcluded = (rules: ExcludeRules, sessionLabel: string, blockId: string): boolean =>
  rules.sessionPatterns.some((pattern) => pattern.test(sessionLabel)) ||
  rules.blockSuffixes.some((suffix) => blockId.endsWith(suffix));

const save = (): void => {
  rexFailures = 0;
  const sessions = rexJson<{ sessions: { session_id: string; label: string }[] }>("ls", "--json")?.sessions;
  if (!sessions) throw new Error("Could not list Rex sessions. Is the Rex server running?");

  const codexDb = openCodexDb();
  const excludeRules = loadExcludeRules();
  const panes: PaneRecord[] = [];
  for (const session of sessions) {
    const windows = rexJson<{ windows: { window_id: string; label?: string }[] }>("window", "ls", "-s", session.session_id, "--json")?.windows ?? [];
    const windowLabels = new Map(windows.map((window) => [window.window_id, window.label ?? ""]));
    const blocks = rexJson<{ blocks: { block_id: string; flavor: string; window_id: string }[] }>("block", "ls", "-s", session.session_id, "--json")?.blocks ?? [];
    for (const block of blocks) {
      if (!block.flavor.endsWith("terminal.shell")) continue;
      if (isExcluded(excludeRules, session.label, block.block_id)) continue;
      const pane = describePane({
        sessionId: session.session_id,
        sessionLabel: session.label,
        windowId: block.window_id,
        windowLabel: windowLabels.get(block.window_id) ?? "",
        blockId: block.block_id,
      }, codexDb);
      if (pane) panes.push(pane);
    }
  }
  codexDb?.close();
  if (rexFailures > 0) {
    throw new Error(`Rex did not answer ${rexFailures} call(s); nothing saved, the last checkpoint stands.`);
  }
  if (panes.length === 0) throw new Error("Rex has no panes open; nothing saved.");

  mkdirSync(STATE_DIR, { recursive: true });
  rememberOpenSinceBoot(panes.map(seenKey).filter((key): key is string => Boolean(key)));
  // After a reboot, write the first checkpoint even if the layout matches the pre-boot one, so
  // there is always a record of what was open since the boot.
  const mirror = tryCheckpoint(LATEST);
  if (mirror) ensureDatedCopy(mirror);
  // An interrupted save may have committed a newer dated file but not its
  // mirror. Compare against what restore will see, even on an unchanged save.
  let newest = mirror;
  for (const file of listCheckpoints()) {
    const saved = tryCheckpoint(file);
    if (!saved) continue;
    if (!newest || Date.parse(saved.savedAt) > Date.parse(newest.savedAt)) newest = saved;
    break;
  }
  if (newest && Date.parse(newest.savedAt) >= bootTime().getTime() && sameLayout(newest.panes, panes)) {
    if (mirror?.savedAt !== newest.savedAt) writeFileAtomic(LATEST, JSON.stringify(newest, null, 2));
    console.log(`Unchanged since ${newest.savedAt}; nothing saved.`);
    return;
  }
  const checkpoint: Checkpoint = { savedAt: new Date().toISOString(), panes };
  const file = datedPath(checkpoint);
  const contents = JSON.stringify(checkpoint, null, 2);
  writeFileAtomic(file, contents);
  writeFileAtomic(LATEST, contents);
  pruneCheckpoints();
  show(file);
  console.log(`\nSaved ${file}\n(also ${LATEST})`);
};

/** Compare what restore would do, ignoring pane titles (Codex animates its spinner in them). */
const sameLayout = (before: PaneRecord[], after: PaneRecord[]): boolean => {
  const key = (panes: PaneRecord[]): string =>
    JSON.stringify(panes.map(({ blockId, sessionLabel, windowLabel, cwd, program, resume, source }) => [blockId, sessionLabel, windowLabel, cwd, program, resume, source]));
  return key(before) === key(after);
};

/** Checkpoint files, newest first. */
const listCheckpoints = (): string[] =>
  existsSync(STATE_DIR)
    ? readdirSync(STATE_DIR).filter((name) => CHECKPOINT_FILE.test(name)).sort().reverse().map((name) => join(STATE_DIR, name))
    : [];

const pruneCheckpoints = (): void => {
  const cutoff = Date.now() - PRUNE_AFTER_MS;
  for (const name of readdirSync(STATE_DIR)) {
    if (!/^launch-[a-f0-9-]{36}\.result$/.test(name)) continue;
    const file = join(STATE_DIR, name);
    try {
      if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
    } catch { /* Another save may already have pruned it. */ }
  }
  for (const file of listCheckpoints().slice(KEEP_AT_LEAST)) {
    try {
      if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
};

/**
 * Boot time in epoch seconds from the kernel. Called by full path: the LaunchAgents and the app
 * run with a PATH that has no /usr/sbin. Values are compared with BOOT_TOLERANCE_S, never as
 * strings, because the uptime fallback drifts by a fraction of a second between calls.
 */
const bootSeconds = (): number => {
  try {
    const seconds = Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).match(/sec = (\d+)/)?.[1]);
    if (seconds > 0) return seconds;
  } catch {
    // fall through to uptime
  }
  return Math.round(Date.now() / 1000 - uptime());
};
const BOOT_TOLERANCE_S = 60;
const isThisBoot = (seconds: number | undefined): boolean =>
  typeof seconds === "number" && Math.abs(seconds - bootSeconds()) <= BOOT_TOLERANCE_S;
const bootTime = (): Date => new Date(bootSeconds() * 1000);

/** Replace a file by rename, so the app's folder watcher (which sees entries, not contents) notices. */
const writeFileAtomic = (path: string, text: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
};

/** Marker contents: boot epoch seconds. Older versions wrote "YYYY-MM-DDTHH:MM" (UTC). */
const markerBootSeconds = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const parsed = Date.parse(`${trimmed}:00.000Z`);
  return Number.isNaN(parsed) ? undefined : parsed / 1000;
};

const restoredThisBoot = (): boolean => {
  try {
    return isThisBoot(markerBootSeconds(readFileSync(AUTORESTORE_MARKER, "utf8"))) &&
      !Object.values(loadRestoreRecord().panes).some(startupFailed);
  } catch {
    return false;
  }
};

/** Marks this boot as restored, so the login restore doesn't run again after a manual Resume. */
const markRestoredThisBoot = (): void => {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileAtomic(AUTORESTORE_MARKER, String(bootSeconds()));
};

/** Written by every exit of the login restore, so the app knows to stop waiting for it. */
const AUTORESTORE_FINISHED = join(STATE_DIR, "autorestore-finished.json");
const autoRestoreFinishedThisBoot = (): boolean => {
  try {
    return isThisBoot((JSON.parse(readFileSync(AUTORESTORE_FINISHED, "utf8")) as { boot?: number }).boot);
  } catch {
    return false;
  }
};

/** Written first thing by the login restore, so the app can tell it is really running. */
const AUTORESTORE_STARTED = join(STATE_DIR, "autorestore-started.json");
const autoRestoreStartedThisBoot = (): boolean => {
  try {
    return isThisBoot((JSON.parse(readFileSync(AUTORESTORE_STARTED, "utf8")) as { boot?: number }).boot);
  } catch {
    return false;
  }
};

const RESTORE_LOCK = join(STATE_DIR, "restore.lock");
const RESTORE_LOCK_UNREADABLE_GRACE_MS = 30 * 1000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

interface LockInfo {
  pid?: number;
  started?: string;
  boot?: number;
  at?: number;
}

const sameWhitespace = (text: string): string => text.trim().replace(/\s+/g, " ");

/** A process's start time as ps prints it in the C locale and UTC (the format Claude writes). */
const processStart = (pid: number): string | undefined => {
  try {
    const text = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    return sameWhitespace(text) || undefined;
  } catch {
    return undefined;
  }
};

/** Whether pid is still the process that wrote the lock (same start time), not a reused pid. */
const isSameProcess = (pid: number, started: string | undefined): boolean => {
  if (!isAlive(pid)) return false;
  // If ps itself fails (process limit under load), the pid is alive: keep the lock rather than break it.
  if (started) {
    const now = processStart(pid);
    return now === undefined || now === sameWhitespace(started);
  }
  // Lock from an older version without a start time: accept only a running rexurrect.
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes("rexurrect");
  } catch {
    return true;
  }
};

/** A lock is live when it is from this boot and its holder is still the same process (pid and
 * start time). No age limit: a slow restore under heavy load can run long and must keep it. */
const lockIsLive = (path: string): boolean => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  try {
    const held = JSON.parse(text) as LockInfo;
    return typeof held.pid === "number" && isThisBoot(held.boot) && isSameProcess(held.pid, held.started);
  } catch {
    // Unparseable: only a lock being written right now could be; treat a young one as live.
    try {
      return Date.now() - statSync(path).mtimeMs < RESTORE_LOCK_UNREADABLE_GRACE_MS;
    } catch {
      return false;
    }
  }
};

const restoreLockIsLive = (): boolean => lockIsLive(RESTORE_LOCK);

const RESTORE_LOCK_BREAK = `${RESTORE_LOCK}.break`;
// Breaking spawns sysctl and ps, which take seconds under heavy load; only a long-dead breaker's file is cleared.
const BREAK_STALE_MS = 60 * 1000;

const inodeOf = (path: string): number | undefined => {
  try {
    return statSync(path).ino;
  } catch {
    return undefined;
  }
};

/**
 * Removes the lock if it is stale. Only one process breaks at a time (an exclusive side file),
 * and only the exact lock it judged (same inode) is removed, so a fresh lock is never deleted.
 */
const breakStaleLock = (): void => {
  try {
    writeFileSync(RESTORE_LOCK_BREAK, String(process.pid), { flag: "wx" });
  } catch {
    // Another process is breaking it; clear its side file only if that one died mid-break.
    try {
      if (Date.now() - statSync(RESTORE_LOCK_BREAK).mtimeMs > BREAK_STALE_MS) unlinkSync(RESTORE_LOCK_BREAK);
    } catch {
      // gone already
    }
    sleepMs(100);
    return;
  }
  try {
    const judged = inodeOf(RESTORE_LOCK);
    if (judged === undefined || restoreLockIsLive() || inodeOf(RESTORE_LOCK) !== judged) return;
    const aside = `${RESTORE_LOCK}.${process.pid}.stale`;
    renameSync(RESTORE_LOCK, aside);
    if (inodeOf(aside) !== judged) {
      // Moved a different lock than the one judged: put it back.
      try {
        linkSync(aside, RESTORE_LOCK);
      } catch {
        // another restore holds the lock now
      }
    }
    unlinkSync(aside);
  } catch {
    // raced with a release; the caller looks again
  } finally {
    try {
      if (readFileSync(RESTORE_LOCK_BREAK, "utf8") === String(process.pid)) unlinkSync(RESTORE_LOCK_BREAK);
    } catch {
      // gone already
    }
  }
};

/**
 * One restore at a time: the app's Resume and the login restore used to run side by side and
 * each opened its own tab for the same conversation. Returns a release function, or undefined
 * while another live restore holds the lock. The lock appears atomically and complete (a temp
 * file, then a hard link that fails with EEXIST while a lock exists).
 */
const acquireRestoreLock = (): (() => void) | undefined => {
  mkdirSync(STATE_DIR, { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, started: processStart(process.pid), boot: bootSeconds(), at: Date.now() } satisfies LockInfo);
  const temp = `${RESTORE_LOCK}.${process.pid}.tmp`;
  writeFileSync(temp, mine);
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        linkSync(temp, RESTORE_LOCK);
        return () => {
          try {
            if (readFileSync(RESTORE_LOCK, "utf8") === mine) unlinkSync(RESTORE_LOCK);
          } catch {
            // already gone
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (restoreLockIsLive()) return undefined;
      breakStaleLock();
    }
    return undefined;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // already gone
    }
  }
};

/**
 * What restores this boot have already done: checkpoint pane → the block it was resumed in.
 * Restore skips a pane recorded here while that block still exists, so a pane that was sent
 * but hasn't started yet, or that has no conversation id (agy --continue, a relaunched
 * program), is never opened twice. Written only while holding the restore lock.
 */
const RESTORE_RECORD = join(STATE_DIR, "restore-record.json");

interface RestoreRecord {
  boot: number;
  panes: Record<string, { sessionId: string; blockId: string; at: string; pending?: string; observed?: string; conversation?: string | null }>;
}

const loadRestoreRecord = (): RestoreRecord => {
  try {
    const record = JSON.parse(readFileSync(RESTORE_RECORD, "utf8")) as RestoreRecord;
    if (isThisBoot(record.boot) && record.panes) return record;
  } catch {
    // none yet, or unreadable
  }
  return { boot: bootSeconds(), panes: {} };
};

const saveRestoreRecord = (record: RestoreRecord): void => writeFileAtomic(RESTORE_RECORD, JSON.stringify(record, null, 2));

/** Keyed by the checkpoint's save time, so latest.json and its dated copy share entries. */
const recordKey = (checkpoint: Checkpoint, pane: PaneRecord): string => `${checkpoint.savedAt}#${pane.blockId}`;

const loadCheckpoint = (file = LATEST): Checkpoint => {
  if (!existsSync(file)) throw new Error(`No checkpoint at ${file}. Run "rexurrect save" first.`);
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!object(data) || !nonempty(data.savedAt) || !Number.isFinite(Date.parse(data.savedAt)) ||
      !Array.isArray(data.panes) || !data.panes.length || !data.panes.every((p) =>
        object(p) && nonempty(p.sessionId) && nonempty(p.blockId) && typeof p.sessionLabel === "string" &&
        typeof p.windowLabel === "string" && nonempty(p.cwd) && nonempty(p.program) && nonempty(p.source) &&
        (p.resume === null ? p.source === "shell" : stringList(p.resume)) &&
        (p.note === undefined || typeof p.note === "string"))) {
    throw new Error(`Invalid checkpoint at ${file}`);
  }
  const checkpoint = data as unknown as Checkpoint;
  // Older Rex records could include a prompt after "--" or an absolute
  // Claude executable. Apply today's filter before preview or delivery.
  for (const pane of checkpoint.panes) {
    if (pane.resume && (pane.source === "claude-file" ||
        (pane.source === "rex" && pane.resume[0].split("/").pop() === "claude"))) {
      pane.resume = withoutClaudePrompt(pane.resume).command;
    }
  }
  return checkpoint;
};

/** Only automatic selection can fall back. An explicitly requested file must stand on its own. */
const tryCheckpoint = (file: string): Checkpoint | undefined => {
  try { return loadCheckpoint(file); } catch { return undefined; }
};

const datedPath = (checkpoint: Pick<Checkpoint, "savedAt">): string =>
  join(STATE_DIR, `checkpoint-${new Date(checkpoint.savedAt).toISOString().replace(/[:.]/g, "-")}.json`);

const ensureDatedCopy = (checkpoint: Checkpoint): string => {
  const file = datedPath(checkpoint);
  if (!tryCheckpoint(file)) writeFileAtomic(file, JSON.stringify(checkpoint, null, 2));
  return file;
};

const selectCheckpoints = () => {
  const boot = bootTime().getTime();
  const files = listCheckpoints();
  let latest = tryCheckpoint(LATEST);
  let latestFile = LATEST;
  let restoreFile: string | undefined;
  for (const file of files) {
    const saved = tryCheckpoint(file);
    if (!saved) continue;
    if (!latest || Date.parse(saved.savedAt) > Date.parse(latest.savedAt)) {
      latest = saved;
      latestFile = file;
    }
    if (Date.parse(saved.savedAt) < boot) {
      restoreFile = Date.parse(latest.savedAt) < boot && Date.parse(latest.savedAt) > Date.parse(saved.savedAt)
        ? latestFile : file;
      break;
    }
  }
  if (!latest && (files.length || existsSync(LATEST))) throw new Error("No readable checkpoint. Save a new checkpoint first.");
  return { latest, restoreFile: restoreFile ?? latestFile };
};

const defaultRestoreFile = (): string => {
  const { latest, restoreFile } = selectCheckpoints();
  // Pin the preview to a dated file even when only latest.json survived.
  return latest && restoreFile === LATEST ? ensureDatedCopy(latest) : restoreFile;
};

const truncate = (text: string, width: number): string => (text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));

const show = (file?: string): void => {
  const checkpoint = loadCheckpoint(file);
  console.log(`Checkpoint from ${checkpoint.savedAt}: ${checkpoint.panes.length} panes\n`);
  for (const pane of checkpoint.panes) {
    const command = pane.resume ? pane.resume.join(" ") : "(shell only)";
    console.log(
      `${truncate(sanitizeForTerminal(pane.sessionLabel), 16)} ${truncate(sanitizeForTerminal(pane.windowLabel), 24)} ${truncate(pane.source, 11)} ${sanitizeForTerminal(command)}${pane.note ? `   [${sanitizeForTerminal(pane.note)}]` : ""}`,
    );
  }
};

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHARS_GLOBAL = /[\x00-\x1f\x7f-\x9f]/g;
const hasControlChars = (text: string): boolean => CONTROL_CHARS.test(text);
const sanitizeForTerminal = (text: string): string =>
  text.replace(CONTROL_CHARS_GLOBAL, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
const shellQuote = (arg: string): string => {
  if (hasControlChars(arg)) throw new Error("Refusing to shell-quote control characters");
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg;
  // Escape both ' and \ outside single quotes so POSIX shells (sh/bash/zsh) and fish parse them identically.
  return `'${arg.replace(/[\\']/g, (ch) => (ch === "\\" ? "'\\\\'" : "'\\''"))}'`;
};

const BLOCK_ID = /^block:[0-9a-f-]{36}$/;
const SESSION_ID = /^session:[0-9a-f-]{36}$/;

const createdTab = (raw: string, newSession: boolean) => {
  try {
    const data = JSON.parse(raw);
    const tab = newSession ? data.initial_windows[0] : data;
    const blockId = tab.block_ids[0];
    if (!Array.isArray(tab.block_ids) || tab.block_ids.length !== 1 ||
        !nonempty(blockId) || !BLOCK_ID.test(blockId)) return;
    if (newSession && (!nonempty(data.session_id) || !SESSION_ID.test(data.session_id))) return;
    return { blockId, sessionId: data.session_id as string, windowId: nonempty(tab.window_id) ? tab.window_id : undefined };
  } catch {
    return undefined;
  }
};

/** The conversation a resume command opens: `claude --resume <id>` or `codex resume <id>`. */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The conversation a command line opens: `claude --resume <id>`, `--resume=<id>`, `-r <id>`,
 * `codex resume [flags] <id>`. Only a real conversation id (a UUID) counts.
 */
const conversationId = (command: string[]): string | undefined => {
  for (let index = 0; index < command.length; index++) {
    const arg = command[index];
    const inline = arg.match(/^(?:--(?:resume|session-id|session|conversation)|-[rS])=(.+)$/)?.[1];
    if (inline && CONVERSATION_ID.test(inline)) return inline.toLowerCase();
    if (!["--resume", "-r", "resume", "--session-id", "--session", "-S", "--conversation"].includes(arg)) continue;
    // The id is the next argument that isn't a flag; flags may come first (codex resume --x <id>).
    for (let j = index + 1; j < command.length; j++) {
      const next = command[j];
      if (arg === "resume" && (CODEX_VALUE_FLAGS.has(next) ||
          ["-C", "--cd", "-i", "--image", "-c", "--config", "--add-dir", "--remote", "--remote-auth-token-env"].includes(next))) {
        j++;
        continue;
      }
      if (CONVERSATION_ID.test(next)) return next.toLowerCase();
      if (!next.startsWith("-")) break;
    }
  }
  return undefined;
};

/** The conversation a running agent has open now. Claude's session file wins over its command
 * line, which still shows the old id after /clear or an in-app /resume. */

/** A session file left by a crashed Claude whose pid was reused must not count: match start times
 * (Claude writes procStart in UTC, so ask ps in UTC too). */
const sessionFileIsThisProcess = (pid: number, procStart: unknown): boolean =>
  nonempty(procStart) && processStart(pid) === sameWhitespace(procStart);

const openConversation = (foreground: NonNullable<RexProcess["foreground"]>, program: string, sessionId: string, blockId: string): string | undefined => {
  if (program === "claude") {
    const active = claudeResumeFromFile(foreground.pid, ["claude"]);
    if (active) return conversationId(active.command);
    // A running Claude can predate procStart metadata or still be writing
    // its session file. Rex's selected resume record can identify it.
    const chosen = callBlock<{ records: RexResumeRecord[] }>(sessionId, blockId, "program_resume_records")
      ?.records.find(record => record.chosen);
    if (chosen && chosen.command[0].split("/").pop() === "claude") {
      const id = conversationId(withoutClaudePrompt(chosen.command).command);
      if (id) return id;
    }
  }
  return conversationId(exactArgv(foreground) ?? processArgv(foreground.pid));
};

/** Conversation ids already open in any pane of any Rex session; undefined if Rex didn't answer every call. */
interface OpenConversations {
  ids: Set<string>;
  blockSessions: Map<string, string>;
  uncertainCodexIds: Set<string>;
  uncertainCodexDirs: Set<string>;
}

const runningConversations = (sessionIds: string[]): OpenConversations | undefined => {
  const failuresBefore = rexFailures;
  const ids = new Set<string>();
  const blockSessions = new Map<string, string>();
  const uncertainCodexIds = new Set<string>();
  const uncertainCodexDirs = new Set<string>();
  const db = openCodexDb();
  try {
    for (const sessionId of sessionIds) {
      const blocks = rexJson<{ blocks: { block_id: string; flavor: string }[] }>("block", "ls", "-s", sessionId, "--json")?.blocks ?? [];
      for (const { block_id: blockId, flavor } of blocks) {
        blockSessions.set(blockId, sessionId);
        if (!flavor.endsWith("terminal.shell")) continue;
        const foreground = callBlock<RexProcess>(sessionId, blockId, "process")?.foreground;
        if (!foreground || SHELLS.has(foreground.name)) continue;
        const program = programName(foreground);
        if (program === "codex") {
          // An in-app thread switch leaves the original resume ID in ps. Match
          // the live title just like save, but never infer "open" from recency.
          const title = callBlock<{ title: string }>(sessionId, blockId, "title")?.title ?? "";
          const cwd = foreground.cwd || callBlock<{ pwd?: string | null }>(sessionId, blockId, "pwd")?.pwd || undefined;
          const matches = cwd ? codexMatches(db, title, cwd) : [];
          if (matches.length === 1) ids.add(matches[0].id.toLowerCase());
          else {
            // A launch ID can outlive a thread switch or a change of working
            // directory. Guard against duplicates without remembering it as seen.
            const startup = conversationId(exactArgv(foreground) ?? processArgv(foreground.pid));
            if (startup) uncertainCodexIds.add(startup);
            uncertainCodexDirs.add(cwd ?? "");
          }
          continue;
        }
        const id = openConversation(foreground, program, sessionId, blockId);
        if (id) ids.add(id);
      }
    }
  } finally {
    db?.close();
  }
  return rexFailures === failuresBefore ? { ids, blockSessions, uncertainCodexIds, uncertainCodexDirs } : undefined;
};

type Target = { sessionId: string; blockId: string; created: string } | { skip: string; reason?: PlanItem["reason"] };

const NO_ANSWER = "Rex did not answer; not resumed (try Resume again)";
const EXCLUDED = "excluded in ~/.config/rexurrect/exclude";

const IDLE = Symbol("verified shell");
const EXITED = Symbol("exited terminal");
const foregroundOf = (sessionId: string, blockId: string): string | typeof IDLE | typeof EXITED | undefined => {
  const failuresBefore = rexFailures;
  const info = callBlock<RexProcess>(sessionId, blockId, "process");
  if (rexFailures !== failuresBefore) return undefined;
  const foreground = info?.foreground;
  if (!foreground && info?.last_exit) return EXITED;
  if (!foreground) return undefined;
  if (foreground.name === "login") return "login";
  if (!SHELLS.has(foreground.name)) return programName(foreground);
  // A script or a shell waiting in 'read' is not a prompt. Require a plain
  // interactive shell invocation and a terminal in line-editor mode.
  const [exe, ...args] = processArgv(foreground.pid);
  if (!exe || exe.split("/").pop()?.replace(/^-/, "") !== foreground.name.replace(/^-/, "") ||
      !args.every((arg) => /^-[il]+$/.test(arg))) return "shell command";
  const mode = callBlock<{ canonical: boolean; echo: boolean }>(sessionId, blockId, "input_mode");
  if (!mode) return undefined;
  return !mode.canonical && !mode.echo ? IDLE : "shell reading input";
};

/**
 * An idle tab in the session with the pane's window label that nothing else is using: after a
 * reboot Rex can bring a tab back under a new block id, and reusing it beats leaving it empty.
 */
const idleTabWithLabel = (sessionId: string, label: string, taken: Set<string>): string | undefined => {
  if (!label) return undefined;
  const windows = rexJson<{ windows: { label?: string; layers?: { blocks?: { block_id: string; flavor?: string }[] }[] }[] }>(
    "window", "ls", "-s", sessionId, "--json",
  )?.windows ?? [];
  for (const window of windows) {
    if (window.label !== label) continue;
    const blocks = (window.layers ?? []).flatMap((layer) => layer.blocks ?? []);
    if (blocks.length !== 1 || !blocks[0].flavor?.endsWith("terminal.shell") || taken.has(blocks[0].block_id)) continue;
    if (foregroundOf(sessionId, blocks[0].block_id) === IDLE) return blocks[0].block_id;
  }
  return undefined;
};

/**
 * Where a pane's resume command should go now: its old block, an idle tab with its label, or a
 * new tab or session. Any Rex call that fails means "skip", never "the tab is gone" or "idle".
 */
const CLOSED_SINCE_BOOT = "closed since the reboot; not reopened (rexurrect restore --apply --reopen-closed brings it back)";

const resolveTarget = (
  pane: PaneRecord,
  liveSessions: Map<string, string>,
  apply: boolean,
  taken: Set<string>,
  mayCreate: boolean,
  rules: ExcludeRules,
): Target => {
  const sessionId = liveSessions.has(pane.sessionId)
    ? pane.sessionId
    : [...liveSessions].find(([, label]) => label === pane.sessionLabel)?.[0];

  if (sessionId) {
    if (isExcluded(rules, liveSessions.get(sessionId)!, pane.blockId)) return { skip: EXCLUDED };
    const failuresBefore = rexFailures;
    const blocks = rexJson<{ blocks: { block_id: string; flavor: string }[] }>("block", "ls", "-s", sessionId, "--json")?.blocks;
    if (!blocks || rexFailures !== failuresBefore) return { skip: NO_ANSWER, reason: "failed" };
    const original = blocks.find((block) => block.block_id === pane.blockId);
    if (original) {
      if (!original.flavor.endsWith("terminal.shell")) return { skip: "not a shell pane", reason: "failed" };
      const running = foregroundOf(sessionId, pane.blockId);
      if (running === undefined || running === "login") return { skip: NO_ANSWER, reason: "failed" };
      if (running === IDLE) return { sessionId, blockId: pane.blockId, created: "" };
      if (running !== EXITED) return { skip: running === pane.program ? `already running ${pane.program}` : `busy running ${running}` };
      // A completed --keep-open target cannot take input. Treat it as missing.
    }
    if (!mayCreate) return { skip: CLOSED_SINCE_BOOT, reason: "closed" };
    const reusable = idleTabWithLabel(sessionId, pane.windowLabel, taken);
    if (rexFailures !== failuresBefore) return { skip: NO_ANSWER, reason: "failed" };
    if (reusable && isExcluded(rules, liveSessions.get(sessionId)!, reusable)) return { skip: EXCLUDED };
    if (reusable) return { sessionId, blockId: reusable, created: "idle tab with its label" };
    if (!apply) return { sessionId, blockId: "(new tab)", created: "new tab" };
    const safeWindowLabel = pane.windowLabel && !pane.windowLabel.startsWith("-");
    const output = rex(
      "window", "new", "-s", sessionId,
      ...(safeWindowLabel ? [pane.windowLabel] : []),
      "-c", pane.cwd, "--focus=false", "--json",
    );
    const created = createdTab(output, false);
    if (!created) return { skip: "could not create a tab", reason: "failed" };
    if (pane.windowLabel.startsWith("-") && created.windowId) {
      const failures = rexFailures;
      rex("window", "rename", "-s", sessionId, "--", created.windowId, pane.windowLabel);
      rexFailures = failures;
    }
    return { sessionId, blockId: created.blockId, created: "new tab" };
  }

  if (!mayCreate) return { skip: CLOSED_SINCE_BOOT, reason: "closed" };
  if (!apply) return { sessionId: "(new session)", blockId: "(new tab)", created: "new session" };
  const safeSessionLabel = pane.sessionLabel && !pane.sessionLabel.startsWith("-");
  const output = rex(
    "new",
    ...(safeSessionLabel ? [pane.sessionLabel] : []),
    "-c", pane.cwd, `--window=${pane.windowLabel}`, "--json",
  );
  const created = createdTab(output, true);
  if (!created) return { skip: "could not create a session", reason: "failed" };
  const { sessionId: newSessionId, blockId } = created;
  if (pane.sessionLabel.startsWith("-")) {
    const failures = rexFailures;
    rex("session", "rename", "--", newSessionId, pane.sessionLabel);
    rexFailures = failures;
  }
  liveSessions.set(newSessionId, pane.sessionLabel);
  return { sessionId: newSessionId, blockId, created: "new session" };
};

interface PlanItem {
  blockId: string;
  sessionLabel: string;
  windowLabel: string;
  program: string;
  source: ResumeSource;
  command: string;
  action: "run" | "skip";
  detail: string;
  /** "closed": skipped because the user closed its tab since the reboot. */
  reason?: "closed" | "failed";
  note?: string;
}

interface RestoreResult {
  file: string;
  savedAt: string;
  applied: boolean;
  items: PlanItem[];
}

/** Identity of a pane's conversation across checkpoints: its id, else session/tab/command. */
const paneKey = (pane: PaneRecord): string | undefined => {
  if (!pane.resume) return undefined;
  return conversationId(pane.resume) ?? labelKey(pane);
};
const labelKey = (pane: PaneRecord): string => `${pane.sessionLabel}\u0000${pane.windowLabel}\u0000${(pane.resume ?? []).join(" ")}`;

/** Key for "was open since the boot". A guessed Codex id (newest thread in the folder) may belong
 * to another pane, so those count by session/tab/command only. */
const seenKey = (pane: PaneRecord): string | undefined => {
  if (!pane.resume) return undefined;
  return pane.source === "codex-guess" ? labelKey(pane) : paneKey(pane);
};

/** Per-boot list of what has been seen open: written by every save and every restore (dry runs
 * too), so it is complete from the first look after login, before any checkpoint is written. */
const SEEN_FILE = join(STATE_DIR, "open-since-boot.json");

const loadSeen = (boot = bootSeconds()): Set<string> => {
  try {
    const seen = JSON.parse(readFileSync(SEEN_FILE, "utf8")) as { boot?: number; keys?: string[] };
    if (typeof seen.boot === "number" && Math.abs(seen.boot - boot) <= BOOT_TOLERANCE_S && Array.isArray(seen.keys)) return new Set(seen.keys);
  } catch {
    // none yet this boot
  }
  return new Set();
};

const SEEN_LOCK = `${SEEN_FILE}.lock`;
const SEEN_LOCK_STALE_MS = 10_000;

/** Clears a seen-list lock older than 10 s, removing only the exact file judged stale (same inode). */
const clearStaleSeenLock = (): void => {
  try {
    const judged = statSync(SEEN_LOCK);
    if (Date.now() - judged.mtimeMs <= SEEN_LOCK_STALE_MS) return;
    const aside = `${SEEN_LOCK}.${process.pid}.stale`;
    renameSync(SEEN_LOCK, aside);
    if (statSync(aside).ino !== judged.ino) {
      // Moved a fresh lock another writer took in between: put it back.
      try {
        linkSync(aside, SEEN_LOCK);
      } catch {
        // a third writer holds it now
      }
    }
    unlinkSync(aside);
  } catch {
    // gone or replaced meanwhile; the caller looks again
  }
};

/**
 * Adds keys to the per-boot list. Saves and dry runs don't take the restore lock, so the
 * read-merge-write runs under its own short exclusive lock and no writer drops another's keys.
 * Nothing in the locked section spawns a process, and waiters allow 10 s, so a busy machine
 * doesn't make writers give up. Best effort: never blocks a save or restore.
 */
const rememberOpenSinceBoot = (keys: Iterable<string>): void => {
  const adding = [...keys];
  const boot = bootSeconds(); // spawns sysctl: do it before taking the lock
  const token = `${process.pid}:${Date.now()}:${Math.random()}`;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    // A bit longer than the stale limit, so a waiter can take over a lock left by a dead writer.
    for (let attempt = 0; attempt < 240; attempt++) {
      try {
        writeFileSync(SEEN_LOCK, token, { flag: "wx" });
      } catch {
        clearStaleSeenLock();
        sleepMs(50);
        continue;
      }
      try {
        const seen = loadSeen(boot);
        const before = seen.size;
        for (const key of adding) seen.add(key);
        if (seen.size !== before || !existsSync(SEEN_FILE)) writeFileAtomic(SEEN_FILE, JSON.stringify({ boot, keys: [...seen] }));
      } finally {
        // Only our own lock: if we were slow and it was cleared, another writer may hold it now.
        try {
          if (readFileSync(SEEN_LOCK, "utf8") === token) unlinkSync(SEEN_LOCK);
        } catch {
          // already gone
        }
      }
      return;
    }
  } catch {
    // best effort: checkpoints after the boot cover the same ground
  }
};

/**
 * Pane keys open at some point since this boot: the per-boot seen list, checkpoints saved after
 * the boot, and panes a restore this boot resumed into a tab. One of these whose tab is gone now
 * was closed on purpose, and Resume leaves it closed.
 */
const openSinceBoot = (record: RestoreRecord, checkpoint: Checkpoint, file: string): Set<string> => {
  const seen = loadSeen();
  const boot = bootTime().getTime();
  for (const saved of listCheckpoints()) {
    if (saved === file) continue;
    let loaded: Checkpoint;
    try {
      loaded = loadCheckpoint(saved);
    } catch {
      continue;
    }
    if (Date.parse(loaded.savedAt) < boot) break; // newest first: the rest are older
    for (const pane of loaded.panes) {
      const key = seenKey(pane);
      if (key) seen.add(key);
    }
  }
  for (const pane of checkpoint.panes) {
    const key = paneKey(pane);
    const entry = record.panes[recordKey(checkpoint, pane)];
    if (key && entry && !entry.pending && !startupFailed(entry)) seen.add(key);
  }
  return seen;
};

/**
 * Work out, and with apply carry out, the resume command for every saved pane. Skips a
 * conversation already open in any pane and a pane an earlier restore this boot already
 * resumed, so a second restore never opens a duplicate tab. With apply it holds the restore
 * lock; `onlyOnce` (the login restore) also gives up if this boot was restored meanwhile.
 */
const restore = (file: string, apply: boolean, onlyOnce = false, reopenClosed = false): RestoreResult | undefined => {
  const release = apply ? acquireRestoreLock() : () => {};
  if (!release) throw new Error("Another restore is running (Restore at Login?). Wait for it to finish, then try again.");
  try {
    if (onlyOnce && restoredThisBoot()) return undefined;
    return restoreUnlocked(file, apply, reopenClosed);
  } finally {
    release();
  }
};

/**
 * Whether the tab an earlier restore this boot resumed a pane into is still open. A tab that is
 * open is never resumed into again, and no new tab is made for its pane: under load its shell can
 * take minutes to read the typed command, and typing again would start a second copy (or send
 * the command to the agent as a message). If Rex doesn't answer, assume it is still open.
 */
const earlierTabOpen = (earlier: { sessionId: string; blockId: string }, liveSessions: Map<string, string>): boolean | undefined => {
  if (!liveSessions.has(earlier.sessionId)) return false; // its session was closed
  const failuresBefore = rexFailures;
  const blocks = rexJson<{ blocks: { block_id: string }[] }>("block", "ls", "-s", earlier.sessionId, "--json")?.blocks;
  if (!blocks || rexFailures !== failuresBefore) return undefined;
  return blocks.some((block) => block.block_id === earlier.blockId);
};

/** Rex confirms delivery, not execution. Short commands report the shell
 * result. Long-running programs must take the foreground and stay there.
 * An uncertain delivery reserves the tab until we can confirm its outcome. */
const receiptPath = (id: string): string => join(STATE_DIR, `launch-${id}.result`);
// A foreground application can still reject its options during startup.
// A later exit after established use is not a request to open it again.
const startupFailed = (entry: RestoreRecord["panes"][string]): boolean => {
  if (!entry.observed || !CONVERSATION_ID.test(entry.observed)) return false;
  try {
    const file = receiptPath(entry.observed);
    return readFileSync(file, "utf8") === "failed" && statSync(file).mtimeMs - Date.parse(entry.at) <= 30_000;
  } catch { return false; }
};

const launchStatus = (entry: RestoreRecord["panes"][string], pane: PaneRecord, wait: boolean): "ok" | "failed" | "pending" => {
  if (!entry.pending) return startupFailed(entry) ? "failed" : "ok";
  if (!CONVERSATION_ID.test(entry.pending)) return "pending";
  let previousPid: number | undefined;
  let stable = 0;
  for (let attempt = 0; attempt <= (wait ? 16 : 4); attempt++) {
    if (attempt) sleepMs(150);
    try {
      const result = readFileSync(receiptPath(entry.pending), "utf8");
      if (result === "ok" || result === "failed") return result;
    } catch { /* The program may still be starting. */ }
    const fg = callBlock<RexProcess>(entry.sessionId, entry.blockId, "process")?.foreground;
    if (fg && !SHELLS.has(fg.name) && programName(fg) === pane.program) {
      stable = previousPid === fg.pid ? stable + 1 : 0;
      if (stable >= 4) return "ok";
      previousPid = fg.pid;
    } else previousPid = undefined;
  }
  return "pending";
};

const UNCONFIRMED = "Launch unconfirmed. Check the tab. If nothing started, close that tab and refresh to retry.";
const SHELL_FAILED = "The shell reported a failed launch. Check the directory and command, then retry.";

const restoreUnlocked = (file: string, apply: boolean, reopenClosed: boolean): RestoreResult => {
  const checkpoint = loadCheckpoint(file);
  const listSessions = () => rexJson<{ sessions: { session_id: string; label: string }[] }>("ls", "--json")?.sessions;
  // Without a full answer we can't tell what is already open, so don't guess: retry (listing the
  // sessions again, in case one closed meanwhile), then stop.
  let liveSessions = new Map<string, string>();
  let openConversations: OpenConversations | undefined;
  for (let attempt = 0; !openConversations && attempt < 3; attempt++) {
    if (attempt > 0) sleepMs(REX_WAIT_INTERVAL_MS);
    const sessions = listSessions();
    if (!sessions) continue;
    liveSessions = new Map(sessions.map((session) => [session.session_id, session.label]));
    openConversations = runningConversations([...liveSessions.keys()]);
  }
  if (liveSessions.size === 0 && !openConversations) throw new Error("Could not reach Rex. Open the Rex app, then try again.");
  if (!openConversations) throw new Error("Rex did not answer while checking open tabs; nothing restored. Try again in a minute.");
  const record = loadRestoreRecord();
  // Rex keeps a block ID when its pane moves between sessions. Follow the
  // block so an outstanding send cannot look closed just because it moved.
  for (const [key, entry] of Object.entries(record.panes)) {
    entry.sessionId = openConversations.blockSessions.get(entry.blockId) ?? entry.sessionId;
    // Older records predate the conversation field. Recover it from the
    // original snapshot. Missing snapshot means unknown, not "no ID".
    if (entry.pending && entry.conversation === undefined) {
      const savedAt = key.split("#")[0];
      if (!Number.isFinite(Date.parse(savedAt))) continue;
      const original = savedAt === checkpoint.savedAt ? checkpoint : tryCheckpoint(datedPath({ savedAt }));
      const source = original?.panes.find(pane => recordKey(original, pane) === key);
      if (source?.resume) entry.conversation = conversationId(source.resume) ?? null;
    }
  }
  // Record what is open right now (dry runs too, e.g. the app's plan at login).
  rememberOpenSinceBoot(openConversations.ids);
  // Only a checkpoint from before the boot can have tabs "closed since the reboot". Restoring a
  // later one (Rex lost its sessions without a reboot) recreates every missing tab.
  const fromBeforeBoot = Date.parse(checkpoint.savedAt) < bootTime().getTime();
  const openSinceTheBoot = fromBeforeBoot ? openSinceBoot(record, checkpoint, file) : new Set<string>();
  // Tabs this pass or an earlier one this boot sent a command to: never reuse them for another pane.
  // Also every saved pane's own tab: reusing one for another pane would put two commands in it.
  const taken = new Set([...Object.values(record.panes).map((entry) => entry.blockId), ...checkpoint.panes.map((pane) => pane.blockId)]);
  const claimedThisPass = new Set<string>();
  const ownBlock = process.env.REX_BLOCK;
  if (ownBlock) taken.add(ownBlock);
  const excludeRules = loadExcludeRules();
  const items: PlanItem[] = [];

  for (const pane of checkpoint.panes) {
    if (!pane.resume) continue;
    const manualClaude = pane.source === "claude-unverified" ||
      (pane.source === "relaunch" && (pane.program === "claude" || pane.resume[0].split("/").pop() === "claude"));
    const unresolved = manualClaude || pane.source === "codex-guess";
    const unsafeChars = !unresolved && (hasControlChars(pane.cwd) || pane.resume.some(hasControlChars));
    const command = manualClaude
      ? "claude --resume"
      : unresolved
        ? "codex resume"
        : unsafeChars
          ? `cd ${JSON.stringify(pane.cwd)} && ${pane.resume.map((arg) => JSON.stringify(arg)).join(" ")}`
          : `cd ${shellQuote(pane.cwd)} && ${pane.resume.map(shellQuote).join(" ")}`;
    const base = { blockId: pane.blockId, sessionLabel: pane.sessionLabel, windowLabel: pane.windowLabel, program: pane.program, source: pane.source, command, note: pane.note };
    if (isExcluded(excludeRules, pane.sessionLabel, pane.blockId)) {
      items.push({ ...base, action: "skip", detail: EXCLUDED });
      continue;
    }
    if (pane.blockId === ownBlock) {
      items.push({ ...base, action: "skip", detail: "this pane is running rexurrect; run the command yourself" });
      continue;
    }
    if (unresolved) {
      items.push({ ...base, action: "skip", reason: "failed", note: undefined,
        detail: manualClaude ? "No verified Claude session. Select the conversation manually." : "No verified Codex thread. Select the conversation manually." });
      continue;
    }
    if (unsafeChars) {
      items.push({ ...base, action: "skip", reason: "failed", detail: "Command or working directory contains control characters; run it manually." });
      continue;
    }
    const id = conversationId(pane.resume);
    if (id && openConversations.ids.has(id)) {
      const key = recordKey(checkpoint, pane);
      const settledTokens = new Map<string, string>();
      for (const [entryKey, entry] of Object.entries(record.panes)) {
        if (entry.pending && (entryKey === key || entry.conversation === id)) {
          settledTokens.set(entryKey, entry.pending);
          entry.observed = entry.pending;
          delete entry.pending;
        }
      }
      if (settledTokens.size > 0) {
        if (apply) {
          saveRestoreRecord(record);
        } else {
          const release = acquireRestoreLock();
          if (release) {
            try {
              const fresh = loadRestoreRecord();
              let changed = false;
              for (const [entryKey, token] of settledTokens) {
                const entry = fresh.panes[entryKey];
                if (entry?.pending === token) {
                  entry.observed = token;
                  delete entry.pending;
                  changed = true;
                }
              }
              if (changed) saveRestoreRecord(fresh);
            } finally {
              release();
            }
          }
        }
      }
      items.push({ ...base, action: "skip", detail: "conversation already open in a tab" });
      continue;
    }
    if (pane.program === "codex" && ((id && openConversations.uncertainCodexIds.has(id)) ||
        openConversations.uncertainCodexDirs.has(pane.cwd) || openConversations.uncertainCodexDirs.has(""))) {
      items.push({ ...base, action: "skip", reason: "failed", detail: "Could not rule out a running copy of this Codex thread. Refresh before resuming." });
      continue;
    }
    const key = recordKey(checkpoint, pane);
    const earlier = record.panes[key];
    // The same source pane, destination or conversation can appear in
    // multiple snapshots. A pending send is a reservation across all of them.
    let reserved = false;
    for (const [otherKey, entry] of Object.entries(record.panes)) {
      if (otherKey === key || !entry.pending) continue;
      if (entry.blockId !== pane.blockId && entry.blockId !== earlier?.blockId && !otherKey.endsWith("#" + pane.blockId) &&
          !(id && (entry.conversation === undefined || entry.conversation === id))) continue;
      if (earlierTabOpen(entry, liveSessions) === false) continue;
      // A different checkpoint can target a different program. Only an
      // explicit receipt can settle its send here.
      if (CONVERSATION_ID.test(entry.pending)) {
        try {
          const receipt = readFileSync(receiptPath(entry.pending), "utf8");
          if (receipt === "failed" || receipt === "ok") continue;
        } catch { /* No receipt yet. */ }
      }
      reserved = true;
      break;
    }
    if (reserved) {
      items.push({ ...base, action: "skip", reason: "failed", detail: UNCONFIRMED });
      continue;
    }
    const stillOpen = earlier ? earlierTabOpen(earlier, liveSessions) : false;
    if (stillOpen === undefined) {
      items.push({ ...base, action: "skip", reason: "failed", detail: NO_ANSWER });
      continue;
    }
    if (stillOpen) {
      const status = launchStatus(earlier, pane, false);
      if (status === "pending") {
        items.push({ ...base, action: "skip", reason: "failed", detail: UNCONFIRMED });
        continue;
      }
      if (status === "ok") {
        if (apply && earlier.pending) {
          earlier.observed = earlier.pending;
          delete earlier.pending;
          saveRestoreRecord(record);
        }
        items.push({ ...base, action: "skip", detail: `already resumed at ${earlier.at.slice(11, 16)} UTC` });
        continue;
      }
    }
    // Its tab was open at some point since the reboot and is gone now: the user closed it.
    // A failed launch in a still-open replacement tab is a retry, even
    // when the app saw it alive during its automatic post-restore refresh.
    const mayCreate = stillOpen || reopenClosed || ![paneKey(pane), seenKey(pane)].some((key) => key && openSinceTheBoot.has(key));
    const cwdAvailable = (): boolean => {
      try {
        return statSync(pane.cwd).isDirectory();
      } catch {
        return false;
      }
    };
    if (mayCreate && !cwdAvailable()) {
      items.push({ ...base, action: "skip", reason: "failed", detail: "Working directory unavailable. Restore it and retry." });
      continue;
    }
    const canReuseEarlier = stillOpen &&
      earlier.blockId !== ownBlock &&
      !checkpoint.panes.some((other) => other !== pane && other.blockId === earlier.blockId) &&
      !Object.entries(record.panes).some(([otherKey, entry]) => otherKey !== key && entry.blockId === earlier.blockId) &&
      !claimedThisPass.has(earlier.blockId);
    const takenForPane = canReuseEarlier
      ? new Set([...taken].filter((blockId) => blockId !== earlier.blockId))
      : taken;
    const target = resolveTarget(pane, liveSessions, apply, takenForPane, mayCreate, excludeRules);
    if ("skip" in target) {
      items.push({ ...base, action: "skip", detail: target.skip, reason: target.reason });
      continue;
    }
    if (!mayCreate && !cwdAvailable()) {
      items.push({ ...base, action: "skip", reason: "failed", detail: "Working directory unavailable. Restore it and retry." });
      continue;
    }
    if (apply) {
      // A brand-new Mac terminal runs login and shell init commands (e.g. brew, git, starship)
      // before its interactive shell prompt is ready. Wait for IDLE, but never send if it stays busy.
      const isNew = target.created === "new tab" || target.created === "new session";
      let running = foregroundOf(target.sessionId, target.blockId);
      for (let tries = 0; isNew && running !== IDLE && running !== EXITED && tries < 25; tries++) {
        sleepMs(200);
        running = foregroundOf(target.sessionId, target.blockId);
      }
      const label = listSessions()?.find((s) => s.session_id === target.sessionId)?.label;
      if (label === undefined) {
        items.push({ ...base, action: "skip", reason: "failed", detail: NO_ANSWER });
        continue;
      }
      const rules = loadExcludeRules();
      if (isExcluded(rules, label, target.blockId) || isExcluded(rules, pane.sessionLabel, pane.blockId)) {
        items.push({ ...base, action: "skip", detail: EXCLUDED });
        continue;
      }
      if (running === IDLE) running = foregroundOf(target.sessionId, target.blockId);
      if (running !== IDLE) {
        items.push({ ...base, action: "skip", reason: "failed", detail: running === undefined || running === EXITED ? NO_ANSWER : `busy running ${running}` });
        continue;
      }
      const failuresBefore = rexFailures;
      // One terminal write prevents a failed second call leaving a half-sent command for a retry.
      const pending = randomUUID();
      const path = shellQuote(receiptPath(pending));
      const delivery = { sessionId: target.sessionId, blockId: target.blockId, at: new Date().toISOString(), pending, conversation: id ?? null };
      // Journal before delivery so a crash during rex send cannot lose the reservation.
      record.panes[key] = delivery;
      saveRestoreRecord(record);
      deliveryUncertain = false;
      rex("send", "-s", target.sessionId, "-b", target.blockId, `${command} && printf ok > ${path} || printf failed > ${path}\r`);
      if (rexFailures !== failuresBefore) {
        if (deliveryUncertain) {
          taken.add(target.blockId);
          claimedThisPass.add(target.blockId);
          if (id) openConversations.ids.add(id);
        } else {
          if (earlier) record.panes[key] = earlier;
          else delete record.panes[key];
          saveRestoreRecord(record);
        }
        items.push({ ...base, action: "skip", reason: "failed", detail: deliveryUncertain ? UNCONFIRMED : "Could not start Rex CLI. Check the installation and retry." });
        continue;
      }
      taken.add(target.blockId);
      claimedThisPass.add(target.blockId);
      const outcome = launchStatus(record.panes[key], pane, true);
      if (outcome !== "ok") {
        if (outcome === "pending" && id) openConversations.ids.add(id);
        items.push({ ...base, action: "skip", reason: "failed", detail: outcome === "failed" ? SHELL_FAILED : UNCONFIRMED });
        continue;
      }
      record.panes[key].observed = pending;
      delete record.panes[key].pending;
      saveRestoreRecord(record);
    }
    taken.add(target.blockId);
    claimedThisPass.add(target.blockId);
    if (id) openConversations.ids.add(id);
    items.push({ ...base, action: "run", detail: target.created || "same pane" });
  }
  // A manual Resume of the pre-boot checkpoint counts as this boot's restore.
  const result = { file, savedAt: checkpoint.savedAt, applied: apply, items };
  if (apply && fromBeforeBoot && !hasFailures(result)) markRestoredThisBoot();
  return result;
};

const hasFailures = (result: RestoreResult): boolean => result.items.some((item) => item.reason === "failed");

const printRestore = (result: RestoreResult): void => {
  const heading = !result.applied ? "Dry run of" : hasFailures(result) ? "Incomplete restore of" : "Restored";
  console.log(`${heading} checkpoint from ${result.savedAt}\n(${sanitizeForTerminal(result.file)})\n`);
  for (const item of result.items) {
    const label = `${truncate(sanitizeForTerminal(item.sessionLabel), 16)} ${truncate(sanitizeForTerminal(item.windowLabel), 24)}`;
    const detail = sanitizeForTerminal(item.detail);
    const command = sanitizeForTerminal(item.command);
    if (item.action === "skip") {
      console.log(`${label} skip: ${detail}${item.detail.startsWith("this pane") ? `: ${command}` : ""}`);
      continue;
    }
    const where = item.detail === "same pane" ? "" : ` (${detail})`;
    console.log(`${label} ${result.applied ? "ran" : "would run"}${where}: ${command}`);
  }
  if (!result.applied) console.log("\nNothing was sent (only which tabs are open was noted). Add --apply to run these.");
};

/** Last save, boot time, and which checkpoint restore would use. */
const status = () => {
  const { latest, restoreFile } = selectCheckpoints();
  const restoreFrom = existsSync(restoreFile) ? loadCheckpoint(restoreFile) : undefined;
  return {
    latestSavedAt: latest?.savedAt ?? null,
    latestPanes: latest?.panes.length ?? 0,
    bootTime: bootTime().toISOString(),
    restoreFile: restoreFrom ? restoreFile : null,
    restoreSavedAt: restoreFrom?.savedAt ?? null,
    checkpoints: listCheckpoints().length,
    stateDir: STATE_DIR,
    restoredThisBoot: restoredThisBoot(),
    restoreRunning: restoreLockIsLive(),
    autoRestoreStarted: autoRestoreStartedThisBoot(),
    autoRestoreFinished: autoRestoreFinishedThisBoot(),
  };
};

const sleepMs = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * For an unattended Mac (run at login by a LaunchAgent): right after a reboot,
 * open Rex, wait for its server, and resume the panes from the pre-boot
 * checkpoint. Does nothing when the Mac booted long ago, when there is no
 * checkpoint from before this boot, or when it already ran for this boot.
 */
const autorestore = (): void => {
  const boot = bootTime();
  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  if (Date.now() - boot.getTime() > AUTORESTORE_WITHIN_MS) return log("Booted over 30 minutes ago; nothing to do.");
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileAtomic(AUTORESTORE_STARTED, JSON.stringify({ boot: bootSeconds(), at: new Date().toISOString() }));
  let outcome = "error";
  try {
    outcome = autorestoreThisBoot(boot, log);
  } finally {
    // Every exit, even a throw, tells the app to stop waiting.
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileAtomic(AUTORESTORE_FINISHED, JSON.stringify({ boot: bootSeconds(), outcome, at: new Date().toISOString() }));
  }
};

const autorestoreThisBoot = (boot: Date, log: (message: string) => void): string => {
  if (restoredThisBoot()) return (log("Already restored after this boot."), "already restored");
  const file = defaultRestoreFile();
  if (!existsSync(file) || Date.parse(loadCheckpoint(file).savedAt) >= boot.getTime()) {
    return (log("No checkpoint from before this boot; nothing to restore."), "nothing to restore");
  }
  try {
    execFileSync("open", ["-g", "-b", REX_BUNDLE_ID], { stdio: "ignore" });
  } catch {
    log("Could not open Rex.app; waiting for its server anyway.");
  }
  // Rex has no "server ready" signal, so retry a cheap command a bounded number of times (10 minutes).
  log("Waiting for Rex's server…");
  const started = Date.now();
  let answered = Boolean(rex("ls", "--json"));
  const waitLimitMs = REX_WAIT_ATTEMPTS * REX_WAIT_INTERVAL_MS;
  for (let attempt = 1; !answered && attempt < REX_WAIT_ATTEMPTS && Date.now() - started < waitLimitMs; attempt++) {
    sleepMs(REX_WAIT_INTERVAL_MS);
    answered = Boolean(rex("ls", "--json"));
    if (attempt % 12 === 0) log(`Still waiting for Rex's server (${Math.round((Date.now() - started) / 1000)} s).`);
  }
  if (!answered) {
    process.exitCode = 1;
    log("Rex's server never answered; nothing restored. Use Resume in the Rexurrect menu.");
    return "rex never answered";
  }
  log(`Rex answered after ${Math.round((Date.now() - started) / 1000)} s.`);
  // Give Rex a moment to finish restoring its own panes before typing into them.
  sleepMs(REX_WAIT_INTERVAL_MS * 2);
  // A manual Resume may be running: wait for it. restore() re-checks the marker under the lock.
  for (let attempt = 0; restoreLockIsLive() && attempt < REX_WAIT_ATTEMPTS; attempt++) {
    if (attempt % 12 === 0) log("Waiting for a Resume from the app to finish…");
    sleepMs(REX_WAIT_INTERVAL_MS);
  }
  log("Restoring.");
  const result = restore(file, true, true);
  if (!result) return (log("Resume already ran from the app; nothing to do."), "already restored");
  printRestore(result);
  if (hasFailures(result)) {
    process.exitCode = 1;
    return "incomplete";
  }
  return "restored";
};

const main = (): void => {
  const [command = "save", ...rest] = process.argv.slice(2);
  if (command === "--check-runtime") return;
  const apply = rest.includes("--apply");
  const json = rest.includes("--json");
  const file = rest.find((arg) => !arg.startsWith("--"));
  if (command === "save") return save();
  if (command === "show") return show(file);
  if (command === "restore") {
    const result = restore(file ?? defaultRestoreFile(), apply, false, rest.includes("--reopen-closed"));
    if (!result) return;
    if (hasFailures(result)) process.exitCode = 1;
    return json ? console.log(JSON.stringify(result)) : printRestore(result);
  }
  if (command === "autorestore") return autorestore();
  if (command === "status") {
    const result = status();
    return console.log(json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  }
  console.log("Usage: rexurrect save | show [FILE] | restore [FILE] [--apply] [--reopen-closed] [--json] | status [--json] | autorestore");
  console.log("A restore without --apply types nothing, but records which conversations are open (open-since-boot.json).");
  process.exitCode = 1;
};

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (process.argv.includes("--json")) console.log(JSON.stringify({ error: message }));
  else console.error(message);
  process.exitCode = 1;
}
