# Branding: Benchpress and Zed

The editor is a modified Zed. "Zed" and its logo are Zed Industries' trademarks, so our build has its own name, icon and identifier. This page covers macOS; the Linux and Windows builds are not branded.

## What identifies as Benchpress
| | Value | Where in the fork |
|---|---|---|
| App name, menu, About window title | Benchpress | `crates/zed/Cargo.toml` (`bundle-dev`), `release_channel`, `app_menus.rs`, `zed.rs` |
| Bundle id | `dev.benchpress.ide` | `crates/zed/Cargo.toml`, `release_channel` |
| Binary | `benchpress` | `crates/zed/Cargo.toml`, `cli/src/main.rs` |
| Folder names | `Benchpress`, `benchpress` | `APP_NAME` in `crates/paths/src/paths.rs` |
| Icon | original artwork | `crates/zed/resources/app-icon-benchpress.svg` and its PNGs |

Only the `dev` release channel is branded. Do not build the `stable`, `preview` or `nightly` channels from the fork: they would carry Zed's name and identifier and look for Zed's updates.

## Next to the official Zed
**Separate**
- Settings, keymap, themes: `~/.config/benchpress`
- Extensions, external agents, language servers, threads, database: `~/Library/Application Support/Benchpress`
- Logs and caches: `~/Library/Logs/Benchpress`, `~/Library/Caches/Benchpress`
- macOS privacy permissions and preferences, because the bundle id differs
- Stored keys and logins. As a development build it keeps them in `~/.config/benchpress/development_credentials`, **in plain text**, not in the Keychain.
- The command line link: `Install CLI` writes `/usr/local/bin/benchpress`, not `zed`

**Left to the official Zed**
- `zed://` links. The bundle declares no URL scheme, and the command that registers one fails on purpose.
- Default apps for file types. Benchpress is offered in "Open With" only.
- Updates. Benchpress never checks for them.
- `cli --uninstall`, which would delete Zed's files, is not compiled in.

**Still shared**
- A project's `.zed/` folder (settings, tasks)
- `~/.agents/skills`, and whatever other tools keep in your home folder: the logins of `gh`, `git` and Claude
- `~/.zed_server` on machines you connect to over SSH
- Zed's servers: account, hosted models, collaboration, the extension registry and **telemetry**. Telemetry is on by default, as in Zed; [setup.md](setup.md) shows how to turn it off.

## What still says Zed
- Most texts in the app: the welcome and onboarding pages, AI pages, settings descriptions, notifications, the "Zed Repository" and "Zed Twitter" menu items, the text of the About window and `--system-specs`
- Zed's logo and Zed AI icons in `assets/images` and `assets/icons`. **Replace these before giving the app to anyone outside the team.**
- The client name sent to MCP servers, debug adapters, OAuth pages and OpenRouter, and the author of Git checkpoints
- `zed://` links inside the app, `ZED_*` environment variables, `.zed/`, crate names, documentation links
- Icons and names of the Linux and Windows builds

## Upstream scripts that no longer work
`script/debug-cli`, `script/zed-local` and the `script/bundle-*` scripts expect a binary named `zed`. For the app use `scripts/bundle-mac.sh` in this repository. Do not run upstream's `script/bundle-mac`: it also signs, embeds Zed's provisioning profile and, with `-i`, writes to `/Applications`.
