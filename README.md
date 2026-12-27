# Frappe IDE

A Frappe development harness for people and AI agents, built on [Zed](https://zed.dev).

- [extension/](extension/README.md): a Zed extension with snippets, a language server for DocTypes and hooks, and Frappe tools for agents
- [runner/](runner/README.md): works on a GitHub issue with an agent in a macOS sandbox and returns a branch or a draft pull request
- [scripts/](scripts/): `frappe` (bench, site and app switcher), `bundle-mac.sh` (build the app), `sync-upstream.sh` (update the fork)
- **Benchpress**, our Zed fork with a GitHub Issues panel, is a separate repository: [ShuryaR/Frappe-AI-IDE](https://github.com/ShuryaR/Frappe-AI-IDE)

Start with [docs/setup.md](docs/setup.md). It also says what the runner's sandbox does **not** protect against; read that before running an agent on an issue.

Status: in development, macOS only. See [docs/tasks.md](docs/tasks.md) for the task list and [docs/branding.md](docs/branding.md) for how Benchpress differs from Zed.

License: GPL-3.0-or-later ([LICENSE](LICENSE), [NOTICE](NOTICE)). Not affiliated with Zed Industries or Frappe Technologies.
