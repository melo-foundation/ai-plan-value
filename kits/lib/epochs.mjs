/**
 * Window epochs of one meter's readings, shared by every kit (Codex fitter, token-weight fit,
 * stopping rule). No imports.
 *
 * A window resets when its resets_at moves by more than RESET_TOLERANCE_S. A reading below the
 * previous one inside the same resets_at is not a reset: with several task streams in parallel
 * (the Codex kit runs up to 6, the token-weight arms 2–3) each stream's rollout carries the meter
 * as it was when that stream's call started, so readings merged in time order can come out of
 * order. Such a reading is stale and is dropped.
 *
 * Readings with no resets_at (typed manual readings, meters without a reset time) fall back on the
 * size of the fall: a fall of at most STALE_STEPS reading steps that the next LOOKAHEAD readings
 * climb back from is stale; any other fall is a reset.
 */

export const RESET_TOLERANCE_S = 600;
export const STALE_STEPS = 2;
export const LOOKAHEAD = 3;

/** Largest of 1, 0.5, 0.25, 0.1, 0.05, 0.01 … 1e-6 that divides every value. */
function stepOf(values) {
  for (const q of [1, 0.5, 0.25, 0.1, 0.05, 0.01, 0.001, 1e-4, 1e-5, 1e-6]) if (values.every((v) => Math.abs(v / q - Math.round(v / q)) < 1e-6)) return q;
  return 1e-6;
}

/**
 * readings: [{ resetsAt (s or null), … }] in time order; value(x) the reading (default x.r).
 * Returns { epochs: [[reading]], stale: [reading], falls: [pp] }: epochs in order, each
 * non-decreasing; falls[n] = how far stale[n] sat below the reading kept before it.
 */
export function splitEpochs(readings, { value = (x) => x.r, q = null } = {}) {
  const step = q ?? stepOf(readings.map(value).filter(Number.isFinite));
  const epochs = [];
  const stale = [];
  const falls = [];
  let cur = [];
  for (let j = 0; j < readings.length; j++) {
    const x = readings[j];
    const prev = cur[cur.length - 1];
    if (!prev) {
      cur.push(x);
      continue;
    }
    const known = prev.resetsAt != null && x.resetsAt != null;
    if (known && Math.abs(x.resetsAt - prev.resetsAt) > RESET_TOLERANCE_S) {
      epochs.push(cur);
      cur = [x];
      continue;
    }
    const fall = value(prev) - value(x);
    if (fall > 1e-12) {
      let isStale = known;
      if (!known && fall <= STALE_STEPS * step + 1e-12) {
        const ahead = readings.slice(j + 1, j + 1 + LOOKAHEAD);
        isStale = !ahead.length || ahead.some((y) => value(y) >= value(prev) - 1e-12);
      }
      if (isStale) {
        stale.push(x);
        falls.push(fall);
        continue;
      }
      epochs.push(cur);
      cur = [x];
      continue;
    }
    cur.push(x);
  }
  if (cur.length) epochs.push(cur);
  return { epochs, stale, falls };
}
