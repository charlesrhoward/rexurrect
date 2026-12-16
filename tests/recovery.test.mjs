import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const sessionId = "session:10000000-0000-4000-8000-000000000001";
const blockId = "block:10000000-0000-4000-8000-0000deadbeef";
const newBlock = "block:10000000-0000-4000-8000-000000000003";
const lost = "block:10000000-0000-4000-8000-000000000004";
const current = "10000000-0000-4000-8000-000000000005";
const previous = "10000000-0000-4000-8000-000000000006";
const boot = Math.floor(Date.now() / 1000) - 180;
const pane = { sessionId, blockId, sessionLabel: "Work", windowLabel: "Tab", windowId: "win", cwd: "/tmp",
  title: "Current task", program: "codex", source: "codex-title", resume: ["codex", "resume", current] };
const savedAt = "2000-01-01T00:00:00.000Z";
const dated = "checkpoint-2000-01-01T00-00-00-000Z.json";

function sandbox(t, panes = [pane]) {
  const home = mkdtempSync(join(tmpdir(), "rexurrect-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".local/state/rexurrect");
  for (const dir of [state, join(home, ".codex"), join(home, ".config/rexurrect")]) mkdirSync(dir, { recursive: true });
  const put = (file, data) => writeFileSync(join(state, file), typeof data === "string" ? data : JSON.stringify(data));
  const read = (file) => JSON.parse(readFileSync(join(state, file), "utf8"));
  const exclude = (rule) => writeFileSync(join(home, ".config/rexurrect/exclude"), rule);
  const calls = () => existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8").trim().split("\n").map(JSON.parse) : [];
  put(dated, { savedAt, panes });
  put("latest.json", { savedAt, panes });
  const run = (fixture, ...args) => {
    const child = spawnSync(process.execPath, ["--no-warnings", "--import", join(import.meta.dirname, "fake-rex.mjs"),
      join(import.meta.dirname, "../bin/rexurrect.ts"), ...args], {
      env: { HOME: home, PATH: home, ...(fixture.env ?? {}), FIXTURE: JSON.stringify({ sessionId, blockId, newBlock, boot, ...fixture }) },
      timeout: 10000, encoding: "utf8",
    });
    assert.ifError(child.error);
    if (child.status === 0 || args.includes("--json")) assert.equal(child.stderr, "");
    return { code: child.status, out: child.stdout, error: child.stderr, json: args.includes("--json") ? JSON.parse(child.stdout) : undefined };
  };
  const restore = (fixture = {}, ...args) => run(fixture, "restore", "--json", ...args);
  const status = () => run({}, "status", "--json").json;
  const db = () => new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  return { home, state, put, read, calls, exclude, restore, run, status, db };
}

function addThreads(s) {
  const db = s.db();
  db.exec("CREATE TABLE threads(id, name, cwd, archived, updated_at_ms, thread_source)");
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, '/tmp', 0, ?, 'user')");
  insert.run(current, "Current task", 1);
  insert.run(previous, "Other task", 2);
  db.close();
}

test("failed input is retriable, successful retry records the boot exactly once", (t) => {
  const s = sandbox(t);
  assert.equal(s.restore().json.items[0].action, "run");
  const failure = s.restore({ reject: true }, "--apply");
  assert.equal(failure.code, 1);
  assert.equal(failure.json.items[0].reason, "failed");
  assert.equal(s.status().restoredThisBoot, false);
  assert.equal(s.restore({}, "--apply").code, 0);
  assert.equal(s.status().restoredThisBoot, true);
  assert.equal(s.restore({}, "--apply").json.items[0].action, "skip");
  assert.equal(s.calls().length, 2);
  assert.ok(s.calls()[1].at(-1).startsWith("cd /tmp && codex resume " + current + " && printf ok"));
});

test("login restore reports incomplete, retries outstanding panes only", (t) => {
  const s = sandbox(t, [pane, { ...pane, blockId: lost, windowLabel: "Other", resume: ["codex", "resume", previous] }]);
  s.restore();
  assert.equal(s.run({ badCreation: "{" }, "autorestore").code, 1);
  assert.equal(s.read("autorestore-finished.json").outcome, "incomplete");
  assert.equal(s.status().restoredThisBoot, false);
  assert.equal(s.run({}, "autorestore").code, 0);
  assert.equal(s.read("autorestore-finished.json").outcome, "restored");
  assert.equal(s.status().restoredThisBoot, true);
  assert.deepEqual(s.calls().filter(x => x[0] === "send").map(x => x[4]), [blockId, newBlock]);
});

test("exclude * protects every pane in save and at login", (t) => {
  const s = sandbox(t);
  s.exclude("*");
  const empty = s.run({}, "save");
  assert.equal(empty.code, 1);
  assert.match(empty.error, /nothing saved/);
  assert.equal(s.restore().json.items[0].action, "skip");
  assert.equal(s.run({}, "autorestore").code, 0);
  assert.deepEqual(s.calls(), []);
});

test("excluded idle target, live rename and final rename cannot receive input", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  s.exclude("deadbeef");
  for (const flags of [[], ["--apply"]]) assert.match(s.restore({}, ...flags).json.items[0].detail, /excluded/);
  s.exclude("Avoid*");
  for (const fixture of [{ label: "Avoid this" }, { renamed: "Avoid this" }]) {
    assert.match(s.restore(fixture, "--apply").json.items[0].detail, /excluded/);
  }
  assert.deepEqual(s.calls(), []);
});

test("a matching idle tab cannot reopen a closed conversation without an explicit override", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  s.put("open-since-boot.json", { boot, keys: [current] });
  assert.equal(s.restore().json.items[0].reason, "closed");
  assert.equal(s.restore({}, "--apply").json.items[0].reason, "closed");
  assert.deepEqual(s.calls(), []);
  assert.equal(s.restore({}, "--apply", "--reopen-closed").json.items[0].action, "run");
  assert.equal(s.calls()[0][4], blockId);
});

test("invalid process output at the final check never means idle", (t) => {
  const s = sandbox(t);
  s.restore();
  for (const bad of ["", "{", "{}", "null", '{"foreground":null}', '{"foreground":{"name":"zsh"}}']) {
    const result = s.restore({ badAt: 4, bad }, "--apply");
    assert.equal(result.code, 1);
    assert.equal(result.json.items[0].reason, "failed");
  }
  assert.deepEqual(s.calls(), []);
  assert.equal(s.status().restoredThisBoot, false);
  const invalid = s.run({ badAt: 1, bad: "{" }, "save");
  assert.equal(invalid.code, 1);
  assert.match(invalid.error, /last checkpoint stands/);
  assert.equal(s.read("latest.json").savedAt, savedAt);
});

test("busy existing and newly created tabs never receive input", (t) => {
  const s = sandbox(t);
  for (const program of ["vim", "shell"]) assert.equal(s.restore({ program }).json.items[0].action, "skip");
  s.put(dated, { savedAt, panes: [{ ...pane, blockId: lost, windowLabel: "Other" }] });
  assert.equal(s.restore({ newProgram: "vim" }, "--apply").code, 1);
  assert.deepEqual(s.calls().map(x => x[0]), ["window"]);
});

test("Codex title beats stale argv, and plain Codex works without a resume argument", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  addThreads(s);
  for (const argv of ["codex", "codex resume " + previous]) {
    const result = s.restore({ program: "codex", argv });
    assert.equal(result.code, 0);
    assert.match(result.json.items[0].detail, /already open/);
  }
  assert.deepEqual(s.read("open-since-boot.json").keys, [current]);
  assert.deepEqual(s.calls(), []);
});

test("an unreadable Codex schema does not break unrelated restores or remember stale argv", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }, { ...pane, blockId: newBlock, program: "claude", resume: ["claude", "--resume", previous] }]);
  s.db().close();
  const result = s.restore({ program: "codex", argv: "codex resume " + previous });
  assert.equal(result.json.items[0].reason, "failed");
  assert.equal(result.json.items[1].action, "run");
  assert.deepEqual(s.read("open-since-boot.json").keys, []);
});

test("save keeps Codex flag values and strips replay selectors, prompt and arbitrary config", (t) => {
  const s = sandbox(t);
  addThreads(s);
  const argv = "codex --model modelA resume " + previous + " --profile profileA -s read-only --enable feature --last -c secret=private --no-alt-screen prompt --not-an-option";
  assert.equal(s.run({ program: "codex", argv }, "save").code, 0);
  assert.deepEqual(s.read("latest.json").panes[0].resume, [
    "codex", "resume", current, "--model", "modelA", "--profile", "profileA", "-s", "read-only", "--enable", "feature", "--no-alt-screen",
  ]);
});

test("invalid latest and broken dated snapshots are bypassed and a new save repairs latest", (t) => {
  const s = sandbox(t);
  s.put("latest.json", "{");
  s.put("checkpoint-2001.json", "{");
  s.put("checkpoint-2002.json", { savedAt, panes: [{}] });
  assert.equal(s.status().latestSavedAt, savedAt);
  assert.equal(s.restore().json.savedAt, savedAt);
  assert.equal(s.restore({}, s.status().stateDir + "/checkpoint-2001.json").code, 1);
  assert.equal(s.run({}, "save").code, 0);
  assert.ok(Date.parse(s.read("latest.json").savedAt) > boot * 1000);
  assert.equal(s.status().restoreSavedAt, savedAt);
});

test("latest survives a broken dated twin and a first postboot save", (t) => {
  const s = sandbox(t);
  s.put(dated, "{");
  s.put("checkpoint-1999.json", { savedAt: "1999-01-01T00:00:00.000Z", panes: [pane] });
  assert.equal(s.restore().json.savedAt, savedAt);
  s.put(dated, "{");
  assert.equal(s.run({}, "save").code, 0);
  assert.equal(s.restore().json.savedAt, savedAt);
});

test("ambiguous live titles are not evidence that the startup conversation is still open", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  addThreads(s);
  const db = s.db();
  db.exec("UPDATE threads SET name = 'Current task'");
  db.close();
  const fixture = { program: "codex", argv: "codex resume " + previous };
  assert.equal(s.restore(fixture).json.items[0].reason, "failed");
  assert.equal(s.restore(fixture, "--apply").code, 1);
  assert.deepEqual(s.calls(), []);
  assert.deepEqual(s.read("open-since-boot.json").keys, []);
});

test("failure checking an earlier send cannot finish a partial boot", (t) => {
  const s = sandbox(t);
  s.restore();
  s.put("restore-record.json", { boot, panes: { [savedAt + "#" + blockId]: { sessionId, blockId, at: savedAt } } });
  const res = s.restore({ badBlockListAt: 2 }, "--apply");
  assert.equal(res.json.items[0].reason, "failed");
  assert.equal(res.code, 1);
  assert.equal(s.status().restoredThisBoot, false);
  assert.deepEqual(s.calls(), []);
});

test("a Codex startup ID in another directory blocks a possible duplicate without marking it seen", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost, cwd: "/elsewhere" }]);
  const fixture = { program: "codex", argv: "codex resume " + current };
  assert.equal(s.restore(fixture).json.items[0].reason, "failed");
  assert.equal(s.restore(fixture, "--apply").code, 1);
  assert.deepEqual(s.calls(), []);
  assert.deepEqual(s.read("open-since-boot.json").keys, []);
});

test("Codex aliases and inline values survive without selector flags or attachments", (t) => {
  const s = sandbox(t);
  addThreads(s);
  const argv = "codex resume --last --all -m modelB -p profileB --sandbox=read-only --config=private -i image.png --yolo";
  assert.equal(s.run({ program: "codex", argv }, "save").code, 0);
  assert.deepEqual(s.read("latest.json").panes[0].resume, [
    "codex", "resume", current, "-m", "modelB", "-p", "profileB", "--sandbox=read-only", "--yolo",
  ]);
});

test("scripts and shells waiting for input are never sent commands", (t) => {
  const s = sandbox(t);
  for (const fixture of [
    { program: "bash", exact: ["/bin/bash", "-c", "read response"] },
    { program: "sh", exact: ["sh", "job.sh"] },
    { program: "zsh", canonical: true },
  ]) {
    assert.equal(s.restore(fixture).json.items[0].action, "skip");
    assert.equal(s.restore(fixture, "--apply").json.items[0].action, "skip");
  }
  assert.deepEqual(s.calls(), []);
});

test("a finished keep-open tab cannot prevent other saves and restores", (t) => {
  const s = sandbox(t);
  const fixture = { finished: true };
  assert.equal(s.run(fixture, "save").code, 0);
  assert.equal(s.read("latest.json").panes.length, 1);
  assert.equal(s.restore(fixture).json.items[0].action, "run");
  assert.equal(s.restore(fixture, "--apply").code, 0);
  assert.equal(s.calls().length, 1);
});

test("a missing working directory fails before a terminal write", (t) => {
  const s = sandbox(t, [{ ...pane, cwd: "/nonexistent-rr-test-directory" }]);
  assert.equal(s.restore().json.items[0].reason, "failed");
  assert.equal(s.restore({}, "--apply").code, 1);
  assert.equal(s.status().restoredThisBoot, false);
  assert.deepEqual(s.calls(), []);
});

test("delivery followed by shell failure remains retriable", (t) => {
  const s = sandbox(t);
  s.restore();
  assert.equal(s.restore({ failure: true }, "--apply").code, 1);
  assert.equal(s.status().restoredThisBoot, false);
  assert.equal(s.restore({}, "--apply").code, 0);
  assert.equal(s.status().restoredThisBoot, true);
  assert.equal(s.calls().length, 2);
});

test("an unconfirmed delivery stays pending and is never typed twice", (t) => {
  const s = sandbox(t);
  s.restore();
  assert.equal(s.restore({ pending: true }, "--apply").code, 1);
  assert.equal(s.restore({}, "--apply").code, 1);
  assert.equal(s.status().restoredThisBoot, false);
  assert.equal(s.calls().length, 1);
});

test("old guessed IDs and unavailable, ambiguous or unmatched Codex titles are never launched", (t) => {
  const s = sandbox(t, [{ ...pane, source: "codex-guess" }]);
  assert.equal(s.restore().json.items[0].reason, "failed");
  assert.equal(s.restore({}, "--apply").code, 1);
  s.db().close();
  for (const state of ["incompatible", "no match", "ambiguous"]) {
    if (state === "no match") addThreads(s);
    if (state === "ambiguous") {
      const db = s.db();
      db.exec("UPDATE threads SET name = 'Other task'");
      db.close();
    }
    const fixture = { program: "codex", title: state === "ambiguous" ? "Other task" : "missing" };
    assert.equal(s.run(fixture, "save").code, 0);
    const saved = s.read("latest.json").panes[0];
    assert.equal(saved.source, "codex-guess");
    assert.deepEqual(saved.resume, ["codex", "resume"]);
    const path = s.status().stateDir + "/latest.json";
    assert.equal(s.restore({}, path, "--apply").code, 1);
  }
  assert.deepEqual(s.calls(), []);
});

test("actual argv boundaries preserve flags after spaces without interpreting prompt text", (t) => {
  const s = sandbox(t);
  addThreads(s);
  const exact = ["codex", "--add-dir", "/tmp/Two Words", "--model", "m1", "--profile", "p1", "--sandbox", "read-only",
    "resume", "--last", "explain --model sample please"];
  assert.equal(s.run({ program: "codex", exact }, "save").code, 0);
  assert.deepEqual(s.read("latest.json").panes[0].resume, [
    "codex", "resume", current, "--model", "m1", "--profile", "p1", "--sandbox", "read-only",
  ]);
});

test("timeout after a possible send reserves the target", (t) => {
  const s = sandbox(t);
  s.restore();
  assert.equal(s.restore({ timeout: true }, "--apply").code, 1);
  assert.equal(s.restore({}, "--apply").code, 1);
  assert.equal(s.calls().length, 1);
  assert.equal(s.status().restoredThisBoot, false);
});

test("exit 1 reserves an uncertain send until the user closes the inspected tab", (t) => {
  const s = sandbox(t);
  s.restore();
  const failure = s.restore({ exitOne: true }, "--apply");
  assert.equal(failure.code, 1);
  assert.match(failure.json.items[0].detail, /close that tab/);
  assert.equal(s.restore({}, "--apply").code, 1);
  assert.equal(s.calls().length, 1);
  assert.equal(s.restore({ closed: true }, "--apply").code, 0);
  assert.equal(s.calls().at(-1)[4], newBlock);
  assert.equal(s.status().restoredThisBoot, true);
});

test("a late startup failure invalidates the boot marker and permits retry", (t) => {
  const s = sandbox(t);
  s.restore();
  assert.equal(s.restore({}, "--apply").code, 0);
  const entry = Object.values(s.read("restore-record.json").panes)[0];
  s.put("launch-" + entry.observed + ".result", "failed");
  assert.equal(s.status().restoredThisBoot, false);
  assert.equal(s.restore().json.items[0].action, "run");
  assert.equal(s.restore({}, "--apply").code, 0);
  assert.equal(s.calls().length, 2);
  assert.equal(s.status().restoredThisBoot, true);
});

test("invalid DB IDs and options before a cross-directory startup ID cannot fool duplicate detection", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost, cwd: "/" }]);
  addThreads(s);
  const db = s.db();
  db.exec("UPDATE threads SET id = NULL WHERE name = 'Current task'");
  db.close();
  const fixture = { program: "codex", exact: ["codex", "resume", "--model", "m", "-p", "p", current] };
  assert.match(s.restore(fixture).json.items[0].detail, /running copy/);
  assert.equal(s.restore(fixture, "--apply").code, 1);
  assert.deepEqual(s.calls(), []);
});

test("Codex action-required status keeps a unique conversation on save and during restore", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  addThreads(s);
  const fixture = { program: "codex", title: "[ ! ] Action Required | Current task | work" };
  assert.match(s.restore(fixture).json.items[0].detail, /already open/);
  assert.equal(s.run(fixture, "save").code, 0);
  assert.equal(s.read("latest.json").panes[0].resume[2], current);
});

test("Homebrew Antigravity CLI uses the stable launcher and one conversation selector", (t) => {
  const s = sandbox(t);
  const fixture = { program: "antigravity", path: "/opt/homebrew/Caskroom/antigravity-cli/version/antigravity" };
  for (const selector of [[], ["--continue"], ["--conversation", current]]) {
    const exact = [fixture.path, "--sandbox", ...selector];
    assert.equal(s.run({ ...fixture, exact }, "save").code, 0);
    assert.deepEqual(s.read("latest.json").panes[0].resume, ["agy", "--sandbox", ...(selector.length ? selector : ["--continue"])]);
  }
});

test("an inline short Antigravity selector prevents duplicate restore", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost, program: "antigravity", source: "continue", resume: ["agy", "-r=" + current] }]);
  const fixture = { program: "antigravity", argv: "antigravity --conversation " + current };
  assert.match(s.restore(fixture).json.items[0].detail, /already open/);
  assert.equal(s.restore(fixture, "--apply").code, 0);
  assert.deepEqual(s.calls(), []);
});

test("a pending send reserves the original pane and conversation across checkpoints", (t) => {
  const s = sandbox(t);
  s.restore();
  assert.equal(s.restore({ timeout: true }, "--apply").code, 1);
  const other = join(s.state, "other.json");
  for (const second of [pane, { ...pane, blockId: lost }, { ...pane, resume: ["codex", "resume", previous] }]) {
    s.put("other.json", { savedAt: "2000-01-01T00:01:00.000Z", panes: [second] });
    assert.match(s.restore({}, other).json.items[0].detail, /unconfirmed/);
    assert.equal(s.restore({}, other, "--apply").code, 1);
  }
  assert.equal(s.calls().length, 1);
});

test("title matching preserves punctuation after the Codex spinner", (t) => {
  const s = sandbox(t);
  addThreads(s);
  const db = s.db();
  db.prepare("UPDATE threads SET name = ? WHERE id = ?").run("#123 Fix", current);
  db.prepare("UPDATE threads SET name = ? WHERE id = ?").run("123 Fix", previous);
  db.close();
  // Codex blinks the marker: a save can land on "[ . ]" as easily as "[ ! ]".
  for (const prefix of ["", "⠕ ", "[ ! ] Action Required | ", "[ . ] Action Required | "]) {
    const fixture = { program: "codex", title: prefix + "#123 Fix | work" };
    assert.match(s.restore(fixture).json.items[0].detail, /already open/);
    assert.equal(s.run(fixture, "save").code, 0);
    assert.equal(s.read("latest.json").panes[0].resume[2], current);
  }
});

test("verified Codex upgrades an otherwise identical guessed snapshot", (t) => {
  const s = sandbox(t);
  addThreads(s);
  s.put("latest.json", { savedAt: new Date(Date.now() - 5000).toISOString(), panes: [{ ...pane, source: "codex-guess" }] });
  assert.equal(s.run({ program: "codex" }, "save").code, 0);
  assert.equal(s.read("latest.json").panes[0].source, "codex-title");
});

function claudeFile(s, procStart) {
  const dir = join(s.home, ".claude/sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "60001.json"), JSON.stringify({ sessionId: current, cwd: "/tmp", procStart }));
}

test("missing or stale Claude files never replay prompts or resume an unrelated session", (t) => {
  const s = sandbox(t);
  const fixture = { program: "claude", exact: ["claude", "initial prompt"] };
  for (const start of [null, "different", undefined]) {
    if (start !== null) claudeFile(s, start);
    assert.equal(s.run(fixture, "save").code, 0);
    const saved = s.read("latest.json").panes[0];
    assert.equal(saved.source, "claude-unverified");
    assert.deepEqual(saved.resume, ["claude", "--resume"]);
    const file = join(s.state, "latest.json");
    assert.equal(s.restore({}, file).json.items[0].reason, "failed");
    assert.equal(s.restore({}, file, "--apply").code, 1);
  }
  s.put("legacy.json", { savedAt, panes: [{ ...pane, program: "claude", source: "relaunch", resume: fixture.exact }] });
  const legacy = s.restore({}, join(s.state, "legacy.json"), "--apply");
  assert.equal(legacy.code, 1);
  assert.doesNotMatch(JSON.stringify(legacy.json), /initial prompt/);
  assert.deepEqual(s.calls(), []);
});

test("Claude fallback preserves option boundaries or omits them without the helper", (t) => {
  const s = sandbox(t);
  claudeFile(s, "start");
  const options = ["--add-dir", "/tmp/Client A", "--model", "opus"];
  const exact = ["claude", ...options, "--", "--prompt text"];
  for (const noHelper of [false, true]) {
    assert.equal(s.run({ program: "claude", exact, noHelper }, "save").code, 0);
    assert.deepEqual(s.read("latest.json").panes[0].resume, ["claude", "--resume", current, ...noHelper ? [] : options]);
  }
});

test("retry a failed replacement after the app previously saw it open", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  addThreads(s);
  s.restore();
  assert.equal(s.restore({}, "--apply").code, 0);
  const entry = Object.values(s.read("restore-record.json").panes)[0];
  assert.match(s.restore({ program: "codex" }).json.items[0].detail, /already open/);
  s.put("launch-" + entry.observed + ".result", "failed");
  assert.equal(s.restore().json.items[0].action, "run");
  assert.equal(s.restore({}, "--apply").code, 0);
  assert.deepEqual(s.calls().map(args => args[4]), [blockId, blockId]);
});

test("after an interrupted save compare against the newest dated snapshot", (t) => {
  const s = sandbox(t);
  addThreads(s);
  const older = new Date(Date.now() - 60000).toISOString();
  const newer = new Date(Date.now() - 30000).toISOString();
  const file = "checkpoint-" + newer.replace(/[:.]/g, "-") + ".json";
  s.put("latest.json", { savedAt: older, panes: [pane] });
  s.put(file, { savedAt: newer, panes: [pane, { ...pane, blockId: lost, windowLabel: "Temp", resume: ["codex", "resume", previous] }] });
  assert.equal(s.run({ program: "codex" }, "save").code, 0);
  const nextBoot = s.restore({ boot: Math.floor(Date.now() / 1000) + 120 });
  assert.deepEqual(nextBoot.json.items.map(i => i.windowLabel), ["Tab"]);
  const clean = s.read("latest.json");
  s.put("latest.json", "{");
  assert.equal(s.run({ program: "codex" }, "save").code, 0);
  assert.deepEqual(s.read("latest.json"), clean);
});

test("a stale Claude file does not suppress a missing conversation during restore", (t) => {
  const s = sandbox(t, [{ ...pane, program: "claude", source: "claude-file", blockId: lost, resume: ["claude", "--resume", current] }]);
  for (const [program, start] of [["vim", "start"], ["claude", undefined], ["claude", "stale"]]) {
    claudeFile(s, start);
    assert.equal(s.restore({ program }).json.items[0].action, "run");
    assert.deepEqual(s.read("open-since-boot.json").keys, []);
  }
  claudeFile(s, "start");
  assert.match(s.restore({ program: "claude" }).json.items[0].detail, /already open/);
});

test("retrying an earlier failure cannot free a tab another snapshot has reserved", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost }]);
  s.restore();
  assert.equal(s.restore({ failure: true }, "--apply").code, 1);
  s.put("other.json", { savedAt: "2000-01-01T00:01:00.000Z", panes: [{ ...pane, resume: ["codex", "resume", previous] }] });
  const file = join(s.state, "other.json");
  s.restore({}, file);
  assert.equal(s.restore({ timeout: true }, file, "--apply").code, 1);
  assert.match(s.restore({}, "--apply").json.items[0].detail, /unconfirmed/);
  assert.equal(s.calls().length, 2);
});

test("Rex Claude records strip prompts after -- on save and on legacy restore", (t) => {
  const s = sandbox(t);
  for (const exe of ["claude", "/opt/homebrew/bin/claude"]) {
    const command = [exe, "--resume", current, "--", "--prompt text"];
    const records = [{ chosen: true, command }];
    assert.equal(s.run({ program: "claude", records }, "save").code, 0);
    assert.deepEqual(s.read("latest.json").panes[0].resume, command.slice(0, 3));
    for (const source of ["rex", "claude-file"]) {
      s.put("old.json", { savedAt, panes: [{ ...pane, program: "claude", source, resume: command }] });
      const plan = s.restore({}, join(s.state, "old.json"));
      assert.equal(plan.json.items[0].command, "cd /tmp && " + command.slice(0, 3).join(" "));
    }
  }
});

test("version-named Claude with spaces in its path never falls back to prompt replay", (t) => {
  const s = sandbox(t);
  const argv0 = "/tmp/Client A/claude";
  const fixture = { program: "2.1.346", argv0, exact: [argv0, "original prompt"] };
  assert.equal(s.run(fixture, "save").code, 0);
  assert.equal(s.read("latest.json").panes[0].source, "claude-unverified");
  claudeFile(s, "start");
  assert.equal(s.run(fixture, "save").code, 0);
  assert.deepEqual(s.read("latest.json").panes[0].resume, [argv0, "--resume", current]);
});

test("legacy pending sends protect the conversation even when the saved block changed", (t) => {
  const s = sandbox(t);
  s.put("restore-record.json", { boot, panes: { [savedAt + "#" + blockId]: { sessionId, blockId, at: savedAt, pending: previous } } });
  const file = join(s.state, "other.json");
  const second = { savedAt: "2000-01-01T00:01:00.000Z", panes: [{ ...pane, blockId: lost }] };
  s.put("other.json", second);
  assert.match(s.restore({}, file).json.items[0].detail, /unconfirmed/);
  assert.equal(s.restore({}, file, "--apply").code, 1);
  second.panes[0].resume = ["codex", "resume", previous];
  s.put("other.json", second);
  assert.equal(s.restore({}, file).json.items[0].action, "run");
  s.put(dated, "{");
  assert.equal(s.restore({}, file, "--apply").code, 1);
  assert.deepEqual(s.calls(), []);
});

test("Rex chosen Claude ID prevents a duplicate when the session file is unverifiable", (t) => {
  const s = sandbox(t, [{ ...pane, program: "claude", source: "rex", blockId: lost, resume: ["claude", "--resume", current] }]);
  claudeFile(s, undefined);
  const fixture = { program: "claude", records: [{ chosen: true, command: ["claude", "--resume", current] }] };
  assert.match(s.restore(fixture).json.items[0].detail, /already open/);
  assert.equal(s.restore(fixture, "--apply").code, 0);
  assert.deepEqual(s.calls(), []);
});

test("control characters in cwd or resume command are rejected before any terminal write", (t) => {
  for (const ch of ["\r", "\n", "\x03", "\x08", "\x1b", "\x7f", "\x00", "\x9b"]) {
    const s1 = sandbox(t, [{ ...pane, cwd: `/tmp/bad${ch}dir` }]);
    assert.equal(s1.restore().json.items[0].reason, "failed");
    assert.equal(s1.restore({}, "--apply").code, 1);
    assert.deepEqual(s1.calls(), []);
    assert.equal(s1.status().restoredThisBoot, false);

    const s2 = sandbox(t, [{ ...pane, resume: ["codex", "resume", current, "--model", `m${ch}evil`] }]);
    assert.equal(s2.restore().json.items[0].reason, "failed");
    assert.equal(s2.restore({}, "--apply").code, 1);
    assert.deepEqual(s2.calls(), []);
    assert.equal(s2.status().restoredThisBoot, false);
  }
});

test("shell quoting escapes backslashes outside single quotes for POSIX and fish safety", (t) => {
  const fishProbe = spawnSync("fish", ["--version"], { encoding: "utf8" });
  const hasFish = !fishProbe.error && fishProbe.status === 0;
  const cases = [
    "foo\\'; evil #",
    "trailing\\",
    "\\",
    "'",
    "'''",
    "\\'\\'",
    "a\\b'c\\",
    "$HOME $(id) `id` \"double\"",
  ];
  const prefix = `cd /tmp && codex resume ${current} --model `;
  for (const value of cases) {
    const s = sandbox(t, [{ ...pane, resume: ["codex", "resume", current, "--model", value] }]);
    const plan = s.restore();
    assert.equal(plan.code, 0);
    const command = plan.json.items[0].command;
    assert.ok(command.startsWith(prefix), `unexpected command: ${command}`);
    const quoted = command.slice(prefix.length);

    const shRes = spawnSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" });
    assert.ifError(shRes.error);
    assert.equal(shRes.status, 0, `/bin/sh failed for ${JSON.stringify(value)}: ${shRes.stderr}`);
    assert.equal(shRes.stdout, value, `/bin/sh round-trip mismatch for ${JSON.stringify(value)} via ${quoted}`);

    if (hasFish) {
      const fishRes = spawnSync("fish", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" });
      assert.ifError(fishRes.error);
      assert.equal(fishRes.status, 0, `fish failed for ${JSON.stringify(value)}: ${fishRes.stderr}`);
      assert.equal(fishRes.stdout, value, `fish round-trip mismatch for ${JSON.stringify(value)} via ${quoted}`);
    }
  }

  const s = sandbox(t, [{ ...pane, resume: ["codex", "resume", current, "--model", "foo\\'; evil #"] }]);
  assert.equal(s.restore({}, "--apply").code, 0);
  const sent = s.calls()[0].at(-1);
  assert.ok(sent.includes("'foo'\\\\''\\''; evil #'"), `unexpected quoting: ${sent}`);
  assert.equal(s.restore().json.items[0].blockId, blockId);
});

test("slow startup settles stranded pending once the conversation is observed open", (t) => {
  const s = sandbox(t);
  addThreads(s);
  s.restore();
  assert.equal(s.restore({ pending: true }, "--apply").code, 1);
  const before = Object.values(s.read("restore-record.json").panes)[0];
  assert.ok(before.pending);

  // Slow startup finished: Codex is now running the conversation.
  const settled = s.restore({ program: "codex" });
  assert.equal(settled.code, 0);
  assert.match(settled.json.items[0].detail, /already open/);
  const after = Object.values(s.read("restore-record.json").panes)[0];
  assert.equal(after.pending, undefined);
  assert.equal(after.observed, before.pending);

  // A later non-zero exit (>30s after launch) must not trigger a spurious relaunch.
  const record = s.read("restore-record.json");
  const key = Object.keys(record.panes)[0];
  record.panes[key].at = new Date(Date.now() - 60_000).toISOString();
  s.put("restore-record.json", record);
  s.put("launch-" + after.observed + ".result", "failed");
  const later = s.restore();
  assert.equal(later.code, 0);
  assert.equal(later.json.items[0].action, "skip");
  assert.match(later.json.items[0].detail, /already resumed/);

  // Another checkpoint referencing the same block is no longer blocked as unconfirmed.
  const other = join(s.state, "other.json");
  s.put("other.json", { savedAt: "2000-01-01T00:01:00.000Z", panes: [{ ...pane, resume: ["codex", "resume", previous] }] });
  assert.equal(s.restore({}, other).json.items[0].action, "run");
});

test("newly created tab waits through shell-init child processes before sending", (t) => {
  const s = sandbox(t, [{ ...pane, blockId: lost, windowLabel: "Other" }]);
  const ok = s.restore({ newPrograms: ["login", "brew", "git", "starship", "zsh"] }, "--apply");
  assert.equal(ok.code, 0);
  assert.equal(ok.json.items[0].action, "run");
  assert.deepEqual(s.calls().map((x) => x[0]), ["window", "send"]);
  assert.equal(s.calls()[1][4], newBlock);

  // A newly created tab that stays busy past timeout still never receives input.
  const s2 = sandbox(t, [{ ...pane, blockId: lost, windowLabel: "Other" }]);
  const busy = s2.restore({ newPrograms: ["login", "brew"] }, "--apply");
  assert.equal(busy.code, 1);
  assert.equal(busy.json.items[0].reason, "failed");
  assert.match(busy.json.items[0].detail, /busy running brew/);
  assert.deepEqual(s2.calls().map((x) => x[0]), ["window"]);
});

test("Claude value flags keep their operands when stripping prompts", (t) => {
  const s = sandbox(t);
  claudeFile(s, "start");
  const flags = [
    "--effort", "high",
    "--allowed-tools", "Bash",
    "--disallowed-tools", "WebFetch",
    "--plugin-dir", "/tmp/p",
    "--debug-file", "/tmp/d.log",
    "--max-budget-usd", "5",
    "--betas", "beta1",
    "--agents", "{}",
    "--autocompact", "120000",
    "--file", "id:a.txt",
    "--json-schema", "{}",
    "--input-format", "text",
  ];
  // 1. claudeFlagsBeforePrompt (Claude session file + exact argv)
  const exact = ["claude", ...flags, "initial prompt"];
  assert.equal(s.run({ program: "claude", exact }, "save").code, 0);
  assert.deepEqual(s.read("latest.json").panes[0].resume, ["claude", "--resume", current, ...flags]);

  // 2. withoutClaudePrompt (Rex chosen record)
  const rexCmd = ["claude", "--resume", current, ...flags, "initial prompt"];
  assert.equal(s.run({ program: "claude", records: [{ chosen: true, command: rexCmd }] }, "save").code, 0);
  assert.deepEqual(s.read("latest.json").panes[0].resume, ["claude", "--resume", current, ...flags]);
});

test("optional-value Claude flags never swallow and replay the initial prompt", (t) => {
  const s = sandbox(t);
  claudeFile(s, "start");
  for (const flag of ["-w", "--worktree", "-d", "--debug", "--from-pr", "--teleport", "--remote-control", "--prompt-suggestions"]) {
    // 1. claudeFlagsBeforePrompt (Claude session file + exact argv)
    const exact = ["claude", flag, "initial prompt"];
    assert.equal(s.run({ program: "claude", exact }, "save").code, 0);
    assert.deepEqual(s.read("latest.json").panes[0].resume, ["claude", "--resume", current, flag]);

    // 2. withoutClaudePrompt (Rex chosen record): prompt must be dropped (note === "initial prompt dropped")
    const rexCmd = ["claude", "--resume", current, flag, "initial prompt"];
    assert.equal(s.run({ program: "claude", records: [{ chosen: true, command: rexCmd }] }, "save").code, 0);
    const saved = s.read("latest.json").panes[0];
    assert.deepEqual(saved.resume, ["claude", "--resume", current, flag]);
    assert.equal(saved.note, "initial prompt dropped");
  }
});

test("printRestore escapes control characters in labels and skipped commands", (t) => {
  const s = sandbox(t, [
    {
      ...pane,
      sessionLabel: "Work\x1b[31mRed",
      windowLabel: "Tab\x9b2J",
      resume: ["codex", "resume", current, "--model", "bad\x1b]0;pwn\x07\x9bmodel"],
    },
  ]);
  // Trigger both unsafe-chars skip and "this pane is running rexurrect" skip path.
  for (const env of [{}, { REX_BLOCK: blockId }]) {
    const res = s.run({ env }, "restore");
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(res.out), false, `raw control byte in output: ${JSON.stringify(res.out)}`);
    assert.match(res.out, /\\x1b/);
    assert.match(res.out, /\\x9b/);
  }
});

test("missing working directory fails even when mayCreate is false on an existing idle tab", (t) => {
  const s = sandbox(t, [{ ...pane, cwd: "/nonexistent-rr-test-directory" }]);
  s.put("open-since-boot.json", { boot, keys: [current] });
  const dry = s.restore();
  assert.equal(dry.code, 1);
  assert.equal(dry.json.items[0].reason, "failed");
  assert.match(dry.json.items[0].detail, /Working directory unavailable/);
  assert.equal(s.restore({}, "--apply").code, 1);
  assert.deepEqual(s.calls(), []);

  // A genuinely closed tab with !mayCreate still reports closed, not failed.
  const s2 = sandbox(t, [{ ...pane, blockId: lost, cwd: "/nonexistent-rr-test-directory" }]);
  s2.put("open-since-boot.json", { boot, keys: [current] });
  assert.equal(s2.restore().json.items[0].reason, "closed");
});

test("retrying a failed tab never frees a block owned by another pane or leaks reservation on skip", (t) => {
  // Case A: pane1 failed earlier in blockId, which is pane2's own blockId in the checkpoint.
  const s1 = sandbox(t, [
    { ...pane, blockId: lost, windowLabel: "Tab" },
    { ...pane, blockId, windowLabel: "Tab", resume: ["codex", "resume", previous] },
  ]);
  const failedId = "10000000-0000-4000-8000-0000000000aa";
  s1.put("restore-record.json", { boot, panes: { [savedAt + "#" + lost]: { sessionId, blockId, at: new Date().toISOString(), observed: failedId } } });
  s1.put("launch-" + failedId + ".result", "failed");
  assert.equal(s1.restore({}, "--apply").code, 0);
  assert.deepEqual(s1.calls().filter((x) => x[0] === "send").map((x) => x[4]), [newBlock, blockId]);

  // Case B: pane1 failed earlier in blockId, then skips due to missing cwd; pane2 must not steal blockId.
  const lost2 = "block:10000000-0000-4000-8000-000000000009";
  const s2 = sandbox(t, [
    { ...pane, blockId: lost, windowLabel: "Tab", cwd: "/nonexistent-rr-test-directory" },
    { ...pane, blockId: lost2, windowLabel: "Tab", resume: ["codex", "resume", previous] },
  ]);
  s2.put("restore-record.json", { boot, panes: { [savedAt + "#" + lost]: { sessionId, blockId, at: new Date().toISOString(), observed: failedId } } });
  s2.put("launch-" + failedId + ".result", "failed");
  const res = s2.restore({}, "--apply");
  assert.equal(res.code, 1);
  assert.equal(res.json.items[0].reason, "failed");
  assert.equal(res.json.items[1].action, "run");
  assert.deepEqual(s2.calls().filter((x) => x[0] === "send").map((x) => x[4]), [newBlock]);
});

test("pwd null falls back to home, empty pwd is rejected, and empty ps output falls back to program name", (t) => {
  const s = sandbox(t);
  assert.equal(s.run({ program: "htop", fgCwd: null, pwd: '{"pwd":null}', psArgs: "   \n" }, "save").code, 0);
  const saved = s.read("latest.json").panes[0];
  assert.equal(saved.cwd, s.home);
  assert.deepEqual(saved.resume, ["htop"]);

  const badPwd = s.run({ program: "htop", fgCwd: null, pwd: '{"pwd":""}' }, "save");
  assert.equal(badPwd.code, 1);
  assert.match(badPwd.error, /last checkpoint stands/);
});

test("Kimi -S and --session flags prevent duplicate restores", (t) => {
  for (const resume of [
    ["kimi", "-S", current],
    ["kimi", "--session", current],
    ["kimi", `--session=${current}`],
    ["kimi", `-S=${current}`],
  ]) {
    const s = sandbox(t, [{ ...pane, blockId: lost, program: "kimi", source: "rex", resume }]);
    const fixture = { program: "kimi", exact: ["kimi", "-S", current] };
    assert.match(s.restore(fixture).json.items[0].detail, /already open/);
    assert.equal(s.restore(fixture, "--apply").code, 0);
    assert.deepEqual(s.calls(), []);
  }
});

test("dash-prefixed window and session labels never break rex new or window new flag parsing", (t) => {
  const s1 = sandbox(t, [{ ...pane, blockId: lost, windowLabel: "-dash-tab" }]);
  assert.equal(s1.restore({}, "--apply").code, 0);
  const winNew = s1.calls().find((x) => x[0] === "window" && x[1] === "new");
  const winRename = s1.calls().find((x) => x[0] === "window" && x[1] === "rename");
  assert.ok(winNew && !winNew.includes("-dash-tab"), `dash label passed to window new: ${JSON.stringify(winNew)}`);
  assert.deepEqual(winRename, ["window", "rename", "-s", sessionId, "--", "window:10000000-0000-4000-8000-000000000099", "-dash-tab"]);

  const s2 = sandbox(t, [{ ...pane, blockId: lost, sessionLabel: "-dash-session", windowLabel: "-dash-tab" }]);
  assert.equal(s2.restore({ noSessions: true }, "--apply").code, 0);
  const sesNew = s2.calls().find((x) => x[0] === "new");
  const sesRename = s2.calls().find((x) => x[0] === "session" && x[1] === "rename");
  assert.ok(sesNew && !sesNew.includes("-dash-session"), `dash session label passed to new: ${JSON.stringify(sesNew)}`);
  assert.ok(sesNew.includes("--window=-dash-tab"), `missing --window=-dash-tab: ${JSON.stringify(sesNew)}`);
  assert.deepEqual(sesRename, ["session", "rename", "--", "session:10000000-0000-4000-8000-000000000099", "-dash-session"]);
});

test("-fish and -sh login shells are recognized as idle shells and ps/sysctl suppress stderr", (t) => {
  for (const shell of ["-fish", "-sh"]) {
    const s = sandbox(t);
    assert.equal(s.run({ program: shell, checkStdio: true }, "save").code, 0);
    assert.equal(s.read("latest.json").panes[0].source, "shell");
    assert.equal(s.read("latest.json").panes[0].resume, null);

    const s2 = sandbox(t);
    assert.equal(s2.restore({ program: shell, checkStdio: true }, "--apply").code, 0);
    assert.equal(s2.calls().length, 1);
  }
});

test("Antigravity resumes the conversation its own log names, not the most recent one", (t) => {
  const s = sandbox(t);
  const dir = join(s.home, ".gemini/antigravity-cli");
  mkdirSync(join(dir, "log"), { recursive: true });
  mkdirSync(join(dir, "conversations"), { recursive: true });
  const agyLog = join(dir, "log/cli-20000101_000000.log");
  writeFileSync(agyLog, [
    `I0101 00:00:01 1 conversation_manager.go:1] Streaming conversation ${previous}`,
    `I0101 00:00:02 1 conversation_manager.go:1] Streaming conversation ${current}`,
    `I0101 00:00:03 1 server.go:1] Starting conversation update stream for ${previous}`,
    `I0101 00:00:04 1 conversation_manager.go:1] Forwarding user message to conversation ${current} (items=1, media=0)`,
  ].join("\n"));
  writeFileSync(join(dir, `conversations/${current}.db`), "");
  const path = "/opt/homebrew/Caskroom/antigravity-cli/version/antigravity";
  const fixture = { program: "antigravity", path, exact: [path, "--dangerously-skip-permissions", "--conversation", previous], agyLog };
  assert.equal(s.run(fixture, "save").code, 0);
  const saved = s.read("latest.json").panes[0];
  assert.deepEqual(saved.resume, ["agy", "--dangerously-skip-permissions", "--conversation", current]);
  assert.equal(saved.source, "agy-log");
});

test("after a Rex restart a save that loses most agent panes is held; panes still on their terminal are kept", (t) => {
  const gone = [1, 2, 3, 4].map((n) => `block:10000000-0000-4000-8000-00000000a00${n}`);
  const before = { savedAt: new Date(Date.now() - 60_000).toISOString(), panes: [
    { ...pane, program: "shell", source: "shell", resume: null },
    ...gone.map((id, n) => ({ ...pane, blockId: id, windowLabel: `Agent ${n + 1}`, tty: `ttys00${n + 1}`, resume: ["codex", "resume", `10000000-0000-4000-8000-00000000b00${n}`] })),
  ] };
  // Rex lists only the shell. Agent 1's program is still on its terminal. Agent 2 left a daemon
  // with no terminal, and Agent 3 a tmux pane on a terminal of its own: neither proves a tab.
  const psEnv = `  501 ttys001  codex A=1 REX_BLOCK=${gone[0]} TERM=x\n  502 ??  node REX_BLOCK=${gone[1]}\n  503 ttys099  zsh REX_BLOCK=${gone[2]}\n`;
  const start = () => {
    const s = sandbox(t);
    s.put("latest.json", before);
    return s;
  };

  const s = start();
  const held = s.run({ psEnv }, "save");
  assert.equal(held.code, 1);
  assert.match(held.error, /^Held: 3 of 4 agent panes .*Agent 2, Agent 3, Agent 4/);
  assert.equal(s.read("latest.json").savedAt, before.savedAt);
  assert.match(s.status().saveHeld, /^Held: 3 of 4/);
  // Still gone after the hold: the save goes through, with the running pane kept.
  s.put("save-held.json", { ...s.read("save-held.json"), since: new Date(Date.now() - 21 * 60_000).toISOString() });
  const accepted = s.run({ psEnv }, "save");
  assert.equal(accepted.code, 0);
  assert.match(accepted.out, /Rex left out 1 pane\(s\) that are still running \(Agent 1\)/);
  assert.deepEqual(s.read("latest.json").panes.map((p) => p.blockId), [blockId, gone[0]]);
  assert.equal(s.status().saveHeld, null);

  // The same Rex server throughout: those are tabs someone closed, saved at once.
  const closed = start();
  assert.equal(closed.run({ psEnv, rexStarted: "2000-01-01T00:00:00.000Z" }, "save").code, 0);
  assert.equal(closed.read("latest.json").panes.length, 2);

  // Restored into new tabs: the same conversations under new block ids are not lost.
  const restored = start();
  const blocks = [0, 1, 2, 3].map((n) => ({ block_id: `block:10000000-0000-4000-8000-00000000c00${n}`, window_id: "win", flavor: "terminal.shell" }));
  restored.put("latest.json", { ...before, panes: before.panes.slice(1).map((p) => ({ ...p, resume: ["codex", "resume", current] })) });
  addThreads(restored);
  assert.equal(restored.run({ blocks, program: "codex", title: "Current task | work" }, "save").code, 0);

  const forced = start();
  assert.equal(forced.run({ psEnv }, "save", "--force").code, 0);
  assert.deepEqual(forced.read("latest.json").panes.map((p) => p.blockId), [blockId, gone[0]]);
});

test("restore leaves an unnamed tab unnamed and puts split panes back side by side", (t) => {
  const windowId = "window:10000000-0000-4000-8000-0000aaaa1111";
  const [second, third] = ["block:10000000-0000-4000-8000-000000000007", "block:10000000-0000-4000-8000-000000000009"];
  const newBlocks = [newBlock, "block:10000000-0000-4000-8000-000000000008", "block:10000000-0000-4000-8000-00000000000a"];
  const shared = { windowId, windowLabel: "Window aaaa1111", title: "⠕ Review the diff | work" };
  const s = sandbox(t, [
    { ...pane, ...shared, blockId: lost },
    { ...pane, ...shared, blockId: second, resume: ["codex", "resume", previous] },
    { ...pane, ...shared, blockId: third, program: "sleep", source: "relaunch", resume: ["sleep", "600"] },
  ]);
  // lost | (second over third), the left pane 70% wide and the top right one 60% tall.
  const layouts = { [windowId]: { direction: "horizontal", ratio: 0.7, before: { block: lost },
    after: { direction: "vertical", ratio: 0.6, before: { block: second }, after: { block: third } } } };
  for (const file of ["latest.json", dated]) s.put(file, { ...s.read(file), layouts });
  const result = s.restore({ newBlocks }, "--apply");
  assert.equal(result.code, 0);
  assert.deepEqual(result.json.items.map((item) => [item.action, item.windowLabel]), Array(3).fill(["run", "Review the diff | work"]));
  const created = s.calls().filter((call) => call[0] === "window" && call[1] === "new");
  assert.equal(created.length, 3);
  for (const call of created) assert.ok(!call.includes("Window aaaa1111"), `default label passed to window new: ${JSON.stringify(call)}`);
  assert.deepEqual(s.calls().filter((call) => call[0] === "move"), [
    ["move", "-s", sessionId, newBlocks[1], "right", newBlocks[0], "--ratio", "30"],
    ["move", "-s", sessionId, newBlocks[2], "below", newBlocks[1], "--ratio", "40"],
  ]);
});
