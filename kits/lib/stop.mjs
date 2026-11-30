/**
 * Stopping rule shared by every kit (Codex, API plan, harness): the tick-aligned whole-cycle rule
 * in kits/lib/cycles.mjs (cycleDecide, stopCheck). This file holds its constants and the pieces
 * every kit and the Codex fitter load without a cycle: usedPp, relHalfWidth, the manifest record
 * and the low_precision text. Subsidy runs (Codex arms A and B, plain API plan runs, harness runs)
 * stop on the plan window (the one that carries the subsidy): a finer window (a 5-hour meter next
 * to the weekly one) is fitted and reported, never stops them. A cap stop finishes the run
 * normally; the analysis flags it low_precision.
 *
 * Token-weight arms stop on a fixed budget of the finest meter instead (cap only, no precision
 * stop): ARM_POINTS_5H points of a 5-hour meter, ARM_POINTS_WEEKLY of the weekly one where the
 * plan has no 5-hour meter (ChatGPT Pro). Weights are ratios inside one window, and on five real
 * Plus runs the 5-hour ÷ weekly points ratio stayed at 6.37–6.49, so the finer meter carries the
 * same weights at about 1/6 of the weekly cost; the joint fit still reports the weekly weights and
 * compares the two windows. Their precision comes from replicate sets (kits/lib/token-weights.mjs
 * poolSets), not from a longer arm: the review's simulation put the arm-level spread near 3%,
 * which no single arm can average out. The API plan kit stops its arms the same way where the
 * meter reads a 5-hour or session window, with a plan-window guard; elsewhere on a short
 * plan-window budget (ARM_POINTS_WHOLE, ARM_POINTS_DECIMAL).
 *
 * Manual readings: whole-% meters read every 5 tasks almost never reach ±10% and hit the cap at
 * ±30–99%, while reading after every task usually reaches it, so manualEvery() asks after every
 * task unless the meter's resolution is known to be finer than 1 point.
 */

import { splitEpochs } from "./epochs.mjs";
import { monthFactor } from "./windows.mjs";

export const DEFAULT_PRECISION = 0.1;
/**
 * Budget of a Standard subsidy run: a share of the plan's monthly allowance, used as a ceiling (the
 * ±10% whole-cycle precision stop still drives the run). 2.5% of a month is 10 points of a weekly
 * window (× 4 weekly pools a month, kits/lib/windows.mjs) and 2.5 points of a monthly one. A Full
 * measurement is two Standard runs, at most twice that.
 */
export const BUDGET_MONTH_SHARE_PCT = 2.5;
/**
 * Fewest meter ticks the cap must leave room for: a whole-% meter too coarse to show MIN_CAP_TICKS
 * ticks inside the month-share cap (a monthly whole-% meter: 2.5 points) gets MIN_CAP_TICKS + 1
 * points instead (the start reading sits up to one point below true use), so the run can still
 * cross two whole steps for the precision stop.
 */
export const MIN_CAP_TICKS = 3;
/**
 * Cap on a daily window, in points of one day: 2.5% of a month is 70 points of a daily pool (× 28,
 * kits/lib/windows.mjs), most of a day's allowance; 30 points leaves the day usable.
 */
export const DAILY_MAX_PCT = 30;
/** Cap when the window has no month conversion (5-hour, session, unknown): points of that window. */
export const UNKNOWN_WINDOW_MAX_PCT = 10;
/**
 * Plan-window guard of one token-weight arm, as a share of the plan's monthly allowance: 0.625% of a
 * month, 2.5 points of a weekly window (kits/lib/stop.mjs armPlanPoints).
 */
export const ARM_MONTH_SHARE_PCT = 0.625;

/**
 * Points past the cap a run may go to finish the current cycle (kits/lib/cycles.mjs cycleDecide).
 * One constant for the rule, the dry-run stop lines (CAP_SLACK_TEXT) and the README wording (a
 * test compares them).
 */
export const CAP_SLACK_PP = 1;
/** The cap's finishing slack as every stop line and README states it. */
export const CAP_SLACK_TEXT = `plus up to ${CAP_SLACK_PP} pp to finish a cycle`;

/** True when every reading is a whole number (a whole-percent meter). */
export const wholePercent = (values) => values.length > 0 && values.every((v) => Number.isFinite(v) && Math.abs(v - Math.round(v)) < 1e-9);

/**
 * The basis of a window's default cap: { monthSharePct, perMonth, floorTicks, base }. base: the
 * month share in points of the window (BUDGET_MONTH_SHARE_PCT × the window's month factor), null
 * when the window has no month conversion.
 */
export function capBasis(window) {
  const perMonth = window == null ? null : monthFactor(window).perMonth;
  return { monthSharePct: BUDGET_MONTH_SHARE_PCT, perMonth, floorTicks: MIN_CAP_TICKS, base: perMonth == null ? null : BUDGET_MONTH_SHARE_PCT * perMonth };
}

/**
 * The cap in points of the stop window: --max-pct (option) when given, else BUDGET_MONTH_SHARE_PCT
 * of a month in that window's points (weekly 10, monthly 2.5); on a daily window at most
 * DAILY_MAX_PCT; on a whole-% meter at least MIN_CAP_TICKS + 1 (monthly whole-% 4); a window with
 * no month conversion UNKNOWN_WINDOW_MAX_PCT. Whole-% or decimal: decimalKnown (the meter's stated
 * resolution is finer than a point), else the readings (values; none yet: whole-%).
 */
export function capFor({ option = null, window = null, values = [], decimalKnown = false } = {}) {
  if (option != null) return option;
  const { base } = capBasis(window);
  if (base == null) return UNKNOWN_WINDOW_MAX_PCT;
  const whole = !decimalKnown && (values.length === 0 || wholePercent(values));
  let cap = monthFactor(window).base === "daily" ? Math.min(base, DAILY_MAX_PCT) : base;
  if (whole) cap = Math.max(cap, MIN_CAP_TICKS + 1);
  return cap;
}

/**
 * Cap for the stop line: "+3 pp" for --max-pct 3; else the window's defaults: "+10 pp" (weekly),
 * "+4 pp (+2.5 on a decimal meter)" (monthly), "+30 pp" (daily).
 */
export function capText(option, window = null) {
  if (option != null) return `+${option} pp`;
  const whole = capFor({ window, values: [] });
  const dec = capFor({ window, decimalKnown: true });
  return whole === dec ? `+${whole} pp` : `+${whole} pp (+${dec} on a decimal meter)`;
}

/**
 * Plan-window guard of one token-weight arm (API plan kit), in points of the plan window:
 * ARM_MONTH_SHARE_PCT of a month (weekly 2.5 points); on a decimal meter of a window shorter than
 * a month half that (weekly 1.25, ARM_POINTS_DECIMAL); a decimal monthly window 0.625. Null on a
 * whole-% window where that is under one tick (monthly whole-%): the guard then comes from the
 * finer window's points × windowRatio, else the first plan-window tick (api-plan fit.mjs
 * armBudget). A window with no month conversion: ARM_POINTS_WHOLE / ARM_POINTS_DECIMAL.
 */
export function armPlanPoints({ window = null, decimal = false } = {}) {
  const perMonth = window == null ? null : monthFactor(window).perMonth;
  if (perMonth == null) return decimal ? ARM_POINTS_DECIMAL : ARM_POINTS_WHOLE;
  const pts = ARM_MONTH_SHARE_PCT * perMonth;
  if (decimal) return perMonth > 1 ? pts / 2 : pts;
  return pts >= 1 ? pts : null;
}
export const DEFAULT_CEILING_PCT = 85;
/** Token-weight arm budget: points of the 5-hour meter, cap only. */
export const ARM_POINTS_5H = 8;
/** Token-weight arm budget where the plan has no 5-hour meter: points of the weekly meter, cap only. */
export const ARM_POINTS_WEEKLY = 3;
/**
 * API plan kit, token-weight arms on a plan window with no month conversion (no automatic 5-hour or
 * session window to stop on; with one, the arms stop on ARM_POINTS_5H of it and the plan window's
 * armPlanPoints is a guard), and the opt-in weight set of a monthly whole-% plan with no finer
 * window: the four arms (cache, input, output, reasoning) share ARM_PLAN_BUDGET_WHOLE points of a
 * whole-% plan window. On a weekly window this equals armPlanPoints (0.625% of a month = 2.5 points).
 *
 * Precision trade-off: 10 ÷ 4 = 2.5 points an arm. On a whole-% meter the cap is met at the third
 * tick after the start reading: three level crossings, two whole steps between them, the fewest
 * the joint fit takes per run (token-weights.mjs MIN_STEPS; at two crossings an arm adds no
 * degree of freedom and the fit is unusable). The start reading sits up to one point below true
 * use, so three ticks cost 2–3 points of the limit, 2.5 on average. Two steps put the rounding
 * of the end readings (SD 1 ÷ √6 ≈ 0.41 point, ≈ 16% of 2.5 points) far above the 3% arm-level
 * term, so one set's weights are provisional with wide intervals (single_set); the 8-point arms
 * this replaces cost 32% of the limit for a set that was provisional all the same. Pooled sets
 * from several contributors (token-weights.mjs poolSets) narrow the interval; one person's quota
 * does not.
 */
export const ARM_PLAN_BUDGET_WHOLE = 10;
/** Weight arms that make up one set (the write arm, Anthropic-style APIs only, is a fifth). */
export const ARMS_PER_SET = 4;
/** Token-weight arm budget on a whole-% plan window (API plan kit): 2.5 points, three ticks (see ARM_PLAN_BUDGET_WHOLE). */
export const ARM_POINTS_WHOLE = ARM_PLAN_BUDGET_WHOLE / ARMS_PER_SET;
/**
 * Token-weight arm budget on a decimal plan window (API plan kit; some reading is not a whole
 * number): half the whole-% arm budget, 2.5 × ½ = 1.25 points. At a 0.1-point resolution that is
 * 13 ticks; the end-reading rounding (SD 0.04 point, ≈ 3.3% of 1.25) is about the arm-level term,
 * against 1.4% at the earlier 3 points: the same trade as on whole-% meters, smaller.
 */
export const ARM_POINTS_DECIMAL = ARM_POINTS_WHOLE / 2;
/** Fewest steps for a usable fit (and for the Codex hours cap). */
export const MIN_STOP_STEPS = 3;
/**
 * Cycles a precision stop needs (kits/lib/cycles.mjs): 2, so that the interval carries a
 * between-cycle term. On the real Plus run A (GPT-6.2 Sol), one cycle gave 14.04× ±4.5% (fit only)
 * against 13.22× for the whole run: the within-fit interval alone misses the cycle-to-cycle spread.
 */
export const MIN_PRECISION_CYCLES = 2;
/** What a result's 95% interval covers: the fit on this workload's token mix, not other workloads. */
export const CI_LABEL = "fit precision for this workload (excludes the workload effect)";

/**
 * Meter points used across readings ({ pct, resetsAt? }): the rise inside each window epoch,
 * summed; stale readings (a fall inside one resets_at, kits/lib/epochs.mjs) do not count.
 */
export function usedPp(readings) {
  const { epochs } = splitEpochs(readings, { value: (x) => x.pct });
  return epochs.reduce((s, ep) => s + (ep[ep.length - 1].pct - ep[0].pct), 0);
}

/** 95% half-width ÷ estimate of a window fit ({ usable, usdPerPp | usdPerUnit }), or null when there is no interval. */
export function relHalfWidth(fit) {
  const b = fit?.usable ? fit.usdPerPp ?? fit.usdPerUnit : null;
  if (!b?.ci95 || b.ci95[0] == null || b.ci95[1] == null || !(b.est > 0)) return null;
  return (b.ci95[1] - b.ci95[0]) / 2 / b.est;
}

/**
 * Tasks (or calls) between manual readings: --every when given; otherwise after every task unless
 * the meter's resolution (in meter points) is known and finer than 1 point, then `fine`.
 */
export function manualEvery({ every = null, resolution = null, fine = 5 } = {}) {
  if (every != null) return every;
  return resolution != null && resolution > 0 && resolution < 1 ? fine : 1;
}

/** Stop-rule line for the run log: "±10% over whole 20-task cycles, at a weekly meter tick". */
export function precisionText(precision, windowWord = "meter", cycleLength = null, unit = "task") {
  return `±${Math.round(precision * 100)}% over whole ${cycleLength > 1 ? `${cycleLength}-${unit} ` : ""}cycles (2+), at a ${windowWord} tick`;
}

/** "±12.3%" */
export const pctText = (x) => `±${Math.round(x * 1000) / 10}%`;

/**
 * Why a run's stopRule missed the precision stop, or null when the rule was reached, is cap only
 * (a token-weight arm) or absent. An interval wider than the target names its width; a run that
 * stopped with an interval but too few whole cycles names the count (its interval may already be
 * inside the target, so its width would read as a pass); no interval at all says so. Otherwise the run
 * stopped (cap, hours, ceiling) away from the tick its last whole-cycle estimate sits on.
 * Returns { kind: "wide" | "cycles" | "none" | "tick", text, short }: short is the run-log form.
 */
export function lowPrecisionReason(rule) {
  if (!rule || rule.reached || rule.capOnly) return null;
  const win = rule.stopWindow ?? rule.window;
  const target = pctText(rule.precision ?? DEFAULT_PRECISION);
  const hw = rule.halfWidth;
  if (hw != null && hw > (rule.precision ?? DEFAULT_PRECISION)) {
    return { kind: "wide", text: `95% interval ${pctText(hw)} of the estimate on the ${win} meter at the stop; target ${target}`, short: `${pctText(hw)} at the stop; target ${target}` };
  }
  if (hw == null) return { kind: "none", text: `95% interval not reached on the ${win} meter at the stop; target ${target}`, short: `no 95% interval at the stop; target ${target}` };
  const min = rule.minCycles ?? MIN_PRECISION_CYCLES;
  const cycles = rule.estimate?.cycles ?? rule.cycles ?? null;
  if (cycles != null && cycles < min) {
    const c = `${cycles} whole cycle${cycles === 1 ? "" : "s"} at the stop`;
    return { kind: "cycles", text: `${c} on the ${win} meter; a precision stop needs ${min}`, short: `${c}; a precision stop needs ${min}` };
  }
  const t = `stopped between ${win} meter ticks; ${pctText(hw)} at the last whole-cycle tick`;
  return { kind: "tick", text: t, short: t };
}

/** The low_precision flag detail for a run's stopRule (lowPrecisionReason), or null. */
export function lowPrecisionDetail(rule) {
  return lowPrecisionReason(rule)?.text ?? null;
}

/** Stop rule record kept in a run manifest; update() copies a decide() result into it. */
/**
 * Share of the plan's monthly allowance that usedPp points of window are (points × 100 ÷ the
 * window's points per month), or null when the window has no month conversion.
 */
export function monthSharePct(usedPoints, window) {
  const perMonth = window == null ? null : monthFactor(window).perMonth;
  if (perMonth == null || !Number.isFinite(usedPoints)) return null;
  return Math.round((usedPoints / perMonth) * 1e4) / 1e4;
}

/**
 * Stop rule record kept in a run manifest; update() copies a decide() result into it. capBasis:
 * the month share, month factor and tick floor the default cap comes from (capFor);
 * usedMonthSharePct: the points used as a share of the plan's monthly allowance (null on a window
 * with no month conversion, such as a token-weight arm's 5-hour window).
 */
export function ruleRecord({ precision, maxPct, window, fineWindow = null, cycleLength = null, capOnly = false, extra = {} }) {
  const { monthSharePct: share, perMonth, floorTicks } = capBasis(window);
  return { rule: capOnly ? "fixed budget (cap only)" : "tick-aligned whole cycles", precision, maxPct, capSlackPp: CAP_SLACK_PP, minCycles: MIN_PRECISION_CYCLES, cycleLength, window, fineWindow, capBasis: { monthSharePct: share, perMonth, floorTicks }, ...(capOnly ? { capOnly: true } : {}), ...extra, reached: false, halfWidth: null, steps: 0, usedPp: 0, usedMonthSharePct: perMonth == null ? null : 0, stopWindow: null, fine: [] };
}
/**
 * stopWindow: the window the rule ran on (the plan window for subsidy runs; for token-weight arms
 * the finest meter, kits/lib/stop.mjs ARM_POINTS_5H); fine: the other windows' intervals, reported only.
 */
export function updateRule(rule, st) {
  const w = st.window ?? rule.window;
  return Object.assign(rule, {
    reached: st.reached,
    halfWidth: st.halfWidth,
    steps: st.steps,
    usedPp: st.usedPp,
    usedMonthSharePct: monthSharePct(st.usedPp, w),
    stopWindow: st.window,
    fine: st.fine ?? [],
    ...(st.maxPct != null ? { maxPct: st.maxPct } : {}),
    ...(st.cycle ? { cycles: st.cycle.cycles, cycleTasks: st.cycle.done } : {}),
    ...(st.estimate ? { estimate: { usdPerPp: st.estimate.usdPerPp.est, ci95: st.estimate.usdPerPp.ci95, cycles: st.estimate.cycles, from: st.estimate.from, to: st.estimate.to } } : {}),
  });
}

/**
 * Overall precision of a token-weight fit: each fit run's own stop (its stopRule, reported only),
 * and per window the 95% half-width ÷ estimate of the scale and of every fitted weight, for the
 * joint fit (windows) and for the sets pooled (pooled, kits/lib/token-weights.mjs poolSets).
 * worst: the widest of the window's scale and identified weights; reached: 2+ sets pooled and
 * some pooled window's worst within ±target. A single set never reaches: its interval carries an
 * assumed arm-level term, not a measured one.
 */
export function weightsPrecision({ windows, runs, target = DEFAULT_PRECISION, pooled = null }) {
  const rel = (est, ci) => (ci && ci[0] != null && ci[1] != null && est > 0 ? (ci[1] - ci[0]) / 2 / est : null);
  const out = {};
  for (const [w, x] of Object.entries(windows)) {
    if (!x.usable) continue;
    const kinds = {};
    for (const [k, v] of Object.entries(x.weights || {})) if (!v.fixed && v.est != null) kinds[k] = rel(v.est, v.ci95);
    const scale = rel(x.scale?.usdPerUnit, x.scale?.ci95);
    const ident = Object.entries(kinds).filter(([k]) => x.weights[k].identified).map(([, v]) => v);
    const all = [scale, ...ident];
    const worst = all.some((v) => v == null) ? null : Math.max(...all);
    out[w] = { scale, kinds, worst };
  }
  const fitRuns = runs.filter((r) => r.role === "fit").map((r) => ({ tag: r.tag, arm: r.arm, set: r.set ?? null, capOnly: !!r.stopRule?.capOnly, reached: r.stopRule ? !!r.stopRule.reached : null, halfWidth: r.stopRule?.halfWidth ?? null, stopWindow: r.stopRule ? r.stopRule.stopWindow ?? r.stopRule.window : null, lowPrecision: lowPrecisionDetail(r.stopRule) }));
  const pool = {};
  for (const [w, x] of Object.entries(pooled?.windows || {})) {
    if (!x.usable) continue;
    const kinds = {};
    for (const [k, v] of Object.entries(x.weights || {})) if (!v.fixed && v.est != null) kinds[k] = rel(v.est, v.ci95);
    const scale = rel(x.scale?.usdPerUnit, x.scale?.ci95);
    const ident = Object.entries(kinds).filter(([k]) => x.weights[k].identified).map(([, v]) => v);
    const all = [scale, ...ident];
    pool[w] = { sets: x.sets, scale, kinds, worst: all.some((v) => v == null) ? null : Math.max(...all) };
  }
  const reached = Object.values(pool).some((x) => x.sets >= 2 && x.worst != null && x.worst <= target);
  return { target, reached, sets: pooled?.sets?.length ?? null, runs: fitRuns, windows: out, pooled: pool, definition: "95% half-width ÷ estimate; worst = the widest of the scale and the identified weights; reached = 2+ sets pooled and a pooled window's worst within the target" };
}

/** "precision target ±10% · 2 sets · reached · 5h worst ±6.1% · weekly worst ±18%" for weightsPrecision() (pooled windows when there are any). */
export function weightsPrecisionLine(p) {
  const pc = (x) => (x == null ? "—" : pctText(x));
  const rows = p.pooled && Object.keys(p.pooled).length ? p.pooled : p.windows;
  const sets = p.sets != null ? ` · ${p.sets} set${p.sets === 1 ? "" : "s"}` : "";
  return `precision target ${pctText(p.target)}${sets} · ${p.reached ? "reached" : "not reached"} · ${Object.entries(rows).map(([w, x]) => `${w} worst ${pc(x.worst)}`).join(" · ") || "no usable window"}`;
}
