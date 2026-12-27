// Frappe Pilot integration: locate Pilot's benches, decide which may be changed, and the pilot_* tools.
// Design notes: docs/pilot-integration.md
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const START_GRACE_MS = 1500;

// `drop-site` matches NAME, but Pilot treats it anywhere in a frappe call as a request to drop.
function isName(s) { return typeof s === "string" && NAME.test(s) && s !== "drop-site"; }
function checkName(value, label) {
  if (!isName(value)) throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  return value;
}
const realpath = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

// Like Pilot itself, the benches directory is found relative to the resolved executable.
function locatePilot() {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(path.isAbsolute);
  dirs.push(path.join(os.homedir(), "pilot", "bin"));
  for (const d of dirs) {
    const exe = path.join(d, "pilot");
    try { fs.accessSync(exe, fs.constants.X_OK); } catch { continue; }
    const benches = path.join(path.dirname(path.dirname(realpath(exe))), "benches");
    if (fs.existsSync(benches)) return { exe, benches: realpath(benches) };
  }
  return null;
}
function requirePilot() {
  const p = locatePilot();
  if (!p) throw new Error("Frappe Pilot not found (no `pilot` with a benches directory on PATH or in ~/pilot/bin).");
  return p;
}

function writableName(name) {
  const listed = (process.env.FRAPPE_WRITABLE_BENCHES || "").split(",").map((s) => s.trim());
  return name.startsWith("harness-") || listed.includes(name);
}
// A link must not make another bench writable: neither benches/harness-x -> ssie, nor harness-x/sites -> ssie/sites.
function isSelfContained(dir) {
  const real = realpath(dir);
  return ["apps", "sites"].every((sub) => {
    const p = path.join(dir, sub);
    try { fs.lstatSync(p); } catch { return true; } // not created yet
    try { return fs.realpathSync.native(p) === path.join(real, sub); } catch { return false; }
  });
}
// Any bench, Pilot or plain: judged by its real name.
const isBenchWritable = (dir) => writableName(path.basename(realpath(dir))) && isSelfContained(dir);
const isCanonical = (benches, name) => realpath(path.join(benches, name)) === path.join(benches, name);
const isWritable = (benches, name) => isCanonical(benches, name) && isBenchWritable(path.join(benches, name));

// `pilot -b <name>` acts on benches/<name>, so for changes `bench` must be that very directory.
const isPilotTarget = ({ benches, name }, bench) =>
  isWritable(benches, name) && realpath(bench) === path.join(benches, name);

// A linked sites/<site> would let a command change another bench's site. `all` checks every entry.
function checkSiteInside(dir, site) {
  const root = realpath(dir) + path.sep;
  const sites = path.join(dir, "sites");
  let names = [site];
  if (site === "all") { try { names = fs.readdirSync(sites); } catch { return; } }
  for (const name of names) {
    const entry = path.join(sites, name);
    try { fs.lstatSync(entry); } catch { continue; } // no such site yet
    let real = "";
    try { real = fs.realpathSync.native(entry); } catch { /* dangling link */ }
    if (!real.startsWith(root)) throw new Error(`Site '${name}' resolves outside the bench.`);
  }
}

const notWritable = (name) =>
  new Error(`Bench '${name}' is not writable. Only benches named harness-* or listed in FRAPPE_WRITABLE_BENCHES, whose apps and sites are their own, may be changed.`);

const firstSegment = (parent, child) => {
  const rel = path.relative(parent, child);
  return !rel || rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(path.sep)[0];
};

// The Pilot bench that `bench` belongs to, or null for a plain bench.
function pilotBenchFor(bench) {
  const pilot = locatePilot();
  if (!pilot) return null;
  // The second test catches a link inside the benches directory that leads out of it.
  const name = firstSegment(pilot.benches, realpath(bench)) || firstSegment(pilot.benches, path.resolve(bench));
  return name ? { ...pilot, name } : null;
}

function existingBench(value) {
  const pilot = requirePilot();
  const name = checkName(value, "bench");
  const dir = path.join(pilot.benches, name);
  // `all` means every bench to Pilot.
  if (name === "all" || !fs.existsSync(path.join(dir, "bench.toml"))) throw new Error(`No Pilot bench named '${name}'.`);
  return { ...pilot, name, dir };
}
function writableBench(value) {
  const b = existingBench(value);
  if (!isWritable(b.benches, b.name)) throw notWritable(b.name);
  return b;
}

function isRunning(dir) {
  const pid = Number.parseInt(readOr(path.join(dir, "pids", "bench.pid")), 10);
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
function readOr(file, fallback = "") { try { return fs.readFileSync(file, "utf8"); } catch { return fallback; } }

// `pilot start` runs in the foreground, so it is detached with its output in a log file.
const started = new Map();
const isAlive = (child) => !!child && child.exitCode === null && child.signalCode === null;

function startBench(b) {
  if (isAlive(started.get(b.name)) || isRunning(b.dir)) throw new Error(`Bench '${b.name}' is already running or starting.`);
  const log = path.join(b.dir, "logs", "pilot-start.log");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, "w");
  const child = spawn(b.exe, ["-b", b.name, "start"], { cwd: b.dir, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, PYTHONUNBUFFERED: "1" } });
  fs.closeSync(fd);
  started.set(b.name, child);
  child.unref();
  return new Promise((resolve, reject) => {
    const failed = (why) => reject(new Error(`pilot start ${why}\n${readOr(log).slice(-2000)}`));
    const timer = setTimeout(() => resolve({ ok: true, bench: b.name, pid: child.pid, log }), START_GRACE_MS);
    child.on("error", (e) => { clearTimeout(timer); started.delete(b.name); failed(e.message); });
    child.on("exit", (code) => { clearTimeout(timer); failed(`exited with code ${code}`); });
  });
}

function pilotTools({ run, text, fail, defaults }) {
  const BENCH = { type: "string", description: "Pilot bench name (see pilot_list_benches)." };
  const SITE = { type: "string", description: "Site name, e.g. dev.localhost." };
  const RULE = " Only for benches named harness-* or listed in FRAPPE_WRITABLE_BENCHES.";
  // `selected` arguments may be omitted: they come from the project context.
  const tool = (description, properties, handler, selected = []) => ({
    description: description + (selected.length ? ` Omitted ${selected.join(", ")} come from the project context.` : ""),
    inputSchema: { type: "object", properties, required: Object.keys(properties).filter((k) => k !== "apps" && !selected.includes(k)) },
    handler: selected.length ? (a) => handler(defaults(a, selected)) : handler,
  });
  const exec = async (b, args, timeout) => {
    const r = await run(b.exe, ["-b", b.name, ...args], { cwd: b.benches, timeout });
    const out = { ok: r.ok, command: ["pilot", "-b", b.name, ...args].join(" "), stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-4000) };
    return r.ok ? text(out) : fail(JSON.stringify(out, null, 2));
  };

  return {
    pilot_list_benches: tool("List Frappe Pilot benches, whether each is running, and whether agents may change it.", {}, async () => {
      const { exe, benches } = requirePilot();
      const r = await run(exe, ["ls"], { cwd: benches });
      if (!r.ok) return fail(r.stderr || "pilot ls failed");
      const names = fs.readdirSync(benches).filter((n) => fs.existsSync(path.join(benches, n, "bench.toml"))).sort();
      return text({
        benches_dir: benches,
        benches: names.map((n) => ({ name: n, writable: isWritable(benches, n), running: isRunning(path.join(benches, n)) })),
        pilot_ls: r.stdout.replace(/\x1b\[[0-9;]*m/g, ""),
      });
    }),
    pilot_list_apps: tool("List the apps in a Pilot bench.", { bench: BENCH },
      async (a) => exec(existingBench(a.bench), ["list-apps"]), ["bench"]),
    pilot_list_site_apps: tool("List the apps installed on a site of a Pilot bench.", { bench: BENCH, site: SITE },
      async (a) => exec(existingBench(a.bench), ["list-site-apps", checkName(a.site, "site")]), ["bench", "site"]),
    pilot_new_site: tool("Create a site (Administrator password is Pilot's default)." + RULE,
      { bench: BENCH, site: SITE, apps: { type: "array", items: { type: "string" }, description: "Apps to install on it." } },
      async (a) => {
        const b = writableBench(a.bench);
        const list = a.apps === undefined ? [] : a.apps;
        if (!Array.isArray(list)) throw new Error(`Invalid apps: ${JSON.stringify(list)}`);
        const apps = list.map((x) => checkName(x, "app"));
        checkSiteInside(b.dir, checkName(a.site, "site"));
        return exec(b, ["new-site", a.site, ...(apps.length ? ["--apps", ...apps] : [])], 600000);
      }, ["bench"]),
    pilot_install_app: tool("Install an app that is already in the bench on a site." + RULE, { bench: BENCH, site: SITE, app: { type: "string" } },
      async (a) => {
        const b = writableBench(a.bench);
        checkSiteInside(b.dir, checkName(a.site, "site"));
        return exec(b, ["install-app", a.site, checkName(a.app, "app")], 600000);
      }, ["bench", "site", "app"]),
    pilot_start: tool("Start a bench's development processes in the background; returns the pid and log file." + RULE, { bench: BENCH },
      async (a) => text(await startBench(writableBench(a.bench))), ["bench"]),
    pilot_stop: tool("Stop a running bench." + RULE, { bench: BENCH }, async (a) => {
      const b = writableBench(a.bench);
      // Without a live pid, Pilot may stop whatever listens on the bench's ports, which may be another bench.
      if (isRunning(b.dir)) return exec(b, ["stop"]);
      const child = started.get(b.name);
      if (!isAlive(child)) return fail(`Bench '${b.name}' is not running.`);
      child.kill("SIGTERM");
      return text({ ok: true, stopped: b.name, pid: child.pid });
    }, ["bench"]),
  };
}

module.exports = { checkName, checkSiteInside, pilotBenchFor, isBenchWritable, isPilotTarget, notWritable, pilotTools };
