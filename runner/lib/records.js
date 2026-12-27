// Run records in the runs dir: listing them, and removing what a run left behind.
//
// Removal is limited to what a record can prove. A directory must be a real one directly in the runs dir, named as a run of
// this issue. A branch must still be at the commit the runner imported, so a branch with other work on it is kept.
"use strict";
const fs = require("fs");
const path = require("path");
const { sh } = require("./util");
const { removeUntrustedDir } = require("./sandbox");
const { deleteBranch } = require("./workspace");

const runsDirOf = (opts) => path.resolve(opts["runs-dir"] || path.join(path.resolve(opts["repo-dir"] || "."), "..", ".frappe-runs"));
const runId = (repoDir, n) => `${path.basename(repoDir)}-issue-${n}`;

// Issues of this repo that have a run record.
function runNumbers(opts) {
  const dir = runsDirOf(opts);
  const prefix = runId(opts["repo-dir"], "");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && /^\d+\.json$/.test(f.slice(prefix.length))).map((f) => parseInt(f.slice(prefix.length), 10)).sort((a, b) => a - b);
}

function readRecord(opts, n) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(runsDirOf(opts), runId(opts["repo-dir"], n) + ".json"), "utf8"));
    return r && typeof r === "object" ? r : null;
  } catch { return null; }
}

// A reused pid can make a dead run look alive only if it belongs to another node process; then clean refuses, which is safe.
function isRunning(record) {
  if (record.status !== "started" || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  return path.basename(sh("/bin/ps", ["-o", "comm=", "-p", String(record.pid)]).out) === path.basename(process.execPath);
}

const plain = (s) => String(s === undefined || s === null ? "" : s).replace(/[\p{C}\s]+/gu, " ").trim(); // titles are other people's text

function listRuns(opts) {
  const rows = runNumbers(opts).map((n) => {
    const r = readRecord(opts, n);
    if (!r) return [`#${n}`, "unreadable"];
    const status = r.status === "started" ? (isRunning(r) ? "running" : "interrupted") : r.status;
    return [`#${n}`, status, String(r.startedAt || "").slice(0, 16), Number.isFinite(r.costUsd) ? `$${r.costUsd.toFixed(2)}` : "-", r.title, r.status === "pr_opened" ? r.pr : r.branch].map(plain);
  });
  if (!rows.length) return "no runs";
  const width = rows.reduce((w, row) => row.map((c, i) => Math.max(w[i] || 0, c.length)), []);
  return rows.map((row) => row.map((c, i) => c.padEnd(width[i] || 0)).join("  ").trimEnd()).join("\n");
}

// Works out what may be removed. Throws, before anything is touched, when the record does not add up.
function planClean(n, opts) {
  const repoDir = opts["repo-dir"];
  const id = runId(repoDir, n);
  const at = path.join(runsDirOf(opts), id + ".json");
  if (!fs.existsSync(at)) throw new Error(`no run of issue #${n} in ${runsDirOf(opts)}`);
  const record = readRecord(opts, n);
  if (!record) throw new Error(`cannot read ${at}`);
  if (record.repoDir !== undefined && record.repoDir !== repoDir) throw new Error(`${at} belongs to another repository: ${plain(record.repoDir)}`);
  if (isRunning(record)) throw new Error(`the run of issue #${n} is still running (process ${record.pid})`);

  const runsDir = fs.realpathSync(runsDirOf(opts));
  const suffix = (name, middle) => name.startsWith(id + middle) && /^[A-Za-z0-9]{6}$/.test(name.slice((id + middle).length)); // mkdtemp's
  const dirs = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && suffix(e.name, "-site-")).map((e) => path.join(runsDir, e.name));
  if (record.worktree !== undefined && record.worktree !== null) {
    const dir = path.dirname(String(record.worktree));
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (path.dirname(dir) !== runsDir || !suffix(path.basename(dir), "-") || (stat && !stat.isDirectory())) throw new Error(`refusing to clean: ${plain(record.worktree)} is not a run directory of issue #${n}`);
    if (stat) dirs.push(dir);
  }

  const { branch } = record;
  if (typeof branch !== "string" || !branch.startsWith(`issue-${n}-`) || !/^[a-z0-9-]+$/.test(branch)) throw new Error(`refusing to clean: ${plain(branch)} is not a branch name of issue #${n}`);
  const now = sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoDir });
  let keep = null;
  if (now.ok) {
    const trees = sh("git", ["worktree", "list", "--porcelain"], { cwd: repoDir });
    if (!record.head) keep = "it was not created by this run";
    else if (now.out !== record.head) keep = "it has changed since the run";
    else if (!trees.ok || trees.out.split("\n").includes(`branch refs/heads/${branch}`)) keep = "it is checked out";
  }
  return { id, runsDir, repoDir, dirs, branch: now.ok ? branch : null, sha: now.out, keep };
}

// Removes what the plan lists, the record last, so a failure can be repeated. `keepRecord` is for retry, which overwrites it.
async function clean({ id, runsDir, repoDir, dirs, branch, sha, keep }, { keepRecord = false } = {}) {
  const done = [];
  for (const dir of dirs) {
    await removeUntrustedDir(dir);
    fs.rmSync(dir + ".bundle", { force: true });
    done.push(`removed ${dir}`);
  }
  if (branch && keep) done.push(`kept branch ${branch}: ${keep}`);
  else if (branch) { deleteBranch(repoDir, branch, sha); done.push(`removed branch ${branch} (was ${sha})`); }
  for (const ext of [".log", ".prompt.md", ".site.log", ...(keepRecord ? [] : [".json"])]) fs.rmSync(path.join(runsDir, id + ext), { force: true });
  if (!keepRecord) done.push(`removed the record and logs of ${id}`);
  return done;
}

module.exports = { runsDirOf, runId, runNumbers, listRuns, planClean, clean };
