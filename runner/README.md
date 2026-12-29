# frappe-runner

Autonomous GitHub-issue runner. One issue in, one branch (and optionally a draft PR) out. macOS only, because it relies on `sandbox-exec`.

```bash
export CLAUDE_CODE_OAUTH_TOKEN=...   # from `claude setup-token`; or set ANTHROPIC_API_KEY
node frappe-runner.js run 42 --repo-dir ~/code/my_app --repo owner/my_app --verify "python3 -m unittest" --pr
node frappe-runner.js watch --repo-dir ~/code/my_app --repo owner/my_app --label ai-run --trusted alice,bob --once
```

`--repo-dir` must be the top level of the repository. The command line does not read `.frappe-ide.json`: without `--repo`, `gh` picks the repository from the git remotes. (The issues panel passes the file's `repo` as `--repo`.)

`--base <branch>` is where the run starts and where the pull request goes. Without it, the runner uses the branch that `origin/HEAD` points to, as of your last `git fetch` and without local commits you have not pushed; if there is none, the current branch. It logs its choice. `git remote set-head origin --auto` sets `origin/HEAD` if it is missing.

## How it works
1. Loads the issue with `gh` (or `--issue-file` for offline tests).
2. Clones the repo into a new directory, `<runs-dir>/<repo>-issue-<n>-<random>/repo` (default runs dir: `../.frappe-runs`) on branch `issue-<n>-<slug>`, with no remote and no shared objects.
3. Runs the agent in the sandbox (default `claude -p`, acceptEdits, tool allowlist, `--max-turns`, `--budget` USD, `--timeout` s). Use `--agent antigravity` for Antigravity (`agy acp`), `--agent acp` for another ACP agent (see [Agents](#agents)), or `--agent-cmd` for any other command.
4. Commits leftovers and runs `--verify`, both in the same sandbox.
5. Brings the run branch, and nothing else, into your repo as a git bundle. This also happens after a failed verify, so you can inspect the work without opening the clone.
6. With `--pilot-bench`: installs, migrates and tests the app on a new site, then drops the site (see [Throwaway site](#throwaway-site)).
7. With `--pr`, a passing verify and a passing site test: pushes from your repo and opens a **draft** PR. Never merges. If any commit touches `.github/`, it stops with `needs_review` instead: the branch stays in your repo, the files are listed in the record, and nothing is pushed.

Statuses: `ready`, `needs_review`, `pr_opened`, `no_changes`, `agent_failed`, `verify_failed`, `site_failed`, `import_failed`, `push_failed`, `pr_failed`, `interrupted`, `error`. Each run leaves `<id>.json`, `.log` (the agent's output, at most 64 MB) and `.prompt.md` in the runs dir. Every attempt gets its own directory.

## Managing runs
```bash
node frappe-runner.js list --repo-dir ~/code/my_app
node frappe-runner.js clean 42 --repo-dir ~/code/my_app
node frappe-runner.js retry 42 --repo-dir ~/code/my_app --pr    # options are not remembered; pass them again
```

- `clean` removes the run's directory, record, logs and local branch. It keeps a branch that the run did not create, that has changed since, or that is checked out. It never touches GitHub. It prints the commit of a removed branch, so `git branch <name> <commit>` brings it back.
- `retry` does the same and then runs the issue again. It stops before removing anything if the branch would be kept, a daily limit is reached, or, with `--pr`, the branch is still on `origin`.
- Both refuse a run that is still in progress. If you passed `--runs-dir`, pass it here too.
- After `clean`, `watch` runs the issue again if it still has the label.
- A runner that was killed (`kill -9`, a crash, a power cut) cannot update its record. `list` shows such a run as `interrupted`, but the issues panel keeps showing "Run started". Use `clean` or `retry`.
- The issues panel looks only in the default runs directory, so it does not show runs made with `--runs-dir`.

## Status comments
`--comment` posts one comment on the issue when the run starts and updates it with the result and the pull request link. It is off by default. The comment contains only fixed sentences and the link, never output, errors or file names. A failed comment does not stop the run.

## Agents
```bash
node frappe-runner.js run 42 --repo-dir ~/code/my_app --agent antigravity --tooling /abs/path/to/extension/server/index.js
node frappe-runner.js run 42 --repo-dir ~/code/my_app --agent acp --acp-cmd "claude-agent-acp" --agent-env CLAUDE_CODE_OAUTH_TOKEN
```

`--agent antigravity` starts `agy acp` through the same ACP client below and passes `GEMINI_API_KEY` or `GOOGLE_AI_API_KEY` to the agent only. Antigravity's Google login in `~/.gemini` stays blocked by the sandbox; use an API key (or `--no-sandbox`, which is not allowed with `watch`).

`--tooling <abs-path>` attaches an MCP stdio server (such as `extension/server/index.js`) as `frappe-tools` in ACP `session/new` (`mcpServers`), adds `Mcp` to the default `--tools` allowlist, and tells the agent that `frappe_*` retrieval tools are available. Only valid with `--agent antigravity` or `--agent acp`.

`--agent acp` talks to any [Agent Client Protocol](https://agentclientprotocol.com) agent over stdin and stdout. It runs in the same sandbox with the same environment as `--agent-cmd`, so it gets a key or token only if you name it. Use `--agent-env`: `--pass-env` would also hand it to `--verify` and the site steps.

- The runner offers the agent no file access and no terminal. The agent does everything itself, inside the sandbox.
- Permission requests are answered from `--tools` (default: the list for Claude), one at a time, never "always". Rules can be `Read`, `Edit`, `Write`, `Glob`, `Grep`, `WebFetch`, `Bash`, `Bash(prefix:*)` or `Bash(exact command)`; other rules allow nothing. Every command in a shell line must match, and redirections, substitutions and heredocs are refused unless `Bash` itself is listed.
- **The allowlist only covers what the agent asks about.** An agent that does not ask is limited by the sandbox alone.
- The runner cannot measure what an ACP agent spends, so each run counts its full `--budget`. `--budget`, `--max-turns` and `--model` are passed on in a form that only Claude's adapter understands; for other agents, `--timeout` is the only limit.
- Zed installs Claude's adapter under `~/Library/Application Support/Zed/external_agents/registry/claude-acp/`. Quote the path inside `--acp-cmd`, because it contains a space. This is the only part of Zed's data folder that a run can read.
- Runs cannot read `~/.codex`, `~/.gemini` or `~/.config/github-copilot`, so agents that keep their login there need a key through `--agent-env`.

## Sandbox
Issue text is untrusted, so everything the agent or `--verify` runs is untrusted too.

- **Writes** work only in the run directory. `TMPDIR` points inside it. `/tmp` and the shared macOS temp dir are not writable; plain `mktemp` ignores `TMPDIR` on macOS, so use `mktemp "$TMPDIR/x.XXXX"`.
- **Reads** of `~/.ssh`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.aws`, the Keychain, `~/.claude`, `~/.codex`, `~/.gemini`, `~/.config/github-copilot`, the settings and data of Zed and Benchpress (except the agents Zed installed), browser data, Homebrew's MariaDB, PostgreSQL and Redis data files and other credential stores are denied (list: `lib/sandbox.js`). **Other files you can read, it can read.**
- **Commands** `gh`, `security`, `git-credential-osxkeychain`, `launchctl`, `open` and `osascript` cannot run. Unix sockets, Apple events and most Mach services are blocked.
- **Environment** is an allowlist: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TZ`, proxy and CA variables. `--pass-env NAME,NAME` adds others for every sandboxed command: the agent, `--verify` and the app's site steps, for example `DATABASE_URL`. `--agent-env NAME,NAME` adds them for the agent only; use it for API keys and tokens. `GH_TOKEN`, `GITHUB_TOKEN` and `SSH_AUTH_SOCK` are never passed. Only the default Claude agent gets Claude's own variables.
- **`--env-file`** names a file with `NAME=value` lines for the runner itself, for example `CLAUDE_CODE_OAUTH_TOKEN`. It must have mode 600. Keep it at `~/.config/frappe-runner.env` or in `~/.config/frappe-runner/`: no run can read those, or files they link to. **A file anywhere else is hidden only from runs started with that `--env-file`**; every other run can read it. Its values reach sandboxed code only by the rules above.
- **Localhost** is blocked, so tests that need MariaDB, Redis or a local web server fail. `--allow-localhost` opens every local service, including those of your other benches.
- **Listening** on a port is blocked too, so a leftover process cannot pose as a local service. `--allow-localhost` allows it.
- **The rest of the network is open**, because the agent needs its API. Sandboxed code can send out whatever it can read.
- Processes that detach are killed on a best-effort basis when a command ends. One that escapes this stays sandboxed and can write only in its own run directory.

A bench outside the run directory is read-only to `--verify`, so `bench run-tests` against `~/frappe-bench` fails when it writes logs or site files. Use `--pilot-bench` instead.

### Claude login
Claude keeps its login in the Keychain, which the sandbox blocks. Set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. **Sandboxed agent commands can read that token**, send it elsewhere, and use it to call Claude directly, which bypasses `--budget` and `--daily-budget`. Use a token you can revoke, and an account or key with its own spending limit.

`--allow-keychain` uses your normal login instead. It lets sandboxed code run `security`, which can read **every Keychain item that tool has access to**, including tokens saved by other command-line tools. Use it only for issues you wrote yourself.

`--no-sandbox` turns all of this off. `watch` refuses `--no-sandbox`, `--allow-keychain` and `--allow-localhost`.

## Throwaway site
```bash
node frappe-runner.js run 42 --repo-dir ~/code/my_app --pilot-bench harness-main --pilot-app my_app --pr
```

`--pilot-bench` names a [Pilot](https://github.com/frappe/pilot) bench whose name starts with `harness-`; others are refused. `--pilot-app` is the app's Python package in the repository. The bench must use MariaDB on this Mac and must already have the apps yours requires (`pilot -b harness-main get-app ...`). It does not have to be running. If your repository is inside a bench, pass `--runs-dir` with a directory outside Pilot.

After the branch is imported, the runner creates `run-<issue>-<random>.localhost`, installs the app from the imported commit, runs `migrate` and `run-tests --app <app>`, and always drops the site without a backup. Any failure, including a failed drop, gives `site_failed` and nothing is pushed. The result is in the record under `site`, the output in `<id>.site.log`. Ctrl-C lets a running `new-site` finish and drops the site before it exits; a second Ctrl-C exits at once. A site left by a crash is dropped by the next run on that bench; if that fails, the run stops and prints the command to use. Runs on one bench wait for each other.

If Pilot itself is killed (a second Ctrl-C or a timeout), a temporary MariaDB account named `pilot_setup_*` can remain. The runner then prints how to find and remove it.

If the runner itself is killed with `kill -9`, its Redis servers keep running. The next run drops the site, but does not stop them. `lsof -a -c redis-server -d cwd` lists every Redis server with its folder; those in a folder named `redis-...` inside your runs directory are the runner's. Stop them with `kill <pid>`, once no run is in progress.

### What is sandboxed
Every site step runs under `sandbox-exec`, with the same credential denials and environment allowlist as the agent. There are two profiles, because Pilot needs the MariaDB root password and the app's code must not get it.

| | Setup: `pilot new-site`, `pilot drop-site` | App: dependency install, `install-app`, `migrate`, `run-tests` |
|---|---|---|
| Runs code from the issue run | no | **yes** |
| Writes | the `harness-*` bench, a scratch directory, Pilot's crontab lock file | a private copy of the bench's `env` and site, deleted afterwards |
| Localhost | MariaDB (port and socket) and setup's own Redis | MariaDB's port and the run's own Redis |
| Listening on ports | no | no |
| Database | Pilot's root login | the site's own user, limited to the site's database |
| Pilot's benches directory (root password, other benches, this bench's config and sites) | readable | only this bench's `apps` and `env` are readable |
| MariaDB's data directory | not readable | not readable |

**Redis.** Frappe unpickles what Redis returns, so whoever answers can run code in the client. The runner never uses the bench's Redis ports or a server that is already running. It starts new servers on random ports with random passwords, separately for each setup step and for the app, and checks that the process it started is the one listening. Each server has its own sandbox, limited to its port.

**MariaDB's data directory** is taken from the running server. If it cannot be found, the run is refused before the agent starts.

Also, `crontab` and `sudo` are replaced by stubs in setup, because Pilot adds an hourly backup job for every new site and tries to edit `/etc/hosts`.

With `--pilot-bench`, the agent and `--verify` have the same read limits as the app column. They still get no localhost, and `--allow-localhost` is refused.

### What is not
- **The app's code runs with an open network**, like the agent. It can send out what it can read, including `--pass-env` values.
- **MariaDB is shared with your other benches.** The app's code can log in to any account whose password it knows or guesses. If the root password is also in a file outside Pilot's directory, the agent can read it there. It can also load the server or fill the disk.
- Outside the sandbox the runner itself copies the bench's `env`, checks out the commit (without your git config, so no filters run) and writes config files, all before any app code runs in that directory.
- The bench is trusted: do not install apps in it that you would not run yourself.

### What does not work
Assets are not built, and no web server, worker or scheduler runs, so UI tests and tests that wait for a background worker fail. An app's `dev` extra is not installed.

If you create the bench with `pilot new`, check the ports in its `bench.toml` first. Pilot compares only `http_port` with other benches, so a stopped bench with a custom `http_port` can end up sharing its Redis ports with the new one.

## When the push fails
`push_failed` means that `git push` failed; the branch stays in your repository and git's message is in the record under `error`. The usual cause is that git uses another GitHub login than `gh`, for example an older one in the Keychain. To make git use `gh`'s login in this repository only:

```bash
git config credential.helper ""
git config --add credential.helper '!gh auth git-credential'
```

The empty value switches off the helpers from your other git settings. Then push the branch yourself, or use `retry`, which runs the agent again.

## After the push
**Your existing CI still runs agent-written code.** Blocking `.github/` changes stops new workflows, not the ones you already have: they run the branch's tests, scripts and dependencies with whatever secrets they normally get. Check that workflows triggered by pushes and pull requests do not expose secrets you care about. Config of other CI systems (`.gitlab-ci.yml`, `.circleci/`) is not checked.

Changes to `.claude/`, `.zed/`, `.mcp.json` and `.vscode/tasks.json` do not block the push. They are listed in the record (`toolConfigFiles`) and the PR body, because they can run commands when someone opens the branch locally.

## Who can start a run
`watch` runs an issue only if the label (default `ai-run`) was last added by a trusted user: `--trusted user1,user2`, or by default the signed-in `gh` user and the repo owner. The issue text and comments can still be written or edited by anyone, also after the label was added.

## Run as a service
```bash
node frappe-runner.js service install --repo-dir ~/code/my_app --env-file ~/.config/frappe-runner.env --trusted alice --pr --comment
node frappe-runner.js service status --repo-dir ~/code/my_app
node frappe-runner.js service uninstall --repo-dir ~/code/my_app
```

`install` takes the options of `watch` and writes a LaunchAgent to `~/Library/LaunchAgents`. **It does not start it**: it prints the `launchctl bootstrap` command for that. Otherwise macOS starts it at your next login and keeps it running. `--print` shows the plist and writes nothing. `uninstall` stops the service, interrupting a run in progress, and removes the file.

The plist never holds tokens. `install` refuses options that look like they contain one, but it cannot recognise every secret, so put secrets in the `--env-file`. The default Claude agent needs `CLAUDE_CODE_OAUTH_TOKEN` or an API key there, because `watch` cannot use the Keychain.

The plist records the current `PATH` and the paths of `node` and the runner. Reinstall after moving or upgrading them. The log is `<runs-dir>/service.log`; it is not rotated.

## Limits
`--daily-runs` (default 10) and `--daily-budget` (USD, default 25) apply to `run` and `watch` and are stored in `<runs-dir>/daily-usage.json`. A run reserves its full `--budget` and is then charged what Claude reports. When the cost is unknown (`--agent-cmd`, `--agent acp`, a crash or a timeout) the full `--budget` counts.

## Tests
`node --test runner/test/*.test.js`
