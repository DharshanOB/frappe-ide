"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { fixture, git, initRepo, sandboxed } = require("./helpers");
const { buildEnv } = require("../lib/sandbox");

const DENIED = /Operation not permitted/;

test("credential files under HOME cannot be read", async (t) => {
  const f = fixture(t);
  for (const p of [".ssh/id_test", ".config/gh/hosts.yml", ".netrc", ".git-credentials", ".aws/credentials"]) {
    assert.ok(fs.readFileSync(path.join(f.home, p), "utf8"), "control: readable outside the sandbox");
    const r = await sandboxed(f, `cat "$HOME/${p}"`);
    assert.equal(r.ok, false, p);
    assert.match(r.err, DENIED, p);
    assert.equal(r.out, "", p);
  }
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

test("environment drops tokens and the ssh agent, and keeps ordinary variables", () => {
  const base = { PATH: "/bin", HOME: "/h", FRAPPE_SITE: "x", GH_TOKEN: "1", GITHUB_TOKEN: "2", SSH_AUTH_SOCK: "3", AWS_PROFILE: "4", MY_API_KEY: "5", CLAUDE_CODE_MESSAGING_SOCKET: "6", ANTHROPIC_API_KEY: "7", OPENAI_API_KEY: "8" };
  const env = buildEnv({ runDir: "/r", base });
  for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "AWS_PROFILE", "MY_API_KEY", "CLAUDE_CODE_MESSAGING_SOCKET", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) assert.equal(k in env, false, k);
  assert.equal(env.FRAPPE_SITE, "x");
  assert.equal(env.TMPDIR, "/r/tmp");
  assert.equal(buildEnv({ runDir: "/r", base, claudeAuth: true }).ANTHROPIC_API_KEY, "7");
  assert.equal(buildEnv({ runDir: "/r", base, passEnv: ["OPENAI_API_KEY"] }).OPENAI_API_KEY, "8");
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
