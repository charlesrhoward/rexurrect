// Loaded only in the temporary test process. No external program is ever invoked.
import childProcess from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";

const fixture = JSON.parse(process.env.FIXTURE);
const { sessionId, blockId, boot, newBlock, program = "zsh", label = "Work" } = fixture;
let reads = 0;
let newReads = 0;
let lists = 0;
let blockLists = 0;
const createdSessions = [];
let createdWindows = 0;
const block = { block_id: blockId, window_id: "win", flavor: "terminal.shell" };
const record = (args) => appendFileSync(process.env.HOME + "/calls", JSON.stringify(args) + "\n");

childProcess.execFileSync = (exe, argv, opts) => {
  if (fixture.checkStdio && (exe === "ps" || exe === "/usr/sbin/sysctl")) {
    assert.equal(opts?.stdio?.[2], "ignore");
  }
  if (exe === "/usr/sbin/sysctl") return "sec = " + boot;
  if (exe.endsWith("/rexurrect-argv")) {
    if (fixture.noHelper) throw new Error("helper unavailable");
    const args = fixture.exact ?? (fixture.argv ?? program).split(" ");
    return args.join("\0") + "\0";
  }
  if (exe === "/usr/sbin/lsof") {
    if (!fixture.agyLog) throw new Error("no open log");
    return "p60001\nf1\nn" + fixture.agyLog + "\n";
  }
  if (exe === "ps") {
    if (argv[0] === "-axEww") return fixture.psEnv ?? "";
    if (argv.includes("tty=")) return fixture.tty ?? "??";
    if (argv.includes("lstart=")) return "start";
    if (fixture.psArgs !== undefined) return fixture.psArgs;
    return fixture.exact?.join(" ") ?? fixture.argv ?? program;
  }
  if (exe === "open") return "";
  assert.equal(exe, "rex");
  assert.equal(argv[0], "--autostart=false");
  const args = argv.slice(1);
  const [command, sub] = args;
  const target = args[args.indexOf("-b") + 1];
  if (command === "ls") {
    if (fixture.noSessions) return JSON.stringify({ sessions: createdSessions });
    const current = ++lists > 1 && fixture.renamed ? fixture.renamed : label;
    return JSON.stringify({ sessions: [{ session_id: sessionId, label: current }, ...createdSessions] });
  }
  if (command === "block" && sub === "ls") {
    if (++blockLists === fixture.badBlockListAt) return "{}";
    if (fixture.closed) return '{"blocks":[]}';
    if (fixture.blocks) return JSON.stringify({ blocks: fixture.blocks });
    return JSON.stringify({ blocks: fixture.finished ? [block, { ...block, block_id: "finished" }] : [block] });
  }
  if (command === "window" && sub === "ls") {
    if (fixture.closed) return '{"windows":[]}';
    if (fixture.windows) return JSON.stringify({ windows: fixture.windows });
    return JSON.stringify({ windows: [{ window_id: "win", label: "Tab", layers: [{ blocks: [block] }] }] });
  }
  if (command === "block" && sub === "call") {
    switch (args.at(-2)) {
      case "process": {
        if (target === "finished") return '{"last_exit":{"exit_code":0}}';
        reads++;
        if (reads === fixture.badAt) return fixture.bad;
        let name;
        if (target === newBlock || fixture.newBlocks?.includes(target)) {
          if (Array.isArray(fixture.newPrograms)) {
            name = fixture.newPrograms[Math.min(newReads++, fixture.newPrograms.length - 1)];
          } else {
            name = fixture.newProgram ?? "zsh";
          }
        } else {
          name = program;
        }
        const fg = { name, path: fixture.path, argv0: fixture.argv0 ?? name, pid: 60001 };
        const cwd = "fgCwd" in fixture ? fixture.fgCwd : "/tmp";
        if (cwd != null) fg.cwd = cwd;
        return JSON.stringify({ foreground: fg });
      }
      case "input_mode": return JSON.stringify({ canonical: !!fixture.canonical, echo: !!fixture.canonical, signals: true });
      case "title": return JSON.stringify({ title: fixture.title ?? "⠕ Current task | work" });
      case "pwd": return "pwd" in fixture ? fixture.pwd : "{}"; // legitimately absent before OSC 7
      case "program_resume_records": return JSON.stringify({ records: fixture.records ?? [] });
    }
  }
  if (command === "window" && sub === "new") {
    record(args);
    return fixture.badCreation ?? JSON.stringify({ window_id: "window:10000000-0000-4000-8000-000000000099", block_ids: [fixture.newBlocks?.[createdWindows++] ?? newBlock] });
  }
  if (command === "whoami") return JSON.stringify({ started_at: fixture.rexStarted ?? new Date().toISOString() });
  if (command === "move") {
    record(args);
    return "";
  }
  if (command === "new") {
    record(args);
    if (fixture.badCreation) return fixture.badCreation;
    const newSid = fixture.newSession ?? "session:10000000-0000-4000-8000-000000000099";
    const positional = args[1] && !args[1].startsWith("-") ? args[1] : "";
    createdSessions.push({ session_id: newSid, label: positional });
    return JSON.stringify({
      session_id: newSid,
      initial_windows: [{ window_id: "window:10000000-0000-4000-8000-000000000099", block_ids: [newBlock] }],
    });
  }
  if ((command === "window" || command === "session") && sub === "rename") {
    record(args);
    if (command === "session") {
      const dash = args.indexOf("--");
      const sid = dash >= 0 ? args[dash + 1] : args[2];
      const newLabel = dash >= 0 ? args[dash + 2] : args[3];
      const found = createdSessions.find((s) => s.session_id === sid);
      if (found) found.label = newLabel;
    }
    return "";
  }
  if (command === "send") {
    record(args);
    if (fixture.reject) throw Object.assign(Error("could not launch rex"), { code: "ENOENT" });
    if (fixture.exitOne) throw Object.assign(Error("send rejected"), { status: 1 });
    if (fixture.timeout) throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
    const file = args.at(-1).match(/printf failed > (.+)\r$/)?.[1];
    if (!file?.startsWith(process.env.HOME + "/.local/state/rexurrect/launch-")) throw Error("missing receipt");
    if (!fixture.pending) writeFileSync(file, fixture.failure ? "failed" : "ok");
    return "";
  }
  record(args);
  throw Error("unexpected fake Rex call");
};
syncBuiltinESMExports();
Atomics.wait = () => "timed-out";
