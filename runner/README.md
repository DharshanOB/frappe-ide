# frappe-runner

Autonomous GitHub-issue runner. One issue in, one branch (and optionally a draft PR) out.

```bash
node frappe-runner.js run 42 --repo-dir ~/code/my_app --repo owner/my_app \
  --verify "cd ~/frappe-bench && bench --site dev.localhost run-tests --app my_app" --pr
node frappe-runner.js watch --repo-dir ~/code/my_app --repo owner/my_app --label ai-run --once
```

## How it works
1. Loads the issue with `gh` (or `--issue-file` for offline tests).
2. Creates a git worktree + branch `issue-<n>-<slug>` next to the repo (`../.frappe-runs/`).
3. Runs the agent (default `claude -p`, acceptEdits, tool allowlist, `--max-turns`, `--budget` USD, `--timeout` s). Use `--agent-cmd` for any other agent.
4. Commits leftovers, runs `--verify`.
5. With `--pr` and a passing verify: pushes and opens a **draft** PR. Never merges.

Statuses: `ready`, `pr_opened`, `no_changes`, `agent_failed`, `verify_failed`, `push_failed`, `pr_failed`. Each run leaves `<id>.json`, `.log`, `.prompt.md` in the runs dir.

## Safety
- The agent works in its own worktree and may not push; only the runner pushes, and only with `--pr`.
- Issue text is passed as untrusted data with an explicit instruction not to follow embedded instructions.
- `watch` only picks up issues that carry the label (default `ai-run`), so a maintainer must opt each issue in. Use it only on repos where only trusted people can label.
- A rerun of the same issue refuses until you remove its worktree.
