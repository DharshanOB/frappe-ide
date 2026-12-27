"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { fixture, git } = require("./helpers");

const COMMIT = "echo new > file.txt && git add . && git commit -qm 'add file'";
const BRANCH = "issue-7-add-thing";
const recordFile = (f) => path.join(f.runs, "src-issue-7.json");
const edit = (f, change) => fs.writeFileSync(recordFile(f), JSON.stringify({ ...JSON.parse(fs.readFileSync(recordFile(f), "utf8")), ...change }));
const branches = (f) => git(f.src, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const again = (f, cmd, ...args) => f.cli("retry", "7", "--issue-file", f.issue(7), "--agent-cmd", cmd, ...args);

test("list shows the runs of this repository", (t) => {
  const f = fixture(t);
  assert.match(f.cli("list").stdout, /no runs/);
  f.cli("run", "7", "--issue-file", f.issue(7, "Title \u001b[31mred\nline"), "--agent-cmd", COMMIT);
  fs.writeFileSync(path.join(f.runs, "other-issue-9.json"), "{}");
  fs.writeFileSync(path.join(f.runs, "src-issue-8.json"), "{broken");
  const r = f.cli("list");
  assert.equal(r.status, 0, r.stderr);
  const rows = r.stdout.trim().split("\n");
  assert.equal(rows.length, 2, r.stdout);
  assert.match(rows[0], /^#7\s+ready\s.*Title .*red/);
  assert.match(rows[1], /^#8\s+unreadable/);
  assert.ok(!r.stdout.includes("\u001b"));
});

test("clean removes the run's files, directory and branch, and nothing else", (t) => {
  const f = fixture(t);
  const one = f.run(COMMIT);
  f.cli("run", "70", "--issue-file", f.issue(70), "--agent-cmd", COMMIT);
  const seventy = fs.readdirSync(f.runs).filter((n) => n.startsWith("src-issue-70"));
  fs.mkdirSync(path.join(f.runs, "src-issue-7-backup"));
  git(f.src, "branch", "issue-7-mine");
  const r = f.cli("clean", "7");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(one.record.head), "the removed commit is named, so it can be recovered");
  assert.deepEqual(fs.readdirSync(f.runs).sort(), ["daily-usage.json", "src-issue-7-backup", ...seventy].sort());
  assert.deepEqual(branches(f), ["issue-7-mine", "issue-70-add-thing", "main"]);
  assert.match(f.cli("clean", "7").stderr, /no run/);
});

test("clean keeps a branch it cannot tie to the run", (t) => {
  for (const [why, prepare] of [
    ["changed", (f) => { git(f.src, "checkout", "-q", BRANCH); git(f.src, "commit", "-q", "--allow-empty", "-m", "mine"); git(f.src, "checkout", "-q", "main"); }],
    ["checked out", (f) => git(f.src, "checkout", "-q", BRANCH)],
    ["not created", (f) => edit(f, { head: undefined })],
  ]) {
    const f = fixture(t);
    f.run(COMMIT);
    prepare(f);
    const r = f.cli("clean", "7");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`kept.*${why}`));
    assert.ok(branches(f).includes(BRANCH));
    assert.equal(fs.existsSync(recordFile(f)), false);
  }
});

test("a run that failed before the import does not claim an existing branch", (t) => {
  const f = fixture(t);
  f.run("exit 1");
  git(f.src, "branch", BRANCH);
  assert.match(f.cli("clean", "7").stdout, /kept/);
  assert.ok(branches(f).includes(BRANCH));
});

test("clean never follows a record or a link out of the runs directory", (t) => {
  const f = fixture(t);
  const victim = path.join(f.root, "victim");
  fs.mkdirSync(path.join(victim, "repo"), { recursive: true });
  const outside = path.join(f.root, "src-issue-7-AAAAAA");
  fs.mkdirSync(path.join(outside, "repo"), { recursive: true });
  const one = f.run(`${COMMIT}; ln -s '${victim}' link`);
  for (const worktree of [path.join(victim, "repo"), path.join(outside, "repo"), f.runs, path.join(f.runs, "..", "victim", "repo"), path.join(f.runs, "src-issue-70-AAAAAA", "repo"), 5]) {
    edit(f, { worktree });
    const r = f.cli("clean", "7");
    assert.equal(r.status, 1, String(worktree));
    assert.match(r.stderr, /refusing/);
  }
  const link = path.join(f.runs, "src-issue-7-LINKED");
  fs.symlinkSync(victim, link);
  edit(f, { worktree: path.join(link, "repo") });
  assert.match(f.cli("clean", "7").stderr, /refusing/);
  edit(f, { worktree: one.record.worktree, branch: "main" });
  assert.match(f.cli("clean", "7").stderr, /refusing/);
  edit(f, { branch: BRANCH, repoDir: "/elsewhere/src" });
  assert.match(f.cli("clean", "7").stderr, /another repository/);
  edit(f, { repoDir: undefined });
  assert.match(f.cli("clean", "7").stderr, /which repository/);
  edit(f, { repoDir: f.src });
  assert.equal(f.cli("clean", "7").status, 0);
  for (const d of [victim, outside]) assert.ok(fs.existsSync(path.join(d, "repo")), d);
  assert.ok(branches(f).includes("main"));
});

test("clean removes read-only, locked and unreadable files, and prints failures without control characters", (t) => {
  const f = fixture(t);
  const r = f.run("mkdir -p ../ro/in ../no/in; touch ../ro/in/a ../no/in/a ../locked; chmod 500 ../ro/in; chflags uchg ../locked ../no/in/a; chmod 0 ../no/in; chmod +a 'everyone deny delete' ../ro; true");
  assert.equal(r.record.status, "no_changes", r.stderr);
  const c = f.cli("clean", "7");
  assert.equal(c.status, 0, c.stderr);
  assert.equal(fs.existsSync(path.dirname(r.record.worktree)), false);

  const g = fixture(t);
  g.run("printf x > \"$(printf '../a\\033[31m')\"");
  fs.writeFileSync(path.join(g.bin, "find"), "#!/bin/sh\nprintf 'find: a\\033[31m: no\\n' >&2\nexit 1\n", { mode: 0o755 });
  const bad = g.cli("clean", "7");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /could not remove.*find: a/);
  assert.ok(!bad.stderr.includes("\u001b"));
  assert.ok(fs.existsSync(recordFile(g)));
});

test("only whole issue numbers are accepted", (t) => {
  const f = fixture(t);
  for (const cmd of ["run", "clean", "retry"]) for (const n of ["-w", "../x", "7x", undefined]) {
    const r = f.cli(...[cmd, n].filter(Boolean));
    assert.equal(r.status, 1, `${cmd} ${n}`);
    assert.match(r.stderr, /issue number/);
  }
  assert.equal(f.calls(), "");
});

test("a run in progress is neither cleaned nor retried; one whose process is gone is", async (t) => {
  const f = fixture(t);
  f.run(COMMIT);
  const other = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  t.after(() => other.kill("SIGKILL"));
  edit(f, { status: "started", pid: other.pid });
  assert.match(f.cli("list").stdout, /running/);
  assert.match(f.cli("clean", "7").stderr, /still running/);
  assert.match(again(f, COMMIT).stderr, /still running/);
  assert.ok(branches(f).includes(BRANCH));
  const gone = new Promise((res) => other.on("exit", res));
  other.kill("SIGKILL");
  await gone;
  assert.match(f.cli("list").stdout, /interrupted/);
  assert.equal(f.cli("clean", "7").status, 0);
});

test("retry replaces the earlier run", (t) => {
  const f = fixture(t);
  const one = f.run("echo old > old.txt; exit 1");
  assert.equal(one.record.status, "agent_failed");
  const two = again(f, COMMIT);
  assert.equal(two.record && two.record.status, "ready", two.stderr);
  assert.notEqual(two.record.worktree, one.record.worktree);
  assert.equal(fs.existsSync(path.dirname(one.record.worktree)), false);
  assert.equal(git(f.src, "ls-tree", "--name-only", BRANCH), "README.md\nfile.txt");
  assert.match(f.run(COMMIT).stderr, /retry 7/, "run itself still refuses and names the way out");
});

test("a retry that cannot start leaves the earlier run alone", (t) => {
  const f = fixture(t);
  assert.match(again(f, COMMIT).stderr, /no run/);
  f.run(COMMIT, "--pr");
  const before = fs.readFileSync(recordFile(f), "utf8");
  const sha = git(f.src, "rev-parse", BRANCH);
  const same = () => { assert.equal(fs.readFileSync(recordFile(f), "utf8"), before); assert.equal(git(f.src, "rev-parse", BRANCH), sha); };
  assert.match(again(f, COMMIT, "--daily-runs", "1").stderr, /daily run limit/);
  same();
  for (const flag of ["--agent-env", "--pass-env"]) {
    assert.match(again(f, COMMIT, flag, "GH_TOKEN").stderr, /GH_TOKEN is never passed/);
    same();
  }
  assert.match(again(f, COMMIT, "--pr").stderr, /still on origin/);
  same();
  git(f.src, "checkout", "-q", BRANCH);
  assert.match(again(f, COMMIT).stderr, /checked out/);
  same();
  git(f.src, "checkout", "-q", "main");
  git(f.src, "branch", "issue-7-new-title");
  assert.match(f.cli("retry", "7", "--issue-file", f.issue(7, "New title"), "--agent-cmd", COMMIT).stderr, /branch already exists/);
  same();
});
