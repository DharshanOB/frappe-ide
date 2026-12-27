"use strict";
const { spawnSync } = require("child_process");

// Flags that never take a value, so `run --no-sandbox 42` does not swallow the issue number.
const BOOLEAN = new Set(["pr", "once", "no-sandbox", "allow-keychain", "allow-localhost", "comment", "print"]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN.has(k) || next === undefined || next.startsWith("--")) out[k] = true;
      else { out[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

const SH_TIMEOUT_MS = 600000; // nothing outside the sandbox may block the runner forever

// Runs a trusted command OUTSIDE the sandbox. Never use it with the clone as cwd once the agent has run.
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, timeout: SH_TIMEOUT_MS, killSignal: "SIGKILL", ...opts });
  return { ok: r.status === 0, code: r.status, out: (r.stdout || "").trim(), err: (r.stderr || (r.error && r.error.message) || "").trim() };
}

function positiveNumber(opts, key, fallback) {
  if (opts[key] === undefined) return fallback;
  const n = Number(opts[key]);
  if (opts[key] === true || !Number.isFinite(n) || n <= 0) throw new Error(`--${key} needs a positive number`);
  return n;
}

// --pass-env reaches every sandboxed command, --agent-env only the agent.
const envNames = (opts, flag) => (opts[flag] ? String(opts[flag]).split(",").map((s) => s.trim()).filter(Boolean) : []);

// For the terminal: text from issues, agents and file names without control characters.
const plain = (s) => String(s === undefined || s === null ? "" : s).replace(/[\p{C}\s]+/gu, " ").trim();

const log = (...a) => console.error("[runner]", ...a);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

module.exports = { parseArgs, sh, positiveNumber, envNames, plain, log, slug };
