// node --test kits/codex/test/*.test.mjs
// Cases from the 2026-11 audit of the fitter and the stopping rule: interleaved parallel streams
// (stale readings), window epochs, a weekly reset, a meter that weights token kinds unlike API
// prices, a cycling task mix under the whole-cycle stopping rule, coarse calls, a reading lag that varies
// call to call, and coverage of the interval after the stopping rule.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import * as RF from "../scripts/rollout-fit.mjs";
import * as TW from "../../lib/token-weights.mjs";
import { usedPp } from "../../lib/stop.mjs";
import { MIN_PRECISION_CYCLES } from "../../lib/cycles.mjs";
import { codexStop } from "../scripts/codex-quota.mjs";
import { simulateRun, simulateStreams, PRICES } from "./sim.mjs";

const parseSim = (sim) => sim.sessions.map((s) => RF.parseRolloutText(s.text, s.name));
const analyse = (sim) => RF.analyse({ sessions: parseSim(sim), prices: PRICES, expected: { model: "gpt-6.2-sol", effort: "medium" } });
const codes = (r) => r.flags.map((f) => f.code);
const within = (x, truth, rel) => Math.abs(x - truth) / truth <= rel;
const covers = (ci, x) => ci[0] <= x && x <= ci[1];

test("epochsOf: a fall inside one resets_at is stale and dropped; a resets_at move splits", () => {
  const ep = RF.epochsOf([
    { i: 0, r: 20, resetsAt: 1000 },
    { i: 1, r: 21, resetsAt: 1000 },
    { i: 2, r: 20, resetsAt: 1000 }, // stale: another stream's older reading
    { i: 3, r: 22, resetsAt: 1000 },
    { i: 4, r: 0, resetsAt: 900000 }, // reset
    { i: 5, r: 1, resetsAt: 900000 },
  ]);
  assert.deepEqual(ep.map((e) => e.map((x) => x.i)), [[0, 1, 3], [4, 5]]);
  assert.deepEqual(ep.stale.map((x) => x.i), [2]);
  assert.deepEqual(ep.staleFalls, [1]);
  // even a large fall is not a reset while resets_at holds
  assert.equal(RF.epochsOf([{ r: 40, resetsAt: 5 }, { r: 3, resetsAt: 5 }, { r: 41, resetsAt: 5 }]).length, 1);
});

test("epochsOf without resets_at: a small fall that recovers is stale; a large fall is a reset", () => {
  const small = RF.epochsOf([{ r: 10, resetsAt: null }, { r: 11, resetsAt: null }, { r: 10, resetsAt: null }, { r: 12, resetsAt: null }]);
  assert.equal(small.length, 1);
  assert.equal(small.stale.length, 1);
  const large = RF.epochsOf([{ r: 60, resetsAt: null }, { r: 61, resetsAt: null }, { r: 2, resetsAt: null }, { r: 3, resetsAt: null }]);
  assert.equal(large.length, 2);
  assert.equal(large.stale.length, 0);
  // a small fall that stays down is a reset (a window that reset near its start)
  const stays = RF.epochsOf([{ r: 2, resetsAt: null }, { r: 3, resetsAt: null }, { r: 1, resetsAt: null }, { r: 1, resetsAt: null }, { r: 2, resetsAt: null }, { r: 2, resetsAt: null }]);
  assert.equal(stays.length, 2);
});

test("usedPp: stale dips inside one resets_at do not count; a reset does not count", () => {
  assert.equal(usedPp([{ pct: 20, resetsAt: 1 }, { pct: 21, resetsAt: 1 }, { pct: 20, resetsAt: 1 }, { pct: 21, resetsAt: 1 }, { pct: 22, resetsAt: 1 }]), 2);
  assert.equal(usedPp([{ pct: 80, resetsAt: 1 }, { pct: 82, resetsAt: 1 }, { pct: 0, resetsAt: 99999 }, { pct: 3, resetsAt: 99999 }]), 5);
});

test("6 parallel streams: interleaved readings fall now and then; dropped as stale, no false reset, slope recovered", () => {
  for (const seed of [1, 2]) {
    const sim = simulateStreams({ seed, streams: 6, calls: 360 });
    const r = analyse(sim);
    const w = r.windows.weekly;
    assert.ok(w.staleReadings > 0, `seed ${seed}: no stale readings`);
    assert.equal(w.epochs.length, 1, "no spurious epoch");
    assert.ok(!codes(r).includes("window_reset"), JSON.stringify(r.flags));
    assert.ok(codes(r).includes("stale_readings"));
    assert.equal(r.flags.find((f) => f.code === "stale_readings").severity, "info");
    assert.ok(within(w.usdPerPp.est, 0.75, 0.03), `seed ${seed}: ${w.usdPerPp.est}`);
    assert.ok(covers(w.usdPerPp.ci95, 0.75), `seed ${seed}: ${w.usdPerPp.ci95}`);
    // the stopping rule's pp count skips the dips
    const rs = RF.readingsFor(RF.priceTimeline(RF.buildTimeline(parseSim(sim)).events, PRICES.models, "gpt-6.2-sol"), "weekly");
    const naive = rs.reduce((s, x, i) => (i && x.r > rs[i - 1].r ? s + x.r - rs[i - 1].r : s), 0);
    assert.equal(usedPp(rs.map((x) => ({ pct: x.r, resetsAt: x.resetsAt }))), rs[rs.length - 1].r - rs[0].r);
    assert.ok(naive > rs[rs.length - 1].r - rs[0].r, "the old rise-sum would double count the dips");
  }
});

test("2–3 parallel streams (token-weight arms): slope recovered; token-weights epochsOf drops stale readings", () => {
  for (const k of [2, 3]) {
    const sim = simulateStreams({ seed: 4, streams: k, calls: 300 });
    const w = analyse(sim).windows.weekly;
    assert.equal(w.epochs.length, 1);
    assert.ok(within(w.usdPerPp.est, 0.75, 0.02) && covers(w.usdPerPp.ci95, 0.75), `${k} streams ${JSON.stringify(w.usdPerPp)}`);
  }
  // token-weight fit readings: { r, resetsAt, ref } interleaved from 3 streams
  const rs = [20, 20, 21, 20, 21, 22, 21, 22, 23].map((r, i) => ({ r, resetsAt: 5000, ref: [[i], [i]] }));
  const ep = TW.epochsOf(rs);
  assert.equal(ep.length, 1);
  assert.deepEqual(ep[0].map((x) => x.r), [20, 20, 21, 21, 22, 22, 23]);
  const grid = TW.gridOf([{ windows: { weekly: rs } }], "weekly");
  assert.deepEqual(grid, { q: 1, Q: 1 }, "the move is counted once: 3 pp");
});

test("weekly reset during the run: two weekly epochs, one intercept each, slope recovered, window_reset warning", () => {
  const sim = simulateRun({ seed: 8, calls: 400, sessions: 20, resetAtCall: { weekly: 200 } });
  const r = analyse(sim);
  const w = r.windows.weekly;
  assert.equal(w.epochs.length, 2);
  assert.equal(w.segments, 2);
  assert.ok(within(w.usdPerPp.est, 0.75, 0.02) && covers(w.usdPerPp.ci95, 0.75), JSON.stringify(w.usdPerPp));
  const f = r.flags.find((x) => x.code === "window_reset" && /weekly/.test(x.detail));
  assert.equal(f?.severity, "warning");
});

test("coverage under a meter that weights token kinds unlike API prices, mix varying call to call: ≥ 85% of runs cover their own $/pp", () => {
  let hit = 0;
  const N = 20;
  for (let seed = 1; seed <= N; seed++) {
    const sim = simulateRun({ seed, calls: 200, sessions: 10, weight: { uncached: 1, cached: 2.5, output: 1.6 }, mix: { uncached: [500, 20000], cached: [5000, 150000], output: [100, 5000] } });
    const u = analyse(sim).windows.weekly.usdPerPp;
    if (covers(u.ci95, sim.truth.apiUsdPerPp.weekly)) hit++;
  }
  assert.ok(hit >= 0.85 * N, `${hit}/${N}`);
});

/** A 5-task cycle: two input-heavy tasks the meter charges 1.8× per API $, three cache-heavy ones at 1×. */
const CYCLE_MIX = [
  { uncached: [20000, 30000], cached: [1000, 3000], output: [100, 300] },
  { uncached: [20000, 30000], cached: [1000, 3000], output: [100, 300] },
  { uncached: [500, 1500], cached: [40000, 90000], output: [200, 1500] },
  { uncached: [500, 1500], cached: [40000, 90000], output: [200, 1500] },
  { uncached: [500, 1500], cached: [40000, 90000], output: [200, 1500] },
];

/**
 * Rule replay at every weekly tick (the rule stops only at one). cycleLength: tasks (sessions) per
 * cycle, task ends from the sessions. Returns the stop with the tasks finished and the stop reading.
 */
function stopAtTicks(sim, { cycleLength = null, maxPct = 5 } = {}) {
  const sessions = parseSim(sim);
  const calls = sessions.flatMap((s) => s.events.filter((e) => e.kind === "call")).sort((a, b) => a.ts - b.ts);
  const ends = sessions.map((s) => s.events[s.events.length - 1].ts);
  const fromMs = calls[0].ts;
  let last = null;
  for (const c of calls) {
    const pct = c.rate?.windows?.weekly?.pct;
    if (pct === last) continue;
    last = pct;
    const upTo = sessions.map((s) => ({ ...s, events: s.events.filter((e) => e.ts <= c.ts) }));
    const st = codexStop({ sessions: upTo, prices: PRICES, model: "gpt-6.2-sol", fromMs, maxPct, cycle: cycleLength ? { length: cycleLength, taskEnds: ends.filter((e) => e <= c.ts) } : null });
    if (st.stop) return { ...st, done: ends.filter((e) => e <= c.ts).length, pct };
  }
  return null;
}

test("cycling task mix: with the cycle set, a precision stop waits for 2 whole cycles after the first tick and lands near the cycle's $/pp", () => {
  for (const seed of [1, 2]) {
    // tasks of 15 calls cycling through CYCLE_MIX, ≈ 0.3 weekly pp a task; the meter weights uncached input 1.8×
    const sim = simulateRun({ seed, calls: 1500, sessions: 100, mixCycle: CYCLE_MIX, weight: { uncached: 1.8, cached: 1, output: 1 }, beta: { "5h": 0.5, weekly: 2.5 } });
    const held = stopAtTicks(sim, { cycleLength: 5, maxPct: 30 });
    assert.ok(held.reached, `seed ${seed}: ${held.reason}`);
    assert.ok(held.estimate.perCycle.length >= MIN_PRECISION_CYCLES, `seed ${seed}: ${held.estimate.perCycle.length} cycles`);
    assert.ok(held.cycle.done >= MIN_PRECISION_CYCLES * 5, JSON.stringify(held.cycle));
    assert.equal(held.estimate.to.pct, held.pct, "the window ends at the stop tick");
    assert.ok(within(held.estimate.usdPerPp.est, sim.truth.apiUsdPerPp.weekly, 0.05), `seed ${seed}: ${held.estimate.usdPerPp.est} vs ${sim.truth.apiUsdPerPp.weekly}`);
  }
});

test("coarse calls: one call moves the meter several steps; multi-step crossings fit, interval covers", () => {
  let hit = 0;
  const N = 12;
  for (let seed = 1; seed <= N; seed++) {
    // ≈ $0.026 a call at $0.008 per weekly pp: ≈ 3 weekly steps per call
    const sim = simulateRun({ seed, calls: 16, sessions: 4, beta: { "5h": 0.004, weekly: 0.008 }, lag: seed % 2 });
    const w = analyse(sim).windows.weekly;
    assert.ok(w.crossings > 2 * 16, `seed ${seed}: ${w.crossings} steps from 16 calls`);
    assert.ok(within(w.usdPerPp.est, 0.008, 0.03), `seed ${seed}: ${w.usdPerPp.est}`);
    if (covers(w.usdPerPp.ci95, 0.008)) hit++;
  }
  assert.ok(hit >= 0.85 * N, `${hit}/${N}`);
});

test("reading lag varying call to call (0 or 1 at random): estimate within 3%, interval covers in ≥ 85% of runs", () => {
  let hit = 0;
  const N = 16;
  for (let seed = 1; seed <= N; seed++) {
    const sim = simulateRun({ seed, calls: 200, sessions: 10, lag: "random" });
    const u = analyse(sim).windows.weekly.usdPerPp;
    assert.ok(within(u.est, 0.75, 0.03), `seed ${seed}: ${u.est}`);
    if (covers(u.ci95, 0.75)) hit++;
  }
  assert.ok(hit >= 0.85 * N, `${hit}/${N}`);
});

test("coverage after the stopping rule: refit at every tick, stop on the rule; the whole-cycle interval at the stop covers in ≥ 85% of runs", () => {
  let hit = 0;
  let reached = 0;
  const N = 14;
  for (let seed = 1; seed <= N; seed++) {
    const sim = simulateRun({ seed: 500 + seed, calls: 600, sessions: 30, start: { "5h": 0.4, weekly: 19 + ((seed * 0.37) % 1) }, lag: seed % 2 });
    const st = stopAtTicks(sim);
    assert.ok(st?.estimate, `seed ${seed}: ${st?.reason}`);
    if (st.reached) reached++;
    if (st.estimate.usdPerPp.ci95 && covers(st.estimate.usdPerPp.ci95, 0.75)) hit++;
  }
  assert.ok(reached >= 0.8 * N, `${reached}/${N} reached ±10%`);
  assert.ok(hit >= 0.85 * N, `${hit}/${N}`);
});
