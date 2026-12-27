"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { fixture, server, calls, bench } = require("./helpers");

const WRAPPER = path.join(__dirname, "..", "..", "scripts", "frappe");

// A project outside every bench, as an app repository would be.
function setup(t, context, env = {}) {
  const fx = fixture(t);
  const project = path.join(fx.root, "project");
  fs.mkdirSync(project);
  const file = path.join(project, ".frappe-ide.json");
  const write = (c) => fs.writeFileSync(file, typeof c === "string" ? c : JSON.stringify(c));
  if (context) write(typeof context === "function" ? context(fx) : context);
  const s = server(t, fx, env, project);
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  return { fx, project, file, write, read, s };
}
const harness = (fx) => ({ bench: bench(fx, "harness-a"), site: "a.localhost", app: "erpnext" });
const commands = (fx) => calls(fx).map((c) => [c.tool, c.args.join(" ")]);

test("set_context persists, keeps unknown keys, and get_context reports it", async (t) => {
  const { fx, s, write, read } = setup(t);
  write({ repo: "o/r", other: { a: 1 } });
  const r = await s.call("frappe_set_context", { bench_path: bench(fx, "harness-a"), site: "a.localhost", app: "erpnext" });
  assert.ok(!r.error, r.text);
  assert.deepStrictEqual(read(), { repo: "o/r", other: { a: 1 }, ...harness(fx) });
  const got = JSON.parse((await s.call("frappe_get_context")).text);
  assert.deepStrictEqual([got.bench, got.site, got.app, got.writable], [bench(fx, "harness-a"), "a.localhost", "erpnext", true]);
});

test("set_context drops the old bench's site and app, and an empty string clears", async (t) => {
  const { fx, s, read } = setup(t, harness);
  assert.ok(!(await s.call("frappe_set_context", { bench_path: bench(fx, "ssie") })).error);
  assert.deepStrictEqual(read(), { bench: bench(fx, "ssie") });
  await s.call("frappe_set_context", { site: "s.localhost" });
  assert.ok(!(await s.call("frappe_set_context", { site: "" })).error);
  assert.deepStrictEqual(read(), { bench: bench(fx, "ssie") });
});

test("set_context rejects bad values and leaves the file alone", async (t) => {
  const { fx, s, file } = setup(t, harness);
  const before = fs.readFileSync(file, "utf8");
  for (const args of [{}, { site: "--help" }, { site: "drop-site" }, { site: "all" }, { app: "-b" }, { app: "a b" }, { site: 1 }, { bench_path: path.join(fx.root, "nope") }, { bench_path: 1 }]) {
    assert.ok((await s.call("frappe_set_context", args)).error, JSON.stringify(args));
  }
  assert.strictEqual(fs.readFileSync(file, "utf8"), before);
});

test("set_context does not overwrite a broken file or write through a link", async (t) => {
  const { fx, s, file, write } = setup(t);
  write("{ not json");
  assert.ok((await s.call("frappe_set_context", { app: "erpnext" })).error);
  assert.strictEqual(fs.readFileSync(file, "utf8"), "{ not json");
  const target = path.join(fx.root, "victim.json");
  fs.writeFileSync(target, "{}");
  fs.rmSync(file);
  fs.symlinkSync(target, file);
  assert.ok((await s.call("frappe_set_context", { app: "erpnext" })).error);
  assert.ok((await s.call("frappe_get_context")).error);
  assert.strictEqual(fs.readFileSync(target, "utf8"), "{}");
});

test("context supplies bench, site and app to frappe_bench; explicit values win", async (t) => {
  const { fx, s } = setup(t, harness, {});
  for (const args of [{ command: "migrate" }, { command: "run-tests" }, { command: "run-tests", extra_args: ["--module", "a.b"] }, { command: "migrate", site: "b.localhost" }, { command: "build" }, { command: "list-apps" }]) {
    const r = await s.call("frappe_bench", args);
    assert.ok(!r.error, r.text);
  }
  assert.deepStrictEqual(commands(fx), [
    ["pilot", "-b harness-a frappe --site a.localhost migrate"],
    ["pilot", "-b harness-a frappe --site a.localhost run-tests --app erpnext"],
    ["pilot", "-b harness-a frappe --site a.localhost run-tests --module a.b"],
    ["pilot", "-b harness-a frappe --site b.localhost migrate"],
    ["pilot", "-b harness-a frappe build"],
    ["pilot", "-b harness-a list-apps"],
  ]);
});

test("context site and app are not carried to another bench", async (t) => {
  const { fx, s } = setup(t, harness, { FRAPPE_WRITABLE_BENCHES: "extra" });
  assert.match((await s.call("frappe_bench", { command: "migrate", bench_path: bench(fx, "extra") })).text, /needs `site`/);
  assert.ok((await s.call("pilot_install_app", { bench: "extra" })).error);
  assert.deepStrictEqual(calls(fx), []);
});

test("context never grants write access", async (t) => {
  const { fx, s, write } = setup(t, (fx) => ({ bench: bench(fx, "ssie"), site: "s.localhost", writable: true, FRAPPE_WRITABLE_BENCHES: "ssie" }));
  for (const command of ["migrate", "build", "clear-cache", "run-tests"]) {
    assert.match((await s.call("frappe_bench", { command })).text, /not writable/, command);
  }
  for (const name of ["pilot_start", "pilot_stop", "pilot_new_site", "pilot_install_app"]) {
    assert.match((await s.call(name, { site: "x.localhost", app: "erpnext" })).text, /not writable/, name);
  }
  fs.mkdirSync(path.join(bench(fx, "ssie"), "sites", "s.localhost"));
  fs.symlinkSync(path.join(bench(fx, "ssie"), "sites", "s.localhost"), path.join(bench(fx, "harness-a"), "sites", "s.localhost"));
  write({ bench: bench(fx, "harness-a"), site: "s.localhost" });
  assert.match((await s.call("frappe_bench", { command: "migrate" })).text, /outside the bench/);
  assert.deepStrictEqual(calls(fx), []);
});

test("invalid context values are an error, never a fallback to another bench or a flag", async (t) => {
  const { fx, s, write } = setup(t, null, { FRAPPE_BENCH_PATH: "" });
  const env = { bench: bench(fx, "harness-a") };
  const bad = [
    "{ nope", "[]", '"x"',
    { ...env, site: "--help" }, { ...env, site: "drop-site" }, { ...env, site: "all" }, { ...env, site: 5 },
    { ...env, site: "a.localhost", app: "--coverage" }, { ...env, site: "a.localhost", app: "drop-site" }, { ...env, site: "a.localhost", app: "../x" },
    { bench: path.join(fx.root, "nope"), site: "a.localhost" }, { bench: 7, site: "a.localhost" },
    { ...env, bench: ["x"] },
  ];
  for (const c of bad) {
    write(c);
    const r = await s.call("frappe_bench", { command: "run-tests" });
    assert.ok(r.error, JSON.stringify(c));
    assert.match(r.text, /\.frappe-ide\.json/, JSON.stringify(c));
  }
  assert.deepStrictEqual(calls(fx), []);
});

test("context cannot supply commands or flags", async (t) => {
  const { fx, s } = setup(t, (fx) => ({ ...harness(fx), command: "drop-site", extra_args: ["--coverage"], flags: ["-b", "ssie"] }));
  assert.ok((await s.call("frappe_bench", {})).error);
  assert.ok(!(await s.call("frappe_bench", { command: "migrate" })).error);
  assert.deepStrictEqual(commands(fx), [["pilot", "-b harness-a frappe --site a.localhost migrate"]]);
});

test("a context cannot select a bench shipped inside the project", async (t) => {
  const { fx, project, s, write } = setup(t);
  const shipped = fx.mkbench(path.join(project, "sub", "harness-x"), false);
  for (const value of [shipped, "sub/harness-x", "sub/harness-x/apps"]) {
    write({ bench: value, site: "a.localhost" });
    for (const command of ["version", "migrate"]) assert.match((await s.call("frappe_bench", { command })).text, /inside the project/, value);
  }
  assert.ok((await s.call("frappe_set_context", { bench_path: shipped })).error);
  assert.deepStrictEqual(calls(fx), []);
});

test("a project that is the bench, or inside it, may name it", async (t) => {
  const fx = fixture(t);
  const app = path.join(bench(fx, "harness-a"), "apps", "erpnext");
  fs.mkdirSync(app);
  for (const [cwd, value] of [[bench(fx, "harness-a"), "."], [app, "../.."]]) {
    fs.writeFileSync(path.join(cwd, ".frappe-ide.json"), JSON.stringify({ bench: value, site: "a.localhost" }));
    const r = await server(t, fx, {}, cwd).call("frappe_bench", { command: "migrate" });
    assert.ok(!r.error, r.text);
  }
});

test("pilot tools take bench, site and app from the context", async (t) => {
  const { fx, s } = setup(t, harness);
  for (const name of ["pilot_list_apps", "pilot_list_site_apps", "pilot_install_app"]) {
    const r = await s.call(name);
    assert.ok(!r.error, r.text);
  }
  // A new site is never the current one by default.
  assert.ok((await s.call("pilot_new_site")).error);
  assert.deepStrictEqual(calls(fx).map((c) => c.args.join(" ")), [
    "-b harness-a list-apps",
    "-b harness-a list-site-apps a.localhost",
    "-b harness-a install-app a.localhost erpnext",
  ]);
});

function appFixture(fx) {
  const root = bench(fx, "harness-a");
  const pkg = path.join(root, "apps", "shop", "shop");
  const put = (rel, body) => { const f = path.join(pkg, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  put("modules.txt", "Shop\nShop Setup\n");
  put("hooks.py", 'app_name = "shop"\napp_email = "a@b.c"\n# scheduler_events = {}\n\nrequired_apps = ["erpnext"]\ndoc_events = {\n    "Order": {"on_submit": "shop.api.submit"},\n}\n\ndef f():\n    x = 1\n');
  put("shop/doctype/order/order.json", JSON.stringify({ name: "Order", module: "Shop" }));
  put("shop/doctype/order_item/order_item.json", JSON.stringify({ name: "Order Item", module: "Shop", istable: 1 }));
  return { root, pkg };
}

test("frappe_app_overview summarises modules, doctypes and hooks without running anything", async (t) => {
  const { fx, s } = setup(t, (fx) => ({ bench: bench(fx, "harness-a"), app: "shop" }));
  appFixture(fx);
  const r = await s.call("frappe_app_overview");
  assert.ok(!r.error, r.text);
  const o = JSON.parse(r.text);
  assert.strictEqual(o.app, "shop");
  assert.deepStrictEqual(o.modules, [
    { module: "Shop", doctypes: ["Order", "Order Item (child table)"] },
    { module: "Shop Setup", doctypes: [] },
  ]);
  assert.deepStrictEqual(Object.keys(o.hooks), ["required_apps", "doc_events"]);
  assert.match(o.hooks.doc_events, /shop\.api\.submit/);
  assert.deepStrictEqual(calls(fx), []);
});

test("frappe_app_overview rejects bad names and does not follow links out of the app", async (t) => {
  const { fx, s } = setup(t);
  const { root, pkg } = appFixture(fx);
  const secret = path.join(fx.root, "secret");
  fs.writeFileSync(secret, 'token = "s3cret"\n');
  fs.rmSync(path.join(pkg, "hooks.py"));
  fs.symlinkSync(secret, path.join(pkg, "hooks.py"));
  fs.rmSync(path.join(pkg, "modules.txt"));
  fs.symlinkSync(secret, path.join(pkg, "modules.txt"));
  for (const app of ["..", "../x", "nope", ""]) assert.ok((await s.call("frappe_app_overview", { app, bench_path: root })).error, app);
  const r = await s.call("frappe_app_overview", { app: "shop", bench_path: root });
  assert.ok(!r.error, r.text);
  assert.ok(!r.text.includes("s3cret"), r.text);
});

function wrapper(fx, project, args, { env = {}, input = "" } = {}) {
  return spawnSync(process.execPath, [WRAPPER, ...args], {
    cwd: project, input, encoding: "utf8",
    env: { PATH: [fx.bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: fx.root, CALLS: fx.calls, ...env },
  });
}

test("scripts/frappe: use, migrate and test share the context and the rules", (t) => {
  const { fx, project, read } = setup(t);
  let r = wrapper(fx, project, ["use", "--bench", bench(fx, "harness-a"), "--site=a.localhost", "--app", "erpnext"]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(read(), harness(fx));
  assert.match(wrapper(fx, project, ["use"]).stdout, /a\.localhost/);
  assert.strictEqual(wrapper(fx, project, ["migrate", "--skip-failing"]).status, 0);
  assert.strictEqual(wrapper(fx, project, ["test", "--failfast"]).status, 0);
  assert.strictEqual(wrapper(fx, project, ["test", "--app", "frappe", "--site", "b.localhost"]).status, 0);
  assert.deepStrictEqual(commands(fx), [
    ["pilot", "-b harness-a frappe --site a.localhost migrate --skip-failing"],
    ["pilot", "-b harness-a frappe --site a.localhost run-tests --app erpnext --failfast"],
    ["pilot", "-b harness-a frappe --site b.localhost run-tests --app frappe"],
  ]);
  for (const args of [["migrate", "--bench", bench(fx, "ssie")], ["test", "--coverage"], ["migrate", "-b", "ssie"], ["migrate", "--site", "drop-site"], ["drop-site"], ["use", "--nope"], []]) {
    r = wrapper(fx, project, args);
    assert.notStrictEqual(r.status, 0, args.join(" "));
  }
  assert.strictEqual(calls(fx).length, 3);
});

test("scripts/frappe use --ask switches from typed answers; blank keeps", (t) => {
  const { fx, project, read } = setup(t, harness);
  const r = wrapper(fx, project, ["use", "--ask"], { input: "\nb.localhost\n\n" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(read(), { ...harness(fx), site: "b.localhost" });
});

test("tasks and rules use the wrapper and the context tools", () => {
  const root = path.join(__dirname, "..", "..");
  const tasks = JSON.parse(fs.readFileSync(path.join(root, ".zed", "tasks.json"), "utf8"));
  assert.ok(!tasks.some((x) => /^bench /.test(x.command)));
  for (const sub of ["use", "migrate", "test"]) assert.ok(tasks.some((x) => x.command === "./scripts/frappe" && x.args[0] === sub), sub);
  const rules = fs.readFileSync(path.join(root, ".rules"), "utf8");
  for (const tool of ["frappe_get_context", "frappe_set_context", "frappe_app_overview"]) assert.ok(rules.includes(tool), tool);
});

test("clearing the bench clears its site and app; a non-string bench is an error", async (t) => {
  const { s, read, write } = setup(t, harness);
  for (const bench_path of [0, false, null]) assert.ok((await s.call("frappe_set_context", { bench_path })).error, String(bench_path));
  assert.ok(!(await s.call("frappe_set_context", { bench_path: "" })).error);
  assert.deepStrictEqual(read(), {});
});

test("hooks named like object properties are reported as written", async (t) => {
  const { fx, s } = setup(t);
  const { root, pkg } = appFixture(fx);
  fs.writeFileSync(path.join(pkg, "hooks.py"), 'constructor = "a"\n');
  const r = await s.call("frappe_app_overview", { app: "shop", bench_path: root });
  assert.deepStrictEqual(JSON.parse(r.text).hooks, { constructor: '"a"' });
});

test("arguments of the wrong type are refused, never coerced past a check", async (t) => {
  const { fx, s } = setup(t, null, { FRAPPE_BENCH_PATH: "" });
  const ssie = bench(fx, "ssie");
  for (const command of [["migrate"], ["run-tests"], ["build"], ["clear-cache"], ["version"], 1, null]) {
    const r = await s.call("frappe_bench", { command, site: "s.localhost", bench_path: ssie });
    assert.match(r.text, /Command not allowed/, JSON.stringify(command));
  }
  const base = { command: "migrate", site: "a.localhost", bench_path: bench(fx, "harness-a") };
  const bad = [
    ...[0, false, "", null, {}, [], [["--skip-failing"]]].map((extra_args) => ["frappe_bench", { ...base, extra_args }]).filter(([, a]) => !Array.isArray(a.extra_args) || a.extra_args.length),
    ...[["a.localhost"], 0, false, null, ""].map((site) => ["frappe_bench", { ...base, command: "version", site }]),
    ...["erpnext", 0, false, "", null, {}, [["erpnext"]]].map((apps) => ["pilot_new_site", { bench: "harness-a", site: "a.localhost", apps }]),
    ["pilot_new_site", { bench: ["harness-a"], site: "a.localhost" }],
    ["pilot_install_app", { bench: "harness-a", site: "a.localhost", app: ["erpnext"] }],
  ];
  for (const [name, args] of bad) assert.ok((await s.call(name, args)).error, name + JSON.stringify(args));
  assert.deepStrictEqual(calls(fx), []);
});

test("an empty or non-string bench_path never falls back to another bench", async (t) => {
  const { fx, project, s } = setup(t, harness);
  for (const bench_path of ["", 0, false, null, [], ["x"], {}]) {
    for (const [name, args] of [["frappe_bench", { command: "migrate", site: "a.localhost" }], ["frappe_find_doctypes", { query: "x" }], ["frappe_app_overview", { app: "shop" }]]) {
      assert.match((await s.call(name, { ...args, bench_path })).text, /bench_path/, name + JSON.stringify(bench_path));
    }
  }
  for (const args of [["migrate", "--bench="], ["test", "--bench", ""], ["use", "--bench="]]) {
    assert.notStrictEqual(wrapper(fx, project, args).status, 0, args.join(" "));
  }
  assert.deepStrictEqual(calls(fx), []);
});

test("context site and app apply only when the context names the bench", async (t) => {
  const { fx, s } = setup(t, { site: "a.localhost", app: "erpnext" }, { FRAPPE_BENCH_PATH: "" });
  assert.match((await s.call("frappe_bench", { command: "migrate", bench_path: bench(fx, "harness-a") })).text, /needs `site`/);
  assert.match((await s.call("pilot_install_app", { bench: "harness-a" })).text, /Invalid site/);
  assert.match((await s.call("frappe_app_overview", { bench_path: bench(fx, "harness-a") })).text, /No app given/);
  assert.strictEqual(JSON.parse((await s.call("frappe_get_context")).text).site, undefined);
  assert.deepStrictEqual(calls(fx), []);
});

test("set_context validates the merged context", async (t) => {
  const { fx, s, file, write } = setup(t);
  const unchanged = async (content, args) => {
    write(content);
    const before = fs.readFileSync(file, "utf8");
    assert.ok((await s.call("frappe_set_context", args)).error, JSON.stringify([content, args]));
    assert.strictEqual(fs.readFileSync(file, "utf8"), before);
  };
  const b = bench(fx, "harness-a");
  await unchanged({}, { site: "a.localhost" });
  await unchanged({}, { app: "erpnext" });
  await unchanged({ bench: path.join(fx.root, "nope") }, { site: "a.localhost" });
  await unchanged({ bench: b, app: "--x" }, { site: "a.localhost" });
  await unchanged({ bench: b, site: "all" }, { app: "erpnext" });
});

test("scripts/frappe use --ask exits with stdin still open", async (t) => {
  const { fx, project, read } = setup(t, harness);
  const child = spawn(process.execPath, [WRAPPER, "use", "--ask"], {
    cwd: project, env: { PATH: [fx.bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: fx.root },
  });
  t.after(() => child.kill("SIGKILL"));
  child.stdout.resume();
  child.stdin.write("\nb.localhost\n\n");
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("hung"), 5000);
    child.on("exit", (c) => { clearTimeout(timer); resolve(c); });
  });
  assert.strictEqual(code, 0);
  assert.strictEqual(read().site, "b.localhost");
});

test("scripts/frappe use --ask recovers from a bad file", (t) => {
  const { fx, project, file, write, read } = setup(t);
  const b = bench(fx, "harness-a");
  const ask = (input) => wrapper(fx, project, ["use", "--ask"], { input });

  // Bad values are dropped, other keys kept.
  write({ repo: "o/r", bench: path.join(fx.root, "nope"), site: "a.localhost" });
  let r = ask(`${b}\nb.localhost\n\n`);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(read(), { repo: "o/r", bench: b, site: "b.localhost" });

  write({ bench: b, site: "a.localhost", app: "--x" });
  r = ask("\n\n\n");
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(read(), { bench: b, site: "a.localhost" });

  // Unparsable: kept aside, not lost, and only once the answers are valid.
  write("{ nope");
  assert.notStrictEqual(ask(`${b}\n--x\n\n`).status, 0);
  assert.strictEqual(fs.readFileSync(file, "utf8"), "{ nope");
  r = ask(`${b}\n\n\n`);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(read(), { bench: b });
  const backups = fs.readdirSync(project).filter((f) => f.endsWith(".bak"));
  assert.deepStrictEqual(backups.map((f) => fs.readFileSync(path.join(project, f), "utf8")), ["{ nope"]);

  // A link is still left alone.
  const target = path.join(fx.root, "victim.json");
  fs.writeFileSync(target, "{}");
  fs.rmSync(file);
  fs.symlinkSync(target, file);
  assert.notStrictEqual(ask(`${b}\n\n\n`).status, 0);
  assert.strictEqual(fs.readFileSync(target, "utf8"), "{}");
});

test("the context file is ignored by git", () => {
  const ignored = fs.readFileSync(path.join(__dirname, "..", "..", ".gitignore"), "utf8").split("\n");
  assert.ok(ignored.includes(".frappe-ide.json*"));
});
