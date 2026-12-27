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
  put(path.join(f.bin, "redis-server"), `#!${process.execPath}\nrequire("net").createServer().listen(Number(process.argv[3]), "127.0.0.1");\n`, 0o755);
  f.site = (agent, ...args) => f.run(agent, ...f.app(), ...args);
  f.pilotCalls = () => (fs.existsSync(path.join(f.bench, "calls")) ? fs.readFileSync(path.join(f.bench, "calls"), "utf8").trim().split("\n") : []);
  f.siteLog = () => fs.readFileSync(path.join(f.runs, "src-issue-7.site.log"), "utf8");
  f.leftovers = () => fs.readdirSync(path.join(f.bench, "sites")).filter((n) => n.startsWith("run-")).concat(fs.readdirSync(f.runs).filter((n) => n.includes("-site-")));
  return f;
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
  assert.equal(fs.existsSync(path.join(f.bench, ".frappe-runner.lock")), false);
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
  const secrets = pilotSecrets(siteTarget({ "pilot-bench": "harness-t", "pilot-app": "my_app" }, f.env));
  const port = await new Promise((res) => { const s = net.createServer(); t.after(() => s.close()); s.listen(0, "127.0.0.1", () => res(s.address().port)); });
  assert.equal((await sandboxed(f, `nc -z -w 2 127.0.0.1 ${port}`, { denyRead: secrets })).ok, false);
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

test("a lock left by a dead runner does not block the bench", (t) => {
  const f = pilotFixture(t);
  fs.writeFileSync(path.join(f.bench, ".frappe-runner.lock"), "999999");
  assert.equal(f.site(COMMIT).record.status, "ready");
});
