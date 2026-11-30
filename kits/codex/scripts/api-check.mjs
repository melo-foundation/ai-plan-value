/**
 * API billing check (codex-quota api-check): does the OpenAI API bill Codex's zero-cached
 * follow-up calls as uncached input? The ChatGPT meter charges them at weight 0
 * (docs/CODEX-CACHE-MISSES.md), so the reported usage may misstate their cached tokens. Arm-A
 * tasks run through `codex exec` with web search disabled, in a temporary Codex home logged in
 * with the API key only (CODEX_HOME=<temp>, `codex login --with-api-key` reading the key on
 * stdin; verified on codex-cli 0.172.0: auth.json { auth_mode: "apikey", OPENAI_API_KEY },
 * `codex login status` prints "API key configured"). The organization usage endpoint then says
 * how those calls were billed. The user's own Codex home is never read or written. This module
 * holds the parts without side effects: the run order, the run summary, the decisions, the
 * organization usage lookup and the issue link.
 *
 * Organization usage (OPENAI_ADMIN_KEY): GET https://api.openai.com/v1/organization/usage/completions
 * (bucket_width 1m, group_by model; results: input_tokens incl. cached, input_cached_tokens,
 * output_tokens, num_model_requests) and GET /v1/organization/costs (bucket_width 1d only; amount
 * { value, currency }), Authorization: Bearer <admin key>, pages via next_page. Endpoints checked
 * against developers.openai.com (organization usage and costs reference) on 2026-11-29.
 *
 * Zero dependencies (Node ≥ 20).
 */

import * as RF from "./rollout-fit.mjs";
import { dedupe } from "./weights.mjs";
import * as Smoke from "../../lib/smoke.mjs";
import { TASKS_A } from "../workload/tasks.mjs";
import * as BC from "../../lib/billing/core.mjs";

export const API_CHECK_SCHEMA = "codex-quota.api-check/2";
/** Arm-A tasks run: the cheapest five with misses in plus-A1 (≈ $0.33 a round at list prices on GPT-6.2 Sol). */
export const API_TASK_IDS = ["bucket", "calc", "dates", "intervals", "lru"];
export const API_TASKS = API_TASK_IDS.map((id) => TASKS_A.find((t) => t.id === id));
/**
 * Rounds over the five tasks. With web search disabled, 52 of 857 follow-up calls on GPT-6.2 Sol
 * had no cached tokens (plus-A1 40 of 529, controlled test 12 of 328: 3.7–7.6%), at about 4.7
 * follow-up calls and $0.05–0.066 per task (plus-A2 $3.94 over 85 sessions, plus-A1 $7.43 over
 * 114 turns). 4 rounds = 20 tasks ≈ 94 follow-up calls ≈ 3.5–7 zero-cached calls (P(none)
 * 0.1–3%) for $1.00–1.32 at list prices, held to DEFAULT_MAX_USD (a stop near 15 tasks at the
 * dearer rate). The usage endpoint counts tokens exactly, so one zero-cached call of 20k+ resent
 * tokens already separates the two answers. 8 expected calls would take about 9 rounds (≈ $2.30).
 */
export const API_ROUNDS = 4;
export const DEFAULT_MAX_USD = 1;
/** A follow-up call misses when ≥ this many of its resent prefix tokens are reported uncached (one cache block). */
export const MISS_MIN_TOKENS = 1024;
/** Fewest follow-up calls for a "false": none of them missing. */
export const MIN_FOLLOW_UPS = 5;
/** Billing decision: billed tokens must sit within this share of the zero-cached calls' resent tokens of one answer. */
export const BILLING_TOLERANCE = 0.25;

/** Task runs, round by round, so a --max-usd stop still covers every task: [{ task, round, name }]. */
export function apiRunOrder(rounds = API_ROUNDS, tasks = API_TASKS) {
  const out = [];
  for (let r = 1; r <= rounds; r++) for (const task of tasks) out.push({ task, round: r, name: rounds > 1 ? `${task.id}-${r}` : task.id });
  return out;
}
export const OPENAI_BASE = "https://api.openai.com/v1";
export const ENDPOINTS_VERIFIED = { verified: true, source: "developers.openai.com API reference: organization usage (completions) and costs", checked: "2026-11-29" };

/**
 * Summary of the check's rollouts: calls, turns, tokens, API $ at list prices from reported
 * usage, within-turn misses and the decision. missesReportedUncached: true when some follow-up
 * call reports MISS_MIN_TOKENS+ of its resent prefix uncached; false when MIN_FOLLOW_UPS+
 * follow-up calls report none; null otherwise. zeroCached: follow-up calls reporting 0 cached
 * tokens with MISS_MIN_TOKENS+ resent; usdAsUncached / usdAsCached price their resent tokens at
 * the input / cached input rate.
 */
export function summarizeApiRun(sessions, prices, model) {
  const calls = dedupe(sessions.flatMap((s) => s.events.filter((e) => e.kind === "call").map((e) => ({ ...e, file: s.file }))));
  const tokens = { input: 0, cached: 0, uncached: 0, output: 0, reasoning: 0 };
  let apiUsd = 0;
  const misses = { tokens: 0, usd: 0, share: null };
  const zeroCached = { calls: 0, resentTokens: 0, usdAsUncached: 0, usdAsCached: 0 };
  const turns = new Map();
  let followUps = 0;
  let missing = 0;
  let unpriced = 0;
  const planTypes = new Set();
  for (const e of calls) {
    if (e.rate?.planType) planTypes.add(e.rate.planType);
    const price = prices.models?.[e.model] || prices.models?.[model];
    if (!price) {
      unpriced++;
      continue;
    }
    const p = RF.priceCall(e.usage, e.includesReasoning, price);
    tokens.input += p.tokens.input;
    tokens.cached += p.tokens.cached;
    tokens.uncached += p.tokens.uncached;
    tokens.output += p.tokens.output;
    tokens.reasoning += p.tokens.reasoning;
    apiUsd += p.usd;
    misses.tokens += e.miss;
    misses.usd += (e.miss * price.input) / 1e6;
    if (e.turnId) {
      const k = `${e.sessionId ?? e.file}|${e.turnId}`;
      turns.set(k, (turns.get(k) || 0) + 1);
    }
    if (e.turnCall > 0) {
      followUps++;
      if (e.miss >= MISS_MIN_TOKENS) missing++;
      if (e.miss >= MISS_MIN_TOKENS && p.tokens.cached === 0) {
        zeroCached.calls++;
        zeroCached.resentTokens += e.miss;
        zeroCached.usdAsUncached += (e.miss * price.input) / 1e6;
        zeroCached.usdAsCached += (e.miss * price.cachedInput) / 1e6;
      }
    }
  }
  misses.share = apiUsd > 0 ? misses.usd / apiUsd : null;
  const decided = missing > 0 ? true : followUps >= MIN_FOLLOW_UPS ? false : null;
  return {
    missesReportedUncached: decided,
    missShare: misses.share,
    calls: calls.length,
    turns: turns.size,
    turnsWithFollowUps: [...turns.values()].filter((n) => n > 1).length,
    followUpCalls: followUps,
    followUpCallsWithMiss: missing,
    unpricedCalls: unpriced,
    tokens,
    apiUsd,
    misses,
    zeroCached,
    chatgptPlanTypes: [...planTypes].filter((t) => /^[a-z0-9_.-]{1,40}$/.test(t)).sort(),
  };
}

/**
 * How the organization was billed for the zero-cached calls: { verdict: "uncached" | "cached" |
 * "undetermined", reason, zeroCachedCalls, zeroCachedResentTokens, billedUncachedTokens,
 * billedUsd }. Z = the zero-cached calls' resent tokens, tol = BILLING_TOLERANCE × Z,
 * D = reported uncached input − billed uncached input. The billed input total must match the
 * reported one within tol (else other usage shared the window). |D| ≤ tol → "uncached";
 * Z − tol ≤ D ≤ all miss tokens + tol → "cached"; otherwise undetermined. billedUsd prices Z as
 * billed: min(Z, max(0, Z − D)) at the input rate, the rest at the cached input rate.
 */
export function billingVerdict(summary, org, price, { chatgptLogin = false } = {}) {
  const z = summary.zeroCached || { calls: 0, resentTokens: 0 };
  const out = { verdict: "undetermined", reason: null, zeroCachedCalls: z.calls, zeroCachedResentTokens: z.resentTokens, billedUncachedTokens: null, billedUsd: null };
  if (chatgptLogin) return { ...out, reason: "chatgpt_login" };
  if (!org) return { ...out, reason: "no_admin_key" };
  if (!org.usage) return { ...out, reason: "usage_error" };
  if (!(z.calls > 0 && z.resentTokens > 0)) return { ...out, reason: "no_zero_cached_calls" };
  const Z = z.resentTokens;
  const tol = BILLING_TOLERANCE * Z;
  if (Math.abs(org.usage.input - summary.tokens.input) > tol) return { ...out, reason: "other_usage_in_window" };
  const d = summary.tokens.uncached - org.usage.uncached;
  const billedUncachedTokens = Math.max(0, Math.min(Z, Z - d));
  const billed = { billedUncachedTokens, billedUsd: price ? (billedUncachedTokens * price.input + (Z - billedUncachedTokens) * price.cachedInput) / 1e6 : null };
  if (Math.abs(d) <= tol) return { ...out, ...billed, verdict: "uncached", reason: "billed_as_reported" };
  if (d >= Z - tol && d <= (summary.misses?.tokens ?? Z) + tol) return { ...out, ...billed, verdict: "cached", reason: "billed_below_reported" };
  return { ...out, ...billed, reason: "mismatch" };
}

/**
 * The shared billing-check verdicts (kits/lib/billing/core.mjs) per token kind: the rollouts'
 * uncached input, cached input and output (incl. reasoning) at list prices against the
 * organization usage's tokens at the same prices (basis "tokens"), ±BC.TOLERANCE of the batch.
 */
export function kindVerdicts(summary, org, price) {
  const t = summary.tokens;
  const p = { input: price.input, cached: price.cachedInput, write5m: price.input, write1h: price.input, output: price.output };
  const tokens = { uncached: t.uncached, cacheRead: t.cached, write5m: 0, write1h: 0, output: t.output, reasoning: 0, out: t.output };
  const batch = { calls: summary.calls, unpriced: summary.unpricedCalls ? ["unpriced"] : [], byModel: {}, tokens, usd: BC.usdOf(tokens, p) };
  if (!org?.usage) return BC.verdicts(batch, org ? { error: org.usageError || "usage_error" } : { none: true });
  const u = org.usage;
  const kind = (n, rate) => ({ tokens: n, usd: (n * rate) / 1e6 });
  return BC.verdicts(batch, { kinds: { uncached: kind(u.uncached, p.input), cacheRead: kind(u.cached, p.cached), out: kind(u.output, p.output) }, requests: u.requests, basis: "tokens" });
}

/** One line for the console and the issue: the verdict, the zero-cached calls and their billed $. */
export function billingLine(b) {
  const usd = b.billedUsd == null ? "—" : `$${b.billedUsd.toFixed(3)}`;
  const v = b.verdict === "undetermined" ? `undetermined (${b.reason})` : `billed as ${b.verdict}`;
  return `zero-cached calls ${v} · ${b.zeroCachedCalls} calls · ${b.zeroCachedResentTokens} resent tokens · billed ${usd}`;
}

/** Whether `codex login status` output names an API key login (never a ChatGPT one). */
export function isApiKeyLogin(statusText) {
  const s = String(statusText || "");
  return /API key/i.test(s) && !/ChatGPT/i.test(s);
}

async function getPages(url, adminKey, fetchImpl) {
  const out = [];
  let next = null;
  for (let i = 0; i < 20; i++) {
    const u = new URL(url);
    if (next) u.searchParams.set("page", next);
    const res = await fetchImpl(u.toString(), { headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${u.pathname}`);
    const j = await res.json();
    out.push(...(j.data || []));
    if (!j.has_more || !j.next_page) break;
    next = j.next_page;
  }
  return out;
}

/**
 * Organization usage and costs for [startS, endS) (Unix seconds), compared with the reported
 * usage: { usage: { input, cached, uncached, output, requests }, costsUsd (whole UTC days, every
 * project), billedUsdAtList (usage tokens at list prices), uncachedBilledOverReported, ... }.
 * Errors come back as { error } with the HTTP status only.
 */
export async function orgUsage({ adminKey, startS, endS, model, price, reported, base = OPENAI_BASE, fetchImpl = fetch }) {
  const out = { endpoints: ENDPOINTS_VERIFIED, window: { minutes: Math.round((endS - startS) / 60) } };
  try {
    const q = new URLSearchParams({ start_time: String(startS), end_time: String(endS), bucket_width: "1m", limit: "1440" });
    q.append("group_by", "model");
    const buckets = await getPages(`${base}/organization/usage/completions?${q}`, adminKey, fetchImpl);
    const u = { input: 0, cached: 0, output: 0, requests: 0 };
    for (const b of buckets)
      for (const r of b.results || []) {
        if (model && r.model && !String(r.model).startsWith(model)) continue;
        u.input += Number(r.input_tokens) || 0;
        u.cached += Number(r.input_cached_tokens) || 0;
        u.output += Number(r.output_tokens) || 0;
        u.requests += Number(r.num_model_requests) || 0;
      }
    u.uncached = u.input - u.cached;
    out.usage = u;
    if (price) out.billedUsdAtList = ((u.uncached * price.input + u.cached * price.cachedInput + u.output * price.output) / 1e6);
    if (reported) {
      out.reportedUsd = reported.apiUsd;
      out.uncachedBilledOverReported = reported.tokens.uncached > 0 ? u.uncached / reported.tokens.uncached : null;
      out.requestsOverCalls = reported.calls > 0 ? u.requests / reported.calls : null;
    }
  } catch (err) {
    out.usageError = String(err.message).slice(0, 80);
  }
  try {
    const day = 86400;
    const q = new URLSearchParams({ start_time: String(Math.floor(startS / day) * day), end_time: String(Math.ceil(endS / day) * day), bucket_width: "1d", limit: "7" });
    const buckets = await getPages(`${base}/organization/costs?${q}`, adminKey, fetchImpl);
    let usd = 0;
    for (const b of buckets) for (const r of b.results || []) if (String(r.amount?.currency || "usd").toLowerCase() === "usd") usd += Number(r.amount?.value) || 0;
    out.costsUsd = usd;
    out.costsScope = "whole UTC days of the run, every project of the organization";
  } catch (err) {
    out.costsError = String(err.message).slice(0, 80);
  }
  return out;
}

/** Prefilled "Cache miss share" issue URL; the report goes in when the URL fits. */
export function apiCheckIssueUrl(r, { limit = Smoke.URL_LIMIT } = {}) {
  const q = (k, v) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "")}`;
  const share = r.missShare == null ? "—" : `${(100 * r.missShare).toFixed(1)}%`;
  const b = r.billing || { verdict: "undetermined", reason: "no_billing", zeroCachedCalls: 0, zeroCachedResentTokens: 0, billedUsd: null };
  const verdict = b.verdict === "undetermined" ? "undetermined" : `billed ${b.verdict}`;
  const usd = b.billedUsd == null ? "—" : `$${b.billedUsd.toFixed(3)}`;
  const base = [
    q("template", "cache-miss-share.yml"),
    q("title", `[cache-miss-share] codex · api-key · zero-cached ${verdict} · ${b.zeroCachedCalls} calls · ${usd}`),
    q("tool", "codex"),
    q("plan", "API key"),
    q("share", share),
    q("billing", billingLine(b)),
  ];
  const full = `${Smoke.REPO_URL}/issues/new?${[...base, q("report", JSON.stringify(r))].join("&")}`;
  if (full.length <= limit) return { url: full, attach: false };
  return { url: `${Smoke.REPO_URL}/issues/new?${base.join("&")}`, attach: true };
}
