#!/usr/bin/env node
// Frappe IDE MCP server (stdio, newline-delimited JSON-RPC, zero dependencies).
// Tools: GitHub issues (via `gh`), DocType metadata (reads JSON from a bench), bench commands (allowlisted), Pilot (pilot.js).
"use strict";
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { pilotBenchFor, checkName, checkSiteInside, isBenchWritable, isPilotTarget, notWritable, pilotTools } = require("./pilot");

const SERVER = { name: "frappe-tools", version: "0.0.1" };

// ---------- helpers ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { maxBuffer: 20 * 1024 * 1024, timeout: opts.timeout || 120000, cwd: opts.cwd, env: process.env },
      (err, stdout, stderr) => resolve({ ok: !err, code: err && err.code, stdout: String(stdout), stderr: String(stderr) || (err ? err.message : "") }));
    child.stdin.end(); // a command that prompts fails instead of hanging
  });
}
const text = (t) => ({ content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t, null, 2) }] });
const fail = (t) => ({ isError: true, content: [{ type: "text", text: String(t) }] });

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
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

function* walk(dir, depth) {
  if (depth < 0) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === "public" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, depth - 1);
    else yield p;
  }
}
function doctypeFiles(bench) {
  const out = [];
  const apps = path.join(bench, "apps");
  for (const app of fs.readdirSync(apps)) {
    for (const f of walk(path.join(apps, app), 7)) {
      if (!f.endsWith(".json")) continue;
      const parts = f.split(path.sep);
      const n = parts.length;
      if (n > 3 && parts[n - 3] === "doctype" && parts[n - 2] + ".json" === parts[n - 1]) out.push({ app, file: f, name: parts[n - 2] });
    }
  }
  return out;
}

// ---------- tools ----------
const REPO_PROP = { type: "string", description: "owner/name. Defaults to the repo of the current directory." };
const BENCH_PROP = { type: "string", description: "Path to the bench. Defaults to $FRAPPE_BENCH_PATH or auto-detect from the cwd." };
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

const tools = {
  frappe_list_issues: {
    description: "List GitHub issues (the task list) for a repository.",
    inputSchema: { type: "object", properties: { repo: REPO_PROP, state: { type: "string", enum: ["open", "closed", "all"] }, labels: { type: "array", items: { type: "string" } }, assignee: { type: "string" }, limit: { type: "number" } } },
    async handler(a) {
      const args = ["issue", "list", "--json", "number,title,state,labels,assignees,updatedAt,url", "--state", a.state || "open", "--limit", String(a.limit || 30)];
      if (a.repo) args.push("--repo", a.repo);
      if (a.assignee) args.push("--assignee", a.assignee);
      for (const l of a.labels || []) args.push("--label", l);
      const r = await run("gh", args);
      return r.ok ? text(JSON.parse(r.stdout)) : fail(r.stderr || "gh failed");
    },
  },
  frappe_get_issue: {
    description: "Get one GitHub issue with body and comments.",
    inputSchema: { type: "object", properties: { number: { type: "number" }, repo: REPO_PROP }, required: ["number"] },
    async handler(a) {
      const args = ["issue", "view", String(a.number), "--json", "number,title,state,body,labels,assignees,comments,url"];
      if (a.repo) args.push("--repo", a.repo);
      const r = await run("gh", args);
      return r.ok ? text(JSON.parse(r.stdout)) : fail(r.stderr || "gh failed");
    },
  },
  frappe_find_doctypes: {
    description: "Search DocTypes across all apps in a bench by name substring.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, bench_path: BENCH_PROP }, required: ["query"] },
    async handler(a) {
      const bench = findBench(a.bench_path);
      if (!bench) return fail("No bench found. Set bench_path or $FRAPPE_BENCH_PATH.");
      const q = slug(a.query);
      return text(doctypeFiles(bench).filter((d) => d.name.includes(q)).map((d) => ({ doctype: d.name, app: d.app, file: path.relative(bench, d.file) })));
    },
  },
  frappe_doctype_info: {
    description: "Summarise a DocType from its JSON: fields, links, permissions, and sibling controller/client files.",
    inputSchema: { type: "object", properties: { doctype: { type: "string", description: "DocType name, e.g. 'Sales Invoice'" }, bench_path: BENCH_PROP }, required: ["doctype"] },
    async handler(a) {
      const bench = findBench(a.bench_path);
      if (!bench) return fail("No bench found. Set bench_path or $FRAPPE_BENCH_PATH.");
      const hit = doctypeFiles(bench).find((d) => d.name === slug(a.doctype));
      if (!hit) return fail(`DocType '${a.doctype}' not found in ${bench}/apps`);
      const j = JSON.parse(fs.readFileSync(hit.file, "utf8"));
      const dir = path.dirname(hit.file);
      return text({
        doctype: j.name, app: hit.app, module: j.module, istable: !!j.istable, issingle: !!j.issingle, is_submittable: !!j.is_submittable,
        naming_rule: j.naming_rule || j.autoname, title_field: j.title_field,
        fields: (j.fields || []).map((f) => ({ fieldname: f.fieldname, fieldtype: f.fieldtype, label: f.label, options: f.options, reqd: f.reqd ? 1 : undefined })),
        permissions: (j.permissions || []).map((p) => ({ role: p.role, read: p.read, write: p.write, create: p.create, delete: p.delete, submit: p.submit })),
        files: fs.readdirSync(dir).map((f) => path.relative(bench, path.join(dir, f))),
      });
    },
  },
  frappe_bench: {
    description: "Run an allowlisted bench command (through Pilot for Pilot benches): " + Object.keys(BENCH_ALLOW).join(", ") + ". Commands needing a site require `site`. " + BENCH_MUTATING.join("/") + " only work on benches named harness-* or listed in FRAPPE_WRITABLE_BENCHES.",
    inputSchema: { type: "object", properties: { command: { type: "string", enum: Object.keys(BENCH_ALLOW) }, site: { type: "string" }, extra_args: { type: "array", items: { type: "string" }, description: "Extra flags, e.g. ['--app','erpnext'] for run-tests. Only a fixed set per command is accepted." }, bench_path: BENCH_PROP }, required: ["command"] },
    async handler(a) {
      const tpl = BENCH_ALLOW[a.command];
      if (!tpl) return fail("Command not allowed: " + a.command);
      const bench = findBench(a.bench_path);
      if (!bench) return fail("No bench found. Set bench_path or $FRAPPE_BENCH_PATH.");
      if (tpl.includes("{site}") && !a.site) return fail("This command needs `site`.");
      if (a.site !== undefined) checkName(a.site, "site");
      const extra = checkExtraArgs(a.command, a.extra_args || []);
      const args = tpl.map((x) => (x === "{site}" ? a.site : x)).concat(extra);
      const inv = benchInvocation(bench, a.command, args, a.site);
      const r = await run(inv.cmd, inv.args, { cwd: bench, timeout: 600000 });
      return text({ ok: r.ok, command: [path.basename(inv.cmd), ...inv.args].join(" "), stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-4000) });
    },
  },
};

Object.assign(tools, pilotTools({ run, text, fail }));

// ---------- JSON-RPC over stdio ----------
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }
async function handle(m) {
  const { id, method, params } = m;
  if (id === undefined) return; // notification
  try {
    if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: (params && params.protocolVersion) || "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER } });
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) } });
    if (method === "tools/call") {
      const t = tools[params.name];
      if (!t) return send({ jsonrpc: "2.0", id, result: fail("Unknown tool " + params.name) });
      let res;
      try { res = await t.handler(params.arguments || {}); } catch (e) { res = fail(e.message); }
      return send({ jsonrpc: "2.0", id, result: res });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  } catch (e) {
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } });
  }
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) { try { handle(JSON.parse(line)); } catch (e) { /* ignore bad line */ } }
  }
});
