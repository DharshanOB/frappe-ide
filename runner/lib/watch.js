"use strict";
const fs = require("fs");
const path = require("path");
const { positiveNumber, log } = require("./util");
const { listIssues, issueLabeledBy, trustedUsers } = require("./github");
const { DailyLimitError } = require("./limits");
const { runIssue, runsDirOf } = require("./run");
const { siteTarget, checkRunsDir } = require("./site");

// Issues of this repo that already have a run record.
function finished(opts) {
  const dir = runsDirOf(opts);
  const prefix = path.basename(opts["repo-dir"]) + "-issue-";
  if (!fs.existsSync(dir)) return new Set();
  return new Set(fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && /^\d+\.json$/.test(f.slice(prefix.length))).map((f) => parseInt(f.slice(prefix.length), 10)));
}

async function watch(rawOpts) {
  for (const flag of ["no-sandbox", "allow-keychain", "allow-localhost"]) {
    if (rawOpts[flag]) throw new Error(`watch refuses --${flag}: it runs unattended on text written by other people`);
  }
  const target = siteTarget(rawOpts); // a wrong bench or app stops here, not after an agent has been paid for
  const opts = { ...rawOpts, "repo-dir": fs.realpathSync(path.resolve(rawOpts["repo-dir"] || ".")) };
  if (target) checkRunsDir(target, runsDirOf(opts));
  const label = opts.label || "ai-run";
  const interval = positiveNumber(opts, "interval", 300) * 1000;
  const trusted = trustedUsers(opts);
  log(`watching label "${label}" added by: ${[...trusted].join(", ")}`);
  for (;;) {
    try {
      const seen = finished(opts);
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

module.exports = { watch };
