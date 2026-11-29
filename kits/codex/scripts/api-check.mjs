/**
 * API billing check (codex-quota api-check): does Codex on an OpenAI API key report within-turn
 * cache misses as uncached input, as it does on a ChatGPT login? Five arm-A tasks run through
 * `codex exec` in a temporary Codex home logged in with the API key only (CODEX_HOME=<temp>,
 * `codex login --with-api-key` reading the key on stdin; verified on codex-cli 0.172.0: auth.json
 * { auth_mode: "apikey", OPENAI_API_KEY }, `codex login status` prints "API key configured").
 * The user's own Codex home is never read or written. This module holds the parts without side
 * effects: the run summary, the decision, the organization usage lookup and the issue link.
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

export const API_CHECK_SCHEMA = "codex-quota.api-check/1";
/** Arm-A tasks run: the cheapest five with misses in plus-A1 (≈ $0.33 at list prices on GPT-6.2 Sol). */
export const API_TASK_IDS = ["bucket", "calc", "dates", "intervals", "lru"];
export const API_TASKS = API_TASK_IDS.map((id) => TASKS_A.find((t) => t.id === id));
export const DEFAULT_MAX_USD = 1;
/** A follow-up call misses when ≥ this many of its resent prefix tokens are reported uncached (one cache block). */
export const MISS_MIN_TOKENS = 1024;
/** Fewest follow-up calls for a "false": none of them missing. */
export const MIN_FOLLOW_UPS = 5;
export const OPENAI_BASE = "https://api.openai.com/v1";
export const ENDPOINTS_VERIFIED = { verified: true, source: "developers.openai.com API reference: organization usage (completions) and costs", checked: "2026-11-29" };

/**
 * Summary of the check's rollouts: calls, turns, tokens, API $ at list prices from reported
 * usage, within-turn misses and the decision. missesReportedUncached: true when some follow-up
 * call reports MISS_MIN_TOKENS+ of its resent prefix uncached; false when MIN_FOLLOW_UPS+
 * follow-up calls report none; null otherwise.
 */
export function summarizeApiRun(sessions, prices, model) {
  const calls = dedupe(sessions.flatMap((s) => s.events.filter((e) => e.kind === "call").map((e) => ({ ...e, file: s.file }))));
  const tokens = { input: 0, cached: 0, uncached: 0, output: 0, reasoning: 0 };
  let apiUsd = 0;
  const misses = { tokens: 0, usd: 0, share: null };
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
    chatgptPlanTypes: [...planTypes].filter((t) => /^[a-z0-9_.-]{1,40}$/.test(t)).sort(),
  };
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
  const verdict = r.missesReportedUncached == null ? "undecided" : r.missesReportedUncached ? "misses reported uncached" : "misses reported cached";
  const base = [q("template", "cache-miss-share.yml"), q("title", `[cache-miss-share] codex · api-key · ${verdict} · ${share}`), q("tool", "codex"), q("plan", "API key"), q("share", share)];
  const full = `${Smoke.REPO_URL}/issues/new?${[...base, q("report", JSON.stringify(r))].join("&")}`;
  if (full.length <= limit) return { url: full, attach: false };
  return { url: `${Smoke.REPO_URL}/issues/new?${base.join("&")}`, attach: true };
}
