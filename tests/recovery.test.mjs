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
      env: { HOME: home, PATH: home, FIXTURE: JSON.stringify({ sessionId, blockId, newBlock, boot, ...fixture }) },
      timeout: 10000, encoding: "utf8",
    });
    assert.ifError(child.error);
    if (child.status === 0 || args.includes("--json")) assert.equal(child.stderr, "");
    return { code: child.status, error: child.stderr, json: args.includes("--json") ? JSON.parse(child.stdout) : undefined };
  };
  const restore = (fixture = {}, ...args) => run(fixture, "restore", "--json", ...args);
  const status = () => run({}, "status", "--json").json;
  const db = () => new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  return { put, read, calls, exclude, restore, run, status, db };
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
