use std::fs;
use zed_extension_api::{self as zed, ContextServerId, Project, Result};

// The MCP server is a single zero-dependency Node script. It is embedded in the
// wasm and written into the extension's work dir at startup, so there is no
// download or npm install step.
const SERVER_JS: &str = include_str!("../server/index.js");
const SERVER_DIR: &str = "frappe-mcp";
const SERVER_FILE: &str = "frappe-mcp/index.js";

struct FrappeIde;

impl zed::Extension for FrappeIde {
    fn new() -> Self {
        FrappeIde
    }

    fn context_server_command(
        &mut self,
        _context_server_id: &ContextServerId,
        _project: &Project,
    ) -> Result<zed::Command> {
        fs::create_dir_all(SERVER_DIR).map_err(|e| format!("create {SERVER_DIR}: {e}"))?;
        fs::write(SERVER_FILE, SERVER_JS).map_err(|e| format!("write {SERVER_FILE}: {e}"))?;

        let script = std::env::current_dir()
            .map_err(|e| format!("current_dir: {e}"))?
            .join(SERVER_FILE)
            .to_string_lossy()
            .to_string();

        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![script],
            env: vec![],
        })
    }
}

zed::register_extension!(FrappeIde);
