// Go to definition and fieldname completion.
"use strict";
const path = require("path");
const { findSymbol } = require("./bench");

const DOTTED = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/;
const classOf = (doctype) => doctype.replace(/[ -]/g, "");

// ---------- definition: returns [{ file, line, character }] ----------
function definition(bench, file, src, offset) {
  const s = src.stringAt(offset);
  if (!s) return classDefinition(bench, file, src, offset);
  const value = src.content(s);
  const metas = value ? bench.doctypes(value) : [];
  if (metas.length) {
    const jsonOnly = src.lang === "python" && path.basename(file) === "hooks.py" && inFixtures(src, s);
    return metas.flatMap((m) => (jsonOnly ? [at(m.json)] : doctypeFiles(bench, m)));
  }
  if (DOTTED.test(value)) return located(bench, bench.resolve(value.split(".")));
  return methodDefinition(bench, file, src, s, value);
}

const at = (file, pos = { line: 0, character: 0 }) => ({ file, ...pos });
function located(bench, hit) {
  const src = hit && bench.source(hit.file);
  return src ? [at(hit.file, src.position(hit.offset))] : [];
}

// The json, py and js files of a DocType, at the class and the form handler.
function doctypeFiles(bench, meta) {
  const out = [at(meta.json)];
  const base = meta.json.slice(0, -".json".length);
  const py = bench.source(base + ".py");
  if (py) out.push(at(base + ".py", py.position(Math.max(0, findSymbol(py.code, [classOf(meta.name)])))));
  const js = bench.source(base + ".js");
  if (js) {
    const form = js.strings.find((s) => js.content(s) === meta.name && /frappe\.ui\.form\.on\(\s*$/.test(before(js, s.start)));
    out.push(at(base + ".js", form && js.position(form.start)));
  }
  return out;
}
const before = (src, offset) => src.code.slice(Math.max(0, offset - 200), offset);

// `class X(Document)`; in X's own controller any base will do.
function classDefinition(bench, file, src, offset) {
  const w = src.lang === "python" && src.wordAt(offset);
  if (!w || !/^[ \t]*class[ \t]+$/.test(before(src, w.start).split("\n").at(-1))) return [];
  const own = bench.doctypeOf(file);
  if (own && classOf(own.name) === w.word) return doctypeFiles(bench, own);
  if (!/^\s*\(\s*(?:[\w.]+\s*,\s*)*(?:\w+\.)*Document\s*[,)]/.test(src.code.slice(w.end, w.end + 500))) return [];
  return bench.doctypesOfClass(w.word).flatMap((m) => doctypeFiles(bench, m));
}

function inFixtures(src, s) {
  const last = [...src.code.slice(0, s.start).matchAll(/^(\w+)[ \t]*\+?=(?!=)/gm)].at(-1);
  return !!last && last[1] === "fixtures";
}

// `method: "name"` and `frm.call("name")` in a DocType's js mean a method of its controller.
function methodDefinition(bench, file, src, s, value) {
  if (src.lang === "python" || !/^[A-Za-z_]\w*$/.test(value) || !/(?:\bmethod\s*:|\bfrm\.call\()\s*$/.test(before(src, s.start))) return [];
  const meta = bench.doctypeOf(file);
  const py = meta && meta.json.slice(0, -".json".length) + ".py";
  const controller = py && bench.source(py);
  const offset = controller ? findSymbol(controller.code, [classOf(meta.name), value]) : -1;
  return offset < 0 ? [] : [at(py, controller.position(offset))];
}

// ---------- completion: returns { start, meta, columns } or null ----------
function completion(bench, file, src, offset) {
  const s = src.stringAt(offset);
  if (s) {
    const meta = columnTarget(bench, src, s);
    return meta && { start: offset - /\w*$/.exec(src.text.slice(Math.max(s.from, offset - 200), offset))[0].length, meta, columns: true };
  }
  const m = /(?:^|[^\w$.])((?:(?:this\.)?frm|cur_frm)\.doc|doc|self)(?:\?)?\.(\w*)$/.exec(before(src, offset));
  if (!m) return null;
  const meta = memberTarget(bench, file, src, offset, m[1]);
  return meta && { start: offset - m[2].length, meta, columns: false };
}

// The DocType for a string in the fieldname argument of frappe.db.get_value.
function columnTarget(bench, src, s) {
  const call = src.callAt(s);
  if (!call || call.callee !== "frappe.db.get_value") return null;
  if (call.name ? call.name !== "fieldname" : call.index !== 2) return null;
  const arg = call.args.find((a, i) => (a.name ? a.name === "doctype" : i === 0));
  const name = arg && src.literal(arg);
  return (name && bench.doctypes(name)[0]) || null;
}

function memberTarget(bench, file, src, offset, object) {
  const own = bench.doctypeOf(file);
  const code = src.code.slice(0, offset);
  if (object === "self") {
    const cls = [...code.matchAll(/^class[ \t]+(\w+)/gm)].at(-1);
    return src.lang === "python" && own && cls && cls[1] === classOf(own.name) ? own : null;
  }
  if (object !== "doc") return src.lang === "python" ? null : own; // frm.doc
  const set = src.lang === "python" ? pythonDoc(code) : scriptDoc(code);
  if (!set) return own;
  // `doc = frappe.get_doc("X", ...)` names the DocType; any other value is unknown.
  const call = /^\s*frappe\.(?:get_doc|new_doc|get_cached_doc|get_last_doc)\(\s*/.exec(code.slice(set, set + 300));
  const arg = call && src.strings.find((s) => s.start === set + call[0].length);
  return (arg && bench.doctypes(src.content(arg))[0]) || null;
}

// Offset of the value last assigned to `doc` in the function around the end of `code`, or 0.
function pythonDoc(code) {
  const from = [...code.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]/gm)].at(-1)?.index ?? 0;
  const body = code.slice(from);
  let value = 0, depth = 0, seen = 0;
  for (const m of body.matchAll(/(?:^|[;:])[ \t]*doc[ \t]*(?::[^=\n]+)?=(?!=)/gm)) {
    for (; seen < m.index; seen++) depth += "([{".includes(body[seen]) ? 1 : ")]}".includes(body[seen]) ? -1 : 0;
    if (!depth) value = from + m.index + m[0].length; // in brackets it is a default or a keyword
  }
  return value;
}
function scriptDoc(code) {
  const sets = new Map([...code.matchAll(/(?<![\w$.])doc\s*=(?![=>])/g)].map((m) => [m.index, m.index + m[0].length]));
  let open = 0; // brackets closed after this point but opened before it
  for (let i = code.length - 1; i >= 0 && sets.size; i--) {
    if (")]}".includes(code[i])) open++;
    else if ("([{".includes(code[i])) open = Math.max(0, open - 1);
    else if (!open && sets.has(i)) return sets.get(i);
  }
  return 0;
}

// As in frappe.model: display fields hold no value, tables are not columns.
const DISPLAY = new Set(["Section Break", "Column Break", "Tab Break", "HTML", "Button", "Image", "Fold", "Heading"]);
const TABLES = new Set(["Table", "Table MultiSelect"]);
const STANDARD = ["name", "owner", "creation", "modified", "modified_by", "docstatus", "idx"];
const CHILD = ["parent", "parenttype", "parentfield"];

function fieldItems({ meta, columns }) {
  const str = (v) => (typeof v === "string" ? v : "");
  const items = new Map();
  for (const f of meta.fields) {
    if (DISPLAY.has(f.fieldtype) || (columns && TABLES.has(f.fieldtype))) continue;
    const target = /Link|Table/.test(str(f.fieldtype)) && str(f.options);
    items.set(f.fieldname, { label: f.fieldname, kind: 5, detail: str(f.fieldtype) + (target ? ` → ${target}` : ""), documentation: `${str(f.label)}${f.reqd ? " (required)" : ""} · ${meta.name}` });
  }
  for (const name of [...STANDARD, ...(meta.istable ? CHILD : [])]) {
    if (!items.has(name)) items.set(name, { label: name, kind: 5, detail: "standard field" });
  }
  return [...items.values()];
}

module.exports = { definition, completion, fieldItems };
