# Frappe Pilot integration

[Pilot](https://github.com/frappe/pilot) manages benches and sites with one CLI. Every bench lives in `<pilot>/benches/<name>`, has a `bench.toml`, and is addressed with `pilot -b <name> ...`. This page covers how `frappe-tools` uses it (tasks B1-B3 and B5).

## Finding Pilot
`frappe-tools` takes the first `pilot` on `PATH` (then `~/pilot/bin/pilot`) that has a `benches` directory two levels above the resolved executable, which is how Pilot finds its own benches. Pilot runs under the `python3` on `PATH` and needs 3.11 or newer; macOS's `/usr/bin/python3` is too old and fails with a `TypeError`.

## Which command runs
| `frappe_bench` | Pilot bench | Other bench |
|---|---|---|
| `migrate`, `clear-cache`, `build`, `run-tests`, `version` | `pilot -b <bench> frappe [--site S] <cmd>` | `bench [--site S] <cmd>` |
| `list-apps` with a site | `pilot -b <bench> frappe --site S list-apps` | `bench list-apps` |
| `list-apps` without a site | `pilot -b <bench> list-apps` | `bench list-apps` |

A bench is a Pilot bench if it is inside Pilot's benches directory. A `bench_path` that is given must exist and be inside a bench; it never falls back to the project context, `FRAPPE_BENCH_PATH` or the current directory.

`extra_args` accepts only these flags. A value (`--flag value` or `--flag=value`) must match `^[A-Za-z0-9_][A-Za-z0-9._,-]*$`, so it cannot be a path or contain spaces (a DocType such as `Sales Invoice` cannot be passed).

| Command | Flags |
|---|---|
| `migrate` | `--skip-failing`, `--skip-search-index` |
| `build` | `--app`, `--apps`, `--force`, `--production` |
| `run-tests` | `--app`, `--module`, `--doctype`, `--module-def`, `--test`, `--case`, `--test-category`, `--failfast`, `--skip-before-tests` |
| `clear-cache`, `version`, `list-apps` | none |

## Tools
| Tool | Pilot command | Changes things |
|---|---|---|
| `pilot_list_benches` | `ls` | no |
| `pilot_list_apps` | `-b B list-apps` | no |
| `pilot_list_site_apps` | `-b B list-site-apps S` | no |
| `pilot_new_site` | `-b B new-site S [--apps ...]` | yes |
| `pilot_install_app` | `-b B install-app S A` | yes |
| `pilot_start` | `-b B start`, detached | yes |
| `pilot_stop` | `-b B stop` | yes |

There are no tools for drop-site, drop, restore, uninstall-app, remove-app, get-app or setup.

## Project context
`.frappe-ide.json` in the project folder (the server's working directory, which Zed sets to the project root; `FRAPPE_PROJECT_DIR` overrides it) holds the selected `bench`, `site` and `app`. `frappe_set_context`, `frappe_get_context` and `scripts/frappe use` read and write it; other keys are kept. It is not searched for in parent folders.

- Order for the bench: the argument, the context, `FRAPPE_BENCH_PATH`, the current directory.
- `repo` (`owner/name`) is the GitHub repository of the issues. `frappe_list_issues` and `frappe_get_issue` default to it, as the issues panel does, and `frappe_get_context` shows it. A bad value is an error. No tool writes it: edit the file.
- `site` defaults for commands that need one, `app` for `run-tests` (unless `--app`, `--module`, `--doctype` or `--module-def` is given), `frappe_app_overview` and `pilot_install_app`. Both apply only when the file also names a bench and that is the bench in use, so set the bench before (or with) them. `pilot_new_site` takes only the bench from it.
- The file is untrusted. Its values pass the same checks as arguments, a bad value is an error (never a fallback), `site = "all"` is refused, it cannot add flags, and the write rule below applies unchanged.
- It cannot select a bench inside the project folder (unless that is one of Pilot's own benches), because `bench` runs code from the bench folder. Pass `bench_path` if you mean it. So a project folder that contains plain benches needs `bench_path` or `FRAPPE_BENCH_PATH`.
- A project folder that is itself a bench, or lies inside one, can select that bench (auto-detection from the current directory finds it too). A cloned repository laid out as a bench is therefore usable as one, and `bench` runs code from it: do not open such a repository unless you trust it.
- A symlinked or unparsable file is neither used nor overwritten, and `set_context` refuses to write a file whose values do not all validate. `scripts/frappe use --ask` repairs a regular file: it drops the bad values, and keeps a `.bak` copy of one it cannot parse.

## The wrapper
`scripts/frappe use|migrate|test`, run from the project folder, uses the same context, flag list and write rule as `frappe_bench`. Your own development bench must therefore be in `FRAPPE_WRITABLE_BENCHES` for `migrate` and `test`. The tasks in `.zed/tasks.json` use it.

## Safety rules
- **Write rule.** The four tools that change things, and `migrate`/`build`/`clear-cache`/`run-tests` on **any** bench (Pilot or not), work only on a bench named `harness-*` or listed in `FRAPPE_WRITABLE_BENCHES` (comma separated). The name is that of the real directory, and the bench is refused if its `apps` or `sites` directory is a link elsewhere. On a Pilot bench, `bench_path` must also resolve to the bench's own directory, not a nested one. A command for a site is refused if `sites/<site>` resolves outside the bench (`--site all` checks every entry). A single app linked elsewhere (as `pilot dev` does) is not checked.
- **Names** (bench, site, app) must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`. The bench name `all` is refused because Pilot reads it as every bench.
- **Pilot's argument handling.** Pilot takes `-b`/`--bench` from anywhere on the command line (the last one wins) and turns any `frappe` call containing `drop-site` into a site drop. The flag list above excludes the former, and `drop-site` is rejected as a value and as a name.
- **Stop.** Without a pid file, `pilot stop` kills whatever listens on the bench's ports, so `pilot_stop` calls it only when the pid in `pids/bench.pid` is alive.
- **No prompts.** Commands get a closed stdin.

These rules guard the MCP tools only. An agent with a shell can call `pilot` directly, and `run-tests` or `migrate` execute app code with your user's permissions.

## Start and stop
`pilot start` on a development bench stays in the foreground, so `pilot_start` detaches it, writes output to `<bench>/logs/pilot-start.log` and returns after 1.5 s (or with the log tail if it exited). It refuses when `pids/bench.pid` is live, because a second `pilot start` overwrites that file. The bench keeps running after Zed closes; stop it with `pilot_stop` or `pilot -b <bench> stop`. On a bench that is not initialised, Pilot serves its setup wizard and writes a sign-in link to the log.

## Is `pilot dev` suitable for app development?
Yes, for a developer working on one app in its own repository. `pilot dev setup` creates `benches/dev-<folder>` with a site in developer mode, and symlinks the checkout into `apps/`, so git stays where you work. Each checkout or worktree gets its own bench, and `pilot dev start` also runs the app's `dev` script.

Caveats:
- The default database is **SQLite**, which differs from a MariaDB production. Pass `--database mariadb` to match. Database and Frappe branch cannot be changed later.
- The default Frappe branch is `develop` unless the checkout's branch is named `version-N`. On a feature branch, pass `--frappe-branch`.
- The repository is outside the bench, so nothing finds the bench from the repository by itself. For the MCP tools and `scripts/frappe`, select it once in the project context (`frappe_set_context` or `scripts/frappe use`). Only the language server does not read the context: it needs `FRAPPE_BENCH_PATH` in the editor's environment.
- `dev-*` benches are read-only to agents until added to `FRAPPE_WRITABLE_BENCHES`.
- The site's login is `Administrator` / `admin`: local use only.
- It is not for throwaway agent runs: an agent's code would run in the bench of your own checkout. Task B4 uses a separate `harness-*` bench with a new site per run.

## Not covered yet
- A `pilot dev` tool, and finding a dev bench from the `pilot-bench` record that setup leaves in the repository's git directory.
- Production benches: `pilot_start` and `pilot_stop` are written for development benches.
- A 10 minute timeout ends the `pilot` process of a long `new-site` or `install-app`; its child processes may keep running.
