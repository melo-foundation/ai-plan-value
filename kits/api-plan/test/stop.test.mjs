// node --test kits/api-plan/test/*.test.mjs
// The shared stopping rule (tick-aligned whole cycles, kits/lib/cycles.mjs) on simulated API plan
// meters, refitted after every reading as the run loop does: weekly and monthly plan windows (only
// they decide; 5-hour reported), manual whole-% readings after every call, the cap with its
// finishing slack, and windows with no size. Runs: run.test.mjs.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { apiStop, armBudget, finerWindow, fullWorstPp, windowRatio } from "../scripts/fit.mjs";
import { ADAPTERS, adapterFor, windowDef } from "../scripts/adapters.mjs";
import { API_ARM_CYCLE } from "../workload/arms.mjs";
import { ARM_MONTH_SHARE_PCT, ARM_POINTS_5H, ARM_POINTS_DECIMAL, ARM_POINTS_WHOLE, ARMS_PER_SET, BUDGET_MONTH_SHARE_PCT, capFor } from "../../lib/stop.mjs";
import { MIN_STEPS } from "../../lib/token-weights.mjs";
import { CAP_SLACK_PP, MIN_PRECISION_CYCLES } from "../../lib/cycles.mjs";
import { simulateRun } from "./sim.mjs";

/** Refit after every "run" reading of a simulated run until the rule stops it (maxPct null: the window's default cap, capFor). */
function runRule(simOpts, { precision = 0.1, maxPct = null, cycleLength = 1 } = {}) {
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
    else assert.equal(st.reason, "+10 pp cap reached");
    assert.ok(st.usedPp >= 2 && st.usedPp <= 10 + CAP_SLACK_PP + 1e-9, `used ${st.usedPp}`);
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

test("manual monthly meter (Kimi) typed in whole % after every call: ±10% or the 4-point cap (the 3-tick floor), never past it", () => {
  const windows = { monthly: { beta: 0.2, start: 12.3, q: 1, capacity: 100, unit: "%" } };
  let reached = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const st = runRule({ seed, adapter: "kimi", mode: "manual", windows, calls: 800, every: 1 });
    assert.equal(st.stop, true, JSON.stringify(st));
    assert.ok(st.usedPp <= 4 + CAP_SLACK_PP + 1e-9, `used ${st.usedPp}`);
    if (st.reached) reached++;
  }
  assert.ok(reached >= 3, `${reached}/6 reached ±10%`);
});

test("manual whole-% meter read every 5 calls of ~0.3 pp: the cap, not reached", () => {
  const windows = { monthly: { beta: 0.04, start: 12.3, q: 1, capacity: 100, unit: "%" } };
  const st = runRule({ seed: 2, adapter: "kimi", mode: "manual", windows, calls: 800, every: 5, usd: [0.008, 0.016] });
  assert.deepEqual([st.stop, st.reached, st.reason], [true, false, "+4 pp cap reached"]);
  assert.ok(st.usedPp >= 4 && st.usedPp <= 4 + CAP_SLACK_PP + 1e-9, String(st.usedPp));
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
  // two 40-call cycles move this meter about 3.9 points: past the decimal monthly cap (2.5), so the cap is raised here
  const cyc = runRule({ seed: 1, adapter: "bailian", windows, calls: 600 }, { cycleLength: L, maxPct: 5 });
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
  assert.deepEqual([short.stop, short.reached, short.reason], [true, false, "+10 pp cap reached"]);
  assert.ok(short.usedPp <= 10 + CAP_SLACK_PP + 1e-9, String(short.usedPp));
  assert.ok(short.estimate && short.estimate.cycles >= 1, JSON.stringify(short.estimate));
  // a cycle far longer than the cap: no complete cycle, stopped at the cap
  const long = runRule({ seed: 5, windows, calls: 800 }, { precision: 0.001, cycleLength: 400 });
  assert.deepEqual([long.stop, long.reached, long.reason], [true, false, "+10 pp cap reached"]);
  assert.ok(long.usedPp < 10 + CAP_SLACK_PP, String(long.usedPp));
  assert.equal(long.estimate, null);
});

/** Cap-only rule on a simulated run: one refit halfway to the cap (no stop however loose the precision), then refits only near the cap. */
function runCapOnly(simOpts, maxPct) {
  const { run } = simulateRun(simOpts);
  const fromIdx = run.readings.findIndex((r) => r.phase === "before-1");
  const primary = run.primary;
  const pct = (r) => (100 * r.windows[primary].used) / r.windows[primary].capacity;
  const p0 = pct(run.readings[fromIdx]);
  let half = false;
  for (let i = fromIdx + 1; i < run.readings.length; i++) {
    const r = run.readings[i];
    if (r.phase !== "run") continue;
    const used = pct(r) - p0;
    const near = used >= maxPct - 1e-9;
    if (!near && (half || used < maxPct / 2)) continue;
    const sub = { ...run, readings: run.readings.slice(0, i + 1), calls: run.calls.slice(0, r.afterCall) };
    const st = apiStop({ run: sub, primary, fromIdx, precision: 0.9, maxPct, capOnly: true });
    if (!near) {
      half = true;
      assert.equal(st.stop, false, "no precision stop on a cap-only arm");
      continue;
    }
    if (st.stop) return st;
  }
  return { stop: false };
}

test("token-weight arms on the plan window, cap only: the whole-% window runs to +2.5 points (three ticks), a two-decimal one to +1.25, whatever the precision", () => {
  assert.deepEqual([ARM_POINTS_WHOLE, ARM_POINTS_DECIMAL], [2.5, 1.25]);
  const whole = runCapOnly({ seed: 2, calls: 1500 }, ARM_POINTS_WHOLE);
  assert.deepEqual([whole.stop, whole.reached, whole.reason, whole.capOnly], [true, false, `+${ARM_POINTS_WHOLE} pp cap reached`, true]);
  assert.ok(whole.usedPp >= ARM_POINTS_WHOLE && whole.usedPp <= ARM_POINTS_WHOLE + CAP_SLACK_PP + 1e-9, String(whole.usedPp));
  // three whole ticks: the joint fit's fewest crossings per run (token-weights.mjs MIN_STEPS)
  assert.ok(whole.usedPp >= MIN_STEPS, String(whole.usedPp));
  const windows = { monthly: { beta: 0.24, start: 3, q: 0.01, capacity: 100, unit: "%" }, "5h": { beta: 0.01, start: 1, q: 0.01, capacity: 100, unit: "%" } };
  const dec = runCapOnly({ seed: 3, adapter: "bailian", windows, calls: 3000 }, ARM_POINTS_DECIMAL);
  assert.deepEqual([dec.stop, dec.reached, dec.reason], [true, false, `+${ARM_POINTS_DECIMAL} pp cap reached`]);
  assert.ok(dec.usedPp >= ARM_POINTS_DECIMAL && dec.usedPp <= ARM_POINTS_DECIMAL + CAP_SLACK_PP + 1e-9, String(dec.usedPp));
});

/** A token-weight arm stopping on the 5-hour window with the plan-window guard: refit after every reading. */
function runFiner(simOpts, { maxPct = ARM_POINTS_5H, guardPct = ARM_POINTS_WHOLE } = {}) {
  const { run } = simulateRun(simOpts);
  const fromIdx = run.readings.findIndex((r) => r.phase === "before-1");
  for (let i = fromIdx + 1; i < run.readings.length; i++) {
    const r = run.readings[i];
    if (r.phase !== "run") continue;
    const sub = { ...run, readings: run.readings.slice(0, i + 1), calls: run.calls.slice(0, r.afterCall) };
    const st = apiStop({ run: sub, primary: run.primary, fromIdx, precision: 0.9, maxPct, capOnly: true, stopWindow: "5h", guardPct });
    if (st.stop) return st;
  }
  return { stop: false };
}

test("token-weight arms on a provider with a 5-hour window: +8 points of 5h, the plan window a guard at +2.5", () => {
  // 5h moves 5× the weekly window (plan pp per 5h pp 0.2): 8 points of 5h ≈ 1.6 weekly points
  const fast = runFiner({ seed: 4, calls: 400, windows: { weekly: { beta: 0.25, start: 20.3, q: 1, capacity: 100, unit: "%" }, "5h": { beta: 0.05, start: 3.2, q: 1, capacity: 100, unit: "%" } } });
  assert.deepEqual([fast.stop, fast.reached, fast.reason, fast.window, fast.planWindow, fast.capOnly], [true, false, `+${ARM_POINTS_5H} pp cap reached`, "5h", "weekly", true]);
  assert.ok(fast.usedPp >= ARM_POINTS_5H && fast.usedPp <= ARM_POINTS_5H + CAP_SLACK_PP + 1e-9, String(fast.usedPp));
  assert.ok(fast.planUsedPp < ARM_POINTS_WHOLE, String(fast.planUsedPp));
  assert.deepEqual(fast.fine.map((x) => x.window), ["weekly"]);
  // 5h barely finer (0.8): the guard stops the arm at +2.5 weekly points, before 8 points of 5h
  const slow = runFiner({ seed: 5, calls: 400, windows: { weekly: { beta: 0.25, start: 20.3, q: 1, capacity: 100, unit: "%" }, "5h": { beta: 0.2, start: 3.2, q: 1, capacity: 100, unit: "%" } } });
  assert.deepEqual([slow.stop, slow.reason, slow.window], [true, `+${ARM_POINTS_WHOLE} pp of weekly reached`, "5h"]);
  assert.ok(slow.planUsedPp >= ARM_POINTS_WHOLE && slow.planUsedPp < ARM_POINTS_WHOLE + 1 + 1e-9 && slow.usedPp < ARM_POINTS_5H, `${slow.planUsedPp} ${slow.usedPp}`);
});

test("armBudget and finerWindow: 5h (or session) where the meter reads one, else the plan window; windowRatio from a fit, the meter's sizes or the stated $", () => {
  const glm = adapterFor("glm");
  const pct = (used) => ({ used, capacity: 100, unit: "%" });
  assert.equal(finerWindow(glm, { weekly: pct(20), daily: pct(3), "5h": pct(4) }, "weekly"), "5h");
  assert.equal(finerWindow(glm, { weekly: pct(20), daily: pct(3) }, "weekly"), null);
  assert.equal(finerWindow(adapterFor("ollama"), { monthly: { used: 3, capacity: 20, unit: "USD credits" }, session: pct(5) }, "monthly"), "session");
  assert.equal(finerWindow(adapterFor("mimo"), { monthly: { used: 3, capacity: 100, unit: "credits" } }, "monthly"), null);
  assert.deepEqual(armBudget({ finer: "5h", window: "weekly", ratio: 0.2 }), { stopWindow: "5h", maxPct: ARM_POINTS_5H, guardPct: ARM_POINTS_WHOLE, planPp: 1.6 });
  assert.deepEqual(armBudget({ finer: "5h", window: "weekly", decimal: true }), { stopWindow: "5h", maxPct: ARM_POINTS_5H, guardPct: ARM_POINTS_DECIMAL, planPp: null });
  assert.deepEqual(armBudget({ finer: null, window: "weekly" }), { stopWindow: null, maxPct: ARM_POINTS_WHOLE, guardPct: null, planPp: ARM_POINTS_WHOLE });
  assert.deepEqual(armBudget({ finer: null, window: "weekly", decimal: true }), { stopWindow: null, maxPct: ARM_POINTS_DECIMAL, guardPct: null, planPp: ARM_POINTS_DECIMAL });
  // monthly plan window: 0.625% of a month; decimal 0.625 points
  assert.deepEqual(armBudget({ finer: null, window: "monthly", decimal: true }), { stopWindow: null, maxPct: 0.625, guardPct: null, planPp: 0.625 });
  assert.deepEqual(armBudget({ finer: "5h", window: "monthly", decimal: true }), { stopWindow: "5h", maxPct: ARM_POINTS_5H, guardPct: 0.625, planPp: null });
  // whole-% monthly, no finer window: the opt-in set on three ticks
  assert.deepEqual(armBudget({ finer: null, window: "monthly" }), { stopWindow: null, maxPct: ARM_POINTS_WHOLE, guardPct: null, planPp: ARM_POINTS_WHOLE });
  // whole-% monthly with a 5h window, ratio unknown: 8 points of 5h, the first monthly tick a guard
  assert.deepEqual(armBudget({ finer: "5h", window: "monthly" }), { stopWindow: "5h", maxPct: ARM_POINTS_5H, guardPct: 1, planPp: null });
  // OpenCode Go (5h = 20% of monthly): 0.625 ÷ 0.2 = 3.1 points of 5h, floored at 4; the guard 4 × 0.2
  for (const decimal of [false, true]) assert.deepEqual(armBudget({ finer: "5h", window: "monthly", decimal, ratio: 0.2 }), { stopWindow: "5h", maxPct: 4, guardPct: 0.8, planPp: 0.8 });
  // --max-pct replaces the 5h points
  assert.equal(armBudget({ finer: "5h", window: "weekly", ratio: 0.2, maxOpt: 5 }).maxPct, 5);
  // the fit first, then the meter's own sizes (MiniMax counts), then the plan's stated $ (OpenCode Go 5h = 20% of monthly)
  const fit = { tag: "m1", windows: { weekly: { poolUsd: { est: 50 } }, "5h": { poolUsd: { est: 6 } } } };
  assert.deepEqual(windowRatio({ adapter: glm, primary: "weekly", finer: "5h", results: [fit] }), { ratio: 0.12, source: "fit m1" });
  assert.equal(windowRatio({ adapter: glm, primary: "weekly", finer: "5h" }), null);
  const mm = windowRatio({ adapter: adapterFor("minimax"), primary: "weekly", finer: "5h", windows: { weekly: { used: 10, capacity: 15000, unit: "count" }, "5h": { used: 1, capacity: 1500, unit: "count" } } });
  assert.equal(mm.ratio, 0.1);
  const oc = windowRatio({ adapter: adapterFor("opencode"), plan: "OpenCode Go", model: "glm-5.3", primary: "monthly", finer: "5h" });
  assert.ok(Math.abs(oc.ratio - 0.2) < 1e-9, JSON.stringify(oc));
});

test("Full on every API-plan provider: at most twice a Standard run as a share of the plan's month, worst case with cycle slack (from the constants and the adapter windows)", () => {
  const rows = [];
  for (const ad of Object.values(ADAPTERS)) {
    // weight arms need an automatic meter; the standard run alone on a manual one
    if (!ad.meter.modes.includes("auto")) continue;
    const primary = ad.meter.primary;
    const listed = Object.keys(ad.meter.windows).filter((w) => w !== primary && !windowDef(ad, w).monthFactor);
    // the largest stated plan points per finer point over the adapter's plans and models (null when none is stated)
    let ratio = null;
    for (const p of ad.planTable || []) for (const m of ad.models || []) for (const w of listed) {
      const r = windowRatio({ adapter: ad, plan: p.plan, model: m, primary, finer: w })?.ratio;
      if (r != null) ratio = Math.max(ratio ?? 0, r);
    }
    // a % plan window may read whole or decimal; a counted one (credits, tokens, counts) is decimal
    const decimals = windowDef(ad, primary).unit === "%" ? [false, true] : [true];
    // the meter may leave the finer window out of a reading: the arms then stop on the plan window
    const finers = listed.length ? [true, false] : [false];
    let worst = 0;
    for (const decimal of decimals)
      for (const finer of finers) {
        const w = fullWorstPp({ window: primary, decimal, finer, ratio: finer ? ratio : null, arms: Object.fromEntries(["cache", "input", "output", "reasoning"].map((a) => [a, API_ARM_CYCLE[a]])) });
        // a whole-% monthly window with no finer one: the weight set is opt-in, outside Full
        assert.equal(w.optIn, primary.startsWith("monthly") && !decimal && !finer, `${ad.id} ${JSON.stringify(w)}`);
        assert.ok(w.full <= 2 * w.standard + 1e-9, `${ad.id} decimal ${decimal} finer ${finer}: Full ${w.full}% of a month, Standard ${w.standard}%`);
        worst = Math.max(worst, w.full);
      }
    rows.push([ad.id, worst]);
    // the largest Standard run: a whole-% monthly window, 4 + 1 points = 5% of a month
    assert.ok(worst <= 10 + 1e-9, `${ad.id}: Full worst case ${worst}% of the plan's month`);
  }
  // providers with an automatic meter: GLM, MiniMax, Bailian, DeepRelay, Ollama, MiMo, OpenCode Go
  assert.deepEqual(rows.map((r) => r[0]), ["glm", "minimax", "bailian", "deeprelay", "ollama", "mimo", "opencode"]);
  // nominal (caps, no slack): the weight set costs one Standard run, 2.5% of a month, on weekly and decimal monthly windows
  assert.equal(ARMS_PER_SET * ARM_MONTH_SHARE_PCT, BUDGET_MONTH_SHARE_PCT);
  assert.equal(capFor({ window: "weekly" }) + ARMS_PER_SET * ARM_POINTS_WHOLE, 20);
  assert.equal(capFor({ window: "weekly", decimalKnown: true }) + ARMS_PER_SET * ARM_POINTS_DECIMAL, 15);
  assert.equal(capFor({ window: "monthly", decimalKnown: true }) + ARMS_PER_SET * 0.625, 5);
});
