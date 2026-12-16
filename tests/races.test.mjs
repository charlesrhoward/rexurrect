import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const sessionId = "session:10000000-0000-4000-8000-000000000001";
const blockId = "block:10000000-0000-4000-8000-0000deadbeef";
const newBlock = "block:10000000-0000-4000-8000-000000000003";
const current = "10000000-0000-4000-8000-000000000005";
const previous = "10000000-0000-4000-8000-000000000006";
const third = "10000000-0000-4000-8000-000000000007";
const boot = Math.floor(Date.now() / 1000) - 180;
const pane = {
  sessionId, blockId, sessionLabel: "Work", windowLabel: "Tab", windowId: "win", cwd: "/tmp",
  title: "Current task", program: "codex", source: "codex-title", resume: ["codex", "resume", current],
};
const savedAt = "2000-01-01T00:00:00.000Z";
const dated = "checkpoint-2000-01-01T00-00-00-000Z.json";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) && Date.now() < deadline) await sleep(15);
  assert.ok(existsSync(file), `Timed out waiting for ${file}`);
}

function sandbox(t, panes = [pane]) {
  const home = mkdtempSync(join(tmpdir(), "rexurrect-race-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".local/state/rexurrect");
  for (const dir of [state, join(home, ".codex"), join(home, ".config/rexurrect")]) mkdirSync(dir, { recursive: true });
  const put = (file, data) => writeFileSync(join(state, file), typeof data === "string" ? data : JSON.stringify(data));
  const read = (file) => JSON.parse(readFileSync(join(state, file), "utf8"));
  put(dated, { savedAt, panes });
  put("latest.json", { savedAt, panes });

  const makeEnv = (fixture, raceHook) => ({
    HOME: home,
    PATH: home,
    ...(fixture.env ?? {}),
    FIXTURE: JSON.stringify({ sessionId, blockId, newBlock, boot, ...fixture }),
    ...(raceHook ? { RACE_HOOK: JSON.stringify(raceHook) } : {}),
  });

  const preload = (raceHook) =>
    raceHook ? join(import.meta.dirname, "race-hooks.mjs") : join(import.meta.dirname, "fake-rex.mjs");

  const spawnCli = (fixture, raceHook, ...args) => {
    const child = spawn(process.execPath, ["--no-warnings", "--import", preload(raceHook), join(import.meta.dirname, "../bin/rexurrect.ts"), ...args], {
      env: makeEnv(fixture, raceHook),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out, err, json: args.includes("--json") && out ? JSON.parse(out) : undefined }));
    });
    return { child, done };
  };

  const runSync = (fixture, raceHook, ...args) => {
    const res = spawnSync(process.execPath, ["--no-warnings", "--import", preload(raceHook), join(import.meta.dirname, "../bin/rexurrect.ts"), ...args], {
      env: makeEnv(fixture, raceHook),
      timeout: 10_000,
      encoding: "utf8",
    });
    assert.ifError(res.error);
    return { code: res.status, out: res.stdout, err: res.stderr, json: args.includes("--json") && res.stdout ? JSON.parse(res.stdout) : undefined };
  };

  const addThreads = () => {
    const db = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
    db.exec("CREATE TABLE threads(id, name, cwd, archived, updated_at_ms, thread_source)");
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, '/tmp', 0, ?, 'user')");
    insert.run(current, "Current task", 1);
    insert.run(previous, "Other task", 2);
    insert.run(third, "Third task", 3);
    db.close();
  };

  return { home, state, put, read, spawnCli, runSync, addThreads };
}

test("Race 1a: stale seen-lock breaker never moves aside or evicts a newer live lock", async (t) => {
  const s = sandbox(t);
  s.addThreads();
  const seenFile = join(s.state, "open-since-boot.json");
  const seenLock = `${seenFile}.lock`;
  // Create a legacy stale regular-file lock (mtime 20s ago).
  writeFileSync(seenLock, "999999:0:stale");
  const old = new Date(Date.now() - 20_000);
  utimesSync(seenLock, old, old);

  const aReady = join(s.home, "a-ready");
  const aGo = join(s.home, "a-go");
  const aAfterRename = join(s.home, "a-after-rename");
  const aAfterRenameGo = join(s.home, "a-after-rename-go");
  const bHolding = join(s.home, "b-holding");
  const bRelease = join(s.home, "b-release");

  // Process A starts and pauses right before evicting the stale seen lock.
  const procA = s.spawnCli(
    { program: "codex", title: "Third task | work" },
    {
      realShortSleep: true,
      pauseBeforeSeenStaleEvict: {
        lockPath: seenLock,
        readyFile: aReady,
        goFile: aGo,
        afterRenameFile: aAfterRename,
        afterRenameGoFile: aAfterRenameGo,
      },
    },
    "restore", "--json",
  );
  await waitForFile(aReady);

  // Process B clears the stale lock, acquires the live lock, and holds it while paused.
  const procB = s.spawnCli(
    { program: "codex", title: "Current task | work" },
    { realShortSleep: true, pauseWhileHoldingSeenLock: { seenFile, readyFile: bHolding, goFile: bRelease } },
    "restore", "--json",
  );
  await waitForFile(bHolding);

  // Resume Process A while Process B still holds the live lock.
  writeFileSync(aGo, "1");
  await sleep(150);

  try {
    // On unfixed code, A moves B's live lock aside with renameSync(SEEN_LOCK, aside)
    // and leaves SEEN_LOCK missing so C can enter concurrently!
    assert.equal(existsSync(aAfterRename), false, "stale breaker moved Process B's live seen lock aside!");
    assert.ok(existsSync(seenLock), "stale breaker removed Process B's live seen lock!");

    const cStarted = join(s.home, "c-holding");
    const cRelease = join(s.home, "c-release");
    const procC = s.spawnCli(
      { program: "codex", title: "Other task | work" },
      { realShortSleep: true, pauseWhileHoldingSeenLock: { seenFile, readyFile: cStarted, goFile: cRelease } },
      "restore", "--json",
    );
    await sleep(150);
    assert.equal(existsSync(cStarted), false, "Process C entered open-since-boot critical section while Process B held the lock!");

    writeFileSync(bRelease, "1");
    await waitForFile(cStarted);
    writeFileSync(cRelease, "1");

    const [resA, resB, resC] = await Promise.all([procA.done, procB.done, procC.done]);
    assert.equal(resA.code, 0);
    assert.equal(resB.code, 0);
    assert.equal(resC.code, 0);
    const keys = new Set(s.read("open-since-boot.json").keys);
    assert.ok(keys.has(current), "missing Process B's key");
    assert.ok(keys.has(previous), "missing Process C's key");
    assert.ok(keys.has(third), "missing Process A's key");
  } finally {
    // Always unblock any paused children so the test exits cleanly even on failure.
    writeFileSync(aAfterRenameGo, "1");
    writeFileSync(bRelease, "1");
  }
});

test("Race 2a: concurrent save() calls are serialized so slower scan never overwrites newer layout", async (t) => {
  const s = sandbox(t);
  s.addThreads();
  const aScanning = join(s.home, "a-scanning");
  const aContinue = join(s.home, "a-continue");

  // Process A starts saving the older layout ("Other task" -> previous) and pauses mid-scan.
  const procA = s.spawnCli(
    { program: "codex", title: "Other task | work" },
    { realShortSleep: true, pauseDuringProcessCall: { readyFile: aScanning, goFile: aContinue } },
    "save",
  );
  await waitForFile(aScanning);

  // Process B starts saving the newer layout ("Current task" -> current) while A is still scanning.
  const procB = s.spawnCli(
    { program: "codex", title: "Current task | work" },
    { realShortSleep: true },
    "save",
  );

  // Give B time to either finish (bug: unlocked!) or block on save.lock (fixed).
  await sleep(200);
  writeFileSync(aContinue, "1");

  const [resA, resB] = await Promise.all([procA.done, procB.done]);
  assert.equal(resA.code, 0, `save A failed: ${resA.err}`);
  assert.equal(resB.code, 0, `save B failed: ${resB.err}`);

  // latest.json MUST reflect Process B's newer layout (current), NOT Process A's stale layout (previous).
  const latest = s.read("latest.json");
  assert.deepEqual(latest.panes[0].resume, ["codex", "resume", current]);
});

test("Race 2b: save() captures timestamp before scanning and never overwrites a newer checkpoint", (t) => {
  const s = sandbox(t);
  s.addThreads();
  const newerCheckpoint = {
    panes: [{ ...pane, title: "Current task", resume: ["codex", "resume", current] }],
  };
  const res = s.runSync(
    { program: "codex", title: "Other task | work" },
    { injectNewerCheckpointDuringProcess: { stateDir: s.state, checkpoint: newerCheckpoint } },
    "save",
  );
  assert.equal(res.code, 0, res.err);
  const latest = s.read("latest.json");
  assert.deepEqual(latest.panes[0].resume, ["codex", "resume", current]);
});

test("Race 3a: autorestore survives a brief restore lock appearing in the TOCTOU window", async (t) => {
  const s = sandbox(t);
  s.addThreads();
  const pendingToken = "10000000-0000-4000-8000-0000000000aa";
  const otherBlock = "block:10000000-0000-4000-8000-000000000098";
  const panes = [
    pane,
    { ...pane, blockId: otherBlock, windowLabel: "Other", resume: ["codex", "resume", previous] },
  ];
  s.put(dated, { savedAt, panes });
  s.put("latest.json", { savedAt, panes });
  s.put("restore-record.json", {
    boot,
    panes: { [`${savedAt}#${blockId}`]: { sessionId, blockId, at: savedAt, pending: pendingToken, conversation: current } },
  });

  const lockPath = join(s.state, "restore.lock");
  const recordFile = join(s.state, "restore-record.json");
  const readyFile = join(s.home, "toctou-ready");
  const goFile = join(s.home, "toctou-go");
  const dryHolding = join(s.home, "dry-holding");
  const dryRelease = join(s.home, "dry-release");

  const auto = s.spawnCli(
    {},
    {
      realShortSleep: true,
      onSettleSleepFile: readyFile,
      waitAfterSettleFile: goFile,
      triggerAfterRestoreLockMissing: { lockPath, readyFile, goFile },
    },
    "autorestore",
  );

  await waitForFile(readyFile);

  const dry = s.spawnCli(
    { program: "codex", title: "Current task | work" },
    { realShortSleep: true, pauseWhileSettlingRecord: { recordFile, readyFile: dryHolding, goFile: dryRelease } },
    "restore", "--json",
  );
  await waitForFile(dryHolding);

  writeFileSync(goFile, "1");
  await sleep(150);
  writeFileSync(dryRelease, "1");

  const [dryRes, autoRes] = await Promise.all([dry.done, auto.done]);
  assert.equal(dryRes.code, 0, `dry-run failed: ${dryRes.err}`);
  assert.equal(autoRes.code, 0, `autorestore failed: ${autoRes.err}\nstdout: ${autoRes.out}`);
  assert.equal(s.read("autorestore-finished.json").outcome, "restored");
});

test("Race 3b: restore --apply waits through brief dry-run restore.lock contention", async (t) => {
  const s = sandbox(t);
  s.addThreads();
  const pendingToken = "10000000-0000-4000-8000-0000000000bb";
  const otherBlock = "block:10000000-0000-4000-8000-000000000097";
  const panes = [
    pane,
    { ...pane, blockId: otherBlock, windowLabel: "Other", resume: ["codex", "resume", previous] },
  ];
  s.put(dated, { savedAt, panes });
  s.put("latest.json", { savedAt, panes });
  s.put("restore-record.json", {
    boot,
    panes: { [`${savedAt}#${blockId}`]: { sessionId, blockId, at: savedAt, pending: pendingToken, conversation: current } },
  });

  const recordFile = join(s.state, "restore-record.json");
  const dryHolding = join(s.home, "dry2-holding");
  const dryRelease = join(s.home, "dry2-release");

  const dry = s.spawnCli(
    { program: "codex", title: "Current task | work" },
    { realShortSleep: true, pauseWhileSettlingRecord: { recordFile, readyFile: dryHolding, goFile: dryRelease } },
    "restore", "--json",
  );
  await waitForFile(dryHolding);

  const apply = s.spawnCli({}, { realShortSleep: true }, "restore", "--json", "--apply");
  await sleep(150);
  writeFileSync(dryRelease, "1");

  const [dryRes, applyRes] = await Promise.all([dry.done, apply.done]);
  assert.equal(dryRes.code, 0, `dry-run failed: ${dryRes.err}`);
  assert.equal(applyRes.code, 0, `restore --apply failed: ${applyRes.out} ${applyRes.err}`);
});

test("Race 1b: stale directory restore.lock breaker never evicts a live owner acquired meanwhile", async (t) => {
  const s = sandbox(t);
  const restoreLock = join(s.state, "restore.lock");
  mkdirSync(restoreLock);
  writeFileSync(
    join(restoreLock, "owner-dead"),
    JSON.stringify({ pid: 999999, started: "old", boot, at: Date.now() - 60_000 }),
  );
  // Dead-PID lock must report restoreRunning: false.
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, false);

  const aReady = join(s.home, "r1b-a-ready");
  const aGo = join(s.home, "r1b-a-go");
  const bSending = join(s.home, "r1b-b-sending");
  const bRelease = join(s.home, "r1b-b-release");

  // Process A starts restore --apply and pauses right before unlinking owner-dead.
  const procA = s.spawnCli(
    {},
    { realShortSleep: true, pauseBeforeSeenStaleEvict: { lockPath: restoreLock, readyFile: aReady, goFile: aGo } },
    "restore", "--json", "--apply",
  );
  await waitForFile(aReady);

  // Process B breaks owner-dead, acquires live restore.lock, and pauses during rex send.
  const procB = s.spawnCli(
    {},
    { realShortSleep: true, pauseDuringSend: { readyFile: bSending, goFile: bRelease } },
    "restore", "--json", "--apply",
  );
  await waitForFile(bSending);
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, true);

  // Resume Process A while B holds the live lock; A's stale unlink/rmdir must not disturb B.
  writeFileSync(aGo, "1");
  await sleep(150);
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, true, "stale breaker cleared live restore.lock!");

  // A third restore --apply (with stubbed sleeps) must see the live lock and refuse to enter concurrently.
  const procC = s.runSync({}, null, "restore", "--json", "--apply");
  assert.equal(procC.code, 1);
  assert.match(procC.json.error, /Another restore is running/);

  writeFileSync(bRelease, "1");
  const [resA, resB] = await Promise.all([procA.done, procB.done]);
  assert.equal(resB.code, 0, resB.out + resB.err);
  assert.equal(resA.code, 0, resA.out + resA.err);
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, false);
});

test("Race 1c: delayed rmdirSync in stale breaker cannot remove a directory lock taken by a new owner", async (t) => {
  const s = sandbox(t);
  const restoreLock = join(s.state, "restore.lock");
  mkdirSync(restoreLock);
  writeFileSync(
    join(restoreLock, "owner-dead"),
    JSON.stringify({ pid: 999999, started: "old", boot, at: Date.now() - 60_000 }),
  );

  const aReady = join(s.home, "r1c-a-ready");
  const aGo = join(s.home, "r1c-a-go");
  const bSending = join(s.home, "r1c-b-sending");
  const bRelease = join(s.home, "r1c-b-release");

  // Process A unlinks owner-dead, then pauses right before rmdirSync(restore.lock).
  const procA = s.spawnCli(
    {},
    { realShortSleep: true, pauseBeforeDirLockRmdir: { lockPath: restoreLock, readyFile: aReady, goFile: aGo } },
    "restore", "--json", "--apply",
  );
  await waitForFile(aReady);

  // Process B atomically renames its non-empty temp dir onto the empty restore.lock dir and holds it.
  const procB = s.spawnCli(
    {},
    { realShortSleep: true, pauseDuringSend: { readyFile: bSending, goFile: bRelease } },
    "restore", "--json", "--apply",
  );
  await waitForFile(bSending);

  // Process A resumes and executes rmdirSync(restore.lock); kernel rejects ENOTEMPTY.
  writeFileSync(aGo, "1");
  await sleep(150);
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, true);

  writeFileSync(bRelease, "1");
  const [resA, resB] = await Promise.all([procA.done, procB.done]);
  assert.equal(resB.code, 0, resB.out + resB.err);
  assert.equal(resA.code, 0, resA.out + resA.err);
});

test("Race 1d: legacy regular-file restore.lock is respected when live and cleanly replaced when stale", (t) => {
  const s = sandbox(t);
  const restoreLock = join(s.state, "restore.lock");
  // Live legacy regular-file lock held by current test process.
  writeFileSync(restoreLock, JSON.stringify({ pid: process.pid, started: "start", boot, at: Date.now() }));
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, true);
  const blocked = s.runSync({}, null, "restore", "--json", "--apply");
  assert.equal(blocked.code, 1);
  assert.match(blocked.json.error, /Another restore is running/);

  // Stale legacy regular-file lock from dead PID is cleanly replaced.
  writeFileSync(restoreLock, JSON.stringify({ pid: 999999, started: "old", boot, at: Date.now() - 60_000 }));
  assert.equal(s.runSync({}, null, "status", "--json").json.restoreRunning, false);
  const ok = s.runSync({}, null, "restore", "--json", "--apply");
  assert.equal(ok.code, 0, ok.out + ok.err);
});

test("Race 2c: save() fails cleanly when another live save holds save.lock past wait timeout", (t) => {
  const s = sandbox(t);
  const saveLock = join(s.state, "save.lock");
  mkdirSync(saveLock);
  writeFileSync(
    join(saveLock, "owner-live"),
    JSON.stringify({ pid: process.pid, started: "start", boot, at: Date.now() }),
  );
  const res = s.runSync({}, null, "save");
  assert.equal(res.code, 1);
  assert.match(res.err, /Another save is already running/);
});
