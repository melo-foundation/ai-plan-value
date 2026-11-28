/**
 * Stopping rule shared by every kit (Codex, API plan, harness): the tick-aligned whole-cycle rule
 * in kits/lib/cycles.mjs (cycleDecide, stopCheck). This file holds its constants and the pieces
 * every kit and the Codex fitter load without a cycle: usedPp, relHalfWidth, the manifest record
 * and the low_precision text. Only the plan window (the one that carries the subsidy) decides: a
 * finer window (a 5-hour meter next to the weekly one) is fitted and reported, never stops a run.
 * A cap stop finishes the run normally; the analysis flags it low_precision.
 *
 * Manual readings: whole-% meters read every 5 tasks almost never reach ±10% and hit the cap at
 * ±30–99%, while reading after every task usually reaches it, so manualEvery() asks after every
 * task unless the meter's resolution is known to be finer than 1 point.
 */

import { splitEpochs } from "./epochs.mjs";

export const DEFAULT_PRECISION = 0.1;
/** Cap for meters with decimal resolution (some reading is not a whole number). */
export const DEFAULT_MAX_PCT = 5;
/** Cap for whole-percent meters (ChatGPT weekly, whole-% dashboards): two whole cycles need the room. */
export const DEFAULT_MAX_PCT_WHOLE = 10;

/** Cap for the stop line: "+3 pp" for --max-pct 3; "+10 pp (+5 on a decimal meter)" by default. */
export function capText(option) {
  return option != null ? `+${option} pp` : `+${DEFAULT_MAX_PCT_WHOLE} pp (+${DEFAULT_MAX_PCT} on a decimal meter)`;
}

/** True when every reading is a whole number (a whole-percent meter). */
export const wholePercent = (values) => values.length > 0 && values.every((v) => Number.isFinite(v) && Math.abs(v - Math.round(v)) < 1e-9);

/**
 * The cap in plan-window points: --max-pct when given, else DEFAULT_MAX_PCT_WHOLE on a
 * whole-percent meter and DEFAULT_MAX_PCT on a meter with decimal resolution (from the readings).
 */
export function maxPctFor(option, values) {
  if (option != null) return option;
  return wholePercent(values) ? DEFAULT_MAX_PCT_WHOLE : DEFAULT_MAX_PCT;
}
export const DEFAULT_CEILING_PCT = 85;
/** Fewest steps for a usable fit (and for the Codex hours cap). */
export const MIN_STOP_STEPS = 3;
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

/** The low_precision flag detail for a run's stopRule, or null when the rule was reached (or absent). */
export function lowPrecisionDetail(rule) {
  if (!rule || rule.reached) return null;
  return `95% interval ${rule.halfWidth == null ? "not reached" : pctText(rule.halfWidth)} of the estimate on the ${rule.stopWindow ?? rule.window} meter at the stop; target ${pctText(rule.precision)}`;
}

/** Stop rule record kept in a run manifest; update() copies a decide() result into it. */
export function ruleRecord({ precision, maxPct, window, fineWindow = null, cycleLength = null, extra = {} }) {
  return { rule: "tick-aligned whole cycles", precision, maxPct, capSlackPp: 1, minCycles: 2, cycleLength, window, fineWindow, ...extra, reached: false, halfWidth: null, steps: 0, usedPp: 0, stopWindow: null, fine: [] };
}
/** stopWindow is always the plan window; fine: the finer windows' intervals, reported only. */
export function updateRule(rule, st) {
  return Object.assign(rule, {
    reached: st.reached,
    halfWidth: st.halfWidth,
    steps: st.steps,
    usedPp: st.usedPp,
    stopWindow: st.window,
    fine: st.fine ?? [],
    ...(st.maxPct != null ? { maxPct: st.maxPct } : {}),
    ...(st.cycle ? { cycles: st.cycle.cycles, cycleTasks: st.cycle.done } : {}),
    ...(st.estimate ? { estimate: { usdPerPp: st.estimate.usdPerPp.est, ci95: st.estimate.usdPerPp.ci95, cycles: st.estimate.cycles, from: st.estimate.from, to: st.estimate.to } } : {}),
  });
}

/**
 * Overall precision of a token-weight fit: each fit run's own stop (its stopRule), and per window
 * the 95% half-width ÷ estimate of the scale and of every fitted weight. worst: the widest of the
 * window's scale and identified weights; reached: every fit run reached ±target and some window's
 * worst is within it.
 */
export function weightsPrecision({ windows, runs, target = DEFAULT_PRECISION }) {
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
  const fitRuns = runs.filter((r) => r.role === "fit").map((r) => ({ tag: r.tag, arm: r.arm, reached: r.stopRule ? !!r.stopRule.reached : null, halfWidth: r.stopRule?.halfWidth ?? null, stopWindow: r.stopRule ? r.stopRule.stopWindow ?? r.stopRule.window : null }));
  const reached = fitRuns.length > 0 && fitRuns.every((r) => r.reached) && Object.values(out).some((x) => x.worst != null && x.worst <= target);
  return { target, reached, runs: fitRuns, windows: out, definition: "95% half-width ÷ estimate; worst = the widest of the scale and the identified weights" };
}

/** "precision target ±10% · reached · 5h worst ±6.1% · weekly worst ±18%" for weightsPrecision(). */
export function weightsPrecisionLine(p) {
  const pc = (x) => (x == null ? "—" : pctText(x));
  return `precision target ${pctText(p.target)} · ${p.reached ? "reached" : "not reached"} · ${Object.entries(p.windows).map(([w, x]) => `${w} worst ${pc(x.worst)}`).join(" · ") || "no usable window"}`;
}
