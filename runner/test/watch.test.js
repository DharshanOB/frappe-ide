"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { fixture } = require("./helpers");
const { labeledBy } = require("../lib/github");
const { parseArgs } = require("../lib/util");

const ev = (event, login, label = "ai-run") => ({ event, actor: login && { login }, label: { name: label } });

function setup(t, timelines) {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.gh, "list.json"), JSON.stringify(Object.keys(timelines).map((n) => ({ number: Number(n) }))));
  for (const [n, events] of Object.entries(timelines)) {
    f.issue(Number(n), "Issue " + n);
    fs.writeFileSync(path.join(f.gh, `timeline-${n}.json`), JSON.stringify([events]));
  }
  f.watch = (...args) => f.cli("watch", "--once", "--agent-cmd", "echo a > a.txt", ...args);
  f.ran = () => (fs.existsSync(f.runs) ? fs.readdirSync(f.runs) : []).map((x) => /^src-issue-(\d+)\.json$/.exec(x)).filter(Boolean).map((m) => Number(m[1])).sort();
  return f;
}

test("the last person to add the label decides", () => {
  assert.equal(labeledBy([ev("labeled", "a"), ev("unlabeled", "a"), ev("labeled", "b")], "ai-run"), "b");
  assert.equal(labeledBy([ev("labeled", "a"), ev("labeled", "x", "bug")], "AI-Run"), "a");
  assert.equal(labeledBy([ev("labeled", "a"), ev("unlabeled", "a")], "ai-run"), null);
  assert.equal(labeledBy([ev("labeled", null)], "ai-run"), null);
  assert.equal(labeledBy([], "ai-run"), null);
});

test("by default only labels added by the signed-in user or the repo owner count", (t) => {
  const f = setup(t, { 1: [ev("labeled", "Me")], 2: [ev("labeled", "theowner")], 3: [ev("labeled", "stranger")] });
  const r = f.watch();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.ran(), [1, 2]);
  assert.match(r.stderr, /#3 skipped.*stranger/);
});

test("--trusted replaces the default list", (t) => {
  const f = setup(t, { 1: [ev("labeled", "me")], 2: [ev("labeled", "alice")], 3: [ev("labeled", "bob")] });
  f.watch("--trusted", "alice, Bob");
  assert.deepEqual(f.ran(), [2, 3]);
});

test("--trusted without names is an error", (t) => {
  const f = setup(t, { 1: [ev("labeled", "me")] });
  const r = f.watch("--trusted");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--trusted needs/);
  assert.deepEqual(f.ran(), []);
});

test("an unreadable timeline skips the issue", (t) => {
  const f = setup(t, { 1: [ev("labeled", "me")] });
  fs.rmSync(path.join(f.gh, "timeline-1.json"));
  f.watch();
  assert.deepEqual(f.ran(), []);
});

test("watch stops at the daily run limit and does not repeat finished issues", (t) => {
  const f = setup(t, { 1: [ev("labeled", "me")], 2: [ev("labeled", "me")] });
  assert.match(f.watch("--daily-runs", "1").stderr, /daily run limit/);
  assert.deepEqual(f.ran(), [1]);
  f.watch("--daily-runs", "2");
  assert.deepEqual(f.ran(), [1, 2]);
});

test("boolean flags do not swallow the issue number", () => {
  assert.deepEqual(parseArgs(["run", "--no-sandbox", "42"]), { _: ["run", "42"], "no-sandbox": true });
});
