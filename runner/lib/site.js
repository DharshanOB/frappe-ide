// Tests a run's app on a throwaway site of a `harness-*` Pilot bench: new-site, install, migrate, run-tests, drop-site.
//
// Two sandbox profiles, because Pilot needs the MariaDB root password and the app's code must never get near it:
//   setup  runs `pilot new-site` and `pilot drop-site`: Pilot and Frappe only, never the app. Writes to the bench.
//   app    runs everything that can execute the app's code. It works in a private copy of the bench (env, sites), can write
//          only there, reaches only MariaDB and its own Redis on localhost, and has just the site's own database user.
// Frappe unpickles what Redis returns, so whoever answers on that port runs code in the client. Each profile therefore gets
// Redis servers started here on random ports with random passwords; one that is already running is never used.
// So app code cannot change what a later setup step executes, nor which database drop-site drops.
"use strict";
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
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
  if (opts["allow-localhost"]) throw new Error("--pilot-bench and --allow-localhost cannot be combined: the agent could pose as a service the site steps use");
  if (opts["no-sandbox"]) throw new Error("--pilot-bench needs the sandbox: without it the app's code could reach the databases of your other benches");
  const pilot = findPilot(env);
  const benches = fs.realpathSync(path.join(pilot.root, "benches"));
  const dir = path.join(benches, bench);
  if (!fs.existsSync(path.join(dir, "bench.toml"))) throw new Error(`no such Pilot bench: ${dir}`);
  if (fs.realpathSync(dir) !== dir) throw new Error(`${dir} is a link to another directory`);
  if (!fs.existsSync(path.join(dir, "env", "bin", "python"))) throw new Error(`${bench} is not initialised; run: pilot -b ${bench} init`);
  const db = /^db_type\s*=\s*"(\w+)"/m.exec(fs.readFileSync(path.join(dir, "bench.toml"), "utf8"));
  if (db && db[1] !== "mariadb") throw new Error(`${bench} uses ${db[1]}; only MariaDB benches are supported`);
  const dbPort = mariadbPort(benches);
  return { bench, app, dir, benches, pilot, dbPort, dataDir: mariadbDataDir(dbPort) };
}

// Every sandbox closes the benches directory, so runs cannot live there. That includes the default runs dir of a repo in a bench.
function checkRunsDir({ benches }, runsDir) {
  let existing = runsDir;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const dir = path.join(fs.realpathSync(existing), path.relative(existing, runsDir));
  if (dir === benches || dir.startsWith(benches + path.sep)) throw new Error(`the runs directory ${dir} is inside Pilot's benches directory; pass --runs-dir with a directory elsewhere`);
}

function mariadbPort(benches) {
  let text = "";
  try { text = fs.readFileSync(path.join(benches, "common_config.toml"), "utf8"); } catch { /* defaults */ }
  const m = /^\[mariadb\]\n(?:(?!\[).*\n)*?port\s*=\s*(\d+)/m.exec(text);
  return m ? Number(m[1]) : 3306;
}

// MariaDB's files hold every bench's data and the password hashes, and belong to this user, so the sandbox has to hide them.
// The server's working directory is its data directory. Not finding it is an error, never a reason to go on.
function mariadbDataDir(port) {
  const pids = sh("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).out.split("\n");
  if (pids.length > 1) throw new Error(`--pilot-bench: several processes listen on MariaDB's port ${port} (${pids.join(", ")}), so its data directory is not certain`);
  const [pid] = pids;
  const cwd = /^\d+$/.test(pid) ? /^n(\/.+)$/m.exec(sh("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]).out) : null;
  if (!cwd || cwd[1] === "/" || !fs.readdirSync(cwd[1]).some((n) => n === "mysql" || n.startsWith("global_priv"))) {
    throw new Error(`--pilot-bench: cannot find the data directory of the MariaDB server on port ${port}, so it cannot be hidden from the app's code. Is MariaDB running?`);
  }
  return fs.realpathSync(cwd[1]);
}

// What the agent, --verify and the app's code may not read. An agent that reads the MariaDB root password could commit it,
// and the site steps would then run that commit with MariaDB in reach.
function pilotSecrets({ dir, benches, pilot, dataDir }) {
  return { denyRead: [benches, path.join(pilot.root, "databases"), dataDir], allowRead: [path.join(dir, "apps"), path.join(dir, "env")] };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Is `pid` itself the listener on this port? A successful connection would only show that somebody is.
const listens = (pid, port) => sh("lsof", ["-nP", "-a", "-p", String(pid), `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-t"]).out === String(pid);

// Starts a cache and a queue server, each in a sandbox that can only serve its own port. Returns their URLs and a stop function.
async function startRedis(parent, secrets) {
  const root = fs.mkdtempSync(path.join(parent, "redis-"));
  const stops = [];
  const stop = async () => { for (const s of stops) await s(); };
  const one = async (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, "tmp"), { recursive: true });
    const port = await freePort();
    const password = crypto.randomBytes(24).toString("hex");
    const abort = new AbortController();
    let pid = null;
    let ended = null;
    const done = runUntrusted("redis-server", ["-"], {
      cwd: dir, env: buildEnv({ runDir: dir }), profile: buildProfile({ runDir: dir, denyRead: secrets, listenPort: port }),
      timeoutMs: 24 * 3600 * 1000, signal: abort.signal, keepOnKill: true, onSpawn: (p) => { pid = p; },
      input: `port ${port}\nbind 127.0.0.1\nrequirepass ${password}\nsave ""\nappendonly no\n`, // stdin: other processes can read argv and files
    }).then((r) => { ended = r; });
    stops.push(async () => { abort.abort(); await done; });
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      if (ended) break;
      if (listens(pid, port)) return { port, url: `redis://:${password}@127.0.0.1:${port}` };
    }
    throw new Error(`redis-server did not start on port ${port}: ${ended ? (ended.error || ended.err || ended.out).slice(-300) : "timed out"}`);
  };
  try {
    const cache = await one("cache");
    const queue = await one("queue");
    return { cache: cache.url, queue: queue.url, ports: [cache.port, queue.port], stop };
  } catch (e) { await stop(); throw e; }
}

// One run at a time per bench. The kernel holds the lock for a `lockf` child, which ends when this process does, however it ends.
async function lockBench(dir, waitMs = LOCK_WAIT_MS) {
  const file = path.join(dir, ".frappe-runner.lock");
  const deadline = Date.now() + waitMs;
  for (let told = false; ;) {
    if (stopping) throw new Error("interrupted");
    const child = spawn("/usr/bin/lockf", ["-k", "-s", "-t", "0", file, "/bin/sh", "-c", "echo locked; exec cat >/dev/null"], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => {});
    const closed = new Promise((res) => { child.on("close", (code) => res(code)); child.on("error", () => res(null)); });
    const got = await Promise.race([new Promise((res) => child.stdout.once("data", () => res("locked"))), closed]);
    if (got === "locked") return async () => { child.stdin.end(); await closed; };
    if (got !== 75) throw new Error(`cannot lock ${file}`); // 75: EX_TEMPFAIL, held by another run
    if (Date.now() > deadline) throw new Error(`${file} is held by another run`);
    if (!told) { log(`waiting for another run on ${path.basename(dir)}`); told = true; }
    await sleep(500);
  }
}

let current = null; // the running testOnSite(), so a signal can wait until its site is dropped
let stopping = false;
const stopSites = () => { stopping = true; return current; };

// Pilot makes a temporary MariaDB account for new-site and drop-site and removes it itself, unless it is killed.
const STALE_ACCOUNTS = `Pilot was killed and may have left a MariaDB account named pilot_setup_<random> that can create users. As a MariaDB admin, list them with
  SELECT User, Host FROM mysql.user WHERE User LIKE 'pilot\\_setup\\_%';
and, if no Pilot command is running, remove each with DROP USER '<name>'@'%';`;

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
  let redis = null;
  const secrets = pilotSecrets(target);

  const step = async (name, cmd, argv, ctx, { seen, ...extra } = {}) => {
    if (stopping && !extra.keepOnKill) throw new Error("interrupted");
    log(`${site}: ${name}`);
    const r = await runUntrusted(cmd, argv, { timeoutMs: STEP_MS, ...ctx, ...extra });
    if (seen) seen(r);
    const output = [r.out, r.err, r.error].filter(Boolean).join("\n");
    fs.appendFileSync(logFile, `== ${name}: ${r.ok ? "ok" : r.timedOut ? "timed out" : `exit ${r.code ?? r.killedBy}`}\n${output}\n`);
    if (!r.ok) throw Object.assign(new Error(`${name} ${r.timedOut ? "timed out" : "failed"}`), { output: output.slice(-4000) });
    return output;
  };
  // Privileged. Never interrupted by the first Ctrl-C, and with new Redis servers each time.
  const pilotStep = async (name, args) => {
    const own = await startRedis(setupDir, secrets.denyRead);
    try {
      const ctx = setupContext(target, setupDir, own);
      let r = null;
      try { return await step(name, pilot.bin, ["-b", bench, ...args], ctx, { timeoutMs: SETUP_MS, keepOnKill: true, softSignal: "SIGINT", seen: (x) => { r = x; } }); } catch (e) {
        if (r && (r.timedOut || r.killedBy)) { result.staleAccounts = STALE_ACCOUNTS; log("WARNING: " + STALE_ACCOUNTS); }
        throw e;
      }
    } finally { await own.stop(); }
  };
  const manual = (name) => (fs.existsSync(path.join(dir, "sites", name, "site_config.json"))
    ? `run: pilot -b ${bench} drop-site ${name} --no-backup`
    : `it is incomplete (no site_config.json); try: pilot -b ${bench} drop-site ${name} --no-backup  and if that fails, delete ${path.join(dir, "sites", name)}`);
  const drop = async (name) => {
    if (!SITE_NAME.test(name)) throw new Error(`refusing to drop ${name}`);
    if (!fs.existsSync(path.join(dir, "sites", name))) return;
    await pilotStep(`drop-site ${name}`, ["drop-site", name, "--no-backup", "--archived-sites-path", path.join(setupDir, "archived")]);
    if (fs.existsSync(path.join(dir, "sites", name))) throw new Error(`${name} is still there after drop-site`);
  };

  try {
    for (const d of [setupDir, appDir]) fs.mkdirSync(path.join(d, "tmp"), { recursive: true });
    setupStubs(setupDir);
    unlock = await lockBench(dir);
    for (const old of fs.readdirSync(path.join(dir, "sites")).filter((n) => SITE_NAME.test(n))) {
      if (stopping) throw new Error("interrupted");
      log(`dropping ${old}, left by an interrupted run`);
      try { await drop(old); } catch (e) { throw Object.assign(new Error(`could not drop ${old}, left by an earlier run (${e.message}); ${manual(old)}`), { output: e.output }); }
    }

    if (stopping) throw new Error("interrupted");
    result.step = "new-site";
    result.dropped = false;
    await pilotStep("new-site", ["new-site", site, "--admin-password", crypto.randomBytes(12).toString("hex")]);

    result.step = "prepare";
    if (stopping) throw new Error("interrupted");
    redis = await startRedis(appDir, secrets.denyRead);
    const work = copyBench({ target, site, appDir, redis, repoDir, branch, sha });
    const untrusted = {
      cwd: path.join(work.root, "sites"),
      profile: buildProfile({ runDir: appDir, pilot: secrets, denyRead: [setupDir, gitConfig], localPorts: [work.dbPort, ...redis.ports], denyExec: ["/usr/bin/sudo", "/usr/bin/crontab"] }),
      env: { ...buildEnv({ runDir: appDir, passEnv }), FRAPPE_BENCH_ROOT: work.root, UV_CACHE_DIR: path.join(appDir, "tmp", "uv"), VIRTUAL_ENV: path.join(work.root, "env"), ...mysqlFlags() },
    };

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
    if (redis) await redis.stop();
    try {
      if (result.dropped === false) { await drop(site); result.dropped = true; }
    } catch (e) {
      result.ok = false;
      result.dropError = `${e.message}${e.output ? ": " + e.output.slice(-1000) : ""}`;
      log(`WARNING: ${site} was not dropped; the next run on ${bench} tries again, or do it now: ${manual(site)}`);
    }
    if (stopping) { result.ok = false; result.error = result.error || "interrupted"; } // never push after Ctrl-C
    if (unlock) await unlock();
    await cleanUp(top, setupDir, appDir);
  }
  return result;
}

// Trusted code only. Pilot installs an hourly backup job in the user's crontab for every new site and tries
// `sudo tee /etc/hosts`; a throwaway site needs neither, so both commands are stubs here.
function setupStubs(setupDir) {
  const bin = path.join(setupDir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "crontab"), "#!/bin/sh\n[ \"$1\" = - ] && cat >/dev/null\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "sudo"), "#!/bin/sh\necho 'sudo is not available to frappe-runner' >&2\nexit 1\n", { mode: 0o755 });
}

function setupContext({ dir, pilot, dbPort, dataDir }, setupDir, redis) {
  const env = buildEnv({ runDir: setupDir });
  env.PATH = path.join(setupDir, "bin") + ":" + env.PATH;
  Object.assign(env, { FRAPPE_REDIS_CACHE: redis.cache, FRAPPE_REDIS_QUEUE: redis.queue }); // Frappe prefers these to the bench's config
  return {
    env,
    cwd: setupDir,
    profile: buildProfile({
      runDir: setupDir, denyRead: [dataDir], localPorts: [dbPort, ...redis.ports], unixSockets: [MYSQL_SOCKET, "/private" + MYSQL_SOCKET],
      // Pilot takes this lock around every crontab call, also around the stub.
      allowWrite: [dir, path.join(pilot.root, "system", ".crontab.lock")],
      denyExec: ["/usr/bin/sudo", "/usr/bin/crontab"],
    }),
  };
}

// The app's private copy of the bench. Written by the runner before any app code has run in it.
function copyBench({ target, site, appDir, redis, repoDir, branch, sha }) {
  const { dir, app } = target;
  const root = path.join(appDir, "bench");
  const common = readJson(path.join(dir, "sites", "common_site_config.json"));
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

  fs.writeFileSync(path.join(root, "sites", "common_site_config.json"), JSON.stringify({ ...common, redis_cache: redis.cache, redis_queue: redis.queue, redis_socketio: redis.cache }, null, 1));
  const file = path.join(root, "sites", site, "site_config.json");
  const config = readJson(file);
  const host = config.db_host || common.db_host || "localhost";
  if (!["localhost", "127.0.0.1"].includes(host)) throw new Error("the bench's database is not on this Mac");
  const dbPort = Number(config.db_port || common.db_port || target.dbPort);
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
async function cleanUp(top, setupDir, appDir) {
  const tryTo = async (what, fn) => { try { await fn(); } catch (e) { log(`could not remove ${what}: ${e.message}`); } };
  await tryTo(appDir, async () => {
    const env = buildEnv({ runDir: appDir });
    await runUntrusted("find", [appDir, "-mindepth", "1", "-delete"], { profile: buildProfile({ runDir: appDir }), cwd: top, env, timeoutMs: 300000, keepOnKill: true });
    fs.rmdirSync(appDir);
  });
  await tryTo(setupDir, () => fs.rmSync(setupDir, { recursive: true, force: true })); // no app code could write here
  if (!fs.existsSync(appDir)) await tryTo(top, () => fs.rmdirSync(top));
}

module.exports = { siteTarget, checkRunsDir, pilotSecrets, testOnSite, stopSites, lockBench, STALE_ACCOUNTS };
