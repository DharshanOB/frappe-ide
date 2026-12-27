# Design decisions

Why things are the way they are. What is done and what is open: [tasks.md](tasks.md).

- **Extension and fork.** A Zed extension cannot add panels ([feasibility](zed-extension-feasibility.md)). So everything that can live in the extension does, and the fork, Benchpress, holds only the issues panel and its own branding.
- **The runner is a separate program.** It works without the editor and can run as a background service. The panel only starts it and reads its records.
- **Runs are local**, in a macOS sandbox, not in a container or the cloud: the agent needs no setup and tests can use the Mac's own MariaDB. The price is that the sandbox leaves most files readable and the network open.
- **A person merges.** A run ends with a local branch, or with a draft pull request if `--pr` is given.
- **Opened projects are not trusted.** `.frappe-ide.json` can select a bench, site, app and repository, but cannot name a program to run or give write access. The runner's path comes from the user's own settings.
- **Agents change only `harness-*` benches**, or those listed in `FRAPPE_WRITABLE_BENCHES`. There are no tools that drop or restore anything.
- **No npm packages** in the extension's servers and the runner.
