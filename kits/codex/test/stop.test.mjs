// node --test kits/codex/test/*.test.mjs
// The shared stopping rule (kits/lib/stop.mjs) on simulated Codex meters: Plus (5h + weekly; only
// weekly decides, 5h is reported) and Pro (weekly only), refitted after every reading as the run
// loop does. The run loop itself: plans.test.mjs, models.test.mjs, weights.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import * as RF from "../scripts/rollout-fit.mjs";
import { codexStop } from "../scripts/codex-quota.mjs";
import { simulateRun, PRICES } from "./sim.mjs";

/** Refit after every `every` calls of a simulated run until the rule stops it. */
function runRule(simOpts, { precision = 0.1, maxPct = 5, every = 4 } = {}) {
  const sim = simulateRun(simOpts);
  const sessions = sim.sessions.map((s) => RF.parseRolloutText(s.text, s.name));
  const calls = sessions.flatMap((s) => s.events.filter((e) => e.kind === "call")).sort((a, b) => a.ts - b.ts);
  const fromMs = calls[0].ts;
  for (let n = every; n <= calls.length; n += every) {
    const t = calls[n - 1].ts;
    const upTo = sessions.map((s) => ({ ...s, events: s.events.filter((e) => e.ts <= t) }));
    const st = codexStop({ sessions: upTo, prices: PRICES, model: "gpt-6.2-sol", fromMs, precision, maxPct });
    if (st.stop) return { ...st, calls: n, sim };
  }
  return { stop: false, calls: calls.length, sim };
}

test("Plus, whole-% 5h and weekly meters: stops when the weekly meter reaches ±10%; the 5h fit is reported, never decides", () => {
  for (let seed = 1; seed <= 4; seed++) {
    const st = runRule({ seed, calls: 1200, sessions: 60 });
    assert.equal(st.reached, true, JSON.stringify(st));
    assert.equal(st.reason, "precision reached");
    assert.equal(st.fineWindow, "5h");
    assert.equal(st.window, "weekly");
    assert.ok(st.halfWidth <= 0.1 && st.steps >= 3, JSON.stringify(st));
    assert.deepEqual(st.fine.map((x) => x.window), ["5h"]);
    assert.ok(st.usedPp >= 2 && st.usedPp <= 5, `used ${st.usedPp} weekly pp`);
  }
});

test("Plus: a 5h meter already within ±10% does not stop the run while weekly is wider", () => {
  // at the stop the 5h interval is far narrower than weekly's: the stop waited for weekly
  const st = runRule({ seed: 1, calls: 1200, sessions: 60 });
  const fh = st.fine.find((x) => x.window === "5h");
  assert.ok(fh.halfWidth < st.halfWidth, JSON.stringify(st));
});

test("Pro, weekly window only: the rule runs on weekly readings", () => {
  for (const windows of ["weekly", "weekly-primary"]) {
    const st = runRule({ seed: 11, calls: 1500, sessions: 60, planType: "pro", windows, beta: { "5h": 1, weekly: 0.75 } });
    assert.equal(st.fineWindow, null, windows);
    assert.equal(st.window, "weekly", windows);
    assert.equal(st.stop, true, windows);
    if (st.reached) assert.ok(st.halfWidth <= 0.1 && st.steps >= 3);
    else assert.equal(st.reason, "+5 pp cap reached");
    assert.ok(st.usedPp <= 5 + 1, `used ${st.usedPp}`);
  }
});

test("cap: ±precision out of reach stops at +--max-pct weekly pp, not reached", () => {
  const st = runRule({ seed: 2, calls: 1500, sessions: 60 }, { precision: 0.001, maxPct: 4 });
  assert.deepEqual([st.stop, st.reached, st.reason], [true, false, "+4 pp cap reached"]);
  assert.ok(st.usedPp >= 4 && st.usedPp < 5, String(st.usedPp));
  assert.ok(st.halfWidth > 0.001);
});

test("--precision moves the stop: a looser target stops sooner", () => {
  const loose = runRule({ seed: 5, calls: 1500, sessions: 60 }, { precision: 0.3 });
  const tight = runRule({ seed: 5, calls: 1500, sessions: 60 }, { precision: 0.05 });
  assert.equal(loose.reached, true);
  assert.ok(tight.calls >= loose.calls, `${tight.calls} vs ${loose.calls}`);
});
