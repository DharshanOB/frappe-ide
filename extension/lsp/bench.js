// Read-only view of a bench: its DocTypes and Python modules. Bench files are untrusted: they are
// only read as text or JSON, and only when their real path is inside the bench's apps folder.
"use strict";
const fs = require("fs");
const path = require("path");
const { Source } = require("./text");

const MAX_FILE = 5 * 1024 * 1024;
const MAX_DEPTH = 8;
const RESCAN_MS = 2000;
const SKIP = new Set(["node_modules", "public", "dist", "__pycache__", "locale"]);

const scrub = (name) => name.replace(/[ -]/g, "_").toLowerCase(); // as frappe.scrub
const compact = (name) => name.replace(/[ _-]/g, "").toLowerCase();
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };

const isRealDir = (p) => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } };

// The nearest folder above `file` with real (not linked) apps and sites folders.
function findBench(file) {
  for (let d = path.dirname(file); ; d = path.dirname(d)) {
    if (isRealDir(path.join(d, "apps")) && isRealDir(path.join(d, "sites"))) return d;
    if (d === path.dirname(d)) return null;
  }
}

class Bench {
  // `openText(file)` returns the editor's text of an open file, else undefined.
  constructor(root, openText) {
    this.root = root;
    this.apps = path.join(root, "apps");
    this.openText = openText;
    this.metas = new Map();
    this.scannedAt = -Infinity;
  }

  // Whether `file` is a readable file that really lives in this bench's apps.
  has(file) {
    try {
      const root = fs.realpathSync.native(this.root);
      const real = fs.realpathSync.native(file);
      const st = fs.statSync(real);
      return real.startsWith(path.join(root, "apps") + path.sep) && st.isFile() && st.size <= MAX_FILE;
    } catch { return false; }
  }
  source(file) {
    if (!this.has(file)) return null;
    try {
      return new Source(this.openText(file) ?? fs.readFileSync(file, "utf8"), file.endsWith(".py") ? "python" : "javascript");
    } catch { return null; }
  }

  // ---------- DocTypes ----------
  scan() {
    this.byDir = new Map();
    this.byCompact = new Map();
    const visit = (dir, depth) => {
      const inDoctype = path.basename(dir) === "doctype";
      for (const e of list(dir)) {
        if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith(".")) continue; // links are not directories here
        const sub = path.join(dir, e.name);
        const json = path.join(sub, e.name + ".json");
        if (inDoctype && fs.existsSync(json)) {
          this.byDir.set(sub, json);
          const key = compact(e.name);
          this.byCompact.set(key, [...(this.byCompact.get(key) || []), json]);
        } else if (depth < MAX_DEPTH) visit(sub, depth + 1);
      }
    };
    visit(this.apps, 0);
    this.scannedAt = performance.now();
  }
  // Runs `lookup` on the index, rescanning once if it finds nothing and the index is not fresh.
  lookup(find) {
    const found = this.byDir ? find() : [];
    if (found.length || performance.now() - this.scannedAt < RESCAN_MS) return found;
    this.scan();
    return find();
  }
  // Parsed DocType { name, json, fields, istable }, or null.
  meta(json) {
    if (!this.has(json)) return null;
    try {
      const st = fs.statSync(json);
      const stamp = `${st.mtimeMs}:${st.size}`;
      const cached = this.metas.get(json);
      if (cached && cached.stamp === stamp) return cached.meta;
      let meta = null;
      try {
        const j = JSON.parse(fs.readFileSync(json, "utf8"));
        if (typeof j.name === "string") {
          const fields = (Array.isArray(j.fields) ? j.fields : []).filter((f) => f && typeof f.fieldname === "string" && f.fieldname);
          meta = { name: j.name, json, fields, istable: !!j.istable };
        }
      } catch { /* not a DocType */ }
      this.metas.set(json, { stamp, meta });
      return meta;
    } catch { return null; }
  }
  metasFor(key, matches) {
    return this.lookup(() => (this.byCompact.get(key) || []).map((j) => this.meta(j)).filter((m) => m && matches(m)));
  }
  doctypes(name) {
    return this.metasFor(compact(name), (m) => m.name === name && path.basename(m.json, ".json") === scrub(name));
  }
  doctypesOfClass(cls) {
    return this.metasFor(cls.toLowerCase(), (m) => m.name.replace(/[ -]/g, "") === cls);
  }
  // The DocType whose folder holds `file`, or null.
  doctypeOf(file) {
    const dir = path.dirname(file);
    if (path.basename(path.dirname(dir)) !== "doctype") return null;
    return this.lookup(() => [this.byDir.get(dir)].filter(Boolean).map((j) => this.meta(j)).filter(Boolean))[0] || null;
  }

  // ---------- Python ----------
  // The module named by the most leading `parts`: { file, src, n, pkg }, or null.
  longestModule(app, parts) {
    for (let n = parts.length; n > 0; n--) {
      const base = path.join(this.apps, app, ...parts.slice(0, n));
      const init = path.join(base, "__init__.py");
      let src = this.source(init); // Python prefers a package to a module of the same name
      if (src) return { file: init, src, n, pkg: parts.slice(0, n) };
      src = this.source(base + ".py");
      if (src) return { file: base + ".py", src, n, pkg: parts.slice(0, n - 1) };
    }
    return null;
  }
  // Resolves "pkg.module.function", ".Class" or ".Class.method" to { file, offset }, following imports.
  resolve(parts, seen = new Set()) {
    const key = parts.join(".");
    if (seen.has(key) || seen.size > 100) return null;
    seen.add(key);
    const apps = list(this.apps).filter((e) => e.isDirectory()).map((e) => e.name);
    apps.sort((a, b) => (b === parts[0]) - (a === parts[0]));
    for (const app of apps) {
      if (!isDir(path.join(this.apps, app, parts[0]))) continue;
      const module = this.longestModule(app, parts);
      if (!module) continue;
      const { file, src, n, pkg } = module;
      const rest = parts.slice(n);
      if (!rest.length) return { file, offset: 0 };
      const offset = findSymbol(src.code, rest);
      if (offset >= 0) return { file, offset };
      for (const target of importsOf(src.code, rest[0], pkg)) {
        const hit = this.resolve([...target, ...rest.slice(1)], seen);
        if (hit) return hit;
      }
    }
    return null;
  }
}

// Offset of top-level `name`, or of a method for [Class, method]; -1 if absent. Names are \w only.
function findSymbol(code, names) {
  const [name, method] = names;
  if (names.length > 2) return -1;
  if (!method) return code.search(new RegExp(`^(?:(?:async[ \\t]+)?def[ \\t]+${name}\\b|class[ \\t]+${name}\\b|${name}[ \\t]*(?::[^=\\n]+)?=(?!=))`, "m"));
  const start = code.search(new RegExp(`^class[ \\t]+${name}\\b`, "m"));
  if (start < 0) return -1;
  const head = code.indexOf("\n", start);
  if (head < 0) return -1;
  const length = code.slice(head).search(/^[^\s"#)\]}]/m);
  const body = length < 0 ? code.slice(head) : code.slice(head, head + length);
  const m = new RegExp(`^[ \\t]+(?:async[ \\t]+)?def[ \\t]+${method}\\b`, "m").exec(body);
  return m ? head + m.index + m[0].search(/\S/) : -1;
}

// Module paths that top-level `from x import ...` lines may bind `name` to.
function importsOf(code, name, pkg) {
  const out = [];
  for (const [, dots, mod, names] of code.matchAll(/^from[ \t]+(\.*)((?:\w[\w.]*)?)[ \t]+import[ \t]*(\*|\([^)]*\)|(?:\\\r?\n|[^\n(])+)/gm)) {
    if (dots.length > pkg.length) continue;
    const base = [...(dots ? pkg.slice(0, pkg.length - dots.length + 1) : []), ...mod.split(".").filter(Boolean)];
    if (!base.length) continue;
    if (names === "*") { out.push([...base, name]); continue; }
    for (const item of names.replace(/[()\\]/g, " ").split(",")) {
      const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(item.trim());
      if (m && (m[2] || m[1]) === name) out.push([...base, m[1]]);
    }
  }
  return out;
}

module.exports = { Bench, findBench, findSymbol };
