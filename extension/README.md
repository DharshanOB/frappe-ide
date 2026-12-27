# Frappe IDE – Zed extension

- **Snippets** for Python (controller, whitelist, hooks, patch, tests) and JavaScript (form scripts, `frappe.call`).
- **MCP server `frappe-tools`** for the Agent Panel: `frappe_list_issues`, `frappe_get_issue` (via `gh`), `frappe_find_doctypes`, `frappe_doctype_info`, `frappe_bench` (allowlisted).

## Install (dev)
1. Needs `rustup` on PATH, `gh` logged in, and optionally `FRAPPE_BENCH_PATH`.
2. In Zed: command palette → `zed: install dev extension` → pick this `extension/` folder.
3. Agent Panel → settings → enable the `frappe-tools` server.

## Limits
Extensions cannot add UI panels, so the issue task *panel* needs the Frappe-AI-IDE fork. See ../docs/zed-extension-feasibility.md.
