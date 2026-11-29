// Fit and flags on synthetic runs with a known meter.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { analyseRun, resolutionOf, typedResolution, modelMatches } from "../scripts/fit.mjs";
import { simulateRun } from "./sim.mjs";

const within = (x, truth, rel) => Math.abs(x - truth) / truth <= rel;
const codes = (r) => r.flags.map((f) => f.code);
const sevOf = (r, code) => r.flags.find((f) => f.code === code)?.severity;

test("automatic integer-% meter: $/pp near β with a 95% interval that covers it; weekly × 4 ÷ fee", () => {
  const { run } = simulateRun({ windows: { weekly: { beta: 0.05, start: 20.3, q: 1, capacity: 100, unit: "%" }, "5h": { beta: 0.02, start: 3.2, q: 1, capacity: 100, unit: "%" } } });
  const r = analyseRun(run);
  const w = r.windows.weekly;
  assert.ok(w.usable, JSON.stringify(w));
  assert.ok(within(w.usdPerUnit.est, 0.05, 0.1), `${w.usdPerUnit.est}`);
  assert.ok(w.usdPerUnit.ci95[0] <= 0.05 && 0.05 <= w.usdPerUnit.ci95[1], JSON.stringify(w.usdPerUnit.ci95));
  assert.ok(within(r.windows["5h"].usdPerUnit.est, 0.02, 0.1));
  assert.equal(r.subsidy.window, "weekly");
  assert.ok(within(r.subsidy.monthlyApiUsd.est, w.usdPerUnit.est * 100 * 4, 1e-6));
  assert.ok(within(r.subsidy.multiple.est, r.subsidy.monthlyApiUsd.est / 17.7326, 1e-6));
  assert.ok(within(r.fiveHourWindowsPerWeek.est, 2.5, 0.15));
  assert.equal(r.windows["5h"].monthlyApiUsd, null, "5-hour windows have no month factor");
  assert.equal(r.verdict, "clean", JSON.stringify(r.flags));
});

test("fine-grained token meter: readings coarsened onto a grid; estimate still near β", () => {
  const { run } = simulateRun({ adapter: "deeprelay", windows: { "monthly-input": { beta: 1e-7, start: 1234567, q: 1, capacity: 5e8, unit: "weighted tokens" } }, fee: { plan: "DeepRelay Base", feeUsd: 0.99, currency: "USD", feeLocal: 0.99 } });
  const r = analyseRun(run);
  const w = r.windows["monthly-input"];
  assert.ok(w.usable, JSON.stringify(w));
  assert.ok(w.grid > 1000, `grid ${w.grid}`);
  assert.ok(w.crossings <= 210, `crossings ${w.crossings}`);
  assert.ok(within(w.usdPerUnit.est, 1e-7, 0.03), `${w.usdPerUnit.est}`);
  assert.ok(within(r.subsidy.monthlyApiUsd.est, 1e-7 * 5e8, 0.03));
});

test("manual meter: end-point estimate C ÷ Δ with bounds from the typed resolution", () => {
  const { run, truth } = simulateRun({ adapter: "kimi", mode: "manual", calls: 40, windows: { monthly: { beta: 0.6, start: 10, q: 0.01, capacity: 100, unit: "%" } }, fee: { plan: "Kimi Allegretto", feeUsd: 39, currency: "USD", feeLocal: 39 } });
  const r = analyseRun(run);
  const w = r.windows.monthly;
  assert.ok(w.usable, JSON.stringify(w));
  assert.equal(w.resolution, 0.01);
  assert.ok(within(w.usdPerUnit.est, w.usdBetween / w.moved, 1e-6));
  assert.ok(Math.abs(w.usdBetween - truth.total) < 1e-6);
  assert.ok(w.usdPerUnit.bounds.lo <= 0.6 && 0.6 <= w.usdPerUnit.bounds.hi, JSON.stringify(w.usdPerUnit.bounds));
  assert.ok(w.usdPerUnit.ci95[0] < w.usdPerUnit.est && w.usdPerUnit.est < w.usdPerUnit.ci95[1]);
  assert.ok(within(r.subsidy.multiple.est, (w.usdPerUnit.est * 100) / 39, 1e-6));
  assert.equal(r.verdict, "clean", JSON.stringify(r.flags));
});

test("manual meter that moved less than twice its resolution is unusable", () => {
  const { run } = simulateRun({ adapter: "kimi", mode: "manual", calls: 2, windows: { monthly: { beta: 0.6, start: 10, q: 1, capacity: 100, unit: "%" } } });
  const r = analyseRun(run);
  assert.equal(r.windows.monthly.usable, false);
  assert.match(r.windows.monthly.reason, /run longer/);
  assert.equal(sevOf(r, "window_unusable"), "error");
  assert.equal(r.verdict, "contaminated");
});

test("flag: meter moved while idle (before: error; manual after: warning)", () => {
  const a = analyseRun(simulateRun({ idleBump: { phase: "before", window: "weekly", amount: 2 } }).run);
  assert.equal(sevOf(a, "meter_moved_idle"), "error");
  assert.equal(a.verdict, "contaminated");
  const m = analyseRun(simulateRun({ adapter: "kimi", mode: "manual", calls: 40, windows: { monthly: { beta: 0.6, start: 10, q: 0.01, capacity: 100, unit: "%" } }, idleBump: { phase: "after", window: "monthly", amount: 0.05 } }).run);
  assert.equal(sevOf(m, "meter_moved_idle"), "warning");
});

test("idle check: one meter step plus the API $ between the readings is not movement; more is", () => {
  const windows = { monthly: { beta: 0.6, start: 10, q: 0.01, capacity: 100, unit: "%" } };
  const one = analyseRun(simulateRun({ adapter: "kimi", mode: "manual", calls: 40, windows, idleBump: { phase: "before", window: "monthly", amount: 0.01 } }).run);
  assert.ok(!codes(one).includes("meter_moved_idle"), JSON.stringify(one.idle));
  const it = one.idle.find((x) => x.phase === "before");
  assert.ok(Math.abs(it.allowed - 0.01) < 1e-9 && it.usdBetween === 0, JSON.stringify(it));
  const two = analyseRun(simulateRun({ adapter: "kimi", mode: "manual", calls: 40, windows, idleBump: { phase: "before", window: "monthly", amount: 0.03 } }).run);
  assert.equal(sevOf(two, "meter_moved_idle"), "error");
});

test("Bailian run: readings above 1 make the whole run percentages; flagged meter_unit", () => {
  const windows = { monthly: { beta: 0.24, start: 0.6, q: 0.01, capacity: 100, unit: "%" } };
  const { run } = simulateRun({ adapter: "bailian", windows, calls: 200 });
  // the CLI's raw values are the % themselves; the parser took those ≤ 1 for ratios
  for (const r of run.readings) {
    const w = r.windows.monthly;
    const raw = w.used;
    Object.assign(w, raw <= 1 ? { used: raw * 100, raw, scale: "ratio" } : { raw, scale: "percent" });
  }
  assert.ok(run.readings.some((r) => r.windows.monthly.raw <= 1) && run.readings.some((r) => r.windows.monthly.raw > 1));
  const r = analyseRun(run);
  assert.ok(codes(r).includes("meter_unit"), JSON.stringify(r.flags));
  assert.ok(within(r.windows.monthly.usdPerUnit.est, 0.24, 0.1), String(r.windows.monthly.usdPerUnit.est));
  assert.equal(r.subsidy.monthFactor, 1);
  assert.match(r.subsidy.monthFactorSource, /month/);
  assert.match(r.subsidy.ci95Label, /fit precision for this workload/);
});

test("flag: window reset (automatic: one intercept per window, still usable; manual: error)", () => {
  const a = analyseRun(simulateRun({ calls: 160, resetAt: { call: 80, window: "weekly" } }).run);
  assert.ok(codes(a).includes("window_reset"));
  assert.equal(sevOf(a, "window_reset"), "warning");
  assert.ok(a.windows.weekly.usable);
  assert.ok(within(a.windows.weekly.usdPerUnit.est, 0.05, 0.15), `${a.windows.weekly.usdPerUnit.est}`);
  const m = analyseRun(simulateRun({ adapter: "kimi", mode: "manual", calls: 40, windows: { monthly: { beta: 0.6, start: 10, q: 0.01, capacity: 100, unit: "%" } }, resetAt: { call: 20, window: "monthly" } }).run);
  assert.equal(sevOf(m, "window_reset"), "error");
});

test("flag: unexpected model (dated variants of the requested model pass)", () => {
  const bad = analyseRun(simulateRun({ responseModel: (i) => (i % 10 === 0 ? "glm-4.7" : "glm-5.3") }).run);
  assert.equal(sevOf(bad, "model_mismatch"), "error");
  assert.match(bad.flags.find((f) => f.code === "model_mismatch").detail, /glm-4\.7/);
  const ok = analyseRun(simulateRun({ responseModel: () => "glm-5.3-20261101" }).run);
  assert.ok(!codes(ok).includes("model_mismatch"));
  assert.ok(modelMatches("MiniMax-M3", "minimax-m3"));
  assert.ok(modelMatches("kimi-k3", "moonshotai/kimi-k3"));
  assert.ok(!modelMatches("glm-5.3", "glm-5.3x"));
});

test("flag: responses without usage", () => {
  const { run } = simulateRun();
  run.calls[3].usage = null;
  run.calls[3].usd = 0;
  const r = analyseRun(run);
  assert.equal(sevOf(r, "no_usage"), "error");
});

test("subsidy uses the window that runs out first; measured ÷ site", () => {
  const { run } = simulateRun({
    adapter: "bailian",
    windows: { monthly: { beta: 0.2, start: 1, q: 0.01, capacity: 100, unit: "%" }, weekly: { beta: 0.04, start: 1, q: 0.01, capacity: 100, unit: "%" } },
    siteRef: { id: "x::y", subsidy: 2, level: "low", dataDate: "2026-11-01" },
    fee: { plan: "阿里云百炼 Token Plan Lite (¥39)", feeUsd: 5.8608, currency: "CNY", feeLocal: 39 },
  });
  const r = analyseRun(run);
  assert.equal(r.subsidy.window, "weekly");
  assert.ok(within(r.subsidy.monthlyApiUsd.est, 16, 0.05), `${r.subsidy.monthlyApiUsd.est}`);
  assert.ok(within(r.subsidy.otherWindows[0].monthlyApiUsd, 20, 0.05));
  assert.ok(within(r.subsidy.site.ratio, r.subsidy.multiple.est / 2, 1e-6));
});

// OpenDesign Go, weekly window read as % on the dashboard; stated $ from the adapter for the model (glm-5.3-flash 1×: $5 / $15 / $60; deepseek-v4.1-flash-eco 0.27×: the card $18 / $55 / $220)
const odFee = { plan: "OpenDesign Go", feeUsd: 10, currency: "USD", feeLocal: 10, notOnSite: true };
const odRun = (model, ratio, { calls = 90, q = 0.01, stated = model === "deepseek-v4.1-flash-eco" ? 55 : 15 } = {}) =>
  simulateRun({ adapter: "opendesign", mode: "manual", every: 1, calls, model, primary: "weekly", fee: odFee, windows: { weekly: { beta: (stated / 100) * ratio, start: 4.2, q, capacity: 100, unit: "%" } } }).run;

test("dollar allowance, stated $ = list $: allowanceListUsd per window, read and derived; no flag; subsidy from the window that runs out first", () => {
  const r = analyseRun(odRun("glm-5.3-flash", 1));
  assert.ok(r.windows.weekly.usable, JSON.stringify(r.windows.weekly));
  assert.ok(within(r.allowance.listPerDashboardUsd.est, 1, 0.05), `${r.allowance.listPerDashboardUsd.est}`);
  assert.equal(r.allowance.differs, false);
  assert.ok(!codes(r).includes("dashboard_usd_differs"));
  assert.deepEqual(r.allowance.dashboardUsd, { "5h": 5, weekly: 15, monthly: 60 });
  assert.ok(within(r.allowanceListUsd.weekly.est, 15, 0.05));
  assert.equal(r.windows.weekly.allowanceListUsd.est, r.allowanceListUsd.weekly.est);
  assert.equal(r.allowance.windows["5h"].source, "derived from weekly");
  assert.ok(within(r.allowanceListUsd["5h"].est, 5, 0.05));
  assert.ok(within(r.allowanceListUsd.monthly.est, 60, 0.05));
  assert.ok(["weekly", "monthly"].includes(r.subsidy.window));
  assert.ok(within(r.subsidy.monthlyApiUsd.est, 60, 0.05));
  assert.ok(within(r.subsidy.multiple.est, 6, 0.05));
});

test("dollar allowance, stated $ ≠ list $: flagged above ±10%, not within; the multiple at list prices; the run record's allowance wins", () => {
  const r = analyseRun(odRun("deepseek-v4.1-flash-eco", 0.27));
  assert.deepEqual(r.allowance.dashboardUsd, { "5h": 18, weekly: 55, monthly: 220 });
  assert.ok(within(r.allowance.listPerDashboardUsd.est, 0.27, 0.05), `${r.allowance.listPerDashboardUsd.est}`);
  assert.equal(r.allowance.differs, true);
  assert.equal(sevOf(r, "dashboard_usd_differs"), "info");
  assert.match(r.flags.find((f) => f.code === "dashboard_usd_differs").detail, /1 dashboard \$ = 0\.2\d+ list-price \$/);
  assert.ok(within(r.subsidy.multiple.est, 5.94, 0.05), `${r.subsidy.multiple.est}`);
  assert.ok(!codes(analyseRun(odRun("glm-5.3-flash", 1.08))).includes("dashboard_usd_differs"), "inside ±10%");
  assert.ok(codes(analyseRun(odRun("glm-5.3-flash", 1.15))).includes("dashboard_usd_differs"), "outside ±10%");
  const own = odRun("glm-5.3-flash", 1);
  own.allowance = { usd: { weekly: 30, monthly: 120 }, source: "run record" };
  const o = analyseRun(own);
  assert.ok(within(o.allowance.listPerDashboardUsd.est, 0.5, 0.05));
  assert.equal(o.allowance.source, "run record");
});

test("dollar allowance without a usable window: allowance_unmeasured; models and plans without a stated $ have no allowance field", () => {
  const r = analyseRun(odRun("glm-5.3-flash", 1, { calls: 2, q: 1 }));
  assert.equal(r.allowance.listPerDashboardUsd, null);
  assert.equal(sevOf(r, "allowance_unmeasured"), "warning");
  assert.equal(analyseRun(odRun("some-other-model", 1)).allowance, null);
  assert.equal(analyseRun(simulateRun().run).allowance, null);
});

test("result holds no key, no prompts and no raw responses", () => {
  const { run } = simulateRun();
  const s = JSON.stringify(analyseRun(run));
  assert.ok(!/authorization|bearer|api[_-]?key|"system"|"messages"/i.test(s), s.match(/authorization|bearer|api[_-]?key|"system"|"messages"/i)?.[0]);
});

test("resolution detection", () => {
  assert.equal(resolutionOf([12, 13, 20]), 1);
  assert.equal(resolutionOf([12.34, 12.5]), 0.01);
  assert.equal(resolutionOf([1000, 3000]), 1000);
  assert.equal(typedResolution("1.92"), 0.01);
  assert.equal(typedResolution("37"), 1);
});
