# Features

The intent behind the project. For what exists today, see [tasks.md](tasks.md).

Framing: a **Frappe development harness for human developers and AI agents**, not only an editor.

## Stated by the user

1. Frappe-specific development environment (IDE or harness).
2. Frappe Pilot integration: https://github.com/frappe/pilot (bench and site manager, installed at ~/pilot).
3. GitHub issues shown as tasks.
4. ACP support (Agent Client Protocol, assumed: the editor-to-agent protocol used by Zed and T3 Code) so any ACP agent can work in the harness.
5. Autonomous runs triggered from a GitHub issue: an agent picks up an issue, works on it, and reports back.
6. One shared workflow for human developers and AI agents.

## Added while planning

- DocType awareness: navigation between JSON, controller and form script, field completion
- Bench integration (migrate, tests), through Pilot where the bench is a Pilot bench
- hooks.py and fixtures navigation
- Bench, site and app switcher
- Frappe-aware context for agents, through an MCP server and `.rules`

## Autonomous runs: how the questions were answered

- **Where do runs execute?** Locally, in a macOS sandbox, on a clone of the repository.
- **What comes out?** One branch per issue, and a draft pull request with `--pr`. A person reviews and merges.
- **How are runs verified?** With `--verify <command>`, and with `--pilot-bench` by installing, migrating and testing the app on a throwaway site.
- **What are the limits?** Writes only in the run's directory, no access to known credential stores, a budget and a time limit per run, and daily limits on runs and cost. [setup.md](setup.md#what-the-sandbox-does-not-stop) says what this does not stop.

## Still open

- Continue an interrupted run instead of starting again.
- Choose the repository in the panel.
- Navigate from a DocType's `.json`.
- Stronger isolation: the sandbox leaves most files readable and the network open.
