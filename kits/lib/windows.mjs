/**
 * Window → month factors, shared by every kit (Codex, harness, API plan). One table so every kit
 * converts a quota window to a month the way the site does. No imports.
 *
 * monthly API value = API $ of one full window × perMonth. Entries:
 *   monthly, 30d  × 1    the window is the month.
 *   weekly, 7d    × 4    site convention, Fei2411 "×4周": monthly value = 4 weekly pools
 *                        (scripts/refresh-data.mjs and every Fei2411 weekly cell; the Codex kit's
 *                        subsidy definition).
 *   daily         × 28   on the site's weekly basis: 7 daily pools = the most a daily cap admits in
 *                        a week, × 4 weeks. The site never prices a plan on its daily window: Devin
 *                        Pro (daily + weekly) and Google AI (weekly + 5h) are read on the weekly
 *                        meter, where the weekly pool binds (Fei2411 Devin Pro checkpoints: daily
 *                        13%→17% = $15.72/day, × 7 = $110/week, far above the $31.45 weekly pool).
 *                        So a daily window only counts when it runs out before the weekly one.
 *   5h, session   none   rolling windows: fitted and reported, never converted.
 *
 * Kits that read several windows take the window whose monthly value is lowest: the one that runs
 * out first (bindingWindow).
 */

const WEEKLY_SOURCE = 'site convention: Fei2411 "×4周", monthly value = 4 weekly pools (scripts/refresh-data.mjs)';

export const MONTH_FACTORS = {
  monthly: { perMonth: 1, source: "the window is the month" },
  "30d": { perMonth: 1, source: "30-day window = the month" },
  weekly: { perMonth: 4, source: WEEKLY_SOURCE },
  "7d": { perMonth: 4, source: WEEKLY_SOURCE },
  daily: { perMonth: 28, perWeek: 7, source: `daily pool × 7 = weekly basis (the most a daily cap admits in a week), then × 4: ${WEEKLY_SOURCE}` },
  "5h": { perMonth: null, source: "rolling 5-hour window: no month conversion" },
  session: { perMonth: null, source: "session window: no month conversion" },
};

/** Base name of a window id: "weekly-input" → "weekly", "weekly-1" → "weekly", "7d" → "7d". */
export function baseWindow(name) {
  const s = String(name || "");
  if (MONTH_FACTORS[s]) return s;
  const head = s.split(/[-\s_]/)[0];
  return MONTH_FACTORS[head] ? head : s;
}

/** { window, base, perMonth, source } for a window id; perMonth null when the window does not convert. */
export function monthFactor(name) {
  const base = baseWindow(name);
  const f = MONTH_FACTORS[base];
  return { window: name, base, perMonth: f?.perMonth ?? null, source: f?.source ?? "unknown window: no month conversion" };
}

/** Harness adapter windows map: windowsOf("weekly", "5h") → { weekly: { perMonth: 4, source }, "5h": { perMonth: null, source } }. */
export function windowsOf(...names) {
  return Object.fromEntries(names.map((n) => [n, { perMonth: monthFactor(n).perMonth, source: monthFactor(n).source }]));
}

/** Text of the conversion: "100 × weekly $/pp × 4 (site convention …)". */
export function conversionText(name, unitText = "$/pp") {
  const f = monthFactor(name);
  if (f.perMonth == null) return `${name}: no month conversion`;
  return `100 × ${name} ${unitText} × ${f.perMonth} (${f.source})`;
}

/**
 * The window that runs out first: of candidates [{ window, monthly (API $ per month) }] with a
 * month value, the lowest. Returns the candidate or null.
 */
export function bindingWindow(candidates) {
  const ok = candidates.filter((c) => Number.isFinite(c?.monthly) && c.monthly > 0);
  ok.sort((a, b) => a.monthly - b.monthly);
  return ok[0] || null;
}

/** Longest of several window ids by their pool length (5h < daily < weekly < monthly), or null. */
const ORDER = ["5h", "session", "daily", "weekly", "7d", "monthly", "30d"];
export function longestWindow(names) {
  const known = names.map(baseWindow).filter((n) => ORDER.includes(n));
  if (!known.length) return null;
  return known.sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a))[0];
}
