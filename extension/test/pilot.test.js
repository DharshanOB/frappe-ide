"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const SERVER = path.join(__dirname, "..", "server", "index.js");

// Records every call, so tests can assert exactly what was (not) executed.
const FAKE = (tool) => `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({ tool: "${tool}", args, cwd: process.cwd() }) + "\\n");
if (args[0] === "ls") console.log("\\x1b[90m  NAME\\x1b[0m\\n  \\x1b[90m○\\x1b[0m harness-a");
else if (args.includes("start")) {
  if (process.env.START_FAIL) { console.error("port in use"); process.exit(1); }
  console.log("started " + process.pid);
  setTimeout(() => {}, 60000);
} else console.log("ok " + args.join(" "));
`;

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pilot-test-")));
  const bin = path.join(root, "bin");
  const benches = path.join(root, "benches");
  fs.mkdirSync(bin);
  for (const tool of ["pilot", "bench"]) fs.writeFileSync(path.join(bin, tool), FAKE(tool), { mode: 0o755 });
  const mkbench = (dir, toml = true) => {
    for (const d of ["apps", "sites", "pids"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    if (toml) fs.writeFileSync(path.join(dir, "bench.toml"), "");
    return dir;
  };
  for (const n of ["harness-a", "ssie", "extra"]) mkbench(path.join(benches, n));
  const plain = mkbench(path.join(root, "plain-bench"), false);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, bin, benches, plain, mkbench, calls: path.join(root, "calls.log") };
}

function server(t, fx, env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: fx.root,
    env: { PATH: [fx.bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: fx.root, CALLS: fx.calls, ...env },
  });
  t.after(() => child.kill());
  const waiting = new Map();
  let buf = "", id = 0;
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(m.id)(m.result);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { error: !!r.isError, text: r.content[0].text };
  };
  return { rpc, call };
}

const calls = (fx) => (fs.existsSync(fx.calls) ? fs.readFileSync(fx.calls, "utf8").trim().split("\n").map(JSON.parse) : []);
const bench = (fx, n) => path.join(fx.benches, n);

test("lists the pilot tools and no destructive one", async (t) => {
  const s = server(t, fixture(t));
  const names = (await s.rpc("tools/list")).tools.map((x) => x.name).filter((n) => n.startsWith("pilot_"));
  assert.deepStrictEqual(names.sort(), ["pilot_install_app", "pilot_list_apps", "pilot_list_benches", "pilot_list_site_apps", "pilot_new_site", "pilot_start", "pilot_stop"]);
});

test("pilot_list_benches reports names, writability and plain text", async (t) => {
  const fx = fixture(t);
  const r = await server(t, fx).call("pilot_list_benches");
  const out = JSON.parse(r.text);
  assert.deepStrictEqual(out.benches.map((b) => [b.name, b.writable, b.running]), [["extra", false, false], ["harness-a", true, false], ["ssie", false, false]]);
  assert.ok(!out.pilot_ls.includes("\x1b"));
  assert.match(out.pilot_ls, /harness-a/);
});

test("read-only tools work on any bench", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx);
  assert.ok(!(await s.call("pilot_list_apps", { bench: "ssie" })).error);
  assert.ok(!(await s.call("pilot_list_site_apps", { bench: "ssie", site: "ssie.localhost" })).error);
  assert.deepStrictEqual(calls(fx).map((c) => c.args), [["-b", "ssie", "list-apps"], ["-b", "ssie", "list-site-apps", "ssie.localhost"]]);
});

const MUTATORS = [
  ["pilot_new_site", { site: "a.localhost" }],
  ["pilot_install_app", { site: "a.localhost", app: "erpnext" }],
  ["pilot_start", {}],
  ["pilot_stop", {}],
];

test("mutating tools refuse a bench that is not harness-* or listed", async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(bench(fx, "ssie"), "pids", "bench.pid"), String(process.pid));
  const s = server(t, fx, { FRAPPE_WRITABLE_BENCHES: "other" });
  for (const [name, args] of MUTATORS) {
    const r = await s.call(name, { bench: "ssie", ...args });
    assert.ok(r.error, name);
    assert.match(r.text, /not writable/, name);
  }
  assert.deepStrictEqual(calls(fx), []);
});

test("mutating tools run on harness-* and on benches in FRAPPE_WRITABLE_BENCHES", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx, { FRAPPE_WRITABLE_BENCHES: " extra , x" });
  assert.ok(!(await s.call("pilot_new_site", { bench: "harness-a", site: "a.localhost", apps: ["erpnext"] })).error);
  assert.ok(!(await s.call("pilot_install_app", { bench: "extra", site: "a.localhost", app: "erpnext" })).error);
  assert.deepStrictEqual(calls(fx).map((c) => c.args), [
    ["-b", "harness-a", "new-site", "a.localhost", "--apps", "erpnext"],
    ["-b", "extra", "install-app", "a.localhost", "erpnext"],
  ]);
});

test("a harness-* symlink to another bench is not writable", async (t) => {
  const fx = fixture(t);
  fs.symlinkSync(bench(fx, "ssie"), bench(fx, "harness-link"));
  const s = server(t, fx);
  assert.ok((await s.call("pilot_new_site", { bench: "harness-link", site: "a.localhost" })).error);
  assert.ok((await s.call("frappe_bench", { command: "migrate", site: "a.localhost", bench_path: bench(fx, "harness-link") })).error);
  assert.deepStrictEqual(calls(fx), []);
});

test("bad names are rejected before anything runs", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx, { FRAPPE_WRITABLE_BENCHES: "all" });
  const bad = [
    ["pilot_list_apps", { bench: "../x" }],
    ["pilot_list_apps", { bench: "-b" }],
    ["pilot_list_apps", { bench: "missing" }],
    ["pilot_list_apps", { bench: "all" }],
    ["pilot_start", { bench: "all" }],
    ["pilot_list_site_apps", { bench: "ssie", site: "--help" }],
    ["pilot_new_site", { bench: "harness-a", site: "a b" }],
    ["pilot_new_site", { bench: "harness-a", site: "drop-site" }],
    ["pilot_new_site", { bench: "harness-a", site: "a", apps: ["--x"] }],
    ["pilot_install_app", { bench: "harness-a", site: "a", app: "-b=ssie" }],
    ["pilot_install_app", { bench: "harness-a", site: "a" }],
    ["frappe_bench", { command: "migrate", site: "-b", bench_path: bench(fx, "harness-a") }],
  ];
  for (const [name, args] of bad) assert.ok((await s.call(name, args)).error, name + JSON.stringify(args));
  assert.deepStrictEqual(calls(fx), []);
});

test("frappe_bench goes through pilot for Pilot benches", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx);
  const nested = path.join(bench(fx, "harness-a"), "apps");
  assert.ok(!(await s.call("frappe_bench", { command: "migrate", site: "a.localhost", bench_path: nested })).error);
  assert.ok(!(await s.call("frappe_bench", { command: "build", extra_args: ["--app", "erpnext"], bench_path: bench(fx, "harness-a") })).error);
  assert.ok(!(await s.call("frappe_bench", { command: "list-apps", bench_path: bench(fx, "ssie") })).error);
  assert.ok(!(await s.call("frappe_bench", { command: "list-apps", site: "s.localhost", bench_path: bench(fx, "ssie") })).error);
  assert.ok(!(await s.call("frappe_bench", { command: "version", bench_path: bench(fx, "ssie") })).error);
  assert.deepStrictEqual(calls(fx).map((c) => [c.tool, c.args.join(" ")]), [
    ["pilot", "-b harness-a frappe --site a.localhost migrate"],
    ["pilot", "-b harness-a frappe build --app erpnext"],
    ["pilot", "-b ssie list-apps"],
    ["pilot", "-b ssie frappe --site s.localhost list-apps"],
    ["pilot", "-b ssie frappe version"],
  ]);
});

test("frappe_bench refuses to change a non-writable Pilot bench", async (t) => {
  const fx = fixture(t);
  const foreign = fx.mkbench(path.join(fx.root, "elsewhere", "other-pilot"));
  const s = server(t, fx);
  for (const dir of [bench(fx, "ssie"), foreign]) {
    for (const command of ["migrate", "build", "clear-cache", "run-tests"]) {
      const r = await s.call("frappe_bench", { command, site: "s.localhost", bench_path: dir });
      assert.ok(r.error, command);
      assert.match(r.text, /not writable/);
    }
  }
  assert.deepStrictEqual(calls(fx), []);
});

test("extra_args cannot redirect to another bench or drop a site", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx);
  for (const extra_args of [["-b", "ssie"], ["--bench=ssie"], ["-b=ssie"], ["drop-site"]]) {
    const r = await s.call("frappe_bench", { command: "migrate", site: "a.localhost", extra_args, bench_path: bench(fx, "harness-a") });
    assert.ok(r.error, extra_args.join(" "));
  }
  assert.deepStrictEqual(calls(fx), []);
});

test("frappe_bench uses plain bench outside Pilot", async (t) => {
  const fx = fixture(t);
  const harness = fx.mkbench(path.join(fx.root, "harness-plain"), false);
  const s = server(t, fx, { FRAPPE_WRITABLE_BENCHES: "plain-bench" });
  for (const dir of [harness, fx.plain]) assert.ok(!(await s.call("frappe_bench", { command: "migrate", site: "a.localhost", bench_path: dir })).error);
  assert.deepStrictEqual(calls(fx), [harness, fx.plain].map((cwd) => ({ tool: "bench", args: ["--site", "a.localhost", "migrate"], cwd })));
});

test("frappe_bench only changes a plain bench that is harness-* or listed, by real name", async (t) => {
  const fx = fixture(t);
  const link = path.join(fx.root, "harness-alias");
  fs.symlinkSync(fx.plain, link);
  const s = server(t, fx);
  for (const dir of [fx.plain, link]) {
    for (const command of ["migrate", "build", "clear-cache", "run-tests"]) {
      assert.match((await s.call("frappe_bench", { command, site: "s.localhost", bench_path: dir })).text, /not writable/, command);
    }
  }
  assert.deepStrictEqual(calls(fx), []);
  assert.ok(!(await s.call("frappe_bench", { command: "version", bench_path: fx.plain })).error);
});

test("a bench whose sites or apps point elsewhere is not writable", async (t) => {
  const fx = fixture(t);
  const linked = ["sites", "apps"].flatMap((dir) => [bench(fx, "harness-pilot-" + dir), path.join(fx.root, "harness-plain-" + dir)].map((b) => {
    fx.mkbench(b, b.startsWith(fx.benches));
    fs.rmSync(path.join(b, dir), { recursive: true });
    fs.symlinkSync(path.join(bench(fx, "ssie"), dir), path.join(b, dir));
    return b;
  }));
  const s = server(t, fx);
  for (const b of linked) {
    assert.match((await s.call("frappe_bench", { command: "migrate", site: "s.localhost", bench_path: b })).text, /not writable/, b);
  }
  assert.ok((await s.call("pilot_new_site", { bench: "harness-pilot-sites", site: "a.localhost" })).error);
  assert.deepStrictEqual(calls(fx), []);
});

test("an explicit bench_path that is not a bench is an error, not a fallback", async (t) => {
  const fx = fixture(t);
  const harness = bench(fx, "harness-a");
  const s = server(t, fx, { FRAPPE_BENCH_PATH: harness });
  for (const bench_path of [path.join(fx.root, "nope"), path.join(harness, "typo"), fx.bin]) {
    assert.match((await s.call("frappe_bench", { command: "migrate", site: "a.localhost", bench_path })).text, /No bench found/, bench_path);
  }
  assert.deepStrictEqual(calls(fx), []);
});

const run = (s, fx, command, extra_args) =>
  s.call("frappe_bench", { command, site: "a.localhost", extra_args, bench_path: bench(fx, "harness-a") });

test("extra_args accepts only the flags listed for each command", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx);
  const good = [
    ["migrate", ["--skip-failing", "--skip-search-index"]],
    ["build", ["--app", "erpnext", "--apps=frappe,erpnext", "--force", "--production"]],
    ["run-tests", ["--app=erpnext", "--module", "a.b.test_c", "--doctype", "ToDo", "--module-def", "Core", "--test", "test_x", "--case=TestX", "--failfast", "--skip-before-tests", "--test-category", "unit"]],
  ];
  for (const [command, extra] of good) {
    const r = await run(s, fx, command, extra);
    assert.ok(!r.error, command + ": " + r.text);
  }
  assert.strictEqual(calls(fx).length, good.length);
});

test("extra_args rejects everything else, on Pilot and plain benches", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx, { FRAPPE_WRITABLE_BENCHES: "plain-bench" });
  const bad = [
    ["run-tests", ["--junit-xml-output=../../ssie/sites/common_site_config.json"]],
    ["run-tests", ["--junit-xml-output", "../../ssie/bench.toml"]],
    ["run-tests", ["--coverage"]],
    ["run-tests", ["--app", "../x"]],
    ["run-tests", ["--app=/etc"]],
    ["run-tests", ["--app"]],
    ["run-tests", ["--app="]],
    ["run-tests", ["--app", "--failfast"]],
    ["run-tests", ["--failfast=1"]],
    ["run-tests", ["--failfast", "x"]],
    ["run-tests", ["erpnext"]],
    ["run-tests", ["--app", "drop-site"]],
    ["migrate", ["--app", "erpnext"]],
    ["clear-cache", ["--force"]],
    ["version", ["--format"]],
    ["list-apps", ["--format=json"]],
    ["build", [1]],
    ["build", "--force"],
  ];
  for (const [command, extra_args] of bad) {
    for (const bench_path of [bench(fx, "harness-a"), fx.plain]) {
      const r = await s.call("frappe_bench", { command, site: "a.localhost", extra_args, bench_path });
      assert.match(r.text, /extra_args/, command + " " + JSON.stringify(extra_args));
    }
  }
  assert.deepStrictEqual(calls(fx), []);
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("pilot_start returns while the bench runs, refuses a second start, and can be stopped", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx);
  const r = await s.call("pilot_start", { bench: "harness-a" });
  assert.ok(!r.error, r.text);
  const { pid, log } = JSON.parse(r.text);
  t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  assert.ok(alive(pid));
  assert.match(fs.readFileSync(log, "utf8"), /started/);
  assert.deepStrictEqual(await s.rpc("ping"), {});
  assert.match((await s.call("pilot_start", { bench: "harness-a" })).text, /already/);
  // No pid file yet (still booting): stop ends the process this server started.
  assert.ok(!(await s.call("pilot_stop", { bench: "harness-a" })).error);
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((done) => setTimeout(done, 100));
  assert.ok(!alive(pid));
  assert.deepStrictEqual(calls(fx).map((c) => c.args), [["-b", "harness-a", "start"]]);
});

test("pilot_start refuses a bench that already has a live pid file", async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(bench(fx, "harness-a"), "pids", "bench.pid"), String(process.pid));
  const r = await server(t, fx).call("pilot_start", { bench: "harness-a" });
  assert.match(r.text, /already running/);
  assert.deepStrictEqual(calls(fx), []);
});

test("pilot_start reports an early failure", async (t) => {
  const fx = fixture(t);
  const r = await server(t, fx, { START_FAIL: "1" }).call("pilot_start", { bench: "harness-a" });
  assert.ok(r.error);
  assert.match(r.text, /port in use/);
});

test("pilot_stop runs pilot only when the bench has a live pid", async (t) => {
  const fx = fixture(t);
  const s = server(t, fx);
  assert.match((await s.call("pilot_stop", { bench: "harness-a" })).text, /not running/);
  assert.deepStrictEqual(calls(fx), []);
  // A stale pid file: pilot stop must not run either.
  fs.writeFileSync(path.join(bench(fx, "harness-a"), "pids", "bench.pid"), String(require("child_process").spawnSync("true").pid));
  assert.match((await s.call("pilot_stop", { bench: "harness-a" })).text, /not running/);
  assert.deepStrictEqual(calls(fx), []);
  fs.writeFileSync(path.join(bench(fx, "harness-a"), "pids", "bench.pid"), "1");
  assert.ok(!(await s.call("pilot_stop", { bench: "harness-a" })).error);
  assert.deepStrictEqual(calls(fx).map((c) => c.args), [["-b", "harness-a", "stop"]]);
});

test("the extension embeds and writes every server file", () => {
  const lib = fs.readFileSync(path.join(__dirname, "..", "src", "lib.rs"), "utf8");
  for (const f of fs.readdirSync(path.join(__dirname, "..", "server"))) {
    assert.ok(lib.includes(`include_str!("../server/${f}")`), f + " not embedded");
    assert.ok(lib.includes(`"frappe-mcp/${f}"`), f + " not written");
  }
});

test("a bench_path inside a Pilot bench cannot borrow another directory's name", async (t) => {
  const fx = fixture(t);
  const nested = fx.mkbench(path.join(bench(fx, "ssie"), "harness-x"), false);
  const link = path.join(bench(fx, "ssie"), "harness-link");
  fs.symlinkSync(fx.mkbench(path.join(fx.root, "harness-z"), false), link);
  const inHarness = fx.mkbench(path.join(bench(fx, "harness-a"), "harness-y"), false);
  const s = server(t, fx);
  for (const bench_path of [nested, link, inHarness]) {
    const r = await s.call("frappe_bench", { command: "migrate", site: "a.localhost", bench_path });
    assert.match(r.text, /not writable/, bench_path);
  }
  assert.deepStrictEqual(calls(fx), []);
});

test("site commands refuse a site that resolves outside the bench", async (t) => {
  const fx = fixture(t);
  const foreign = path.join(bench(fx, "ssie"), "sites", "ssie.localhost");
  fs.mkdirSync(foreign);
  const plain = fx.mkbench(path.join(fx.root, "harness-plain"), false);
  for (const b of [bench(fx, "harness-a"), plain]) {
    fs.mkdirSync(path.join(b, "sites", "own.localhost"));
    fs.symlinkSync("own.localhost", path.join(b, "sites", "alias.localhost"));
  }
  const s = server(t, fx);
  const migrate = (b, site) => s.call("frappe_bench", { command: "migrate", site, bench_path: b });
  for (const b of [bench(fx, "harness-a"), plain]) {
    for (const site of ["own.localhost", "alias.localhost", "all"]) assert.ok(!(await migrate(b, site)).error, site);
  }
  const before = calls(fx).length;
  for (const b of [bench(fx, "harness-a"), plain]) {
    fs.symlinkSync(foreign, path.join(b, "sites", "x.localhost"));
    fs.symlinkSync(path.join(fx.root, "gone"), path.join(b, "sites", "dangling.localhost"));
    for (const site of ["x.localhost", "dangling.localhost", "all"]) assert.match((await migrate(b, site)).text, /outside the bench/, site);
  }
  for (const [name, args] of [["pilot_install_app", { app: "erpnext" }], ["pilot_new_site", {}]]) {
    assert.match((await s.call(name, { bench: "harness-a", site: "x.localhost", ...args })).text, /outside the bench/, name);
  }
  assert.strictEqual(calls(fx).length, before);
});
