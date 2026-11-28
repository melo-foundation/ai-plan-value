/**
 * Stuck automatic meter: a route that answers but never moves (Antigravity's quota call returning
 * remainingFraction 1 on every read, google-antigravity/antigravity-cli issue 387). The run would
 * fit a flat line and report an endless subsidy, so the kit drops to manual readings instead.
 *
 * Test: since the run's first reading, every automatic reading shows the same plan-window % (and
 * the same fine-window % where one is read), at least `minReadings` of them, while the run's API $
 * passed the limit: `factor` × the $ that `stepPp` meter points should cost at the site's rate for
 * the plan and model (subsidy × fee ÷ (100 × windows per month)), and never less than `minUsd`.
 * Without a site rate the limit is `fallbackUsd`.
 */

export const STUCK_DEFAULTS = { stepPp: 0.1, factor: 4, minUsd: 1, fallbackUsd: 5, minReadings: 3 };

/** API $ per meter point implied by the site's multiple for the plan and model, or null. */
export function siteUsdPerPp({ siteMultiple, feeUsd, windowsPerMonth }) {
  if (!(siteMultiple > 0 && feeUsd > 0 && windowsPerMonth > 0)) return null;
  return (siteMultiple * feeUsd) / (100 * windowsPerMonth);
}

/** The API $ the run may spend with a flat meter before it counts as stuck. */
export function stuckLimitUsd(usdPerPp, opts = {}) {
  const o = { ...STUCK_DEFAULTS, ...opts };
  if (!(usdPerPp > 0)) return o.fallbackUsd;
  return Math.max(o.minUsd, o.factor * o.stepPp * usdPerPp);
}

/**
 * readings: manifest readings since the start ({ pct, tasksDone, mode, fine? }); cum: cumulative
 * API $ after each task (cum[0] = 0). Returns null, or { pct, usd, limitUsd, readings } when stuck.
 */
export function stuckMeter({ readings, cum, usdPerPp = null, opts = {} }) {
  const o = { ...STUCK_DEFAULTS, ...opts };
  const auto = readings.filter((r) => r.mode === "auto");
  if (auto.length < o.minReadings || auto.length !== readings.length) return null;
  const first = auto[0];
  const same = (a, b) => a != null && b != null && Math.abs(a - b) < 1e-9;
  if (!auto.every((r) => same(r.pct, first.pct))) return null;
  if (first.fine && !auto.every((r) => same(r.fine?.pct, first.fine.pct))) return null;
  const at = (r) => cum[Math.min(r.tasksDone, cum.length - 1)] ?? 0;
  const usd = at(auto[auto.length - 1]) - at(first);
  const limitUsd = stuckLimitUsd(usdPerPp, o);
  return usd > limitUsd ? { pct: first.pct, usd, limitUsd, readings: auto.length } : null;
}
