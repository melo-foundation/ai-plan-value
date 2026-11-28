// node --test kits/api-plan/test/*.test.mjs
// The shared stopping rule (tick-aligned whole cycles, kits/lib/cycles.mjs) on simulated API plan
// meters, refitted after every reading as the run loop does: weekly and monthly plan windows (only
// they decide; 5-hour reported), manual whole-% readings after every call, the cap with its
// finishing slack, and windows with no size. Runs: run.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { apiStop } from "../scripts/fit.mjs";
import { DEFAULT_MAX_PCT } from "../../lib/stop.mjs";
import { CAP_SLACK_PP, MIN_PRECISION_CYCLES } from "../../lib/cycles.mjs";
import { simulateRun } from "./sim.mjs";

/** Refit after every "run" reading of a simulated run until the rule stops it. */
function runRule(simOpts, { precision = 0.1, maxPct = DEFAULT_MAX_PCT, cycleLength = 1 } = {}) {
  const { run } = simulateRun(simOpts);
  const fromIdx = run.readings.findIndex((r) => r.phase === "before-1");
  const primary = run.primary;
  for (let i = fromIdx + 1; i < run.readings.length; i++) {
    const r = run.readings[i];
    if (r.phase !== "run") continue;
    const sub = { ...run, readings: run.readings.slice(0, i + 1), calls: run.calls.slice(0, r.afterCall) };
    const st = apiStop({ run: sub, primary, fromIdx, precision, maxPct, cycleLength });
    if (st.stop) return { ...st, calls: r.afterCall };
  }
  return { stop: false, calls: run.calls.length };
}

test("GLM weekly plan window with a 5-hour window, whole %: the weekly meter decides (±10% or the cap); 5h is reported", () => {
  for (let seed = 1; seed <= 4; seed++) {
    const st = runRule({ seed, calls: 600 });
    assert.equal(st.stop, true, JSON.stringify(st));
    assert.equal(st.window, "weekly");
    if (st.reached) assert.ok(st.halfWidth <= 0.1 && st.estimate.perCycle.length >= MIN_PRECISION_CYCLES);
    else assert.equal(st.reason, "+5 pp cap reached");
    assert.ok(st.usedPp >= 2 && st.usedPp <= 5 + CAP_SLACK_PP + 1e-9, `used ${st.usedPp}`);
    assert.deepEqual(st.fine.map((x) => x.window), ["5h"]);
  }
});

test("monthly plan window (Bailian, two-decimal %), 7-day and 5-hour windows: stops at ±10% well inside the cap", () => {
  const windows = { monthly: { beta: 0.24, start: 3, q: 0.01, capacity: 100, unit: "%" }, weekly: { beta: 0.05, start: 5, q: 0.01, capacity: 100, unit: "%" }, "5h": { beta: 0.01, start: 1, q: 0.01, capacity: 100, unit: "%" } };
  for (let seed = 1; seed <= 3; seed++) {
    const st = runRule({ seed, adapter: "bailian", windows, calls: 600 });
    assert.equal(st.reached, true, JSON.stringify(st));
    assert.ok(st.usedPp < 1, `used ${st.usedPp} monthly points`);
  }
});

test("manual monthly meter (Kimi) typed in whole % after every call: ±10% or the cap, never past it", () => {
  const windows = { monthly: { beta: 0.2, start: 12.3, q: 1, capacity: 100, unit: "%" } };
  let reached = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const st = runRule({ seed, adapter: "kimi", mode: "manual", windows, calls: 800, every: 1 });
    assert.equal(st.stop, true, JSON.stringify(st));
    assert.ok(st.usedPp <= 5 + CAP_SLACK_PP + 1e-9, `used ${st.usedPp}`);
    if (st.reached) reached++;
  }
  assert.ok(reached >= 3, `${reached}/6 reached ±10%`);
});

test("manual whole-% meter read every 5 calls of ~0.3 pp: the cap, not reached", () => {
  const windows = { monthly: { beta: 0.04, start: 12.3, q: 1, capacity: 100, unit: "%" } };
  const st = runRule({ seed: 2, adapter: "kimi", mode: "manual", windows, calls: 800, every: 5, usd: [0.008, 0.016] });
  assert.deepEqual([st.stop, st.reached, st.reason], [true, false, "+5 pp cap reached"]);
  assert.ok(st.usedPp >= 5 && st.usedPp <= 5 + CAP_SLACK_PP + 1e-9, String(st.usedPp));
});

test("cap: ±precision out of reach stops at +--max-pct points of the plan window", () => {
  const st = runRule({ seed: 3, calls: 600 }, { precision: 0.001, maxPct: 3 });
  assert.deepEqual([st.stop, st.reached, st.reason], [true, false, "+3 pp cap reached"]);
  assert.ok(st.usedPp >= 3 && st.usedPp <= 3 + CAP_SLACK_PP + 1e-9, String(st.usedPp));
});

test("a count window with no size: no cap, the precision test alone stops it", () => {
  const windows = { weekly: { beta: 0.0007, start: 400, q: 1, capacity: null, unit: "count" } };
  const st = runRule({ seed: 4, adapter: "minimax", windows, calls: 400 }, { precision: 0.1, maxPct: 0.0001 });
  assert.equal(st.usedPp, null);
  assert.equal(st.reached, true, JSON.stringify(st));
});

test("whole cycles: no precision stop before 2 complete cycles after the first tick; the stop is a tick after a cycle", () => {
  const windows = { monthly: { beta: 0.24, start: 3, q: 0.01, capacity: 100, unit: "%" } };
  const one = runRule({ seed: 1, adapter: "bailian", windows, calls: 600 }, { cycleLength: 1 });
  assert.equal(one.reached, true, JSON.stringify(one));
  const L = 40;
  const cyc = runRule({ seed: 1, adapter: "bailian", windows, calls: 600 }, { cycleLength: L });
  assert.equal(cyc.reached, true, JSON.stringify(cyc));
  assert.ok(cyc.estimate.cycles >= MIN_PRECISION_CYCLES, JSON.stringify(cyc.estimate));
  assert.ok(cyc.calls - cyc.cycle.startDone >= MIN_PRECISION_CYCLES * L, `${cyc.calls} calls`);
  assert.equal(cyc.estimate.perCycle.length, cyc.estimate.cycles);
  assert.ok(cyc.estimate.usdPerPp.relSeBetween != null, "the interval carries the between-cycle spread");
  assert.ok(Math.abs(cyc.estimate.usdPerPp.est / 0.24 - 1) < 0.05, String(cyc.estimate.usdPerPp.est));
});

test("cap: a cycle that ends within +1 pp of the cap is finished; one that does not stops at once", () => {
  const windows = { weekly: { beta: 0.05, start: 20.3, q: 1, capacity: 100, unit: "%" } };
  // short cycle: finished inside the slack, the stop is at a tick after it
  const short = runRule({ seed: 5, windows, calls: 800 }, { precision: 0.001, cycleLength: 3 });
  assert.deepEqual([short.stop, short.reached, short.reason], [true, false, "+5 pp cap reached"]);
  assert.ok(short.usedPp <= 5 + CAP_SLACK_PP + 1e-9, String(short.usedPp));
  assert.ok(short.estimate && short.estimate.cycles >= 1, JSON.stringify(short.estimate));
  // a cycle far longer than the cap: no complete cycle, stopped at the cap
  const long = runRule({ seed: 5, windows, calls: 800 }, { precision: 0.001, cycleLength: 400 });
  assert.deepEqual([long.stop, long.reached, long.reason], [true, false, "+5 pp cap reached"]);
  assert.ok(long.usedPp < 5 + CAP_SLACK_PP, String(long.usedPp));
  assert.equal(long.estimate, null);
});
