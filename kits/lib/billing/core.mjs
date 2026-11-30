/**
 * Billing check core: does a vendor bill a batch of requests at what the tool's own per-call
 * token counts cost at the site's list prices? Pure functions only: pricing per token kind,
 * the verdicts, the budget guard, the scrubbed report and the issue link.
 *
 * Calls are the misses parsers' records (kits/lib/misses/core.mjs callOf): { model, uncached,
 * cachedRead, cacheWrite, write1h, output, reasoning }, disjoint, output without reasoning.
 * Prices are the misses prices { input, cached, output, write5m, write1h } per 1M tokens
 * (kits/lib/misses/prices.mjs: aaPricing; Anthropic writes at 1.25× and 2× input where
 * aaPricing has no write price).
 *
 * Token kinds (KINDS): uncached input, cache read, cache write 5 m, cache write 1 h, output
 * (without reasoning) and reasoning. A billing method reports some of them: "out" is output and
 * reasoning together (every vendor bills reasoning as output and no usage API separates it).
 *
 * Verdict per kind and for the batch total, on $ at list prices:
 *   tol = max(TOLERANCE × the batch's logged $, the method's rounding floor)
 *   |billed − logged| ≤ tol → "matches"; billed − logged > tol → "billed_higher";
 *   logged − billed > tol → "billed_lower"; byPct = (billed − logged) ÷ logged.
 *   "undetermined" with a reason when the method cannot say (see REASONS).
 * Billed $ comes from the method: a cost report or balance in $ is used as is; usage-API token
 * counts are priced at the same list prices (that tests the counts, not the prices: basis
 * "tokens" in the report).
 *
 * Zero dependencies (Node ≥ 20).
 */

import * as Smoke from "../smoke.mjs";
import { scrubReport } from "../misses/report.mjs";

export const SCHEMA = "kit-billing-check/1";
export const TEMPLATE = "billing-check.yml";
/** Share of the batch's logged $ inside which billed and logged $ match. */
export const TOLERANCE = 0.05;
/** A balance or console reading is undetermined when its rounding (both readings) exceeds this share of the batch. */
export const MAX_ROUNDING_SHARE = 0.25;
/** Default --max-usd: the check stops before its logged $ at list prices would pass this. */
export const DEFAULT_MAX_USD = 1;
export const KINDS = ["uncached", "cacheRead", "write5m", "write1h", "output", "reasoning"];
/** Kinds a method may report: the six above, and "out" (output + reasoning). */
export const KIND_LABELS = { uncached: "uncached input", cacheRead: "cache read", write5m: "cache write 5m", write1h: "cache write 1h", output: "output", reasoning: "reasoning", out: "output incl. reasoning", total: "total" };
export const VERDICTS = ["matches", "billed_higher", "billed_lower", "undetermined"];
export const REASONS = {
  none_in_batch: "the batch logged no tokens of this kind and the vendor billed none",
  total_only: "the method gives one $ total, not this kind",
  not_reported: "the method does not report this kind separately",
  with_output: "the method bills reasoning inside output: see output incl. reasoning",
  pending: "the vendor has not recorded the batch yet: run --collect later",
  below_precision: "the balance or console rounding is too coarse for this batch",
  other_usage: "the vendor recorded more requests than the batch made: other use in the window",
  no_billing: "no billing reading (missing admin key, or no reading typed)",
  billing_error: "the billing endpoint returned an error",
  unpriced: "a logged model has no list price on the site",
  no_calls: "the batch logged no calls",
};

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const n0 = (x) => (fin(Number(x)) && Number(x) > 0 ? Number(x) : 0);

/** Logged tokens per kind of calls: { uncached, cacheRead, write5m, write1h, output, reasoning, out }. */
export function tokensOf(calls) {
  const t = { uncached: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0, reasoning: 0 };
  for (const c of calls) {
    const w1h = Math.min(n0(c.write1h), n0(c.cacheWrite));
    t.uncached += n0(c.uncached);
    t.cacheRead += n0(c.cachedRead);
    t.write5m += n0(c.cacheWrite) - w1h;
    t.write1h += w1h;
    t.output += n0(c.output);
    t.reasoning += n0(c.reasoning);
  }
  t.out = t.output + t.reasoning;
  return t;
}

/** $ per kind of a token tally at one model's price (per 1M tokens). */
export function usdOf(t, p) {
  const u = {
    uncached: (n0(t.uncached) * p.input) / 1e6,
    cacheRead: (n0(t.cacheRead) * p.cached) / 1e6,
    write5m: (n0(t.write5m) * p.write5m) / 1e6,
    write1h: (n0(t.write1h) * p.write1h) / 1e6,
    output: (n0(t.output) * p.output) / 1e6,
    reasoning: (n0(t.reasoning) * p.output) / 1e6,
  };
  u.out = u.output + u.reasoning;
  u.total = u.uncached + u.cacheRead + u.write5m + u.write1h + u.out;
  return u;
}

/**
 * The batch at list prices: { byModel: { model: { calls, tokens, usd } }, tokens, usd, calls,
 * unpriced: [model] }. priceOf(call) → price or null (kits/lib/misses/prices.mjs sitePricer).
 */
export function priceBatch(calls, priceOf) {
  const byModel = {};
  const unpriced = new Set();
  for (const c of calls) {
    const m = String(c.model ?? "unrecorded");
    const b = (byModel[m] ||= { calls: 0, list: [], price: undefined });
    b.calls++;
    b.list.push(c);
    if (b.price === undefined) b.price = priceOf(c);
  }
  const tokens = tokensOf([]);
  const usd = usdOf(tokens, { input: 0, cached: 0, write5m: 0, write1h: 0, output: 0 });
  const out = {};
  for (const [m, b] of Object.entries(byModel)) {
    const t = tokensOf(b.list);
    if (!b.price) {
      unpriced.add(m);
      out[m] = { calls: b.calls, tokens: t, usd: null, price: null };
      continue;
    }
    const u = usdOf(t, b.price);
    for (const k of Object.keys(tokens)) tokens[k] += t[k];
    for (const k of Object.keys(usd)) usd[k] += u[k];
    out[m] = { calls: b.calls, tokens: t, usd: u, price: b.price };
  }
  return { calls: calls.length, byModel: out, tokens, usd, unpriced: [...unpriced].sort() };
}

/** Tolerance in $ for a batch: TOLERANCE of its logged $, or the method's rounding floor. */
export function toleranceUsd(batchUsd, roundingUsd = 0) {
  return Math.max(TOLERANCE * batchUsd, roundingUsd || 0);
}

/** One comparison: { verdict, byPct, diffUsd, reason }. */
export function compare(loggedUsd, billedUsd, tol) {
  if (!fin(loggedUsd) || !fin(billedUsd)) return { verdict: "undetermined", byPct: null, diffUsd: null, reason: "no_billing" };
  const d = billedUsd - loggedUsd;
  const byPct = loggedUsd > 0 ? (100 * d) / loggedUsd : null;
  if (Math.abs(d) <= tol) return { verdict: "matches", byPct, diffUsd: d, reason: null };
  return { verdict: d > 0 ? "billed_higher" : "billed_lower", byPct, diffUsd: d, reason: null };
}

const und = (reason, extra = {}) => ({ verdict: "undetermined", byPct: null, diffUsd: null, reason, ...extra });

/**
 * Verdicts of a priced batch against a billing reading.
 *   billed: { kinds?: { <kind>: { tokens?, usd? } }, totalUsd?, roundingUsd?, requests?,
 *             basis: "usd" | "tokens", pending?, error?, none? }
 *   kinds the method reports: billed.kinds keys; "out" stands for output and reasoning.
 * Returns { tolUsd, total: { loggedUsd, billedUsd, verdict, byPct, reason }, kinds: { <kind>:
 * { loggedTokens, loggedUsd, billedTokens, billedUsd, verdict, byPct, reason } } }.
 */
export function verdicts(batch, billed) {
  const loggedTotal = batch.usd.total;
  const tol = toleranceUsd(loggedTotal, billed?.roundingUsd);
  const rows = {};
  const kindsShown = billed?.kinds && (billed.kinds.out ? ["uncached", "cacheRead", "write5m", "write1h", "out", "reasoning"] : KINDS);
  const shown = kindsShown || KINDS;
  const base = (k) => ({ loggedTokens: batch.tokens[k] ?? 0, loggedUsd: batch.usd[k] ?? 0, billedTokens: null, billedUsd: null });
  const whole = (reason) => {
    for (const k of shown) rows[k] = { ...base(k), ...und(reason) };
    return { tolUsd: tol, total: { loggedUsd: loggedTotal, billedUsd: null, ...und(reason) }, kinds: rows, basis: billed?.basis ?? null };
  };
  if (!batch.calls) return whole("no_calls");
  if (batch.unpriced.length) return whole("unpriced");
  if (!billed || billed.none) return whole("no_billing");
  if (billed.error) return whole("billing_error");
  if (billed.pending) return whole("pending");
  if (fin(billed.requests) && billed.requests > batch.calls) return whole("other_usage");
  if (fin(billed.roundingUsd) && loggedTotal > 0 && billed.roundingUsd > MAX_ROUNDING_SHARE * loggedTotal) return whole("below_precision");
  // per kind
  for (const k of shown) {
    const r = base(k);
    const b = billed.kinds?.[k];
    if (!billed.kinds) {
      rows[k] = { ...r, ...und("total_only") };
      continue;
    }
    if (k === "reasoning" && billed.kinds.out) {
      rows[k] = { ...r, ...und("with_output") };
      continue;
    }
    if (!b) {
      rows[k] = { ...r, ...und(r.loggedTokens === 0 ? "none_in_batch" : "not_reported") };
      continue;
    }
    const bt = fin(b.tokens) ? b.tokens : null;
    const bu = fin(b.usd) ? b.usd : null;
    if (r.loggedTokens === 0 && (bt ?? 0) === 0 && (bu ?? 0) <= tol) {
      rows[k] = { ...r, billedTokens: bt, billedUsd: bu, ...und("none_in_batch") };
      continue;
    }
    rows[k] = { ...r, billedTokens: bt, billedUsd: bu, ...compare(r.loggedUsd, bu, tol) };
  }
  let billedTotal = fin(billed.totalUsd) ? billed.totalUsd : null;
  if (billedTotal == null && billed.kinds) {
    const parts = Object.values(billed.kinds).map((b) => b.usd);
    if (parts.every(fin)) billedTotal = parts.reduce((s, x) => s + x, 0);
  }
  return { tolUsd: tol, total: { loggedUsd: loggedTotal, billedUsd: billedTotal, ...compare(loggedTotal, billedTotal, tol) }, kinds: rows, basis: billed.basis ?? null };
}

/** Billed tokens per kind (usage API) → billed.kinds with usd at the batch's list prices, per model. */
export function priceBilledTokens(byModel, priceOfModel) {
  const kinds = {};
  for (const [m, t] of Object.entries(byModel)) {
    const p = priceOfModel(m);
    if (!p) continue;
    const u = usdOf({ ...t, output: t.out ?? t.output ?? 0, reasoning: 0 }, p);
    for (const k of Object.keys(t)) {
      if (!fin(t[k])) continue;
      const usd = k === "out" ? u.output : u[k];
      const row = (kinds[k] ||= { tokens: 0, usd: 0 });
      row.tokens += t[k];
      row.usd += usd;
    }
  }
  return kinds;
}

/**
 * Budget guard: may the next task start? spentUsd: logged $ so far; nextUsd: the next task's
 * estimate (its a-priori ceiling, or the dearest task so far × 1.5). Stops before the cap.
 */
export function mayStart(spentUsd, nextUsd, maxUsd) {
  return spentUsd + nextUsd <= maxUsd;
}

/** Estimate for the next task: the a-priori ceiling until a task has run, then the dearest so far × 1.5. */
export function nextEstimate(taskUsd, prior) {
  return taskUsd.length ? 1.5 * Math.max(...taskUsd) : prior;
}

/** Key scrubber: every occurrence of each secret (6+ characters) becomes [key]. */
export function redactor(secrets) {
  const list = secrets.filter((s) => typeof s === "string" && s.length >= 6);
  return (s) => list.reduce((t, k) => t.split(k).join("[key]"), String(s ?? ""));
}

const pctText = (x) => (x == null ? "" : ` ${x > 0 ? "+" : ""}${x.toFixed(1)}%`);
/** "matches", "billed higher +12.0%", "undetermined (pending)". */
export function verdictText(r) {
  if (r.verdict === "undetermined") return `undetermined (${r.reason})`;
  if (r.verdict === "matches") return `matches${pctText(r.byPct)}`;
  return `${r.verdict.replace("_", " ")}${r.byPct == null ? "" : pctText(r.byPct)}`;
}

/** Console lines of a result. */
export function lines(r) {
  const out = [];
  const usd = (x) => (fin(x) ? `$${x.toFixed(4)}` : "—");
  out.push(`billing-check · ${r.vendor} · ${r.tool} · ${r.method} · ${r.calls} calls · logged $${(r.loggedUsd ?? 0).toFixed(4)} at list prices · billed ${usd(r.verdicts.total.billedUsd)} · tolerance ±${usd(r.verdicts.tolUsd)}`);
  out.push(`  total                    ${verdictText(r.verdicts.total)}`);
  for (const [k, v] of Object.entries(r.verdicts.kinds)) out.push(`  ${(KIND_LABELS[k] || k).padEnd(24)} ${String(v.loggedTokens).padStart(9)} tok  logged ${usd(v.loggedUsd).padStart(9)}  billed ${usd(v.billedUsd).padStart(9)}  ${verdictText(v)}`);
  return out;
}

/** One line for the issue form's verdict field. */
export function summaryLine(r) {
  const kinds = Object.entries(r.verdicts.kinds)
    .filter(([, v]) => v.verdict !== "undetermined")
    .map(([k, v]) => `${KIND_LABELS[k] || k} ${verdictText(v)}`);
  return [`total ${verdictText(r.verdicts.total)}`, ...kinds].join(" · ");
}

/** The report through the misses scrubber with the keys as secrets: counts, $, names only. */
export function finish(report, secrets = []) {
  return scrubReport(report, { secrets });
}

/** Prefilled billing-check issue URL; the report goes in when it fits. */
export function issueUrl(r, { limit = Smoke.URL_LIMIT } = {}) {
  const q = (k, v) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "")}`;
  const base = [
    q("template", TEMPLATE),
    q("title", `[billing-check] ${r.vendor} · ${r.tool} · ${r.model} · ${verdictText(r.verdicts.total)}`),
    q("vendor", r.vendor),
    q("tool", r.tool),
    q("method", r.method),
    q("result", "ran"),
    q("verdict", summaryLine(r)),
  ];
  const full = `${Smoke.REPO_URL}/issues/new?${[...base, q("report", JSON.stringify(r))].join("&")}`;
  if (full.length <= limit) return { url: full, attach: false };
  return { url: `${Smoke.REPO_URL}/issues/new?${base.join("&")}`, attach: true };
}

export const FAILURE_SCHEMA = "kit-billing-check-failure/1";

/**
 * Prefilled billing-check issue URL of a failed check: result "fails" and the reason. The
 * failure report carries counts, the kind, the HTTP status and code, and the model id only.
 */
export function failureIssueUrl(f) {
  const q = (k, v) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "")}`;
  const parts = [
    q("template", TEMPLATE),
    q("title", `[billing-check] ${f.vendor} · ${f.tool} · ${f.model} · fails: ${f.failure}`),
    q("vendor", f.vendor),
    q("tool", f.tool),
    q("method", f.method),
    q("result", "fails"),
    q("reason", f.reason),
    q("report", JSON.stringify(f)),
  ];
  return { url: `${Smoke.REPO_URL}/issues/new?${parts.join("&")}`, attach: false };
}
