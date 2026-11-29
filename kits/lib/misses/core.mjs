/**
 * Within-turn cache behaviour of a user's own sessions, from local logs: no calls, no quota.
 *
 * Every source parser (sources/*.mjs) yields sessions { file, sessionId, cwd, hasTurns, calls[] }
 * whose calls are, in the session's own order:
 *   { tool, provider, model, effort?, turnId, isFirstInTurn, prevInput, inputTotal, uncached,
 *     cachedRead, cacheWrite, write1h, output, reasoning, ts, ord, cwd, nonTurn?, dupKey?,
 *     planType? }
 * uncached, cachedRead and cacheWrite are disjoint; inputTotal is the call's whole prompt (their
 * sum, except Codex: its recorded input_tokens, which already holds the cached part); output
 * excludes reasoning; write1h is the part of cacheWrite written with a 1-hour lifetime.
 *
 * Definitions (DEFINITIONS below, in every report):
 *   resent     on a call after its turn's first: min(inputTotal, the previous call's inputTotal).
 *              The previous call's prompt is the prefix this call sends again.
 *   miss       (OpenAI-style: Codex, OpenAI APIs) the resent part reported as uncached input:
 *              min(max(0, resent − cachedRead) − rewrite, uncached), at the uncached input price.
 *              With no cache writes this is max(0, min(input, previous input) − cached), the Codex
 *              kit's within-turn miss.
 *   rewrite    (Anthropic-style: Claude Code, any tool on Anthropic models) a miss on the resent
 *              prefix shows up as cache-creation tokens, not uncached input:
 *              min(max(0, resent − cachedRead), cacheWrite), at the call's cache-write prices.
 *   (a) followUpWrites.share = cache-write $ on calls after a turn's first ÷ API $
 *   (b) rewrites.shareOfResent = rewrite tokens ÷ resent tokens
 *   misses.share = miss $ ÷ API $;  rewrites.share = rewrite $ ÷ API $
 * Plain cache metrics: cachedShare = cachedRead ÷ all input tokens; cache.shares = uncached input,
 * cache read, cache write and output $ ÷ API $; callsPerTurn = calls in turns ÷ turns.
 *
 * The report holds counts, $, shares and model / provider / effort names only: no prompts,
 * paths, session or turn ids, account ids. Zero dependencies (Node ≥ 20).
 */

import path from "node:path";

export const DEFAULT_DAYS = 30;
/**
 * Fewest turns with follow-up calls for a report worth sending. Only follow-up calls can miss, and
 * a turn's calls share one cache, so the turn is the unit of the sample: at 100 turns the share of
 * turns with a miss is known to about ±10 percentage points (95%, worst case p = 0.5), and a few
 * long turns no longer decide the $-weighted share.
 */
export const MIN_FOLLOW_UP_TURNS = 100;
export const NAME_RE = /^[a-z0-9][a-z0-9.-]{0,40}$/;
const DAY = 86400000;

export const DEFINITIONS = {
  resent: "on every call after a turn's first: min(the call's total input, the previous call's total input in the same turn); total input = uncached + cache read + cache write (Codex: input_tokens, which includes cached)",
  miss: "within-turn miss = min(max(0, resent − cache read) − re-write, uncached input), at the uncached input price; share = miss $ ÷ API $ of priced calls",
  rewrite: "within-turn re-write = min(max(0, resent − cache read), cache write), at the call's cache-write prices (5-minute and 1-hour parts); share = re-write $ ÷ API $; shareOfResent = re-write tokens ÷ resent tokens",
  followUpWrites: "cache-write tokens and $ on calls after a turn's first; share = their $ ÷ API $",
  cache: "cachedShare = cache-read tokens ÷ all input tokens; shares = uncached input, cache read, cache write and output $ ÷ API $",
  turns: "turns with follow-ups = turns of 2+ calls; callsPerTurn = calls in turns ÷ turns",
};

/** Monday (UTC) of the week holding ms, YYYY-MM-DD. */
export function weekOf(ms) {
  const d = new Date(ms);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

/** A model, provider or effort name as recorded, or "other" when it is not a plain slug. */
export const safeName = (s) => (s == null || s === "" ? "unrecorded" : NAME_RE.test(String(s)) ? String(s) : NAME_RE.test(String(s).toLowerCase()) ? String(s).toLowerCase() : "other");

export function isUnder(p, root) {
  if (!p || !root) return false;
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const n0 = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** A call record with the usage fields made non-negative numbers; inputTotal defaults to their sum. */
export function callOf(c) {
  const out = { ...c, uncached: n0(c.uncached), cachedRead: n0(c.cachedRead), cacheWrite: n0(c.cacheWrite), output: n0(c.output), reasoning: n0(c.reasoning) };
  out.write1h = Math.min(n0(c.write1h), out.cacheWrite);
  out.inputTotal = c.inputTotal != null ? n0(c.inputTotal) : out.uncached + out.cachedRead + out.cacheWrite;
  return out;
}

/**
 * Sets isFirstInTurn and prevInput on a session's calls, in their order: a call is its turn's
 * first when no earlier call carries its turnId; prevInput is the inputTotal of the turn's
 * previous call. Calls without a turn id, or marked nonTurn, are each their own first call.
 */
export function markTurns(calls) {
  const last = new Map();
  for (const c of calls) {
    if (c.turnId == null || c.nonTurn) {
      c.isFirstInTurn = true;
      c.prevInput = null;
      continue;
    }
    const p = last.get(c.turnId);
    c.isFirstInTurn = p == null;
    c.prevInput = p ?? null;
    last.set(c.turnId, c.inputTotal);
  }
  return calls;
}

/** True when any usage field is non-zero. */
export const hasUsage = (c) => c.uncached + c.cachedRead + c.cacheWrite + c.output + c.reasoning > 0;

/** resent, miss and rewrite tokens of one call (definitions above). */
export function resendOf(c) {
  if (c.isFirstInTurn || c.prevInput == null) return { resent: 0, miss: 0, rewrite: 0 };
  const resent = Math.min(c.inputTotal, c.prevInput);
  const gap = Math.max(0, resent - c.cachedRead);
  const rewrite = Math.min(gap, c.cacheWrite);
  const miss = Math.min(gap - rewrite, c.uncached);
  return { resent, miss, rewrite };
}

/** $ parts of one call at `price` { input, cached, output, write5m, write1h } per 1M tokens. */
export function priceParts(c, price) {
  const write5m = c.cacheWrite - c.write1h;
  return {
    uncached: (c.uncached * price.input) / 1e6,
    read: (c.cachedRead * price.cached) / 1e6,
    write: (write5m * price.write5m + c.write1h * price.write1h) / 1e6,
    output: ((c.output + c.reasoning) * price.output) / 1e6,
  };
}

const bucket = () => ({
  calls: 0,
  turns: 0,
  turnsWithFollowUps: 0,
  followUpShare: null,
  followUpCalls: 0,
  callsPerTurn: null,
  apiUsd: 0,
  misses: { tokens: 0, usd: 0, share: null },
  rewrites: { tokens: 0, usd: 0, share: null, resentTokens: 0, shareOfResent: null },
  followUpWrites: { tokens: 0, usd: 0, share: null },
  cache: { inputTokens: 0, cachedReadTokens: 0, cacheWriteTokens: 0, uncachedTokens: 0, cachedShare: null, usd: { uncached: 0, read: 0, write: 0, output: 0 }, shares: { uncached: null, read: null, write: null, output: null } },
  unpricedCalls: 0,
});

export function roundAll(o) {
  if (Array.isArray(o)) return o.map(roundAll);
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, roundAll(v)]));
  if (typeof o === "number" && !Number.isInteger(o)) return Number(o.toPrecision(6));
  return o;
}

/**
 * scan({ tool, sessions, priceOf, fromMs, toMs, excludeRoots, isExcluded, files, groups,
 * pricesInfo, definition }) → report body (no kit fields).
 * priceOf(call) → { input, cached, output, write5m, write1h } or null (unpriced: counted in calls
 * and unpricedCalls, listed in unpricedModels, left out of $, tokens and turns).
 * groups: [[name, call → key]], e.g. [["byModel", (c) => safeName(c.model)]]; byWeek is added.
 * isExcluded(session): a kit's own session the cwd test cannot see (e.g. a session id or a hash).
 */
export function scan({ tool, sessions, priceOf, fromMs = null, toMs = null, excludeRoots = [], isExcluded = null, files = null, groups = [["byModel", (c) => safeName(c.model)]], pricesInfo = null, definition = null }) {
  const inRange = (c) => (fromMs == null || c.ts >= fromMs) && (toMs == null || c.ts <= toMs);
  const scanned = { files: files ?? sessions.length, sessionsInPeriod: 0, kitSessionsExcluded: 0, sessionsWithoutTurnIds: 0, sessionsCounted: 0 };
  const kept = [];
  for (const s of sessions) {
    const cs = s.calls.filter(inRange);
    if (!cs.length) continue;
    scanned.sessionsInPeriod++;
    if (excludeRoots.some((r) => isUnder(s.cwd, r)) || (isExcluded && isExcluded(s))) {
      scanned.kitSessionsExcluded++;
      continue;
    }
    if (!s.hasTurns) {
      scanned.sessionsWithoutTurnIds++;
      continue;
    }
    scanned.sessionsCounted++;
    for (const c of cs) kept.push({ ...c, file: s.file, sessionId: c.sessionId ?? s.sessionId });
  }
  kept.sort((a, b) => a.ts - b.ts || String(a.file).localeCompare(String(b.file)) || a.ord - b.ord);
  const seen = new Set();
  const calls = kept.filter((c) => {
    if (c.dupKey == null) return true;
    if (seen.has(c.dupKey)) return false;
    seen.add(c.dupKey);
    return true;
  });
  const allGroups = [...groups, ["byWeek", (c) => weekOf(c.ts)]];
  const overall = bucket();
  const grouped = Object.fromEntries(allGroups.map(([g]) => [g, {}]));
  const turnSets = new Map(); // bucket → Map(turn key → calls)
  const unpriced = new Set();
  for (const c of calls) {
    const price = priceOf(c);
    const r = resendOf(c);
    const parts = price ? priceParts(c, price) : null;
    const usd = parts ? parts.uncached + parts.read + parts.write + parts.output : 0;
    const writeRate = c.cacheWrite > 0 && parts ? parts.write / c.cacheWrite : 0;
    if (!price) unpriced.add(safeName(c.model));
    const targets = [overall, ...allGroups.map(([g, key]) => (grouped[g][key(c)] ||= bucket()))];
    for (const b of targets) {
      b.calls++;
      if (!price) {
        b.unpricedCalls++;
        continue;
      }
      b.apiUsd += usd;
      b.misses.tokens += r.miss;
      b.misses.usd += (r.miss * price.input) / 1e6;
      b.rewrites.tokens += r.rewrite;
      b.rewrites.usd += r.rewrite * writeRate;
      b.rewrites.resentTokens += r.resent;
      if (!c.isFirstInTurn) {
        b.followUpCalls++;
        b.followUpWrites.tokens += c.cacheWrite;
        b.followUpWrites.usd += parts.write;
      }
      const k = b.cache;
      k.inputTokens += c.uncached + c.cachedRead + c.cacheWrite;
      k.cachedReadTokens += c.cachedRead;
      k.cacheWriteTokens += c.cacheWrite;
      k.uncachedTokens += c.uncached;
      for (const p of ["uncached", "read", "write", "output"]) k.usd[p] += parts[p];
      if (c.nonTurn) continue;
      const key = `${c.sessionId ?? c.file}|${c.turnId ?? `call-${c.ord}`}`;
      const m = turnSets.get(b) || new Map();
      m.set(key, (m.get(key) || 0) + 1);
      turnSets.set(b, m);
    }
  }
  const share = (x, of) => (of > 0 ? x / of : null);
  const finish = (b) => {
    const m = turnSets.get(b) || new Map();
    const counts = [...m.values()];
    b.turns = m.size;
    b.turnsWithFollowUps = counts.filter((n) => n > 1).length;
    b.followUpShare = share(b.turnsWithFollowUps, b.turns);
    b.callsPerTurn = share(counts.reduce((s, n) => s + n, 0), b.turns);
    b.misses.share = share(b.misses.usd, b.apiUsd);
    b.rewrites.share = share(b.rewrites.usd, b.apiUsd);
    b.rewrites.shareOfResent = share(b.rewrites.tokens, b.rewrites.resentTokens);
    b.followUpWrites.share = share(b.followUpWrites.usd, b.apiUsd);
    b.cache.cachedShare = share(b.cache.cachedReadTokens, b.cache.inputTokens);
    for (const p of ["uncached", "read", "write", "output"]) b.cache.shares[p] = share(b.cache.usd[p], b.apiUsd);
    return b;
  };
  finish(overall);
  const sorted = (g) => Object.fromEntries(Object.entries(g).sort(([a], [b]) => a.localeCompare(b)).map(([k, b]) => [k, finish(b)]));
  const sample = { turnsWithFollowUps: overall.turnsWithFollowUps, minimum: MIN_FOLLOW_UP_TURNS, enough: overall.turnsWithFollowUps >= MIN_FOLLOW_UP_TURNS };
  const planTypes = [...new Set(calls.map((c) => c.planType).filter((t) => typeof t === "string" && NAME_RE.test(t)))].sort();
  const body = {
    tool,
    period: { from: fromMs != null ? new Date(fromMs).toISOString().slice(0, 10) : null, to: toMs != null ? new Date(toMs).toISOString().slice(0, 10) : null, days: fromMs != null && toMs != null ? Math.round((toMs - fromMs) / DAY) : null },
    planTypes,
    prices: pricesInfo,
    style: overall.cache.cacheWriteTokens > 0 ? "anthropic" : "openai",
    definition: definition ?? `${DEFINITIONS.miss}; ${DEFINITIONS.rewrite}`,
    definitions: DEFINITIONS,
    scanned,
    sample,
    flags: sample.enough ? [] : ["low_sample"],
    overall,
  };
  for (const [g] of allGroups) body[g] = sorted(grouped[g]);
  body.unpricedModels = [...unpriced].sort();
  return roundAll(body);
}
