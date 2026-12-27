// GitHub access through `gh`. Always runs outside the sandbox, never in the clone.
"use strict";
const fs = require("fs");
const { sh } = require("./util");

function gh(args, cwd) {
  const r = sh("gh", args, { cwd });
  if (!r.ok) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${r.err}`);
  return r.out;
}
const repoArgs = (opts) => (opts.repo ? ["--repo", opts.repo] : []);

function loadIssue(n, opts) {
  const issue = opts["issue-file"]
    ? JSON.parse(fs.readFileSync(opts["issue-file"], "utf8"))
    : JSON.parse(gh(["issue", "view", String(n), "--json", "number,title,body,labels,comments,url,state,author", ...repoArgs(opts)], opts["repo-dir"]));
  if (!Number.isInteger(issue.number) || issue.number < 0) throw new Error("issue number is not a whole number");
  return issue;
}

function listIssues(label, opts) {
  return JSON.parse(gh(["issue", "list", "--label", label, "--state", "open", "--json", "number", "--limit", "20", ...repoArgs(opts)], opts["repo-dir"])).map((i) => i.number);
}

// Login of whoever last added the label, or null if it is not currently on the issue or the account is gone.
function labeledBy(events, label) {
  let who = null;
  for (const e of events) {
    if (!e || !e.label || String(e.label.name).toLowerCase() !== label.toLowerCase()) continue;
    if (e.event === "labeled") who = (e.actor && e.actor.login) || null;
    else if (e.event === "unlabeled") who = null;
  }
  return who;
}

function issueLabeledBy(n, label, opts) {
  const repo = opts.repo || "{owner}/{repo}"; // gh fills the placeholders from the cwd repo
  const pages = JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${n}/timeline?per_page=100`], opts["repo-dir"]));
  return labeledBy(pages.flat(), label);
}

function trustedUsers(opts) {
  let names;
  if (opts.trusted !== undefined) {
    names = opts.trusted === true ? [] : String(opts.trusted).split(",");
  } else {
    const owner = opts.repo ? opts.repo.split("/")[0] : JSON.parse(gh(["repo", "view", "--json", "owner"], opts["repo-dir"])).owner.login;
    names = [JSON.parse(gh(["api", "user"], opts["repo-dir"])).login, owner];
  }
  const set = new Set(names.map((s) => String(s || "").trim().replace(/^@/, "").toLowerCase()).filter(Boolean));
  if (!set.size) throw new Error("--trusted needs one or more GitHub logins: --trusted user1,user2");
  return set;
}

// File names come from the agent: keep them inside code spans so they cannot add mentions, links or markup.
const codeList = (files) => files.slice(0, 50).map((f) => "- `" + f.replace(/[`\p{C}]/gu, "?") + "`").join("\n") + (files.length > 50 ? `\n- and ${files.length - 50} more` : "");

function createDraftPr({ branch, base, issue, toolConfigFiles = [] }, opts) {
  const warning = toolConfigFiles.length ? `\n\n**Check before opening this branch in an editor or agent.** It changes tool configuration that can run commands:\n${codeList(toolConfigFiles)}` : "";
  return sh("gh", ["pr", "create", "--draft", "--head", branch, "--base", base, "--title", issue.title,
    "--body", `Fixes #${issue.number}\n\nAutomated draft by frappe-runner. Needs human review.${warning}`, ...repoArgs(opts)], { cwd: opts["repo-dir"] });
}

module.exports = { loadIssue, listIssues, labeledBy, issueLabeledBy, trustedUsers, createDraftPr };
