# Setup

For a teammate with a Mac. Three parts, each usable without the next:

1. **The extension** in the official Zed: snippets, language server, Frappe tools for agents.
2. **Benchpress**, our Zed fork, which adds the GitHub Issues panel.
3. **The runner**, which lets an agent work on a GitHub issue unattended.

## What you need
- `git`, [Node](https://nodejs.org) 24 and [`gh`](https://cli.github.com), signed in with `gh auth login`
- [rustup](https://rustup.rs), for parts 1 and 2. With Homebrew's rustup, put `/opt/homebrew/opt/rustup/bin` first on `PATH`.
- For part 2: Xcode with its macOS components, `cmake`, and about 50 GB of free disk
- For bench commands: [Frappe Pilot](https://github.com/frappe/pilot) with Python 3.11 or newer, or an ordinary bench

Clone both repositories next to each other; the scripts expect that. `frappe-ide` is private, so you need access to it. Set `BENCHPRESS_FORK` if the fork is elsewhere.

```sh
git clone https://github.com/ShuryaR/frappe-ide.git
git clone --branch dev https://github.com/ShuryaR/Frappe-AI-IDE.git
```

## 1. The extension
In Zed (or Benchpress), run `zed: install dev extension` from the command palette and pick `frappe-ide/extension`. Then enable the `frappe-tools` server in the Agent Panel's settings.

Agents may change only benches named `harness-*`. To allow your own development bench, start the editor with `FRAPPE_WRITABLE_BENCHES=my-bench`. This rule guards our tools only: an agent with a terminal can still run `bench` or `pilot` itself.

More: [extension/README.md](../extension/README.md), [pilot-integration.md](pilot-integration.md).

### Set up your app
Do this once in each app you work on. `IDE` is the absolute path of your `frappe-ide` folder; it must not contain spaces.

```sh
IDE=/absolute/path/to/frappe-ide
cd ~/code/my_app
cp -n "$IDE/.rules" .rules
mkdir -p .zed
[ -e .zed/tasks.json ] || sed "s|\./scripts/frappe|$IDE/scripts/frappe|" "$IDE/.zed/tasks.json" > .zed/tasks.json
printf '\n.frappe-ide.json*\n' >> .gitignore
echo '.zed/tasks.json' >> .git/info/exclude
"$IDE/scripts/frappe" use --bench ~/path/to/bench --site my.localhost --app my_app
```

- `.rules` tells agents how to work on a Frappe app. If the app already has one, merge the two by hand.
- The tasks (`task: spawn` in the command palette) switch bench, site and app, migrate and run tests. They hold the path of the script on your Mac, so they are kept out of git. If the app already has a `.zed/tasks.json`, copy the entries into it.
- The last command writes `.frappe-ide.json`, which is yours alone. Add `"repo": "owner/name"` to it if the issues are not in the repository that `gh` picks; the panel and the agent tools both use it.
- Migrate and tests also need the bench in `FRAPPE_WRITABLE_BENCHES`, unless it is named `harness-*`.
- For Frappe completion and navigation in an app outside its bench, also start the editor with `FRAPPE_BENCH_PATH` set to the bench.

## 2. Benchpress
Create the settings **before the first start**, so that no usage data goes to Zed Industries. Telemetry is on by default. In `~/.config/benchpress/settings.json`:

```json
{
  "telemetry": { "diagnostics": false, "metrics": false },
  "github_issues_panel": { "runner": "/absolute/path/to/frappe-ide/runner/frappe-runner.js" }
}
```

The `runner` line is for the panel's "Run with agent". Then build and start the app:

```sh
cd frappe-ide
scripts/bundle-mac.sh
open ../Frappe-AI-IDE/target/Benchpress.app
```

- The first build is long. The script stops when less than 15 GB of disk is free; `BENCHPRESS_MIN_FREE_GB` changes that.
- It is a debug build, so it is slower than Zed. It is not signed with an identity. It runs on the Mac that built it, and only from inside the fork's folder.
- It can run next to the official Zed. It has its own settings, so install the extension and sign in to agents again. [branding.md](branding.md) lists what is separate and what is shared.

Open the panel with `github issues panel: toggle focus`.

The panel reads the status of runs from the runner's default directory, `.frappe-runs` next to the project. It does not show runs made with `--runs-dir`. A run whose runner was killed stays at "Run started"; `frappe-runner.js list` shows it as `interrupted`, and `clean` or `retry` clears it.

## 3. The runner
The runner clones your repository, runs an agent on one issue and brings back a branch. It can open a draft pull request; it never merges.

Create a token with `claude setup-token`. Use one you can revoke, on an account with its own spending limit. Then try an issue you wrote yourself:

```sh
export CLAUDE_CODE_OAUTH_TOKEN=...
node runner/frappe-runner.js run 42 --repo-dir ~/code/my_app --repo owner/my_app
```

The run starts from the branch `origin/HEAD` points to, or else the current branch; `--base <branch>` changes that. The runner does not read `.frappe-ide.json`, so pass `--repo` yourself. "Run with agent" passes the file's `repo` for you.

"Run with agent" uses the same variable, so start the app from that terminal: `../Frappe-AI-IDE/target/Benchpress.app/Contents/MacOS/benchpress`.

### What the sandbox does not stop
Issue text is untrusted, and so is everything the agent runs. The macOS sandbox limits it but does not make it safe:

- **It can read most of your files.** Known credential stores are blocked: `~/.ssh`, `~/.aws`, the Keychain, the logins of `gh`, git, Claude, Codex, Gemini and Copilot, browser data, and the settings and data of Zed and Benchpress, where Benchpress keeps its API keys in plain text (full list: `runner/lib/sandbox.js`). A tool that is not in that list is not protected. Everything else that you can read, it can read.
- **The network is open**, so it can send out whatever it can read.
- **It can read the Claude token** and use it outside the runner's budget. `--budget` and `--daily-budget` do not limit that.
- **Your CI runs its code** once a branch is pushed, with the secrets your workflows normally get. The runner holds back changes to `.github/` only.
- **Opening a run's branch can run commands on your Mac, outside the sandbox.** Changes to `.claude/`, `.zed/`, `.mcp.json` and `.vscode/tasks.json` do not block the push; they are only listed in the run record and the pull request. Read the diff on GitHub or with `git diff` before you check the branch out, open it in an editor or start an agent in it, and do not trust the folder in Zed until you have.
- **Anyone who can write or comment on an issue can influence the run**, also after a trusted person added the label.
- With `--pilot-bench`, the app's code reaches the **MariaDB server that your other benches use**. It gets its own site's database user, but can try other logins, load the server or fill the disk.
- `--allow-keychain`, `--allow-localhost` and `--no-sandbox` remove protections. Use them only for issues you wrote yourself.

Do not use it on a Mac with files you could not afford to leak, and review every branch before merging. Read [runner/README.md](../runner/README.md) before using `watch`, `--pr`, `--pilot-bench` or `service`.

Keep tokens for the background service in `~/.config/frappe-runner.env` with mode 600. A file elsewhere can be read by other runs.

### When a run ends with `push_failed`
Git's saved GitHub login is probably not the one `gh` uses. In your app's repository, once:

```sh
git config credential.helper ""
git config --add credential.helper '!gh auth git-credential'
```

### After a killed runner
`kill -9` on the runner leaves the Redis servers of a `--pilot-bench` run behind. [runner/README.md](../runner/README.md#throwaway-site) says how to find them.

## Keeping the fork up to date
```sh
scripts/sync-upstream.sh
```

It fast-forwards the fork's `main` to Zed's and merges it into `dev`, in whichever folder has `dev` checked out. It stops if there are uncommitted changes or if an ignored or untracked file of yours is in the way, leaves conflicts for you to resolve, and never pushes. The fork needs the remote once:

```sh
git -C ../Frappe-AI-IDE remote add upstream https://github.com/zed-industries/zed.git
```

Conflicts are most likely in the files that [branding.md](branding.md) lists. Build and test before you push `dev`.

## Tests
```sh
node --test extension/test/*.test.js scripts/test/*.test.js runner/test/*.test.js
cd ../Frappe-AI-IDE && cargo test -p github_issues_panel
```

## Giving the app to others
Do not hand out the `.app`. It works only on the Mac that built it, still shows Zed's logo, and has no third-party license list. The GPL also requires offering its source code to everyone who receives it.
