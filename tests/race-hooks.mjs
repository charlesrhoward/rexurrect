// Test-only preload that captures the real Atomics.wait, loads fake-rex.mjs,
// and installs deterministic barriers to reproduce race interleavings.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realWait = Atomics.wait.bind(Atomics);
await import("./fake-rex.mjs");

const cfg = process.env.RACE_HOOK ? JSON.parse(process.env.RACE_HOOK) : {};
const sleepReal = (ms) => realWait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitForFile = (file, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file) && Date.now() < deadline) sleepReal(10);
  if (!fs.existsSync(file)) throw new Error(`Timed out waiting for barrier file ${file}`);
};

if (cfg.realShortSleep) {
  Atomics.wait = (arr, idx, val, timeout) => {
    if (typeof timeout === "number" && timeout < 2000) return realWait(arr, idx, val, timeout);
    if (cfg.onSettleSleepFile && timeout === 10_000) {
      fs.writeFileSync(cfg.onSettleSleepFile, "1");
      if (cfg.waitAfterSettleFile) waitForFile(cfg.waitAfterSettleFile);
    }
    return "timed-out";
  };
}

if (cfg.pauseBeforeSeenStaleEvict) {
  const { lockPath, readyFile, goFile, afterRenameFile, afterRenameGoFile } = cfg.pauseBeforeSeenStaleEvict;
  let paused = false;
  const pauseOnce = () => {
    if (paused) return;
    paused = true;
    fs.writeFileSync(readyFile, "1");
    waitForFile(goFile);
  };
  const origRename = fs.renameSync;
  fs.renameSync = (oldPath, newPath) => {
    if (oldPath === lockPath && String(newPath).endsWith(".stale")) {
      pauseOnce();
      const res = origRename(oldPath, newPath);
      if (afterRenameFile) {
        fs.writeFileSync(afterRenameFile, "1");
        if (afterRenameGoFile) waitForFile(afterRenameGoFile);
      }
      return res;
    }
    return origRename(oldPath, newPath);
  };
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    const p = String(path);
    if (p === lockPath || p.startsWith(lockPath + "/owner-")) pauseOnce();
    return origUnlink(path);
  };
}

if (cfg.pauseBeforeDirLockRmdir) {
  const { lockPath, readyFile, goFile } = cfg.pauseBeforeDirLockRmdir;
  let paused = false;
  const origRmdir = fs.rmdirSync;
  fs.rmdirSync = (path, ...rest) => {
    if (!paused && String(path) === lockPath) {
      paused = true;
      fs.writeFileSync(readyFile, "1");
      waitForFile(goFile);
    }
    return origRmdir(path, ...rest);
  };
}

if (cfg.pauseWhileHoldingSeenLock) {
  const { seenFile, readyFile, goFile } = cfg.pauseWhileHoldingSeenLock;
  let paused = false;
  const origRename = fs.renameSync;
  fs.renameSync = (oldPath, newPath) => {
    if (!paused && newPath === seenFile) {
      paused = true;
      fs.writeFileSync(readyFile, "1");
      waitForFile(goFile);
    }
    return origRename(oldPath, newPath);
  };
}

if (cfg.pauseWhileSettlingRecord) {
  const { recordFile, readyFile, goFile } = cfg.pauseWhileSettlingRecord;
  let paused = false;
  const origRename = fs.renameSync;
  fs.renameSync = (oldPath, newPath) => {
    if (!paused && newPath === recordFile) {
      paused = true;
      fs.writeFileSync(readyFile, "1");
      waitForFile(goFile);
    }
    return origRename(oldPath, newPath);
  };
}

if (cfg.triggerAfterRestoreLockMissing) {
  const { lockPath, readyFile, goFile } = cfg.triggerAfterRestoreLockMissing;
  let triggered = false;
  const origRead = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => {
    try {
      return origRead(path, ...rest);
    } catch (err) {
      if (!triggered && String(path) === lockPath && err?.code === "ENOENT") {
        triggered = true;
        fs.writeFileSync(readyFile, "1");
        waitForFile(goFile);
      }
      throw err;
    }
  };
}

const prevExec = childProcess.execFileSync;
childProcess.execFileSync = (exe, argv, opts) => {
  if (cfg.pauseDuringProcessCall && exe === "rex" && argv.includes("process")) {
    const { readyFile, goFile } = cfg.pauseDuringProcessCall;
    if (!fs.existsSync(readyFile)) {
      fs.writeFileSync(readyFile, "1");
      waitForFile(goFile);
    }
  }
  if (cfg.injectNewerCheckpointDuringProcess && exe === "rex" && argv.includes("process")) {
    const { stateDir, checkpoint } = cfg.injectNewerCheckpointDuringProcess;
    if (!cfg._injected) {
      cfg._injected = true;
      sleepReal(40);
      const savedAt = new Date().toISOString();
      const data = JSON.stringify({ ...checkpoint, savedAt }, null, 2);
      const dated = `checkpoint-${savedAt.replace(/[:.]/g, "-")}.json`;
      fs.writeFileSync(`${stateDir}/${dated}`, data);
      fs.writeFileSync(`${stateDir}/latest.json`, data);
      sleepReal(80);
    }
  }
  if (cfg.pauseDuringSend && exe === "rex" && argv.includes("send")) {
    const { readyFile, goFile } = cfg.pauseDuringSend;
    if (!fs.existsSync(readyFile)) {
      fs.writeFileSync(readyFile, "1");
      waitForFile(goFile);
    }
  }
  return prevExec(exe, argv, opts);
};

syncBuiltinESMExports();
