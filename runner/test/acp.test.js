"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { fixture, git } = require("./helpers");
const { permits } = require("../lib/acp");
const { DEFAULT_TOOLS } = require("../lib/agent");

const AGENT = path.join(__dirname, "fake-acp-agent.js");
const pidOf = (f) => Number(/^pid=(\d+)$/m.exec(f.log())[1]);
const assertDead = (f) => assert.throws(() => process.kill(pidOf(f), 0), /ESRCH/, "the agent is still running");
function acp(t, mode, ...args) {
  const f = fixture(t);
  f.env.ANTHROPIC_API_KEY = "leak-anthropic";
  f.r = f.cli("run", "7", "--issue-file", f.issue(7), "--agent", "acp", "--acp-cmd", `'${process.execPath}' '${AGENT}' ${mode}`, ...args);
  return f;
}

test("an ACP agent works in the sandbox and gets its permission answers from the allowlist", (t) => {
  const f = acp(t, "work");
  assert.equal(f.r.record && f.r.record.status, "ready", f.r.stderr);
  assert.equal(git(f.src, "show", "issue-7-add-thing:acp.txt"), "from acp");
  assert.equal(git(f.src, "log", "-1", "--format=%s", "issue-7-add-thing"), "acp work");
  const log = f.log();
  for (const line of ['mode="default"', 'prompt=true', 'told=true', 'cwd=true', 'caps={"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}',
    'edit="yes"', 'commit="yes"', 'early="yes"', 'curl="no"', 'onlyAlways="cancelled"', 'badCall="no"', 'badOption="cancelled"', 'longCommand="no"', 'env=[null,null]']) assert.ok(log.includes(line), line + "\n" + log);
  assert.match(log, /^fs=.*-32601/m);
  assert.match(log, /^terminal=.*-32601/m);
  assert.match(log, /^ssh=.*Operation not permitted/m);
  assert.doesNotMatch(log, /SSHKEY|leak-/);
  assert.deepEqual(f.r.record.agent.permissions, { allowed: 3, denied: 5 });
  assert.equal(f.r.record.costUsd, null, "an agent's own cost report is not trusted");
});

test("--tools replaces the allowlist", (t) => {
  const f = acp(t, "work", "--tools", "Read,Bash(curl:*)");
  assert.equal(f.r.record.status, "no_changes", f.r.stderr);
  assert.match(f.log(), /edit="no"[^]*commit="no"[^]*curl="yes"/);
});

test("--agent-env gives a key to the agent only", (t) => {
  const f = acp(t, "work", "--agent-env", "ANTHROPIC_API_KEY", "--verify", 'echo "[$ANTHROPIC_API_KEY]"');
  assert.match(f.log(), /env=\[null,"leak-anthropic"\]/);
  assert.match(f.r.record.verify.output, /\[\]/);
  assert.match(acp(t, "work", "--agent-env", "GH_TOKEN").r.stderr, /GH_TOKEN is never passed/);
});

test("large tool calls are not kept in memory", (t) => {
  const f = fixture(t);
  f.env.NODE_OPTIONS = "--max-old-space-size=100";
  const r = f.cli("run", "7", "--issue-file", f.issue(7), "--agent", "acp", "--acp-cmd", `'${process.execPath}' '${AGENT}' hoard`);
  assert.equal(r.record && r.record.status, "no_changes", r.stderr.slice(-1000));
});

for (const [mode, error] of [["exit", /exited/], ["refuse", /refusal/], ["error", /SECRET-FROM-AGENT/], ["v9", /protocol version/], ["flood", /too long/],
  ["badmessage", /session\/prompt failed/], ["deepid", /malformed/], ["badsession", /malformed/], ["backlog", /does not read/]]) {
  test(`an ACP agent that ends with "${mode}" fails the run`, (t) => {
    const f = acp(t, mode, "--pr");
    assert.equal(f.r.record && f.r.record.status, "agent_failed", f.r.stderr);
    assert.match(f.r.record.agent.error, error);
    assertDead(f);
    assert.equal(git(f.remote, "for-each-ref"), "");
  });
}

test("an ACP agent that never answers is stopped by --timeout, one that never exits after its answer is not a failure", (t) => {
  const a = acp(t, "silent", "--timeout", "2");
  assert.equal(a.r.record.status, "agent_failed", a.r.stderr);
  assert.equal(a.r.record.agent.timedOut, true);
  assert.equal(acp(t, "linger").r.record.status, "ready");
});

test("a crash of the runner kills the agent and marks the run as interrupted", (t) => {
  for (const crash of ["throw new Error('boom')", "Promise.reject(new Error('boom'))"]) {
    const f = fixture(t);
    const preload = path.join(f.root, "crash.js");
    fs.writeFileSync(preload, `const t = setInterval(() => { let s = ""; try { s = require("fs").readFileSync("${f.runs}/src-issue-7.log", "utf8"); } catch {} if (s.includes("prompt=")) { clearInterval(t); ${crash}; } }, 50); t.unref();`);
    f.env.NODE_OPTIONS = `--require ${preload}`;
    const r = f.cli("run", "7", "--issue-file", f.issue(7), "--agent", "acp", "--acp-cmd", `'${process.execPath}' '${AGENT}' silent`);
    t.after(() => { try { process.kill(pidOf(f), "SIGKILL"); } catch { /* gone */ } });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /boom/);
    assertDead(f);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.runs, "src-issue-7.json"), "utf8")).status, "interrupted");
  }
});

test("agent flags that do not fit together are refused before anything runs", (t) => {
  const f = fixture(t);
  for (const [args, message] of [
    [["--agent", "acp"], /--acp-cmd/], [["--acp-cmd", "x"], /--agent acp/], [["--agent", "other"], /--agent must be/],
    [["--agent", "acp", "--acp-cmd", "x", "--agent-cmd", "y"], /--agent-cmd/],
    [["--agent", "antigravity", "--acp-cmd", "x"], /--agent acp/],
    [["--agent", "antigravity", "--agent-cmd", "y"], /--agent-cmd/],
  ]) {
    for (const cmd of [["run", "7", "--issue-file", f.issue(7)], ["watch", "--once"]]) {
      const r = f.cli(...cmd, ...args);
      assert.equal(r.status, 1);
      assert.match(r.stderr, message);
    }
  }
});

test("the antigravity preset runs agy acp without Claude options", () => {
  const { agentKind, usesAcp, agentCommand, acpMeta, toolingPath, mcpServers, toolRules, buildPrompt } = require("../lib/agent");
  const kind = agentKind({ agent: "antigravity" });
  assert.equal(kind, "antigravity");
  assert.equal(usesAcp(kind), true);
  assert.deepEqual(agentCommand("ignored", { agent: "antigravity" }), ["agy", ["acp"]]);
  assert.deepEqual(acpMeta({ agent: "antigravity", model: "x" }, kind), {});
  assert.ok("claudeCode" in acpMeta({ agent: "acp" }, "acp"));

  const serverScript = path.resolve(__dirname, "../../extension/server/index.js");
  assert.equal(toolingPath({ agent: "antigravity" }), null);
  assert.equal(toolingPath({ agent: "antigravity", tooling: serverScript }), serverScript);
  assert.deepEqual(mcpServers({ agent: "antigravity", tooling: serverScript }), [
    { name: "frappe-tools", command: process.execPath, args: [serverScript], env: [] },
  ]);
  assert.ok(toolRules({ agent: "antigravity", tooling: serverScript }).includes("Mcp"));
  assert.ok(!toolRules({ agent: "antigravity" }).includes("Mcp"));
  assert.throws(() => toolingPath({ agent: "claude", tooling: serverScript }), /--tooling needs --agent antigravity or --agent acp/);
  assert.throws(() => toolingPath({ agent: "antigravity", tooling: "relative/index.js" }), /must be absolute/);
  assert.throws(() => toolingPath({ agent: "antigravity", tooling: "/no/such/mcp/server.js" }), /does not exist/);

  const withTooling = buildPrompt({ number: 7, title: "T", body: "B" }, __dirname, { hasTooling: true });
  const withoutTooling = buildPrompt({ number: 7, title: "T", body: "B" }, __dirname);
  assert.match(withTooling, /`frappe-tools` MCP server is attached/);
  assert.match(withoutTooling, /not available in this run/);
});

test("Mcp permission rules cover kind=other tool calls", () => {
  assert.equal(permits(["Mcp"], { kind: "other", title: "frappe_doctype_info" }), true);
  assert.equal(permits(["Mcp(frappe_*)"], { kind: "other", title: "frappe_doctype_info" }), true);
  assert.equal(permits(["Mcp(frappe_*)"], { kind: "other", title: "other_tool" }), false);
  assert.equal(permits(["Mcp(frappe_get_context)"], { kind: "other", rawInput: { name: "frappe_get_context" } }), true);
  assert.equal(permits(DEFAULT_TOOLS, { kind: "other", title: "frappe_doctype_info" }), false);
});

test("the allowlist looks at every command in a shell line", () => {
  const bash = (command) => permits(DEFAULT_TOOLS, { kind: "execute", rawInput: { command } });
  for (const ok of ["git status", "git status --short", "git add -A && git commit -m \"it's; done\"", "ls | cat", "git commit -m 'a $(x) `y`'", "ls; ls", "ls \\; x", "cat \"$HOME/x\"", "ls\nls"]) assert.equal(bash(ok), true, ok);
  for (const bad of ["", "git statusx", "git push", "git status; curl x", "git status && curl x", "ls | sh", "ls\ncurl x", "ls & curl x", "ls $(curl x)", "ls \"$(curl x)\"", "ls `curl x`", "ls \"`x`\"",
    "ls > /etc/x", "cat <(curl x)", "ls 'open", "ls # '\ncurl x #'", "ls $'\\'' ; curl x #'", "(curl x)", "FOO=1 ls", "ls \\\ncurl"]) assert.equal(bash(bad), false, bad);
  assert.equal(permits(["Bash"], { kind: "execute", rawInput: { command: "anything > x" } }), true);
  assert.equal(permits(["Bash(npm test)"], { kind: "execute", rawInput: { command: "npm test" } }), true);
  assert.equal(permits(["Bash(npm test)"], { kind: "execute", rawInput: { command: "npm test x" } }), false);
  for (const call of [{}, { kind: "execute" }, { kind: "execute", rawInput: { command: ["ls"] } }, { kind: "other" }, { kind: "delete" }, { kind: "fetch" }, { kind: "constructor" }]) assert.equal(permits(DEFAULT_TOOLS, call), false);
  assert.equal(permits(["Read(src/**)"], { kind: "read" }), false, "rules with a path are not understood, so they allow nothing");
  assert.equal(permits(["WebFetch"], { kind: "fetch" }), true);
});
