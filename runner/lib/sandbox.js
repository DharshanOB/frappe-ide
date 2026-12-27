// macOS Seatbelt (sandbox-exec) profile, scrubbed environment, and the one function that runs untrusted commands.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CLAUDE_AUTH_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

// Credential stores and private data under HOME that sandboxed code may not read.
const DENIED_HOME_PATHS = [
  ".ssh", ".config/gh", ".netrc", ".git-credentials", ".aws",
  ".gitconfig", ".config/git/config", ".config/git/credentials", ".gnupg", ".azure", ".kube", ".docker", ".config/gcloud", ".npmrc", ".pypirc",
  ".cargo/credentials", ".cargo/credentials.toml", ".zsh_history", ".bash_history",
  "Library/Cookies", "Library/Safari", "Library/Mail", "Library/Messages",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  "Library/Application Support/Claude",
];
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

function homes(env) {
  return withReal([env.HOME, os.userInfo().homedir].filter(Boolean));
}

function findCommands(names, env) {
  const dirs = [...String(env.PATH || "").split(":").filter(Boolean),
    "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin", "/Library/Developer/CommandLineTools/usr/libexec/git-core",
    "/Applications/Xcode.app/Contents/Developer/usr/libexec/git-core", "/opt/homebrew/opt/git/libexec/git-core"];
  return withReal(dirs.flatMap((d) => names.map((n) => path.join(d, n))));
}

function buildProfile({ runDir, denyRead = [], allowKeychain = false, env = process.env }) {
  const root = fs.realpathSync(runDir);
  const hs = homes(env);
  const reads = hs.flatMap((h) => DENIED_HOME_PATHS.map((p) => path.join(h, p))).concat(denyRead);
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
(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper"))

; credentials
(deny file-read* ${withReal(reads).map((p) => `(subpath ${q(p)})`).join(" ")})
(deny process-exec* (regex #"/(${names})$"))
(deny process-exec* ${binaries.map((p) => `(literal ${q(p)})`).join(" ")})
(deny file-read-data ${binaries.map((p) => `(literal ${q(p)})`).join(" ")})

; ways to get work done by a process outside the sandbox
(deny mach-lookup)
(allow mach-lookup ${mach.map((s) => `(global-name ${q(s)})`).join(" ")})
(deny appleevent-send)
(deny job-creation)
(deny process-exec* (literal "/bin/launchctl") (literal "/usr/bin/open") (literal "/usr/bin/osascript"))
(deny network-outbound (remote unix-socket))
(allow network-outbound (literal "/private/var/run/mDNSResponder") (remote unix-socket (subpath ${q(root)})))
(deny file-read* (regex #"^/dev/ttys"))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny signal)
(allow signal (target same-sandbox))
(deny process-info* (target others))
(allow process-info* (target same-sandbox))
`;
}

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_KEY|ACCESS_KEY/i;
const NEVER_PASS = ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK"];
const KEEP_CLAUDE = /^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_USE_\w+|CLAUDE_CODE_MAX_\w+)$/;

function buildEnv({ runDir, base = process.env, identity = {}, claudeAuth = false, claudeConfigDir = null, passEnv = [] }) {
  const never = passEnv.find((k) => NEVER_PASS.includes(k));
  if (never) throw new Error(`--pass-env: ${never} is never passed to sandboxed commands`);
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (passEnv.includes(k) || (claudeAuth && CLAUDE_AUTH_VARS.includes(k))) { env[k] = v; continue; }
    if (SECRET_NAME.test(k) || /^(SSH_|GIT_|GH_|GITHUB_|AWS_)/.test(k)) continue;
    if (/^CLAUDE/.test(k) && !KEEP_CLAUDE.test(k)) continue;
    env[k] = v;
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

const active = new Set();
const killAll = () => { for (const kill of active) kill("SIGKILL"); };

// Runs an untrusted command. `profile` null means --no-sandbox. The command gets its own session, so it has no
// controlling terminal, and its process group is killed when it ends or times out.
function runUntrusted(cmd, args, { profile, cwd, env, timeoutMs = 1800000, logFile = null }) {
  if (profile === undefined) throw new Error("runUntrusted: profile is required"); // never fall back to no sandbox
  return new Promise((resolve) => {
    const [bin, argv] = profile === null ? [cmd, args] : [SANDBOX_EXEC, ["-p", profile, cmd, ...args]];
    const child = spawn(bin, argv, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const killGroup = (sig) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* already gone */ } };
    active.add(killGroup);
    const tail = { out: "", err: "" };
    const file = logFile ? fs.createWriteStream(logFile) : null;
    const collect = (k) => (d) => { tail[k] = (tail[k] + d).slice(-1024 * 1024); if (file) file.write(d); };
    child.stdout.setEncoding("utf8").on("data", collect("out"));
    child.stderr.setEncoding("utf8").on("data", collect("err"));
    let timedOut = false;
    let hard;
    let drain;
    const soft = setTimeout(() => { timedOut = true; killGroup("SIGTERM"); hard = setTimeout(() => killGroup("SIGKILL"), 5000); }, timeoutMs);
    const finish = (res) => {
      clearTimeout(soft); clearTimeout(hard); clearTimeout(drain);
      active.delete(killGroup);
      const done = () => resolve({ out: tail.out.trim(), err: tail.err.trim(), ...(timedOut ? { timedOut } : {}), ...res });
      if (file) file.end(done); else done();
    };
    child.on("error", (e) => finish({ ok: false, code: null, error: e.message }));
    child.on("exit", () => {
      killGroup("SIGKILL"); // background leftovers also hold the pipes open
      drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 2000); // so does one that left the group
    });
    child.on("close", (code) => finish({ ok: code === 0 && !timedOut, code }));
  });
}

module.exports = { buildProfile, buildEnv, assertAvailable, runUntrusted, killAll, CLAUDE_AUTH_VARS };
