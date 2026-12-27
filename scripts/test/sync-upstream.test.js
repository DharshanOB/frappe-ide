"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "..", "sync-upstream.sh");
const ENV = {
  PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
  assert.strictEqual(r.status, 0, `git ${args.join(" ")}\n${r.stderr}`);
  return r.stdout.trim();
}

function commit(cwd, file, text, message = `edit ${file}`) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

// upstream (a work repo), origin (bare) and a fork laid out like ours: `main` mirrors upstream,
// `dev` has our commit, and the main checkout is on `dev`.
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sync-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const upstream = path.join(dir, "upstream"), origin = path.join(dir, "origin.git"), fork = path.join(dir, "my fork");
  git(dir, "init", "-q", "-b", "main", upstream);
  commit(upstream, "shared.txt", "one\n");
  git(dir, "clone", "-q", "--bare", upstream, origin);
  git(dir, "clone", "-q", origin, fork);
  git(fork, "remote", "add", "upstream", upstream);
  git(fork, "checkout", "-q", "-b", "dev");
  commit(fork, "ours.txt", "ours\n");
  return { dir, upstream, origin, fork };
}

const sync = (...args) => spawnSync("bash", [SCRIPT, ...args], { env: ENV, encoding: "utf8" });
const refs = (repo) => git(repo, "for-each-ref", "--format=%(refname) %(objectname)");
const rev = (repo, name) => git(repo, "rev-parse", name);

test("forwards main, merges it into dev and pushes nothing", (t) => {
  const { upstream, origin, fork } = setup(t);
  const tip = commit(upstream, "new.txt", "new\n");
  const [originBefore, upstreamBefore, dev] = [refs(origin), refs(upstream), rev(fork, "dev")];
  const r = sync(fork);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(rev(fork, "main"), tip);
  assert.strictEqual(rev(fork, "dev^1"), dev);
  assert.strictEqual(rev(fork, "dev^2"), tip);
  assert.ok(fs.existsSync(path.join(fork, "new.txt")) && fs.existsSync(path.join(fork, "ours.txt")));
  assert.strictEqual(git(fork, "status", "--porcelain"), "");
  assert.strictEqual(refs(origin), originBefore);
  assert.strictEqual(refs(upstream), upstreamBefore);

  const after = refs(fork);
  assert.strictEqual(sync(fork).status, 0);
  assert.strictEqual(refs(fork), after, "a second run changes nothing");
});

test("works when main and dev are checked out in other worktrees", (t) => {
  const { dir, upstream, fork } = setup(t);
  const mainTree = path.join(dir, "main tree"), feature = path.join(dir, "feature tree");
  git(fork, "worktree", "add", "-q", mainTree, "main");
  git(fork, "worktree", "add", "-q", "-b", "feat", feature, "dev");
  const tip = commit(upstream, "new.txt", "new\n");
  const feat = rev(fork, "feat");
  const r = sync(feature);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(rev(mainTree, "HEAD"), tip);
  assert.strictEqual(git(mainTree, "status", "--porcelain"), "");
  assert.ok(fs.existsSync(path.join(mainTree, "new.txt")) && fs.existsSync(path.join(fork, "new.txt")));
  assert.strictEqual(rev(fork, "feat"), feat);
});

test("a user's merge.ff=only does not break the merge", (t) => {
  const { upstream, fork } = setup(t);
  git(fork, "config", "merge.ff", "only");
  const tip = commit(upstream, "new.txt", "new\n");
  assert.strictEqual(sync(fork).status, 0);
  assert.strictEqual(rev(fork, "dev^2"), tip);
});

function refusesUnchanged(t, prepare, message) {
  const repos = setup(t);
  commit(repos.upstream, "shared.txt", "two\n");
  const target = prepare(repos) || repos.fork;
  const local = () => git(repos.fork, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
  const before = local(), status = git(repos.fork, "status", "--porcelain");
  const r = sync(target);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, message);
  assert.strictEqual(local(), before);
  assert.strictEqual(git(repos.fork, "status", "--porcelain"), status);
}

test("refuses when main has commits that upstream lacks", (t) => refusesUnchanged(t, ({ fork }) => {
  git(fork, "checkout", "-q", "main");
  commit(fork, "stray.txt", "stray\n");
  git(fork, "checkout", "-q", "dev");
}, /main has commits/));

test("refuses when the dev checkout has uncommitted changes", (t) => refusesUnchanged(t, ({ fork }) => {
  fs.writeFileSync(path.join(fork, "ours.txt"), "edited\n");
}, /uncommitted changes/));

test("refuses when a checked-out main has uncommitted changes", (t) => refusesUnchanged(t, ({ dir, fork }) => {
  const tree = path.join(dir, "main-tree");
  git(fork, "worktree", "add", "-q", tree, "main");
  fs.writeFileSync(path.join(tree, "shared.txt"), "edited\n");
}, /uncommitted changes/));

test("refuses when dev is not checked out", (t) => refusesUnchanged(t, ({ fork }) => {
  git(fork, "checkout", "-q", "--detach");
}, /dev is not checked out/));

test("refuses without an upstream remote", (t) => refusesUnchanged(t, ({ fork }) => {
  git(fork, "remote", "remove", "upstream");
}, /upstream/));

test("refuses a folder that is not a repository", (t) => refusesUnchanged(t, ({ dir }) => dir, /not a git repository/));

test("a conflict is left for the user, and an unfinished merge blocks the next run", (t) => {
  const { upstream, origin, fork } = setup(t);
  commit(fork, "shared.txt", "ours\n");
  const tip = commit(upstream, "shared.txt", "theirs\n");
  const [dev, originBefore] = [rev(fork, "dev"), refs(origin)];
  const r = sync(fork);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /shared\.txt/);
  assert.match(r.stderr, /merge --abort/);
  assert.strictEqual(rev(fork, "main"), tip);
  assert.strictEqual(rev(fork, "dev"), dev);
  assert.strictEqual(refs(origin), originBefore);

  assert.notStrictEqual(sync(fork).status, 0);
  git(fork, "merge", "--abort");
  assert.strictEqual(git(fork, "status", "--porcelain"), "");
});
