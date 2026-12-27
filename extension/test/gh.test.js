"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { fixture, server, calls } = require("./helpers");

function setup(t) {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.bin, "gh"), `#!/usr/bin/env node
require("fs").appendFileSync(process.env.CALLS, JSON.stringify({ tool: "gh", args: process.argv.slice(2) }) + "\\n");
console.log("[]");
`, { mode: 0o755 });
  return { fx, s: server(t, fx) };
}

test("issue tools pass valid values to gh", async (t) => {
  const { fx, s } = setup(t);
  assert.ok(!(await s.call("frappe_list_issues")).error);
  assert.ok(!(await s.call("frappe_list_issues", { repo: "o/r", state: "all", labels: ["bug", "good first issue"], assignee: "@me", limit: 5 })).error);
  assert.ok(!(await s.call("frappe_get_issue", { number: 7, repo: "o/r" })).error);
  const json = "number,title,state,labels,assignees,updatedAt,url";
  assert.deepStrictEqual(calls(fx).map((c) => c.args), [
    ["issue", "list", "--json", json, "--state", "open", "--limit", "30"],
    ["issue", "list", "--json", json, "--state", "all", "--limit", "5", "--repo", "o/r", "--assignee", "@me", "--label", "bug", "--label", "good first issue"],
    ["issue", "view", "7", "--json", "number,title,state,body,labels,assignees,comments,url", "--repo", "o/r"],
  ]);
});

test("issue tools refuse flags and wrong types before running gh", async (t) => {
  const { fx, s } = setup(t);
  const notText = ["--web", "-w", "", 1, true, null, ["o/r"], {}];
  const bad = [
    ...[undefined, "--web", "7", 0, -1, 1.5, 1e300, null, [7], true].map((number) => ["frappe_get_issue", { number }]),
    ...notText.flatMap((v) => [
      ["frappe_get_issue", { number: 7, repo: v }],
      ["frappe_list_issues", { repo: v }],
      ["frappe_list_issues", { assignee: v }],
      ["frappe_list_issues", { labels: [v] }],
      ["frappe_list_issues", { state: v }],
    ]),
    ...["bug", "--web", 0, null, {}].map((labels) => ["frappe_list_issues", { labels }]),
    ...["merged", ["open"]].map((state) => ["frappe_list_issues", { state }]),
    ...["--web", "5", 0, -1, 1.5, null, [5]].map((limit) => ["frappe_list_issues", { limit }]),
  ];
  for (const [name, args] of bad) assert.match((await s.call(name, args)).text, /^Invalid /, name + JSON.stringify(args));
  assert.deepStrictEqual(calls(fx), []);
});
