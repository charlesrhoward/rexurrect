// Loaded only in the temporary test process. No external program is ever invoked.
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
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
  if (exe === "ps") return argv.includes("lstart=") ? "start" : (fixture.argv ?? program);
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
    return JSON.stringify({ blocks: [block] });
  }
  if (command === "window" && sub === "ls") {
    return JSON.stringify({ windows: [{ window_id: "win", label: "Tab", layers: [{ blocks: [block] }] }] });
  }
  if (command === "block" && sub === "call") {
    switch (args.at(-2)) {
      case "process": {
        reads++;
        if (reads === fixture.badAt) return fixture.bad;
        const name = target === newBlock ? (fixture.newProgram ?? "zsh") : program;
        return JSON.stringify({ foreground: { name, pid: 60001, cwd: "/tmp" } });
      }
      case "title": return JSON.stringify({ title: fixture.title ?? "⠕ Current task | work" });
      case "pwd": return "{}"; // legitimately absent before OSC 7
      case "program_resume_records": return '{"records":[]}';
    }
  }
  if (command === "window" && sub === "new") {
    record(args);
    return fixture.badCreation ?? JSON.stringify({ block_ids: [newBlock] });
  }
  if (command === "send") {
    record(args);
    if (fixture.reject) throw Error("send rejected");
    return "";
  }
  record(args);
  throw Error("unexpected fake Rex call");
};
syncBuiltinESMExports();
Atomics.wait = () => "timed-out";
