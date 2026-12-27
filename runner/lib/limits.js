// Daily run and spend limits, persisted in the runs dir (which sandboxed code cannot write).
"use strict";
const fs = require("fs");
const path = require("path");

const FILE = "daily-usage.json";
class DailyLimitError extends Error {}

function today(now) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function withLock(runsDir, fn) {
  const lock = path.join(runsDir, FILE + ".lock");
  const deadline = Date.now() + 5000;
  for (;;) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() > deadline) throw new Error(`${lock} is held by another runner; delete it if none is running`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

function read(runsDir) {
  const file = path.join(runsDir, FILE);
  if (!fs.existsSync(file)) return null;
  let u = null;
  try { u = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* reported below */ }
  if (!u || typeof u.date !== "string" || !Number.isInteger(u.runs) || u.runs < 0 || !Number.isFinite(u.spentUsd) || u.spentUsd < 0) {
    throw new Error(`cannot read ${file}; fix or delete it`); // fail closed: a broken file must not reset the limits
  }
  return u;
}

function write(runsDir, usage) {
  const file = path.join(runsDir, FILE);
  fs.writeFileSync(file + ".tmp", JSON.stringify(usage));
  fs.renameSync(file + ".tmp", file);
}

// Counts the run and holds its full budget until settle() records the real cost.
function reserve(runsDir, { budget, dailyRuns, dailyBudget, now = new Date() }) {
  return withLock(runsDir, () => {
    const date = today(now);
    const saved = read(runsDir);
    const u = saved && saved.date === date ? saved : { date, runs: 0, spentUsd: 0 };
    if (u.runs >= dailyRuns) throw new DailyLimitError(`daily run limit reached (${u.runs} of ${dailyRuns})`);
    if (u.spentUsd + budget > dailyBudget + 1e-9) throw new DailyLimitError(`daily budget reached: $${u.spentUsd.toFixed(2)} used or reserved, this run may use $${budget}, limit $${dailyBudget}`);
    write(runsDir, { date, runs: u.runs + 1, spentUsd: u.spentUsd + budget });
    return { date, budget };
  });
}

// cost null (unknown) keeps the full reservation.
function settle(runsDir, reservation, cost) {
  if (cost === null) return;
  withLock(runsDir, () => {
    const u = read(runsDir);
    if (u && u.date === reservation.date) write(runsDir, { ...u, spentUsd: Math.max(0, u.spentUsd - reservation.budget + cost) });
  });
}

module.exports = { reserve, settle, DailyLimitError };
