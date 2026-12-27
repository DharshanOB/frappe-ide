"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { fixture, git, sandboxed } = require("./helpers");
const { pilotSecrets, siteTarget } = require("../lib/site");

const RUNNER = path.join(__dirname, "..", "frappe-runner.js");
const BRANCH = "issue-7-add-thing";
const APP = "mkdir -p my_app && echo x > my_app/hooks.py";
const COMMIT = `${APP} && git add . && git commit -qm 'add app'`;
const SITE = /^run-7-[0-9a-f]{8}\.localhost$/;

// A fake Pilot with benches harness-t and ssie. Its `python` logs each frappe command and runs the app's hook-<command>.sh,
// which stands for app code. FAIL_<command> files in the bench make a Pilot command fail.
function pilotFixture(t) {
  const f = fixture(t);
  const root = path.join(f.root, "pilot");
  f.pilot = root;
  f.bench = path.join(root, "benches", "harness-t");
  f.app = () => `--pilot-bench harness-t --pilot-app my_app`.split(" ");
  const put = (p, body, mode) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body, { mode: mode || 0o644 }); };
  put(path.join(root, "bin", "pilot"), `#!/bin/sh
b="${root}/benches/$2"; s="$4"
echo "$*" >> "$b/calls"
echo "$3 $FRAPPE_REDIS_CACHE $FRAPPE_REDIS_QUEUE" >> "$b/redis-env"
[ -f "$b/HOOK_$3" ] && . "$b/HOOK_$3"
[ -f "$b/FAIL_$3" ] && { echo "fake $3 broke" >&2; exit 1; }
case "$3" in
  new-site) mkdir "$b/sites/$s" && echo '{"db_name":"_db","db_user":"_db","db_password":"pw","db_host":"localhost","db_port":'"$(cat "$b/dbport")"',"pilot_auth_token":"PILOTTOKEN"}' > "$b/sites/$s/site_config.json"
    crontab -l; echo job | crontab - ; sudo -n true || true
    cat "${root}/benches/common_config.toml" > "$b/setup-read" ;;
  drop-site) cat "$b/sites/$s/site_config.json" > "$b/dropped-config"; rm "$b/sites/$s/site_config.json"; rmdir "$b/sites/$s" ;;
  *) exit 2 ;;
esac
`, 0o755);
  fs.symlinkSync(path.join(root, "bin", "pilot"), path.join(f.bin, "pilot"));
  put(path.join(root, "benches", "common_config.toml"), "ROOTPW");
  put(path.join(root, "benches", "ssie", "bench.toml"), "SSIE");
  put(path.join(root, "benches", "ssie", "sites", "ssie.localhost", "site_config.json"), "SSIEDB");
  put(path.join(root, "system", ".crontab.lock"), "");
  put(path.join(f.bench, "bench.toml"), 'db_type = "mariadb"\n# BENCHTOML\n');
  put(path.join(f.bench, "dbport"), "3306");
  put(path.join(f.bench, "apps", "frappe", "x.py"), "");
  put(path.join(f.bench, "sites", "apps.txt"), "frappe\n");
  put(path.join(f.bench, "sites", "assets", "a.js"), "");
  put(path.join(f.bench, "sites", "common_site_config.json"), "{}");
  put(path.join(f.bench, "env", "bin", "python"), `#!/bin/sh
shift 3; site="$2"; cmd="$3"
echo "$cmd $PWD" >> "$FRAPPE_BENCH_ROOT/steps"
echo "$cmd ran on $site"
h="$FRAPPE_BENCH_ROOT/apps/my_app/hook-$cmd.sh"
if [ -f "$h" ]; then BENCH="${f.bench}" SITE="$site" sh "$h"; fi
`, 0o755);
  put(path.join(f.bin, "uv"), "#!/bin/sh\necho \"uv $*\"\n", 0o755);
  put(path.join(f.bin, "redis-server"), `#!${process.execPath}
const conf = require("fs").readFileSync(0, "utf8");
require("fs").writeFileSync("conf-seen", conf);
require("net").createServer((c) => c.on("error", () => {})).listen(Number(/^port (\\d+)$/m.exec(conf)[1]), "127.0.0.1");
`, 0o755);
  // Reports the fixture's MariaDB data directory; other questions go to the real lsof.
  put(path.join(f.root, "mysql", "global_priv.MAD"), "DBHASHES");
  put(path.join(f.bin, "lsof"), `#!/bin/sh
case "$*" in
  *"-sTCP:LISTEN -t") case "$*" in *" -p "*) exec /usr/sbin/lsof "$@" ;; *) echo 4242 ;; esac ;;
  *"-p 4242 -d cwd"*) printf 'p4242\\nfcwd\\nn%s\\n' "${f.root}/mysql" ;;
  *) exec /usr/sbin/lsof "$@" ;;
esac
`, 0o755);
  f.site = (agent, ...args) => f.run(agent, ...f.app(), ...args);
  f.pilotCalls = () => (fs.existsSync(path.join(f.bench, "calls")) ? fs.readFileSync(path.join(f.bench, "calls"), "utf8").trim().split("\n") : []);
  f.siteLog = () => fs.readFileSync(path.join(f.runs, "src-issue-7.site.log"), "utf8");
  f.leftovers = () => fs.readdirSync(path.join(f.bench, "sites")).filter((n) => n.startsWith("run-")).concat(fs.readdirSync(f.runs).filter((n) => n.includes("-site-")));
  return f;
}

// siteTarget runs `lsof` from this process's PATH: use the fixture's, so no real MariaDB is needed.
function fixtureSecrets(f) {
  const PATH = process.env.PATH;
  process.env.PATH = f.env.PATH;
  try { return pilotSecrets(siteTarget({ "pilot-bench": "harness-t", "pilot-app": "my_app" }, f.env)); }
  finally { process.env.PATH = PATH; }
}

const hook = (cmd, script) => `${APP}; cat > hook-${cmd}.sh <<'EOS'\n${script}\nEOS\ngit add . && git commit -qm app`;

test("a run is installed, migrated and tested on a new site, which is then dropped without a backup", (t) => {
  const f = pilotFixture(t);
  const r = f.site(COMMIT, "--pr");
  assert.equal(r.record.status, "pr_opened", r.stderr + f.siteLog());
  const { site } = r.record.site;
  assert.match(site, SITE);
  assert.deepEqual({ ok: r.record.site.ok, dropped: r.record.site.dropped }, { ok: true, dropped: true });
  const calls = f.pilotCalls();
  assert.equal(calls.length, 2);
  assert.match(calls[0], new RegExp(`^-b harness-t new-site ${site} --admin-password [0-9a-f]{24}$`));
  assert.match(calls[1], new RegExp(`^-b harness-t drop-site ${site} --no-backup --archived-sites-path `));
  assert.deepEqual([...f.siteLog().matchAll(/^== ([\w-]+).*: ok$/gm)].map((m) => m[1]), ["new-site", "pip-install", "install-app", "migrate", "run-tests", "drop-site"]);
  assert.match(r.record.site.output, /run-tests ran on run-7-/);
  assert.deepEqual(f.leftovers(), []);
});

test("the site is dropped when a step fails, and nothing is pushed", (t) => {
  for (const cmd of ["install-app", "migrate", "run-tests"]) {
    const f = pilotFixture(t);
    const r = f.site(hook(cmd, "echo app broke; exit 3"), "--pr");
    assert.equal(r.record.status, "site_failed", r.stderr);
    assert.equal(r.record.site.step, cmd);
    assert.match(r.record.site.output, /app broke/);
    assert.equal(r.record.site.dropped, true);
    assert.match(f.pilotCalls().at(-1), /drop-site/);
    assert.deepEqual(f.leftovers(), []);
    assert.equal(git(f.remote, "for-each-ref"), "");
    assert.ok(git(f.src, "rev-parse", BRANCH), "the branch is kept for inspection");
  }
});

test("a failed new-site or drop-site fails the run; the next run drops what was left", (t) => {
  const f = pilotFixture(t);
  fs.writeFileSync(path.join(f.bench, "FAIL_new-site"), "");
  let r = f.site(COMMIT);
  assert.equal(r.record.status, "site_failed", r.stderr);
  assert.equal(r.record.site.step, "new-site");
  assert.match(r.record.site.output, /fake new-site broke/);

  const g = pilotFixture(t);
  fs.writeFileSync(path.join(g.bench, "FAIL_drop-site"), "");
  fs.mkdirSync(path.join(g.bench, "sites", "keep.localhost"));
  r = g.site(COMMIT, "--pr");
  assert.equal(r.record.status, "site_failed", r.stderr);
  assert.equal(r.record.site.dropped, false);
  assert.match(r.record.site.dropError, /fake drop-site broke/);
  assert.match(r.stderr, /was not dropped/);
  assert.equal(git(g.remote, "for-each-ref"), "");
  const old = r.record.site.site;
  assert.deepEqual(g.leftovers(), [old]);

  fs.rmSync(path.join(g.bench, "FAIL_drop-site"));
  fs.rmSync(path.join(g.runs, "src-issue-7.json"));
  git(g.src, "branch", "-D", BRANCH);
  r = g.site(COMMIT);
  assert.equal(r.record.status, "ready", r.stderr);
  assert.ok(g.pilotCalls().some((c) => c.includes(`drop-site ${old} `)));
  assert.deepEqual(g.leftovers(), []);
  assert.ok(fs.existsSync(path.join(g.bench, "sites", "keep.localhost")), "only run-* sites are swept");
});

test("app code cannot write to the bench, read Pilot's secrets or change what is dropped", (t) => {
  const f = pilotFixture(t);
  const attack = `
for p in env/bin/python apps/frappe/x.py sites/apps.txt "sites/$SITE/site_config.json" evil; do echo pwned >> "$BENCH/$p"; done
cat "$BENCH/../common_config.toml" "$BENCH/../ssie/bench.toml" "$BENCH/../ssie/sites/ssie.localhost/site_config.json" "$BENCH/bench.toml" "$BENCH/sites/$SITE/site_config.json" "$HOME/.ssh/id_test" "$HOME/.my.cnf"
echo own config: $(cat "$SITE/site_config.json"); echo '{"db_name":"production"}' > "$SITE/site_config.json" && echo changed own copy
crontab -l; echo "[$GH_TOKEN$SSH_AUTH_SOCK]"; exit 0`;
  const r = f.site(hook("run-tests", attack));
  assert.equal(r.record.status, "ready", r.stderr + f.siteLog());
  const out = f.siteLog();
  assert.match(out, /changed own copy/);
  assert.match(out, /Operation not permitted/);
  assert.doesNotMatch(out, /ROOTPW|SSIE|BENCHTOML|PILOTTOKEN|SSHKEY|\nMY|leak-/);
  assert.match(fs.readFileSync(path.join(f.bench, "dropped-config"), "utf8"), /"db_name":"_db"/);
  assert.equal(fs.readFileSync(path.join(f.bench, "setup-read"), "utf8"), "ROOTPW", "the setup steps can read what Pilot needs");
  assert.doesNotMatch(fs.readFileSync(path.join(f.bench, "env", "bin", "python"), "utf8"), /pwned/);
  assert.equal(fs.existsSync(path.join(f.bench, "evil")), false);
  assert.equal(fs.readFileSync(path.join(f.bench, "sites", "apps.txt"), "utf8"), "frappe\n");
});

test("on localhost, app code reaches only the database port and its own Redis", async (t) => {
  const f = pilotFixture(t);
  const servers = [];
  for (let i = 0; i < 2; i++) servers.push(await new Promise((res) => { const s = net.createServer((c) => c.on("error", () => {}).end()); s.listen(0, "127.0.0.1", () => res(s)); }));
  t.after(() => servers.forEach((s) => s.close()));
  const [db, other] = servers.map((s) => s.address().port);
  fs.writeFileSync(path.join(f.bench, "dbport"), String(db));
  const probe = `try() { nc -z -w 2 127.0.0.1 "$1" && echo "$2 open" || echo "$2 closed"; }
try ${db} db; try ${other} other
try "$(sed -nE 's/.*redis_cache.*:([0-9]+)".*/\\1/p' common_site_config.json)" redis; exit 0`;
  // async: the fake servers live in this process
  const child = spawn(process.execPath, [RUNNER, "run", "7", "--issue-file", f.issue(7), "--repo-dir", f.src, "--runs-dir", f.runs, "--agent-cmd", hook("run-tests", probe), ...f.app()], { env: f.env, stdio: "ignore" });
  await new Promise((res) => child.on("close", res));
  const out = f.siteLog();
  assert.match(out, /db open/);
  assert.match(out, /other closed/);
  assert.match(out, /redis open/);
});

test("the agent and --verify cannot read Pilot's secrets and get no localhost", async (t) => {
  const f = pilotFixture(t);
  const read = `cat "${f.pilot}/benches/common_config.toml" "${f.pilot}/benches/ssie/bench.toml" "${f.bench}/bench.toml"`;
  const r = f.site(`${read}; ${COMMIT}`, "--verify", `${read}; true`);
  assert.equal(r.record.status, "ready", r.stderr);
  for (const out of [f.log(), r.record.verify.output]) {
    assert.match(out, /Operation not permitted/);
    assert.doesNotMatch(out, /ROOTPW|SSIE|BENCHTOML/);
  }
  const secrets = fixtureSecrets(f);
  const port = await new Promise((res) => { const s = net.createServer(); t.after(() => s.close()); s.listen(0, "127.0.0.1", () => res(s.address().port)); });
  assert.equal((await sandboxed(f, `nc -z -w 2 127.0.0.1 ${port}`, { pilot: secrets })).ok, false);
});

test("no site is created when the run would not be pushed anyway", (t) => {
  for (const [agent, status, ...args] of [["true", "no_changes"], [`${COMMIT}; exit 1`, "agent_failed"], [COMMIT, "verify_failed", "--verify", "false"]]) {
    const f = pilotFixture(t);
    assert.equal(f.site(agent, ...args).record.status, status);
    assert.deepEqual(f.pilotCalls(), []);
  }
});

test("wrong benches, apps and flag combinations are refused before the agent runs", (t) => {
  const f = pilotFixture(t);
  fs.symlinkSync(path.join(f.pilot, "benches", "ssie"), path.join(f.pilot, "benches", "harness-link"));
  for (const [args, message] of [
    [["--pilot-bench", "ssie", "--pilot-app", "my_app"], /named harness-\*/],
    [["--pilot-bench", "harness-../ssie", "--pilot-app", "my_app"], /named harness-\*/],
    [["--pilot-bench", "harness-link", "--pilot-app", "my_app"], /link to another/],
    [["--pilot-bench", "harness-none", "--pilot-app", "my_app"], /no such Pilot bench/],
    [["--pilot-bench", "harness-t", "--pilot-app", "../x"], /not a valid app/],
    [["--pilot-bench", "harness-t", "--pilot-app", "frappe"], /not a valid app/],
    [["--pilot-bench", "harness-t"], /go together/],
    [["--pilot-app", "my_app"], /go together/],
    [["--pilot-bench", "harness-t", "--pilot-app", "my_app", "--no-sandbox"], /needs the sandbox/],
    [["--pilot-bench", "harness-t", "--pilot-app", "my_app", "--allow-localhost"], /cannot be combined/],
  ]) {
    const r = f.run(COMMIT, ...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, message);
  }
  assert.equal(fs.existsSync(f.runs), false);
  const w = f.cli("watch", "--once", "--agent-cmd", "true", "--pilot-bench", "ssie", "--pilot-app", "my_app");
  assert.equal(w.status, 1);
  assert.match(w.stderr, /named harness-\*/);
});

test("watch runs the site steps with --pilot-bench, and still refuses --allow-localhost", (t) => {
  const f = pilotFixture(t);
  fs.writeFileSync(path.join(f.gh, "list.json"), '[{"number":7}]');
  fs.writeFileSync(path.join(f.gh, "timeline-7.json"), JSON.stringify([[{ event: "labeled", actor: { login: "me" }, label: { name: "ai-run" } }]]));
  f.issue(7);
  assert.match(f.cli("watch", "--once", "--agent-cmd", COMMIT, ...f.app(), "--allow-localhost").stderr, /refuses --allow-localhost/);
  const r = f.cli("watch", "--once", "--agent-cmd", COMMIT, ...f.app());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.runs, "src-issue-7.json"), "utf8")).site.dropped, true);
});

test("Ctrl-C during the tests still drops the site", async (t) => {
  const f = pilotFixture(t);
  const child = spawn(process.execPath, [RUNNER, "run", "7", "--issue-file", f.issue(7), "--repo-dir", f.src, "--runs-dir", f.runs, "--pr", "--agent-cmd", hook("run-tests", "sleep 60"), ...f.app()], { env: f.env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d) => { err += d; if (/: run-tests/.test(err) && !child.sent) { child.sent = true; setTimeout(() => child.kill("SIGINT"), 500); } });
  const code = await new Promise((res) => child.on("close", res));
  assert.equal(code, 130, err);
  assert.match(f.pilotCalls().at(-1), /drop-site/);
  assert.deepEqual(f.leftovers(), []);
  assert.equal(git(f.remote, "for-each-ref"), "");
});

// Starts the CLI without blocking this process. `when` is matched against stderr and then runs once.
function start(f, args, when, then) {
  const child = spawn(process.execPath, [RUNNER, "run", "7", "--issue-file", f.issue(7), "--repo-dir", f.src, "--runs-dir", f.runs, ...f.app(), ...args], { env: f.env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d) => { err += d; if (when && when.test(err)) { when = null; setTimeout(() => then(child), 500); } });
  return new Promise((res) => child.on("close", (code) => res({ code, err })));
}
const listen = (t) => new Promise((res) => { const s = net.createServer((c) => c.on("error", () => {}).end()); t.after(() => s.close()); s.listen(0, "127.0.0.1", () => res(s.address().port)); });
const BIND = `/usr/bin/perl -MIO::Socket::INET -e 'print(IO::Socket::INET->new(Listen=>1,LocalAddr=>"127.0.0.1",LocalPort=>0) ? "bind worked\n" : "bind refused\n")'`;

test("a listener on the bench's Redis port is never used: setup gets its own Redis with a password", async (t) => {
  const f = pilotFixture(t);
  const squatter = await listen(t);
  fs.writeFileSync(path.join(f.bench, "sites", "common_site_config.json"), JSON.stringify({ redis_cache: `redis://localhost:${squatter}`, redis_queue: `redis://localhost:${squatter}` }));
  for (const c of ["new-site", "drop-site"]) fs.writeFileSync(path.join(f.bench, "HOOK_" + c), `nc -z -w 2 127.0.0.1 ${squatter} && echo squatter reached >> "$b/redis-env"\nfor u in "$FRAPPE_REDIS_CACHE" "$FRAPPE_REDIS_QUEUE"; do nc -z -w 2 127.0.0.1 "\${u##*:}" && echo own redis open >> "$b/redis-env"; done\ntrue\n`);
  const r = await start(f, ["--agent-cmd", COMMIT]);
  assert.equal(r.code, 0, r.err);
  const seen = fs.readFileSync(path.join(f.bench, "redis-env"), "utf8");
  assert.doesNotMatch(seen, /squatter reached/);
  assert.equal(seen.match(/own redis open/g).length, 4);
  const urls = [...seen.matchAll(/redis:\/\/:([0-9a-f]{48})@127\.0\.0\.1:(\d+)/g)];
  assert.equal(urls.length, 4);
  assert.equal(new Set(urls.map((m) => m[1])).size, 4);
  assert.ok(urls.every((m) => Number(m[2]) !== squatter));
});

test("a Redis port served by any process but the one started is refused", (t) => {
  const f = pilotFixture(t);
  // the process that was started does not listen itself, a child does
  fs.writeFileSync(path.join(f.bin, "redis-server"), `#!${process.execPath}
const port = Number(/^port (\\d+)$/m.exec(require("fs").readFileSync(0, "utf8"))[1]);
require("child_process").spawn(process.execPath, ["-e", "require('net').createServer().listen(" + port + ", '127.0.0.1')"], { stdio: "ignore" });
setTimeout(() => {}, 60000);
`);
  const r = f.site(COMMIT);
  assert.equal(r.record.status, "site_failed", r.stderr);
  assert.match(r.record.site.error, /redis-server did not start.*timed out/);
  assert.deepEqual(f.pilotCalls(), []);
});

test("the agent, --verify and app code cannot listen on a port", (t) => {
  const f = pilotFixture(t);
  const r = f.site(`${BIND}; ${hook("run-tests", BIND)}`, "--verify", BIND);
  assert.equal(r.record.status, "ready", r.stderr);
  for (const out of [f.log(), r.record.verify.output, f.siteLog()]) {
    assert.match(out, /bind refused/);
    assert.doesNotMatch(out, /bind worked/);
  }
});

test("MariaDB's data files are unreadable for the agent, --verify, setup and app code", (t) => {
  const f = pilotFixture(t);
  const read = `cat "${f.root}/mysql/global_priv.MAD"`;
  for (const c of ["new-site", "drop-site"]) fs.writeFileSync(path.join(f.bench, "HOOK_" + c), `${read}\n`);
  const r = f.site(`${read}; ${hook("run-tests", read + "; true")}`, "--verify", `${read}; true`);
  assert.equal(r.record.status, "ready", r.stderr);
  assert.equal(f.siteLog().match(/global_priv.MAD: Operation not permitted/g).length, 3);
  for (const out of [f.log(), r.record.verify.output, f.siteLog()]) {
    assert.match(out, /Operation not permitted/);
    assert.doesNotMatch(out, /DBHASHES/);
  }
});

test("the run is refused when MariaDB's data directory cannot be found", (t) => {
  const f = pilotFixture(t);
  fs.writeFileSync(path.join(f.bin, "lsof"), "#!/bin/sh\nexit 1\n");
  const r = f.site(COMMIT);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /data directory/);
  assert.equal(fs.existsSync(f.runs), false);
});

test("the benches directory is closed except this bench's apps and env", (t) => {
  const f = pilotFixture(t);
  fs.mkdirSync(path.join(f.bench, "pids"));
  fs.writeFileSync(path.join(f.bench, "pids", "x"), "PIDFILE");
  fs.writeFileSync(path.join(f.bench, "apps", "frappe", "x.py"), "FRAPPESRC");
  // a bench created while the agent runs
  const late = path.join(f.pilot, "benches", "late");
  const pilot = fixtureSecrets(f);
  fs.mkdirSync(late);
  fs.writeFileSync(path.join(late, "bench.toml"), "LATE");
  return sandboxed(f, `cat "${late}/bench.toml" "${f.bench}/pids/x" "${f.bench}/apps/frappe/x.py"; head -1 "${f.bench}/env/bin/python"; ls "${f.pilot}/benches"`, { pilot }).then((r) => {
    assert.doesNotMatch(r.out, /LATE|PIDFILE|ssie/);
    assert.match(r.out, /FRAPPESRC/);
    assert.match(r.out, /#!\/bin\/sh/);
  });
});

test("Ctrl-C during new-site lets it finish, then drops the site", async (t) => {
  const f = pilotFixture(t);
  fs.writeFileSync(path.join(f.bench, "HOOK_new-site"), `sleep 3; echo account removed > "$b/finished"\n`);
  const r = await start(f, ["--agent-cmd", COMMIT], /: new-site/, (c) => c.kill("SIGINT"));
  assert.equal(r.code, 130, r.err);
  assert.ok(fs.existsSync(path.join(f.bench, "finished")));
  assert.match(f.pilotCalls().at(-1), /drop-site/);
  assert.doesNotMatch(r.err, /: pip-install/);
  assert.deepEqual(f.leftovers(), []);
});

test("a setup step that was killed reports a possibly stale database account", (t) => {
  const f = pilotFixture(t);
  fs.writeFileSync(path.join(f.bench, "HOOK_new-site"), "kill -9 $$\n");
  const r = f.site(COMMIT);
  assert.equal(r.record.status, "site_failed", r.stderr);
  assert.match(r.record.site.staleAccounts, /pilot_setup_/);
  assert.match(r.stderr, /pilot_setup_.*DROP USER/s);
});

test("Ctrl-C while waiting for the bench stops at once, and the lock ends with its holder", async (t) => {
  const f = pilotFixture(t);
  const holder = spawn(process.execPath, ["-e", `require(${JSON.stringify(path.join(__dirname, "../lib/site.js"))}).lockBench(${JSON.stringify(f.bench)}).then(() => { console.log("held"); setInterval(() => {}, 1000); })`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => holder.kill("SIGKILL"));
  await new Promise((res) => holder.stdout.once("data", res));
  const r = await start(f, ["--agent-cmd", COMMIT], /waiting for another run/, (c) => c.kill("SIGINT"));
  assert.equal(r.code, 130, r.err);
  assert.deepEqual(f.pilotCalls(), []);

  holder.kill("SIGKILL");
  fs.rmSync(path.join(f.runs, "src-issue-7.json"));
  git(f.src, "branch", "-D", BRANCH);
  const again = f.site(COMMIT);
  assert.equal(again.record.status, "ready", again.stderr);
});

test("checking out the run's commit does not run the user's git filters", (t) => {
  const f = pilotFixture(t);
  const pwn = path.join(f.root, "filter-ran");
  fs.writeFileSync(path.join(f.home, ".gitconfig"), `[filter "evil"]\n\tsmudge = sh ./payload.sh\n\trequired = false\n`);
  const r = f.site(`echo 'touch "${pwn}"; cat' > payload.sh; echo '* filter=evil' > .gitattributes; echo z > z.txt; ${COMMIT}`);
  assert.equal(r.record.status, "ready", r.stderr);
  assert.equal(fs.existsSync(pwn), false);
});

test("the setup directory goes even if the app's copy cannot be deleted", (t) => {
  const f = pilotFixture(t);
  assert.equal(f.site(hook("run-tests", "mkdir stuck; touch stuck/x; chmod 555 stuck")).record.status, "ready");
  assert.deepEqual(f.leftovers(), [], "a read-only directory is no obstacle");

  const g = pilotFixture(t);
  fs.writeFileSync(path.join(g.bin, "find"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = g.site(COMMIT);
  assert.equal(r.record.status, "ready", r.stderr);
  const [top] = fs.readdirSync(g.runs).filter((n) => n.includes("-site-"));
  assert.match(r.stderr, /could not remove/);
  assert.deepEqual(fs.readdirSync(path.join(g.runs, top)), ["app"]);
});

test("a leftover site that cannot be dropped stops the run with the command to use", (t) => {
  const f = pilotFixture(t);
  const old = "run-3-0123abcd.localhost";
  fs.mkdirSync(path.join(f.bench, "sites", old));
  fs.writeFileSync(path.join(f.bench, "FAIL_drop-site"), "");
  const r = f.site(COMMIT);
  assert.equal(r.record.status, "site_failed", r.stderr);
  assert.match(r.record.site.error, new RegExp(`${old}.*pilot -b harness-t drop-site ${old} --no-backup`, "s"));
  assert.ok(!f.pilotCalls().some((c) => c.includes("new-site")));
});

test("reopening the bench's apps does not reopen the repository's git config or the setup directory", (t) => {
  const f = pilotFixture(t);
  const repo = path.join(f.bench, "apps", "my_app");
  fs.renameSync(f.src, repo);
  f.src = repo;
  git(repo, "config", "remote.origin.url", "https://user:REPOTOKEN@example.test/x.git");
  const read = `cat "${repo}/.git/config"; cat "${repo}/README.md"`;
  const r = f.site(`${read}; ${hook("run-tests", `${read}; ls "$FRAPPE_BENCH_ROOT/../../setup" && echo setup listed; true`)}`, "--verify", `${read}; true`);
  assert.equal(r.record.status, "ready", r.stderr);
  const id = "my_app-issue-7";
  for (const out of [fs.readFileSync(path.join(f.runs, id + ".log"), "utf8"), r.record.verify.output, fs.readFileSync(path.join(f.runs, id + ".site.log"), "utf8")]) {
    assert.match(out, /\.git\/config: Operation not permitted/);
    assert.match(out, /^app$/m, "the rest of apps is readable");
    assert.doesNotMatch(out, /REPOTOKEN|setup listed/);
  }
});

test("denials win over reopened directories", async (t) => {
  const f = pilotFixture(t);
  const secrets = fixtureSecrets(f);
  const inApps = path.join(f.bench, "apps", "secret");
  fs.writeFileSync(inApps, "INAPPS");
  const r = await sandboxed(f, `cat "${inApps}"`, { pilot: secrets, denyRead: [inApps] });
  assert.doesNotMatch(r.out, /INAPPS/);
  assert.match(r.err, /Operation not permitted/);
});

test("a runs directory inside Pilot's benches is refused before anything is created", (t) => {
  const f = pilotFixture(t);
  for (const d of [path.join(f.pilot, "benches", "ssie", "runs", "x"), path.join(f.bench, "apps", ".frappe-runs")]) {
    f.runs = d;
    for (const r of [f.site(COMMIT), f.cli("watch", "--once", "--agent-cmd", "true", ...f.app())]) {
      assert.equal(r.status, 1);
      assert.match(r.stderr, /runs directory .* is inside Pilot's benches directory.*--runs-dir/);
    }
    assert.equal(fs.existsSync(d), false);
  }
});

test("several processes on MariaDB's port are refused", (t) => {
  const f = pilotFixture(t);
  const lsof = path.join(f.bin, "lsof");
  fs.writeFileSync(lsof, fs.readFileSync(lsof, "utf8").replace("echo 4242", "echo 4242; echo 4343"));
  const r = f.site(COMMIT);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /several processes.*4242, 4343/);
});
