"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { fixture, git, initRepo, sandboxed } = require("./helpers");
const sandbox = require("../lib/sandbox");
const { buildEnv } = sandbox;

const DENIED = /Operation not permitted/;

test("credential files under HOME cannot be read", async (t) => {
  const f = fixture(t);
  for (const p of [".ssh/id_test", ".config/gh/hosts.yml", ".netrc", ".git-credentials", ".aws/credentials", ".pgpass", ".my.cnf", ".vault-token", ".terraform.d/credentials.tfrc.json"]) {
    assert.ok(fs.readFileSync(path.join(f.home, p), "utf8"), "control: readable outside the sandbox");
    const r = await sandboxed(f, `cat "$HOME/${p}"`);
    assert.equal(r.ok, false, p);
    assert.match(r.err, DENIED, p);
    assert.equal(r.out, "", p);
  }
});

test("key stores of editors and other agents cannot be read, Zed's installed agents can", async (t) => {
  const f = fixture(t);
  const support = "Library/Application Support";
  const agent = `${support}/Zed/external_agents/registry/claude-acp/agent.js`;
  const closed = [".config/benchpress/development_credentials", ".config/zed/settings.json", `${support}/Benchpress/db/a`, `${support}/Benchpress/external_agents/a`, `${support}/Zed/db/a`,
    ".codex/auth.json", ".gemini/oauth_creds.json", ".config/github-copilot/apps.json"];
  for (const p of [...closed, agent]) {
    fs.mkdirSync(path.dirname(path.join(f.home, p)), { recursive: true });
    fs.writeFileSync(path.join(f.home, p), 'console.log("ran")');
  }
  const link = path.join(f.home, support, "Zed/external_agents/link"); // the exception must not reopen another store
  fs.symlinkSync(path.join(f.home, ".codex"), link);
  for (const file of [...closed.map((p) => path.join(f.home, p)), path.join(link, "auth.json")]) {
    const r = await sandboxed(f, `cat "${file}"`);
    assert.match(r.err, DENIED, file);
    assert.equal(r.out, "", file);
  }
  assert.match((await sandboxed(f, `ls "$HOME/${support}/Zed"`)).err, DENIED);
  const r = await sandboxed(f, `"${process.execPath}" "$HOME/${agent}"`); // node resolves every folder of the path
  assert.equal(r.out, "ran", r.err);
});

test("a credential directory that is a symlink is still denied", async (t) => {
  const f = fixture(t);
  fs.renameSync(path.join(f.home, ".ssh"), path.join(f.root, "dotfiles-ssh"));
  fs.symlinkSync(path.join(f.root, "dotfiles-ssh"), path.join(f.home, ".ssh"));
  const r = await sandboxed(f, `cat "${f.root}/dotfiles-ssh/id_test"`);
  assert.match(r.err, DENIED);
});

test("git push to a local bare remote fails and leaves the remote empty", async (t) => {
  const f = fixture(t);
  initRepo(path.join(f.root, "run", "repo"));
  const r = await sandboxed(f, `cd repo && git push "${f.remote}" main`);
  assert.equal(r.ok, false);
  assert.equal(git(f.remote, "for-each-ref"), "");
  git(path.join(f.root, "run", "repo"), "push", "-q", f.remote, "main"); // control: works outside the sandbox
  assert.notEqual(git(f.remote, "for-each-ref"), "");
});

test("writes work inside the run dir and TMPDIR, and fail outside", async (t) => {
  const f = fixture(t);
  const ok = await sandboxed(f, 'echo x > inside && echo x > "$TMPDIR/t"');
  assert.equal(ok.ok, true, ok.err);
  for (const target of [path.join(f.root, "outside"), path.join(f.src, "README.md"), path.join(f.home, ".zshrc"), path.join(f.home, ".claude", "settings.json")]) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const before = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    const r = await sandboxed(f, `echo pwned > "${target}"`);
    assert.equal(r.ok, false, target);
    assert.match(r.err, DENIED, target);
    assert.equal(fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null, before, target);
  }
});

test("a symlink inside the run dir does not open a way out", async (t) => {
  const f = fixture(t);
  const r = await sandboxed(f, `ln -s "${f.src}" link && echo pwned > link/README.md`);
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(path.join(f.src, "README.md"), "utf8"), "app\n");
});

test("gh, security and the keychain git helper cannot be executed or copied", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.bin, "git-credential-osxkeychain"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
  for (const cmd of ["gh api user", "/usr/bin/security list-keychains", "git-credential-osxkeychain get", `cp "${f.bin}/gh" ./tool && ./tool api user`, "cp /usr/bin/security ./s && ./s list-keychains"]) {
    const r = await sandboxed(f, cmd);
    assert.equal(r.ok, false, cmd);
    assert.match(r.err, DENIED, cmd);
  }
  assert.equal(f.calls(), "");
});

test("nothing can be started outside the sandbox through launchctl, open or osascript", async (t) => {
  const f = fixture(t);
  for (const cmd of ["launchctl list", "open -g /", "osascript -e 1"]) {
    const r = await sandboxed(f, cmd);
    assert.equal(r.ok, false, cmd);
    assert.match(r.err, DENIED, cmd);
  }
});

test("unix sockets outside the run dir are unreachable", async (t) => {
  const f = fixture(t);
  const sock = path.join(f.root, "s");
  let hits = 0;
  const server = net.createServer((c) => { hits++; c.end(); }).listen(sock);
  t.after(() => server.close());
  const r = await sandboxed(f, `"${process.execPath}" -e 'require("net").connect("${sock}").on("connect",()=>process.exit(0)).on("error",(e)=>{console.error(e.code);process.exit(3)})'`);
  assert.equal(r.code, 3, r.err);
  assert.equal(hits, 0);
});

test("processes outside the sandbox cannot be signalled", async (t) => {
  const f = fixture(t);
  const victim = spawn("sleep", ["30"]);
  t.after(() => victim.kill());
  const r = await sandboxed(f, `kill ${victim.pid}`);
  assert.equal(r.ok, false);
  assert.equal(victim.exitCode, null);
});

test("environment is an allowlist; --pass-env adds to it", () => {
  const secrets = ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "AWS_PROFILE", "MY_API_KEY", "CLAUDE_CODE_MESSAGING_SOCKET", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
    "GEMINI_API_KEY", "GOOGLE_AI_API_KEY",
    "STRIPE_KEY", "GITHUB_PAT", "PGPASS", "DATABASE_URL", "ENCRYPTION_KEY", "HOMEBREW_GITHUB_API_TOKEN", "NPM_AUTH", "MYSQL_PWD", "SOMETHING_NEW"];
  const plain = { PATH: "/bin", HOME: "/h", USER: "u", LOGNAME: "u", SHELL: "/bin/zsh", LANG: "C", LC_ALL: "C", TERM: "xterm", TZ: "UTC", HTTPS_PROXY: "p", no_proxy: "n", NODE_EXTRA_CA_CERTS: "/ca" };
  const base = { ...plain, ...Object.fromEntries(secrets.map((k) => [k, "secret"])) };
  const env = buildEnv({ runDir: "/r", base });
  for (const k of secrets) assert.equal(k in env, false, k);
  for (const [k, v] of Object.entries(plain)) assert.equal(env[k], v, k);
  assert.equal(env.TMPDIR, "/r/tmp");
  const agent = buildEnv({ runDir: "/r", base, claudeAuth: true });
  assert.equal(agent.ANTHROPIC_API_KEY, "secret");
  assert.equal("GEMINI_API_KEY" in agent, false);
  assert.equal("CLAUDE_CODE_MESSAGING_SOCKET" in agent, false);
  const antigravity = buildEnv({ runDir: "/r", base, antigravityAuth: true });
  assert.equal(antigravity.GEMINI_API_KEY, "secret");
  assert.equal(antigravity.GOOGLE_AI_API_KEY, "secret");
  assert.equal("ANTHROPIC_API_KEY" in antigravity, false);
  assert.equal(buildEnv({ runDir: "/r", base, passEnv: ["DATABASE_URL"] }).DATABASE_URL, "secret");
  for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK"]) assert.throws(() => buildEnv({ runDir: "/r", base, passEnv: [k] }), /never/);
});

test("the runner's own environment cannot be read back from the process table", async (t) => {
  const f = fixture(t);
  const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { env: { ...process.env, CANARY: "canary-value" } });
  t.after(() => holder.kill());
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(path.join(f.root, "read.py"), `import ctypes,sys
m=(ctypes.c_int*3)(1,49,int(sys.argv[1]));n=ctypes.c_size_t(1000000);b=ctypes.create_string_buffer(1000000)
r=ctypes.CDLL(None).sysctl(m,3,b,ctypes.byref(n),None,0)
print("LEAK" if r==0 and b"canary-value" in b.raw[:n.value] else "none")
`);
  const cmd = `python3 "${f.root}/read.py" ${holder.pid}`;
  const control = require("child_process").spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
  assert.equal(control.stdout.trim(), "LEAK", "control: readable outside the sandbox");
  assert.equal((await sandboxed(f, cmd)).out, "none");
});

test("background processes are killed when the command ends, and a timeout is reported", async (t) => {
  const f = fixture(t);
  const bg = await sandboxed(f, "sleep 30 & echo $!");
  assert.equal(bg.ok, true, bg.err);
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(Number(bg.out), 0), /ESRCH/);
  const slow = await sandboxed(f, "sleep 30", { timeoutMs: 300 });
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true);
});

test("a process that left the group cannot make the runner hang", async (t) => {
  const f = fixture(t);
  const started = Date.now();
  const r = await sandboxed(f, `python3 -c 'import os,time
if os.fork()==0:
  os.setsid(); time.sleep(15)
'; echo done`);
  assert.equal(r.out, "done");
  assert.ok(Date.now() - started < 10000);
});

test("localhost is unreachable by default and reachable with allowLocalhost", async (t) => {
  const f = fixture(t);
  const lan = Object.values(require("os").networkInterfaces()).flat().filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address);
  let hits = 0;
  const server = net.createServer((c) => { hits++; c.end(); });
  await new Promise((r) => server.listen(0, "::", r));
  t.after(() => server.close());
  const port = server.address().port;
  const connect = (host) => `"${process.execPath}" -e 'require("net").connect(${port},"${host}").on("connect",()=>process.exit(0)).on("error",(e)=>{console.error(e.code);process.exit(3)})'`;
  for (const host of ["127.0.0.1", "::1", "localhost", "0.0.0.0", ...lan]) {
    const r = await sandboxed(f, connect(host));
    assert.equal(r.code, 3, `${host} was reachable`);
    assert.match(r.err, /EPERM/, host);
  }
  assert.equal(hits, 0);
  assert.equal((await sandboxed(f, connect("127.0.0.1"), { allowLocalhost: true })).ok, true);
});

test("the run dir itself cannot be replaced by a symlink", async (t) => {
  const f = fixture(t);
  const run = path.join(f.root, "run");
  await sandboxed(f, `cd / && rm -rf "${run}"; ln -s "${f.src}" "${run}"`);
  assert.equal(fs.lstatSync(run).isDirectory(), true);
});

for (const locale of ["C", "en_GB.UTF-8", "de_DE.UTF-8"]) test(`a descendant that left the process group is killed (${locale})`, async (t) => {
  const f = fixture(t);
  const before = process.env.LC_ALL;
  process.env.LC_ALL = locale; // ps prints start times in the runner's locale
  t.after(() => { if (before === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = before; });
  const r = await sandboxed(f, `python3 -c 'import os,time
pid=os.fork()
if pid==0:
  os.setsid(); time.sleep(20)
else: print(pid)
'`);
  await new Promise((res) => setTimeout(res, 200));
  assert.match(r.out, /^\d+$/);
  assert.throws(() => process.kill(Number(r.out), 0), /ESRCH/);
});

test("Homebrew's database files cannot be read", async (t) => {
  const f = fixture(t);
  const dirs = ["/opt/homebrew/var", "/usr/local/var"].filter((d) => fs.existsSync(d)).flatMap((d) => [...fs.readdirSync(d).filter((n) => /^(mysql|postgresql)/.test(n)).map((n) => path.join(d, n)), path.join(d, "db/redis")]).filter((d) => fs.existsSync(d));
  if (!dirs.length) return t.skip("no Homebrew databases here");
  for (const d of dirs) assert.equal((await sandboxed(f, `ls "${d}"`)).ok, false, d);
});

test("a timeout can send SIGINT first, so a command can clean up", async (t) => {
  const f = fixture(t);
  const runDir = path.join(f.root, "run");
  fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });
  const r = await sandbox.runUntrusted("sh", ["-c", "trap 'echo cleaned; exit 1' INT; while :; do sleep 0.1; done"], { profile: sandbox.buildProfile({ runDir, env: f.env }), cwd: runDir, env: sandbox.buildEnv({ runDir, base: f.env }), timeoutMs: 1000, softSignal: "SIGINT" });
  assert.equal(r.timedOut, true);
  assert.match(r.out, /cleaned/);
});
