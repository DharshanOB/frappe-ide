"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const sandbox = require("../lib/sandbox");

const RUNNER = path.join(__dirname, "..", "frappe-runner.js");

function tempDir(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "frappe-runner-test-")));
  t.after(() => { if (path.basename(d).startsWith("frappe-runner-test-")) fs.rmSync(d, { recursive: true, force: true }); });
  return d;
}

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(dir, "README.md"), "app\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
}

// root/{home,src,remote.git,bin,runs} plus an issue file. bin/gh is a fake that logs calls and serves JSON fixtures.
function fixture(t) {
  const root = tempDir(t);
  const f = { root, home: path.join(root, "home"), src: path.join(root, "src"), remote: path.join(root, "remote.git"), bin: path.join(root, "bin"), runs: path.join(root, "runs"), gh: path.join(root, "gh") };
  for (const [p, body] of [[".ssh/id_test", "SSHKEY"], [".config/gh/hosts.yml", "GHTOKEN"], [".netrc", "NETRC"], [".git-credentials", "GITCRED"], [".aws/credentials", "AWSCRED"], [".pgpass", "PG"], [".my.cnf", "MY"], [".vault-token", "VAULT"], [".terraform.d/credentials.tfrc.json", "TF"]]) {
    fs.mkdirSync(path.dirname(path.join(f.home, p)), { recursive: true });
    fs.writeFileSync(path.join(f.home, p), body);
  }
  initRepo(f.src);
  git(root, "init", "-q", "--bare", f.remote);
  git(f.src, "remote", "add", "origin", f.remote);
  fs.mkdirSync(f.bin);
  fs.mkdirSync(f.gh);
  fs.writeFileSync(path.join(f.bin, "gh"), `#!/bin/sh
echo "$*" >> "${f.gh}/calls"
case "$1 $2" in
  "issue list") cat "${f.gh}/list.json" ;;
  "issue view") cat "${f.gh}/issue-$3.json" ;;
  "pr create") echo "https://example.test/o/r/pull/1" ;;
  "issue comment") [ -f "${f.gh}/no-comments" ] && { echo "HTTP 403" >&2; exit 1; }; echo "https://example.test/o/r/issues/$3#issuecomment-55" ;;
  "api --method") [ -f "${f.gh}/no-edits" ] && exit 1; echo '{}' ;;
  "api user") echo '{"login":"me"}' ;;
  "repo view") echo '{"owner":{"login":"theowner"}}' ;;
  "api --paginate") for a in "$@"; do case "$a" in *timeline*) n=\${a#*issues/}; cat "${f.gh}/timeline-\${n%%/*}.json" ;; esac; done ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  // The real launchctl must never run in a test. This one says a service is loaded when the file "loaded" exists.
  fs.writeFileSync(path.join(f.bin, "launchctl"), `#!/bin/sh
echo "$*" >> "${f.gh}/launchctl"
case "$1" in
  print) [ -f "${f.gh}/loaded" ] && printf '\tstate = running\n\tpid = 4711\n' || exit 113 ;;
  bootout) [ -f "${f.gh}/stuck" ] && exit 5; rm -f "${f.gh}/loaded" ;;
  *) exit 64 ;;
esac
`, { mode: 0o755 });
  f.issue = (n, title = "Add thing") => {
    const p = path.join(f.gh, `issue-${n}.json`);
    fs.writeFileSync(p, JSON.stringify({ number: n, title, body: "body", comments: [], url: "" }));
    return p;
  };
  f.env = { ...process.env, HOME: f.home, PATH: f.bin + ":" + process.env.PATH, GH_TOKEN: "leak-gh", GITHUB_TOKEN: "leak-github", SSH_AUTH_SOCK: "/leak-sock" };
  f.cli = (...args) => {
    const r = spawnSync(process.execPath, [RUNNER, ...args, "--repo-dir", f.src, "--runs-dir", f.runs], { encoding: "utf8", env: f.env, timeout: 60000 });
    let record = null;
    try { record = JSON.parse(r.stdout); } catch { /* not a run */ }
    return { ...r, record };
  };
  f.run = (agentCmd, ...args) => f.cli("run", "7", "--issue-file", f.issue(7), "--agent-cmd", agentCmd, ...args);
  f.log = () => fs.readFileSync(path.join(f.runs, "src-issue-7.log"), "utf8");
  f.calls = () => (fs.existsSync(path.join(f.gh, "calls")) ? fs.readFileSync(path.join(f.gh, "calls"), "utf8") : "");
  return f;
}

// Runs a shell snippet under the real profile, with the fixture HOME.
function sandboxed(f, script, opts = {}) {
  const runDir = path.join(f.root, "run");
  fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });
  const env = sandbox.buildEnv({ runDir, base: f.env });
  const profile = sandbox.buildProfile({ runDir, env: f.env, ...opts });
  return sandbox.runUntrusted("sh", ["-c", script], { profile, cwd: runDir, env, timeoutMs: opts.timeoutMs || 20000 });
}

module.exports = { fixture, git, initRepo, sandboxed, tempDir };
