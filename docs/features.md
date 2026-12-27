# Features (draft)

Framing: a **Frappe development harness for human developers and AI agents**, not only an editor.

## Stated by the user

1. Frappe-specific development environment (IDE or harness).
2. Frappe Pilot integration: https://github.com/frappe/pilot (bench and site manager, installed at ~/pilot).
3. GitHub issues shown as tasks.
4. ACP support (Agent Client Protocol, assumed: the editor-to-agent protocol used by Zed and T3 Code) so any ACP agent can work in the harness.
5. Autonomous runs triggered from a GitHub issue: an agent picks up an issue, works on it, and reports back.
6. One shared workflow for human developers and AI agents.

## Suggested, not agreed

- DocType awareness (JSON, Python controller, JS client script)
- bench integration (migrate, restart, run tests)
- hooks.py / fixtures navigation
- site and app switcher
- Frappe-aware agent context, possibly via MCP

## Open questions for autonomous runs

- Where do runs execute: local bench, container, or cloud sandbox?
- Output: branch + PR per issue? Human review gate before merge?
- How are runs verified: bench tests, linting, migrate on a scratch site?
- Permissions and limits: what an agent may touch, cost and time caps.
