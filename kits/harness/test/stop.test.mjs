// node --test kits/harness/test/*.test.mjs
// The stopping rule: ±precision of the fitted $/pp with 3+ steps, or the +max-pct cap with
// low_precision. Simulated meters at whole %, decimal and very coarse resolutions, the finer
// window and the flag in the result. The run loop under the rule: run.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { RF, fitReadings } from "../scripts/lib/fit.mjs";
import { analyse } from "../scripts/lib/analyse.mjs";
import { spawnSync } from "node:child_process";
import { DEFAULT_CEILING_PCT, DEFAULT_MAX_PCT, DEFAULT_PRECISION, MIN_STOP_STEPS, decide, lowPrecisionDetail, manualEvery, stopCheck, usedPp } from "../../lib/stop.mjs";
import { ADAPTERS } from "../scripts/adapters/index.mjs";
import { SCRIPT } from "./helpers.mjs";
import { FEE, PRICE, simulateManifest } from "./sim.mjs";

/**
 * Feed readings to stopCheck one at a time, as the run loop does. res: meter resolution in pp;
 * every: tasks between readings; ppPerTask: mean meter points per task (β = 1 $/pp).
 * fineRes / fineScale: a second, finer window that moves fineScale × as fast.
 */
function runRule({ res, every = 1, ppPerTask, seed = 1, precision = DEFAULT_PRECISION, maxPct = DEFAULT_MAX_PCT, fineRes = null, fineScale = 10 }) {
  const rnd = RF.mulberry32(seed);
  let U = 12.37 + rnd() * 0.9;
  let F = 3.1;
  let usd = 0;
  let t = Date.parse("2026-11-28T09:00:00Z");
  const q = (x, r) => Math.floor(x / r + 1e-9) * r;
  const reading = (n) => ({ ts: new Date(t).toISOString(), pct: q(U, res), tasksDone: n, resetsAt: null, ...(fineRes ? { fine: { pct: q(F, fineRes), resetsAt: null } } : {}) });
  const readings = [reading(0)];
  const cum = [0];
  for (let n = 1; n <= 400; n++) {
    const c = ppPerTask * (0.4 + 1.2 * rnd());
    usd += c;
    U += c;
    F += c * fineScale;
    cum.push(usd);
    t += 240000;
    if (n % every) continue;
    readings.push(reading(n));
    const st = stopCheck({ readings, cum, fit: fitReadings, precision, maxPct, window: "weekly", fineWindow: fineRes ? "5h" : null });
    if (st.stop) return { ...st, tasks: n, readings: readings.length };
  }
  return { stop: false, tasks: 400 };
}

test("defaults: ±10%, 5 pp, 3 steps", () => {
  assert.equal(DEFAULT_PRECISION, 0.1);
  assert.equal(DEFAULT_MAX_PCT, 5);
  assert.equal(MIN_STOP_STEPS, 3);
  assert.equal(DEFAULT_CEILING_PCT, 85);
  assert.equal(usedPp([{ pct: 10 }, { pct: 12 }, { pct: 1 }, { pct: 2.5 }]), 3.5, "a fall (reset) is skipped");
});

test("decimal meter read after every task: stops at ±10% well before the cap", () => {
  for (let seed = 1; seed <= 10; seed++) {
    const st = runRule({ res: 1e-6, ppPerTask: 0.2, seed });
    assert.equal(st.reached, true, JSON.stringify(st));
    assert.equal(st.reason, "precision reached");
    assert.ok(st.halfWidth <= 0.1 && st.steps >= 3, JSON.stringify(st));
    assert.ok(st.usedPp < 2, `used ${st.usedPp} pp`);
  }
});

test("0.1 pp meter: stops at ±10% before the cap", () => {
  for (let seed = 1; seed <= 10; seed++) {
    const st = runRule({ res: 0.1, ppPerTask: 0.2, seed });
    assert.equal(st.reached, true, JSON.stringify(st));
    assert.ok(st.usedPp < 5, `used ${st.usedPp} pp`);
  }
});

test("whole-% meter, small tasks, reading after every task: ±10% reachable inside 5 pp", () => {
  let reached = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const st = runRule({ res: 1, ppPerTask: 0.05, seed });
    assert.equal(st.stop, true);
    assert.ok(st.usedPp <= 5 + 1e-9, `used ${st.usedPp} pp`);
    if (st.reached) {
      reached++;
      assert.ok(st.halfWidth <= 0.1);
    }
  }
  assert.ok(reached >= 8, `${reached}/10 reached ±10%`);
});

test("whole-% meter read every 5 tasks of 0.5 pp: stops at the 5 pp cap, not reached", () => {
  for (let seed = 1; seed <= 10; seed++) {
    const st = runRule({ res: 1, every: 5, ppPerTask: 0.5, seed });
    assert.equal(st.stop, true);
    assert.equal(st.reached, false, JSON.stringify(st));
    assert.equal(st.reason, "+5 pp cap reached");
    assert.ok(st.halfWidth == null || st.halfWidth > 0.1, JSON.stringify(st));
  }
});

test("very coarse meter (5 pp steps): cap with no usable interval", () => {
  for (let seed = 1; seed <= 5; seed++) {
    const st = runRule({ res: 5, every: 5, ppPerTask: 0.2, seed });
    assert.equal(st.reached, false, JSON.stringify(st));
    assert.match(st.reason, /cap/);
    assert.ok(st.halfWidth == null || st.halfWidth > 0.1);
  }
});

test("--max-pct and --precision move the stop", () => {
  const capped = runRule({ res: 1, every: 5, ppPerTask: 0.5, maxPct: 2 });
  assert.equal(capped.reached, false);
  assert.ok(capped.usedPp >= 2 && capped.usedPp < 5, String(capped.usedPp));
  const loose = runRule({ res: 1e-6, ppPerTask: 0.2, precision: 0.3 });
  const tight = runRule({ res: 1e-6, ppPerTask: 0.2, precision: 0.03 });
  assert.equal(loose.reached, true);
  assert.equal(tight.reached, true);
  assert.ok(tight.tasks > loose.tasks, `${tight.tasks} vs ${loose.tasks}`);
});

test("finer window: a decimal 5-hour meter within ±10% is reported but never stops the run", () => {
  const plain = runRule({ res: 1, ppPerTask: 0.5 });
  const fine = runRule({ res: 1, ppPerTask: 0.5, fineRes: 0.01, fineScale: 5 });
  // the same plan-window readings give the same stop, with or without the 5h meter
  assert.deepEqual([fine.reached, fine.reason, fine.tasks, fine.window], [plain.reached, plain.reason, plain.tasks, "weekly"]);
  assert.equal(fine.reached, false, "the whole-% weekly meter hits the cap");
  const fh = fine.fine.find((x) => x.window === "5h");
  assert.ok(fh.halfWidth <= 0.1 && fh.steps >= 3, JSON.stringify(fh));
  const decimal = runRule({ res: 1e-6, ppPerTask: 0.2, fineRes: 0.01, fineScale: 0 });
  assert.equal(decimal.reached, true);
  assert.equal(decimal.window, "weekly");
});

test("analyse: stopRule not reached → low_precision with the interval; reached → no flag", () => {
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
});

test("decide: only the plan window stops on precision; finer windows are reported; the cap", () => {
  const fit = (est, lo, hi, crossings) => ({ usable: true, crossings, usdPerPp: { est, ci95: [lo, hi] } });
  const a = decide({ tests: [{ window: "5h", fit: fit(1, 0.95, 1.05, 4) }, { window: "weekly", plan: true, fit: fit(1, 0.5, 1.5, 3) }], used: 1 });
  assert.deepEqual([a.stop, a.reached, a.window], [false, false, "weekly"], "a 5h meter at ±5% does not stop the run");
  assert.deepEqual([a.fine.length, a.fine[0].window, a.fine[0].steps], [1, "5h", 4]);
  assert.ok(Math.abs(a.fine[0].halfWidth - 0.05) < 1e-9);
  const a2 = decide({ tests: [{ window: "5h", fit: fit(1, 0.5, 1.5, 4) }, { window: "weekly", plan: true, fit: fit(1, 0.95, 1.05, 3) }], used: 1 });
  assert.deepEqual([a2.stop, a2.reached, a2.window, a2.reason], [true, true, "weekly", "precision reached"]);
  const b = decide({ tests: [{ window: "5h", fit: fit(1, 0.95, 1.05, 9) }, { window: "weekly", plan: true, fit: { usable: false } }], used: 5 });
  assert.deepEqual([b.stop, b.reached, b.window, b.steps, b.reason], [true, false, "weekly", 0, "+5 pp cap reached"]);
  const c = decide({ tests: [{ window: "monthly", fit: { usable: true, crossings: 9, usdPerUnit: { est: 2, ci95: [1.9, 2.1] } } }], used: null });
  assert.equal(c.reached, true, "usdPerUnit fits (API plan kit) count too");
  assert.equal(decide({ tests: [{ window: "monthly", fit: { usable: false } }], used: null, maxPct: 0 }).stop, false, "no % scale: no cap");
  assert.equal(lowPrecisionDetail({ reached: true }), null);
  assert.match(lowPrecisionDetail({ reached: false, halfWidth: 0.234, precision: 0.1, window: "weekly" }), /±23\.4% .* weekly meter .* target ±10%/);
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
  assert.match(dry(["--harness", "grok", "--plan", "SuperGrok", "--every", "4"]).stdout, /pacing +reading every 4 tasks/);
  assert.match(dry(["--harness", "cursor", "--plan", "Cursor Pro", "--included-usd", "20"]).stdout, /pacing +reading every 5 tasks/);
});
