// node --test kits/lib/test/*.test.mjs
// Cache health of a kit's own run (kits/lib/misses/health.mjs): zero-cached follow-up calls and
// the cache_loss flag.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { callOf, markTurns } from "../misses/core.mjs";
import * as H from "../misses/health.mjs";

/** One session of `turns` turns, each a first call and `perTurn` follow-ups; `zero` follow-ups report 0 cached. */
function session({ followUps, zero, perTurn = 4 }) {
  const calls = [];
  let left = followUps;
  let zeros = zero;
  let ord = 0;
  for (let t = 0; left > 0; t++) {
    let input = 20000;
    calls.push(callOf({ turnId: `t${t}`, uncached: input, cachedRead: 0, ord: ord++ }));
    for (let k = 0; k < perTurn && left > 0; k++, left--) {
      const prev = input;
      input += 3000;
      const z = zeros-- > 0;
      // cached = the previous call's prompt, except on a zero-cached call
      calls.push(callOf({ turnId: `t${t}`, uncached: z ? input : input - prev, cachedRead: z ? 0 : prev, ord: ord++ }));
    }
  }
  return { calls: markTurns(calls) };
}
const health = (o) => H.cacheHealth([session(o)]);

test("cacheHealth: follow-up calls, zero-cached follow-ups, miss ÷ resent", () => {
  const h = health({ followUps: 40, zero: 4 });
  assert.equal(h.available, true);
  assert.equal(h.followUpCalls, 40);
  assert.equal(h.zeroCachedFollowUpCalls, 4);
  assert.equal(h.zeroCachedShare, 0.1);
  assert.ok(h.missPerResent > 0 && h.missPerResent < 0.2, String(h.missPerResent));
  assert.match(h.definition, /zero-cached/);
  const clean = health({ followUps: 40, zero: 0 });
  assert.equal(clean.zeroCachedFollowUpCalls, 0);
  assert.equal(clean.missPerResent, 0);
});

test("cacheHealth: first calls and follow-ups resending under 1024 tokens are not follow-ups", () => {
  const calls = markTurns([
    callOf({ turnId: "a", uncached: 500, ord: 0 }),
    callOf({ turnId: "a", uncached: 800, ord: 1 }),
    callOf({ turnId: "b", uncached: 5000, ord: 2 }),
    callOf({ turnId: "b", uncached: 6000, ord: 3 }),
    callOf({ turnId: null, uncached: 9000, ord: 4 }),
  ]);
  const h = H.cacheHealth([{ calls }]);
  assert.equal(h.followUpCalls, 1);
  assert.equal(h.zeroCachedFollowUpCalls, 1);
});

test("cache_loss: on for zero-cached follow-ups (the broken runs), off for normal ones (the fixed runs)", () => {
  // docs/CODEX-CACHE-MISSES.md: removed web search tool vs default tool list
  for (const [followUps, zero] of [
    [529, 40], // plus-A1 7.6%
    [328, 12], // web search removed, all arms 3.7%
    [48, 5], // arm a
    [77, 2], // arm i 2.6%
    [78, 3], // arm k
    [485, 16], // plus-sol61-A1 3.3%
  ]) {
    const f = H.cacheLossFlag(health({ followUps, zero }));
    assert.ok(f, `${zero} of ${followUps}: flag on`);
    assert.equal(f.code, "cache_loss");
    assert.equal(f.severity, "warning");
    assert.equal(f.detail, `${zero} of ${followUps} follow-up calls had no cached tokens; see docs/CODEX-CACHE-MISSES.md`);
  }
  for (const [followUps, zero] of [
    [441, 0], // default tool list
    [361, 0], // plus-A2
    [302, 0], // plus-sol61-A2
    [104, 0], // plus-astra62-A2
    [100, 2], // 2%: at the threshold, not above it
    [29, 5], // under 30 follow-ups
  ]) {
    assert.equal(H.cacheLossFlag(health({ followUps, zero })), null, `${zero} of ${followUps}: flag off`);
  }
  assert.equal(H.CACHE_LOSS_MIN_FOLLOW_UPS, 30);
  assert.equal(H.CACHE_LOSS_MAX_SHARE, 0.02);
});

test("tasksCacheHealth: per-call tasks are turns; per-task usage is not available and never flags", () => {
  const perCall = (zero) => ({
    tokenSource: "per-call",
    usage: [
      { model: "m", uncached: 20000, cached: 0, cacheWrite: 0, output: 100, calls: 1 },
      { model: "m", uncached: zero ? 23000 : 3000, cached: zero ? 0 : 20000, cacheWrite: 0, output: 100, calls: 1 },
      { model: "m", uncached: 3000, cached: 23000, cacheWrite: 0, output: 100, calls: 1 },
    ],
  });
  const tasks = Array.from({ length: 20 }, (_, i) => perCall(i < 4));
  const h = H.tasksCacheHealth(tasks);
  assert.equal(h.available, true);
  assert.equal(h.followUpCalls, 40);
  assert.equal(h.zeroCachedFollowUpCalls, 4);
  assert.equal(h.tasksPerCall, 20);
  assert.equal(H.cacheLossFlag(h).code, "cache_loss");
  const ok = H.tasksCacheHealth(Array.from({ length: 20 }, () => perCall(false)));
  assert.equal(ok.zeroCachedFollowUpCalls, 0);
  assert.equal(H.cacheLossFlag(ok), null);

  // a side call on another model, or a subagent thread, starts its own turn: its first call is no loss
  const side = H.tasksCacheHealth([{ tokenSource: "per-call", usage: [...perCall(false).usage, { model: "flash", uncached: 5000, cached: 0, cacheWrite: 0, output: 10, calls: 1 }, { model: "m", thread: 1, uncached: 9000, cached: 0, cacheWrite: 0, output: 10, calls: 1 }] }]);
  assert.equal(side.followUpCalls, 2);
  assert.equal(side.zeroCachedFollowUpCalls, 0);

  const perTask = H.tasksCacheHealth([{ tokenSource: "per-task", usage: [{ model: "m", uncached: 9000, cached: 50000, cacheWrite: 0, output: 900, calls: 12 }] }, { tokenSource: "none", usage: [] }]);
  assert.deepEqual(perTask, { available: false, reason: "not available: the harness logs token counts per task, not per call" });
  assert.equal(H.cacheLossFlag(perTask), null);
});
