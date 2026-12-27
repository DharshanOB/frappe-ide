# Frappe IDE – Zed extension

- **Snippets** for Python (controller, whitelist, hooks, patch, tests) and JavaScript (form scripts, `frappe.call`).
- **Language server** (`lsp/`) for Python and JavaScript files in a bench:
  - go to definition from a DocType name string, `frappe.ui.form.on("X"` or `class X(Document)` to the `.json`, `.py` and `.js` files; from a dotted path (`hooks.py`, `frappe.call`) to the function; from a `fixtures` entry to the DocType's json;
  - fieldname completion after `self.`, `doc.` and `frm.doc.` in DocType files, and in the third argument of `frappe.db.get_value("X", ...`.
- **MCP server `frappe-tools`** for the Agent Panel: `frappe_list_issues`, `frappe_get_issue` (via `gh`), `frappe_find_doctypes`, `frappe_doctype_info`, `frappe_app_overview`, `frappe_get_context`/`frappe_set_context` (the project's bench, site, app and issue repository, used as defaults by the others), `frappe_bench` (allowlisted), and for [Frappe Pilot](https://github.com/frappe/pilot): `pilot_list_benches`, `pilot_list_apps`, `pilot_list_site_apps`, `pilot_new_site`, `pilot_install_app`, `pilot_start`, `pilot_stop`.

Agents may change a bench (Pilot or not) only if it is named `harness-*` or listed in `FRAPPE_WRITABLE_BENCHES` (comma separated, set in the environment Zed starts with). See ../docs/pilot-integration.md.

`../scripts/frappe use|migrate|test` is the same selection and the same rules from a terminal or a Zed task.

Tests: `node --test test/*.test.js`.

The language server runs next to Zed's own ones. If you set `language_servers` for Python or JavaScript yourself, keep `"..."` in the list or add `"frappe-lsp"`. It finds the bench above the open file, else uses `FRAPPE_BENCH_PATH`. It only reads files that really are inside an app in the bench's `apps` folder. A linked app (`pilot dev setup`) counts when `bench.toml` lists its path under `[[apps]]`; other links are ignored.

To edit such an app in its own repository rather than through `apps/<name>`, start Zed with `FRAPPE_BENCH_PATH` set to its bench (e.g. `FRAPPE_BENCH_PATH=~/pilot/benches/dev-gameplan zed ~/Projects/gameplan`; `pilot dev info` shows the path). Custom Fields are not offered: they live in the site database.

## Install (dev)
1. Needs `rustup` on PATH, `gh` logged in, and optionally `FRAPPE_BENCH_PATH`.
2. In Zed: command palette → `zed: install dev extension` → pick this `extension/` folder.
3. Agent Panel → settings → enable the `frappe-tools` server.

## Limits
Extensions cannot add UI panels, so the issue task *panel* needs the Frappe-AI-IDE fork. See ../docs/zed-extension-feasibility.md.
