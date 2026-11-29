/**
 * Fit for the API plan kit: API $ per meter unit, per window, from one run record.
 *
 * Automatic meters (a reading after every few calls) use the Codex kit's step-crossing fit
 * (kits/codex/scripts/rollout-fit.mjs fitWindow): each reading is floored onto a grid of Q native
 * units, every grid level crossed is located between two consecutive readings, and a GLS line
 * through the crossings gives $ per Q units with a Student t interval; both reading lags are tried.
 * Q is a whole multiple of the meter's own resolution q, so a floored reading is still an exact
 * floor of true usage; it is raised until the run crosses at most ~200 levels (fine-grained meters
 * such as token counts would otherwise produce millions of crossings).
 *
 * Manual meters typed during the run as well (kit 1.1.0: after every call on whole-% dashboards)
 * use the same step fit. Manual meters typed only before and after the run (older runs) use the
 * end points: $ per unit = C ÷ Δ, with Δ
 * the typed change. Each typed value is off by less than its last shown digit q (rounding rule
 * unknown), so Δ is off by less than q: hard bounds C ÷ (Δ ± q); 95% interval from the
 * difference of two uniform errors, SD q ÷ √6.
 *
 * Pool $ = $ per unit × window capacity; monthly API value = pool $ × the window's month factor
 * (adapters.mjs); subsidy multiple = the smallest monthly value over windows that have a factor
 * (the window that runs out first) ÷ the plan's USD fee.
 *
 * Dollar-allowance plans (OpenCode Go, OpenDesign Go): allowanceCheck compares the list-price $ of
 * a full window with the $ the plan states for it and model; the subsidy then takes the window
 * whose monthly list-price $ is lowest over every stated window, read or derived.
 */

import * as RF from "../../codex/scripts/rollout-fit.mjs";
import { adapterFor, planAllowance, reconcileBailian, windowDef } from "./adapters.mjs";
import { bindingWindow, monthFactor } from "../../lib/windows.mjs";
import { ARM_MONTH_SHARE_PCT, ARM_POINTS_5H, ARM_POINTS_WHOLE, CAP_SLACK_PP, CI_LABEL, DEFAULT_PRECISION, MIN_CAP_TICKS, armPlanPoints, capFor, lowPrecisionDetail, relHalfWidth, usedPp } from "../../lib/stop.mjs";
import { cycleDecide, cycleResult } from "../../lib/cycles.mjs";

export const RESULT_SCHEMA = "api-plan.result/1";
export const RUN_SCHEMA = "api-plan.run/1";
const MAX_LEVELS = 200;
const Z95 = 1.959964;

export const round = RF.round;

/** Largest of 1000, 100, 10, 1, 0.1 … 1e-6 that divides every value. */
export function resolutionOf(values) {
  const steps = [1000, 100, 10, 1, 0.5, 0.25, 0.1, 0.05, 0.01, 0.001, 1e-4, 1e-5, 1e-6];
  for (const q of steps) if (values.every((v) => Math.abs(v / q - Math.round(v / q)) < 1e-6)) return q;
  return 1e-6;
}

/** Decimal step of a typed number: "37" → 1, "37.5" → 0.1, "1.92" → 0.01. */
export function typedResolution(text) {
  const m = String(text).match(/\.(\d+)/);
  return m ? 10 ** -m[1].length : 1;
}

function cumulative(calls) {
  const c = [0];
  for (const x of calls) c.push(c[c.length - 1] + (x.usd || 0));
  return c;
}

/** Readings of one window as [{ i, ts, used, capacity, resetsAt, cb, ca, phase }]. */
function readingsOf(run, w, C) {
  const out = [];
  run.readings.forEach((r, i) => {
    const x = r.windows?.[w];
    if (!x || !Number.isFinite(x.used)) return;
    const k = Math.min(r.afterCall ?? 0, C.length - 1);
    out.push({ i, ts: r.ts, used: x.used, unit: x.unit ?? null, capacity: x.capacity ?? null, resetsAt: x.resetsAt ?? null, q: r.resolution?.[w] ?? null, cb: C[Math.max(0, k - 1)], ca: C[k], phase: r.phase });
  });
  return out;
}

/** Step-crossing fit of one automatic window. */
export function fitAutoWindow(run, w, C) {
  const rs = readingsOf(run, w, C);
  const def = windowDef(adapterFor(run.adapter), w);
  const capacity = [...rs].reverse().find((x) => x.capacity > 0)?.capacity ?? def.capacity ?? null;
  const base = { window: w, label: def.label, unit: rs[0]?.unit ?? def.unit, mode: "auto", readings: rs.length, capacity, monthFactor: def.monthFactor ?? null, monthFactorSource: def.monthFactorSource ?? null };
  if (rs.length < 2) return { ...base, usable: false, reason: "fewer than 2 readings" };
  const q = resolutionOf(rs.map((x) => x.used));
  const move = Math.max(...rs.map((x) => x.used)) - Math.min(...rs.map((x) => x.used));
  const Q = q * Math.max(1, Math.ceil(move / q / MAX_LEVELS - 1e-9));
  const priced = rs.map((x) => ({ ts: x.ts, kind: "meter", usd: 0, cb: x.cb, ca: x.ca, rate: { windows: { [w]: { pct: Math.floor(x.used / Q + 1e-9), resetsAt: x.resetsAt } } } }));
  const f = RF.fitWindow(priced, w);
  const out = { ...base, resolution: q, grid: Q, first: rs[0].used, last: rs[rs.length - 1].used, moved: rs[rs.length - 1].used - rs[0].used, epochs: f.epochs?.length ?? 1, resetsAt: f.epochs?.map((e) => e.resetsAt) ?? [] };
  if (!f.usable) return { ...out, usable: false, reason: String(f.reason).replace(/ pp\b/, ` × ${Q} ${base.unit || "units"}`) };
  const u = f.usdPerPp;
  const per = (x) => (x == null ? null : x / Q);
  return {
    ...out,
    usable: true,
    lag: f.lag,
    crossings: f.crossings,
    usdPerUnit: { est: per(u.est), se: per(u.se), ci95: u.ci95 ? u.ci95.map(per) : null, relSe: u.relSe, bounds: u.bounds ? { lo: per(u.bounds.lo), hi: per(u.bounds.hi) } : null, naiveFirstLast: per(u.naiveFirstLast), df: u.df },
    shortSteps: f.shortSteps || [],
    exactlyLinear: u.bounds !== null,
  };
}

/** End-point estimate of one manual window: last "before" reading to last "after" reading. */
export function fitManualWindow(run, w, C) {
  const rs = readingsOf(run, w, C);
  const def = windowDef(adapterFor(run.adapter), w);
  const capacity = [...rs].reverse().find((x) => x.capacity > 0)?.capacity ?? def.capacity ?? null;
  const base = { window: w, label: def.label, unit: def.unit, mode: "manual", readings: rs.length, capacity, monthFactor: def.monthFactor ?? null, monthFactorSource: def.monthFactorSource ?? null };
  const before = rs.filter((x) => x.phase.startsWith("before"));
  const after = rs.filter((x) => x.phase.startsWith("after"));
  if (!before.length || !after.length) return { ...base, usable: false, reason: "needs a reading before and after the run" };
  const a = before[before.length - 1];
  const b = after[after.length - 1];
  const q = Math.max(a.q ?? typedResolution(a.used), b.q ?? typedResolution(b.used));
  const delta = b.used - a.used;
  const usd = b.ca - a.ca;
  const out = { ...base, resolution: q, first: a.used, last: b.used, moved: delta, usdBetween: usd };
  if (delta < 2 * q) return { ...out, usable: false, reason: `meter moved ${round(delta, 6)}, below twice its resolution ${q}: run longer (--target)` };
  const sd = q / Math.sqrt(6);
  const est = usd / delta;
  const ciLoD = delta + Z95 * sd;
  const ciHiD = delta - Z95 * sd;
  return {
    ...out,
    usable: true,
    usdPerUnit: { est, se: (est * sd) / delta, ci95: [usd / ciLoD, ciHiD > 0 ? usd / ciHiD : null], relSe: sd / delta, bounds: { lo: usd / (delta + q), hi: delta > q ? usd / (delta - q) : null } },
  };
}

/** Manual window: the step fit when the run has readings between calls (kit 1.1.0), else the end points. */
export function fitManual(run, w, C) {
  if (!(run.readings || []).some((r) => r.phase === "run" && r.windows?.[w])) return fitManualWindow(run, w, C);
  return { ...fitAutoWindow(run, w, C), mode: "manual" };
}

/** Points of a window reading: % of capacity, or null when the window has no capacity. */
const pctOfWindow = (x) => (x && Number.isFinite(x.used) && x.capacity > 0 ? (100 * x.used) / x.capacity : null);

/**
 * Plan-window readings of a run record as cycle points (kits/lib/cycles.mjs): % of capacity
 * when the window has one, else its own unit; done = calls before the reading.
 */
function cyclePoints(readings, w, C) {
  return readings
    .filter((r) => Number.isFinite(r.windows?.[w]?.used))
    .map((r) => {
      const x = r.windows[w];
      const k = Math.min(r.afterCall ?? 0, C.length - 1);
      return { ts: r.ts, pct: pctOfWindow(x) ?? x.used, usd: C[k], cb: C[Math.max(0, k - 1)], ca: C[k], resetsAt: x.resetsAt ?? null, done: k };
    });
}

/**
 * The stopping rule (tick-aligned whole cycles, kits/lib/cycles.mjs) on a run record so far:
 * readings from index fromIdx (the start reading) on; the stop window (stopWindow, default the
 * primary plan window) decides; every other window without a month factor (5-hour, session), and
 * the primary when another window decides, that every reading since the start carries is fitted
 * and reported in fine[]. The cap counts stop-window points; a window with no capacity has no cap
 * (null usedPp). cycleLength: calls in one workload cycle. capOnly (token-weight arms): no
 * precision stop, the cap alone (armBudget: ARM_POINTS_5H on a finer stop window, else
 * kits/lib/stop.mjs armPlanPoints of the plan window). guardPct (a finer stop window): the
 * run also stops, at once, when the primary window has used that many points (planUsedPp).
 */
export function apiStop({ run, primary, fromIdx = 0, precision = DEFAULT_PRECISION, maxPct = null, cycleLength = 1, capOnly = false, stopWindow = null, guardPct = null }) {
  const sw = stopWindow || primary;
  const sub = { ...run, readings: run.readings.slice(fromIdx) };
  const C = cumulative(run.calls || []);
  const ad = adapterFor(run.adapter);
  const fine = [];
  const names = [...new Set(sub.readings.flatMap((r) => Object.keys(r.windows || {})))];
  for (const w of names) {
    if (w === sw || (w !== primary && windowDef(ad, w).monthFactor)) continue;
    if (sub.readings.every((r) => Number.isFinite(r.windows?.[w]?.used))) fine.push({ window: w, fit: fitAutoWindow(sub, w, C) });
  }
  const capped = sub.readings.every((r) => pctOfWindow(r.windows?.[sw]) != null);
  const d = cycleDecide({ points: cyclePoints(sub.readings, sw, C), cycleLength, done: (run.calls || []).length, precision, maxPct: capped ? maxPct : Infinity, window: sw, fine, capOnly });
  const out = capped ? d : { ...d, usedPp: null };
  if (sw === primary) return out;
  const plan = sub.readings.map((r) => ({ pct: pctOfWindow(r.windows?.[primary]), resetsAt: r.windows?.[primary]?.resetsAt ?? null }));
  const planUsedPp = plan.length && plan.every((x) => x.pct != null) ? usedPp(plan) : null;
  const guarded = !out.stop && guardPct != null && planUsedPp != null && planUsedPp >= guardPct - 1e-9;
  return { ...out, planWindow: primary, planUsedPp, ...(guarded ? { stop: true, reached: false, reason: `+${guardPct} pp of ${primary} reached` } : {}) };
}

/**
 * The finer window a token-weight arm stops on: a 5-hour or session window (no month factor) that
 * the start reading shows in points (a capacity), other than the plan window; "5h" first. Null
 * when there is none (the arm then stops on the plan window).
 */
export function finerWindow(adapter, windows, primary) {
  const names = Object.keys(windows || {}).filter((w) => w !== primary && !windowDef(adapter, w).monthFactor && windows[w]?.capacity > 0 && Number.isFinite(windows[w]?.used));
  return names.find((w) => w === "5h") || names.find((w) => w === "session") || names[0] || null;
}

/**
 * Plan-window points per point of the finer window, { ratio, source }, or null when unknown:
 *   fit      a finished run's result on both windows: pool $ of the finer ÷ pool $ of the plan
 *            window (results: newest first)
 *   stated   the meter's window sizes in one counted unit (MiniMax counts), or the plan's stated $
 *            allowance per window (OpenCode Go: 5h 20% of monthly)
 */
export function windowRatio({ adapter, plan = null, model = null, primary, finer, windows = null, results = [] }) {
  for (const r of results) {
    const a = r?.windows?.[primary]?.poolUsd?.est;
    const b = r?.windows?.[finer]?.poolUsd?.est;
    if (a > 0 && b > 0) return { ratio: b / a, source: `fit ${r.tag}` };
  }
  const p = windows?.[primary];
  const q = windows?.[finer];
  if (p?.capacity > 0 && q?.capacity > 0 && p.unit && p.unit !== "%" && p.unit === q.unit) return { ratio: q.capacity / p.capacity, source: `stated windows (${q.capacity} ÷ ${p.capacity} ${p.unit})` };
  const usd = planAllowance(adapter, plan, model)?.usd;
  if (usd?.[primary] > 0 && usd?.[finer] > 0) return { ratio: usd[finer] / usd[primary], source: `stated windows ($${usd[finer]} ÷ $${usd[primary]})` };
  return null;
}

/**
 * A token-weight arm's budget (cap only) in its stop window.
 *
 * With a finer window (a 5-hour or session window the meter reads): ARM_POINTS_5H points of it, as
 * the Codex kit's arms on the 5-hour meter, with the plan-window guard armPlanPoints (0.625% of a
 * month of the plan's allowance: 2.5 points of a whole-% weekly window, 1.25 of a decimal one,
 * 0.625 of a decimal monthly one). Where windowRatio is known the finer points are cut to what the
 * guard admits (guard ÷ ratio), never under MIN_CAP_TICKS + 1 points (OpenCode Go: 0.625 ÷ 0.2 =
 * 3.1 → 4 points of 5h), and the guard is raised to match. A whole-% monthly plan window has no
 * guard of its own (0.625 points is under one tick): the guard is the finer points × ratio, or,
 * with the ratio unknown, the first plan-window tick (1 point).
 *
 * Without one: the plan-window budget armPlanPoints; on a whole-% monthly window (the opt-in
 * weight set, outside a Full measurement) ARM_POINTS_WHOLE, three ticks.
 *
 * maxOpt (--max-pct) replaces the stop-window points. planPp: the plan-window points the arm is
 * expected to cost (null when unknown; the guard holds either way).
 */
export function armBudget({ finer = null, window = null, decimal = false, ratio = null, maxOpt = null }) {
  const planCap = armPlanPoints({ window, decimal });
  if (!finer) {
    const cap = maxOpt ?? planCap ?? ARM_POINTS_WHOLE;
    return { stopWindow: null, maxPct: cap, guardPct: null, planPp: cap };
  }
  if (ratio == null) {
    const maxPct = maxOpt ?? ARM_POINTS_5H;
    return { stopWindow: finer, maxPct, guardPct: planCap ?? 1, planPp: null };
  }
  const share = planCap ?? ARM_MONTH_SHARE_PCT * (monthFactor(window).perMonth ?? 1);
  const fits = Math.min(ARM_POINTS_5H, Math.max(MIN_CAP_TICKS + 1, share / ratio));
  const maxPct = maxOpt ?? round(fits, 4);
  const guardPct = round(Math.max(planCap ?? 0, maxPct * ratio), 4);
  return { stopWindow: finer, maxPct, guardPct, planPp: round(Math.min(guardPct, maxPct * ratio), 4) };
}

/**
 * Worst case of a Full measurement as a share of the plan's monthly allowance (%): the mixed run's
 * cap (capFor on the plan window) plus its finishing slack, and per weight arm its cap plus the
 * slack when the arm's cycle is longer than one call (with one-call cycles every tick ends a cycle,
 * so the cap stops at the first tick past it). An arm on a finer window costs at most its guard, or
 * (cap + slack) × ratio when that is less. Points convert to month share through the plan window's
 * month factor. optIn: a whole-% monthly plan window with no finer window, whose weight set is
 * outside Full (full is then the mixed run alone). arms: { arm: cycle length in calls }.
 */
export function fullWorstPp({ window = "weekly", decimal = false, finer = false, ratio = null, arms }) {
  const perMonth = monthFactor(window).perMonth ?? 1;
  const share = (pts) => pts / perMonth;
  const standard = share(capFor({ window, decimalKnown: decimal }) + CAP_SLACK_PP);
  const b = armBudget({ finer: finer ? "5h" : null, window, decimal, ratio });
  let pts = 0;
  for (const len of Object.values(arms)) {
    const slack = len > 1 ? CAP_SLACK_PP : 0;
    pts += finer ? (ratio != null ? Math.min(b.guardPct, (b.maxPct + slack) * ratio) : b.guardPct) : b.maxPct + slack;
  }
  const optIn = !finer && !decimal && armPlanPoints({ window, decimal }) == null;
  const weights = share(pts);
  return { standard, weights, optIn, full: optIn ? standard : standard + weights };
}

/** Whole-cycle estimate of a finished run on its plan window, per window unit (a % window: per pp). */
export function runCycles(run, C) {
  const w = run.primary;
  if (!w || !(run.calls || []).length) return null;
  const length = run.stopRule?.cycleLength ?? 1;
  const start = Math.max(0, run.readings.findIndex((r) => r.phase === "before-1"));
  return { window: w, ...cycleResult(cyclePoints(run.readings.slice(start), w, C), { cycleLength: length }) };
}

function poolAndMonth(win) {
  if (!win.usable || !(win.capacity > 0)) return win;
  const u = win.usdPerUnit;
  const pool = { est: u.est * win.capacity, ci95: u.ci95 ? u.ci95.map((x) => (x == null ? null : x * win.capacity)) : null };
  const monthly = win.monthFactor ? { est: pool.est * win.monthFactor, ci95: pool.ci95 ? pool.ci95.map((x) => (x == null ? null : x * win.monthFactor)) : null } : null;
  return { ...win, poolUsd: pool, monthlyApiUsd: monthly };
}

/** Dashboard $ within ±10% of list-price $ counts as the same $. */
export const DASHBOARD_TOLERANCE = 0.1;

const scaleCi = (ci, k) => (ci ? ci.map((x) => (x == null ? null : x * k)) : null);

/**
 * Dollar-allowance plans (adapters.mjs planTable allowanceUsd, recorded in run.allowance): the
 * plan states each window's allowance in its own dashboard $. A read window's pool $ (API $ at
 * list prices of one full window) ÷ its stated $ = list-price $ per dashboard $. The plan window
 * (run.primary) sets that ratio, else the most precise read window; windows the run did not read
 * get stated $ × the ratio (source "derived from <window>"), which assumes one $ counter behind
 * every window. binding: the window whose monthly list-price $ is lowest (windows.mjs
 * bindingWindow). Returns null for plans without a stated $ allowance.
 */
export function allowanceCheck(run, windows) {
  const stated = run.allowance?.usd ?? planAllowance(adapterFor(run.adapter), run.fee?.plan, run.model)?.usd ?? null;
  if (!stated) return null;
  const ad = adapterFor(run.adapter);
  const base = { source: run.allowance?.source ?? planAllowance(ad, run.fee?.plan, run.model)?.source ?? null, dashboardUsd: stated, tolerance: DASHBOARD_TOLERANCE };
  const read = Object.keys(stated).filter((w) => windows[w]?.usable && windows[w].poolUsd);
  if (!read.length) return { ...base, listPerDashboardUsd: null, differs: null, windows: {}, binding: null, reason: `no usable window with a stated $ allowance (${Object.keys(stated).join(", ")})` };
  const rel = (w) => windows[w].usdPerUnit?.relSe ?? Infinity;
  const ref = read.includes(run.primary) ? run.primary : [...read].sort((a, b) => rel(a) - rel(b))[0];
  const ratioOf = (w) => ({ est: windows[w].poolUsd.est / stated[w], ci95: scaleCi(windows[w].poolUsd.ci95, 1 / stated[w]) });
  const ratio = ratioOf(ref);
  const out = {};
  for (const [w, usd] of Object.entries(stated)) {
    const measured = read.includes(w);
    const listUsd = measured ? windows[w].poolUsd : { est: ratio.est * usd, ci95: scaleCi(ratio.ci95, usd) };
    const mf = windowDef(ad, w).monthFactor ?? null;
    out[w] = { dashboardUsd: usd, listUsd, listPerDashboardUsd: measured ? ratioOf(w) : ratio, source: measured ? "measured" : `derived from ${ref}`, monthFactor: mf, monthlyListUsd: mf ? { est: listUsd.est * mf, ci95: scaleCi(listUsd.ci95, mf) } : null };
  }
  const bind = bindingWindow(Object.entries(out).map(([w, a]) => ({ window: w, monthly: a.monthlyListUsd?.est })));
  return { ...base, ratioWindow: ref, listPerDashboardUsd: ratio, differs: Math.abs(ratio.est - 1) > DASHBOARD_TOLERANCE, windows: out, binding: bind?.window ?? null };
}

/**
 * Same-window idle comparison (the Codex kit's rule, rollout-fit.mjs idleChecks): meter change
 * between two readings with no calls between. moved = a rise beyond the API $ of calls recorded
 * between the two readings ÷ the window's fitted $ per unit, plus one meter step (resolution).
 * windows: the fitted windows (for $ per unit; optional).
 */
function idleChecks(run, C, windows = {}) {
  const out = [];
  for (const it of run.idle || []) {
    const a = run.readings[it.from];
    const b = run.readings[it.to];
    if (!a || !b) continue;
    for (const w of Object.keys(a.windows || {})) {
      const x = a.windows[w];
      const y = b.windows?.[w];
      if (!y) continue;
      const reset = x.resetsAt != null && y.resetsAt != null && Math.abs(y.resetsAt - x.resetsAt) > RF.RESET_TOLERANCE_S;
      const q = Math.max(a.resolution?.[w] ?? 0, b.resolution?.[w] ?? 0);
      const at = (r) => C[Math.min(r.afterCall ?? 0, C.length - 1)];
      const usdBetween = at(b) - at(a);
      const fit = windows[w];
      const { ownPp: ownUnits, allowedPp: allowed } = RF.idleAllowance(usdBetween, fit?.usable ? fit.usdPerUnit.est : null, q);
      out.push({ phase: it.phase, window: w, before: x.used, after: y.used, usdBetween, ownUnits, allowed, moved: !reset && y.used - x.used > allowed + 1e-9, reset, minutes: round((b.ts - a.ts) / 60000, 2) });
    }
  }
  return out;
}

const norm = (m) => String(m || "").toLowerCase().replace(/^.*\//, "");
/** A response model matches the requested one when equal or a dated / suffixed variant of it. */
export function modelMatches(requested, got) {
  const r = norm(requested);
  const g = norm(got);
  if (!g) return true;
  return g === r || g.startsWith(`${r}-`) || g.startsWith(`${r}@`) || g.startsWith(`${r}:`) || r.startsWith(`${g}-`);
}

/** Full analysis of a run record → result object (no key, no account data, no prompts). */
export function analyseRun(run) {
  const flags = [];
  const flag = (code, severity, detail) => flags.push({ code, severity, detail });
  // Bailian ratio or percentage: the range across the run's readings decides (adapters.mjs)
  if (run.adapter === "bailian") {
    run = { ...run, readings: (run.readings || []).map((r) => ({ ...r, windows: Object.fromEntries(Object.entries(r.windows || {}).map(([k, w]) => [k, { ...w }])) })) };
    const names = [...new Set(run.readings.flatMap((r) => Object.keys(r.windows)))];
    for (const w of names) {
      const n = reconcileBailian(run.readings.map((r) => r.windows[w]));
      if (n) flag("meter_unit", "info", `${w}: ${n} reading(s) at or below 1 read as % (the run's other readings exceed 1, so the field holds percentages)`);
    }
  }
  const calls = run.calls || [];
  const ok = calls.filter((c) => c.ok);
  const C = cumulative(calls);

  const tokens = { input: 0, uncachedInput: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const usd = { uncachedInput: 0, cachedInput: 0, cacheWrite: 0, output: 0, total: 0 };
  const byProfile = {};
  const models = {};
  let cachedExceeds = 0;
  for (const c of ok) {
    if (!c.usage) continue;
    const u = c.usage;
    tokens.uncachedInput += u.uncached;
    tokens.cachedInput += u.cached;
    tokens.cacheWrite += u.cacheWrite;
    tokens.input += u.uncached + u.cached + u.cacheWrite;
    tokens.output += u.output;
    tokens.reasoning += u.reasoning;
    for (const k of ["uncachedInput", "cachedInput", "cacheWrite", "output"]) usd[k] += c.parts?.[k] ?? 0;
    usd.total += c.usd;
    const p = (byProfile[c.profile] ||= { calls: 0, usd: 0, input: 0, cachedInput: 0, output: 0 });
    p.calls++;
    p.usd += c.usd;
    p.input += u.uncached + u.cached + u.cacheWrite;
    p.cachedInput += u.cached;
    p.output += u.output;
    if (u.cachedExceedsInput) cachedExceeds++;
    const m = c.responseModel ?? "unrecorded";
    (models[m] ||= { calls: 0 }).calls++;
  }

  if (!ok.length) flag("no_calls", "error", "no successful calls");
  const failed = calls.length - ok.length;
  if (failed) flag("call_errors", failed > 0.1 * calls.length ? "error" : "warning", `${failed} of ${calls.length} calls failed (${[...new Set(calls.filter((c) => !c.ok).map((c) => c.status ?? c.error))].join(", ")})`);
  const noUsage = ok.filter((c) => !c.usage).length;
  if (noUsage) flag("no_usage", "error", `${noUsage} responses without a usage field; their tokens are unpriced`);
  const wrong = ok.filter((c) => !modelMatches(run.expectModel || run.model, c.responseModel));
  if (wrong.length) flag("model_mismatch", "error", `${wrong.length} of ${ok.length} responses name another model: ${[...new Set(wrong.map((c) => c.responseModel))].join(", ")} (expected ${run.expectModel || run.model}; pass --expect-model if this is an alias)`);
  if (cachedExceeds) flag("cached_exceeds_input", "warning", `${cachedExceeds} responses report more cached than prompt tokens; priced as uncached prompt tokens only`);
  if (run.price?.source === "--price option") flag("price_from_option", "info", `API price from --price ${run.price.input},${run.price.cachedInput},${run.price.output}`);
  if (run.stopReason === "interrupted") flag("interrupted", "warning", "run stopped with Ctrl-C");
  if (/ceiling|max-/.test(run.stopReason || "")) flag("ceiling", "info", `stopped: ${run.stopReason}`);

  // windows
  const names = [...new Set(run.readings.flatMap((r) => Object.keys(r.windows || {})))];
  const windows = {};
  for (const w of names) windows[w] = poolAndMonth(run.mode === "manual" ? fitManual(run, w, C) : fitAutoWindow(run, w, C));
  // a token-weight arm on a 5-hour or session window (stopRule.planWindow set) moves the plan window
  // a point or two: that window is reported, the arm's own window decides
  const finerArm = !!run.stopRule?.planWindow;
  const decisive = finerArm ? run.stopRule.window : run.primary;
  for (const [w, x] of Object.entries(windows)) {
    const counts = !!x.monthFactor;
    if (x.epochs > 1) flag("window_reset", counts ? "warning" : "info", `${w} reset ${x.epochs - 1}× during the run; one intercept per window`);
    if (x.mode === "manual" && x.epochs == null && x.moved < 0) flag("window_reset", "error", `${w} fell from ${x.first} to ${x.last}: the window reset during the run; rerun inside one window`);
    for (const s of x.shortSteps || []) flag("meter_jump", "error", `${w}: meter ran ahead of the run's usage at ${s.ts}`);
    if (x.usable && x.exactlyLinear === false) flag("not_exactly_linear", "info", `${w}: no single line through every step`);
    if (!x.usable && x.moved >= 0) flag("window_unusable", w === decisive ? "error" : "info", `${w}: ${x.reason}`);
  }
  const idle = idleChecks(run, C, windows);
  for (const it of idle) {
    if (!it.moved) continue;
    const sev = it.phase === "before" || run.mode !== "manual" ? "error" : "warning";
    flag("meter_moved_idle", sev, `${it.window} moved ${it.before} → ${it.after} during the ${it.minutes}-min idle check (${it.phase})${sev === "warning" ? "; the dashboard may lag, the later reading is used" : ""}`);
  }
  if (!(run.idle || []).length) flag("idle_missing", "warning", "no idle checks recorded");
  // stopping rule (kit 1.1.0): a cap stopped the run before ±precision
  const rule = run.stopRule || null;
  if (lowPrecisionDetail(rule) && calls.length) flag("low_precision", "warning", lowPrecisionDetail(rule));

  // dollar-allowance plans: list-price $ of each window's stated allowance
  const allowance = allowanceCheck(run, windows);
  if (allowance?.listPerDashboardUsd) {
    for (const [w, a] of Object.entries(allowance.windows)) if (windows[w] && a.source === "measured") windows[w].allowanceListUsd = a.listUsd;
    const r = allowance.listPerDashboardUsd;
    if (allowance.differs) flag("dashboard_usd_differs", "info", `1 dashboard $ = ${round(r.est, 3)} list-price $ (95% ${r.ci95 ? r.ci95.map((x) => round(x, 3)).join("–") : "—"}), more than ±${Math.round(100 * DASHBOARD_TOLERANCE)}% from 1, on ${allowance.ratioWindow}`);
  } else if (allowance) flag("allowance_unmeasured", "warning", allowance.reason);

  // subsidy
  const candidates = Object.values(windows).filter((x) => x.monthlyApiUsd);
  candidates.sort((a, b) => a.monthlyApiUsd.est - b.monthlyApiUsd.est);
  const bind = candidates[0] || null;
  let subsidy = null;
  const fee = run.fee?.feeUsd ?? null;
  const ab = allowance?.binding ? allowance.windows[allowance.binding] : null;
  if (ab) {
    const m = ab.monthlyListUsd;
    subsidy = {
      window: allowance.binding,
      monthFactor: ab.monthFactor,
      monthFactorSource: windowDef(adapterFor(run.adapter), allowance.binding).monthFactorSource ?? null,
      ci95Label: CI_LABEL,
      definition: `monthly API value = $${ab.dashboardUsd} ${allowance.binding} allowance × ${round(allowance.listPerDashboardUsd.est, 4)} list-price $ per dashboard $ (${allowance.ratioWindow}) × ${ab.monthFactor} (→ month), the lowest over the plan's windows; multiple = monthly ÷ plan fee in USD`,
      monthlyApiUsd: m,
      otherWindows: Object.entries(allowance.windows).filter(([w, a]) => w !== allowance.binding && a.monthlyListUsd).map(([w, a]) => ({ window: w, monthlyApiUsd: a.monthlyListUsd.est })),
      multiple: fee > 0 ? { est: m.est / fee, ci95: m.ci95 ? m.ci95.map((x) => (x == null ? null : x / fee)) : null, sigmaLn: windows[allowance.ratioWindow]?.usdPerUnit?.relSe ?? null } : null,
    };
    if (subsidy.multiple && run.siteRef?.subsidy) {
      const ratio = subsidy.multiple.est / run.siteRef.subsidy;
      subsidy.site = { value: run.siteRef.subsidy, id: run.siteRef.id, level: run.siteRef.level, dataDate: run.siteRef.dataDate, ratio, lnRatio: Math.log(ratio) };
    }
    if (!fee) flag("plan_unknown", "warning", "no --plan: monthly API value only, no subsidy multiple");
  } else if (bind) {
    const m = bind.monthlyApiUsd;
    subsidy = {
      window: bind.window,
      monthFactor: bind.monthFactor,
      monthFactorSource: bind.monthFactorSource ?? null,
      ci95Label: CI_LABEL,
      definition: `monthly API value = $ per ${bind.unit} × ${bind.capacity} (window size) × ${bind.monthFactor} (${bind.label} → month); multiple = monthly ÷ plan fee in USD`,
      monthlyApiUsd: m,
      otherWindows: candidates.slice(1).map((x) => ({ window: x.window, monthlyApiUsd: x.monthlyApiUsd.est })),
      multiple: fee > 0 ? { est: m.est / fee, ci95: m.ci95 ? m.ci95.map((x) => (x == null ? null : x / fee)) : null, sigmaLn: bind.usdPerUnit.relSe } : null,
    };
    if (subsidy.multiple && run.siteRef?.subsidy) {
      const ratio = subsidy.multiple.est / run.siteRef.subsidy;
      subsidy.site = { value: run.siteRef.subsidy, id: run.siteRef.id, level: run.siteRef.level, dataDate: run.siteRef.dataDate, ratio, lnRatio: Math.log(ratio) };
    }
    if (!fee) flag("plan_unknown", "warning", "no --plan: monthly API value only, no subsidy multiple");
  } else if (!flags.some((f) => f.code === "window_unusable" && f.severity === "error")) {
    flag("no_monthly_window", finerArm ? "info" : "error", "no usable window converts to a month (5-hour and session windows do not)");
  }
  const fiveHour = windows["5h"]?.usable && windows.weekly?.usable && windows["5h"].poolUsd && windows.weekly.poolUsd ? { est: windows.weekly.poolUsd.est / windows["5h"].poolUsd.est } : null;

  const sev = new Set(flags.map((f) => f.severity));
  const ts = calls.map((c) => c.t1).filter(Number.isFinite);
  return RFroundDeep({
    schema: RESULT_SCHEMA,
    kitVersion: run.kitVersion,
    tag: run.tag,
    provider: run.provider,
    adapter: run.adapter,
    region: run.region ?? null,
    api: run.api,
    apiHost: run.apiHost,
    meter: { mode: run.mode, endpoint: run.meterEndpoint, primary: run.primary },
    plan: run.fee?.plan ?? null,
    fee: run.fee ?? null,
    model: run.model,
    siteModel: run.siteModel,
    responseModels: models,
    verdict: sev.has("error") ? "contaminated" : sev.has("warning") ? "check" : "clean",
    run: {
      start: run.startedAt,
      end: run.endedAt,
      minutes: ts.length ? (Math.max(...ts) - Math.min(...calls.map((c) => c.t0))) / 60000 : 0,
      calls: calls.length,
      okCalls: ok.length,
      stopReason: run.stopReason,
      maxTokens: run.maxTokens,
    },
    workload: run.workload,
    prices: run.price,
    tokens,
    usd,
    usdShare: usd.total > 0 ? { uncachedInput: usd.uncachedInput / usd.total, cachedInput: usd.cachedInput / usd.total, cacheWrite: usd.cacheWrite / usd.total, output: usd.output / usd.total } : null,
    cacheShare: tokens.input > 0 ? tokens.cachedInput / tokens.input : null,
    byProfile,
    windows,
    cycles: runCycles(run, C),
    fiveHourWindowsPerWeek: fiveHour,
    allowanceListUsd: allowance ? Object.fromEntries(Object.entries(allowance.windows).map(([w, a]) => [w, a.listUsd])) : null,
    allowance,
    subsidy,
    precision: rule ? { target: rule.precision, maxPct: rule.maxPct, reached: !!rule.reached, halfWidthAtStop: rule.halfWidth, stopWindow: rule.stopWindow ?? rule.window, usedPp: rule.usedPp, fine: rule.fine ?? [], halfWidth: relHalfWidth(windows[run.primary]) } : null,
    idle,
    flags,
  });
}

function RFroundDeep(o, d = 6) {
  if (Array.isArray(o)) return o.map((x) => RFroundDeep(x, d));
  if (o && typeof o === "object") {
    const r = {};
    for (const [k, v] of Object.entries(o)) r[k] = RFroundDeep(v, d);
    return r;
  }
  // significant digits: $ per weighted token is ~1e-7
  if (typeof o === "number" && !Number.isInteger(o)) return Number.isFinite(o) ? Number(o.toPrecision(d + 3)) : null;
  return o;
}
