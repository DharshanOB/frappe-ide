"use strict";
const fs = require("fs");
const path = require("path");
const { sh, positiveNumber, log, slug } = require("./util");
const { buildProfile, buildEnv, assertAvailable, runUntrusted, CLAUDE_AUTH_VARS } = require("./sandbox");
const { createClone, commitLeftovers, branchSha, importBranch, changedFiles } = require("./workspace");
const { buildPrompt, agentCommand, claudeCost } = require("./agent");
const { loadIssue, createDraftPr } = require("./github");
const { reserve, settle } = require("./limits");
const { siteTarget, pilotSecrets, testOnSite } = require("./site");

const runsDirOf = (opts) => path.resolve(opts["runs-dir"] || path.join(path.resolve(opts["repo-dir"] || "."), "..", ".frappe-runs"));

const REVIEW_FIRST = /^\.github(\/|$)/i; // runs in GitHub Actions as soon as it is pushed
const TOOL_CONFIG = /(^|\/)(\.claude(\/|$)|\.mcp\.json$|\.vscode\/tasks\.json$)/i; // runs commands when opened locally

function checkIsolation(opts) {
  if (opts["no-sandbox"]) {
    log("WARNING: --no-sandbox: the agent and the verify command run with your full access to files, keys and the Keychain. The issue text is untrusted input.");
    return;
  }
  assertAvailable();
  if (opts["allow-localhost"]) log("WARNING: --allow-localhost: sandboxed code can reach every service on this Mac, including the databases and Redis of your benches.");
  if (opts["allow-keychain"]) {
    log("WARNING: --allow-keychain: sandboxed code can run `security` and read every Keychain item that tool can read, not only Claude's login.");
  } else if (!opts["agent-cmd"] && !CLAUDE_AUTH_VARS.some((k) => process.env[k])) {
    throw new Error("Claude's login is in the Keychain, which the sandbox blocks. Run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN (or set ANTHROPIC_API_KEY). --allow-keychain also works, but exposes other Keychain items to the agent.");
  }
}

async function runIssue(n, rawOpts) {
  const repoDir = fs.realpathSync(path.resolve(rawOpts["repo-dir"] || "."));
  const opts = { ...rawOpts, "repo-dir": repoDir };
  const common = sh("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoDir });
  if (!common.ok) throw new Error("--repo-dir is not a git repo: " + repoDir);
  const budget = positiveNumber(opts, "budget", 5);
  const limits = { budget, dailyRuns: positiveNumber(opts, "daily-runs", 10), dailyBudget: positiveNumber(opts, "daily-budget", 25) };
  const timeoutMs = positiveNumber(opts, "timeout", 1800) * 1000;
  const passEnv = opts["pass-env"] ? String(opts["pass-env"]).split(",").map((s) => s.trim()) : [];
  const target = siteTarget(opts);
  checkIsolation(opts);

  const issue = loadIssue(n, opts);
  const base = opts.base || "main";
  const branch = `issue-${issue.number}-${slug(issue.title)}`;
  const id = `${path.basename(repoDir)}-issue-${issue.number}`;
  const baseSha = sh("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: repoDir });
  if (!baseSha.ok) throw new Error(`base ${base} not found: ${baseSha.err}`);
  if (sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoDir }).ok) throw new Error(`branch already exists: ${branch} (delete it to retry)`);

  fs.mkdirSync(runsDirOf(opts), { recursive: true });
  const runsDir = fs.realpathSync(runsDirOf(opts));
  const recordFile = path.join(runsDir, id + ".json");
  if (fs.existsSync(recordFile)) throw new Error(`run already exists: ${recordFile} (delete it to retry)`);
  const reservation = reserve(runsDir, limits);

  const logFile = path.join(runsDir, id + ".log");
  const record = { issue: issue.number, title: issue.title, branch, worktree: null, startedAt: new Date().toISOString(), status: "started", sandbox: !opts["no-sandbox"], log: logFile };
  // Everything directly in the runs dir (record, log, prompt, usage) is out of the sandbox's reach; only runDir is writable.
  const save = () => fs.writeFileSync(recordFile, JSON.stringify(record, null, 2));
  let cost = 0; // nothing spent until the agent starts
  try { // from here on, every failure must reach settle()
    // A new directory per attempt, never reused: a process that survived an earlier attempt still has write access to its own.
    const runDir = fs.mkdtempSync(path.join(runsDir, id + "-"));
    const clone = path.join(runDir, "repo");
    record.worktree = clone;
    save();
    for (const d of ["tmp", "claude"]) fs.mkdirSync(path.join(runDir, d), { recursive: true });
    createClone({ repoDir, clone, branch, baseSha: baseSha.out });
    const promptFile = path.join(runsDir, id + ".prompt.md");
    const prompt = buildPrompt(issue, repoDir);
    fs.writeFileSync(promptFile, prompt);

    const secrets = target ? pilotSecrets(target) : null;
    const useKeychain = Boolean(opts["no-sandbox"] || opts["allow-keychain"]);
    const profile = opts["no-sandbox"] ? null : buildProfile({
      runDir, allowKeychain: useKeychain, allowLocalhost: Boolean(opts["allow-localhost"]),
      denyRead: [path.join(common.out, "config"), ...(secrets ? secrets.denyRead : [])], // remote URLs can hold tokens
      allowRead: secrets ? secrets.allowRead : [],
    });
    const identity = { name: sh("git", ["config", "user.name"], { cwd: repoDir }).out, email: sh("git", ["config", "user.email"], { cwd: repoDir }).out };
    const envFor = (claudeAuth) => ({
      ...buildEnv({ runDir, identity, claudeAuth, passEnv, claudeConfigDir: useKeychain ? null : path.join(runDir, "claude") }),
      ISSUE_NUMBER: String(issue.number), PROMPT_FILE: promptFile,
    });
    const env = envFor(false);
    const inClone = (cmd, args, extra = {}) => runUntrusted(cmd, args, { profile, cwd: clone, env, timeoutMs: 300000, ...extra });

    log(`running agent for #${issue.number} on ${branch}`);
    const [cmd, args] = agentCommand(prompt, opts);
    cost = null;
    const agent = await inClone(cmd, args, { env: envFor(!opts["agent-cmd"]), timeoutMs, logFile });
    if (!opts["agent-cmd"]) cost = claudeCost(agent.out);
    record.agent = { ok: agent.ok, code: agent.code, ...(agent.error ? { error: agent.error } : {}), ...(agent.timedOut ? { timedOut: true } : {}) };
    record.costUsd = cost;

    const leftover = await commitLeftovers(inClone, branch, `${issue.title}\n\nFixes #${issue.number}\n\nAutomated run by frappe-runner.`);
    if (leftover) { record.leftover = leftover; log(leftover); }
    const sha = await branchSha(inClone, branch);
    if (opts.verify) {
      const v = await inClone("sh", ["-c", opts.verify], { timeoutMs: 1800000 });
      record.verify = { ok: v.ok, output: (v.out + "\n" + v.err).slice(-4000) };
    }

    record.commits = 0;
    let importError = null;
    let files = [];
    if (sha !== baseSha.out) {
      try {
        if (!sha) throw new Error("the run branch is gone from the clone");
        record.commits = await importBranch({ inClone, repoDir, runDir, branch, baseSha: baseSha.out, sha, issueNumber: issue.number });
        files = changedFiles(repoDir, baseSha.out, sha);
      } catch (e) { importError = e.message; }
    }
    // After the import, so the site gets exactly the commit that would be pushed. Skipped when it would not be pushed anyway.
    if (target && record.commits > 0 && agent.ok && !importError && !(record.verify && !record.verify.ok)) {
      record.site = await testOnSite({ target, repoDir, gitConfig: path.join(common.out, "config"), branch, sha, issueNumber: issue.number, runsDir, id, passEnv });
    }
    const reviewFiles = files.filter((f) => REVIEW_FIRST.test(f));
    const toolConfigFiles = files.filter((f) => TOOL_CONFIG.test(f));
    if (reviewFiles.length) record.reviewFiles = reviewFiles;
    if (toolConfigFiles.length) record.toolConfigFiles = toolConfigFiles;
    if (!agent.ok) record.status = "agent_failed";
    else if (importError) record.status = "import_failed";
    else if (record.commits === 0) record.status = "no_changes";
    else if (opts.verify && !record.verify.ok) record.status = "verify_failed";
    else if (record.site && !record.site.ok) record.status = "site_failed";
    else if (reviewFiles.length) {
      record.status = "needs_review";
      log(`not pushing ${branch}: it changes ${reviewFiles.join(", ")}`);
    } else record.status = "ready";
    if (importError) record.error = importError;
    if (record.status === "ready" && opts.pr) publish(record, { branch, base, issue, toolConfigFiles }, opts);
  } catch (e) {
    record.status = "error";
    record.error = e.message;
    throw e;
  } finally {
    record.finishedAt = new Date().toISOString();
    try { settle(runsDir, reservation, cost); } finally { save(); }
  }
  log(`#${issue.number}: ${record.status}`);
  return record;
}

function publish(record, what, opts) {
  const ref = `refs/heads/${what.branch}`;
  const p = sh("git", ["push", "--no-recurse-submodules", "-u", "origin", `${ref}:${ref}`], { cwd: opts["repo-dir"] });
  if (!p.ok) { record.status = "push_failed"; record.error = p.err; return; }
  const pr = createDraftPr(what, opts);
  record.status = pr.ok ? "pr_opened" : "pr_failed";
  record.pr = pr.ok ? pr.out : pr.err;
}

module.exports = { runIssue, runsDirOf };
