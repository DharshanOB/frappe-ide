# Task list (2026-12-27)

`[x]` done and verified, `[~]` done but not fully verified (it says what is missing), `[ ]` open.

"Tests" means the automated tests, which use a fake `gh`, Pilot and `launchctl`. The extension's new tools and language server and most of the panel's controls have not been used in the running editor yet; that is the largest gap.

## Start
- [x] Project scaffold, feature list, extension feasibility notes
- [x] Zed installed; Claude Agent (ACP) loaded and working in it

## A. Safety
- [x] A1 The agent runs in a macOS sandbox, in a clone without a remote. It can still run any code (`python3`), but it cannot reach your git, `gh`, SSH or Keychain logins, so it cannot push as you. Checked by tests and with real Claude runs. What the sandbox does not stop: [setup.md](setup.md#what-the-sandbox-does-not-stop)
- [x] A2 `--verify` runs in the same sandbox
- [~] A3 `watch` accepts only issues labelled by trusted users. Not verified: `watch` against real GitHub
- [x] A4 Daily run and cost limits. The cost is what Claude reports; for other agents the full budget is counted

## B. Frappe Pilot integration
- [x] B1 Integration design: [pilot-integration.md](pilot-integration.md)
- [~] B2 `frappe_bench` goes through Pilot for Pilot benches. Not verified: any command on a real bench
- [~] B3 Tools to list benches and apps, start, stop, new-site, install-app; none that drop or restore. Not verified: all but `pilot_list_benches` on the real Pilot
- [x] B4 Throwaway site per run: created, tested on and dropped, on a real bench
- [~] B5 `pilot dev` for developing an app from its own repository: assessed from its docs and source. Not verified: it was not run

## C. Runner
- [x] C1 End to end on a real Frappe app: Claude solved an issue in a private test repository, 3 tests passed on a throwaway site, and a draft pull request was opened. A later run with a `setup-token` login, without the Keychain, also passed the site tests. The first attempt ended with `push_failed`, because plain git used another GitHub login than `gh`; [setup.md](setup.md#when-a-run-ends-with-push_failed) has the fix
- [~] C2 Status comments on the issue (`--comment`). Not verified: posting to real GitHub
- [~] C3 `list`, `clean` and `retry` (tests only, except one real `retry`)
- [ ] C3 "resume": continue an interrupted or failed run. `retry` starts again from the beginning
- [~] C4 Any ACP agent. One real run with Claude's adapter, using `--allow-keychain`. Not verified: with a token, and any other agent
- [~] C5 Background service (launchd). Not verified: the service was never loaded or started

## D. Issues panel (in the fork)
- [~] D1 "Run with agent". Not verified: a real run started from the panel
- [~] D2 Run status and pull request link per issue. Not verified: with the record of a real run. Known gaps: a killed run stays at "Run started", and runs with `--runs-dir` do not show
- [~] D3 Issue view and "Send to Claude". The issue view with comments works in the running app. Not verified: "Send to Claude"
- [~] D4 Filters (label, assigned to me, state), repository from `.frappe-ide.json`, dock side. In the running app only the Closed filter was tried. Not verified: the rest
- [ ] D4 Repository picker in the panel; today you edit `repo` in `.frappe-ide.json`
- [~] D5 Click, refresh, error and empty states have tests; opening an issue and the empty state also checked by hand. Not verified: refresh and error states by hand

## E. Frappe developer experience
- [~] E1 Go to definition from a DocType name in Python and JavaScript to its `.json`, `.py` and `.js`. Not verified: in Zed
- [ ] E1 Navigation from the DocType `.json`; the language server handles only Python and JavaScript files
- [~] E2 Field name completion. Not verified: in Zed. Custom Fields are not offered
- [~] E3 Navigation from hooks.py, `frappe.call` and fixtures. Not verified: in Zed
- [~] E4 Bench, site and app switcher (`scripts/frappe`, tasks, `frappe_set_context`). Not verified: the tasks in Zed, and migrate or test on a real bench
- [~] E5 Agent rules, `frappe_app_overview`. Not verified: an agent using them in Zed

## F. Project and release
- [x] F1 Pushed: `dev` to ShuryaR/Frappe-AI-IDE, and this repository to ShuryaR/frappe-ide (private)
- [x] F2 Open and unverified tasks are issues on ShuryaR/frappe-ide (issues are disabled on the fork)
- [~] F3 Name, icon, separate app identifier. Nobody has looked at the window, menu or Dock icon yet. Many texts and logos inside the app still say Zed: [branding.md](branding.md)
- [~] F4 LICENSE and NOTICE here, FORK.md in the fork. Missing: a third-party license list for the app
- [~] F5 Upstream sync script. Not verified: on the real fork
- [~] F6 CI and a local macOS build. Not verified: the workflow on GitHub. The app is a debug build that cannot be handed out
- [~] F7 Setup guide. Not verified: nobody has followed it on a clean Mac
