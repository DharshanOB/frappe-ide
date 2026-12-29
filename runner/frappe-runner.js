#!/usr/bin/env node
// Frappe issue runner: turn a GitHub issue into a branch (and optionally a draft PR) using a coding agent.
// Zero dependencies. Needs: macOS, git, gh (for GitHub), and an agent CLI (default: Claude Code `claude -p`).
//
// The agent and the verify command are untrusted: they run in an isolated clone under sandbox-exec with
// credentials removed (lib/sandbox.js). Only the run branch comes back, as a git bundle (lib/workspace.js).
// The runner pushes and opens a DRAFT PR only with --pr, and only if verify passes. A human reviews and merges.
"use strict";
const fs = require("fs");
const path = require("path");
const { parseArgs } = require("./lib/util");
const { killAll } = require("./lib/sandbox");
const { stopSites, STALE_ACCOUNTS } = require("./lib/site");
const { readEnvFile } = require("./lib/envfile");
const { listRuns, planClean, clean } = require("./lib/records");
const { runIssue, interruptRun } = require("./lib/run");
const { service } = require("./lib/service");
const { watch } = require("./lib/watch");

const USAGE = `usage:
  frappe-runner run <issue#> --repo-dir <path> [--repo o/n] [--base branch] [--pr] [--comment] [--verify cmd]
  frappe-runner retry <issue#> ...                 (same options as run; replaces the earlier run)
  frappe-runner watch --repo-dir <path> [--label ai-run] [--trusted user1,user2] [--interval 300] [--once]   (and the options of run)
  frappe-runner list | clean <issue#>              --repo-dir <path>
  frappe-runner service install [--print] | uninstall | status   --repo-dir <path>   (install takes the options of watch)
agent:   [--agent claude|antigravity|acp] [--acp-cmd cmd] [--agent-cmd cmd] [--tooling path] [--model m] [--max-turns 40] [--tools Read,Bash(git status:*)]
site:    [--pilot-bench harness-<x> --pilot-app <app>]   (install, migrate and test on a throwaway site)
limits:  [--budget 5] [--timeout 1800] [--daily-runs 10] [--daily-budget 25]
sandbox: [--env-file path] [--agent-env NAME,NAME] [--pass-env NAME,NAME] [--allow-localhost] [--allow-keychain] [--no-sandbox]   (the last three are refused by watch)`;

// Sandboxed commands have their own session, so Ctrl-C does not reach them by itself. The first signal still waits for
// a throwaway site to be dropped; a second one does not.
let signalled = false;
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(sig, async () => {
    if (signalled) { if (stopSites()) console.error("[runner] the site was not dropped. " + STALE_ACCOUNTS); killAll(true); process.exit(code); }
    signalled = true;
    const site = stopSites();
    killAll();
    if (site) { console.error("[runner] dropping the throwaway site; press Ctrl-C again to skip"); await site; }
    interruptRun();
    process.exit(code);
  });
}

// A bug must not leave a sandboxed agent running with nobody to stop it.
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.on(event, (e) => {
    try {
      const site = stopSites();
      killAll(true);
      console.error("error: " + ((e && e.stack) || e));
      if (site) console.error("[runner] the site was not dropped. " + STALE_ACCOUNTS);
      interruptRun();
    } finally { process.exit(1); }
  });
}

const inRepo = (opts) => ({ ...opts, "repo-dir": fs.realpathSync(path.resolve(opts["repo-dir"] || ".")) });
function issueNumber(s) {
  if (!/^\d{1,10}$/.test(s || "")) throw new Error("needs an issue number, for example: frappe-runner run 42 --repo-dir <path>");
  return Number(s);
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  try {
    if (opts.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new Error("--repo must be owner/name");
    if (["run", "retry", "watch"].includes(cmd) && opts["env-file"] !== undefined) Object.assign(process.env, readEnvFile(opts["env-file"]));
    if (cmd === "run" || cmd === "retry") {
      const n = opts["issue-file"] && opts._[1] === undefined ? 0 : issueNumber(opts._[1]);
      console.log(JSON.stringify(await runIssue(n, opts, { retry: cmd === "retry" }), null, 2));
    } else if (cmd === "watch") await watch(opts);
    else if (cmd === "list") console.log(listRuns(inRepo(opts)));
    else if (cmd === "clean") console.log((await clean(planClean(issueNumber(opts._[1]), inRepo(opts)))).join("\n"));
    else if (cmd === "service") console.log(service(opts._[1], opts));
    else console.log(USAGE);
  } catch (e) { console.error("error: " + e.message); process.exit(1); }
})();
