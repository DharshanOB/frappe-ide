# frappe-runner

Autonomous GitHub-issue runner. One issue in, one branch (and optionally a draft PR) out. macOS only, because it relies on `sandbox-exec`.

```bash
export CLAUDE_CODE_OAUTH_TOKEN=...   # from `claude setup-token`; or set ANTHROPIC_API_KEY
node frappe-runner.js run 42 --repo-dir ~/code/my_app --repo owner/my_app --verify "python3 -m unittest" --pr
node frappe-runner.js watch --repo-dir ~/code/my_app --repo owner/my_app --label ai-run --trusted alice,bob --once
```

## How it works
1. Loads the issue with `gh` (or `--issue-file` for offline tests).
2. Clones the repo into `<runs-dir>/<repo>-issue-<n>/repo` (default runs dir: `../.frappe-runs`) on branch `issue-<n>-<slug>`, with no remote and no shared objects.
3. Runs the agent in the sandbox (default `claude -p`, acceptEdits, tool allowlist, `--max-turns`, `--budget` USD, `--timeout` s). Use `--agent-cmd` for any other agent.
4. Commits leftovers and runs `--verify`, both in the same sandbox.
5. Brings the run branch, and nothing else, into your repo as a git bundle. This also happens after a failed verify, so you can inspect the work without opening the clone.
6. With `--pr` and a passing verify: pushes from your repo and opens a **draft** PR. Never merges.

Statuses: `ready`, `pr_opened`, `no_changes`, `agent_failed`, `verify_failed`, `import_failed`, `push_failed`, `pr_failed`, `error`. Each run leaves `<id>.json`, `.log` and `.prompt.md` in the runs dir. To retry an issue, delete its run directory, its `<id>.json` (for `watch`) and its branch.

## Sandbox
Issue text is untrusted, so everything the agent or `--verify` runs is untrusted too.

- **Writes** work only in the run directory. `TMPDIR` points inside it. `/tmp` and the shared macOS temp dir are not writable; plain `mktemp` ignores `TMPDIR` on macOS, so use `mktemp "$TMPDIR/x.XXXX"`.
- **Reads** of `~/.ssh`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.aws`, the Keychain, `~/.claude`, browser data and other credential stores are denied (list: `lib/sandbox.js`). **Other files you can read, it can read.**
- **Commands** `gh`, `security`, `git-credential-osxkeychain`, `launchctl`, `open` and `osascript` cannot run. Unix sockets, Apple events and most Mach services are blocked.
- **Environment**: `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`, `GIT_*`, `AWS_*` and anything named like a token, key or password are removed. `--pass-env NAME,NAME` lets a variable through, for example an API key for `--agent-cmd`. Only the default Claude agent gets Claude's own token; `--verify` does not.
- **Network is open**, because the agent needs its API. Sandboxed code can send out whatever it can read, and can reach services on localhost.

A bench outside the run directory is read-only to `--verify`, so `bench run-tests` against `~/frappe-bench` fails when it writes logs or site files.

### Claude login
Claude keeps its login in the Keychain, which the sandbox blocks. Set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. The agent's own commands can read that one token.

`--allow-keychain` uses your normal login instead. It lets sandboxed code run `security`, which can read **every Keychain item that tool has access to**, including tokens saved by other command-line tools. Use it only for issues you wrote yourself.

`--no-sandbox` turns all of this off. `watch` refuses both flags.

## Who can start a run
`watch` runs an issue only if the label (default `ai-run`) was last added by a trusted user: `--trusted user1,user2`, or by default the signed-in `gh` user and the repo owner. The issue text and comments can still be written or edited by anyone, also after the label was added.

## Limits
`--daily-runs` (default 10) and `--daily-budget` (USD, default 25) apply to `run` and `watch` and are stored in `<runs-dir>/daily-usage.json`. A run reserves its full `--budget` and is then charged what Claude reports. When the cost is unknown (`--agent-cmd`, a crash or a timeout) the full `--budget` counts.

## Tests
`node --test runner/test/*.test.js`
