# Frappe harness implementation plan (tasks A to F)

Spec: `docs/tasks.md` (task ids) and `docs/features.md` (intent).

**Goal:** a Frappe development harness for human developers and AI agents, on Zed.

**Repos** (W = `/Users/harris/projects/.claude/worktrees/gallant-zhukovsky-606aec`)
- R = `W/frappe-ide`, branch `feat/harness` (extension, runner, docs)
- F = `W/Frappe-AI-IDE`, branch `feat/harness` (Zed fork)
- Pilot (read and run only, never edit): `/Users/harris/pilot` (CLI `bin/pilot`, docs in `docs/`)

## Global Constraints
- Edit files only inside R and F (plus a new `harness-*` bench and temp dirs).
- Never modify, migrate, start, stop or drop the existing benches `ssie` and `farazon-bench`, or any bench under `/Users/harris/projects/frappe_docker` or `tally-bench`. Only a new bench whose name starts with `harness-` may be created, and only it may be dropped.
- Never edit files in `/Users/harris/pilot` outside `benches/harness-*`.
- Do not push, create GitHub repos/issues/PRs, or publish anything. The controller does that.
- JavaScript in R is zero-dependency Node (no npm packages). Tests use `node --test`.
- Rust in F: build with `PATH=/opt/homebrew/opt/rustup/bin:$PATH CARGO_TARGET_DIR=/Users/harris/projects/Frappe-AI-IDE/target`; `cargo test -p github_issues_panel` and `cargo build -p zed` must pass. Never run `cargo clean`.
- Check free disk before large operations (`df -h /System/Volumes/Data`); stop and report BLOCKED if under 15 GB.
- Destructive operations (drop-site of non-throwaway sites, restore, uninstall, drop bench not `harness-*`) are never exposed as agent tools.
- Never use `rm -rf` with an unguarded variable. Never print tokens or passwords.
- Nothing that needs sudo. If something needs it, report BLOCKED.
- Small commits on `feat/harness`, message trailer `Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>`.
- Every behaviour change ships with a test that fails without it. State in the report what was NOT verified.

## Task 1: Runner safety (A1-A4)
Files: `runner/frappe-runner.js` (split into `runner/lib/*.js`), `runner/test/*.test.js`, `runner/README.md`.
- A1: the agent runs in an isolated clone that shares no git config, remote or writable objects with the source repo (`git clone --no-hardlinks`, then remove the remote), under macOS `sandbox-exec`: writes allowed only in the run dir, temp, and the minimum agent-state paths; reads of `~/.ssh`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.aws` denied; exec of `gh`, `security`, `git-credential-osxkeychain` denied; `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK` removed from env. Claude Code must still authenticate and work: verify with one real run with `--budget 0.5` on a scratch repo and record what sandbox exceptions were needed. If Claude cannot authenticate without an exception that would expose other credentials, state that plainly in the report. After the run the runner fetches the branch from the clone into the source repo and pushes from there.
- The source repo must treat the clone as untrusted: fetch only the run branch, with hooks disabled, and never run scripts or git config from the clone outside the sandbox.
- A2: `--verify` runs under the same sandbox and env.
- A3: `watch` only accepts issues whose label was added by a user in `--trusted user1,user2` (read the issue timeline with `gh api`). Without `--trusted`, default to the authenticated user and the repo owner.
- A4: `--daily-runs N` (default 10) and `--daily-budget USD` (default 25), persisted in the runs dir.
- `--no-sandbox` exists, prints a warning, and is refused by `watch`.
Tests must prove: inside the sandbox, reading a file in `~/.ssh` (fixture HOME) fails, `git push` to a local bare remote fails, writing outside the run dir fails.

## Task 2: Pilot integration in frappe-tools (B1-B3, B5)
Files: `docs/pilot-integration.md`, `extension/server/*.js`, `extension/test/*.test.js`, `extension/src/lib.rs` (it embeds server files with `include_str!`; add any new file there).
- B1/B5: read Pilot docs; write the design, including whether `pilot dev` suits app development.
- B2: `frappe_bench` uses `pilot -b <bench> frappe --site <site> <cmd>` when the bench is under Pilot's benches dir, else `bench`.
- B3: tools `pilot_list_benches`, `pilot_list_apps`, `pilot_list_site_apps`, `pilot_new_site`, `pilot_install_app`, `pilot_start`, `pilot_stop`. The last four work only on benches named `harness-*` or listed in env `FRAPPE_WRITABLE_BENCHES` (comma separated). `pilot_start` must not block the server. No drop/restore/uninstall tools.
- Argument validation: names match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.
- `frappe_bench` `migrate`/`build`/`clear-cache`/`run-tests` follow the same writable-bench rule for Pilot benches.
Tests use a fake `pilot` executable on PATH; also run `pilot_list_benches` against the real Pilot (read-only).

## Task 3: Throwaway site per run (B4)
Files: `runner/lib/site.js`, runner flags, tests.
- `--pilot-bench harness-<x> --pilot-app <app>`: create site `run-<issue>-<rand>.localhost`, install the app from the run's branch, migrate, run tests, then drop the site (`--no-backup`) in a `finally`. Refuse bench names not starting `harness-`. App code from the run is untrusted and runs inside the bench: document exactly what is and is not sandboxed.
- Create a real bench `harness-e2e` with Pilot (version-16) and verify one full cycle. If bench creation needs sudo or DB root credentials you do not have, report BLOCKED with the exact error.
Unit tests with a fake `pilot`; the real cycle is recorded in the report.

## Task 4: Runner features (C2-C5)
- C2 `--comment`: opt-in status comment on the issue (start, result, PR link).
- C3 `list`, `clean <issue>`, `retry <issue>`.
- C4 `--agent acp --acp-cmd "<command>"`: minimal ACP client over stdio (initialize, session/new, session/prompt, permission requests answered by the allowlist), inside the same sandbox. Test with a fake ACP agent; also try the Zed-installed `claude-agent-acp` once with a small task.
- C5 `service install|uninstall|status`: a launchd LaunchAgent running `watch`; `install --print` writes the plist to stdout for tests. Do not actually load it.

## Task 5: Frappe language server (E1-E3)
Files: `extension/lsp/*.js`, `extension/extension.toml`, `extension/src/lib.rs`, `extension/test/*.test.js`.
Zero-dependency LSP over stdio for Python and JavaScript, registered as an additional language server:
- E1 go to definition from a DocType name string (and `frappe.ui.form.on("X"`, `class X(Document)`) to its `.json`, `.py`, `.js` files.
- E2 completion of fieldnames after `doc.`, `self.`, `frm.doc.` in DocType files and inside `frappe.db.get_value("X", ..., "`.
- E3 definition on dotted paths in `hooks.py` and `frappe.call` method strings to the function; fixtures entries to the DocType json.
Tests drive the server over JSON-RPC against a fixture bench. `cargo build --release --target wasm32-wasip2` must pass.

## Task 6: Site/app switcher and agent context (E4, E5)
- E4: MCP tools `frappe_get_context` / `frappe_set_context` (bench, site, app persisted in `.frappe-ide.json` in the project), used as defaults by the other tools, and a `scripts/frappe` wrapper with `use`, `migrate`, `test` subcommands used by `.zed/tasks.json`.
- E5: `frappe_app_overview` tool (modules, doctypes, hooks summary) and richer `.rules`.

## Task 7: Panel data and controls (D4, D5) in F
- Split `crates/github_issues_panel` into a pure data module (gh arguments, parsing, filter state) with unit tests, and the view.
- D4: filters (state open/closed/all, assignee "me", label), repo override (`owner/name`, key `repo` in the project's `.frappe-ide.json`), dock position persisted.
- D5: GPUI tests with an injected fetcher: loading, empty, error, list, refresh, filter change. Clicking an issue calls open_url.

## Task 8: Panel actions (D1-D3) in F
- D1: "Run with agent" per issue: runs `node <runner> run <n> --repo-dir <root>` in a Zed terminal task; runner path comes from the user's global settings or env `FRAPPE_RUNNER`, never from a project file; explicit confirm prompt first.
- D2: show run status and PR link per issue by reading the runs dir records.
- D3: issue detail view (body, comments) and "Send to Claude" which opens an agent thread prefilled with the issue, marked as untrusted text (if the agent panel API does not allow it, copy the prompt to the clipboard and focus the agent panel; report which).
Tests as in Task 7.

## Task 9: Project and release (F3-F7)
- F3 (in F): dev build identifies as "Benchpress" (app name, bundle id `dev.benchpress.ide`, simple icon) editing as few upstream files as possible; `docs/branding.md` in R lists what still says Zed.
- F4: `LICENSE` (GPL-3.0-or-later) and `NOTICE` in R; license note in F.
- F5: `scripts/sync-upstream.sh` in R (fast-forward F `main` from upstream, merge into `dev`, never pushes), with a test on scratch repos.
- F6: GitHub Actions workflow in R running all Node tests and the wasm build; `scripts/bundle-mac.sh` in R that builds a local unsigned `.app` from F. Build it once if disk allows.
- F7: `docs/setup.md` for teammates.

## Controller tasks
- C1 (after tasks 1-4): end-to-end on a private scratch Frappe app repo: issue, run, tests on a throwaway site, draft PR.
- F1/F2: private remote for R, push F, create the task issues.
- D5 manual check in the running app.
