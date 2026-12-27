// The isolated clone, and the one path by which commits get from it back into the source repo.
"use strict";
const fs = require("fs");
const path = require("path");
const { sh } = require("./util");

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function git(cwd, args) {
  const r = sh("git", args, { cwd });
  if (!r.ok) throw new Error(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) || ""} failed: ${r.err}`);
  return r.out;
}

// Before the agent runs, so the clone still holds only the source repo's own content.
function createClone({ repoDir, clone, branch, baseSha }) {
  // --no-local makes git copy reachable objects only and ignore alternates; --no-hardlinks states the intent as well.
  git(repoDir, [...NO_HOOKS, "clone", "--quiet", "--no-local", "--no-hardlinks", "--no-checkout", "--template=", repoDir, clone]);
  if (!sh("git", ["cat-file", "-e", `${baseSha}^{commit}`], { cwd: clone }).ok) git(clone, [...NO_HOOKS, "fetch", "--quiet", "--no-tags", repoDir, baseSha]);
  git(clone, [...NO_HOOKS, "checkout", "--quiet", "--no-track", "-B", branch, baseSha]);
  git(clone, ["remote", "remove", "origin"]);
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

// The sandboxed side writes a bundle (plain data) and the source repo fetches one ref from that file, so git
// outside the sandbox never opens the clone or its config. `sha` is what was verified; anything else is refused.
async function importBranch({ inClone, repoDir, runDir, branch, baseSha, sha, id }) {
  const bundle = path.join(runDir, "out.bundle");
  const made = await inClone("git", ["bundle", "create", bundle, `^${baseSha}`, `refs/heads/${branch}`]);
  if (!made.ok) throw new Error("git bundle failed: " + made.err);
  if (!fs.lstatSync(bundle).isFile()) throw new Error("bundle is not a regular file");
  const tmpRef = `refs/frappe-runner/${id}`;
  try {
    git(repoDir, [...NO_HOOKS, "-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", bundle, `+refs/heads/${branch}:${tmpRef}`]);
    if (git(repoDir, ["rev-parse", "--verify", tmpRef]) !== sha) throw new Error("the branch changed after it was verified");
    if (!sh("git", ["merge-base", "--is-ancestor", baseSha, sha], { cwd: repoDir }).ok) throw new Error("the branch no longer descends from its base");
    git(repoDir, [...NO_HOOKS, "update-ref", `refs/heads/${branch}`, sha, "0".repeat(sha.length)]);
  } finally {
    sh("git", [...NO_HOOKS, "update-ref", "-d", tmpRef], { cwd: repoDir });
  }
  return Number(git(repoDir, ["rev-list", "--count", `${baseSha}..${sha}`]));
}

module.exports = { createClone, commitLeftovers, branchSha, importBranch };
