// node --test kits/api-plan/test/*.test.mjs
// The shared tick-aligned whole-cycle rule (kits/lib/cycles.mjs) on a simulated whole-% weekly
// meter: a cycling task mix (the first 5 of every 20 tasks charge the meter 1.3× their API $, the
// rest 0.9×) and about 25% noise on each task's meter charge. Truth: the cycle-average $/pp.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { CAP_SLACK_PP, MIN_PRECISION_CYCLES, cycleDecide, cycleResult } from "../../lib/cycles.mjs";
import { mulberry32 } from "../../lib/token-weights.mjs";

const BETA = 0.66;
const L = 20;

function meter(seed, tasks, { ppPerTask = 0.105, noise = 0.25 } = {}) {
  const r = mulberry32(seed);
  const g = () => Math.sqrt(-2 * Math.log(Math.max(r(), 1e-12))) * Math.cos(2 * Math.PI * r());
  const w = (i) => (i % L < 5 ? 1.3 : 0.9);
  const wbar = (5 * 1.3 + 15 * 0.9) / L;
  let U = 19 + r();
  let usd = 0;
  const pts = [{ ts: 0, pct: Math.floor(U), usd: 0, done: 0, resetsAt: 1e9 }];
  for (let n = 0; n < tasks; n++) {
    const c = ppPerTask * BETA * (0.5 + r());
    usd += c;
    U += (c / BETA) * (w(n) / wbar) * Math.max(0.05, 1 + noise * g());
    pts.push({ ts: n + 1, pct: Math.floor(U), usd, done: n + 1, resetsAt: 1e9 });
  }
  return pts;
}

const covers = (ci, x) => ci && ci[0] <= x && x <= ci[1];

test("whole cycles at the 5 pp cap: no precision stop before 2 cycles, at most +1 pp past the cap, interval covers the cycle-average $/pp", () => {
  let cov = 0;
  let n = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const all = meter(seed, 200);
    let st = null;
    for (let i = 1; i <= all.length; i++) {
      st = cycleDecide({ points: all.slice(0, i), cycleLength: L, maxPct: 5 });
      if (st.stop) break;
    }
    assert.equal(st.stop, true);
    assert.ok(st.usedPp <= 5 + CAP_SLACK_PP + 1e-9, `seed ${seed}: used ${st.usedPp}`);
    if (st.reached) assert.ok(st.estimate.perCycle.length >= MIN_PRECISION_CYCLES, JSON.stringify(st.estimate));
    if (!st.estimate) continue;
    n++;
    if (covers(st.estimate.usdPerPp.ci95, BETA)) cov++;
  }
  assert.ok(n >= 35, `${n} runs with a whole-cycle estimate`);
  assert.ok(cov / n >= 0.85, `coverage ${cov}/${n}`);
});

test("whole cycles over a longer run: the between-cycle term is in the interval and it covers the truth", () => {
  let cov = 0;
  let bias = 0;
  for (let seed = 101; seed <= 140; seed++) {
    const c = cycleResult(meter(seed, 6 * L + 3), { cycleLength: L });
    assert.equal(c.usable, true);
    assert.ok(c.cycles >= 5, String(c.cycles));
    assert.ok(c.usdPerPp.relSeBetween != null && c.usdPerPp.relSe >= c.usdPerPp.relSeBetween);
    if (covers(c.usdPerPp.ci95, BETA)) cov++;
    bias += Math.log(c.usdPerPp.est / BETA);
  }
  assert.ok(cov >= 34, `coverage ${cov}/40`);
  assert.ok(Math.abs(bias / 40) < 0.03, `mean ln bias ${bias / 40}`);
});

test("the estimate runs from the first tick to a tick after a completed cycle", () => {
  const pts = [
    { pct: 10, usd: 0, done: 0 },
    { pct: 10, usd: 1, done: 1 },
    { pct: 11, usd: 2, done: 2 }, // first tick
    { pct: 11, usd: 3, done: 3 },
    { pct: 12, usd: 4, done: 4 },
    { pct: 12, usd: 5, done: 5 }, // cycle of 3 since the first tick complete, no tick
    { pct: 13, usd: 6, done: 6 }, // first tick after it
  ];
  const c = cycleResult(pts, { cycleLength: 3 });
  assert.deepEqual([c.from.pct, c.to.pct, c.cycles, c.usd, c.pp], [11, 13, 1, 4, 2]);
  assert.equal(c.usdPerPp.est, 2);
  assert.equal(cycleResult(pts.slice(0, 2), { cycleLength: 3 }).reason, "no meter tick");
});
