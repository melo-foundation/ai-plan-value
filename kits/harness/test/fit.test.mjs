// node --test kits/harness/test/*.test.mjs
// Core fit on synthetic readings (manual and automatic) and the contamination flags.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { analyse } from "../scripts/lib/analyse.mjs";
import { fitGrid, fitReadings, idleMoves, priceUsage } from "../scripts/lib/fit.mjs";
import { simulateManifest, PRICE, FEE } from "./sim.mjs";

const run = (o, extra = {}) => {
  const { manifest, truth } = simulateManifest(o);
  const r = analyse({ manifest, price: PRICE, fee: FEE, site: { value: 10, id: "supergrok::grok-4.7", effort: "medium" }, sameModel: (a, b) => a === b, ...extra });
  return { r, truth };
};
const codes = (r) => r.flags.map((f) => f.code);

test("priceUsage: cache write at the model's cache-write price, else at input; cached at cache price, output (incl. reasoning) at output", () => {
  const u = { uncached: 1e6, cached: 2e6, cacheWrite: 1e6, output: 1e6 };
  const p = priceUsage(u, { input: 2, cachedInput: 0.5, output: 6 });
  assert.equal(p.usd, 2 * 2 + 2 * 0.5 + 6);
  assert.equal(p.parts.cacheWrite, 2);
  const w = priceUsage(u, { input: 2, cachedInput: 0.5, output: 6, cacheWrite: 2.5 });
  assert.equal(w.parts.cacheWrite, 2.5);
  assert.equal(w.usd, 2 + 2.5 + 2 * 0.5 + 6);
  assert.equal(priceUsage(u, { input: 2, cachedInput: 0.5, output: 6, cacheWrite: null }).parts.cacheWrite, 2, "null: input rate");
});

test("analyse: cache-write $ and the basis it was priced on", () => {
  const { manifest } = simulateManifest({ mode: "auto", tasks: 30 });
  for (const t of manifest.tasks) for (const u of t.usage) u.cacheWrite = 1000;
  const writes = manifest.tasks.reduce((s, t) => s + t.usage.length, 0) * 1000;
  const a = analyse({ manifest, price: { ...PRICE, cacheWrite: 2.5 }, fee: FEE, sameModel: (x, y) => x === y });
  assert.ok(Math.abs(a.usd.cacheWrite - (writes * 2.5) / 1e6) < 1e-9, String(a.usd.cacheWrite));
  assert.equal(a.prices.cacheWrite, 2.5);
  assert.equal(a.prices.cacheWriteBasis, "cache-write price");
  assert.ok(a.usdShare.cacheWrite > 0);
  const b = analyse({ manifest, price: PRICE, fee: FEE, sameModel: (x, y) => x === y });
  assert.ok(Math.abs(b.usd.cacheWrite - (writes * PRICE.input) / 1e6) < 1e-9);
  assert.equal(b.prices.cacheWriteBasis, "input price (no cache-write price)");
});

test("manual readings every 5 tasks: β inside the 95% interval and within 15%", () => {
  for (const seed of [1, 2, 3]) {
    const { r, truth } = run({ seed, tasks: 80, every: 5 });
    assert.ok(r.fit.usable, JSON.stringify(r.fit));
    const u = r.fit.usdPerPp;
    assert.ok(Math.abs(u.est - truth.beta) / truth.beta < 0.15, `seed ${seed}: ${u.est}`);
    assert.ok(u.ci95[0] <= truth.beta && truth.beta <= u.ci95[1], `seed ${seed}: ${u.ci95}`);
    assert.equal(r.verdict, "clean", JSON.stringify(r.flags));
  }
});

test("automatic readings after every task: tight β", () => {
  const { r, truth } = run({ mode: "auto", tasks: 60 });
  assert.ok(r.fit.usable);
  assert.ok(Math.abs(r.fit.usdPerPp.est - truth.beta) / truth.beta < 0.03, String(r.fit.usdPerPp.est));
  assert.ok(r.fit.fitStep <= 0.25, `fit step ${r.fit.fitStep}`);
  assert.equal(r.meter.mode, "auto");
});

test("fine meters are floored to at most 80 levels", () => {
  const rs = Array.from({ length: 50 }, (_, i) => ({ ts: i, pct: 10 + i * 0.7333, usd: i }));
  const g = fitGrid(rs);
  assert.ok((rs[49].pct - rs[0].pct) / g.q <= 80);
  assert.equal(fitReadings(rs).usable, true);
});

test("subsidy: 100 × $/pp × windows per month ÷ fee, and measured ÷ site", () => {
  const { r } = run({ tasks: 80 });
  const b = r.fit.usdPerPp.est;
  assert.ok(Math.abs(r.subsidy.monthlyApiUsd.est - 100 * b * 4) < 1e-3);
  assert.ok(Math.abs(r.subsidy.multiple.est - (100 * b * 4) / 30) < 1e-4);
  assert.ok(Math.abs(r.subsidy.site.ratio - r.subsidy.multiple.est / 10) < 1e-4);
  // the factor comes from the shared table (kits/lib/windows.mjs), not the manifest: daily = 7 × 4
  const d = run({ tasks: 80, window: "daily", perMonth: 30 }).r;
  assert.ok(Math.abs(d.subsidy.monthlyApiUsd.est - 100 * d.fit.usdPerPp.est * 28) < 1e-3);
  assert.match(d.subsidy.definition, /× 28/);
  assert.equal(d.subsidy.windowsPerMonth, 28);
  assert.match(d.subsidy.monthFactorSource, /× 7 = weekly basis/);
  assert.ok(codes(d).includes("window_converted"));
  assert.equal(r.subsidy.windowsPerMonth, 4);
  assert.match(r.subsidy.monthFactorSource, /Fei2411/);
});

test("flag: idle movement", () => {
  const { r } = run({ idleMove: 2 });
  assert.ok(codes(r).includes("meter_moved_idle"), codes(r).join());
  assert.equal(r.verdict, "contaminated");
});

test("flag: window reset", () => {
  const { r } = run({ tasks: 80, resetAt: 40 });
  assert.ok(codes(r).includes("window_reset"), codes(r).join());
});

test("flag: model mismatch", () => {
  const { r } = run({ modelAt: { 3: "grok-4.6", 4: "grok-4.6" } });
  assert.ok(codes(r).includes("model_mismatch"));
  assert.equal(r.verdict, "contaminated");
});

test("flag: too few steps, and unusable with one reading", () => {
  const few = run({ tasks: 12, every: 4 }).r;
  assert.ok(codes(few).includes("low_precision") || codes(few).includes("window_unusable"), codes(few).join());
  const { manifest } = simulateManifest({ tasks: 3 });
  manifest.readings = manifest.readings.slice(0, 1);
  const one = analyse({ manifest, price: PRICE, fee: FEE, sameModel: (a, b) => a === b });
  assert.ok(codes(one).includes("window_unusable"));
  assert.equal(one.subsidy, null);
});

test("flag: outside use mid-run shows as a meter jump", () => {
  const { r } = run({ mode: "auto", tasks: 80, extraAt: { 40: 3 } });
  assert.ok(codes(r).includes("meter_jump"), codes(r).join());
});

test("flag: plan mismatch and on-demand credits", () => {
  const { r } = run({ detectedPlan: "SuperGrok Heavy", extraUsed: [0, 250] });
  assert.ok(codes(r).includes("plan_mismatch"));
  assert.ok(codes(r).includes("on_demand"));
});

test("subsidy needs 3 steps and an interval: 2 steps → low_precision, no subsidy", () => {
  let two = null;
  for (let tasks = 3; tasks <= 40 && !two; tasks++) {
    const { r } = run({ tasks, every: 1, beta: 2 });
    if (r.fit.usable && r.fit.crossings === 2) two = r;
  }
  assert.ok(two, "a run with exactly 2 steps");
  assert.ok(codes(two).includes("low_precision"), codes(two).join());
  assert.match(two.flags.find((f) => f.code === "low_precision").detail, /2 meter steps.*no subsidy/);
  assert.equal(two.subsidy, null);
  const { r } = run({ tasks: 80 });
  assert.ok(r.fit.crossings >= 3 && r.fit.usdPerPp.ci95);
  assert.ok(r.subsidy && r.subsidy.multiple.est > 0);
  assert.ok(!codes(r).includes("low_precision"));
});

test("idle check: own use ÷ $/pp plus one step is allowed; more is movement", () => {
  const rs = (a, b, usdA = 1, usdB = 1) => [{ ts: 0, pct: a, usd: usdA, resetsAt: null }, { ts: 300000, pct: b, usd: usdB, resetsAt: null }];
  const idle = [{ phase: "before", from: 0, to: 1 }];
  const one = idleMoves(idle, rs(20, 21), 1, 0.5)[0];
  assert.deepEqual([one.checked, one.moved, one.allowedPp], [true, false, 1], "one step with no use: not movement");
  assert.equal(idleMoves(idle, rs(20, 22), 1, 0.5)[0].moved, true, "two steps with no use");
  const own = idleMoves(idle, rs(20, 22, 1, 1.6), 1, 0.5)[0];
  assert.ok(Math.abs(own.ownPp - 1.2) < 1e-9 && !own.moved, JSON.stringify(own));
  assert.equal(idleMoves(idle, rs(20, 23.3, 1, 1.6), 1, 0.5)[0].moved, true, "beyond own use + one step");
  assert.equal(idleMoves(idle, rs(20, 21.5), 1, null)[0].moved, true, "no fit: one step allowed");
  assert.equal(idleMoves(idle, rs(20, 2), 1, 0.5)[0].checked, false, "a fall with no resets_at is a reset");
});

test("Qwen bl meter: one reading above 1 makes the run's low readings percentages; all ≤ 1 stay ratios", () => {
  const asBl = (manifest) => {
    for (const r of manifest.readings) {
      r.raw = Math.round(r.pct * 1e6) / 1e6; // the field holds the true % used
      r.scale = r.raw > 1 ? "percent" : "ratio";
      r.pct = r.scale === "ratio" ? r.raw * 100 : r.raw;
    }
    return manifest;
  };
  const mixed = asBl(simulateManifest({ mode: "auto", tasks: 60, start: 0.2, beta: 9, window: "monthly", perMonth: 1 }).manifest);
  assert.ok(mixed.readings.some((r) => r.raw > 1) && mixed.readings.some((r) => r.raw <= 1));
  const a = analyse({ manifest: mixed, price: PRICE, fee: FEE, sameModel: (x, y) => x === y });
  assert.ok(codes(a).includes("meter_unit"), codes(a).join());
  assert.deepEqual(a.readings.map((r) => r.pct), mixed.readings.map((r) => r.raw), "every reading read as %");
  assert.ok(Math.abs(a.fit.usdPerPp.est - 9) / 9 < 0.05, String(a.fit.usdPerPp.est));
  const low = asBl(simulateManifest({ mode: "auto", tasks: 60, start: 0.1, beta: 30, window: "monthly", perMonth: 1 }).manifest);
  assert.ok(low.readings.every((r) => r.raw <= 1));
  const b = analyse({ manifest: low, price: PRICE, fee: FEE, sameModel: (x, y) => x === y });
  assert.ok(!codes(b).includes("meter_unit"));
  b.readings.forEach((r, i) => assert.ok(Math.abs(r.pct - low.readings[i].raw * 100) < 1e-6, "ratios × 100"));
});

test("several windows: the one that runs out first (lowest monthly value) sets the subsidy", () => {
  // weekly plan window (× 4) and a monthly fine window (× 1) whose $/pp is 3× the weekly one:
  // monthly value 300β < weekly 400β, so the monthly window binds
  const { manifest, truth } = simulateManifest({ mode: "auto", tasks: 60 });
  const w0 = manifest.readings[0].pct;
  for (const r of manifest.readings) r.fine = { pct: Math.round((5 + (r.pct - w0) / 3) * 1e6) / 1e6, resetsAt: null };
  manifest.stopRule = { precision: 0.1, maxPct: 10, minSteps: 3, window: "weekly", fineWindow: "monthly", reached: true, halfWidth: 0.05, steps: 20, usedPp: 5, stopWindow: "weekly", fine: [] };
  const r = analyse({ manifest, price: PRICE, fee: FEE, sameModel: (x, y) => x === y });
  assert.equal(r.subsidy.window, "monthly", JSON.stringify(r.subsidy));
  assert.equal(r.subsidy.windowsPerMonth, 1);
  assert.deepEqual(r.subsidy.otherWindows.map((x) => x.window), ["weekly"]);
  assert.ok(r.subsidy.otherWindows[0].monthlyApiUsd > r.subsidy.monthlyApiUsd.est);
  assert.ok(Math.abs(r.subsidy.monthlyApiUsd.est - 100 * 3 * truth.beta) / (300 * truth.beta) < 0.05, String(r.subsidy.monthlyApiUsd.est));
  // without the fine window, weekly × 4
  delete manifest.stopRule.fineWindow;
  assert.equal(analyse({ manifest, price: PRICE, fee: FEE, sameModel: (x, y) => x === y }).subsidy.window, "weekly");
});
