"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { pathToFileURL, fileURLToPath } = require("url");

const SERVER = path.join(__dirname, "..", "lsp", "index.js");
const CURSOR = "‸";

const field = (fieldname, fieldtype = "Data", extra = {}) => ({ fieldname, fieldtype, label: fieldname, ...extra });
const doctype = (name, fields, extra = {}) => JSON.stringify({ doctype: "DocType", name, fields, ...extra }, null, 1);

// Shapes follow frappe/core/doctype/user, frappe/desk/doctype/todo and frappe/hooks.py.
const FILES = {
  "sites/common_site_config.json": "{}",
  "apps/frappe/frappe/__init__.py": "def whitelist():\n\tpass\n",
  "apps/frappe/frappe/utils/__init__.py": "from frappe.utils.data import *\nfrom .html_utils import (\n\tclean,  # noqa\n\tsanitize_html as sanitize,\n)\n",
  "apps/frappe/frappe/utils/data.py": "def global_date_format(date):\n\treturn date\n",
  "apps/frappe/frappe/utils/html_utils.py": "def clean(x):\n\treturn x\n\n\ndef sanitize_html(x):\n\treturn x\n",
  "apps/frappe/frappe/core/doctype/user/user.json": doctype("User", [
    field("enabled", "Check"), field("section_break_3", "Section Break"), field("email", "Data", { label: "Email", reqd: 1 }),
    field("full_name"), field("role_profile", "Link", { options: "Role Profile" }), field("roles", "Table", { options: "Has Role" }),
  ]),
  "apps/frappe/frappe/core/doctype/user/user.py": [
    "import frappe", "from frappe.model.document import Document", "", "",
    "class User(Document):", "\tdef validate(self):", "\t\tpass", "",
    "\t@frappe.whitelist()", "\tdef get_options(self):", "\t\tpass", "", "",
    '"""', "def reset_password():", '"""', "",
    "@frappe.whitelist()", "def reset_password(user):", "\tpass", "",
  ].join("\n"),
  "apps/frappe/frappe/core/doctype/user/user.js": '// frappe.ui.form.on("User")\nfrappe.ui.form.on("User", {\n\trefresh(frm) {},\n});\n',
  "apps/frappe/frappe/core/doctype/has_role/has_role.json": doctype("Has Role", [field("role", "Link")], { istable: 1 }),
  "apps/frappe/frappe/core/doctype/has_role/has_role.py": "from frappe.model.document import Document\n\n\nclass HasRole(Document):\n\tpass\n",
  "apps/shop/shop/__init__.py": "",
  "apps/shop/shop/hooks.py": "",
  "apps/shop/shop/api.py": "x = 1\n\nasync def ping():\n\tpass\n",
  "apps/shop/shop/shop/doctype/sales_order/sales_order.json": doctype("Sales Order", [field("customer", "Link"), field("grand_total", "Currency")]),
  "apps/shop/shop/shop/doctype/sales_order/sales_order.py": "from shop.base import SellingController\n\n\nclass SalesOrder(SellingController):\n\tpass\n",
  "apps/shop/shop/shop/doctype/broken/broken.json": "{ not json",
};

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lsp test ")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bench = path.join(root, "bench");
  const write = (rel, text) => {
    const f = path.join(bench, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  for (const [rel, text] of Object.entries(FILES)) write(rel, text);
  return { root, bench, write };
}

function rawServer(t, fx, env = {}) {
  const child = spawn(process.execPath, [SERVER], { cwd: fx.root, env: { PATH: process.env.PATH, ...env } });
  t.after(() => child.kill());
  const waiting = new Map();
  const unmatched = [];
  let buf = Buffer.alloc(0), id = 0;
  child.stdout.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const h = buf.indexOf("\r\n\r\n");
      if (h < 0) return;
      const n = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, h).toString())[1]);
      if (buf.length < h + 4 + n) return;
      const m = JSON.parse(buf.subarray(h + 4, h + 4 + n).toString("utf8"));
      buf = buf.subarray(h + 4 + n);
      if (waiting.has(m.id)) waiting.get(m.id)(m); else unmatched.push(m);
    }
  });
  const frame = (m) => {
    const body = Buffer.from(typeof m === "string" ? m : JSON.stringify(m));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  };
  const notify = (method, params) => child.stdin.write(frame({ jsonrpc: "2.0", method, params }));
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(frame({ jsonrpc: "2.0", id, method, params }));
  });
  return { child, frame, notify, request, unmatched };
}

async function server(t, fx, env) {
  const s = rawServer(t, fx, env);
  s.init = (await s.request("initialize", { processId: null, rootUri: pathToFileURL(fx.bench).href, capabilities: {} })).result;
  s.notify("initialized", {});
  const uri = (rel) => pathToFileURL(path.resolve(fx.bench, rel)).href;
  // Opens `marked` (text with one cursor mark) as `rel` and sends `method` at the cursor.
  const at = async (method, rel, marked) => {
    const i = marked.indexOf(CURSOR);
    assert.ok(i >= 0 && marked.indexOf(CURSOR, i + 1) < 0, "one cursor mark");
    const before = marked.slice(0, i).split("\n");
    const text = marked.replace(CURSOR, "");
    s.notify("textDocument/didOpen", { textDocument: { uri: uri(rel), languageId: rel.endsWith(".py") ? "python" : "javascript", version: 1, text } });
    const m = await s.request(method, { textDocument: { uri: uri(rel) }, position: { line: before.length - 1, character: before.at(-1).length } });
    s.notify("textDocument/didClose", { textDocument: { uri: uri(rel) } });
    assert.ok(!m.error, JSON.stringify(m.error));
    return m.result;
  };
  // Definitions as "path/from/bench:line" (0-based line).
  s.def = async (rel, marked) => ((await at("textDocument/definition", rel, marked)) || [])
    .map((l) => `${path.relative(fx.bench, fileURLToPath(l.uri))}:${l.range.start.line}`);
  s.items = async (rel, marked) => {
    const r = await at("textDocument/completion", rel, marked);
    return Array.isArray(r) ? r : r ? r.items : [];
  };
  s.complete = async (rel, marked) => (await s.items(rel, marked)).map((c) => c.label);
  return s;
}

const U = "apps/frappe/frappe/core/doctype/user/user";
const SO = "apps/shop/shop/shop/doctype/sales_order/sales_order";
const USER = [`${U}.json:0`, `${U}.py:4`, `${U}.js:1`];
const API = "apps/shop/shop/api.py";
const HOOKS = "apps/shop/shop/hooks.py";
const FORM = "apps/shop/shop/public/js/form.js";

test("announces definition and completion only", async (t) => {
  const { capabilities } = (await server(t, fixture(t))).init;
  assert.deepStrictEqual(Object.keys(capabilities).sort(), ["completionProvider", "definitionProvider", "textDocumentSync"]);
  assert.ok(capabilities.completionProvider.triggerCharacters.includes("."));
});

// ---------- E1 ----------
test("a DocType name string goes to its json, py and js", async (t) => {
  const s = await server(t, fixture(t));
  assert.deepStrictEqual(await s.def(API, 'd = frappe.get_doc("Us‸er", name)\n'), USER);
  assert.deepStrictEqual(await s.def(API, "d = frappe.get_doc('User‸')\n"), USER);
  assert.deepStrictEqual(await s.def(FORM, 'frappe.ui.form.on("‸User", {\n'), USER);
  assert.deepStrictEqual(await s.def(FORM, "frappe.new_doc(`Us‸er`)"), USER);
});

test("a DocType without a js file goes to the files it has", async (t) => {
  const s = await server(t, fixture(t));
  assert.deepStrictEqual(await s.def(API, 'frappe.get_all("Sales Or‸der")'), [`${SO}.json:0`, `${SO}.py:3`]);
});

test("strings that only resemble a DocType, comments and code go nowhere", async (t) => {
  const s = await server(t, fixture(t));
  for (const src of ['x = "us‸er"', "x = Us‸er", '# frappe.get_doc("Us‸er")', 'x = "a User‸ b"', 'x = "Bro‸ken"', 'x = "‸"']) {
    assert.deepStrictEqual(await s.def(API, src), [], src);
  }
});

test("a controller class goes to its DocType", async (t) => {
  const s = await server(t, fixture(t));
  assert.deepStrictEqual(await s.def(`${U}.py`, FILES[`${U}.py`].replace("class User", "class Us‸er")), USER);
  // Any base inside the DocType's own controller, only Document elsewhere.
  assert.deepStrictEqual(await s.def(`${SO}.py`, "\n\nclass Sales‸Order(SellingController):"), [`${SO}.json:0`, `${SO}.py:2`]);
  assert.deepStrictEqual(await s.def(API, "class Has‸Role(Document):"), ["apps/frappe/frappe/core/doctype/has_role/has_role.json:0", "apps/frappe/frappe/core/doctype/has_role/has_role.py:3"]);
  assert.deepStrictEqual(await s.def(API, "class Us‸er(object):"), []);
});

test("DocTypes added while running are found", async (t) => {
  const fx = fixture(t);
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def(API, 'x = "Late O‸ne"'), []);
  fx.write("apps/shop/shop/shop/doctype/late_one/late_one.json", doctype("Late One", []));
  await new Promise((r) => setTimeout(r, 2100)); // the index is rebuilt at most every 2 s on a miss
  assert.deepStrictEqual(await s.def(API, 'x = "Late O‸ne"'), ["apps/shop/shop/shop/doctype/late_one/late_one.json:0"]);
});

// ---------- E2 ----------
test("fieldnames complete after self., doc. and frm.doc. in DocType files", async (t) => {
  const s = await server(t, fixture(t));
  const head = "class User(Document):\n\tdef validate(self):\n\t\t";
  for (const [rel, src] of [
    [`${U}.py`, head + "self.‸"], [`${U}.py`, head + "if self.em‸:"], [`${U}.py`, "def f(doc):\n\tdoc.‸"],
    [`${U}.js`, "frm.doc.‸"], [`${U}.js`, "x(this.frm.doc.em‸)"], [`${U}.js`, "cur_frm.doc.‸"], [`${U}_list.js`, "(doc) => doc.‸"],
  ]) {
    const got = await s.complete(rel, src);
    for (const f of ["email", "full_name", "roles", "name", "owner", "docstatus"]) assert.ok(got.includes(f), `${f} in ${src}`);
    assert.ok(!got.includes("section_break_3"), "layout fields hold no value");
    assert.ok(!got.includes("parent"), "only child tables have a parent");
  }
});

test("completion items carry the type and replace the typed prefix", async (t) => {
  const s = await server(t, fixture(t));
  const item = (await s.items(`${U}.js`, "frm.doc.role_p‸")).find((c) => c.label === "role_profile");
  assert.match(item.detail, /Link.*Role Profile/);
  assert.deepStrictEqual(item.textEdit, { range: { start: { line: 0, character: 8 }, end: { line: 0, character: 14 } }, newText: "role_profile" });
});

test("child tables also offer the parent fields", async (t) => {
  const got = await (await server(t, fixture(t))).complete("apps/frappe/frappe/core/doctype/has_role/has_role.py", "class HasRole(Document):\n\tdef f(self):\n\t\tself.‸");
  for (const f of ["role", "parent", "parenttype", "parentfield"]) assert.ok(got.includes(f), f);
});

test("a doc fetched by name completes that DocType", async (t) => {
  const s = await server(t, fixture(t));
  const got = await s.complete(`${U}.py`, 'def f():\n\tdoc = frappe.get_doc("Sales Order", n)\n\tdoc.‸');
  assert.ok(got.includes("grand_total") && !got.includes("email"));
  const next = await s.complete(`${U}.py`, 'def f():\n\tdoc = frappe.get_doc("Sales Order", n)\n\ndef g(doc):\n\tdoc.‸');
  assert.ok(next.includes("email") && !next.includes("grand_total"));
});

test("a doc of unknown DocType offers nothing", async (t) => {
  const s = await server(t, fixture(t));
  for (const src of ["def f(dt):\n\tdoc = frappe.get_doc(dt, n)\n\tdoc.‸", "def f():\n\tdoc = other()\n\tif x:\n\t\tdoc.‸", 'def f():\n\tdoc = frappe.get_doc({"doctype": "Sales Order"})\n\tdoc.‸', "def f():\n\tdoc: Document = g()\n\tdoc.‸"]) {
    assert.deepStrictEqual(await s.complete(`${U}.py`, src), [], src);
  }
  assert.deepStrictEqual(await s.complete(`${U}.js`, "function f() {\n\tconst doc = g();\n\tif (x) doc.‸"), []);
  // Defaults, keywords and other functions do not set `doc`.
  for (const [rel, src] of [
    [`${U}.py`, "def f(doc=None):\n\tdoc.‸"], [`${U}.py`, "def f(\n\tdoc=None,\n):\n\tdoc.‸"], [`${U}.py`, "def f(doc):\n\tg(\n\t\tdoc=doc.‸"],
    [`${U}.js`, "function f() { const doc = g(); }\nfunction h(doc) { doc.‸"], [`${U}.js`, "(doc = {}) => doc.‸"],
  ]) assert.ok((await s.complete(rel, src)).includes("email"), src);
});

test("no fieldnames where the object is not the DocType", async (t) => {
  const s = await server(t, fixture(t));
  for (const [rel, src] of [
    [API, "doc.‸"], [`${U}.py`, "class Helper:\n\tdef f(self):\n\t\tself.‸"],
    ["apps/frappe/frappe/core/doctype/user/test_user.py", "class TestUser(IntegrationTestCase):\n\tdef f(self):\n\t\tself.‸"],
    [`${U}.py`, "mydoc.‸"], [`${U}.py`, "x.doc.‸"], [`${U}.py`, "# doc.‸"], [`${U}.py`, 'x = "doc.‸"'], [`${U}.js`, "frm.‸"], [`${U}.js`, "frm.doc.roles.‸"],
  ]) assert.deepStrictEqual(await s.complete(rel, src), [], src);
});

test("fieldnames complete in the third argument of frappe.db.get_value", async (t) => {
  const s = await server(t, fixture(t));
  for (const [rel, src] of [
    [API, 'frappe.db.get_value("User", name, "‸'], [API, 'frappe.db.get_value("User", name, "em‸")'],
    [API, 'x = frappe.db.get_value(\n\t"User",\n\t{"email": f(a, b), "x": [1, 2]},  # it\'s, "a" (comment\n\t["enabled", "‸"],\n)'],
    [API, 'frappe.db.get_value("User", name, fieldname="‸")'], [API, 'frappe.db.get_value(doctype="User", filters=n, fieldname=["‸"])'],
    [FORM, 'await frappe.db.get_value("User", frm.doc.user, "‸")'], [FORM, "frappe.db.get_value('User', /[\"'(]/.test(a) ? b : c, ['‸'])"],
  ]) {
    const got = await s.complete(rel, src);
    assert.ok(got.includes("email") && got.includes("name"), src);
    assert.ok(!got.includes("roles"), "a table is not a column");
  }
});

test("no fieldnames in other arguments or other calls", async (t) => {
  const s = await server(t, fixture(t));
  for (const src of [
    'frappe.db.get_value("‸")', 'frappe.db.get_value("User", "‸")', 'frappe.db.get_value("User", n, "email", "‸")', 'frappe.db.get_value("User", n, order_by="‸")',
    'frappe.db.get_value("Nope", n, "‸")', 'frappe.db.get_value(dt, n, "‸")', 'other("User", n, "‸")', 'frappe.db.get_value("User", n, f("‸"))', 'my_frappe.db.get_value("User", n, "‸")',
  ]) assert.deepStrictEqual(await s.complete(API, src), [], src);
});

// ---------- E3 ----------
test("dotted paths in hooks.py go to the function", async (t) => {
  const s = await server(t, fixture(t));
  const hooks = (p) => `doc_events = {\n\t"User": {\n\t\t"on_update": ["${p}"],\n\t},\n}\n`;
  for (const [p, want] of [
    ["frappe.core.doctype.user.user.reset_‸password", `${U}.py:18`], // not the one in the docstring
    ["frappe.core.doctype.user.user.User.vali‸date", `${U}.py:5`],
    ["frappe.core.doctype.user.user.Us‸er", `${U}.py:4`],
    ["shop.api.pi‸ng", `${API}:2`],
    ["frappe.utils.html‸_utils", "apps/frappe/frappe/utils/html_utils.py:0"],
    ["frappe.utils.global_date‸_format", "apps/frappe/frappe/utils/data.py:0"], // star import
    ["frappe.utils.cle‸an", "apps/frappe/frappe/utils/html_utils.py:0"], // relative import
    ["frappe.utils.sani‸tize", "apps/frappe/frappe/utils/html_utils.py:4"], // import ... as
  ]) assert.deepStrictEqual(await s.def(HOOKS, hooks(p)), [want], p);
});

test("frappe.call methods go to the function", async (t) => {
  const s = await server(t, fixture(t));
  const want = [`${U}.py:18`];
  const m = "frappe.core.doctype.user.user.reset‸_password";
  assert.deepStrictEqual(await s.def(FORM, `frappe.call({\n\tmethod: "${m}",\n\targs: {},\n});`), want);
  assert.deepStrictEqual(await s.def(FORM, `frappe.call("${m}", {});`), want);
  assert.deepStrictEqual(await s.def(`${U}.js`, 'frappe.call({ method: "get_‸options", doc: frm.doc });'), [`${U}.py:9`]);
  assert.deepStrictEqual(await s.def(`${U}.js`, 'frm.call("get_‸options")'), [`${U}.py:9`]);
});

test("unknown dotted paths go nowhere", async (t) => {
  const s = await server(t, fixture(t));
  for (const p of ["shop.api.miss‸ing", "nope.api.pi‸ng", "shop..a‸pi", "../shop.a‸pi", "shop.api.ping.de‸ep", "constructor.__proto‸__"]) {
    assert.deepStrictEqual(await s.def(HOOKS, `on_login = "${p}"`), [], p);
  }
});

test("dotted paths have at most 20 parts", async (t) => {
  const fx = fixture(t);
  const deep = (n) => ["shop", ...Array(n - 3).fill("d"), "mod"]; // plus the function: n parts
  for (const n of [20, 21]) fx.write(`apps/shop/${deep(n).join("/")}.py`, "def f():\n\tpass\n");
  const s = await server(t, fx);
  assert.strictEqual((await s.def(HOOKS, `x = "${deep(20).join(".")}.‸f"`)).length, 1);
  assert.deepStrictEqual(await s.def(HOOKS, `x = "${deep(21).join(".")}.‸f"`), []);
});

test("import cycles end", async (t) => {
  const fx = fixture(t);
  fx.write("apps/shop/shop/a.py", "from shop.b import *\nfrom shop.b import thing\n");
  fx.write("apps/shop/shop/b.py", "from shop.a import *\nfrom shop.a import thing\n");
  assert.deepStrictEqual(await (await server(t, fx)).def(HOOKS, 'on_login = "shop.a.th‸ing"'), []);
});

test("fixtures entries go to the DocType json", async (t) => {
  const s = await server(t, fixture(t));
  assert.deepStrictEqual(await s.def(HOOKS, 'fixtures = [\n\t"Us‸er",\n]\n'), [`${U}.json:0`]);
  assert.deepStrictEqual(await s.def(HOOKS, 'fixtures = [\n\t{"dt": "Sales Or‸der", "filters": [["name", "=", "x"]]},\n]\n'), [`${SO}.json:0`]);
  assert.deepStrictEqual(await s.def(HOOKS, 'fixtures = ["User"]\ncalendars = ["Us‸er"]\n'), USER);
  assert.deepStrictEqual(await s.def("apps/shop/shop/webhooks.py", 'fixtures = ["Us‸er"]\n'), USER);
});

// ---------- safety and protocol ----------
test("links that leave the bench's apps are not followed", async (t) => {
  const fx = fixture(t);
  const out = path.join(fx.root, "outside");
  fs.mkdirSync(path.join(out, "doctype", "leak"), { recursive: true });
  fs.writeFileSync(path.join(out, "doctype", "leak", "leak.json"), doctype("Leak", [field("secret")]));
  fs.writeFileSync(path.join(out, "mod.py"), "def leaked():\n\tpass\n");
  fs.symlinkSync(path.join(out, "doctype"), path.join(fx.bench, "apps/shop/shop/doctype"));
  fs.symlinkSync(out, path.join(fx.bench, "apps/shop/shop/linked"));
  fs.symlinkSync(path.join(out, "mod.py"), path.join(fx.bench, "apps/shop/shop/mod.py"));
  fs.symlinkSync(path.join(out, "mod.py"), path.join(fx.bench, `${SO}.js`));
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def(API, 'x = "Le‸ak"'), []);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "shop.mod.lea‸ked"'), []);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "shop.linked.mod.lea‸ked"'), []);
  assert.deepStrictEqual(await s.def(API, 'x = "Sales Or‸der"'), [`${SO}.json:0`, `${SO}.py:3`]);
});

// ---------- apps linked by `pilot dev` ----------
const LINKED = {
  "linked_app/hooks.py": 'on_login = "linked_app.api.hello"\n',
  "linked_app/__init__.py": "",
  "linked_app/api.py": "\ndef hello():\n\tpass\n",
  "linked_app/core/doctype/plan/plan.json": doctype("Plan", [field("goal")]),
  "linked_app/core/doctype/plan/plan.py": "class Plan(Document):\n\tpass\n",
};
function linkedApp(fx, { dir = path.join(fx.root, "repos", "linked app"), files = LINKED, toml = (d) => `[bench]\nname = "x"\n\n[[apps]] # dev\nname = "linked_app"\npath = ${JSON.stringify(d)} # mine\n\n[[workers]]\ncount = 1\n` } = {}) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  fs.symlinkSync(dir, path.join(fx.bench, "apps/linked_app"));
  fx.write("bench.toml", toml(dir));
  return dir;
}
const PLAN = "apps/linked_app/linked_app/core/doctype/plan/plan";

test("an app linked in bench.toml resolves", async (t) => {
  const fx = fixture(t);
  linkedApp(fx);
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def(API, 'x = "Pl‸an"'), [`${PLAN}.json:0`, `${PLAN}.py:0`]);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "linked_app.api.hel‸lo"'), ["apps/linked_app/linked_app/api.py:1"]);
  assert.ok((await s.complete(`${PLAN}.py`, "class Plan(Document):\n\tdef f(self):\n\t\tself.‸")).includes("goal"));
});

test("the linked repository can be edited directly with FRAPPE_BENCH_PATH", async (t) => {
  const fx = fixture(t);
  const dir = linkedApp(fx);
  const s = await server(t, fx, { FRAPPE_BENCH_PATH: fx.bench });
  const real = (rel) => path.relative(fx.bench, path.join(dir, rel));
  const plan = real("linked_app/core/doctype/plan/plan.py");
  assert.ok((await s.complete(plan, "class Plan(Document):\n\tdef f(self):\n\t\tself.‸")).includes("goal"));
  // Its own files are given where the editor has them open, other apps' files in the bench.
  assert.deepStrictEqual(await s.def(plan, "class Pl‸an(Document):"), [`${real("linked_app/core/doctype/plan/plan.json")}:0`, `${plan}:0`]);
  assert.deepStrictEqual(await s.def(plan, 'x = "Us‸er"'), USER);
  // Unsaved text of the repository's file is used, also when asked through the bench.
  const api = pathToFileURL(path.join(dir, "linked_app/api.py")).href;
  s.notify("textDocument/didOpen", { textDocument: { uri: api, languageId: "python", version: 1, text: "\n\n\ndef fresh():\n\tpass\n" } });
  assert.deepStrictEqual(await s.def(plan, 'x = "linked_app.api.fre‸sh"'), [`${real("linked_app/api.py")}:3`]);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "linked_app.api.fre‸sh"'), ["apps/linked_app/linked_app/api.py:3"]);
});

test("links that bench.toml does not list, or that are no app, are refused", async (t) => {
  const refused = async (setup) => {
    const fx = fixture(t);
    const env = setup(fx) || {};
    const s = await server(t, fx, env);
    assert.deepStrictEqual(await s.def(API, 'x = "Pl‸an"'), [], String(setup));
    assert.deepStrictEqual(await s.def(HOOKS, 'x = "linked_app.api.hel‸lo"'), [], String(setup));
    assert.deepStrictEqual(await s.def(API, 'x = "Us‸er"'), USER);
  };
  const { "linked_app/hooks.py": _, ...noHooks } = LINKED;
  await refused((fx) => { linkedApp(fx, { toml: () => '[[apps]]\nname = "linked_app"\nrepo = "x"\n' }); });
  await refused((fx) => { linkedApp(fx, { toml: (d) => `[other]\npath = "${d}"\n# [[apps]]\n# path = "${d}"\n` }); });
  await refused((fx) => { linkedApp(fx, { toml: (d) => `[[apps]]\npath = "${path.dirname(d)}"\n` }); });
  await refused((fx) => { linkedApp(fx); fs.rmSync(path.join(fx.bench, "bench.toml")); });
  await refused((fx) => { linkedApp(fx, { files: noHooks }); });
  await refused((fx) => { linkedApp(fx, { dir: fx.root }); }); // holds the bench
  await refused((fx) => ({ HOME: linkedApp(fx) }));
  await refused((fx) => ({ HOME: path.join(linkedApp(fx), "home") }));
});

test("links inside apps are refused even if they lead to a listed app", async (t) => {
  const fx = fixture(t);
  const dir = linkedApp(fx);
  const out = path.join(fx.root, "outside");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "mod.py"), "def leaked():\n\tpass\n");
  fs.symlinkSync(out, path.join(dir, "linked_app/nested"));
  fs.symlinkSync(path.join(dir, "linked_app"), path.join(fx.bench, "apps/shop/shop/inner"));
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "linked_app.nested.mod.lea‸ked"'), []);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "shop.inner.api.hel‸lo"'), []);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "linked_app.api.hel‸lo"'), ["apps/linked_app/linked_app/api.py:1"]);
});

test("a folder whose apps is a link is not a bench", async (t) => {
  const fx = fixture(t);
  const fake = path.join(fx.root, "fake");
  fs.mkdirSync(path.join(fake, "sites"), { recursive: true });
  fs.symlinkSync(path.join(fx.bench, "apps"), path.join(fake, "apps"));
  // Not crawled either: the outer real bench is used when there is one.
  fx.write("apps/shop/nested/sites/x", "");
  fs.symlinkSync("/", path.join(fx.bench, "apps/shop/nested/apps"));
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def("../fake/x.py", 'x = "Us‸er"'), []);
  assert.deepStrictEqual(await s.def("apps/shop/nested/x.py", 'x = "Us‸er"'), USER);
});

test("hostile files do not stall the server", { timeout: 5000 }, async (t) => {
  const fx = fixture(t);
  fx.write("apps/shop/shop/dots.py", "from " + ".".repeat(400000) + "\n");
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "shop.dots.th‸ing"'), []);
  assert.deepStrictEqual(await s.complete(FORM, "(/[".repeat(150000) + "‸"), []);
  assert.deepStrictEqual(await s.complete(API, 'frappe.db.get_value("User", n, "' + "a".repeat(400000) + "-‸"), (await s.complete(API, 'frappe.db.get_value("User", n, "‸')));
  assert.ok((await s.complete(`${U}.py`, "def f(doc):\n\tpass\n".repeat(20000) + "def g(doc):\n\tdoc.‸")).includes("email"));
});

test("a file outside any bench uses FRAPPE_BENCH_PATH, or nothing", async (t) => {
  const fx = fixture(t);
  const src = 'x = "Us‸er"';
  assert.deepStrictEqual(await (await server(t, fx)).def("../loose.py", src), []);
  assert.deepStrictEqual(await (await server(t, fx, { FRAPPE_BENCH_PATH: fx.bench })).def("../loose.py", src), USER);
});

test("unsaved edits and UTF-16 positions are used", async (t) => {
  const fx = fixture(t);
  const s = await server(t, fx);
  assert.deepStrictEqual(await s.def(API, 'x = "😀é"; y = "Us‸er"'), USER);
  const uri = pathToFileURL(path.join(fx.bench, API)).href;
  s.notify("textDocument/didOpen", { textDocument: { uri, languageId: "python", version: 1, text: "" } });
  s.notify("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text: "\n\n\n\ndef fresh():\n\tpass\n" }] });
  assert.deepStrictEqual(await s.def(HOOKS, 'x = "shop.api.fre‸sh"'), [`${API}:4`]);
});

test("a position past the end of a line means its end", async (t) => {
  const fx = fixture(t);
  const s = await server(t, fx);
  const uri = pathToFileURL(path.join(fx.bench, `${U}.js`)).href;
  for (const eol of ["\n", "\r\n"]) {
    s.notify("textDocument/didOpen", { textDocument: { uri, languageId: "javascript", version: 1, text: `frm.doc.em${eol}x${eol}` } });
    const { result } = await s.request("textDocument/completion", { textDocument: { uri }, position: { line: 0, character: 99 } });
    assert.deepStrictEqual(result?.[0].textEdit.range, { start: { line: 0, character: 8 }, end: { line: 0, character: 10 } });
  }
});

test("odd input gets an answer and does not stop the server", async (t) => {
  const s = await server(t, fixture(t));
  assert.strictEqual((await s.request("textDocument/hover", {})).error.code, -32601);
  assert.strictEqual((await s.request("textDocument/definition", {})).error.code, -32602);
  const pos = { line: 99, character: 99 };
  assert.strictEqual((await s.request("textDocument/definition", { textDocument: { uri: "untitled:x" }, position: pos })).result, null);
  s.notify("textDocument/didOpen", { textDocument: { uri: "untitled:x", languageId: "python", version: 1, text: '"User"' } });
  assert.strictEqual((await s.request("textDocument/definition", { textDocument: { uri: "untitled:x" }, position: pos })).result, null);
  s.notify("textDocument/didOpen", {});
  s.notify("$/cancelRequest", { id: 1 });
  s.child.stdin.write(s.frame("{ bad json"));
  s.child.stdin.write(s.frame("null"));
  // A message split across writes, in the middle of a multi-byte character.
  const m = s.frame({ jsonrpc: "2.0", method: "$/note", params: "é" });
  const cut = m.indexOf(0xc3) + 1;
  s.child.stdin.write(m.subarray(0, cut));
  await new Promise((r) => setTimeout(r, 30));
  s.child.stdin.write(m.subarray(cut));
  assert.deepStrictEqual(await s.def(API, 'x = "Us‸er"'), USER);
  assert.deepStrictEqual(s.unmatched.map((x) => x.error.code), [-32700, -32600]);
});

test("exits with 0 after shutdown, 1 without, and when stdin closes", async (t) => {
  const fx = fixture(t);
  const exit = (s) => new Promise((r) => s.child.on("exit", r));
  const a = await server(t, fx);
  assert.strictEqual((await a.request("shutdown")).result, null);
  assert.strictEqual((await a.request("textDocument/definition", {})).error.code, -32600);
  a.notify("exit");
  assert.strictEqual(await exit(a), 0);
  const b = await server(t, fx);
  b.notify("exit");
  assert.strictEqual(await exit(b), 1);
  const c = await server(t, fx);
  c.child.stdin.end();
  assert.strictEqual(await exit(c), 1);
});

test("the extension registers the server and embeds every file", () => {
  const ext = path.join(__dirname, "..");
  const toml = fs.readFileSync(path.join(ext, "extension.toml"), "utf8");
  assert.match(toml, /\[language_servers\.frappe-lsp\][^[]*\nlanguages = \["Python", "JavaScript"\]/);
  const rs = fs.readFileSync(path.join(ext, "src/lib.rs"), "utf8");
  for (const f of fs.readdirSync(path.join(ext, "lsp"))) assert.ok(rs.includes(`include_str!("../lsp/${f}")`), f);
});
