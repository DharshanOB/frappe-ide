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
  for (const flag of ["--no-sandbox", "--allow-keychain"]) {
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
