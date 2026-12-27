# Frappe IDE

A Frappe development harness (IDE plus agent workflow) for human developers and AI agents. Status: **project scaffold only, no code yet.**

## Idea so far

- Build on top of **Zed** (or **T3 Code**) rather than from scratch. The choice is still open.
- Integrate **Frappe Pilot**.
- Support **ACP** so ACP-compatible agents can work inside it.
- **Autonomous runs triggered from a GitHub issue**.
- Show our **GitHub issues as tasks** inside the IDE.

## Open decisions

- Base: Zed vs T3 Code
- How Frappe Pilot plugs in
- GitHub issues to tasks: scope and sync direction

See [docs/features.md](docs/features.md) for the feature list and [docs/](docs/) for notes.
