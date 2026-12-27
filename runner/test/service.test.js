"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { fixture } = require("./helpers");

const ENV = "CLAUDE_CODE_OAUTH_TOKEN";
function setup(t) {
  const f = fixture(t);
  for (const k of Object.keys(f.env)) if (/TOKEN|SECRET|PASSWORD|KEY/i.test(k)) delete f.env[k];
  f.envFile = path.join(f.root, "runner & co.env");
  fs.writeFileSync(f.envFile, `# comment\nexport ${ENV}="file-token-value"\nEXTRA_NAME='x y'\n`, { mode: 0o600 });
  f.agents = path.join(f.home, "Library", "LaunchAgents");
  f.service = (sub, ...args) => f.cli("service", sub, ...args);
  f.launchctl = () => { try { return fs.readFileSync(path.join(f.gh, "launchctl"), "utf8"); } catch { return ""; } };
  return f;
}
function plist(f, text) {
  const p = path.join(f.root, "x.plist");
  fs.writeFileSync(p, text);
  const r = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", p], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
}

test("install --print writes a valid plist to stdout and touches nothing", (t) => {
  const f = setup(t);
  const r = f.service("install", "--print", "--env-file", f.envFile, "--trusted", "alice,bob", "--verify", "test 1 < 2 && echo \"ok\"", "--pr", "--comment");
  assert.equal(r.status, 0, r.stderr);
  const p = plist(f, r.stdout);
  assert.match(p.Label, /^com\.frappe-runner\.src-[0-9a-f]{8}$/);
  const args = p.ProgramArguments;
  assert.deepEqual(args.slice(0, 3), [process.execPath, path.join(__dirname, "..", "frappe-runner.js"), "watch"]);
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--repo-dir"), f.src);
  assert.equal(value("--runs-dir"), f.runs);
  assert.equal(value("--env-file"), f.envFile);
  assert.equal(value("--verify"), "test 1 < 2 && echo \"ok\"");
  assert.ok(args.includes("--pr") && args.includes("--comment") && !args.includes("--print"));
  assert.deepEqual(Object.keys(p.EnvironmentVariables), ["PATH"]);
  assert.equal(p.RunAtLoad, true);
  assert.doesNotMatch(r.stdout, /file-token-value/);
  assert.equal(fs.existsSync(f.agents), false);
  assert.equal(f.launchctl(), "");
});

test("a token anywhere in the plist is refused and not repeated", (t) => {
  const f = setup(t);
  f.env.MY_API_KEY = "plain-looking-value";
  for (const verify of ["X=file-token-value run", "X=plain-looking-value run", "X=ghp_abcdefghijklmnopqrstuvwxyz0123456789 run", "X=sk-ant-REDACTED run", "curl https://u:pw@example.test"]) {
    const r = f.service("install", "--print", "--env-file", f.envFile, "--verify", verify);
    assert.equal(r.status, 1, verify);
    assert.match(r.stderr, /--env-file/);
    assert.equal(r.stdout, "");
    assert.ok(!r.stderr.includes(verify.split(/[= ]/)[1]), r.stderr);
  }
});

test("install refuses what watch would refuse, and flags it does not know", (t) => {
  const f = setup(t);
  for (const [args, message] of [
    [["--no-sandbox"], /refuses --no-sandbox/], [["--allow-keychain"], /refuses --allow-keychain/], [["--allow-localhost"], /refuses --allow-localhost/],
    [["--once"], /--once/], [["--trustd", "a"], /--trustd/], [["--trusted"], /--trusted/], [["--budget", "x"], /--budget/], [["--issue-file", "x"], /--issue-file/],
    [["--agent", "acp"], /--acp-cmd/], [["--pass-env", "GH_TOKEN"], /GH_TOKEN/], [["--pass-env", "NOT_THERE"], /NOT_THERE/], [["--agent-env", "NOT_THERE"], /NOT_THERE/],
  ]) {
    const r = f.service("install", "--print", "--env-file", f.envFile, ...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, message);
  }
  assert.match(f.service("install", "--print").stderr, /CLAUDE_CODE_OAUTH_TOKEN.*--env-file/);
});

test("install writes the plist without loading it; status and uninstall follow it", (t) => {
  const f = setup(t);
  assert.match(f.service("status").stdout, /not installed/);
  const r = f.service("install", "--agent-cmd", "true");
  assert.equal(r.status, 0, r.stderr);
  const [name] = fs.readdirSync(f.agents);
  const file = path.join(f.agents, name);
  assert.match(r.stdout, /launchctl bootstrap gui\/\d+ /);
  assert.ok(r.stdout.includes(file));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(f.launchctl(), /bootstrap|load|kickstart/);
  assert.match(f.service("install", "--agent-cmd", "true").stderr, /already installed/);
  assert.match(f.service("status").stdout, /installed.*not loaded/);
  fs.writeFileSync(path.join(f.gh, "loaded"), "");
  assert.match(f.service("status").stdout, /running.*4711/);
  fs.writeFileSync(path.join(f.gh, "stuck"), "");
  assert.equal(f.service("uninstall").status, 1);
  assert.ok(fs.existsSync(file), "a service that could not be stopped stays installed");
  fs.rmSync(path.join(f.gh, "stuck"));
  assert.equal(f.service("uninstall").status, 0);
  assert.match(f.launchctl(), new RegExp(`bootout gui/\\d+/${name.replace(".plist", "")}`));
  assert.deepEqual(fs.readdirSync(f.agents), []);
  assert.match(f.service("uninstall").stdout, /not installed/);
  assert.equal(f.service("bogus").status, 1);
});

test("--env-file gives values to the runner, not to the sandbox, and must be private", (t) => {
  const f = setup(t);
  const probe = `echo "[$EXTRA_NAME][$${ENV}]"; cat '${f.envFile}'; true`;
  const r = f.run(`${probe}; echo a > a`, "--env-file", f.envFile, "--pass-env", "EXTRA_NAME", "--verify", probe);
  assert.equal(r.record && r.record.status, "ready", r.stderr);
  for (const out of [f.log(), r.record.verify.output]) {
    assert.match(out, /\[x y\]\[\]/);
    assert.match(out, /Operation not permitted/);
    assert.doesNotMatch(out, /file-token-value/);
  }
  fs.chmodSync(f.envFile, 0o644);
  assert.match(f.cli("watch", "--once", "--env-file", f.envFile).stderr, /chmod 600/);
  fs.chmodSync(f.envFile, 0o600);
  fs.writeFileSync(f.envFile, "file-token-value\n");
  const bad = f.cli("watch", "--once", "--env-file", f.envFile);
  assert.match(bad.stderr, /line 1/);
  assert.doesNotMatch(bad.stderr, /file-token-value/);
});

test("the usual places for an env file are closed to every run, also without --env-file", (t) => {
  const f = setup(t);
  const places = [".config/frappe-runner.env", ".config/frappe-runner/my_app.env"].map((p) => path.join(f.home, p));
  for (const p of places) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "A=file-token-value\n", { mode: 0o600 }); }
  // Links in the directory are followed too, also through a linked directory.
  const linked = path.join(f.root, "elsewhere");
  fs.mkdirSync(linked);
  for (const n of ["one", "two"]) { fs.writeFileSync(path.join(f.root, n), "A=file-token-value\n", { mode: 0o600 }); places.push(path.join(f.root, n)); }
  fs.symlinkSync(path.join(f.root, "one"), path.join(f.home, ".config/frappe-runner/one.env"));
  fs.symlinkSync(linked, path.join(f.home, ".config/frappe-runner/dir"));
  fs.symlinkSync(path.join(f.root, "two"), path.join(linked, "two.env"));
  const probe = places.map((p) => `cat '${p}'`).join("; ") + "; true";
  const r = f.run(`${probe}; echo a > a`, "--verify", probe);
  assert.equal(r.record && r.record.status, "ready", r.stderr);
  for (const out of [f.log(), r.record.verify.output]) {
    assert.equal(out.match(/Operation not permitted/g).length, 4);
    assert.doesNotMatch(out, /file-token-value/);
  }
});
