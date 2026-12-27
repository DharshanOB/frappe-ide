"use strict";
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

function server(t, fx, env = {}, cwd = fx.root) {
  const child = spawn(process.execPath, [SERVER], {
    cwd,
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

module.exports = { fixture, server, calls, bench };
