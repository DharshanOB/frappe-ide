#!/usr/bin/env node
// Frappe issue runner: turn a GitHub issue into a branch (and optionally a draft PR) using a coding agent.
// Zero dependencies. Needs: macOS, git, gh (for GitHub), and an agent CLI (default: Claude Code `claude -p`).
//
// The agent and the verify command are untrusted: they run in an isolated clone under sandbox-exec with
// credentials removed (lib/sandbox.js). Only the run branch comes back, as a git bundle (lib/workspace.js).
// The runner pushes and opens a DRAFT PR only with --pr, and only if verify passes. A human reviews and merges.
"use strict";
const { parseArgs } = require("./lib/util");
const { killAll } = require("./lib/sandbox");
const { runIssue } = require("./lib/run");
const { watch } = require("./lib/watch");

const USAGE = `usage:
  frappe-runner run <issue#> --repo-dir <path> [--repo o/n] [--base main] [--pr] [--verify cmd] [--agent-cmd cmd]
  frappe-runner watch --repo-dir <path> [--label ai-run] [--trusted user1,user2] [--interval 300] [--once]
limits:  [--budget 5] [--timeout 1800] [--daily-runs 10] [--daily-budget 25]
sandbox: [--pass-env NAME,NAME] [--allow-localhost] [--allow-keychain] [--no-sandbox]   (the last three are refused by watch)`;

// Sandboxed commands have their own session, so Ctrl-C does not reach them by itself.
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => { killAll(); process.exit(code); });

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  try {
    if (opts.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new Error("--repo must be owner/name");
    if (cmd === "run") {
      const n = opts._[1] || (opts["issue-file"] ? 0 : null);
      if (n === null) throw new Error("usage: frappe-runner run <issue#> --repo-dir <path>");
      console.log(JSON.stringify(await runIssue(n, opts), null, 2));
    } else if (cmd === "watch") await watch(opts);
    else console.log(USAGE);
  } catch (e) { console.error("error: " + e.message); process.exit(1); }
})();
