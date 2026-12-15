// Loaded only in the temporary test process. No external program is ever invoked.
import childProcess from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";

const fixture = JSON.parse(process.env.FIXTURE);
const { sessionId, blockId, boot, newBlock, program = "zsh", label = "Work" } = fixture;
let reads = 0;
let lists = 0;
let blockLists = 0;
const block = { block_id: blockId, window_id: "win", flavor: "terminal.shell" };
const record = (args) => appendFileSync(process.env.HOME + "/calls", JSON.stringify(args) + "\n");

childProcess.execFileSync = (exe, argv) => {
  if (exe === "/usr/sbin/sysctl") return "sec = " + boot;
  if (exe.endsWith("/rexurrect-argv")) {
    if (fixture.noHelper) throw new Error("helper unavailable");
    const args = fixture.exact ?? (fixture.argv ?? program).split(" ");
    return args.join("\0") + "\0";
  }
  if (exe === "ps") return argv.includes("lstart=") ? "start" : (fixture.exact?.join(" ") ?? fixture.argv ?? program);
  if (exe === "open") return "";
  assert.equal(exe, "rex");
  assert.equal(argv[0], "--autostart=false");
  const args = argv.slice(1);
  const [command, sub] = args;
  const target = args[args.indexOf("-b") + 1];
  if (command === "ls") {
    const current = ++lists > 1 && fixture.renamed ? fixture.renamed : label;
    return JSON.stringify({ sessions: [{ session_id: sessionId, label: current }] });
  }
  if (command === "block" && sub === "ls") {
    if (++blockLists === fixture.badBlockListAt) return "{}";
    if (fixture.closed) return '{"blocks":[]}';
    return JSON.stringify({ blocks: fixture.finished ? [block, { ...block, block_id: "finished" }] : [block] });
  }
  if (command === "window" && sub === "ls") {
    if (fixture.closed) return '{"windows":[]}';
    return JSON.stringify({ windows: [{ window_id: "win", label: "Tab", layers: [{ blocks: [block] }] }] });
  }
  if (command === "block" && sub === "call") {
    switch (args.at(-2)) {
      case "process": {
        if (target === "finished") return '{"last_exit":{"exit_code":0}}';
        reads++;
        if (reads === fixture.badAt) return fixture.bad;
        const name = target === newBlock ? (fixture.newProgram ?? "zsh") : program;
        return JSON.stringify({ foreground: { name, path: fixture.path, argv0: fixture.argv0 ?? name, pid: 60001, cwd: "/tmp" } });
      }
      case "input_mode": return JSON.stringify({ canonical: !!fixture.canonical, echo: !!fixture.canonical, signals: true });
      case "title": return JSON.stringify({ title: fixture.title ?? "⠕ Current task | work" });
      case "pwd": return "{}"; // legitimately absent before OSC 7
      case "program_resume_records": return JSON.stringify({ records: fixture.records ?? [] });
    }
  }
  if (command === "window" && sub === "new") {
    record(args);
    return fixture.badCreation ?? JSON.stringify({ block_ids: [newBlock] });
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
