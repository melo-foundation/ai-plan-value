/**
 * Cache health of a kit's own run: how often a follow-up call in a turn came back with no cached
 * tokens at all. Same turn grouping, resent and miss definitions as the real-use scan (core.mjs),
 * on the run's own sessions (nothing excluded).
 *
 * A healthy prefix cache almost never drops a whole resent prefix: Codex with its default tool
 * list had 0 zero-cached follow-ups in 441 (controlled test) and 0 in 767 (kit 1.5.0 runs); with
 * `web_search="disabled"` 12 in 328 (docs/CODEX-CACHE-MISSES.md). A run with many of them measures
 * a context other users do not send, and its miss share is inflated.
 *
 * Zero dependencies (Node ≥ 20).
 */

import { callOf, markTurns, resendOf } from "./core.mjs";

/**
 * cache_loss threshold: zero-cached follow-up calls above CACHE_LOSS_MAX_SHARE of follow-up calls,
 * with at least CACHE_LOSS_MIN_FOLLOW_UPS follow-ups.
 * Data (docs/CODEX-CACHE-MISSES.md, zero-cached ÷ follow-ups):
 *   broken tool list: plus-A1 40/529 (7.6%), plus-sol61-A1 3.3%, arm a 5/48 (10.4%), a2 2/95 (2.1%),
 *     i 2/77 (2.6%), k 3/78 (3.8%); all removed-tool arms 12/328 (3.7%)
 *   default tool list: 0/441 (arms b–h); kit 1.5.0 runs 0/361, 0/302, 0/104
 *   real use through pi: 0.5–1.6%
 * 2% catches plus-A1, plus-sol61-A1 and arms a, a2, i and k (3% would miss i and a2), sits above
 * real use through pi, and leaves the fixed runs (0%) well clear. 30 follow-ups: below that one
 * zero-cached call is already 3%+ (arm d had 30, none zero-cached).
 */
export const CACHE_LOSS_MAX_SHARE = 0.02;
export const CACHE_LOSS_MIN_FOLLOW_UPS = 30;
/**
 * Follow-up calls resending fewer tokens than this are left out: providers do not cache prefixes
 * below about 1024 tokens (OpenAI, Gemini implicit caching), so 0 cached there is not a loss.
 * The same floor as the Codex kit's api-check.
 */
export const MIN_RESENT_TOKENS = 1024;
export const DOC = "docs/CODEX-CACHE-MISSES.md";

export const DEFINITION = `follow-up call: a call after its turn's first resending ${MIN_RESENT_TOKENS}+ tokens (resent = min(its input, the previous call's input in the turn)); zero-cached: a follow-up call with no cached tokens; missPerResent = (miss + re-write tokens) ÷ resent tokens (kits/lib/misses/core.mjs); cache_loss when zero-cached > ${CACHE_LOSS_MAX_SHARE * 100}% of ${CACHE_LOSS_MIN_FOLLOW_UPS}+ follow-up calls`;

/** True for a follow-up call (turns marked, core.mjs markTurns) that resends MIN_RESENT_TOKENS+ tokens. */
export function isFollowUp(c) {
  return !c.isFirstInTurn && c.prevInput != null && Math.min(c.inputTotal, c.prevInput) >= MIN_RESENT_TOKENS;
}

/** True for a follow-up call with no cached tokens. */
export const isZeroCached = (c) => isFollowUp(c) && !(c.cachedRead > 0);

/**
 * cacheHealth(sessions) over sessions [{ calls }] whose calls are core.mjs call records with turns
 * marked. → { available: true, followUpCalls, zeroCachedFollowUpCalls, zeroCachedShare,
 * resentTokens, missTokens, rewriteTokens, missPerResent, definition }.
 */
export function cacheHealth(sessions) {
  const h = { available: true, followUpCalls: 0, zeroCachedFollowUpCalls: 0, zeroCachedShare: null, resentTokens: 0, missTokens: 0, rewriteTokens: 0, missPerResent: null, definition: DEFINITION };
  for (const s of sessions) {
    for (const c of s.calls) {
      if (!isFollowUp(c)) continue;
      const r = resendOf(c);
      h.followUpCalls++;
      if (isZeroCached(c)) h.zeroCachedFollowUpCalls++;
      h.resentTokens += r.resent;
      h.missTokens += r.miss;
      h.rewriteTokens += r.rewrite;
    }
  }
  if (h.followUpCalls) h.zeroCachedShare = Math.round((h.zeroCachedFollowUpCalls / h.followUpCalls) * 1e6) / 1e6;
  if (h.resentTokens) h.missPerResent = Math.round(((h.missTokens + h.rewriteTokens) / h.resentTokens) * 1e6) / 1e6;
  return h;
}

/** The record for a run whose tool logs no cache counts per call. */
export const notAvailable = (reason) => ({ available: false, reason: `not available: ${reason}` });

/**
 * Cache health of harness-kit tasks: each task with per-call usage records (tokenSource
 * "per-call", records { model, uncached, cached, cacheWrite, output, calls: 1, thread? }, in call
 * order) is one turn per model and thread (a subagent's own context). Tasks with per-task totals
 * only are skipped; with none per call → notAvailable.
 */
export function tasksCacheHealth(tasks, { reason = "the harness logs token counts per task, not per call" } = {}) {
  const sessions = [];
  let perCall = 0;
  for (const [i, t] of (tasks || []).entries()) {
    const us = t.usage || [];
    if (t.tokenSource !== "per-call" || !us.length || us.some((u) => (u.calls || 1) !== 1)) continue;
    perCall++;
    const calls = us.map((u, ord) => callOf({ turnId: `${i}|${u.thread ?? ""}|${u.model ?? ""}`, uncached: u.uncached, cachedRead: u.cached, cacheWrite: u.cacheWrite, output: u.output, reasoning: 0, ord }));
    sessions.push({ calls: markTurns(calls) });
  }
  if (!perCall) return notAvailable(reason);
  return { ...cacheHealth(sessions), tasksPerCall: perCall, tasks: (tasks || []).length };
}

/** The cache_loss flag { code, severity, detail } for a cacheHealth record, or null. */
export function cacheLossFlag(h) {
  if (!h?.available || h.followUpCalls < CACHE_LOSS_MIN_FOLLOW_UPS) return null;
  if (!(h.zeroCachedFollowUpCalls / h.followUpCalls > CACHE_LOSS_MAX_SHARE)) return null;
  return { code: "cache_loss", severity: "warning", detail: `${h.zeroCachedFollowUpCalls} of ${h.followUpCalls} follow-up calls had no cached tokens; see ${DOC}` };
}
