// The project context: the bench, site, app and GitHub repo chosen in the project's .frappe-ide.json.
// The file is untrusted: its values pass the same checks as tool arguments, it grants no access,
// it supplies no command or flag, and it cannot select a bench shipped inside the project.
"use strict";
const fs = require("fs");
const path = require("path");
const { checkName, checkSiteInside, pilotBenchFor } = require("./pilot");

const FILE = ".frappe-ide.json";
const MAX_SIZE = 64 * 1024;
const KEYS = ["bench", "site", "app"];

const realpath = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
// Zed starts context servers in the project's root folder.
const projectDir = () => path.resolve(process.env.FRAPPE_PROJECT_DIR || process.cwd());

function findBench(start) {
  // An explicit path never falls back: a typo must not select another bench.
  if (start && !(fs.existsSync(start) && fs.statSync(start).isDirectory())) return null;
  const cands = start ? [start] : [process.env.FRAPPE_BENCH_PATH, process.cwd()].filter(Boolean);
  for (const c of cands) {
    let d = path.resolve(c);
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(d, "apps")) && fs.existsSync(path.join(d, "sites"))) return d;
      const p = path.dirname(d);
      if (p === d) break;
      d = p;
    }
  }
  return null;
}

// A bench inside the project came with it, and `bench` runs code from the bench folder.
function contextBench(value, project) {
  const bench = typeof value === "string" && value ? findBench(path.resolve(project, value)) : null;
  if (!bench) throw new Error(`no bench at ${JSON.stringify(value)}`);
  const real = realpath(bench);
  if (real.startsWith(realpath(project) + path.sep)) {
    const pilot = pilotBenchFor(real);
    if (!pilot || path.join(pilot.benches, pilot.name) !== real) throw new Error(`bench ${real} is inside the project; pass bench_path to use it`);
  }
  return bench;
}
function contextSite(value) {
  if (value === "all") throw new Error("site 'all' cannot be a default");
  return checkName(value, "site");
}

function read(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return {}; throw e; }
  if (!st.isFile() || st.size > MAX_SIZE) throw new Error("not a small regular file");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a JSON object");
  return data;
}
function inFile(file, fn) {
  try { return fn(); } catch (e) { throw new Error(`${file}: ${e.message}`); }
}

const has = (data, k) => data[k] !== undefined && data[k] !== null;
const CHECKS = { bench: contextBench, site: contextSite, app: (value) => checkName(value, "app") };
const validate = (data, project) =>
  Object.fromEntries(KEYS.map((k) => [k, has(data, k) ? CHECKS[k](data[k], project) : undefined]));

// The validated context. Any bad value is an error, so it never turns into another default.
function load() {
  const project = projectDir();
  const file = path.join(project, FILE);
  return inFile(file, () => ({ project, file, ...validate(read(file), project) }));
}

// The same rule as the issues panel (RepoName::parse in the Benchpress fork): no host, no URL, no flag.
const REPO = /^(?!-)[A-Za-z0-9_-]{1,39}(?<!-)\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

// The file's `repo`, or undefined. As in the panel, every other key is ignored, so a missing bench does not hide the issues.
function loadRepo() {
  const file = path.join(projectDir(), FILE);
  return inFile(file, () => {
    const data = read(file);
    if (!has(data, "repo")) return undefined;
    if (typeof data.repo !== "string" || !REPO.test(data.repo)) throw new Error("`repo` must have the form owner/name, for example frappe/erpnext");
    return data.repo;
  });
}

// For a repair: remove the stored values that do not validate, and those left without a bench.
function dropInvalid(data, changes, project) {
  for (const k of KEYS) {
    if (changes[k] !== undefined || !has(data, k)) continue;
    try { CHECKS[k](data[k], project); } catch { delete data[k]; }
  }
  if (has(data, "bench") || changes.bench) return;
  for (const k of ["site", "app"]) if (changes[k] === undefined) delete data[k];
}

// Set (or, with "", clear) bench, site and app; other keys in the file are kept.
// `repair` drops bad stored values, and replaces an unreadable file after keeping a copy of it.
function save(changes, { repair = false } = {}) {
  const project = projectDir();
  const file = path.join(project, FILE);
  const given = KEYS.filter((k) => changes[k] !== undefined);
  if (!given.length && !repair) throw new Error("Give a bench, site or app.");
  let data, unreadable = false;
  try { data = inFile(file, () => read(file)); } catch (e) {
    // Never a link or other special file.
    if (!repair || !fs.lstatSync(file).isFile()) throw e;
    data = {};
    unreadable = true;
  }
  const next = {};
  if (changes.bench !== undefined && changes.bench !== "") next.bench = contextBench(changes.bench, project);
  if (changes.site !== undefined && changes.site !== "") next.site = contextSite(changes.site);
  if (changes.app !== undefined && changes.app !== "") next.app = checkName(changes.app, "app");

  // The old site and app belong to the old bench.
  const same = () => typeof data.bench === "string" && realpath(path.resolve(project, data.bench)) === realpath(next.bench);
  if (changes.bench === "" || (next.bench && !same())) {
    delete data.site;
    delete data.app;
  }
  for (const k of given) if (changes[k] === "") delete data[k];
  Object.assign(data, next);
  if (repair) dropInvalid(data, changes, project);
  inFile(file, () => {
    const merged = validate(data, project);
    if (!merged.bench && (merged.site || merged.app)) throw new Error("select a bench first: site and app apply only to a selected bench");
    if (merged.site) checkSiteInside(merged.bench, merged.site);
  });

  // Written beside the file and renamed over it, so a link is replaced rather than followed.
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  try {
    if (unreadable) fs.copyFileSync(file, `${file}.${Date.now()}.bak`, fs.constants.COPYFILE_EXCL);
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  return { file, bench: data.bench, site: data.site, app: data.app };
}

// Fill the bench, and the `wanted` of site and app, that a call omitted. Explicit values win, and
// the context's site and app apply only when it names the bench and that is the one in use.
function withDefaults(args, wanted = []) {
  const given = args.bench_path !== undefined;
  // Only an omitted bench_path may fall back; "" or a non-string must not.
  if (given && (typeof args.bench_path !== "string" || !args.bench_path)) throw new Error(`Invalid bench_path: ${JSON.stringify(args.bench_path)}`);
  const missing = wanted.filter((k) => args[k] === undefined);
  const ctx = !given || missing.length ? load() : {};
  const bench = given ? findBench(args.bench_path) : ctx.bench || findBench();
  const out = { ...args, bench };
  if (bench && ctx.bench && realpath(ctx.bench) === realpath(bench)) {
    for (const k of missing) out[k] = ctx[k];
  }
  return out;
}

// The same for the pilot_* tools, whose `bench` is a Pilot bench name.
function pilotDefaults(args, wanted) {
  const missing = wanted.filter((k) => args[k] === undefined);
  if (!missing.length) return args;
  const ctx = load();
  const pilot = ctx.bench && pilotBenchFor(ctx.bench);
  const selected = pilot && path.join(pilot.benches, pilot.name) === realpath(ctx.bench) ? pilot.name : undefined;
  const out = { ...args };
  if (out.bench === undefined) {
    if (!selected) throw new Error("No bench given and no Pilot bench selected.");
    out.bench = selected;
  }
  if (selected && out.bench === selected) {
    for (const k of missing) if (k !== "bench") out[k] = ctx[k];
  }
  return out;
}

module.exports = { findBench, load, loadRepo, save, withDefaults, pilotDefaults };
