/**
 * Billing methods: what the vendor billed for the batch, in the shape core.verdicts() reads.
 *
 *   (a) usage-api  per-kind token counts from the vendor's organization usage API (admin key),
 *                  priced at the batch's list prices (basis "tokens"); per-kind $ from the cost
 *                  API when the whole UTC day holds the batch only (basis "usd").
 *   (b) response   a per-response billed $ field, summed over the batch (basis "usd").
 *   (c) balance    the account balance before and after the batch (basis "usd", total only).
 *   (d) manual     the console spend the user reads before and after (basis "usd", total only).
 *
 * Every fetch sends the key in a header only; errors come back as an EndpointError: the HTTP status
 * and the body for errors.mjs classify, never printed.
 */

import { priceBilledTokens, usdOf } from "./core.mjs";

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** An endpoint's failure: status (null on a network error), json (the error body, never printed), shape (a 200 without the expected fields). */
export class EndpointError extends Error {
  constructor(msg, { status = null, json = null, error = null, shape = false } = {}) {
    super(msg);
    Object.assign(this, { status, json, error, shape });
  }
}

async function getJson(url, headers, fetchImpl) {
  const where = new URL(url).pathname;
  let res;
  try {
    res = await fetchImpl(url, { headers });
  } catch (err) {
    const code = err?.cause?.code || err?.name || "network";
    throw new EndpointError(`${code} on ${where}`, { error: code });
  }
  if (!res.ok) {
    let json = null;
    try {
      json = await res.json();
    } catch {}
    throw new EndpointError(`HTTP ${res.status} from ${where}`, { status: res.status, json });
  }
  try {
    return await res.json();
  } catch {
    throw new EndpointError(`no JSON from ${where}`, { status: res.status, shape: true });
  }
}

/** Usage rows must carry at least one of `fields`: else the endpoint's shape changed. */
function checkRows(rows, fields, where) {
  if (rows.length && !rows.some((r) => r && fields.some((f) => f in r))) throw new EndpointError(`${where}: no ${fields.join(" / ")} in the usage rows`, { status: 200, shape: true });
}

/** Pages of a usage / cost endpoint: data[] over has_more / next_page (OpenAI and Anthropic). */
async function pages(url, headers, fetchImpl, pageParam = "page") {
  const out = [];
  let next = null;
  for (let i = 0; i < 30; i++) {
    const u = new URL(url);
    if (next) u.searchParams.set(pageParam, next);
    const j = await getJson(u.toString(), headers, fetchImpl);
    if (i === 0 && "data_refreshed_at" in j) out.refreshedAt = j.data_refreshed_at;
    out.push(...(j.data || []));
    if (!j.has_more || !j.next_page) break;
    next = j.next_page;
  }
  return out;
}

const modelMatch = (billed, logged) => {
  const b = String(billed || "").toLowerCase();
  const l = String(logged || "").toLowerCase();
  return b === l || b.startsWith(`${l}-`) || l.startsWith(`${b}-`);
};

/** Billed tokens by logged model; billed models no logged model matches go to `unlogged`. */
function assign(rows, loggedModels) {
  const byModel = {};
  const unlogged = {};
  for (const r of rows) {
    const m = loggedModels.find((x) => modelMatch(r.model, x));
    const into = m ? (byModel[m] ||= {}) : (unlogged[String(r.model || "unrecorded")] ||= {});
    for (const [k, v] of Object.entries(r.t)) into[k] = (into[k] || 0) + v;
  }
  return { byModel, unlogged };
}

// ---------------------------------------------------------------------------------------------
// (a) OpenAI organization usage and costs
// ---------------------------------------------------------------------------------------------

/**
 * GET {base}/organization/usage/completions?start_time&end_time&bucket_width=1m&group_by=model
 * (Authorization: Bearer <admin key>): results[] { model, input_tokens (incl. cached and cache
 * writes), input_cached_tokens, input_uncached_tokens (excl. cache writes), input_cache_write_tokens
 * (30 m and 12 h), input_cache_write_30m_tokens (→ write5m) and input_cache_write_12h_tokens (→
 * write1h), output_tokens (incl. reasoning), num_model_requests }; limit max 1440 at 1m.
 * GET {base}/organization/costs?bucket_width=1d&group_by=line_item: results[] { amount: { value,
 * currency (lowercase "usd") }, line_item } for whole UTC days.
 * Fields checked on 2026-11-30 against
 * https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions
 * and …/usage/methods/costs.
 */
export async function openaiUsage({ adminKey, base, startS, endS, models, fetchImpl = fetch }) {
  const h = { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" };
  const q = new URLSearchParams({ start_time: String(startS), end_time: String(endS), bucket_width: "1m", limit: "1440" });
  q.append("group_by", "model");
  const buckets = await pages(`${base}/organization/usage/completions?${q}`, h, fetchImpl);
  const rows = [];
  let requests = 0;
  checkRows(buckets.flatMap((b) => b.results || []), ["input_tokens", "output_tokens"], "organization usage");
  for (const b of buckets)
    for (const r of b.results || []) {
      // input_tokens holds cached and cache-write tokens; input_uncached_tokens excludes writes
      const input = num(r.input_tokens) || 0;
      const cached = num(r.input_cached_tokens) || 0;
      const write = num(r.input_cache_write_tokens) || 0;
      // 30 m → write5m and 12 h → write1h (the short and long kinds); without the split (older
      // responses: the 30 m field "may be absent or null") the whole write count is the 30 m kind
      const w12h = num(r.input_cache_write_12h_tokens) || 0;
      const w30m = num(r.input_cache_write_30m_tokens) ?? Math.max(0, write - w12h);
      const uncached = num(r.input_uncached_tokens) ?? Math.max(0, input - cached - write);
      rows.push({ model: r.model, t: { uncached, cacheRead: cached, write5m: w30m, write1h: w12h, out: num(r.output_tokens) || 0, requests: num(r.num_model_requests) || 0 } });
    }
  const { byModel, unlogged } = assign(rows, models);
  for (const t of Object.values(byModel)) requests += t.requests || 0;
  // whole days: attributable only when the day's usage is the batch's
  const day = 86400;
  const d0 = Math.floor(startS / day) * day;
  const d1 = Math.ceil(endS / day) * day;
  let dayCosts = null;
  try {
    const dq = new URLSearchParams({ start_time: String(d0), end_time: String(d1), bucket_width: "1d", limit: "7" });
    dq.append("group_by", "line_item");
    const cb = await pages(`${base}/organization/costs?${dq}`, h, fetchImpl);
    const uq = new URLSearchParams({ start_time: String(d0), end_time: String(d1), bucket_width: "1d", limit: "7" });
    const ub = await pages(`${base}/organization/usage/completions?${uq}`, h, fetchImpl);
    let dayRequests = 0;
    for (const b of ub) for (const r of b.results || []) dayRequests += num(r.num_model_requests) || 0;
    const kinds = {};
    let total = 0;
    for (const b of cb)
      for (const r of b.results || []) {
        if (String(r.amount?.currency || "usd").toLowerCase() !== "usd") continue;
        const v = num(r.amount?.value) || 0;
        total += v;
        // line_item names for cache writes are not documented: a "write" item is a write kind, 12 h the long one
        const li = String(r.line_item || "").toLowerCase();
        const k = /write/.test(li) ? (/12\s*h/.test(li) ? "write1h" : "write5m") : /cached/.test(li) ? "cacheRead" : /input/.test(li) ? "uncached" : /output/.test(li) ? "out" : null;
        if (k) kinds[k] = (kinds[k] || 0) + v;
      }
    dayCosts = { dayRequests, totalUsd: total, kinds };
  } catch (err) {
    dayCosts = { error: String(err.message).slice(0, 80) };
  }
  return { byModel, unlogged, requests, dayCosts };
}

// ---------------------------------------------------------------------------------------------
// (a) Anthropic Admin API: Usage and Cost Analytics API, the legacy usage and cost report as fallback
// ---------------------------------------------------------------------------------------------

/**
 * Analytics (beta; https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api,
 * checked 2026-11-30), headers x-api-key <admin key>, anthropic-version, anthropic-beta:
 * analytics-usage-cost-2026-08-24:
 *   GET {base}/v1/organizations/analytics/usage?starting_at&ending_at&time_bucket_width=1m&
 *   group_by[]=model&limit=1000: data[] { starting_at, ending_at, group: { model, ... }, usage: {
 *   uncached_input_tokens, cache_read_input_tokens, cache_creation: { ephemeral_5m_input_tokens,
 *   ephemeral_1h_input_tokens }, output_tokens, total_tokens, requests } }, has_more, next_page,
 *   data_refreshed_at (usage after it is missing or partial; null with no data yet). 1m buckets: at
 *   most 24 hours per request; limit 1–1000 rows.
 *   GET {base}/v1/organizations/analytics/cost?…&time_bucket_width=1d&group_by[]=cost_type&
 *   group_by[]=token_type: data[] { group: { cost_type, token_type }, cost: { amount (cents, decimal
 *   string, 6 decimals; after discounts, before credits), list_amount, currency "USD", requests } }.
 *   Data typically refreshes within 4 hours, up to 24.
 * Legacy (https://platform.claude.com/docs/en/manage-claude/usage-cost-api; "remains supported"):
 *   GET {base}/v1/organizations/usage_report/messages?starting_at&ending_at&bucket_width=1m&
 *   group_by[]=model: data[].results[] { model, uncached_input_tokens, cache_read_input_tokens,
 *   cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens }, output_tokens }.
 *   GET {base}/v1/organizations/cost_report?bucket_width=1d&group_by[]=description: data[].results[]
 *   { amount (cents, decimal string), currency, cost_type, token_type, model }. Data typically
 *   within 5 minutes.
 * The analytics endpoints first; the legacy ones when they answer 404, or when their data was not
 * yet refreshed past the window (the legacy report is fresher). `source` names the one read.
 */
const ANALYTICS_BETA = "analytics-usage-cost-2026-08-24";

async function anthropicRows(source, { adminKey, base, startS, endS, d0, d1, fetchImpl }) {
  const iso = (s) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const h = { "x-api-key": adminKey, "anthropic-version": "2023-06-01", ...(source === "analytics" ? { "anthropic-beta": ANALYTICS_BETA } : {}) };
  const qs = (o, groups = []) => {
    const q = new URLSearchParams(o);
    for (const g of groups) q.append("group_by[]", g);
    return q;
  };
  if (source === "analytics") {
    const a = `${base}/v1/organizations/analytics`;
    const usage = await pages(`${a}/usage?${qs({ starting_at: iso(startS), ending_at: iso(endS), time_bucket_width: "1m", limit: "1000" }, ["model"])}`, h, fetchImpl);
    const flat = (rows) => rows.map((r) => ({ model: r?.group?.model ?? null, ...(r?.usage || {}) }));
    const day = async () => ({
      costs: (await pages(`${a}/cost?${qs({ starting_at: iso(d0), ending_at: iso(d1), time_bucket_width: "1d", limit: "1000" }, ["cost_type", "token_type"])}`, h, fetchImpl)).map((r) => ({ amount: r?.cost?.amount, currency: r?.cost?.currency, cost_type: r?.group?.cost_type, token_type: r?.group?.token_type })),
      usage: flat(await pages(`${a}/usage?${qs({ starting_at: iso(d0), ending_at: iso(d1), time_bucket_width: "1d", limit: "1000" })}`, h, fetchImpl)),
    });
    return { usage: flat(usage), refreshedAt: usage.refreshedAt ?? null, day };
  }
  const usage = await pages(`${base}/v1/organizations/usage_report/messages?${qs({ starting_at: iso(startS), ending_at: iso(endS), bucket_width: "1m", limit: "1440" }, ["model"])}`, h, fetchImpl);
  const flat = (buckets) => buckets.flatMap((b) => b.results || []);
  const day = async () => ({
    costs: flat(await pages(`${base}/v1/organizations/cost_report?${qs({ starting_at: iso(d0), ending_at: iso(d1), bucket_width: "1d" }, ["description"])}`, h, fetchImpl)),
    usage: flat(await pages(`${base}/v1/organizations/usage_report/messages?${qs({ starting_at: iso(d0), ending_at: iso(d1), bucket_width: "1d" })}`, h, fetchImpl)),
  });
  return { usage: flat(usage), refreshedAt: null, day };
}

const anthropicTokens = (r) => {
  const cc = r.cache_creation || {};
  return { uncached: num(r.uncached_input_tokens) || 0, cacheRead: num(r.cache_read_input_tokens) || 0, write5m: num(cc.ephemeral_5m_input_tokens) || 0, write1h: num(cc.ephemeral_1h_input_tokens) || 0, out: num(r.output_tokens) || 0 };
};

export async function anthropicUsage({ adminKey, base, startS, endS, models, fetchImpl = fetch }) {
  const day = 86400;
  const o = { adminKey, base, startS, endS, d0: Math.floor(startS / day) * day, d1: Math.ceil(endS / day) * day, fetchImpl };
  let read = null;
  let source = "analytics";
  let notRefreshed = false;
  try {
    read = await anthropicRows("analytics", o);
    notRefreshed = !(read.refreshedAt && Date.parse(read.refreshedAt) / 1000 >= endS);
  } catch (err) {
    if (!(err instanceof EndpointError && err.status === 404)) throw err;
  }
  if (!read || notRefreshed) {
    try {
      read = await anthropicRows("legacy", o);
      source = "legacy";
      notRefreshed = false;
    } catch (err) {
      // the legacy endpoints gone: the analytics reading, pending until refreshed
      if (!(read && err instanceof EndpointError && err.status === 404)) throw err;
    }
  }
  checkRows(read.usage, ["uncached_input_tokens", "output_tokens"], source === "analytics" ? "analytics usage" : "usage report");
  const { byModel, unlogged } = assign(read.usage.map((r) => ({ model: r.model, t: anthropicTokens(r) })), models);
  let dayCosts = null;
  try {
    const d = await read.day();
    const dayTokens = { uncached: 0, cacheRead: 0, write5m: 0, write1h: 0, out: 0 };
    for (const r of d.usage) for (const [k, v] of Object.entries(anthropicTokens(r))) dayTokens[k] += v;
    const kinds = {};
    let total = 0;
    for (const r of d.costs) {
      if (String(r.currency || "USD").toUpperCase() !== "USD") continue;
      const v = (num(r.amount) || 0) / 100; // cents
      total += v;
      const tt = String(r.token_type || "");
      const k = tt === "uncached_input_tokens" ? "uncached" : tt === "cache_read_input_tokens" ? "cacheRead" : /ephemeral_5m/.test(tt) ? "write5m" : /ephemeral_1h/.test(tt) ? "write1h" : tt === "output_tokens" ? "out" : null;
      if (k) kinds[k] = (kinds[k] || 0) + v;
    }
    dayCosts = { dayTokens, totalUsd: total, kinds };
  } catch (err) {
    dayCosts = { error: String(err.message).slice(0, 80) };
  }
  return { byModel, unlogged, requests: null, dayCosts, source, ...(notRefreshed ? { notRefreshed: true } : {}) };
}

/**
 * billed for core.verdicts() from a usage-API reading. The day's costs replace the token basis
 * when the day held the batch only: OpenAI the day's requests equal the batch's calls, Anthropic
 * the day's tokens of every kind are within 1% of the batch's billed tokens.
 */
export function billedFromUsage(u, { batch, priceOfModel, expectCalls }) {
  if (!u) return { none: true };
  if (u.error) return { error: u.error };
  if (u.notRefreshed) return { pending: true, source: u.source ?? null };
  const billedTokens = Object.values(u.byModel).reduce((s, t) => s + (t.uncached || 0) + (t.cacheRead || 0) + (t.write5m || 0) + (t.write1h || 0) + (t.out || 0), 0);
  if (billedTokens === 0) return { pending: true };
  if (fin(u.requests) && u.requests > 0 && u.requests < expectCalls) return { pending: true };
  const strip = Object.fromEntries(Object.entries(u.byModel).map(([m, t]) => [m, Object.fromEntries(Object.entries(t).filter(([k]) => k !== "requests"))]));
  const kinds = priceBilledTokens(strip, priceOfModel);
  for (const k of ["uncached", "cacheRead", "out", ...(Object.values(strip).some((t) => "write5m" in t) ? ["write5m", "write1h"] : [])]) kinds[k] ||= { tokens: 0, usd: 0 };
  const out = { kinds, requests: fin(u.requests) ? u.requests : null, basis: "tokens", unlogged: Object.keys(u.unlogged || {}).sort(), ...(u.source ? { source: u.source } : {}) };
  const dc = u.dayCosts;
  if (dc && !dc.error && fin(dc.totalUsd)) {
    const own =
      fin(dc.dayRequests) ? dc.dayRequests === expectCalls :
      dc.dayTokens ? Object.entries(dc.dayTokens).every(([k, v]) => Math.abs(v - (kinds[k]?.tokens || 0)) <= 0.01 * Math.max(v, 1) + 1) : false;
    out.dayCosts = { attributable: own, totalUsd: dc.totalUsd };
    if (own) {
      for (const [k, v] of Object.entries(dc.kinds)) if (kinds[k]) kinds[k] = { tokens: kinds[k].tokens, usd: v };
      out.totalUsd = dc.totalUsd;
      out.basis = "usd";
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// (b) per-response billed $
// ---------------------------------------------------------------------------------------------

/** billed from per-response cost fields: every call must carry one. */
export function billedFromResponses(calls) {
  if (!calls.length) return { none: true };
  if (!calls.every((c) => fin(c.billedUsd))) return { none: true };
  return { totalUsd: calls.reduce((s, c) => s + c.billedUsd, 0), basis: "usd" };
}

// ---------------------------------------------------------------------------------------------
// (c) balance
// ---------------------------------------------------------------------------------------------

/**
 * A balance reading { amount, currency } through the vendor's balance spec { url, headers(key),
 * parse(json) → { amount, currency } }.
 */
export async function readBalance(spec, { key, url = spec.url, region = null, fetchImpl = fetch }) {
  const j = await getJson(url, spec.headers(key), fetchImpl);
  const r = spec.parse(j);
  if (!r || !fin(r.amount)) throw new EndpointError("balance: no balance field in the response", { status: 200, shape: true });
  const cur = r.currency || spec.currency?.[region || "default"] || spec.currency?.default || "USD";
  return { amount: r.amount, currency: String(cur).toUpperCase() };
}

/** USD of an amount in `currency`, at the site's USD/CNY rate for CNY. */
export function toUsd(amount, currency, cnyPerUsd) {
  if (currency === "USD") return amount;
  if (currency === "CNY" && fin(cnyPerUsd) && cnyPerUsd > 0) return amount / cnyPerUsd;
  return null;
}

/**
 * billed from two balance (or console) readings. precision: the reading's step in its currency
 * (0.01 for two decimals); roundingUsd = 2 steps (both readings). spend: true when the readings
 * are spend totals (they rise), false for balances (they fall).
 */
export function billedFromReadings(before, after, { precision, cnyPerUsd = null, spend = false }) {
  if (!before || !after) return { none: true };
  if (before.currency !== after.currency) return { error: "currency changed between readings" };
  const delta = spend ? after.amount - before.amount : before.amount - after.amount;
  const usd = toUsd(delta, before.currency, cnyPerUsd);
  const roundingUsd = toUsd(2 * precision, before.currency, cnyPerUsd);
  if (usd == null || roundingUsd == null) return { error: `no USD rate for ${before.currency}` };
  if (!(delta > 0)) return { pending: true };
  return { totalUsd: usd, roundingUsd, basis: "usd", currency: before.currency, fx: before.currency === "USD" ? null : cnyPerUsd };
}

/** A typed console reading: "12.34", "$12.34", "¥12.34", "12.34 CNY" → { amount, currency }, or null. */
export function parseReading(text, defaultCurrency = "USD") {
  const t = String(text ?? "").trim().replace(/,/g, "");
  const m = t.match(/^(\$|¥|￥)?\s*(\d+(?:\.\d+)?)\s*(usd|cny|rmb)?$/i);
  if (!m) return null;
  const cur = m[1] === "$" ? "USD" : m[1] ? "CNY" : m[3] ? (m[3].toUpperCase() === "USD" ? "USD" : "CNY") : defaultCurrency;
  return { amount: Number(m[2]), currency: cur, decimals: (m[2].split(".")[1] || "").length };
}

export { usdOf };
