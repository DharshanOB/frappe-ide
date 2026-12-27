# Zed extension feasibility (checked 2026-12-27, Zed 1.33.0 docs)

Source: https://zed.dev/docs/extensions/developing-extensions

## Extensions CAN provide
- Languages (incl. language servers, needs Rust/WASM), themes, icon themes
- Snippets (no Rust needed)
- Debuggers
- MCP servers (docs say this path is planned for deprecation in favour of the official MCP registry)

## Extensions CANNOT (per docs; no mention found)
- Add custom UI panels or views, so no native "GitHub issues as tasks" panel
- Drive the Agent Panel directly. Agents plug in via ACP (Claude, Codex, etc. already supported), not via extensions.

## Plan
- Extension + MCP server (no fork): Frappe snippets, DocType/bench tooling, GitHub-issue tools exposed to the agent.
- Fork (ShuryaR/Frappe-AI-IDE): only for a native tasks panel and any deep UI.
- Autonomous issue runs: separate runner service using an ACP agent; not an editor feature.
