// Minimal Agent Client Protocol client (JSON-RPC, one message per line, over the agent's stdin and stdout).
//
// The agent runs in the sandbox like any other agent command. This client runs outside it, so it does nothing on the agent's
// behalf: it offers no file system and no terminal, and answers only permission requests. A granted permission lets the agent
// do something itself, inside the sandbox. The allowlist steers an agent that asks; the sandbox contains one that does not.
"use strict";

const PROTOCOL_VERSION = 1;
// The agent is untrusted, so everything kept for it has a limit.
const MAX_LINE = 4 * 1024 * 1024;
const MAX_CALLS = 200;
const MAX_COMMAND = 64 * 1024;
const MAX_ID = 256;
const MAX_UNREAD = 1024 * 1024; // answers the agent has not read
const EXIT_GRACE_MS = 5000;
const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];
const TOOLS_BY_KIND = new Map([["read", ["Read"]], ["edit", ["Edit", "Write"]], ["search", ["Glob", "Grep"]], ["fetch", ["WebFetch"]]]);

// Values from the agent are used only after a type check: turning an object into a string can throw or run deep.
const text = (v, max = MAX_ID) => typeof v === "string" && v.length > 0 && v.length <= max;
const isId = (v) => Number.isSafeInteger(v) || text(v);

// Splits a shell line into its simple commands. Returns null for anything that could hide a command or write a file:
// substitutions, redirections, subshells, background jobs, comments, open quotes.
function splitCommands(line) {
  const parts = [""];
  const add = (s) => { parts[parts.length - 1] += s; };
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const next = line[i + 1];
    if (quote === "'") { if (c === "'") quote = null; add(c); continue; }
    if (c === "\\") { if (next === undefined || next === "\n") return null; add(c + next); i++; continue; }
    if (c === "`" || (c === "$" && next === "(")) return null;
    if (quote === '"') { if (c === '"') quote = null; add(c); continue; }
    if (c === "'" || c === '"') { quote = c; add(c); continue; }
    if ("<>()#".includes(c) || (c === "$" && (next === "'" || next === '"'))) return null;
    if (c === "&" && next !== "&") return null;
    if ("&|;\n".includes(c)) { if ((c === "&" || c === "|") && next === c) i++; parts.push(""); continue; }
    add(c);
  }
  const commands = parts.map((p) => p.trim()).filter(Boolean);
  return quote || !commands.length ? null : commands;
}

// Does the allowlist (Claude's rule syntax: `Read`, `Bash`, `Bash(git status:*)`, `Bash(npm test)`, `Mcp`, `Mcp(frappe_*)`) cover this tool call?
function permits(rules, { kind, title, rawInput } = {}) {
  if (kind === "other") {
    if (rules.includes("Mcp")) return true;
    const toolName = (rawInput && typeof rawInput.name === "string" && rawInput.name.trim()) || (typeof title === "string" ? title.trim() : "");
    if (!toolName) return false;
    const mcpRules = rules.map((r) => /^Mcp\((.+)\)$/.exec(r)).filter(Boolean).map((m) => m[1]);
    return mcpRules.some((rule) => {
      const prefix = /^(.+?)(:\*|\*)$/.exec(rule);
      return prefix ? toolName.startsWith(prefix[1]) : toolName === rule;
    });
  }
  if (kind !== "execute") return (TOOLS_BY_KIND.get(kind) || []).some((tool) => rules.includes(tool));
  const command = rawInput && rawInput.command;
  if (typeof command !== "string" || !command.trim()) return false;
  if (rules.includes("Bash")) return true;
  const bash = rules.map((r) => /^Bash\((.+)\)$/.exec(r)).filter(Boolean).map((m) => m[1]);
  const covered = (c) => bash.some((rule) => {
    const prefix = /^(.+?)(:\*| \*)$/.exec(rule);
    return prefix ? c === prefix[1] || c.startsWith(prefix[1] + " ") : c === rule;
  });
  const commands = splitCommands(command);
  return Boolean(commands) && commands.every(covered);
}

// Runs one prompt over the streams. `result` settles once: with the stop reason, or with an error.
function converse({ stdin, stdout }, { prompt, cwd, rules, meta, mcpServers = [] }) {
  const permissions = { allowed: 0, denied: 0 };
  const pending = new Map();
  const calls = new Map(); // toolCallId -> what earlier updates said about the call
  let nextId = 1;
  let over = false;
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const finish = (how, value) => { if (!over) { over = true; settle[how](value); } };
  const fail = (message) => finish("reject", new Error(message));
  const guard = (fn) => { try { fn(); } catch { fail("the agent sent a malformed message"); } };
  const send = (message) => { if (!over) stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };
  const request = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, { method, resolve }); send({ id, method, params }); });

  const reply = (message) => {
    if (stdin.writableLength > MAX_UNREAD) fail("the agent does not read its answers");
    else send(message);
  };
  // Keeps only what permits() needs. A kind or command that cannot be used replaces the earlier one, so it is refused.
  const remember = (call) => {
    if (!call || !text(call.toolCallId)) return {};
    const known = { ...calls.get(call.toolCallId) };
    if (call.kind !== undefined && call.kind !== null) known.kind = text(call.kind) ? call.kind : null;
    if (call.title !== undefined && call.title !== null) known.title = text(call.title) ? call.title : null;
    if (call.rawInput !== undefined && call.rawInput !== null) {
      known.rawInput = {
        command: text(call.rawInput.command, MAX_COMMAND) ? call.rawInput.command : null,
        name: text(call.rawInput.name) ? call.rawInput.name : null,
      };
    }
    calls.set(call.toolCallId, known);
    if (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value);
    return known;
  };
  const answerPermission = ({ toolCall, options }) => {
    const pick = (kind) => (Array.isArray(options) ? options : []).find((o) => o && o.kind === kind && text(o.optionId));
    const yes = permits(rules, remember(toolCall)) && pick("allow_once"); // never "always": every request is checked
    permissions[yes ? "allowed" : "denied"]++;
    const option = yes || pick("reject_once");
    return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
  };
  const receive = (m) => {
    if (typeof m.method === "string") {
      const params = m.params || {};
      if (m.id === undefined) {
        const u = params.update;
        if (m.method === "session/update" && u && ["tool_call", "tool_call_update"].includes(u.sessionUpdate)) remember(u);
      } else if (!isId(m.id)) fail("the agent sent a malformed message");
      else if (m.method === "session/request_permission") reply({ id: m.id, result: answerPermission(params) });
      else reply({ id: m.id, error: { code: -32601, message: "frappe-runner does not offer " + m.method.slice(0, 100) } });
      return;
    }
    const call = pending.get(m.id);
    if (!call) return;
    pending.delete(m.id);
    if (m.error) fail(`${call.method} failed: ${typeof m.error.message === "string" ? m.error.message.slice(0, 500) : "unknown error"}`);
    else call.resolve(m.result || {});
  };

  let partial = "";
  stdout.on("data", (chunk) => guard(() => {
    if (over) return;
    const lines = chunk.split("\n");
    lines[0] = partial + lines[0];
    partial = lines.pop();
    if (partial.length > MAX_LINE) { partial = ""; fail("the agent sent a message that is too long"); return; }
    for (const line of lines) {
      let m = null;
      try { m = JSON.parse(line); } catch { /* a wrapper's own output */ }
      if (m && typeof m === "object") receive(m);
      if (over) return;
    }
  }));

  (async () => {
    const init = await request("initialize", {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "frappe-runner", version: "1" },
    });
    if (init.protocolVersion !== PROTOCOL_VERSION) return fail("the agent speaks another protocol version");
    const { sessionId, modes } = await request("session/new", { cwd, mcpServers, _meta: meta });
    if (!text(sessionId, 1024)) return fail("the agent sent a malformed session id");
    // Claude's adapter can start in a mode that approves tools by itself. "default" is its mode, and Gemini's, that asks.
    const offers = modes && Array.isArray(modes.availableModes) && modes.availableModes.some((m) => m && m.id === "default");
    if (offers && modes.currentModeId !== "default") await request("session/set_mode", { sessionId, modeId: "default" });
    const { stopReason } = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    if (stopReason === "end_turn") finish("resolve", stopReason);
    else fail("the agent stopped: " + (STOP_REASONS.includes(stopReason) ? stopReason : "unknown reason"));
  })().catch(() => fail("the agent sent a malformed message"));
  return { result, fail, permissions };
}

// `start(extra)` runs the agent command in the sandbox (runUntrusted). Success is the agent's end_turn, not its exit code:
// most ACP agents run until they are stopped.
async function runAcp(start, options) {
  const stop = new AbortController();
  let session = null;
  const r = await start({
    signal: stop.signal,
    talk: (child) => {
      session = converse(child, options);
      const end = () => { child.stdin.end(); setTimeout(() => stop.abort(), EXIT_GRACE_MS).unref(); };
      session.result.then(end, () => stop.abort()); // nothing to wait for after a failure
    },
  });
  session.fail("the agent exited before it finished");
  const error = await session.result.then(() => null, (e) => e.message);
  return { ...r, ok: !error && !r.timedOut && !r.error, ...(r.error || error ? { error: r.error || error } : {}), permissions: session.permissions };
}

module.exports = { runAcp, permits };
