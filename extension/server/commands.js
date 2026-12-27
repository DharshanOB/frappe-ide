// The allowlisted bench commands, shared by the frappe_bench tool and scripts/frappe.
"use strict";
const path = require("path");
const { pilotBenchFor, checkName, checkSiteInside, isBenchWritable, isPilotTarget, notWritable } = require("./pilot");
const context = require("./context");

const BENCH_ALLOW = {
  "version": ["version"],
  "list-apps": ["list-apps"],
  "migrate": ["--site", "{site}", "migrate"],
  "clear-cache": ["--site", "{site}", "clear-cache"],
  "build": ["build"],
  "run-tests": ["--site", "{site}", "run-tests"],
};
const BENCH_MUTATING = ["migrate", "clear-cache", "build", "run-tests"];

// The only extra flags accepted per command; true = the flag takes a value. Others can write files anywhere.
const values = (...names) => Object.fromEntries(names.map((n) => [n, true]));
const switches = (...names) => Object.fromEntries(names.map((n) => [n, false]));
const BENCH_FLAGS = {
  "migrate": switches("--skip-failing", "--skip-search-index"),
  "build": { ...values("--app", "--apps"), ...switches("--force", "--production") },
  "run-tests": { ...values("--app", "--module", "--doctype", "--module-def", "--test", "--case", "--test-category"), ...switches("--failfast", "--skip-before-tests") },
};
const FLAG_VALUE = /^[A-Za-z0-9_][A-Za-z0-9._,-]*$/;

function checkExtraArgs(command, extra) {
  const flags = BENCH_FLAGS[command] || {};
  const reject = (x) => { throw new Error(`Unsafe extra_args for ${command}: ${JSON.stringify(x)}`); };
  // Pilot treats `drop-site` anywhere in a frappe call as a request to drop.
  const checkValue = (v) => (typeof v === "string" && FLAG_VALUE.test(v) && v !== "drop-site") || reject(v);
  if (!Array.isArray(extra)) reject(extra);
  for (let i = 0; i < extra.length; i++) {
    if (typeof extra[i] !== "string") reject(extra[i]);
    const [flag, ...inline] = extra[i].split("=");
    if (!Object.hasOwn(flags, flag) || (inline.length && !flags[flag])) reject(extra[i]);
    if (flags[flag]) checkValue(inline.length ? inline.join("=") : extra[++i]);
  }
  return extra;
}

// The command to run for a `frappe_bench` call: Pilot for Pilot benches, else bench.
function benchInvocation(bench, command, args, site) {
  const pilot = pilotBenchFor(bench);
  const writable = isBenchWritable(bench) && (!pilot || isPilotTarget(pilot, bench));
  if (BENCH_MUTATING.includes(command) && !writable) throw notWritable(pilot ? pilot.name : path.basename(bench));
  if (site) checkSiteInside(bench, site);
  if (!pilot) return { cmd: "bench", args };
  checkName(pilot.name, "bench");
  if (command === "list-apps") {
    return { cmd: pilot.exe, args: ["-b", pilot.name, ...(site ? ["frappe", "--site", site, ...args] : args)] };
  }
  return { cmd: pilot.exe, args: ["-b", pilot.name, "frappe", ...args] };
}

// The options that choose which tests run; without one, the context's app does.
const TEST_SCOPE = ["--app", "--module", "--doctype", "--module-def"];

// Validate a call, fill it from the project context, and return what to run and where.
function planBench(a) {
  // The type first: ["migrate"] would pass as a key and then miss the write check.
  if (typeof a.command !== "string" || !Object.hasOwn(BENCH_ALLOW, a.command)) throw new Error("Command not allowed: " + JSON.stringify(a.command));
  const tpl = BENCH_ALLOW[a.command];
  let extra = a.extra_args === undefined ? [] : a.extra_args;
  checkExtraArgs(a.command, extra);
  const runsTests = a.command === "run-tests" && !extra.some((x) => TEST_SCOPE.includes(x.split("=")[0]));
  const wanted = [...(tpl.includes("{site}") ? ["site"] : []), ...(runsTests ? ["app"] : [])];
  const { bench, site, app } = context.withDefaults(a, wanted);
  if (!bench) throw new Error("No bench found. Set bench_path, frappe_set_context or $FRAPPE_BENCH_PATH.");
  if (tpl.includes("{site}") && !site) throw new Error("This command needs \`site\`.");
  if (site !== undefined) checkName(site, "site");
  if (runsTests && app) extra = ["--app", app, ...extra];
  checkExtraArgs(a.command, extra);
  const args = tpl.map((x) => (x === "{site}" ? site : x)).concat(extra);
  return { ...benchInvocation(bench, a.command, args, site), bench };
}

module.exports = { BENCH_ALLOW, BENCH_MUTATING, planBench };
