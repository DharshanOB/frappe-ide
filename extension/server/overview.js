// A summary of one app for agents. App files are untrusted: they are only read as text or JSON,
// never run, and only when their real path is inside the app.
"use strict";
const fs = require("fs");
const path = require("path");
const { checkName } = require("./pilot");

const MAX_FILE = 1024 * 1024;
const MAX_VALUE = 600;
const MAX_ITEMS = 500;
const BORING = /^app_(name|title|publisher|description|email|license|version|icon|color|logo_url)$/;

const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };

function reader(root) {
  return (file) => {
    try {
      const real = fs.realpathSync.native(file);
      const st = fs.statSync(real);
      return real.startsWith(root + path.sep) && st.isFile() && st.size <= MAX_FILE ? fs.readFileSync(real, "utf8") : "";
    } catch { return ""; }
  };
}

// Top-level assignments of hooks.py, each with its source text.
function hooks(source) {
  const out = Object.create(null);
  let name = null;
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = /^([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?=(?!=)\s*(.*)$/.exec(line);
    if (m) {
      name = BORING.test(m[1]) ? null : m[1];
      if (name) out[name] = out[name] ? `${out[name]}\n${line}` : m[2];
    } else if (/^[\s\]})]/.test(line)) {
      if (name) out[name] += "\n" + line;
    } else name = null;
  }
  for (const k of Object.keys(out)) if (out[k].length > MAX_VALUE) out[k] = out[k].slice(0, MAX_VALUE) + " …";
  return out;
}

function appOverview(bench, app) {
  checkName(app, "app");
  let root;
  try { root = fs.realpathSync.native(path.join(bench, "apps", app)); } catch { throw new Error(`No app '${app}' in ${bench}/apps`); }
  const read = reader(root);
  const packages = list(root).filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, "hooks.py")));
  const pkg = (packages.find((e) => e.name === app) || packages[0])?.name;
  if (!pkg) throw new Error(`'${app}' has no hooks.py, so it is not a Frappe app.`);
  const dir = path.join(root, pkg);

  const modules = new Map(read(path.join(dir, "modules.txt")).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, MAX_ITEMS).map((m) => [m, []]));
  let count = 0;
  for (const mod of list(dir).filter((e) => e.isDirectory())) {
    const doctypes = path.join(dir, mod.name, "doctype");
    for (const dt of list(doctypes).filter((e) => e.isDirectory())) {
      if (count >= MAX_ITEMS) break;
      let json;
      try { json = JSON.parse(read(path.join(doctypes, dt.name, dt.name + ".json"))); } catch { continue; }
      const name = String(json?.name || dt.name);
      const module = String(json?.module || mod.name);
      if (!modules.has(module)) modules.set(module, []);
      modules.get(module).push(json?.istable ? `${name} (child table)` : name);
      count++;
    }
  }
  return {
    app,
    modules: [...modules].map(([module, doctypes]) => ({ module, doctypes: doctypes.sort() })),
    hooks: hooks(read(path.join(dir, "hooks.py"))),
  };
}

module.exports = { appOverview };
