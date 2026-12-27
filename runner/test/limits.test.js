"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { tempDir } = require("./helpers");
const { reserve, settle, DailyLimitError } = require("../lib/limits");
const { claudeCost } = require("../lib/agent");

const day1 = new Date(2026, 0, 1, 12);
const day2 = new Date(2026, 0, 2, 12);
const lim = (o) => ({ budget: 5, dailyRuns: 10, dailyBudget: 25, now: day1, ...o });

test("runs are capped per day and reset the next day", (t) => {
  const d = tempDir(t);
  reserve(d, lim({ dailyRuns: 2 }));
  reserve(d, lim({ dailyRuns: 2 }));
  assert.throws(() => reserve(d, lim({ dailyRuns: 2 })), DailyLimitError);
  reserve(d, lim({ dailyRuns: 2, now: day2 }));
});

test("a run that could pass the daily budget is refused, and the real cost replaces the reservation", (t) => {
  const d = tempDir(t);
  const a = reserve(d, lim({ dailyBudget: 9 }));
  assert.throws(() => reserve(d, lim({ dailyBudget: 9 })), /daily budget/);
  settle(d, a, 1.5);
  reserve(d, lim({ dailyBudget: 9 }));
  assert.throws(() => reserve(d, lim({ dailyBudget: 9 })), /daily budget/);
});

test("an unknown cost keeps the full reservation", (t) => {
  const d = tempDir(t);
  settle(d, reserve(d, lim({ dailyBudget: 9 })), null);
  assert.throws(() => reserve(d, lim({ dailyBudget: 9 })), /daily budget/);
});

test("a run that ends after midnight does not change the new day", (t) => {
  const d = tempDir(t);
  const a = reserve(d, lim({ dailyBudget: 5 }));
  reserve(d, lim({ dailyBudget: 5, now: day2 }));
  settle(d, a, 0);
  assert.throws(() => reserve(d, lim({ dailyBudget: 5, now: day2 })), /daily budget/);
});

test("an unreadable usage file refuses to run", (t) => {
  const d = tempDir(t);
  for (const bad of ["{broken", "{}", '{"date":"2026-01-01","runs":"0","spentUsd":-5}']) {
    fs.writeFileSync(path.join(d, "daily-usage.json"), bad);
    assert.throws(() => reserve(d, lim()), /daily-usage\.json/);
  }
});

test("claudeCost reads the result JSON and rejects anything else", () => {
  assert.equal(claudeCost('warning\n{"type":"result","total_cost_usd":0.12}'), 0.12);
  assert.equal(claudeCost("no json"), null);
  assert.equal(claudeCost('{"total_cost_usd":-3}'), null);
});
