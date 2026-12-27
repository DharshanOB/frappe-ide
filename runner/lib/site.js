// Tests a run's app on a throwaway site of a `harness-*` Pilot bench: new-site, install, migrate, run-tests, drop-site.
//
// Two sandbox profiles, because Pilot needs the MariaDB root password and the app's code must never get near it:
//   setup  runs `pilot new-site` and `pilot drop-site`: Pilot and Frappe only, never the app. Localhost, writes to the bench.
//   app    runs everything that can execute the app's code. It works in a private copy of the bench (env, sites), can write
//          only there, reaches only MariaDB and its own Redis on localhost, and has just the site's own database user.
// So app code cannot change what a later setup step executes, nor which database drop-site drops.
"use strict";
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { sh, log } = require("./util");
const { buildProfile, buildEnv, runUntrusted } = require("./sandbox");
const { createClone } = require("./workspace");

const BENCH_NAME = /^harness-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const APP_NAME = /^[a-z][a-z0-9_]*$/;
const SITE_NAME = /^run-\d+-[0-9a-f]{8}\.localhost$/;
const MYSQL_SOCKET = "/tmp/mysql.sock"; // Homebrew's default, which Pilot's `mariadb` calls use on macOS
const STEP_MS = 1800000;
const SETUP_MS = 900000;
const LOCK_WAIT_MS = 1800000;

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const lines = (p) => fs.readFileSync(p, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);

function findPilot(env = process.env) {
  const candidates = String(env.PATH || "").split(":").filter(Boolean).map((d) => path.join(d, "pilot"));
  candidates.push(path.join(env.HOME || os.homedir(), "pilot", "bin", "pilot"));
  for (const c of candidates) {
    try {
      const bin = fs.realpathSync(c);
      const root = path.dirname(path.dirname(bin));
      if (fs.statSync(path.join(root, "benches")).isDirectory()) return { bin, root };
    } catch { /* not here */ }
  }
  throw new Error("--pilot-bench: no `pilot` with a benches directory on PATH or in ~/pilot");
}

// Validates the flags and the bench. Returns null when no site was asked for.
function siteTarget(opts, env = process.env) {
  const bench = opts["pilot-bench"];
  const app = opts["pilot-app"];
  if (bench === undefined && app === undefined) return null;
  if (typeof bench !== "string" || typeof app !== "string") throw new Error("--pilot-bench <harness-...> and --pilot-app <app> go together");
  if (!BENCH_NAME.test(bench)) throw new Error(`--pilot-bench must be a throwaway bench named harness-*, not ${bench}`);
  if (!APP_NAME.test(app) || app === "frappe") throw new Error(`--pilot-app is not a valid app name: ${app}`);
  if (opts["no-sandbox"]) throw new Error("--pilot-bench needs the sandbox: without it the app's code could reach the databases of your other benches");
  const pilot = findPilot(env);
  const benches = fs.realpathSync(path.join(pilot.root, "benches"));
  const dir = path.join(benches, bench);
  if (!fs.existsSync(path.join(dir, "bench.toml"))) throw new Error(`no such Pilot bench: ${dir}`);
  if (fs.realpathSync(dir) !== dir) throw new Error(`${dir} is a link to another directory`);
  if (!fs.existsSync(path.join(dir, "env", "bin", "python"))) throw new Error(`${bench} is not initialised; run: pilot -b ${bench} init`);
  const db = /^db_type\s*=\s*"(\w+)"/m.exec(fs.readFileSync(path.join(dir, "bench.toml"), "utf8"));
  if (db && db[1] !== "mariadb") throw new Error(`${bench} uses ${db[1]}; only MariaDB benches are supported`);
  return { bench, app, dir, benches, pilot };
}

// What the agent, --verify and the app's code may not read. An agent that reads the MariaDB root password could commit it,
// and the site steps would then run that commit with MariaDB in reach.
function pilotSecrets({ dir, benches, pilot }) {
  const siblings = fs.readdirSync(benches).map((n) => path.join(benches, n)).filter((p) => p !== dir);
  return [...siblings, path.join(benches, "common_config.toml"), path.join(pilot.root, "databases"),
    ...["bench.toml", "sites", "config", "logs", "archived"].map((n) => path.join(dir, n))];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function listening(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
    s.on("connect", () => { s.destroy(); resolve(true); }).on("error", () => resolve(false));
  });
}

async function startRedis(port, ctx) {
  const stop = new AbortController();
  let ended = null;
  const done = runUntrusted("redis-server", ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", ctx.env.TMPDIR],
    { ...ctx, timeoutMs: 24 * 3600 * 1000, signal: stop.signal, keepOnKill: true }).then((r) => { ended = r; });
  const close = async () => { stop.abort(); await done; };
  for (let i = 0; i < 100 && !ended; i++) {
    if (await listening(port)) return close;
    await sleep(100);
  }
  const why = ended ? (ended.error || ended.err || ended.out).slice(-300) : "timed out";
  await close();
  throw new Error(`redis-server did not start on port ${port}: ${why}`);
}

// One run at a time per bench. The lock names a pid, so a crashed runner does not block the next one.
async function lockBench(dir, waitMs = LOCK_WAIT_MS) {
  const lock = path.join(dir, ".frappe-runner.lock");
  const deadline = Date.now() + waitMs;
  for (let told = false; ;) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); return () => fs.rmSync(lock, { force: true }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    let pid = 0;
    try { pid = Number(fs.readFileSync(lock, "utf8")); } catch { continue; /* just released */ }
    let alive = true;
    if (pid > 0) { try { process.kill(pid, 0); } catch (e) { alive = e.code === "EPERM"; } }
    if (!alive) { fs.rmSync(lock, { force: true }); continue; }
    if (Date.now() > deadline) throw new Error(`${lock} is held by process ${pid}`);
    if (!told) { log(`waiting for another run on ${path.basename(dir)}`); told = true; }
    await sleep(Math.min(1000, waitMs));
  }
}

let current = null; // the running testOnSite(), so a signal can wait until its site is dropped
let stopping = false;
const stopSites = () => { stopping = true; return current; };

// Checks out `sha` from the source repo, tests it on a new site and drops the site. Never throws: returns the record.
function testOnSite(args) {
  current = run(args).finally(() => { current = null; });
  return current;
}

async function run({ target, repoDir, gitConfig, branch, sha, issueNumber, runsDir, id, passEnv }) {
  const { bench, app, dir, pilot } = target;
  const site = `run-${issueNumber}-${crypto.randomBytes(4).toString("hex")}.localhost`;
  const result = { bench, site, ok: false, step: "prepare", dropped: null };
  const logFile = path.join(runsDir, id + ".site.log");
  fs.writeFileSync(logFile, "");
  const top = fs.mkdtempSync(path.join(runsDir, id + "-site-"));
  const setupDir = path.join(top, "setup");
  const appDir = path.join(top, "app");
  let unlock = null;
  const stops = [];
  let setup = null;
  let untrusted = null;

  const step = async (name, cmd, argv, ctx, extra = {}) => {
    if (stopping && !extra.keepOnKill) throw new Error("interrupted");
    log(`${site}: ${name}`);
    const r = await runUntrusted(cmd, argv, { timeoutMs: STEP_MS, ...ctx, ...extra });
    const output = [r.out, r.err, r.error].filter(Boolean).join("\n");
    fs.appendFileSync(logFile, `== ${name}: ${r.ok ? "ok" : r.timedOut ? "timed out" : `exit ${r.code}`}\n${output}\n`);
    if (!r.ok) throw Object.assign(new Error(`${name} ${r.timedOut ? "timed out" : "failed"}`), { output: output.slice(-4000) });
    return output;
  };
  const drop = async (name) => {
    if (!SITE_NAME.test(name)) throw new Error(`refusing to drop ${name}`);
    if (!fs.existsSync(path.join(dir, "sites", name))) return;
    await step(`drop-site ${name}`, pilot.bin, ["-b", bench, "drop-site", name, "--no-backup", "--archived-sites-path", path.join(setupDir, "archived")], setup, { timeoutMs: SETUP_MS, keepOnKill: true });
    if (fs.existsSync(path.join(dir, "sites", name))) throw new Error(`${name} is still there after drop-site`);
  };

  try {
    for (const d of [setupDir, appDir]) fs.mkdirSync(path.join(d, "tmp"), { recursive: true });
    setup = setupContext(target, setupDir);
    unlock = await lockBench(dir);
    const common = readJson(path.join(dir, "sites", "common_site_config.json"));
    for (const port of new Set([common.redis_cache, common.redis_queue].filter(Boolean).map((u) => Number(new URL(u).port)))) {
      if (!(await listening(port))) stops.push(await startRedis(port, setup)); // already up: the bench is running
    }
    for (const old of fs.readdirSync(path.join(dir, "sites")).filter((n) => SITE_NAME.test(n))) {
      log(`dropping ${old}, left by an interrupted run`);
      await drop(old);
    }

    result.step = "new-site";
    result.dropped = false;
    await step("new-site", pilot.bin, ["-b", bench, "new-site", site, "--admin-password", crypto.randomBytes(12).toString("hex")], setup, { timeoutMs: SETUP_MS });

    result.step = "prepare";
    const ports = [await freePort(), await freePort()];
    const work = copyBench({ target, site, common, appDir, ports, repoDir, branch, sha });
    untrusted = {
      cwd: path.join(work.root, "sites"),
      profile: buildProfile({ runDir: appDir, denyRead: [...pilotSecrets(target), setupDir, gitConfig], localPorts: [work.dbPort, ...ports], denyExec: ["/usr/bin/sudo", "/usr/bin/crontab"] }),
      env: { ...buildEnv({ runDir: appDir, passEnv }), FRAPPE_BENCH_ROOT: work.root, UV_CACHE_DIR: path.join(appDir, "tmp", "uv"), VIRTUAL_ENV: path.join(work.root, "env"), ...mysqlFlags() },
    };
    for (const port of ports) stops.push(await startRedis(port, untrusted));

    const python = path.join(work.root, "env", "bin", "python");
    const frappe = (...args) => [python, ["-m", "frappe.utils.bench_helper", "frappe", "--site", site, ...args], untrusted];
    for (const [name, call] of [
      ["pip-install", ["uv", ["pip", "install", "--python", python, "-e", path.join(work.root, "apps", app)], untrusted]],
      ["install-app", frappe("install-app", app)],
      ["migrate", frappe("migrate")],
      ["run-tests", frappe("run-tests", "--app", app)],
    ]) {
      result.step = name;
      const output = await step(name, ...call);
      if (name === "run-tests") result.output = output.slice(-4000);
    }
    result.ok = true;
  } catch (e) {
    result.error = e.message;
    if (e.output) result.output = e.output;
  } finally {
    try {
      if (result.dropped === false) { await drop(site); result.dropped = true; }
    } catch (e) {
      result.ok = false;
      result.dropError = `${e.message}${e.output ? ": " + e.output.slice(-1000) : ""}`;
      log(`WARNING: ${site} was not dropped; the next run on ${bench} tries again, or run: pilot -b ${bench} drop-site ${site} --no-backup`);
    }
    for (const stop of stops.reverse()) await stop();
    if (stopping) { result.ok = false; result.error = result.error || "interrupted"; } // never push after Ctrl-C
    if (unlock) unlock();
    try { await cleanUp(top, setupDir, appDir, setup); } catch (e) { log(`could not remove ${top}: ${e.message}`); }
  }
  return result;
}

// Trusted code only. Pilot installs an hourly backup job in the user's crontab for every new site and tries
// `sudo tee /etc/hosts`; a throwaway site needs neither, so both commands are stubs here.
function setupContext({ dir, pilot }, setupDir) {
  const bin = path.join(setupDir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "crontab"), "#!/bin/sh\n[ \"$1\" = - ] && cat >/dev/null\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "sudo"), "#!/bin/sh\necho 'sudo is not available to frappe-runner' >&2\nexit 1\n", { mode: 0o755 });
  const env = buildEnv({ runDir: setupDir });
  env.PATH = bin + ":" + env.PATH;
  return {
    env,
    cwd: setupDir,
    profile: buildProfile({
      runDir: setupDir, allowLocalhost: true, unixSockets: [MYSQL_SOCKET, "/private" + MYSQL_SOCKET],
      // Pilot takes this lock around every crontab call, also around the stub.
      allowWrite: [dir, path.join(pilot.root, "system", ".crontab.lock")],
      denyExec: ["/usr/bin/sudo", "/usr/bin/crontab"],
    }),
  };
}

// The app's private copy of the bench. Written by the runner before any app code has run in it.
function copyBench({ target, site, common, appDir, ports, repoDir, branch, sha }) {
  const { dir, app } = target;
  const root = path.join(appDir, "bench");
  for (const d of ["apps", "sites", "logs", "config"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const d of ["env", path.join("sites", "assets"), path.join("sites", site)]) {
    if (!fs.existsSync(path.join(dir, d))) continue;
    const c = sh("cp", ["-cR", path.join(dir, d), path.join(root, d)]); // -c: APFS clones, no extra disk space
    if (!c.ok) throw new Error(`could not copy ${d}: ${c.err.slice(-500)}`);
  }
  const benchApps = lines(path.join(dir, "sites", "apps.txt")).filter((a) => a !== app);
  for (const a of benchApps) fs.symlinkSync(path.join(dir, "apps", a), path.join(root, "apps", a));
  createClone({ repoDir, clone: path.join(root, "apps", app), branch, baseSha: sha });
  if (!fs.existsSync(path.join(root, "apps", app, app, "hooks.py"))) throw new Error(`the repository has no ${app}/hooks.py: check --pilot-app`);
  fs.writeFileSync(path.join(root, "sites", "apps.txt"), [...benchApps, app].join("\n") + "\n");

  const [cache, queue] = ports.map((p) => `redis://127.0.0.1:${p}`);
  fs.writeFileSync(path.join(root, "sites", "common_site_config.json"), JSON.stringify({ ...common, redis_cache: cache, redis_queue: queue, redis_socketio: cache }, null, 1));
  const file = path.join(root, "sites", site, "site_config.json");
  const config = readJson(file);
  const host = config.db_host || common.db_host || "localhost";
  if (!["localhost", "127.0.0.1"].includes(host)) throw new Error("the bench's database is not on this Mac");
  const dbPort = Number(config.db_port || common.db_port || 3306);
  for (const k of Object.keys(config)) if (/^(pilot|cloud)_|^db_socket$/.test(k)) delete config[k]; // Pilot's API token; sockets are blocked
  fs.writeFileSync(file, JSON.stringify({ ...config, db_host: "127.0.0.1", db_port: dbPort, allow_tests: true }, null, 1));
  return { root, dbPort };
}

// Flags mysqlclient needs if the app's install rebuilds it (as Pilot does).
function mysqlFlags() {
  const flag = (o) => sh("mariadb_config", [o]).out;
  const cflags = flag("--cflags");
  return cflags ? { MYSQLCLIENT_CFLAGS: cflags, MYSQLCLIENT_LDFLAGS: flag("--libs") } : {};
}

// The app's directory is emptied inside a sandbox that can write nowhere else, so links swapped in by a surviving
// process cannot redirect the deletion.
async function cleanUp(top, setupDir, appDir, setup) {
  if (!setup || !path.basename(top).includes("-site-")) return;
  const profile = buildProfile({ runDir: appDir });
  await runUntrusted("find", [appDir, "-mindepth", "1", "-delete"], { profile, cwd: top, env: setup.env, timeoutMs: 300000, keepOnKill: true });
  fs.rmdirSync(appDir);
  fs.rmSync(setupDir, { recursive: true, force: true });
  fs.rmdirSync(top);
}

module.exports = { siteTarget, pilotSecrets, testOnSite, stopSites, lockBench };
