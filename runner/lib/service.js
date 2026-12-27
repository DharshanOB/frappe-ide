// `service`: a launchd LaunchAgent that runs `watch`. The runner writes the plist but never loads it: starting something that
// works unattended is left to the user. The plist holds no tokens; those come from --env-file when the service starts.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { sh, slug, envNames } = require("./util");
const { buildEnv, CLAUDE_AUTH_VARS } = require("./sandbox");
const { agentKind } = require("./agent");
const { readEnvFile } = require("./envfile");
const { runsDirOf } = require("./records");
const { checkWatch } = require("./watch");

const VALUE_FLAGS = ["repo", "base", "label", "trusted", "interval", "verify", "agent", "acp-cmd", "agent-cmd", "tools", "model", "max-turns",
  "budget", "timeout", "daily-runs", "daily-budget", "pass-env", "agent-env", "pilot-bench", "pilot-app"];
const PATH_FLAGS = ["repo-dir", "runs-dir", "env-file"];
const BOOLEAN_FLAGS = ["pr", "comment"];

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|CREDENTIAL/i;
const SECRET_SHAPE = /sk-ant-|sk-[A-Za-z0-9_-]{16,}|gh[opsur]_[A-Za-z0-9]{20,}|github_pat_|glpat-|xox[abprs]-|AKIA[A-Z0-9]{16}|:\/\/[^/\s:@]*:[^/\s@]+@/;

function hasSecret(text, fileEnv) {
  const values = Object.entries(process.env).filter(([k]) => SECRET_NAME.test(k)).map(([, v]) => v).concat(Object.values(fileEnv));
  return SECRET_SHAPE.test(text) || values.some((v) => v.length >= 8 && text.includes(v));
}

function xml(value) {
  if (/[\x00-\x08\x0b-\x1f]/.test(value)) throw new Error("service: control characters are not allowed in options");
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
const string = (s) => `<string>${xml(String(s))}</string>`;

const labelOf = (repoDir) => `com.frappe-runner.${slug(path.basename(repoDir)) || "repo"}-${crypto.createHash("sha256").update(repoDir).digest("hex").slice(0, 8)}`;
const plistPath = (label) => path.join(process.env.HOME || os.homedir(), "Library", "LaunchAgents", label + ".plist");
const domain = () => `gui/${process.getuid()}`;

function buildPlist(opts) {
  const known = [...VALUE_FLAGS, ...PATH_FLAGS, ...BOOLEAN_FLAGS, "print", "_"];
  checkWatch(opts);
  const unknown = Object.keys(opts).find((k) => !known.includes(k));
  if (unknown) throw new Error(`service install does not take --${unknown}`);
  const novalue = [...VALUE_FLAGS, ...PATH_FLAGS].find((k) => opts[k] === true);
  if (novalue) throw new Error(`--${novalue} needs a value`);
  const repoDir = opts["repo-dir"];
  if (!sh("git", ["rev-parse", "--git-dir"], { cwd: repoDir }).ok) throw new Error("--repo-dir is not a git repo: " + repoDir);

  const fileEnv = opts["env-file"] ? readEnvFile(opts["env-file"]) : {};
  const passEnv = ["pass-env", "agent-env"].flatMap((flag) => envNames(opts, flag));
  buildEnv({ runDir: repoDir, passEnv }); // refuses names that are never passed
  const missing = passEnv.find((k) => !(k in fileEnv));
  if (missing) throw new Error(`--pass-env/--agent-env ${missing}: launchd does not have your shell's variables; put it in the --env-file`);
  if (agentKind(opts) === "claude" && !CLAUDE_AUTH_VARS.some((k) => fileEnv[k])) {
    throw new Error("the service cannot use Claude's Keychain login: run `claude setup-token`, put CLAUDE_CODE_OAUTH_TOKEN=... in a file only you can read, and pass it with --env-file");
  }

  const runsDir = runsDirOf(opts);
  const args = [process.execPath, path.join(__dirname, "..", "frappe-runner.js"), "watch", "--repo-dir", repoDir, "--runs-dir", runsDir];
  if (opts["env-file"]) args.push("--env-file", fs.realpathSync(opts["env-file"]));
  for (const k of VALUE_FLAGS) if (opts[k] !== undefined) args.push("--" + k, opts[k]);
  for (const k of BOOLEAN_FLAGS) if (opts[k]) args.push("--" + k);
  const searchPath = process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
  if (hasSecret([...args, searchPath].join("\n"), fileEnv)) throw new Error("the options contain what looks like a token or password, and the plist must not. Put it in the --env-file; name it in --agent-env or --pass-env if a sandboxed command needs it.");

  const label = labelOf(repoDir);
  const logFile = path.join(runsDir, "service.log");
  // KeepAlive restarts it after a crash. ExitTimeOut leaves time to drop a throwaway site before launchd kills it.
  return { label, runsDir, text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(label)}
  <key>ProgramArguments</key>
  <array>
${args.map((a) => "    " + string(a)).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key>${string(searchPath)}</dict>
  <key>WorkingDirectory</key>${string(repoDir)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ExitTimeOut</key><integer>900</integer>
  <key>StandardOutPath</key>${string(logFile)}
  <key>StandardErrorPath</key>${string(logFile)}
</dict>
</plist>
` };
}

function service(sub, rawOpts) {
  const opts = { ...rawOpts, "repo-dir": fs.realpathSync(path.resolve(rawOpts["repo-dir"] || ".")) };
  const label = labelOf(opts["repo-dir"]);
  const file = plistPath(label);
  const target = `${domain()}/${label}`;
  const state = () => sh("launchctl", ["print", target]);

  if (sub === "install") {
    const { text, runsDir } = buildPlist(opts);
    if (opts.print) return text.trimEnd();
    if (fs.existsSync(file)) throw new Error(`already installed: ${file} (run service uninstall first)`);
    fs.mkdirSync(runsDir, { recursive: true }); // launchd does not create the log's directory
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600, flag: "wx" });
    return `wrote ${file}\nIt is not running yet. macOS starts it at your next login; to start it now:\n  launchctl bootstrap ${domain()} '${file}'`;
  }
  if (sub === "uninstall") {
    const loaded = state().ok;
    if (loaded) {
      const r = sh("launchctl", ["bootout", target], { timeout: 960000 });
      if (!r.ok && state().ok) throw new Error(`could not stop ${label}: ${r.err || "launchctl bootout failed"}`);
    }
    const installed = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    return installed || loaded ? `${loaded ? "stopped and " : ""}removed ${label}` : `${label} is not installed`;
  }
  if (sub === "status") {
    const s = state();
    const field = (name) => (new RegExp(`^\\s*${name} = (.+)$`, "m").exec(s.out) || [])[1];
    const detail = [field("state") || "unknown state", field("pid") && `pid ${field("pid")}`, field("last exit code") && `last exit code ${field("last exit code")}`].filter(Boolean).join(", ");
    return `${label}: ${fs.existsSync(file) ? "installed" : "not installed"}, ${s.ok ? "loaded, " + detail : "not loaded"}`;
  }
  throw new Error("usage: frappe-runner service install|uninstall|status --repo-dir <path>");
}

module.exports = { service };
