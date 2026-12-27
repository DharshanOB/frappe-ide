"use strict";
const fs = require("fs");
const path = require("path");
const { positiveNumber, log } = require("./util");
const { listIssues, issueLabeledBy, trustedUsers } = require("./github");
const { DailyLimitError } = require("./limits");
const { agentKind } = require("./agent");
const { runsDirOf, runNumbers } = require("./records");
const { checkTopLevel } = require("./workspace");
const { runIssue, checkLimits } = require("./run");
const { siteTarget, checkRunsDir } = require("./site");

// Refuses what may not run unattended, and wrong options before an agent has been paid for. Shared with `service install`.
function checkWatch(opts) {
  for (const flag of ["no-sandbox", "allow-keychain", "allow-localhost"]) {
    if (opts[flag]) throw new Error(`watch refuses --${flag}: it runs unattended on text written by other people`);
  }
  agentKind(opts);
  checkLimits(opts);
  const target = siteTarget(opts);
  if (target) checkRunsDir(target, runsDirOf(opts));
  return positiveNumber(opts, "interval", 300) * 1000;
}

async function watch(rawOpts) {
  const opts = { ...rawOpts, "repo-dir": fs.realpathSync(path.resolve(rawOpts["repo-dir"] || ".")) };
  const interval = checkWatch(opts);
  checkTopLevel(opts["repo-dir"]);
  const label = opts.label || "ai-run";
  const trusted = trustedUsers(opts);
  log(`watching label "${label}" added by: ${[...trusted].join(", ")}`);
  for (;;) {
    try {
      const seen = new Set(runNumbers(opts));
      for (const number of listIssues(label, opts)) {
        if (seen.has(number)) continue;
        try {
          const who = issueLabeledBy(number, label, opts);
          if (!who || !trusted.has(who.toLowerCase())) { log(`#${number} skipped: label added by ${who || "unknown"}, who is not trusted`); continue; }
          await runIssue(number, opts);
        } catch (e) {
          log(`#${number} error: ${e.message}`);
          if (e instanceof DailyLimitError) break;
        }
      }
    } catch (e) { log(e.message); }
    if (opts.once) return;
    await new Promise((res) => setTimeout(res, interval));
  }
}

module.exports = { watch, checkWatch };
