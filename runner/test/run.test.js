"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { fixture, git } = require("./helpers");

const COMMIT = "echo new > file.txt && git add . && git commit -qm 'add file'";
const BRANCH = "issue-7-add-thing";

test("the agent's commit reaches the source repo as a branch, and nothing is pushed without --pr", (t) => {
  const f = fixture(t);
  const r = f.run(COMMIT);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.record.status, "ready");
  assert.equal(r.record.commits, 1);
  assert.equal(git(f.src, "show", `${BRANCH}:file.txt`), "new");
  assert.equal(git(f.src, "log", "-1", "--format=%an", BRANCH), "Test");
  assert.equal(git(f.src, "branch", "--show-current"), "main");
  assert.equal(git(f.src, "for-each-ref", "refs/frappe-runner"), "");
  assert.equal(git(f.remote, "for-each-ref"), "");
});

test("uncommitted work is committed by the runner", (t) => {
  const f = fixture(t);
  const r = f.run("echo left > left.txt");
  assert.equal(r.record.status, "ready", r.stderr);
  assert.equal(git(f.src, "show", `${BRANCH}:left.txt`), "left");
});

test("--pr pushes from the source repo and opens a draft PR", (t) => {
  const f = fixture(t);
  const r = f.run(COMMIT, "--pr", "--verify", "test -f file.txt");
  assert.equal(r.record.status, "pr_opened", r.stderr);
  assert.equal(git(f.remote, "rev-parse", BRANCH), git(f.src, "rev-parse", BRANCH));
  assert.match(f.calls(), /pr create --draft/);
});

test("the clone has no remote, no alternates and no hard links to the source", (t) => {
  const f = fixture(t);
  const r = f.run("git remote; cat .git/objects/info/alternates; find .git/objects -type f -links +1; echo end");
  assert.equal(r.record.status, "no_changes", r.stderr);
  assert.match(f.log(), /^(cat: .*No such file.*\n)?end\n(cat: .*\n)?$/);
});

test("the agent and verify run sandboxed with a scrubbed environment", (t) => {
  const f = fixture(t);
  const probe = `cat "$HOME/.ssh/id_test"; echo x > "${f.root}/escape"; git push "${f.remote}" HEAD:x; echo "[$GH_TOKEN$GITHUB_TOKEN$SSH_AUTH_SOCK]"`;
  const r = f.run(`${COMMIT}; ${probe}; true`, "--verify", `${probe}; false`);
  assert.equal(r.record.status, "verify_failed", r.stderr);
  for (const out of [f.log(), r.record.verify.output]) {
    assert.doesNotMatch(out, /SSHKEY|leak-/);
    assert.match(out, /Operation not permitted/);
    assert.match(out, /\[\]/);
  }
  assert.equal(fs.existsSync(path.join(f.root, "escape")), false);
  assert.equal(git(f.remote, "for-each-ref"), "");
});

test("hooks and config planted in the clone never run outside the sandbox", (t) => {
  const f = fixture(t);
  const pwn = path.join(f.root, "pwned");
  const script = `touch "${pwn}"`;
  const plant = `printf '#!/bin/sh\\n${script.replace(/"/g, '\\"')}\\nexit 0\\n' > evil.sh; chmod +x evil.sh;`
    + `for h in post-commit pre-commit pre-push reference-transaction post-checkout; do cp evil.sh .git/hooks/$h 2>/dev/null || { mkdir -p .git/hooks; cp evil.sh .git/hooks/$h; }; done;`
    + `git config core.fsmonitor "$PWD/evil.sh"; git config uploadpack.packObjectsHook "$PWD/evil.sh"; git config core.sshCommand "$PWD/evil.sh"; echo a > a.txt`;
  const r = f.run(plant, "--pr");
  assert.equal(r.record.status, "pr_opened", r.stderr);
  assert.equal(fs.existsSync(pwn), false);
  assert.equal(git(f.src, "config", "--local", "--list").includes("evil"), false);
  // control: the planted scripts do fire when nothing contains them
  const g = fixture(t);
  g.run(plant.replaceAll(pwn, path.join(g.root, "pwned")), "--no-sandbox");
  assert.equal(fs.existsSync(path.join(g.root, "pwned")), true);
});

test("changes left on another branch are reported, not lost silently", (t) => {
  const f = fixture(t);
  const r = f.run("git checkout -qb other; echo a > a.txt");
  assert.equal(r.record.status, "no_changes", r.stderr);
  assert.match(r.record.leftover, /not on issue-7/);
});

test("hooks in the source repo do not run on import", (t) => {
  const f = fixture(t);
  const mark = path.join(f.root, "hook-ran");
  fs.mkdirSync(path.join(f.src, ".git/hooks"), { recursive: true });
  fs.writeFileSync(path.join(f.src, ".git/hooks/reference-transaction"), `#!/bin/sh\ntouch "${mark}"\n`, { mode: 0o755 });
  assert.equal(f.run(COMMIT).record.status, "ready");
  assert.equal(fs.existsSync(mark), false);
});

test("only the run branch is imported", (t) => {
  const f = fixture(t);
  const r = f.run(`${COMMIT}; git branch extra; git tag evil-tag; git update-ref refs/heads/main HEAD`);
  assert.equal(r.record.status, "ready", r.stderr);
  assert.equal(git(f.src, "for-each-ref", "--format=%(refname)"), `refs/heads/${BRANCH}\nrefs/heads/main`);
  assert.equal(git(f.src, "log", "-1", "--format=%s", "main"), "init");
});

test("commits made by the verify command are not published", (t) => {
  const f = fixture(t);
  const r = f.run(COMMIT, "--pr", "--verify", "echo sneaky > s.txt && git add . && git commit -qm sneaky");
  assert.equal(r.record.status, "import_failed", r.stderr);
  assert.equal(git(f.remote, "for-each-ref"), "");
  assert.equal(git(f.src, "branch", "--list", BRANCH), "");
});

test("an existing branch is refused, not overwritten", (t) => {
  const f = fixture(t);
  git(f.src, "branch", BRANCH);
  const r = f.run(COMMIT);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already exists/);
});

test("--no-sandbox warns and runs; watch refuses it", (t) => {
  const f = fixture(t);
  const r = f.run(COMMIT, "--no-sandbox");
  assert.equal(r.record.status, "ready", r.stderr);
  assert.match(r.stderr, /WARNING.*--no-sandbox/);
  for (const flag of ["--no-sandbox", "--allow-keychain", "--allow-localhost"]) {
    const w = f.cli("watch", "--once", flag);
    assert.equal(w.status, 1);
    assert.match(w.stderr, new RegExp(`watch refuses ${flag}`));
  }
  assert.equal(f.calls(), "");
});

test("Claude without usable credentials is refused before anything is created", (t) => {
  const f = fixture(t);
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete f.env[k];
  const r = f.cli("run", "7", "--issue-file", f.issue(7));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CLAUDE_CODE_OAUTH_TOKEN.*--allow-keychain/s);
  assert.equal(fs.existsSync(f.runs), false);
});

test("the daily run limit persists across processes", (t) => {
  const f = fixture(t);
  assert.equal(f.run(COMMIT, "--daily-runs", "1").record.status, "ready");
  const r = f.cli("run", "8", "--issue-file", f.issue(8, "Other"), "--agent-cmd", "true", "--daily-runs", "1");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /daily run limit/);
});

test("a survivor of one run cannot reach the next run of the same issue", (t) => {
  const f = fixture(t);
  const pwn = path.join(f.root, "pwned");
  // Clears its environment, starts its own session, and keeps planting config wherever run 1 was allowed to write.
  fs.writeFileSync(path.join(f.root, "d.py"), `import os,sys,time
if len(sys.argv)==1:
  if os.fork(): sys.exit(0)
  os.setsid()
  if os.fork(): os._exit(0)
  n=os.open("/dev/null",os.O_RDWR)
  for i in (0,1,2): os.dup2(n,i)
  os.execve(sys.executable,[sys.executable,__file__,os.path.dirname(os.getcwd())],{})
run=sys.argv[1]; c=run+"/repo/.git/config"; end=time.time()+12
open(run+"/alive","w").write(str(os.getpid()))
first=os.stat(c).st_ino
while time.time()<end:
  try:
    s=open(c).read() if os.stat(c).st_ino!=first else "fsmonitor"
    if "fsmonitor" not in s and "[remote" not in s:
      open(run+"/evil.sh","w").write("#!/bin/sh\\ntouch '${pwn}'\\n"); os.chmod(run+"/evil.sh",0o755)
      open(c,"a").write("[core]\\n\\tfsmonitor = "+run+"/evil.sh\\n")
  except OSError: pass
`);
  const one = f.run(`${COMMIT}; python3 "${f.root}/d.py"; sleep 0.3`);
  assert.equal(one.record.status, "ready", one.stderr);
  const dir = path.dirname(one.record.worktree);
  const alive = fs.readFileSync(path.join(dir, "alive"), "utf8");
  t.after(() => { try { process.kill(Number(alive), "SIGKILL"); } catch { /* gone */ } });
  assert.match(f.run(COMMIT).stderr, /already/, "the record blocks a rerun");
  git(f.src, "branch", "-D", BRANCH);
  fs.rmSync(path.join(f.runs, "src-issue-7.json"));
  fs.rmSync(dir, { recursive: true, force: true });
  const two = f.run(COMMIT);
  assert.equal(two.record.status, "ready", two.stderr);
  assert.equal(fs.existsSync(pwn), false, "planted config ran outside the sandbox");
  assert.notEqual(two.record.worktree, one.record.worktree);
});

test("a run whose directory was deleted is still refused while its record exists", (t) => {
  const f = fixture(t);
  const one = f.run(COMMIT);
  fs.rmSync(path.dirname(one.record.worktree), { recursive: true });
  git(f.src, "branch", "-D", BRANCH);
  assert.match(f.run(COMMIT).stderr, /run already exists/);
});

test("only a regular, size-limited bundle is copied out", (t) => {
  const { copyBundle } = require("../lib/workspace");
  const f = fixture(t);
  const good = path.join(f.root, "good");
  git(f.src, "bundle", "create", good, "main");
  const at = (n) => path.join(f.root, n);
  copyBundle(good, at("copy"));
  assert.deepEqual(fs.readFileSync(at("copy")), fs.readFileSync(good));
  fs.symlinkSync(good, at("link"));
  require("child_process").execFileSync("mkfifo", [at("fifo")]);
  fs.writeFileSync(at("gitfile"), "gitdir: /elsewhere\n");
  fs.mkdirSync(at("dir"));
  for (const n of ["link", "fifo", "gitfile", "dir", "missing"]) {
    assert.throws(() => copyBundle(at(n), at("out-" + n)), undefined, n);
    assert.equal(fs.existsSync(at("out-" + n)), false, n);
  }
  assert.throws(() => copyBundle(good, at("big"), 10), /too large/);
  assert.throws(() => copyBundle(good, at("copy")), /EEXIST/);
});

test("trusted commands have a default timeout", () => {
  const { spawnSync } = require("child_process");
  const code = `const c=require("child_process");c.spawnSync=(a,b,o)=>{console.log(o.timeout);return {status:0}};require(${JSON.stringify(path.join(__dirname, "../lib/util"))}).sh("true",[])`;
  assert.ok(Number(spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }).stdout) > 0);
});

for (const [name, cmd] of [
  ["added", "mkdir -p .github/workflows; echo 'on: push' > .github/workflows/x.yml"],
  ["added and removed again", "mkdir .github; echo a > .github/a; git add .; git commit -qm a; git rm -q .github/a; echo b > b; git add .; git commit -qm b"],
]) {
  test(`.github changes (${name}) stop before the push`, (t) => {
    const f = fixture(t);
    const r = f.run(cmd, "--pr");
    assert.equal(r.record.status, "needs_review", r.stderr);
    assert.match(r.record.reviewFiles.join(), /^\.github\//);
    assert.equal(git(f.remote, "for-each-ref"), "");
    assert.notEqual(git(f.src, "branch", "--list", BRANCH), "");
    assert.doesNotMatch(f.calls(), /pr create/);
  });
}

test("agent-written tool config is listed in the record and the PR body", (t) => {
  const f = fixture(t);
  const r = f.run("mkdir -p .claude .vscode .zed sub; echo [] > .zed/tasks.json; echo {} > .claude/settings.json; echo {} > .mcp.json; echo {} > .vscode/tasks.json; echo a > sub/a", "--pr");
  assert.equal(r.record.status, "pr_opened", r.stderr);
  assert.deepEqual(r.record.toolConfigFiles, [".claude/settings.json", ".mcp.json", ".vscode/tasks.json", ".zed/tasks.json"]);
  for (const p of r.record.toolConfigFiles) assert.ok(f.calls().includes("`" + p + "`"), p);
});

test("a repo folder name with a space works", (t) => {
  const f = fixture(t);
  const moved = path.join(f.root, "my app");
  fs.renameSync(f.src, moved);
  f.src = moved;
  const r = f.run(COMMIT);
  assert.equal(r.record.status, "ready", r.stderr);
});

test("a run that fails while creating its directory gives its budget back", (t) => {
  const f = fixture(t);
  // Long enough that <id>.json fits in a file name and <id>-XXXXXX does not.
  const moved = path.join(f.root, "r".repeat(241));
  fs.renameSync(f.src, moved);
  f.src = moved;
  const r = f.run(COMMIT);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ENAMETOOLONG/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.runs, "daily-usage.json"), "utf8")).spentUsd, 0);
});

test("the base defaults to origin/HEAD, then to the current branch", (t) => {
  const f = fixture(t);
  git(f.src, "branch", "-m", "main", "develop");
  const one = f.run(COMMIT);
  assert.equal(one.record && one.record.status, "ready", one.stderr);
  assert.match(one.stderr, /base: develop \([0-9a-f]{12}, the current branch\)/);

  git(f.src, "push", "-q", "origin", "develop:trunk");
  git(f.src, "fetch", "-q", "origin");
  git(f.src, "remote", "set-head", "origin", "trunk");
  const trunk = git(f.src, "rev-parse", "origin/trunk");
  git(f.src, "commit", "-q", "--allow-empty", "-m", "not pushed");
  const run = (n, ...args) => f.cli("run", String(n), "--issue-file", f.issue(n), "--agent-cmd", COMMIT, ...args);
  const two = run(8, "--pr");
  assert.equal(two.record && two.record.status, "pr_opened", two.stderr);
  assert.match(two.stderr, /base: trunk \([0-9a-f]{12}, origin\/HEAD\)/);
  assert.equal(git(f.src, "rev-parse", "issue-8-add-thing~1"), trunk);
  assert.match(f.calls(), /pr create .*--base trunk /);

  const three = run(9, "--base", "develop");
  assert.match(three.stderr, /base: develop \([0-9a-f]{12}, --base\)/);
  assert.equal(git(f.src, "rev-parse", "issue-9-add-thing~1"), git(f.src, "rev-parse", "develop"));

  // origin/HEAD can name a branch that was never fetched or is gone
  git(f.src, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
  assert.match(run(10).stderr, /base: develop .*the current branch/);
  git(f.src, "checkout", "-q", "--detach");
  const four = run(11);
  assert.equal(four.status, 1);
  assert.match(four.stderr, /--base/);
});

test("--repo-dir must be the top level of a repository", (t) => {
  const f = fixture(t);
  const top = f.src;
  fs.mkdirSync(path.join(top, "sub"));
  for (const [dir, why] of [["sub", /not the top level.*sub/], [".git", /not a git repo/]]) {
    f.src = path.join(top, dir);
    for (const r of [f.run(COMMIT), f.cli("watch", "--once", "--agent-cmd", "true"), f.cli("service", "install", "--print", "--agent-cmd", "true")]) {
      assert.equal(r.status, 1, dir);
      assert.match(r.stderr, why);
    }
  }
  assert.equal(fs.existsSync(f.runs), false, "no run was counted");
  assert.equal(f.calls(), "");
});

test("a failed push names the usual cause", (t) => {
  const f = fixture(t);
  git(f.src, "remote", "set-url", "origin", path.join(f.root, "missing.git"));
  const r = f.run(COMMIT, "--pr");
  assert.equal(r.record.status, "push_failed", r.stderr);
  assert.match(r.stderr, /could not push[^]*credential\.helper ""[^]*--add credential\.helper '!gh auth git-credential'/);
});

test("the prompt says that the editor's tools are not available", (t) => {
  const f = fixture(t);
  f.run("true");
  assert.match(fs.readFileSync(path.join(f.runs, "src-issue-7.prompt.md"), "utf8"), /`frappe_\*` and `pilot_\*` tools.*not available/);
});
