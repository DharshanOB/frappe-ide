"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { Writable } = require("stream");
const { tempDir } = require("./helpers");
const { runUntrusted } = require("../lib/sandbox");

const flood = (cwd, extra) => runUntrusted("sh", ["-c", "yes | head -c 20000000; echo end; yes | head -c 20000000 >&2; echo end >&2"], { profile: null, cwd, env: process.env, timeoutMs: 60000, logFile: path.join(cwd, "log"), ...extra });

test("a slow disk slows the command down instead of filling memory", async (t) => {
  const d = tempDir(t);
  let peak = 0;
  let bytes = 0;
  t.mock.method(fs, "createWriteStream", () => new Writable({ write(chunk, enc, cb) { bytes += chunk.length; peak = Math.max(peak, this.writableLength); setTimeout(cb, 1); } }));
  const r = await flood(d);
  assert.equal(r.ok, true);
  assert.ok(peak < 1024 * 1024, `${peak} bytes were waiting`);
  assert.equal(bytes, 40000008);
});

test("the log has a size limit and says when it was reached; the end of the output is still returned", async (t) => {
  const d = tempDir(t);
  const r = await flood(d, { maxLogBytes: 1000000 });
  const log = fs.readFileSync(path.join(d, "log"), "utf8");
  assert.ok(log.length < 1001000, String(log.length));
  assert.match(log, /log truncated at 1000000 bytes.*\n$/);
  assert.match(r.out, /end$/);
  assert.match(r.err, /end$/);
});

test("a log that cannot be written does not stop the command", async (t) => {
  const d = tempDir(t);
  const r = await flood(d, { logFile: path.join(d, "missing", "log") });
  assert.equal(r.ok, true);
  assert.match(r.out, /end$/);
});
