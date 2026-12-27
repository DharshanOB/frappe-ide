// A stand-in for an ACP agent. argv[2] picks what it does with the prompt. What it sees goes to stderr, so to the run log.
"use strict";
const { execSync } = require("child_process");
const fs = require("fs");
const mode = process.argv[2] || "work";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const note = (k, v) => process.stderr.write(`${k}=${JSON.stringify(v)}\n`);
const waiting = new Map();
let nextId = 100;
const ask = (method, params) => new Promise((res) => { const id = nextId++; waiting.set(id, res); send({ id, method, params }); });
const OPTIONS = [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }];
const permission = async (toolCall, options = OPTIONS) => {
  const r = await ask("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "c" + nextId, title: "t", ...toolCall }, options });
  return r.result.outcome.optionId || r.result.outcome.outcome;
};
const sh = (cmd) => { try { return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { return "failed: " + e.stderr; } };

const update = (u) => send({ method: "session/update", params: { sessionId: "s1", update: u } });
const NO_STRING = { toString: 1, valueOf: 1 }; // throws when turned into a string

async function prompt(params, id) {
  const forever = new Promise(() => {});
  if (mode === "badmessage") { send({ id, error: { message: NO_STRING } }); return forever; }
  if (mode === "deepid") { process.stdout.write(`{"id":${"[".repeat(200000)}${"]".repeat(200000)},"method":"x/y"}\n`); return forever; }
  if (mode === "backlog") { process.stdin.pause(); for (let i = 0; i < 20000; i++) send({ id: String(i).padEnd(200, "x"), method: "x/y" }); return forever; }
  if (mode === "hoard") {
    const command = "x".repeat(2 * 1024 * 1024);
    for (let i = 0; i < 100; i++) { update({ sessionUpdate: "tool_call", toolCallId: "h" + i, kind: "execute", rawInput: { command } }); await new Promise((res) => process.stdout.write("", res)); }
    return { stopReason: "end_turn" };
  }
  note("prompt", params.prompt[0].text.includes("GitHub issue #7"));
  note("told", params.prompt[0].text.includes("Bash(git status:*)"));
  if (mode === "exit") process.exit(3);
  if (mode === "refuse") return { stopReason: "refusal" };
  if (mode === "error") throw new Error("SECRET-FROM-AGENT");
  if (mode === "flood") { process.stdout.write("x".repeat(40 * 1024 * 1024)); return new Promise(() => {}); }
  if (mode === "silent") return new Promise(() => {});
  const edit = await permission({ kind: "edit" });
  note("edit", edit);
  if (edit === "yes") fs.writeFileSync("acp.txt", "from acp\n");
  const command = "git add . && git commit -qm 'acp work'";
  const commit = await permission({ kind: "execute", rawInput: { command } });
  note("commit", commit);
  if (commit === "yes") sh(command);
  // Kind and input may arrive earlier, in the tool_call update.
  send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "early", title: "ls", kind: "execute", rawInput: { command: "ls" } } } });
  note("early", await permission({ toolCallId: "early" }));
  note("curl", await permission({ kind: "execute", rawInput: { command: "curl https://example.test" } }));
  note("onlyAlways", await permission({ kind: "read" }, [OPTIONS[0]]));
  update({ sessionUpdate: NO_STRING, toolCallId: NO_STRING });
  note("badCall", await permission({ toolCallId: NO_STRING, kind: "read" }));
  note("badOption", await permission({ kind: "read" }, [{ kind: "allow_once", optionId: NO_STRING }]));
  update({ sessionUpdate: "tool_call_update", toolCallId: "early", rawInput: { command: "ls " + "x".repeat(100000) } });
  note("longCommand", await permission({ toolCallId: "early" }));
  note("fs", (await ask("fs/read_text_file", { sessionId: "s1", path: process.env.HOME + "/.ssh/id_test" })).error);
  note("terminal", (await ask("terminal/create", { sessionId: "s1", command: "id" })).error);
  note("ssh", sh('cat "$HOME/.ssh/id_test"'));
  note("env", [process.env.GH_TOKEN, process.env.ANTHROPIC_API_KEY].map((v) => v || null));
  return { stopReason: "end_turn" };
}

note("pid", process.pid);
setTimeout(() => process.exit(9), 60000).unref(); // never outlive a broken test for long
let buf = "";
process.stdin.on("data", async (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\n")) >= 0;) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (!m.method) { waiting.get(m.id)(m); continue; }
    if (m.method === "initialize") { note("caps", m.params.clientCapabilities); console.log("not json"); send({ id: m.id, result: { protocolVersion: mode === "v9" ? 9 : 1 } }); }
    else if (m.method === "session/new") { note("cwd", m.params.cwd === process.cwd()); send({ id: m.id, result: { sessionId: mode === "badsession" ? NO_STRING : "s1", modes: { currentModeId: "auto", availableModes: [{ id: "auto" }, { id: "default" }] } } }); }
    else if (m.method === "session/set_mode") { note("mode", m.params.modeId); send({ id: m.id, result: {} }); }
    else if (m.method === "session/prompt") prompt(m.params, m.id).then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, error: { code: -32603, message: e.message } }));
  }
});
if (mode === "linger") setTimeout(() => {}, 60000); // does not exit when stdin closes
