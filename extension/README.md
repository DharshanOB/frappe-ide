# Frappe IDE – Zed extension

- **Snippets** for Python (controller, whitelist, hooks, patch, tests) and JavaScript (form scripts, `frappe.call`).
- **MCP server `frappe-tools`** for the Agent Panel: `frappe_list_issues`, `frappe_get_issue` (via `gh`), `frappe_find_doctypes`, `frappe_doctype_info`, `frappe_bench` (allowlisted), and for [Frappe Pilot](https://github.com/frappe/pilot): `pilot_list_benches`, `pilot_list_apps`, `pilot_list_site_apps`, `pilot_new_site`, `pilot_install_app`, `pilot_start`, `pilot_stop`.

Agents may change a bench (Pilot or not) only if it is named `harness-*` or listed in `FRAPPE_WRITABLE_BENCHES` (comma separated, set in the environment Zed starts with). See ../docs/pilot-integration.md.

Tests: `node --test test/*.test.js`.

## Install (dev)
1. Needs `rustup` on PATH, `gh` logged in, and optionally `FRAPPE_BENCH_PATH`.
2. In Zed: command palette → `zed: install dev extension` → pick this `extension/` folder.
3. Agent Panel → settings → enable the `frappe-tools` server.

## Limits
Extensions cannot add UI panels, so the issue task *panel* needs the Frappe-AI-IDE fork. See ../docs/zed-extension-feasibility.md.
