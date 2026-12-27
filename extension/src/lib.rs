use std::fs;
use zed_extension_api::{self as zed, ContextServerId, LanguageServerId, Project, Result, Worktree};

// Both servers are zero-dependency Node. They are embedded in the wasm and written
// into the extension's work dir at startup, so there is no download or npm
// install step. The entry point (index.js) comes first.
const MCP_FILES: &[(&str, &str)] = &[
    ("frappe-mcp/index.js", include_str!("../server/index.js")),
    ("frappe-mcp/pilot.js", include_str!("../server/pilot.js")),
    ("frappe-mcp/context.js", include_str!("../server/context.js")),
    ("frappe-mcp/commands.js", include_str!("../server/commands.js")),
    ("frappe-mcp/overview.js", include_str!("../server/overview.js")),
];
const LSP_FILES: &[(&str, &str)] = &[
    ("frappe-lsp/index.js", include_str!("../lsp/index.js")),
    ("frappe-lsp/features.js", include_str!("../lsp/features.js")),
    ("frappe-lsp/bench.js", include_str!("../lsp/bench.js")),
    ("frappe-lsp/text.js", include_str!("../lsp/text.js")),
];

struct FrappeIde;

fn node_command(dir: &str, files: &[(&str, &str)]) -> Result<zed::Command> {
    fs::create_dir_all(dir).map_err(|e| format!("create {dir}: {e}"))?;
    for (file, source) in files {
        fs::write(file, source).map_err(|e| format!("write {file}: {e}"))?;
    }

    let script = std::env::current_dir()
        .map_err(|e| format!("current_dir: {e}"))?
        .join(files[0].0)
        .to_string_lossy()
        .to_string();

    Ok(zed::Command {
        command: zed::node_binary_path()?,
        args: vec![script],
        env: vec![],
    })
}

impl zed::Extension for FrappeIde {
    fn new() -> Self {
        FrappeIde
    }

    fn context_server_command(
        &mut self,
        _context_server_id: &ContextServerId,
        _project: &Project,
    ) -> Result<zed::Command> {
        node_command("frappe-mcp", MCP_FILES)
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &LanguageServerId,
        _worktree: &Worktree,
    ) -> Result<zed::Command> {
        node_command("frappe-lsp", LSP_FILES)
    }
}

zed::register_extension!(FrappeIde);
