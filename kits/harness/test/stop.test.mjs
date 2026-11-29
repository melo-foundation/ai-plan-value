// node --test kits/harness/test/*.test.mjs
// The stopping rule (kits/lib/cycles.mjs): tick-aligned whole cycles. The measurement starts at
// the first plan-window tick; a precision stop comes only at the first tick after a cycle
// completes, over 2+ whole cycles, with the between-cycle spread in the interval; the +max-pct cap
// finishes a cycle that ends within +1 pp, else stops at once. Simulated meters at whole %,
// decimal and very coarse resolutions, the finer window and the flag in the result. The run loop
// under the rule: run.test.mjs.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { RF, fitReadings } from "../scripts/lib/fit.mjs";
import { analyse } from "../scripts/lib/analyse.mjs";
import { spawnSync } from "node:child_process";
import { ARM_MONTH_SHARE_PCT, ARM_POINTS_DECIMAL, ARM_POINTS_WHOLE, BUDGET_MONTH_SHARE_PCT, DAILY_MAX_PCT, DEFAULT_CEILING_PCT, DEFAULT_PRECISION, MIN_CAP_TICKS, MIN_STOP_STEPS, armPlanPoints, capFor, capText, lowPrecisionDetail, manualEvery, monthSharePct, ruleRecord, updateRule, usedPp } from "../../lib/stop.mjs";
import { CAP_SLACK_PP, MIN_PRECISION_CYCLES, cycleDecide, stopCheck } from "../../lib/cycles.mjs";
import { ADAPTERS } from "../scripts/adapters/index.mjs";
import { SCRIPT } from "./helpers.mjs";
import { FEE, PRICE, simulateManifest } from "./sim.mjs";

/**
 * Feed readings to stopCheck one at a time, as the run loop does. res: meter resolution in pp;
 * every: tasks between readings; ppPerTask: mean meter points per task (β = 1 $/pp).
 * fineRes / fineScale: a second, finer window that moves fineScale × as fast.
 * meterWeight(n): meter $ per API $ of task n (default 1); noise: SD of a per-task multiplicative
 * meter error; cycleLength: tasks per workload cycle.
 */
function runRule({ res, every = 1, ppPerTask, seed = 1, precision = DEFAULT_PRECISION, maxPct = null, fineRes = null, fineScale = 10, meterWeight = () => 1, noise = 0, cycleLength = 20, maxTasks = 400 }) {
  const rnd = RF.mulberry32(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd());
  let U = 12.37 + rnd() * 0.9;
  let F = 3.1;
  let usd = 0;
  let t = Date.parse("2026-11-28T09:00:00Z");
  const q = (x, r) => Math.floor(x / r + 1e-9) * r;
  const reading = (n) => ({ ts: new Date(t).toISOString(), pct: q(U, res), tasksDone: n, resetsAt: null, ...(fineRes ? { fine: { pct: q(F, fineRes), resetsAt: null } } : {}) });
  const readings = [reading(0)];
  const cum = [0];
  for (let n = 1; n <= maxTasks; n++) {
    const c = ppPerTask * (0.4 + 1.2 * rnd());
    usd += c;
    U += c * meterWeight(n) * (noise ? Math.max(0.05, 1 + noise * gauss()) : 1);
    F += c * fineScale;
    cum.push(usd);
    t += 240000;
    if (n % every) continue;
    readings.push(reading(n));
    const st = stopCheck({ readings, cum, fit: fitReadings, precision, maxPct, window: "weekly", fineWindow: fineRes ? "5h" : null, cycleLength });
    if (st.stop) {
      const last = readings[readings.length - 1];
      const prev = readings[readings.length - 2];
      return { ...st, tasks: n, readings: readings.length, atTick: last.pct > prev.pct, est: st.estimate?.usdPerPp.est ?? null };
    }
  }
  return { stop: false, tasks: maxTasks };
}

test("defaults: ±10%, the weekly cap 10 pp with +1 pp to finish a cycle, 2 whole cycles for a precision stop", () => {
  assert.equal(DEFAULT_PRECISION, 0.1);
  assert.equal(capFor({ window: "weekly" }), 10);
  assert.equal(CAP_SLACK_PP, 1);
  assert.equal(MIN_PRECISION_CYCLES, 2);
  assert.equal(MIN_STOP_STEPS, 3);
  assert.equal(DEFAULT_CEILING_PCT, 85);
  assert.equal(usedPp([{ pct: 10 }, { pct: 12 }, { pct: 1 }, { pct: 2.5 }]), 3.5, "a fall (reset) is skipped");
  // a reading below the previous one inside the same resets_at is stale: dropped, not a reset
  assert.equal(usedPp([{ pct: 10, resetsAt: 1e9 }, { pct: 12, resetsAt: 1e9 }, { pct: 11, resetsAt: 1e9 }, { pct: 13, resetsAt: 1e9 }]), 3);
  assert.equal(usedPp([{ pct: 10, resetsAt: 1e9 }, { pct: 12, resetsAt: 1e9 }, { pct: 1, resetsAt: 2e9 }, { pct: 3, resetsAt: 2e9 }]), 4, "resets_at moved: a reset");
});

test("decimal meter, 20-task cycles: stops at ±10% over 2+ whole cycles after the first tick, well inside the cap", () => {
  for (let seed = 1; seed <= 6; seed++) {
    const st = runRule({ res: 1e-6, ppPerTask: 0.02, seed });
    assert.equal(st.reached, true, JSON.stringify(st));
    assert.equal(st.reason, "precision reached");
    assert.ok(st.halfWidth <= 0.1, JSON.stringify(st));
    assert.ok(st.estimate.cycles >= MIN_PRECISION_CYCLES && st.estimate.perCycle.length >= MIN_PRECISION_CYCLES, JSON.stringify(st.estimate));
    assert.ok(st.tasks >= st.cycle.startDone + 2 * 20, `stopped after ${st.tasks} tasks`);
    assert.ok(st.usedPp < 5, `used ${st.usedPp} pp`);
    assert.ok(st.estimate.usdPerPp.relSeBetween != null, "the interval carries the between-cycle spread");
    assert.ok(Math.abs(st.est - 1) < 0.05, String(st.est));
  }
});

test("no precision stop before 2 whole cycles, even when one cycle's interval is tight", () => {
  // a loose target: one cycle would pass it, the rule still waits for the second
  const st = runRule({ res: 1e-6, ppPerTask: 0.02, precision: 0.5 });
  assert.equal(st.reached, true);
  assert.ok(st.estimate.cycles >= 2 && st.tasks >= st.cycle.startDone + 40, JSON.stringify({ tasks: st.tasks, cycle: st.cycle }));
});

test("cycle of 1 task (arm B): stops after 2+ tasks past the first tick at ±10%", () => {
  for (let seed = 1; seed <= 4; seed++) {
    const st = runRule({ res: 1e-6, ppPerTask: 0.05, seed, cycleLength: 1 });
    assert.equal(st.reached, true, JSON.stringify(st));
    assert.equal(st.cycle.length, 1);
    assert.ok(st.estimate.cycles >= 2);
  }
});

test("a whole-% meter stops only at a tick", () => {
  for (let seed = 1; seed <= 6; seed++) {
    const st = runRule({ res: 1, ppPerTask: 0.03, seed, cycleLength: 4, precision: 0.5, maxPct: 30 });
    assert.equal(st.stop, true, JSON.stringify(st));
    if (st.reached) assert.equal(st.atTick, true, `seed ${seed}: a precision stop off a tick`);
  }
});

test("whole-% meter, a 20-task cycle larger than the cap: the cap, no complete cycle, no estimate", () => {
  for (let seed = 1; seed <= 4; seed++) {
    const st = runRule({ res: 1, ppPerTask: 0.5, seed, maxPct: 5 });
    assert.deepEqual([st.stop, st.reached, st.reason], [true, false, "+5 pp cap reached"], JSON.stringify(st));
    assert.equal(st.estimate, null);
    assert.ok(st.usedPp >= 5 && st.usedPp < 5 + CAP_SLACK_PP + 1, String(st.usedPp));
  }
});

test("very coarse meter (5 pp steps): cap, not reached", () => {
  for (let seed = 1; seed <= 4; seed++) {
    const st = runRule({ res: 5, every: 5, ppPerTask: 0.2, seed });
    assert.equal(st.reached, false, JSON.stringify(st));
    assert.match(st.reason, /cap/);
  }
});

test("cap: a cycle that ends within +1 pp is finished; otherwise the run stops at once on the last whole-cycle estimate", () => {
  // cycle of 4 tasks; usd = tasks; the first tick at task 1 starts the measurement
  const P = (done, pct) => ({ ts: done, pct, usd: done, done, resetsAt: null });
  const base = [P(0, 10), P(1, 11), P(2, 11), P(3, 12), P(4, 13), P(5, 14)];
  const cand = cycleDecide({ points: base, cycleLength: 4, maxPct: 5, precision: 0.1 });
  assert.equal(cand.stop, false, "1 cycle at +4 pp: no stop yet");
  assert.equal(cand.estimate.cycles, 1);
  // fast meter: +5 pp at task 6 with 3 tasks left at 0.8 pp each → past +6: stop now, last estimate
  const fast = cycleDecide({ points: [...base, P(6, 15)], cycleLength: 4, maxPct: 5 });
  assert.deepEqual([fast.stop, fast.reached, fast.reason], [true, false, "+5 pp cap reached"]);
  assert.equal(fast.estimate.cycles, 1);
  assert.deepEqual(fast.estimate.to, { done: 5, pct: 14 });
  // slow tail: +5 pp at task 8 with 1 task left: finish the cycle, wait for its tick
  const slow = [...base, P(6, 14), P(7, 14), P(8, 15)];
  const a = cycleDecide({ points: slow, cycleLength: 4, maxPct: 5 });
  assert.deepEqual([a.stop, a.finishing], [false, true], JSON.stringify(a));
  const b = cycleDecide({ points: [...slow, P(9, 15)], cycleLength: 4, maxPct: 5 });
  assert.deepEqual([b.stop, b.finishing], [false, true], "cycle 2 done at task 9: wait for its tick inside the slack");
  const c = cycleDecide({ points: [...slow, P(9, 15), P(10, 16)], cycleLength: 4, maxPct: 5 });
  assert.deepEqual([c.stop, c.reason], [true, "+5 pp cap reached"]);
  assert.equal(c.estimate.cycles, 2);
  assert.deepEqual(c.estimate.to, { done: 10, pct: 16 });
  assert.ok(c.usedPp <= 5 + CAP_SLACK_PP);
});

test("--max-pct and --precision move the stop", () => {
  const capped = runRule({ res: 1, every: 5, ppPerTask: 0.5, maxPct: 2 });
  assert.equal(capped.reached, false);
  assert.ok(capped.usedPp >= 2 && capped.usedPp < 5, String(capped.usedPp));
  const loose = runRule({ res: 1e-6, every: 4, ppPerTask: 0.02, precision: 0.3, noise: 0.1, maxTasks: 300 });
  const tight = runRule({ res: 1e-6, every: 4, ppPerTask: 0.02, precision: 0.06, noise: 0.1, maxTasks: 300 });
  assert.equal(loose.reached, true, JSON.stringify(loose));
  assert.equal(tight.reached, true, JSON.stringify(tight));
  assert.ok(tight.tasks > loose.tasks, `${tight.tasks} vs ${loose.tasks}`);
});

test("finer window: a decimal 5-hour meter is reported but never stops the run", () => {
  const plain = runRule({ res: 1, ppPerTask: 0.5 });
  const fine = runRule({ res: 1, ppPerTask: 0.5, fineRes: 0.01, fineScale: 5 });
  // the same plan-window readings give the same stop, with or without the 5h meter
  assert.deepEqual([fine.reached, fine.reason, fine.tasks, fine.window], [plain.reached, plain.reason, plain.tasks, "weekly"]);
  assert.equal(fine.reached, false, "the whole-% weekly meter hits the cap");
  const fh = fine.fine.find((x) => x.window === "5h");
  assert.ok(fh.halfWidth <= 0.1 && fh.steps >= 3, JSON.stringify(fh));
  const decimal = runRule({ res: 1e-6, ppPerTask: 0.02, fineRes: 0.01, fineScale: 0 });
  assert.equal(decimal.reached, true);
  assert.equal(decimal.window, "weekly");
});

test("cycling task mix with 25% per-task meter noise on a whole-% meter: the whole-cycle interval covers the cycle's $/pp", () => {
  // tasks 1–5 of every 20 charge the meter 1.3× their API $, the rest 0.9×: the cycle's $/pp is
  // 1 ÷ the cycle's mean weight
  const meterWeight = (n) => ((n - 1) % 20 < 5 ? 1.3 : 0.9);
  const truth = 1 / ((5 * 1.3 + 15 * 0.9) / 20);
  let cover = 0;
  let runs = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const st = runRule({ res: 1, ppPerTask: 0.1, seed, meterWeight, noise: 0.25, maxPct: 20, maxTasks: 600 });
    assert.equal(st.stop, true);
    assert.ok(st.estimate && st.estimate.cycles >= 1, JSON.stringify(st));
    if (st.reached) assert.ok(st.estimate.cycles >= 2 && st.atTick);
    runs++;
    const ci = st.estimate.usdPerPp.ci95;
    if (ci && ci[0] <= truth && truth <= ci[1]) cover++;
  }
  assert.ok(cover / runs >= 0.85, `coverage ${cover}/${runs}`);
});

test("analyse: stopRule not reached → low_precision with the interval; reached → no flag; result.cycles present", () => {
  const { manifest } = simulateManifest({ mode: "manual", every: 5, tasks: 30 });
  const rule = { precision: 0.1, maxPct: 5, minSteps: 3, window: "weekly", fineWindow: null, steps: 4, usedPp: 5 };
  const low = analyse({ manifest: { ...manifest, stopRule: { ...rule, reached: false, halfWidth: 0.234, stopWindow: "weekly" } }, price: PRICE, fee: FEE });
  const f = low.flags.find((x) => x.code === "low_precision");
  assert.ok(f, JSON.stringify(low.flags));
  assert.equal(f.severity, "warning");
  assert.match(f.detail, /±23\.4%.*weekly.*target ±10%/);
  assert.equal(low.precision.reached, false);
  assert.equal(low.precision.halfWidthAtStop, 0.234);
  const ok = analyse({ manifest: { ...manifest, stopRule: { ...rule, reached: true, halfWidth: 0.08, stopWindow: "weekly" } }, price: PRICE, fee: FEE });
  assert.ok(!ok.flags.some((x) => x.code === "low_precision"));
  assert.equal(ok.precision.reached, true);
  const none = analyse({ manifest: { ...manifest, stopRule: { ...rule, reached: false, halfWidth: null, stopWindow: "weekly" } }, price: PRICE, fee: FEE });
  assert.match(none.flags.find((x) => x.code === "low_precision").detail, /not reached/);
  // runs from before the rule carry no stopRule: no flag, precision null
  const old = analyse({ manifest, price: PRICE, fee: FEE });
  assert.ok(!old.flags.some((x) => x.code === "low_precision"));
  assert.equal(old.precision, null);
  assert.equal(lowPrecisionDetail({ reached: true }), null);
  // the whole-cycle estimate: an 80-task run, 20-task cycles
  const { manifest: m80 } = simulateManifest({ tasks: 80 });
  const r = analyse({ manifest: { ...m80, stopRule: { ...rule, cycleLength: 20, reached: true, halfWidth: 0.05, stopWindow: "weekly" } }, price: PRICE, fee: FEE });
  assert.ok(r.cycles, "result.cycles");
  assert.equal(r.cycles.cycleLength, 20);
  if (r.cycles.usable) {
    assert.ok(r.cycles.cycles >= 1 && r.cycles.usdPerPp.est > 0, JSON.stringify(r.cycles));
    assert.ok(r.cycles.multiple?.est > 0);
  } else assert.match(r.cycles.reason, /tick|cycle/);
});

test("manual readings: after every task on whole-% or unknown meters, --every overrides, decimals keep the adapter's pacing", () => {
  assert.equal(manualEvery({}), 1);
  assert.equal(manualEvery({ resolution: 1 }), 1);
  assert.equal(manualEvery({ resolution: 0.1, fine: 5 }), 5);
  assert.equal(manualEvery({ every: 3, resolution: 1 }), 3);
  for (const ad of Object.values(ADAPTERS)) {
    const want = ad.meter.manual.resolution != null && ad.meter.manual.resolution < 1 ? ad.pacing.every : 1;
    assert.equal(manualEvery({ resolution: ad.meter.manual.resolution ?? null, fine: ad.pacing.every }), want, ad.id);
  }
  const dry = (args) => spawnSync(process.execPath, [SCRIPT, "run", ...args, "--dry-run"], { encoding: "utf8" });
  const grok = dry(["--harness", "grok", "--plan", "SuperGrok"]);
  assert.equal(grok.status, 0, grok.stderr);
  assert.match(grok.stdout, /pacing +reading after every task/);
  assert.match(grok.stdout, /±10% over whole 20-task cycles \(2\+\), at a meter tick, or \+10 pp of the weekly meter/);
  assert.match(dry(["--harness", "grok", "--plan", "SuperGrok", "--every", "4"]).stdout, /pacing +reading every 4 tasks/);
  assert.match(dry(["--harness", "cursor", "--plan", "Cursor Pro", "--included-usd", "20"]).stdout, /pacing +reading every 5 tasks/);
});

test("capFor: 2.5% of a month in the stop window's points, the 3-tick floor on whole-% meters, 30 points of a day, --max-pct first", () => {
  assert.deepEqual([BUDGET_MONTH_SHARE_PCT, MIN_CAP_TICKS, DAILY_MAX_PCT, ARM_MONTH_SHARE_PCT], [2.5, 3, 30, 0.625]);
  const at = (window, o = {}) => capFor({ window, ...o });
  // weekly (× 4 a month): 10 points, whole-% or decimal
  assert.deepEqual([at("weekly"), at("weekly", { decimalKnown: true }), at("weekly", { values: [12.5] }), at("7d"), at("weekly-input", { values: [3] })], [10, 10, 10, 10, 10]);
  // monthly: 2.5 points on a decimal meter; a whole-% one shows 2 ticks in 2.5 points, so the floor, 3 + 1
  assert.deepEqual([at("monthly", { decimalKnown: true }), at("monthly", { values: [12, 12.25] }), at("30d", { decimalKnown: true })], [2.5, 2.5, 2.5]);
  assert.deepEqual([at("monthly"), at("monthly", { values: [12, 13] }), at("monthly-input", { values: [40] })], [4, 4, 4]);
  // daily (× 28 a month): 70 points of a day, held to 30
  assert.deepEqual([at("daily"), at("daily", { decimalKnown: true })], [30, 30]);
  // no month conversion: 10 points of that window
  assert.deepEqual([at("5h"), at("session"), at(null), at("whatever")], [10, 10, 10, 10]);
  // decimalKnown wins over whole readings; no readings and no stated resolution: whole-%
  assert.equal(at("monthly", { decimalKnown: true, values: [12, 13] }), 2.5);
  assert.equal(capFor({ option: 3, window: "monthly" }), 3);
  assert.deepEqual([capText(null, "weekly"), capText(null, "monthly"), capText(null, "daily"), capText(7, "weekly")], ["+10 pp", "+4 pp (+2.5 on a decimal meter)", "+30 pp", "+7 pp"]);
});

test("armPlanPoints: 0.625% of a month per weight arm; whole-% monthly has no plan-window guard of its own", () => {
  assert.deepEqual([armPlanPoints({ window: "weekly" }), armPlanPoints({ window: "weekly", decimal: true })], [2.5, 1.25]);
  assert.deepEqual([armPlanPoints({ window: "monthly", decimal: true }), armPlanPoints({ window: "monthly" })], [0.625, null]);
  assert.deepEqual([armPlanPoints({ window: "5h" }), armPlanPoints({ window: null, decimal: true })], [ARM_POINTS_WHOLE, ARM_POINTS_DECIMAL]);
});

test("ruleRecord and updateRule: the cap's basis and the points used as a share of the plan's month", () => {
  const weekly = ruleRecord({ precision: 0.1, maxPct: 10, window: "weekly", cycleLength: 20 });
  assert.deepEqual([weekly.capBasis, weekly.usedMonthSharePct], [{ monthSharePct: 2.5, perMonth: 4, floorTicks: 3 }, 0]);
  updateRule(weekly, { reached: false, halfWidth: 0.2, steps: 9, usedPp: 9, window: "weekly" });
  assert.equal(weekly.usedMonthSharePct, 2.25);
  const monthly = ruleRecord({ precision: 0.1, maxPct: 4, window: "monthly" });
  updateRule(monthly, { reached: true, halfWidth: 0.08, steps: 4, usedPp: 4, window: "monthly" });
  assert.deepEqual([monthly.capBasis.perMonth, monthly.usedMonthSharePct], [1, 4]);
  const daily = ruleRecord({ precision: 0.1, maxPct: 30, window: "daily" });
  updateRule(daily, { reached: false, halfWidth: null, steps: 0, usedPp: 14, window: "daily" });
  assert.equal(daily.usedMonthSharePct, 0.5);
  // a window with no month conversion (a weight arm's 5h window): no share
  const arm = ruleRecord({ precision: 0.1, maxPct: 8, window: "5h", capOnly: true });
  updateRule(arm, { reached: false, halfWidth: null, steps: 8, usedPp: 8, window: "5h" });
  assert.deepEqual([arm.capBasis.perMonth, arm.usedMonthSharePct], [null, null]);
  assert.deepEqual([monthSharePct(10, "weekly"), monthSharePct(1, "5h"), monthSharePct(null, "weekly")], [2.5, null, null]);
});

test("the stop rule on the window's default cap: weekly 10 pp; whole-% monthly 4 pp (3-tick floor); decimal monthly 2.5 pp", () => {
  const P = (done, pct) => ({ pct, usd: done, done });
  const pts = (n, step) => Array.from({ length: n + 1 }, (_, i) => P(i, Math.round(i * step * 100) / 100));
  // 1 point a task, precision out of reach: the cap decides
  const wk = cycleDecide({ points: pts(12, 1), cycleLength: 1, precision: 1e-6, window: "weekly" });
  assert.deepEqual([wk.maxPct, wk.stop, wk.reason], [10, true, "+10 pp cap reached"]);
  const mw = cycleDecide({ points: pts(6, 1), cycleLength: 1, precision: 1e-6, window: "monthly" });
  assert.deepEqual([mw.maxPct, mw.stop, mw.reason], [4, true, "+4 pp cap reached"]);
  const md = cycleDecide({ points: pts(6, 0.55), cycleLength: 1, precision: 1e-6, window: "monthly" });
  assert.deepEqual([md.maxPct, md.stop, md.reason], [2.5, true, "+2.5 pp cap reached"]);
  const dy = cycleDecide({ points: pts(40, 1), cycleLength: 1, precision: 1e-6, window: "daily" });
  assert.deepEqual([dy.maxPct, dy.stop], [30, true]);
});
