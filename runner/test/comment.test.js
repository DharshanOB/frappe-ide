"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { fixture } = require("./helpers");

const RUNNER = path.join(__dirname, "..", "frappe-runner.js");
const COMMIT = "echo a > SECRETFILE.txt";
function setup(t) {
  const f = fixture(t);
  f.issue(7, "SECRETTITLE @someone");
  f.gh7 = (cmd, ...args) => f.cli("run", "7", "--comment", "--agent-cmd", cmd, ...args);
  return f;
}

test("without --comment nothing is posted", (t) => {
  const f = setup(t);
  assert.equal(f.cli("run", "7", "--agent-cmd", COMMIT).record.status, "ready");
  assert.doesNotMatch(f.calls(), /issue comment|PATCH/);
});

test("--comment posts one comment at the start and updates it with the result and the PR link", (t) => {
  const f = setup(t);
  assert.equal(f.gh7(COMMIT, "--pr", "--repo", "o/r").record.status, "pr_opened");
  const calls = f.calls();
  assert.equal(calls.match(/^issue comment 7 /gm).length, 1);
  assert.match(calls, /^issue comment 7 .*started/m);
  assert.match(calls, /^api --method PATCH repos\/o\/r\/issues\/comments\/55 [^]*https:\/\/example\.test\/o\/r\/pull\/1/m);
  assert.ok(calls.indexOf("issue comment") < calls.indexOf("pr create") && calls.indexOf("pr create") < calls.indexOf("PATCH"));
});

test("comments never repeat output, errors, titles, file names or paths", (t) => {
  for (const [cmd, args, status] of [
    ["echo AGENTOUT; echo AGENTERR >&2; exit 1", [], "agent_failed"],
    [COMMIT, ["--verify", "echo VERIFYOUT; exit 1"], "verify_failed"],
    ["mkdir .github; echo a > .github/SECRETFILE", ["--pr"], "needs_review"],
    ["true", [], "no_changes"],
  ]) {
    const f = setup(t);
    assert.equal(f.gh7(cmd, ...args).record.status, status);
    const posted = f.calls().split("\n").filter((l) => !/^issue view/.test(l)).join("\n");
    assert.match(posted, /PATCH/);
    assert.doesNotMatch(posted, /AGENT|VERIFY|SECRET|@/);
    assert.ok(!posted.includes(f.root), posted);
  }
});

test("a failed push does not put git's message in the comment", (t) => {
  const f = setup(t);
  fs.rmSync(f.remote, { recursive: true });
  assert.equal(f.gh7(COMMIT, "--pr").record.status, "push_failed");
  assert.match(f.calls(), /PATCH/);
  assert.doesNotMatch(f.calls(), /remote\.git/);
});

test("when the update fails a new comment is posted; when commenting fails the run goes on", (t) => {
  const f = setup(t);
  fs.writeFileSync(path.join(f.gh, "no-edits"), "");
  f.gh7(COMMIT);
  assert.equal(f.calls().match(/^issue comment 7 /gm).length, 2);
  const g = setup(t);
  fs.writeFileSync(path.join(g.gh, "no-comments"), "");
  const r = g.gh7(COMMIT);
  assert.equal(r.record.status, "ready", r.stderr);
  assert.match(r.stderr, /could not comment/);
});

test("--comment is refused with --issue-file, and a refused run posts nothing", (t) => {
  const f = setup(t);
  assert.match(f.run(COMMIT, "--comment").stderr, /--issue-file/);
  f.gh7(COMMIT);
  const before = f.calls();
  assert.match(f.gh7(COMMIT).stderr, /already exists/);
  assert.doesNotMatch(f.calls().slice(before.length), /issue comment|PATCH/);
});

test("an interrupted run says so in its record and its comment", async (t) => {
  const f = setup(t);
  const child = spawn(process.execPath, [RUNNER, "run", "7", "--comment", "--agent-cmd", "echo up; sleep 60", "--repo-dir", f.src, "--runs-dir", f.runs], { env: f.env, stdio: "ignore" });
  const done = new Promise((res) => child.on("exit", res));
  const up = () => { try { return f.log().includes("up"); } catch { return false; } };
  for (let i = 0; i < 200 && !up(); i++) await new Promise((res) => setTimeout(res, 100));
  child.kill("SIGTERM");
  assert.equal(await done, 143);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.runs, "src-issue-7.json"), "utf8")).status, "interrupted");
  assert.match(f.calls(), /PATCH[^]*interrupted/);
});
