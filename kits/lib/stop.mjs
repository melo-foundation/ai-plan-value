/**
 * Stopping rule shared by every kit (Codex, API plan, harness): after every meter reading, refit;
 * stop when the 95% interval of the fitted API $ (or ACUs) per meter point is within ±precision of
 * the estimate with at least MIN_STOP_STEPS meter steps, or when the run has used maxPct points of
 * the plan's window since the start, whichever comes first. Only the plan window (the one that
 * carries the subsidy) decides: a finer window (a 5-hour meter next to the weekly one) is fitted and
 * reported, but its interval says nothing about the subsidy's, so it never stops a run. A cap stop
 * finishes the run normally; the analysis flags it low_precision.
 *
 * The fit itself is the kit's own (each kit's readings carry cumulative $ differently): decide()
 * takes window fits that expose usable, crossings and usdPerPp (or usdPerUnit) { est, ci95 }.
 * stopCheck() is the between-task form (harness kit): readings with the cumulative $ after each
 * task and the kit's fit function (harness lib/fit.mjs fitReadings). No imports: every kit, and
 * the Codex fitter itself, can load this file.
 *
 * Manual readings: whole-% meters read every 5 tasks almost never reach ±10% and hit the cap at
 * ±30–99%, while reading after every task usually reaches it, so manualEvery() asks after every
 * task unless the meter's resolution is known to be finer than 1 point.
 */

export const DEFAULT_PRECISION = 0.1;
export const DEFAULT_MAX_PCT = 5;
export const DEFAULT_CEILING_PCT = 85;
export const MIN_STOP_STEPS = 3;

/** Meter points used across readings: rises summed, falls (window resets) skipped. */
export function usedPp(readings) {
  let s = 0;
  for (let i = 1; i < readings.length; i++) if (readings[i].pct > readings[i - 1].pct) s += readings[i].pct - readings[i - 1].pct;
  return s;
}

/** 95% half-width ÷ estimate of a window fit ({ usable, usdPerPp | usdPerUnit }), or null when there is no interval. */
export function relHalfWidth(fit) {
  const b = fit?.usable ? fit.usdPerPp ?? fit.usdPerUnit : null;
  if (!b?.ci95 || b.ci95[0] == null || b.ci95[1] == null || !(b.est > 0)) return null;
  return (b.ci95[1] - b.ci95[0]) / 2 / b.est;
}

/**
 * The rule on fitted windows. tests: [{ window, fit, plan? }] (or [{ window, halfWidth, steps,
 * plan? }]); plan: true marks the plan window, the only one that can stop the run on precision
 * (with one test and no plan mark, that test is the plan window). The others come back in fine[]
 * for the report. used: plan-window points used since the start (null when the window has no %
 * scale: no cap). Returns { stop, reached, reason, halfWidth, steps, usedPp, window, fine }.
 */
export function decide({ tests, used, precision = DEFAULT_PRECISION, maxPct = DEFAULT_MAX_PCT }) {
  const rows = tests.map((t) => {
    const halfWidth = t.fit ? relHalfWidth(t.fit) : t.halfWidth ?? null;
    const steps = t.fit ? (t.fit.usable ? t.fit.crossings ?? 0 : 0) : t.steps ?? 0;
    return { window: t.window, plan: !!t.plan, halfWidth, steps, ok: halfWidth != null && halfWidth <= precision && steps >= MIN_STOP_STEPS };
  });
  // the plan window carries the subsidy, so only its precision can stop a run
  const best = rows.find((x) => x.plan) || (rows.length === 1 ? rows[0] : null) || { window: null, halfWidth: null, steps: 0, ok: false };
  const fine = rows.filter((x) => x !== best).map(({ window, halfWidth, steps }) => ({ window, halfWidth, steps }));
  const base = { halfWidth: best.halfWidth, steps: best.steps, usedPp: used, window: best.window, fine };
  if (best.ok) return { ...base, stop: true, reached: true, reason: "precision reached" };
  if (used != null && used >= maxPct - 1e-9) return { ...base, stop: true, reached: false, reason: `+${maxPct} pp cap reached` };
  return { ...base, stop: false, reached: false, reason: null };
}

/**
 * Between-task readings (harness kit). readings: manifest readings from the first task's start
 * reading on ({ ts, pct, tasksDone, resetsAt, fine? }); cum: cumulative $ (or ACUs) after each
 * task, cum[0] = 0; fit(readings [{ ts, pct, usd, resetsAt }], { window }) → window fit.
 * Returns decide()'s result.
 */
export function stopCheck({ readings, cum, fit, precision = DEFAULT_PRECISION, maxPct = DEFAULT_MAX_PCT, window = null, fineWindow = null }) {
  const at = (r) => cum[Math.min(r.tasksDone, cum.length - 1)];
  const toFit = (rs, pick) => rs.map((r) => ({ ts: Date.parse(r.ts), pct: pick(r).pct, usd: at(r), resetsAt: pick(r).resetsAt ?? null }));
  const tests = [{ window, plan: true, fit: fit(toFit(readings, (r) => r), { window }) }];
  // the fine window is reported only when every reading since the start has it
  const fine = fineWindow ? readings.filter((r) => r.fine && Number.isFinite(r.fine.pct)) : [];
  if (fineWindow && fine.length === readings.length && fine.length >= 2) tests.unshift({ window: fineWindow, fit: fit(toFit(fine, (r) => r.fine), { window: fineWindow }) });
  return decide({ tests, used: usedPp(readings), precision, maxPct });
}

/**
 * Tasks (or calls) between manual readings: --every when given; otherwise after every task unless
 * the meter's resolution (in meter points) is known and finer than 1 point, then `fine`.
 */
export function manualEvery({ every = null, resolution = null, fine = 5 } = {}) {
  if (every != null) return every;
  return resolution != null && resolution > 0 && resolution < 1 ? fine : 1;
}

/** "±12.3%" */
export const pctText = (x) => `±${Math.round(x * 1000) / 10}%`;

/** The low_precision flag detail for a run's stopRule, or null when the rule was reached (or absent). */
export function lowPrecisionDetail(rule) {
  if (!rule || rule.reached) return null;
  return `95% interval ${rule.halfWidth == null ? "not reached" : pctText(rule.halfWidth)} of the estimate on the ${rule.stopWindow ?? rule.window} meter at the stop; target ${pctText(rule.precision)}`;
}

/** Stop rule record kept in a run manifest; update() copies a decide() result into it. */
export function ruleRecord({ precision, maxPct, window, fineWindow = null, extra = {} }) {
  return { precision, maxPct, minSteps: MIN_STOP_STEPS, window, fineWindow, ...extra, reached: false, halfWidth: null, steps: 0, usedPp: 0, stopWindow: null, fine: [] };
}
/** stopWindow is always the plan window; fine: the finer windows' intervals, reported only. */
export function updateRule(rule, st) {
  return Object.assign(rule, { reached: st.reached, halfWidth: st.halfWidth, steps: st.steps, usedPp: st.usedPp, stopWindow: st.window, fine: st.fine ?? [] });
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
