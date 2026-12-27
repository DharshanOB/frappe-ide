// The isolated clone, and the one path by which commits get from it back into the source repo.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { sh } = require("./util");

// The user's git config can name filters that run commands on checkout, chosen by the checked-out .gitattributes.
const NO_USER_CONFIG = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function git(cwd, args, env = {}) {
  const r = sh("git", args, { cwd, env: { ...process.env, ...env } });
  if (!r.ok) throw new Error(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) || ""} failed: ${r.err}`);
  return r.out;
}

// Runs, their directory and their records are named after the repository's own folder, so a folder inside it will not do.
function checkTopLevel(repoDir) {
  const r = sh("git", ["rev-parse", "--is-inside-work-tree", "--show-prefix"], { cwd: repoDir });
  const [inside, prefix] = r.out.split("\n");
  if (!r.ok || inside !== "true") throw new Error("--repo-dir is not a git repo with a working tree: " + repoDir);
  if (prefix) throw new Error(`--repo-dir is not the top level of its repository: ${repoDir} (use ${sh("git", ["rev-parse", "--show-toplevel"], { cwd: repoDir }).out})`);
}

// What a run starts from: --base, else the branch origin/HEAD names, else the current branch. `name` is the branch a pull
// request goes to. origin/HEAD is as fresh as the last fetch, and leaves out local commits that were not pushed.
function findBase(repoDir, wanted) {
  const commit = (rev) => sh("git", ["rev-parse", "--verify", `${rev}^{commit}`], { cwd: repoDir });
  const branchOf = (ref, prefix) => {
    const r = sh("git", ["symbolic-ref", "--quiet", ref], { cwd: repoDir });
    return r.ok && r.out.startsWith(prefix) ? r.out.slice(prefix.length) : null;
  };
  if (wanted !== undefined) {
    if (typeof wanted !== "string") throw new Error("--base needs a branch");
    const r = commit(wanted);
    if (!r.ok) throw new Error(`base ${wanted} not found: ${r.err}`);
    return { name: wanted, sha: r.out, from: "--base" };
  }
  for (const [ref, prefix, from] of [["refs/remotes/origin/HEAD", "refs/remotes/origin/", "origin/HEAD"], ["HEAD", "refs/heads/", "the current branch"]]) {
    const name = branchOf(ref, prefix);
    const r = name && commit(prefix + name);
    if (r && r.ok) return { name, sha: r.out, from };
  }
  throw new Error("no base: there is no usable origin/HEAD and no current branch; pass --base <branch>");
}

// Git runs here outside the sandbox. That is safe only because the run dir is new and no sandboxed process has ever
// been allowed to write in it: a leftover process from an earlier run can write only in that run's own directory.
function createClone({ repoDir, clone, branch, baseSha }) {
  // --no-local makes git copy reachable objects only and ignore alternates; --no-hardlinks states the intent as well.
  git(repoDir, [...NO_HOOKS, "clone", "--quiet", "--no-local", "--no-hardlinks", "--no-checkout", "--template=", repoDir, clone], NO_USER_CONFIG);
  if (!sh("git", ["cat-file", "-e", `${baseSha}^{commit}`], { cwd: clone }).ok) git(clone, [...NO_HOOKS, "fetch", "--quiet", "--no-tags", repoDir, baseSha], NO_USER_CONFIG);
  git(clone, [...NO_HOOKS, "checkout", "--quiet", "--no-track", "-B", branch, baseSha], NO_USER_CONFIG);
  git(clone, ["remote", "remove", "origin"], NO_USER_CONFIG);
  fs.rmSync(path.join(clone, ".git", "FETCH_HEAD"), { force: true });
}

// `inClone(cmd, args)` runs a command in the clone, inside the sandbox. Returns an error message or null.
async function commitLeftovers(inClone, branch, message) {
  const g = (...args) => inClone("git", [...NO_HOOKS, ...args]);
  const status = await g("status", "--porcelain");
  if (status.ok && !status.out) return null;
  if ((await g("symbolic-ref", "--short", "HEAD")).out !== branch) return "uncommitted changes left in the clone: it is not on " + branch;
  await g("add", "-A");
  const c = await g("commit", "-m", message);
  return c.ok ? null : "could not commit leftover changes: " + (c.err || c.out).slice(-500);
}

async function branchSha(inClone, branch) {
  const r = await inClone("git", ["rev-parse", "--verify", `refs/heads/${branch}`]);
  return r.ok && SHA.test(r.out) ? r.out : null;
}

const MAX_BUNDLE = 1024 * 1024 * 1024;
const BUNDLE_HEADER = /^# v[23] git bundle\n/;

// Copies the bundle to a path only the runner can write. The source may be swapped at any moment, so everything is
// checked and read through one descriptor: no symlink, no FIFO, and nothing git would take for something else.
function copyBundle(from, to, maxBytes = MAX_BUNDLE) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const src = fs.openSync(from, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fs.fstatSync(src).isFile()) throw new Error("bundle is not a regular file");
    const buf = Buffer.alloc(1024 * 1024);
    let n = fs.readSync(src, buf, 0, buf.length, 0);
    if (!BUNDLE_HEADER.test(buf.toString("latin1", 0, Math.min(n, 32)))) throw new Error("not a git bundle");
    const dst = fs.openSync(to, "wx", 0o600);
    let total = 0;
    try {
      while (n > 0) {
        total += n;
        if (total > maxBytes) throw new Error(`bundle is too large (limit ${maxBytes} bytes)`);
        fs.writeFileSync(dst, buf.subarray(0, n));
        n = fs.readSync(src, buf, 0, buf.length, total);
      }
    } catch (e) { fs.rmSync(to, { force: true }); throw e; } finally { fs.closeSync(dst); }
  } finally { fs.closeSync(src); }
}

// The sandboxed side writes a bundle (plain data) and the source repo fetches one ref from a copy of it, so git
// outside the sandbox never opens the clone or its config. `sha` is what was verified; anything else is refused.
async function importBranch({ inClone, repoDir, runDir, branch, baseSha, sha, issueNumber }) {
  const out = path.join(runDir, "out.bundle");
  const bundle = runDir + ".bundle"; // next to the run dir, where the sandbox cannot write
  const made = await inClone("git", ["bundle", "create", out, `^${baseSha}`, `refs/heads/${branch}`]);
  if (!made.ok) throw new Error("git bundle failed: " + made.err);
  const tmpRef = `refs/frappe-runner/issue-${issueNumber}-${crypto.randomBytes(6).toString("hex")}`;
  copyBundle(out, bundle);
  try {
    git(repoDir, [...NO_HOOKS, "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", bundle, `+refs/heads/${branch}:${tmpRef}`]);
    if (git(repoDir, ["rev-parse", "--verify", tmpRef]) !== sha) throw new Error("the branch changed after it was verified");
    if (!sh("git", ["merge-base", "--is-ancestor", baseSha, sha], { cwd: repoDir }).ok) throw new Error("the branch no longer descends from its base");
    git(repoDir, [...NO_HOOKS, "update-ref", `refs/heads/${branch}`, sha, "0".repeat(sha.length)]);
  } finally {
    sh("git", [...NO_HOOKS, "update-ref", "-d", tmpRef], { cwd: repoDir });
    fs.rmSync(bundle, { force: true });
  }
  return Number(git(repoDir, ["rev-list", "--count", `${baseSha}..${sha}`]));
}

// Deletes the branch only if it is still at `sha`.
function deleteBranch(repoDir, branch, sha) {
  git(repoDir, [...NO_HOOKS, "update-ref", "-d", `refs/heads/${branch}`, sha]);
}

// Every path touched by any commit of the run, so a file added and removed again still shows.
function changedFiles(repoDir, baseSha, sha) {
  const r = sh("git", ["-c", "log.showSignature=false", "log", "--format=", "--name-only", "-z", "--no-renames", "-m", `${baseSha}..${sha}`], { cwd: repoDir });
  if (!r.ok) throw new Error("git log failed: " + r.err);
  return [...new Set(r.out.split("\0").map((p) => p.replace(/^\n+/, "")).filter(Boolean))].sort();
}

module.exports = { checkTopLevel, findBase, copyBundle, changedFiles, createClone, commitLeftovers, branchSha, importBranch, deleteBranch };
