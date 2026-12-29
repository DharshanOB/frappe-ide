"use strict";
const fs = require("fs");
const path = require("path");
const { sh, positiveNumber, envNames, log, slug } = require("./util");
const { buildProfile, buildEnv, checkPassable, assertAvailable, runUntrusted, CLAUDE_AUTH_VARS, GEMINI_AUTH_VARS } = require("./sandbox");
const { checkTopLevel, findBase, createClone, commitLeftovers, branchSha, importBranch, changedFiles } = require("./workspace");
const { buildPrompt, agentKind, usesAcp, mcpServers, agentCommand, toolRules, acpMeta, acpNote, claudeCost } = require("./agent");
const { runAcp } = require("./acp");
const { runsDirOf, runId, planClean, clean } = require("./records");
const { loadIssue, createDraftPr, commentStatus } = require("./github");
const { reserve, settle } = require("./limits");
const { siteTarget, checkRunsDir, pilotSecrets, testOnSite } = require("./site");

const REVIEW_FIRST = /^\.github(\/|$)/i; // runs in GitHub Actions as soon as it is pushed
const TOOL_CONFIG = /(^|\/)(\.claude(\/|$)|\.zed(\/|$)|\.mcp\.json$|\.vscode\/tasks\.json$)/i; // runs commands when opened locally

function checkIsolation(opts) {
  if (opts["no-sandbox"]) {
    log("WARNING: --no-sandbox: the agent and the verify command run with your full access to files, keys and the Keychain. The issue text is untrusted input.");
    return;
  }
  assertAvailable();
  if (opts["allow-localhost"]) log("WARNING: --allow-localhost: sandboxed code can reach every service on this Mac, including the databases and Redis of your benches.");
  if (opts["allow-keychain"]) {
    log("WARNING: --allow-keychain: sandboxed code can run `security` and read every Keychain item that tool can read, not only Claude's login.");
  } else if (agentKind(opts) === "claude" && !CLAUDE_AUTH_VARS.some((k) => process.env[k])) {
    throw new Error("Claude's login is in the Keychain, which the sandbox blocks. Run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN (or set ANTHROPIC_API_KEY). --allow-keychain also works, but exposes other Keychain items to the agent.");
  } else if (agentKind(opts) === "antigravity" && !GEMINI_AUTH_VARS.some((k) => process.env[k])) {
    throw new Error("Antigravity's Google login is in ~/.gemini, which the sandbox blocks. Set GEMINI_API_KEY or GOOGLE_AI_API_KEY, or pass --no-sandbox.");
  }
}

function checkLimits(opts) {
  return {
    budget: positiveNumber(opts, "budget", 5), dailyRuns: positiveNumber(opts, "daily-runs", 10), dailyBudget: positiveNumber(opts, "daily-budget", 25),
    timeoutMs: positiveNumber(opts, "timeout", 1800) * 1000,
  };
}

let current = null; // marks the run in progress as interrupted
const interruptRun = () => { if (current) current(); };

// `retry` first removes what the earlier run of the issue left, once everything else that could refuse the run has passed.
async function runIssue(n, rawOpts, { retry = false } = {}) {
  const repoDir = fs.realpathSync(path.resolve(rawOpts["repo-dir"] || "."));
  const opts = { ...rawOpts, "repo-dir": repoDir };
  checkTopLevel(repoDir);
  const common = sh("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoDir });
  if (!common.ok) throw new Error("--repo-dir is not a git repo: " + repoDir);
  const { timeoutMs, ...limits } = checkLimits(opts);
  const passEnv = envNames(opts, "pass-env");
  const agentEnv = envNames(opts, "agent-env");
  checkPassable([...passEnv, ...agentEnv]);
  const agentIs = agentKind(opts);
  const servers = mcpServers(opts);
  if (opts.comment && opts["issue-file"]) throw new Error("--comment needs an issue from GitHub, not --issue-file");
  const target = siteTarget(opts);
  if (target) checkRunsDir(target, runsDirOf(opts));
  checkIsolation(opts);

  // Remote URLs can hold tokens, and so does the env file.
  const secretFiles = [path.join(common.out, "config"), ...(opts["env-file"] ? [path.resolve(opts["env-file"])] : [])];

  const issue = loadIssue(n, opts);
  const base = findBase(repoDir, opts.base);
  log(`base: ${base.name} (${base.sha.slice(0, 12)}, ${base.from})`);
  const branch = `issue-${issue.number}-${slug(issue.title)}`;
  const id = runId(repoDir, issue.number);
  const plan = retry ? planRetry(issue.number, branch, opts) : null;
  const replaced = plan && plan.branch === branch;
  if (!replaced && sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoDir }).ok) throw new Error(`branch already exists: ${branch} (retry ${issue.number} replaces an earlier run; delete the branch if it is not from one)`);

  fs.mkdirSync(runsDirOf(opts), { recursive: true });
  const runsDir = fs.realpathSync(runsDirOf(opts));
  const recordFile = path.join(runsDir, id + ".json");
  if (!retry && fs.existsSync(recordFile)) throw new Error(`run already exists: ${recordFile} (use retry ${issue.number})`);
  const reservation = reserve(runsDir, limits);
  if (plan) {
    try { for (const line of await clean(plan, { keepRecord: true })) log(line); } catch (e) { settle(runsDir, reservation, 0); throw e; }
  }

  const logFile = path.join(runsDir, id + ".log");
  const record = { issue: issue.number, title: issue.title, branch, worktree: null, startedAt: new Date().toISOString(), status: "started", pid: process.pid, repoDir, sandbox: !opts["no-sandbox"], log: logFile };
  // Everything directly in the runs dir (record, log, prompt, usage) is out of the sandbox's reach; only runDir is writable.
  const save = () => fs.writeFileSync(recordFile, JSON.stringify(record, null, 2));
  let cost = 0; // nothing spent until the agent starts
  let comment = null;
  const tell = () => { if (opts.comment) comment = commentStatus(record, comment, opts); };
  current = () => {
    current = null;
    record.status = "interrupted";
    record.finishedAt = new Date().toISOString();
    save();
    tell();
  };
  try { // from here on, every failure must reach settle()
    // A new directory per attempt, never reused: a process that survived an earlier attempt still has write access to its own.
    const runDir = fs.mkdtempSync(path.join(runsDir, id + "-"));
    const clone = path.join(runDir, "repo");
    record.worktree = clone;
    save();
    for (const d of ["tmp", "claude"]) fs.mkdirSync(path.join(runDir, d), { recursive: true });
    createClone({ repoDir, clone, branch, baseSha: base.sha });
    tell();
    const isAcp = usesAcp(agentIs);
    const promptFile = path.join(runsDir, id + ".prompt.md");
    const prompt = buildPrompt(issue, repoDir, { hasTooling: servers.length > 0 }) + (isAcp ? acpNote(toolRules(opts)) : "");
    fs.writeFileSync(promptFile, prompt);

    const useKeychain = Boolean(opts["no-sandbox"] || opts["allow-keychain"]);
    const profile = opts["no-sandbox"] ? null : buildProfile({
      runDir, allowKeychain: useKeychain, allowLocalhost: Boolean(opts["allow-localhost"]),
      denyRead: secretFiles,
      pilot: target ? pilotSecrets(target) : null,
    });
    const identity = { name: sh("git", ["config", "user.name"], { cwd: repoDir }).out, email: sh("git", ["config", "user.email"], { cwd: repoDir }).out };
    const envFor = ({ claudeAuth = false, antigravityAuth = false } = {}, names = passEnv) => ({
      ...buildEnv({ runDir, identity, claudeAuth, antigravityAuth, passEnv: names, claudeConfigDir: useKeychain ? null : path.join(runDir, "claude") }),
      ISSUE_NUMBER: String(issue.number), PROMPT_FILE: promptFile,
    });
    const env = envFor();
    const inClone = (cmd, args, extra = {}) => runUntrusted(cmd, args, { profile, cwd: clone, env, timeoutMs: 300000, ...extra });

    log(`running agent for #${issue.number} on ${branch}`);
    const [cmd, args] = agentCommand(prompt, opts);
    cost = null;
    const start = (extra) => inClone(cmd, args, { env: envFor({ claudeAuth: agentIs === "claude", antigravityAuth: agentIs === "antigravity" }, [...passEnv, ...agentEnv]), timeoutMs, logFile, ...extra });
    const agent = isAcp ? await runAcp(start, { prompt, cwd: clone, rules: toolRules(opts), meta: acpMeta(opts, agentIs), mcpServers: servers }) : await start();
    if (agentIs === "claude") cost = claudeCost(agent.out);
    record.agent = { ok: agent.ok, code: agent.code, ...(agent.error ? { error: agent.error } : {}), ...(agent.timedOut ? { timedOut: true } : {}), ...(agent.permissions ? { permissions: agent.permissions } : {}) };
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
    if (sha !== base.sha) {
      try {
        if (!sha) throw new Error("the run branch is gone from the clone");
        record.commits = await importBranch({ inClone, repoDir, runDir, branch, baseSha: base.sha, sha, issueNumber: issue.number });
        record.head = sha; // the runner made this branch: clean may delete it while it is still here
        save();
        files = changedFiles(repoDir, base.sha, sha);
      } catch (e) { importError = e.message; }
    }
    // After the import, so the site gets exactly the commit that would be pushed. Skipped when it would not be pushed anyway.
    if (target && record.commits > 0 && agent.ok && !importError && !(record.verify && !record.verify.ok)) {
      record.site = await testOnSite({ target, repoDir, denyRead: secretFiles, branch, sha, issueNumber: issue.number, runsDir, id, passEnv });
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
    if (record.status === "ready" && opts.pr) publish(record, { branch, base: base.name, issue, toolConfigFiles }, opts);
  } catch (e) {
    record.status = "error";
    record.error = e.message;
    throw e;
  } finally {
    record.finishedAt = new Date().toISOString();
    current = null;
    try { settle(runsDir, reservation, cost); } finally { save(); if (comment || record.status !== "error") tell(); }
  }
  log(`#${issue.number}: ${record.status}`);
  return record;
}

// Everything that would make the new run fail later is checked while the old one is still there.
function planRetry(n, branch, opts) {
  const plan = planClean(n, opts);
  if (plan.branch && plan.keep) throw new Error(`cannot retry: branch ${plan.branch} would be lost, and ${plan.keep}. Rename or delete it first.`);
  if (opts.pr) {
    const r = sh("git", ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], { cwd: opts["repo-dir"] });
    if (r.ok) throw new Error(`cannot retry with --pr: ${branch} is still on origin. Close its pull request and delete the branch there first.`);
    if (r.code !== 2) throw new Error(`cannot check origin for ${branch}: ${r.err}`);
  }
  return plan;
}

function publish(record, what, opts) {
  const ref = `refs/heads/${what.branch}`;
  const p = sh("git", ["push", "--no-recurse-submodules", "-u", "origin", `${ref}:${ref}`], { cwd: opts["repo-dir"] });
  if (!p.ok) {
    record.status = "push_failed";
    record.error = p.err;
    log(`could not push ${what.branch}; git's message is in the record under "error". If git's saved GitHub login is not the one gh uses, run this in ${opts["repo-dir"]}:\n  git config credential.helper ""\n  git config --add credential.helper '!gh auth git-credential'`);
    return;
  }
  const pr = createDraftPr(what, opts);
  record.status = pr.ok ? "pr_opened" : "pr_failed";
  record.pr = pr.ok ? pr.out : pr.err;
}

module.exports = { runIssue, interruptRun, checkLimits };
