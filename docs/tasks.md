# Task list (2026-12-27)

P0 = do first. `[x]` done and checked, `[~]` built but not fully tested, `[ ]` not started.

## Done
- [x] Project scaffold, feature list, extension feasibility notes
- [x] Zed installed; Claude Agent (ACP) loaded and working
- [~] Zed extension: snippets + `frappe-tools` MCP (installed and enabled; no agent tool call verified, no real bench)
- [~] frappe-runner (real Claude run passed on a scratch repo; GitHub push/PR/watch untested)
- [~] GitHub issues panel in the fork (shows real issues; click/refresh/error states untested)

## A. Safety (P0, before any unattended run)
- [ ] A1 Sandbox runner runs (container/VM, no user credentials). Today the allowlist includes `python3` and `bench`, so an agent CAN run arbitrary code, including `git push`
- [ ] A2 Run `--verify` in the same sandbox (it executes agent-written code)
- [ ] A3 `watch`: accept only issues labelled by trusted users
- [ ] A4 Per-day cost and run caps

## B. Frappe Pilot integration (P0)
- [ ] B1 Read Pilot docs (commands, admin-api, tasks) and write the integration design
- [ ] B2 `frappe-tools`: use `pilot -b <bench> frappe --site <site> ...` instead of bare `bench`
- [ ] B3 MCP tools: list benches, list apps/site apps, start/stop, new-site, install-app (destructive ones such as drop-site excluded)
- [ ] B4 Runner: throwaway site per issue for migrate and tests, then drop it
- [ ] B5 Check `pilot dev` for developing an app from its own repo

## C. Runner (P1)
- [ ] C1 End-to-end on a real Frappe app: issue -> run -> tests -> draft PR
- [ ] C2 Status comments on the issue (opt-in)
- [ ] C3 Retry, resume and worktree cleanup commands
- [ ] C4 Any ACP agent, not only `claude -p`
- [ ] C5 Run as a background service

## D. Issues panel (P1)
- [ ] D1 "Run with agent" button that starts the runner
- [ ] D2 Run status and PR link per issue
- [ ] D3 Issue detail view, "send to Claude thread"
- [ ] D4 Filters (label, assignee, state), repo picker, dock setting
- [ ] D5 Test click, refresh, error and empty states

## E. Frappe developer experience (P2)
- [ ] E1 DocType navigation: JSON <-> controller <-> client script
- [ ] E2 Field autocomplete
- [ ] E3 hooks.py / fixtures navigation
- [ ] E4 Site and app switcher
- [ ] E5 Richer agent rules and DocType context

## F. Project and release (P2)
- [ ] F1 Push `dev` to ShuryaR/Frappe-AI-IDE; remote for frappe-ide
- [ ] F2 Track these as GitHub issues (issues are disabled on the fork)
- [x] F3 Name, icon, separate app identifier; do not ship as "Zed" (many texts and logos inside the app still do: branding.md)
- [~] F4 LICENSE and NOTICE here, FORK.md in the fork (no third-party license list for the app yet)
- [~] F5 Upstream sync routine for the fork (tested on scratch repositories only)
- [~] F6 CI and packaged macOS build (workflow has not run on GitHub yet; debug app only, not distributable)
- [~] F7 Setup guide for teammates (nobody has followed it on a clean Mac yet)

## Suggested order
A1-A2, B1-B4, C1, D1-D2, then E and F.
