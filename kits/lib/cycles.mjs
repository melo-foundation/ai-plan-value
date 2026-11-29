/**
 * Tick-aligned whole-cycle stopping rule and estimate, shared by every kit (Codex, harness, API
 * plan).
 *
 * Start: the measurement starts at the first plan-window tick (the first reading above the start
 * reading). Cycles: the workload runs in cycles of cycleLength tasks (or calls); cycle j ends when
 * cycleLength × j tasks have finished since that tick. A stop is possible only at a tick: the
 * first tick after a cycle completes. There the estimate is
 *     $/pp = API $ between the first tick and this tick ÷ meter points between them,
 * which counts whole steps of the meter over whole cycles of the workload (no partial cycle with
 * an odd token mix, no half step at either end).
 *
 * Uncertainty: relSe² = fit² + between², where fit is the step fit's relative SE on the readings
 * in the window (meter rounding and noise) and between is the spread of per-cycle $/pp (API $ of
 * the cycle ÷ meter points the cycle moved, read off the tick line by linear interpolation),
 * as a ratio-estimator SE over the n cycles. Half-width = 1.96·fit ⊕ t(n−1)·between; with one
 * cycle there is no between-cycle term (between: null). With one-task (one-call) cycles the two
 * terms measure the same thing: every cycle repeats one prompt shape, so the spread of per-cycle
 * $/pp is the meter's rounding and call noise read off the tick line, which the step fit also
 * carries (its censoring, white-noise and random-walk terms). Adding them counted rounding twice;
 * the half-width is the wider of the two instead (relSe likewise).
 * Precision stop: half-width ≤ precision over at least MIN_PRECISION_CYCLES cycles.
 *
 * Cap only (capOnly: token-weight arms, kits/lib/stop.mjs ARM_POINTS_5H): no precision stop; the
 * run stops at the cap on the named window (window), with the same finishing slack.
 *
 * Cap (maxPct null: kits/lib/stop.mjs capFor on the stop window, from the readings so far: 2.5% of
 * a month of the plan's allowance, so 10 points of a weekly window, 2.5 of a decimal monthly one, 4
 * of a whole-% monthly one (the 3-tick floor), 30 of a daily one, 10 of a window with no month
 * conversion): once the run has used maxPct points since the start, it finishes the current cycle only if
 * the cycle's projected end (points per task so far × tasks left) stays within maxPct +
 * CAP_SLACK_PP; otherwise it stops at once, and the estimate is the one at the last tick after a
 * completed cycle (low precision either way unless that tick met the precision).
 */

import * as RF from "../codex/scripts/rollout-fit.mjs";
import { splitEpochs } from "./epochs.mjs";
import { CAP_SLACK_PP, DEFAULT_PRECISION, capFor, relHalfWidth, usedPp } from "./stop.mjs";

export { CAP_SLACK_PP };
/**
 * Cycles a precision stop needs: 2, so that the interval carries a between-cycle term. On the
 * real Plus run A (GPT-6.2 Sol), one cycle gave 14.04× ±4.5% (fit only) against 13.22× for the
 * whole run: the within-fit interval alone misses the cycle-to-cycle spread.
 */
export const MIN_PRECISION_CYCLES = 2;
const Z95 = 1.959964;
const MAX_LEVELS = 80;
/** Smallest 1-2-5 step ≥ x. */
function niceStep(x) {
  const p = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 2, 5, 10]) if (m * p >= x - 1e-12 * p) return m * p;
  return 10 * p;
}

/**
 * Step fit of points [{ ts, pct, cb, ca, resetsAt }] (cb/ca: cumulative $ before / after the
 * reading's own call; equal between tasks): the Codex fitter on a grid of at most MAX_LEVELS levels.
 */
export function stepFit(points) {
  if (points.length < 2) return { usable: false };
  const q0 = RF.detectStep(points.map((x) => ({ r: x.pct })));
  const pcts = points.map((x) => x.pct);
  const span = Math.max(...pcts) - Math.min(...pcts);
  const q = span / q0 <= MAX_LEVELS ? q0 : Math.max(q0, niceStep(span / MAX_LEVELS));
  const floorQ = (x) => (q === q0 ? x : Math.floor(x / q + 1e-9) * q);
  const priced = points.map((x) => ({ ts: x.ts ?? 0, kind: "meter", usd: 0, cb: x.cb ?? x.usd, ca: x.ca ?? x.usd, rate: { windows: { w: { pct: floorQ(x.pct), resetsAt: x.resetsAt ?? null } } } }));
  return RF.fitWindow(priced, "w");
}

/**
 * Ticks of a plan-window reading list: stale readings dropped and resets bridged, so level L is
 * the points moved since the first reading. points: [{ pct, usd, done, resetsAt?, … }] in time order.
 * Returns kept readings with L, and the indices (into kept) of the ticks.
 */
export function ticksOf(points) {
  const { epochs } = splitEpochs(points, { value: (x) => x.pct });
  const kept = [];
  let base = 0;
  for (const ep of epochs) {
    const first = ep[0].pct;
    for (const x of ep) kept.push({ ...x, L: base + (x.pct - first) });
    base += ep[ep.length - 1].pct - first;
  }
  const ticks = [];
  for (let i = 1; i < kept.length; i++) if (kept[i].L > kept[i - 1].L + 1e-9) ticks.push(i);
  return { kept, ticks };
}

/** $ at a task count: the first kept reading with done ≥ n (its usd). */
const usdAtDone = (kept, n) => kept.find((x) => x.done >= n)?.usd ?? null;
/** Level at a $ amount, on the line through the tick points. */
function levelAt(tickPts, usd) {
  if (usd <= tickPts[0].usd) return tickPts[0].L;
  for (let i = 1; i < tickPts.length; i++) {
    const a = tickPts[i - 1];
    const b = tickPts[i];
    if (usd <= b.usd) return b.usd > a.usd ? a.L + ((b.L - a.L) * (usd - a.usd)) / (b.usd - a.usd) : b.L;
  }
  return tickPts[tickPts.length - 1].L;
}

/**
 * Whole-cycle estimate from the first tick to tick `end` (index into kept), over n complete
 * cycles. Returns { usdPerPp: { est, ci95, relSe, relSeFit, relSeBetween }, halfWidth, cycles,
 * pp, usd, perCycle, from, to }.
 */
function windowEstimate(kept, ticks, end, n0, cycleLength, fit) {
  const t0 = kept[ticks[0]];
  const tz = kept[end];
  const pp = tz.L - t0.L;
  const usd = tz.usd - t0.usd;
  const est = usd / pp;
  const cycles = Math.floor((tz.done - n0) / cycleLength);
  // per-cycle $/pp on the tick line
  const tickPts = ticks.filter((i) => i <= end).map((i) => kept[i]);
  const bounds = [t0.usd];
  for (let j = 1; j < cycles; j++) bounds.push(usdAtDone(kept, n0 + j * cycleLength));
  bounds.push(tz.usd);
  const perCycle = [];
  for (let j = 1; j < bounds.length; j++) {
    const c = bounds[j] - bounds[j - 1];
    const u = levelAt(tickPts, bounds[j]) - levelAt(tickPts, bounds[j - 1]);
    perCycle.push({ usd: c, pp: u });
  }
  let relSeBetween = null;
  if (perCycle.length >= 2) {
    const R = perCycle.reduce((s, x) => s + x.usd, 0) / perCycle.reduce((s, x) => s + x.pp, 0);
    const n = perCycle.length;
    const ubar = perCycle.reduce((s, x) => s + x.pp, 0) / n;
    const ss = perCycle.reduce((s, x) => s + (x.usd - R * x.pp) ** 2, 0);
    relSeBetween = ubar > 0 && R > 0 ? Math.sqrt(ss / (n * (n - 1))) / ubar / R : null;
  }
  const f = fit(kept.slice(ticks[0], end + 1));
  const relSeFit = f?.usable && f.usdPerPp?.relSe != null ? f.usdPerPp.relSe : null;
  const crit = relSeBetween != null ? RF.tCrit(perCycle.length - 1) : null;
  // one-task cycles: the between term is the rounding the fit term already holds; take the wider
  const one = cycleLength === 1 && relSeBetween != null;
  const comb = (a, b) => (one ? Math.max(a, b) : Math.hypot(a, b));
  const halfWidth = relSeFit == null ? null : comb(Z95 * relSeFit, relSeBetween != null ? crit * relSeBetween : 0);
  const relSe = relSeFit == null ? null : comb(relSeFit, relSeBetween ?? 0);
  return {
    from: { done: t0.done, pct: t0.pct },
    to: { done: tz.done, pct: tz.pct },
    cycles,
    pp,
    usd,
    usdPerPp: { est, relSe, relSeFit, relSeBetween, ci95: halfWidth != null ? [est * (1 - halfWidth), est * (1 + halfWidth)] : null },
    halfWidth,
    perCycle: perCycle.map((x) => ({ usd: x.usd, pp: x.pp, usdPerPp: x.pp > 0 ? x.usd / x.pp : null })),
  };
}

/**
 * All candidate stops of a reading list: the first tick after each completed cycle, with the
 * whole-cycle estimate there. points: [{ pct, usd, done, ts?, cb?, ca?, resetsAt? }]. lastOnly:
 * only the last candidate (each estimate refits its window; the rule and the result use the last).
 */
export function cycleCandidates(points, { cycleLength = 1, fit = stepFit, lastOnly = false } = {}) {
  const L = Math.max(1, Math.round(cycleLength || 1));
  const { kept, ticks } = ticksOf(points);
  if (!ticks.length) return { kept, ticks, n0: null, candidates: [] };
  const n0 = kept[ticks[0]].done;
  const out = [];
  let last = 0;
  for (const i of ticks.slice(1)) {
    const c = Math.floor((kept[i].done - n0) / L);
    if (c > last) {
      out.push(i);
      last = c;
    }
  }
  const at = lastOnly ? out.slice(-1) : out;
  return { kept, ticks, n0, candidates: at.map((i) => ({ index: i, ...windowEstimate(kept, ticks, i, n0, L, fit) })) };
}

/**
 * The rule after a new reading. points: plan-window readings since the run's start reading
 * ([{ pct, usd, done, ts?, cb?, ca?, resetsAt? }]); done: tasks finished now; fine: [{ window,
 * fit }] finer windows, reported only. Returns { stop, reached, reason, halfWidth, steps,
 * usedPp, window, fine, cycle, estimate }.
 */
export function cycleDecide({ points, cycleLength = 1, done = null, precision = DEFAULT_PRECISION, maxPct: maxOpt = null, window = null, fine = [], fit = stepFit, capOnly = false }) {
  const maxPct = capFor({ option: maxOpt, window, values: points.map((x) => x.pct) });
  const L = Math.max(1, Math.round(cycleLength || 1));
  const used = points.length && points.every((x) => Number.isFinite(x.pct)) ? usedPp(points.map((x) => ({ pct: x.pct, resetsAt: x.resetsAt ?? null }))) : null;
  const { kept, ticks, n0, candidates } = cycleCandidates(points, { cycleLength: L, fit, lastOnly: true });
  const now = done ?? (points.length ? points[points.length - 1].done : 0);
  const last = candidates[candidates.length - 1] || null;
  // the last candidate is current while no tick has come after it (the run loops decide after a
  // task, whose last reading is rarely the tick itself)
  const atCandidate = !!last && last.index === ticks[ticks.length - 1];
  const fineRows = fine.map((x) => ({ window: x.window, halfWidth: relHalfWidth(x.fit), steps: x.fit?.usable ? x.fit.crossings ?? 0 : 0 }));
  const cycle = { length: L, done: n0 == null ? 0 : Math.max(0, now - n0), cycles: n0 == null ? 0 : Math.floor(Math.max(0, now - n0) / L), startDone: n0 };
  const base = { maxPct, halfWidth: last?.halfWidth ?? null, steps: last ? Math.round(last.pp) : 0, usedPp: used, window, fine: fineRows, cycle, estimate: last, ...(capOnly ? { capOnly: true } : {}) };
  if (!capOnly && atCandidate && last.halfWidth != null && last.halfWidth <= precision && last.perCycle.length >= MIN_PRECISION_CYCLES) return { ...base, stop: true, reached: true, reason: "precision reached" };
  if (used != null && used >= maxPct - 1e-9) {
    // finish the current cycle only if it ends within the slack
    const tz = kept[kept.length - 1];
    const sinceStart = n0 == null ? 0 : tz.done - n0;
    const left = n0 == null ? Infinity : (L - (sinceStart % L)) % L;
    const ppPerTask = n0 != null && sinceStart > 0 ? (tz.L - kept[ticks[0]].L) / sinceStart : null;
    const projected = left === 0 ? used : ppPerTask != null ? used + left * ppPerTask : Infinity;
    if (atCandidate) return { ...base, stop: true, reached: false, reason: `+${maxPct} pp cap reached` };
    // a cycle has completed since the last candidate: wait for its tick inside the slack
    const pending = n0 != null && Math.floor(sinceStart / L) > (last?.cycles ?? 0);
    if (pending && used < maxPct + CAP_SLACK_PP - 1e-9) return { ...base, stop: false, reached: false, reason: null, finishing: true };
    if (projected <= maxPct + CAP_SLACK_PP + 1e-9 && used < maxPct + CAP_SLACK_PP - 1e-9) return { ...base, stop: false, reached: false, reason: null, finishing: true };
    return { ...base, stop: true, reached: false, reason: `+${maxPct} pp cap reached` };
  }
  return { ...base, stop: false, reached: false, reason: null };
}

/** The whole-cycle result of a finished run: the last candidate stop (null when no cycle completed after a tick). */
export function cycleResult(points, { cycleLength = 1, fit = stepFit } = {}) {
  const { candidates, n0 } = cycleCandidates(points, { cycleLength, fit, lastOnly: true });
  const last = candidates[candidates.length - 1] || null;
  if (!last) return { usable: false, cycleLength, reason: n0 == null ? "no meter tick" : "no complete cycle after the first tick" };
  return { usable: true, cycleLength, ...last, index: undefined };
}

/**
 * Between-task readings (harness kit). readings: manifest readings from the first task's start
 * reading on ({ ts, pct, tasksDone, resetsAt, fine? }); cum: cumulative $ (or ACUs) after each
 * task, cum[0] = 0; fit(readings [{ ts, pct, usd, resetsAt }], { window }) → window fit (the
 * fine window's report); cycleLength: tasks in one workload cycle. Returns cycleDecide()'s result.
 */
export function stopCheck({ readings, cum, fit, precision = DEFAULT_PRECISION, maxPct = null, window = null, fineWindow = null, cycleLength = 1 }) {
  const at = (r) => cum[Math.min(r.tasksDone, cum.length - 1)];
  const points = readings.map((r) => ({ ts: Date.parse(r.ts), pct: r.pct, usd: at(r), done: r.tasksDone, resetsAt: r.resetsAt ?? null }));
  const fineRs = fineWindow ? readings.filter((r) => r.fine && Number.isFinite(r.fine.pct)) : [];
  const fine = fineWindow && fineRs.length === readings.length && fineRs.length >= 2 ? [{ window: fineWindow, fit: fit(fineRs.map((r) => ({ ts: Date.parse(r.ts), pct: r.fine.pct, usd: at(r), resetsAt: r.fine.resetsAt ?? null })), { window: fineWindow }) }] : [];
  return cycleDecide({ points, cycleLength, precision, maxPct, window, fine });
}
