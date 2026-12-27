#!/usr/bin/env node
// Frappe language server (LSP over stdio, zero dependencies). It answers only Frappe-specific
// requests, so it runs next to the regular Python and JavaScript servers.
"use strict";
const path = require("path");
const { fileURLToPath, pathToFileURL } = require("url");
const { Bench, findBench } = require("./bench");
const { Source } = require("./text");
const { definition, completion, fieldItems } = require("./features");

const docs = new Map(); // path -> Source
const benches = new Map(); // root -> Bench
let stopped = false;

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const filePath = (uri) => { try { return fileURLToPath(uri); } catch { return null; } }; // null for untitled: etc.

function benchFor(file) {
  const root = findBench(file) || (process.env.FRAPPE_BENCH_PATH && findBench(process.env.FRAPPE_BENCH_PATH + "/x"));
  if (!root) return null;
  if (!benches.has(root)) benches.set(root, new Bench(root, (f) => docs.get(f)?.text));
  return benches.get(root);
}

// The path at which `bench` knows an open file, and how to give its paths back to the editor: a
// linked app's files stay in the repository when that is where the editor has them open.
function locate(bench, opened) {
  const repo = path.relative(bench.apps, opened).startsWith("..") && bench.fromRepository(opened);
  if (!repo) return { file: opened, toEditor: (f) => f };
  const app = path.join(bench.apps, repo.name) + path.sep;
  return { file: repo.file, toEditor: (f) => (f.startsWith(app) ? path.join(repo.target, f.slice(app.length)) : f) };
}

// Runs `answer(bench, file, src, offset, toEditor)` for a position request; null when there is nothing to look at.
function atPosition(params, answer) {
  const uri = params?.textDocument?.uri, pos = params?.position;
  if (typeof uri !== "string" || !Number.isInteger(pos?.line) || !Number.isInteger(pos?.character) || pos.line < 0 || pos.character < 0) {
    throw new RpcError(-32602, "textDocument.uri and position are required");
  }
  const opened = filePath(uri);
  const src = opened && docs.get(opened);
  const bench = src && benchFor(opened);
  if (!bench) return null;
  const { file, toEditor } = locate(bench, opened);
  return answer(bench, file, src, src.offset(pos), toEditor);
}

const requests = {
  initialize: () => ({
    capabilities: {
      textDocumentSync: { openClose: true, change: 1 }, // full text
      definitionProvider: true,
      completionProvider: { triggerCharacters: [".", '"', "'", "`"] },
    },
    serverInfo: { name: "frappe-lsp", version: "0.0.1" },
  }),
  shutdown: () => { stopped = true; return null; },
  "textDocument/definition": (params) => atPosition(params, (bench, from, src, offset, toEditor) => {
    const hits = definition(bench, from, src, offset).map(({ file, line, character }) => ({
      uri: pathToFileURL(toEditor(file)).href, range: { start: { line, character }, end: { line, character } },
    }));
    return hits.length ? hits : null;
  }),
  "textDocument/completion": (params) => atPosition(params, (bench, file, src, offset) => {
    const target = completion(bench, file, src, offset);
    if (!target) return null;
    const range = { start: src.position(target.start), end: src.position(offset) };
    return fieldItems(target).map((item) => ({ ...item, textEdit: { range, newText: item.label } }));
  }),
};

const notifications = {
  exit: () => process.exit(stopped ? 0 : 1),
  "textDocument/didOpen": ({ textDocument: d }) => {
    const file = filePath(d.uri);
    if (file) docs.set(file, new Source(d.text, d.languageId === "python" ? "python" : "javascript"));
  },
  "textDocument/didChange": ({ textDocument: d, contentChanges }) => {
    const file = filePath(d.uri);
    if (docs.has(file) && contentChanges.length) docs.set(file, new Source(contentChanges.at(-1).text, docs.get(file).lang));
  },
  "textDocument/didClose": ({ textDocument: d }) => docs.delete(filePath(d.uri)),
};

// ---------- JSON-RPC with Content-Length framing ----------
function send(msg) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
const sendError = (id, code, message) => send({ id, error: { code, message } });

function handle(body) {
  let m;
  try { m = JSON.parse(body); } catch { return sendError(null, -32700, "Parse error"); }
  if (!m || typeof m !== "object") return sendError(null, -32600, "Invalid request");
  if (m.id === undefined) {
    if (!Object.hasOwn(notifications, m.method)) return;
    try { notifications[m.method](m.params); } catch (e) { console.error(`${m.method}: ${e.message}`); }
    return;
  }
  if (m.method === undefined) return; // a response; this server sends no requests
  try {
    if (stopped) throw new RpcError(-32600, "Server is shut down");
    if (!Object.hasOwn(requests, m.method)) throw new RpcError(-32601, `Method not found: ${m.method}`);
    send({ id: m.id, result: requests[m.method](m.params) });
  } catch (e) {
    sendError(m.id, e instanceof RpcError ? e.code : -32603, e.message);
  }
}

let chunks = [], size = 0, need = 0; // join chunks only once `need` bytes are there
process.stdin.on("data", (d) => {
  chunks.push(d);
  size += d.length;
  if (size < need) return;
  let buf = Buffer.concat(chunks);
  need = 0;
  for (;;) {
    const head = buf.indexOf("\r\n\r\n");
    if (head < 0) break;
    const length = /^Content-Length: *(\d+)/im.exec(buf.toString("latin1", 0, head));
    const end = head + 4 + (length ? Number(length[1]) : 0);
    if (buf.length < end) { need = end; break; }
    if (length) handle(buf.toString("utf8", head + 4, end));
    buf = buf.subarray(end);
  }
  chunks = [buf];
  size = buf.length;
});
process.stdin.on("end", () => process.exit(stopped ? 0 : 1));
