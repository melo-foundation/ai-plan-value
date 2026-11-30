// node --test kits/codex/test/*.test.mjs
// The shared stopping rule (tick-aligned whole cycles, kits/lib/cycles.mjs) on simulated Codex
// meters: Plus (5h + weekly; only weekly decides, 5h is reported) and Pro (weekly only), refitted at
// every weekly tick as the run can stop only there; the cap with its +1 pp finishing slack; the
// whole-cycle interval under a cycling mix with call-level meter noise. The run loop itself:
// plans.test.mjs, models.test.mjs, weights.test.mjs.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import * as RF from "../scripts/rollout-fit.mjs";
import { codexStop, runCycles, WEEKLY_CAP } from "../scripts/codex-quota.mjs";
import { simulateRun, PRICES } from "./sim.mjs";
import { ARM_POINTS_5H, ARM_POINTS_WEEKLY, lowPrecisionDetail, lowPrecisionReason, ruleRecord, weightsPrecision } from "../../lib/stop.mjs";
import { CAP_SLACK_PP, MIN_PRECISION_CYCLES, cycleDecide } from "../../lib/cycles.mjs";

const within = (x, truth, rel) => Math.abs(x - truth) / truth <= rel;
const covers = (ci, x) => ci[0] <= x && x <= ci[1];

/**
 * Run the rule on a simulated run, call by call; it can stop only at a weekly tick and the cap
 * moves only at one, so the rule is refitted at the calls whose weekly reading changed. cycle:
 * tasks (sessions) per workload cycle, task ends from the sessions; null: every call is a task.
 */
function runRule(simOpts, { precision = 0.1, maxPct = null, cycle = null } = {}) {
  const sim = simulateRun(simOpts);
  const sessions = sim.sessions.map((s) => RF.parseRolloutText(s.text, s.name));
  const calls = sessions.flatMap((s) => s.events.filter((e) => e.kind === "call")).sort((a, b) => a.ts - b.ts);
  const ends = sessions.map((s) => s.events[s.events.length - 1].ts);
  const fromMs = calls[0].ts;
  let lastPct = null;
  for (let n = 1; n <= calls.length; n++) {
    const t = calls[n - 1].ts;
    const pct = calls[n - 1].rate?.windows?.weekly?.pct;
    if (pct === lastPct) continue;
    lastPct = pct;
    const upTo = sessions.map((s) => ({ ...s, events: s.events.filter((e) => e.ts <= t) }));
    const st = codexStop({ sessions: upTo, prices: PRICES, model: "gpt-6.2-sol", fromMs, precision, maxPct, cycle: cycle ? { length: cycle, taskEnds: ends.filter((e) => e <= t) } : null });
    if (st.stop) return { ...st, calls: n, pct, sim, sessions, upTo };
  }
  return { stop: false, calls: calls.length, sim };
}

test("Plus, whole-% 5h and weekly meters: stops at a weekly tick at ±10% over whole cycles; the 5h fit is reported, never decides", () => {
  for (let seed = 1; seed <= 3; seed++) {
    const st = runRule({ seed, calls: 600, sessions: 30 });
    assert.equal(st.reached, true, JSON.stringify(st.estimate));
    assert.equal(st.reason, "precision reached");
    assert.equal(st.fineWindow, "5h");
    assert.equal(st.window, "weekly");
    assert.deepEqual(st.fine.map((x) => x.window), ["5h"]);
    assert.ok(st.halfWidth <= 0.1, String(st.halfWidth));
    const e = st.estimate;
    // the window runs from the first weekly tick to the tick the run stopped at
    assert.equal(e.to.pct, st.pct, "stopped at the tick that closed the window");
    assert.ok(e.perCycle.length >= MIN_PRECISION_CYCLES && e.usdPerPp.relSeBetween != null);
    // one-call cycles: the between term and the fit term both hold the meter's rounding; the wider is kept
    const { relSeFit, relSeBetween } = e.usdPerPp;
    assert.ok(Math.abs(e.usdPerPp.relSe - Math.max(relSeFit, relSeBetween)) < 1e-12, JSON.stringify(e.usdPerPp));
    assert.ok(within(e.usdPerPp.est, 0.75, 0.05) && covers(e.usdPerPp.ci95, 0.75), JSON.stringify(e.usdPerPp));
    assert.ok(st.usedPp <= WEEKLY_CAP, `used ${st.usedPp} weekly pp`);
  }
});

test("Pro, weekly window only: the rule runs on weekly readings", () => {
  for (const windows of ["weekly", "weekly-primary"]) {
    const st = runRule({ seed: 11, calls: 600, sessions: 30, planType: "pro", windows, beta: { "5h": 1, weekly: 0.75 } });
    assert.equal(st.fineWindow, null, windows);
    assert.equal(st.window, "weekly", windows);
    assert.equal(st.stop, true, windows);
    if (!st.reached) assert.equal(st.reason, `+${WEEKLY_CAP} pp cap reached`);
    assert.ok(st.usedPp <= WEEKLY_CAP + CAP_SLACK_PP, `used ${st.usedPp}`);
  }
});

test("no precision stop before 2 whole cycles after the first weekly tick, however loose the target", () => {
  for (const seed of [1, 2, 3]) {
    // 5-task cycles of 10 calls ≈ 1.7 weekly pp a cycle
    const st = runRule({ seed, calls: 600, sessions: 60 }, { precision: 0.99, cycle: 5 });
    assert.equal(st.reached, true, JSON.stringify(st.cycle));
    assert.equal(st.estimate.cycles, MIN_PRECISION_CYCLES, `seed ${seed}: the first candidate with 2 cycles stops`);
    assert.ok(st.cycle.done >= 2 * 5, JSON.stringify(st.cycle));
    assert.equal(st.estimate.to.pct, st.pct);
  }
});

test("cap: ±precision out of reach stops at +--max-pct weekly pp (with the finishing slack), not reached; the estimate is the last whole-cycle tick", () => {
  const st = runRule({ seed: 2, calls: 600, sessions: 30 }, { precision: 0.001, maxPct: 4 });
  assert.deepEqual([st.stop, st.reached, st.reason], [true, false, "+4 pp cap reached"]);
  assert.ok(st.usedPp >= 4 && st.usedPp <= 4 + CAP_SLACK_PP, String(st.usedPp));
  assert.ok(st.estimate && st.estimate.to.pct <= st.pct, JSON.stringify(st.estimate?.to));
  assert.ok(st.halfWidth > 0.001);
});

test("low_precision detail: the actual reason; the interval width only when it is wider than the target", () => {
  const rule = (x) => ({ ...ruleRecord({ precision: 0.1, maxPct: 10, window: "weekly", fineWindow: "5h", cycleLength: 20 }), stopWindow: "weekly", ...x });
  // plus-astra62-A2: the +10 pp cap after 1 whole cycle, interval ±2.6% (inside the target)
  const oneCycle = rule({ halfWidth: 0.026404, cycles: 1, estimate: { usdPerPp: 0.3959, ci95: [0.3854, 0.4063], cycles: 1 } });
  assert.equal(lowPrecisionDetail(oneCycle), "1 whole cycle at the stop on the weekly meter; a precision stop needs 2");
  assert.equal(lowPrecisionReason(oneCycle).short, "1 whole cycle at the stop; a precision stop needs 2");
  assert.doesNotMatch(lowPrecisionDetail(oneCycle), /±/);
  assert.equal(lowPrecisionDetail(rule({ halfWidth: 0.05, cycles: 0 })), "0 whole cycles at the stop on the weekly meter; a precision stop needs 2");
  // wider than the target: the width, with or without enough cycles
  const wide = "95% interval ±23.4% of the estimate on the weekly meter at the stop; target ±10%";
  assert.equal(lowPrecisionDetail(rule({ halfWidth: 0.234, cycles: 3, estimate: { cycles: 3 } })), wide);
  assert.equal(lowPrecisionDetail(rule({ halfWidth: 0.234, cycles: 1, estimate: { cycles: 1 } })), wide);
  assert.equal(lowPrecisionReason(rule({ halfWidth: 0.234 })).short, "±23.4% at the stop; target ±10%");
  // no interval (no whole cycle after the first tick)
  assert.equal(lowPrecisionDetail(rule({ halfWidth: null })), "95% interval not reached on the weekly meter at the stop; target ±10%");
  assert.equal(lowPrecisionReason(rule({ halfWidth: null, cycles: 0 })).short, "no 95% interval at the stop; target ±10%");
  // inside the target over enough cycles, stopped off the tick
  assert.match(lowPrecisionDetail(rule({ halfWidth: 0.05, cycles: 2, estimate: { cycles: 2 } })), /^stopped between weekly meter ticks; ±5% at the last whole-cycle tick$/);
  // reached, cap only, absent: no flag
  for (const r of [rule({ reached: true, halfWidth: 0.05 }), rule({ capOnly: true }), null]) assert.equal(lowPrecisionDetail(r), null);
  // the weights fit names the same reason for a fit run that stopped early
  const p = weightsPrecision({ windows: {}, runs: [{ tag: "plus-astra62-A2", arm: "A", role: "fit", stopRule: oneCycle }] });
  assert.equal(p.runs[0].lowPrecision, lowPrecisionDetail(oneCycle));
});

test("--precision moves the stop: a looser target stops sooner", () => {
  const loose = runRule({ seed: 5, calls: 600, sessions: 30 }, { precision: 0.3 });
  const tight = runRule({ seed: 5, calls: 600, sessions: 30 }, { precision: 0.03, maxPct: 20 });
  assert.equal(loose.reached, true);
  assert.ok(tight.calls >= loose.calls, `${tight.calls} vs ${loose.calls}`);
});

/** Plan-window readings after every task: start 10.05 pp, exactly 0.1 pp and $0.1 a task, whole %. */
const linear = (tasks, { start = 10.05 } = {}) => Array.from({ length: tasks + 1 }, (_, n) => ({ ts: n, pct: Math.floor(start + 0.1 * n + 1e-9), usd: 0.1 * n, done: n, resetsAt: 1e9 }));
const decideAt = (n, opts) => cycleDecide({ points: linear(n), precision: 0.0001, ...opts });

test("cycleDecide: measurement starts at the first tick; a candidate is the first tick after a cycle completes; the cap and its +1 pp slack", () => {
  // first tick at task 10 (11%); 20-task cycles end at tasks 30, 50, 70; ticks every 10 tasks
  const c1 = decideAt(30, { cycleLength: 20, maxPct: 10 });
  assert.deepEqual([c1.stop, c1.cycle.startDone, c1.estimate.cycles, c1.estimate.from.pct, c1.estimate.to.pct], [false, 10, 1, 11, 13]);
  assert.ok(Math.abs(c1.estimate.usdPerPp.est - 1) < 1e-9, "whole steps over whole cycles: $2 over 2 pp");
  // +5 pp at task 50 is the tick after cycle 2: stop there with 2 cycles
  const atCap = decideAt(50, { cycleLength: 20, maxPct: 5 });
  assert.deepEqual([atCap.stop, atCap.reached, atCap.reason, atCap.estimate.cycles], [true, false, "+5 pp cap reached", 2]);
  // +4 pp at task 40, cycle 2 ends at task 50 at +5 pp: inside the slack, finish it
  const fin = decideAt(40, { cycleLength: 20, maxPct: 4 });
  assert.deepEqual([fin.stop, fin.finishing], [false, true]);
  const finEnd = decideAt(50, { cycleLength: 20, maxPct: 4 });
  assert.deepEqual([finEnd.stop, finEnd.reason, finEnd.estimate.cycles, finEnd.usedPp], [true, "+4 pp cap reached", 2, 5]);
  // 40-task cycles: at +3 pp (task 30) the first cycle would end at +5 pp, past the slack: stop now, no whole cycle
  const over = decideAt(30, { cycleLength: 40, maxPct: 3 });
  assert.deepEqual([over.stop, over.reached, over.estimate], [true, false, null]);
  // an exact meter reaches any precision, but not before 2 cycles
  assert.equal(cycleDecide({ points: linear(30), cycleLength: 20, precision: 0.5, maxPct: 10 }).stop, false);
  const two = cycleDecide({ points: linear(50), cycleLength: 20, precision: 0.5, maxPct: 10 });
  assert.deepEqual([two.stop, two.reached, two.estimate.cycles], [true, true, 2]);
});

test("whole-cycle interval under a cycling mix with ~25% call-level meter noise on a whole-% meter: covers the workload's $/pp in ≥ 85% of runs", () => {
  // a 5-task cycle: two input-heavy tasks (meter 1.8× per API $), three cache-heavy (1×)
  const CYCLE_MIX = [
    { uncached: [20000, 30000], cached: [1000, 3000], output: [100, 300] },
    { uncached: [20000, 30000], cached: [1000, 3000], output: [100, 300] },
    { uncached: [500, 1500], cached: [40000, 90000], output: [200, 1500] },
    { uncached: [500, 1500], cached: [40000, 90000], output: [200, 1500] },
    { uncached: [500, 1500], cached: [40000, 90000], output: [200, 1500] },
  ];
  const base = { mixCycle: CYCLE_MIX, weight: { uncached: 1.8, cached: 1, output: 1 }, beta: { "5h": 0.4, weekly: 2 } };
  // the workload's $/pp: a long noiseless run of the same cycle
  const truth = simulateRun({ ...base, seed: 99, calls: 6000, sessions: 600 }).truth.apiUsdPerPp.weekly;
  let hit = 0;
  const N = 14;
  for (let seed = 1; seed <= N; seed++) {
    const st = runRule({ ...base, seed, calls: 800, sessions: 80, noise: 0.25, start: { "5h": 0.3, weekly: 19 + ((seed * 0.37) % 1) } }, { cycle: 5 });
    assert.equal(st.stop, true);
    const e = st.estimate;
    assert.ok(e && e.cycles >= 1, `seed ${seed}: ${st.reason}`);
    assert.ok(st.usedPp <= WEEKLY_CAP + CAP_SLACK_PP);
    if (e.usdPerPp.ci95 && covers(e.usdPerPp.ci95, truth)) hit++;
  }
  assert.ok(hit >= 0.85 * N, `${hit}/${N}`);
});

test("runCycles: the analysis reports the whole-cycle estimate, and the multiple when the manifest has a fee", () => {
  const sim = simulateRun({ seed: 4, calls: 600, sessions: 60 });
  const sessions = sim.sessions.map((s) => RF.parseRolloutText(s.text, s.name));
  const tasks = sessions.map((s) => ({ startedAt: new Date(s.events[0].ts - 1).toISOString(), endedAt: new Date(s.events[s.events.length - 1].ts).toISOString() })).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const manifest = { arm: "B", plan: { id: "plus", feeUsd: 20 }, tasks };
  const c = runCycles({ sessions, prices: PRICES, model: "gpt-6.2-sol", manifest });
  assert.equal(c.usable, true, c.reason);
  assert.equal(c.window, "weekly");
  assert.equal(c.cycleLength, 1);
  assert.ok(within(c.usdPerPp.est, 0.75, 0.05), String(c.usdPerPp.est));
  assert.ok(Math.abs(c.multiple.est - (100 * c.usdPerPp.est * 4) / 20) < 1e-9);
  assert.ok(covers(c.multiple.ci95, (100 * 0.75 * 4) / 20), JSON.stringify(c.multiple));
  const a = runCycles({ sessions, prices: PRICES, model: "gpt-6.2-sol", manifest: { ...manifest, arm: "A" } });
  assert.equal(a.cycleLength, 20);
  assert.equal(runCycles({ sessions, prices: PRICES, model: "gpt-6.2-sol", manifest: null }), null);
});

/**
 * A weight arm's rule, call by call: cap only on a named window (5h on Plus, weekly on Pro), refitted
 * at the calls whose reading on that window changed.
 */
function runArm(simOpts, { stopWindow, maxPct }) {
  const sim = simulateRun(simOpts);
  const sessions = sim.sessions.map((s) => RF.parseRolloutText(s.text, s.name));
  const calls = sessions.flatMap((s) => s.events.filter((e) => e.kind === "call")).sort((a, b) => a.ts - b.ts);
  const fromMs = calls[0].ts;
  let lastPct = null;
  for (let n = 1; n <= calls.length; n++) {
    const t = calls[n - 1].ts;
    const pct = calls[n - 1].rate?.windows?.[stopWindow]?.pct;
    if (pct === lastPct) continue;
    lastPct = pct;
    const upTo = sessions.map((s) => ({ ...s, events: s.events.filter((e) => e.ts <= t) }));
    const st = codexStop({ sessions: upTo, prices: PRICES, model: "gpt-6.2-sol", fromMs, precision: 0.5, maxPct, stopWindow, capOnly: true });
    if (st.stop) return { ...st, calls: n };
  }
  return { stop: false, calls: calls.length };
}

test("weight arms, cap only: stop at +8 points of the 5h meter on Plus however loose the precision, weekly reported; Pro stops at +3 weekly points", () => {
  for (const seed of [1, 2, 3]) {
    const st = runArm({ seed, calls: 900, sessions: 90, beta: { "5h": 0.11, weekly: 0.7 } }, { stopWindow: "5h", maxPct: ARM_POINTS_5H });
    assert.deepEqual([st.stop, st.reached, st.reason, st.window, st.capOnly, st.fineWindow], [true, false, `+${ARM_POINTS_5H} pp cap reached`, "5h", true, "weekly"], `seed ${seed}`);
    assert.ok(st.usedPp >= ARM_POINTS_5H && st.usedPp <= ARM_POINTS_5H + CAP_SLACK_PP, String(st.usedPp));
    assert.deepEqual(st.fine.map((x) => x.window), ["weekly"]);
  }
  const pro = runArm({ seed: 4, calls: 900, sessions: 90, planType: "pro", windows: "weekly", beta: { "5h": 1, weekly: 0.11 } }, { stopWindow: "weekly", maxPct: ARM_POINTS_WEEKLY });
  assert.deepEqual([pro.stop, pro.reason, pro.window, pro.fineWindow], [true, `+${ARM_POINTS_WEEKLY} pp cap reached`, "weekly", null]);
});

test("cycleDecide capOnly: an exact meter that meets any precision still runs to the cap", () => {
  const free = cycleDecide({ points: linear(50), cycleLength: 20, precision: 0.5, maxPct: 10 });
  assert.equal(free.reason, "precision reached");
  const capped = cycleDecide({ points: linear(50), cycleLength: 20, precision: 0.5, maxPct: 10, capOnly: true });
  assert.deepEqual([capped.stop, capped.capOnly], [false, true]);
  const atCap = cycleDecide({ points: linear(110), cycleLength: 20, precision: 0.5, maxPct: 10, capOnly: true });
  assert.deepEqual([atCap.stop, atCap.reached, atCap.reason], [true, false, "+10 pp cap reached"]);
});

test("weightsPrecision: cap-only arms never block; reached needs 2+ pooled sets with the worst pooled interval within the target", () => {
  const win = (h, sets) => ({ usable: true, sets, weights: { input: { est: 1, fixed: true }, cached: { est: 3, ci95: [3 / Math.exp(h), 3 * Math.exp(h)], identified: true } }, scale: { usdPerUnit: 0.1, ci95: [0.1 / Math.exp(h / 2), 0.1 * Math.exp(h / 2)] } });
  const runs = [{ role: "fit", tag: "c", arm: "cache", stopRule: { capOnly: true, reached: false, stopWindow: "5h" } }];
  const one = weightsPrecision({ windows: {}, runs, pooled: { sets: ["a"], windows: { "5h": win(0.05, 1) } } });
  assert.deepEqual([one.reached, one.sets, one.runs[0].capOnly], [false, 1, true]);
  const two = weightsPrecision({ windows: {}, runs, pooled: { sets: ["a", "b"], windows: { "5h": win(0.05, 2) } } });
  assert.equal(two.reached, true);
  assert.ok(two.pooled["5h"].worst <= 0.1);
  const wide = weightsPrecision({ windows: {}, runs, pooled: { sets: ["a", "b"], windows: { "5h": win(0.3, 2) } } });
  assert.equal(wide.reached, false);
});
