// macOS Seatbelt (sandbox-exec) profile, scrubbed environment, and the one function that runs untrusted commands.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { plain, log } = require("./util");
const { spawn, execFile, execFileSync } = require("child_process");

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CLAUDE_AUTH_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const GEMINI_AUTH_VARS = ["GEMINI_API_KEY", "GOOGLE_AI_API_KEY"];

// Credential stores and private data under HOME that sandboxed code may not read.
const DENIED_HOME_PATHS = [
  ".ssh", ".config/gh", ".netrc", ".git-credentials", ".aws",
  ".gitconfig", ".config/git/config", ".config/git/credentials", ".gnupg", ".azure", ".kube", ".docker", ".config/gcloud", ".npmrc", ".pypirc",
  ".config/frappe-runner", ".config/frappe-runner.env", // --env-file: closed to every run, not only to those that use it
  ".pgpass", ".my.cnf", ".vault-token", ".terraform.d",
  ".cargo/credentials", ".cargo/credentials.toml", ".zsh_history", ".bash_history",
  "Library/Cookies", "Library/Safari", "Library/Mail", "Library/Messages",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  "Library/Application Support/Claude",
  ".config/benchpress", ".config/zed", "Library/Application Support/Benchpress", // Benchpress keeps API keys in plain text
  ".codex", ".gemini", ".config/github-copilot", ".copilot", ".continue", ".config/opencode", ".cursor",
];
// Zed's database and threads are closed too, but not the agents it installs: --acp-cmd can name one of them.
const ZED_DATA = "Library/Application Support/Zed";
const ZED_AGENTS = "external_agents";
const DENIED_COMMANDS = ["gh", "security", "git-credential-osxkeychain"];

// Mach services needed for user lookup, DNS, TLS trust and logging. Everything else is denied: Keychain,
// LaunchServices, Apple events, pasteboard and so on would let code act outside the sandbox.
const MACH_ALLOWED = [
  "com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership",
  "com.apple.system.notification_center", "com.apple.system.logger", "com.apple.logd", "com.apple.diagnosticd",
  "com.apple.SystemConfiguration.configd", "com.apple.SystemConfiguration.DNSConfiguration",
  "com.apple.trustd", "com.apple.trustd.agent", "com.apple.TrustEvaluationAgent",
];
const MACH_KEYCHAIN = ["com.apple.SecurityServer", "com.apple.securityd", "com.apple.securityd.xpc"];

const q = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
// Seatbelt matches resolved paths, so name both the path and what it points to.
const withReal = (paths) => [...new Set(paths.flatMap((p) => [p, real(p)]).filter(Boolean))];

// Where the links in a directory lead, also through linked directories: Seatbelt checks the target, not the link.
function linkTargets(dir) {
  const found = new Set();
  const visit = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { if (["ENOENT", "ENOTDIR"].includes(e.code)) return; throw e; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) visit(p);
      const target = e.isSymbolicLink() ? real(p) : null;
      if (target && !found.has(target)) { found.add(target); visit(target); }
    }
  };
  visit(dir);
  return [...found];
}

function homes(env) {
  return withReal([env.HOME, os.userInfo().homedir].filter(Boolean));
}

function findCommands(names, env) {
  const dirs = [...String(env.PATH || "").split(":").filter(Boolean),
    "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin", "/Library/Developer/CommandLineTools/usr/libexec/git-core",
    "/Applications/Xcode.app/Contents/Developer/usr/libexec/git-core", "/opt/homebrew/opt/git/libexec/git-core"];
  return withReal(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

function pilotRules({ denyRead, allowRead }) {
  const open = withReal(allowRead);
  const parents = [...new Set(open.flatMap((p) => [path.dirname(p), path.dirname(path.dirname(p))]))]; // to resolve paths
  return `; Pilot
(deny file-read* ${withReal(denyRead).map((p) => `(subpath ${q(p)})`).join(" ")})
(allow file-read* ${open.map((p) => `(subpath ${q(p)})`).join(" ")})
(allow file-read-metadata ${parents.map((p) => `(literal ${q(p)})`).join(" ")})

`;
}

// One rule with an exception rather than a deny and an allow: an allow could reopen a store that another rule closes.
// The metadata of the folder itself is needed to resolve paths below it.
function zedRules(hs) {
  return withReal(hs.map((h) => path.join(h, ZED_DATA))).map((p) => `(deny file-read* (require-all (subpath ${q(p)}) (require-not (literal ${q(p)})) (require-not (subpath ${q(path.join(p, ZED_AGENTS))}))))
(deny file-read-data (literal ${q(p)}))
`).join("");
}

// `pilot` closes directories and reopens parts of them; every other denial comes after it and wins. The options after allowLocalhost serve the site steps (lib/site.js) only.
// Listening is refused, or code that outlives its run could pose as a local service to a later one.
function buildProfile({ runDir, denyRead = [], pilot = null, allowKeychain = false, allowLocalhost = false, allowWrite = [], localPorts = [], listenPort = null, unixSockets = [], denyExec = [], env = process.env }) {
  const root = fs.realpathSync(runDir);
  const hs = homes(env);
  const reads = hs.flatMap((h) => DENIED_HOME_PATHS.map((p) => path.join(h, p))).concat(denyRead, hs.flatMap((h) => linkTargets(path.join(h, ".config/frappe-runner"))));
  if (allowKeychain) {
    // Claude's own login lives next to private transcripts: leave the config readable, hide the history.
    for (const h of hs) reads.push(...[".claude/projects", ".claude/history.jsonl", ".claude/paste-cache", ".claude/file-history", ".claude/uploads"].map((p) => path.join(h, p)));
  } else {
    for (const h of hs) reads.push(path.join(h, ".claude"), path.join(h, ".claude.json"), path.join(h, "Library/Keychains"));
  }
  const commands = DENIED_COMMANDS.filter((c) => !(allowKeychain && c === "security"));
  const binaries = findCommands(commands, env);
  const names = commands.map((c) => c.replace(/-/g, "\\-")).join("|");
  const mach = allowKeychain ? MACH_ALLOWED.concat(MACH_KEYCHAIN) : MACH_ALLOWED;
  return `(version 1)
(allow default)

; writes: only this run's directory (its TMPDIR and agent state are inside it)
(deny file-write*)
(allow file-write* (subpath ${q(root)}))
(deny file-write-unlink file-write-create (literal ${q(root)}))
${withReal(allowWrite).map((p) => `(allow file-write* (subpath ${q(p)}))\n`).join("")}(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper"))

${pilot ? pilotRules(pilot) : ""}; credentials
(deny file-read* ${withReal(reads).map((p) => `(subpath ${q(p)})`).join(" ")})
${zedRules(hs)}(deny file-read* (regex #"^/(opt/homebrew|usr/local)/var/(mysql|postgresql[^/]*|db/redis)(/|$)"))
(deny process-exec* (regex #"/(${names})$"))
(deny process-exec* ${binaries.map((p) => `(literal ${q(p)})`).join(" ")})
(deny file-read-data ${binaries.map((p) => `(literal ${q(p)})`).join(" ")})

; ways to get work done by a process outside the sandbox
(deny mach-lookup)
(allow mach-lookup ${mach.map((s) => `(global-name ${q(s)})`).join(" ")})
(deny appleevent-send)
(deny job-creation)
(deny process-exec* (literal "/bin/launchctl") (literal "/usr/bin/open") (literal "/usr/bin/osascript"))
${withReal(denyExec).map((p) => `(deny process-exec* (literal ${q(p)}))\n`).join("")}(deny network-outbound (remote unix-socket))
(allow network-outbound (literal "/private/var/run/mDNSResponder") (remote unix-socket (subpath ${q(root)})))
${withReal(unixSockets).map((p) => `(allow network-outbound (literal ${q(p)}))\n`).join("")}${allowLocalhost ? "" : '(deny network-outbound (remote ip "localhost:*"))\n'}${localPorts.map((p) => `(allow network-outbound (remote ip "localhost:${Number(p)}"))\n`).join("")}${allowLocalhost ? "" : `(deny network-bind network-inbound)\n(allow network-bind network-inbound (local unix-socket (subpath ${q(root)})))\n`}${listenPort ? `(deny network-outbound)\n(allow network-bind network-inbound (local ip "localhost:${Number(listenPort)}"))\n` : ""}(deny file-read* (regex #"^/dev/ttys"))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny signal)
(allow signal (target same-sandbox))
(deny process-info* (target others))
(allow process-info* (target same-sandbox))
`;
}

// Everything not listed is dropped; --pass-env adds names. Git settings and TMPDIR are set below.
const ENV_ALLOWED = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TERM|TZ|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/;
const AGENT_ENV_ALLOWED = /^(ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR|CLAUDE_CODE_USE_\w+|CLAUDE_CODE_MAX_\w+)$/;
const NEVER_PASS = ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK"];

function checkPassable(names) {
  const never = names.find((k) => NEVER_PASS.includes(k));
  if (never) throw new Error(`${never} is never passed to sandboxed commands`);
}

function buildEnv({ runDir, base = process.env, identity = {}, claudeAuth = false, antigravityAuth = false, claudeConfigDir = null, passEnv = [] }) {
  checkPassable(passEnv);
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (
      ENV_ALLOWED.test(k) ||
      passEnv.includes(k) ||
      (claudeAuth && (CLAUDE_AUTH_VARS.includes(k) || AGENT_ENV_ALLOWED.test(k))) ||
      (antigravityAuth && GEMINI_AUTH_VARS.includes(k))
    ) env[k] = v;
  }
  const tmp = path.join(runDir, "tmp");
  Object.assign(env, {
    TMPDIR: tmp, TMP: tmp, TEMP: tmp, CLAUDE_CODE_TMPDIR: tmp, TMPPREFIX: path.join(tmp, "zsh"), // zsh heredocs
    // no user or system git config: it can carry tokens, credential helpers and signing keys
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: identity.name || "frappe-runner", GIT_COMMITTER_NAME: identity.name || "frappe-runner",
    GIT_AUTHOR_EMAIL: identity.email || "frappe-runner@localhost", GIT_COMMITTER_EMAIL: identity.email || "frappe-runner@localhost",
    NPM_CONFIG_USERCONFIG: "/dev/null",
  });
  if (claudeConfigDir) env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  return env;
}

function assertAvailable() {
  if (process.platform !== "darwin" || !fs.existsSync(SANDBOX_EXEC)) {
    throw new Error("the sandbox needs macOS sandbox-exec; pass --no-sandbox to run without isolation (not allowed with watch)");
  }
}

// Finds processes that left the group (setsid) by their environment marker or by having been seen as a descendant.
// Best effort: one that clears its environment and detaches between two scans is missed, but stays sandboxed.
const PS = ["/bin/ps", ["-axEww", "-o", "pid=,ppid=,lstart=,command="], { env: { LC_ALL: "C" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10000 }];
function tracker(marker) {
  const seen = new Map(); // pid -> start time, so a reused pid is never mistaken for ours
  const scan = (text) => {
    const now = new Map();
    for (const line of String(text).split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s(.*)$/.exec(line);
      if (m) now.set(Number(m[1]), { ppid: Number(m[2]), start: m[3], ours: m[4].includes(marker) });
    }
    const live = (pid) => now.has(pid) && seen.get(pid) === now.get(pid).start;
    for (let grew = true; grew;) {
      grew = false;
      for (const [pid, p] of now) if (!live(pid) && (p.ours || live(p.ppid))) { seen.set(pid, p.start); grew = true; }
    }
    return [...seen.keys()].filter(live);
  };
  return {
    poll: () => execFile(...PS, (e, out) => { if (!e) scan(out); }),
    reap: () => {
      try { for (const pid of scan(execFileSync(...PS))) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } } catch { /* ps failed */ }
    },
  };
}

const MAX_LOG = 64 * 1024 * 1024;

const active = new Set();
const kept = new Set();
const killAll = (all = false) => { for (const abort of [...active, ...(all ? kept : [])]) abort(); };

// Runs an untrusted command. `profile` null means --no-sandbox. The command gets its own session, so it has no
// controlling terminal, and its process group and tracked descendants are killed when it ends or times out.
// `talk(child)` gets the child to hold a conversation over its stdin and stdout. `signal` stops it early. `keepOnKill` exempts it from killAll(), but not from killAll(true): dropping a site must survive the first Ctrl-C.
function runUntrusted(cmd, args, { profile, cwd, env, timeoutMs = 1800000, logFile = null, maxLogBytes = MAX_LOG, signal = null, keepOnKill = false, input = null, talk = null, onSpawn = null, softSignal = "SIGTERM" }) {
  if (profile === undefined) throw new Error("runUntrusted: profile is required"); // never fall back to no sandbox
  return new Promise((resolve) => {
    const [bin, argv] = profile === null ? [cmd, args] : [SANDBOX_EXEC, ["-p", profile, cmd, ...args]];
    const id = crypto.randomUUID();
    const child = spawn(bin, argv, { cwd, env: { ...env, FRAPPE_RUNNER_ID: id }, detached: true, stdio: [input === null && !talk ? "ignore" : "pipe", "pipe", "pipe"] });
    if (input !== null) child.stdin.on("error", () => {}).end(input);
    if (onSpawn && child.pid) onSpawn(child.pid); // sandbox-exec becomes the command, so this is its pid
    const killGroup = (sig) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const strays = tracker("FRAPPE_RUNNER_ID=" + id);
    const polling = setInterval(strays.poll, 1000);
    const abort = () => { killGroup("SIGKILL"); strays.reap(); };
    const running = keepOnKill ? kept : active;
    running.add(abort);
    if (signal) { if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true }); }
    const tail = { out: "", err: "" };
    const file = logFile ? fs.createWriteStream(logFile) : null;
    let room = file ? maxLogBytes : -1; // below zero: log no more
    const flow = (how) => { child.stdout[how](); child.stderr[how](); };
    if (file) {
      file.on("drain", () => flow("resume"));
      file.on("error", (e) => { room = -1; log(`cannot write ${logFile}: ${e.message}`); flow("resume"); });
    }
    const collect = (k) => (d) => {
      tail[k] = (tail[k] + d).slice(-1024 * 1024);
      if (room < 0) return;
      room -= Buffer.byteLength(d);
      // A full buffer pauses the command until the disk has caught up.
      if (!file.write(room >= 0 ? d : `\n[frappe-runner: log truncated at ${maxLogBytes} bytes]\n`)) flow("pause");
    };
    child.stdout.setEncoding("utf8").on("data", collect("out"));
    child.stderr.setEncoding("utf8").on("data", collect("err"));
    if (talk) { child.stdin.on("error", () => {}); talk(child); }
    let timedOut = false;
    let hard;
    let drain;
    const soft = setTimeout(() => { timedOut = true; killGroup(softSignal); hard = setTimeout(() => killGroup("SIGKILL"), softSignal === "SIGTERM" ? 5000 : 30000); }, timeoutMs);
    const finish = (res) => {
      clearTimeout(soft); clearTimeout(hard); clearTimeout(drain); clearInterval(polling);
      strays.reap();
      running.delete(abort);
      if (signal) signal.removeEventListener("abort", abort);
      const done = () => resolve({ out: tail.out.trim(), err: tail.err.trim(), ...(timedOut ? { timedOut } : {}), ...res });
      if (file) file.end(done); else done();
    };
    child.on("error", (e) => finish({ ok: false, code: null, error: e.message }));
    child.on("exit", () => {
      killGroup("SIGKILL"); // background leftovers also hold the pipes open
      strays.reap(); // so do those that left the group
      drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 2000);
    });
    child.on("close", (code, killedBy) => finish({ ok: code === 0 && !timedOut, code, ...(killedBy ? { killedBy } : {}) }));
  });
}

// Deletes a directory untrusted code could write to. It is emptied inside a sandbox that can write nowhere else, so links
// swapped in by a surviving process cannot redirect the deletion. Locks, access lists and modes go first; two rounds,
// because each can hide the other inside a directory.
const EMPTY = `for i in 1 2; do chflags -R nouchg,nouappnd "$1"; chmod -RN "$1"; chmod -R u+rwX "$1"; done 2>/dev/null; exec find "$1" -mindepth 1 -delete`;
async function removeUntrustedDir(dir) {
  const r = await runUntrusted("sh", ["-c", EMPTY, "sh", dir], { profile: buildProfile({ runDir: dir }), cwd: path.dirname(dir), env: buildEnv({ runDir: dir }), timeoutMs: 300000, keepOnKill: true });
  try { fs.rmdirSync(dir); } catch (e) { throw new Error(`could not remove ${dir}: ${plain((r.err || r.error || e.message).slice(-300))}`); }
}

module.exports = { buildProfile, buildEnv, checkPassable, assertAvailable, runUntrusted, removeUntrustedDir, killAll, CLAUDE_AUTH_VARS, GEMINI_AUTH_VARS };
