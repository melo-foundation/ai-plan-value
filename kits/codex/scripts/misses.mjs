/**
 * Within-turn cache misses in a user's own Codex sessions (codex-quota misses): no calls, no quota.
 *
 * A follow-up call of a turn resends the turn's prompt prefix; the part Codex reports as uncached
 * (rollout-fit.mjs missTokens) is a within-turn miss, priced at the uncached input rate. The ChatGPT
 * meter does not charge it (2026-11 Plus agentic runs), so the miss share m = miss $ ÷ API $ of a
 * user's real work says how far API prices overstate what the meter counts.
 *
 * The scan is the shared one (kits/lib/misses/core.mjs) over the Codex source
 * (kits/lib/misses/sources/codex.mjs), priced at the kit's prices (site data, else kits/codex/prices.json). It drops the kit's own
 * sessions (cwd under the kit's work folder or a run manifest's root) and sessions without turn
 * ids (token_usage_record, newer Codex). Reports overall, per model, per effort and per week (UTC
 * weeks from Monday): API $, miss tokens and $, share, turns, turns with follow-up calls, and the
 * plain cache metrics. The report holds counts, shares and model / effort names only: no prompts,
 * paths, session or turn ids, account ids.
 *
 * Zero dependencies (Node ≥ 20).
 */

import * as Core from "../../lib/misses/core.mjs";
import * as Rep from "../../lib/misses/report.mjs";
import { codexPricer } from "../../lib/misses/prices.mjs";
import { fromRollout } from "../../lib/misses/sources/codex.mjs";

export const MISSES_SCHEMA = "codex-quota.misses/1";
export const MISSES_TEMPLATE = Rep.MISSES_TEMPLATE;
export const DEFAULT_DAYS = Core.DEFAULT_DAYS;
export const MIN_FOLLOW_UP_TURNS = Core.MIN_FOLLOW_UP_TURNS;
export const weekOf = Core.weekOf;
export const roundAll = Core.roundAll;
export const scrubReport = Rep.scrubReport;
export const missesIssueUrl = Rep.missesIssueUrl;
export const printMisses = Rep.printMisses;

/** The low-sample warning line, or null when the sample is large enough. */
export const lowSampleLine = (r) => Rep.lowSampleLine(r, "Codex");

/**
 * scanMisses({ sessions, prices, fromMs, toMs, excludeRoots, files }) → report body (no kit fields).
 * sessions: parsed rollouts (rollout-fit.mjs parseRolloutText). excludeRoots: folders whose
 * sessions are the kit's own runs. isExcluded(session): more of them (kits/lib/misses/exclude.mjs).
 */
export function scanMisses({ sessions, prices, priceSource = undefined, fromMs = null, toMs = null, excludeRoots = [], isExcluded = null, files = null }) {
  const { priceOf, info } = codexPricer(prices, priceSource);
  return Core.scan({
    tool: "codex",
    sessions: sessions.map(fromRollout),
    priceOf,
    fromMs,
    toMs,
    excludeRoots,
    isExcluded,
    files,
    groups: [
      ["byModel", (c) => Core.safeName(c.model)],
      ["byEffort", (c) => Core.safeName(c.effort)],
    ],
    pricesInfo: info,
    definition: "within-turn miss = max(0, min(input, previous call's input in the same turn) − cached) on every call after a turn's first, at the uncached input price; share = miss $ ÷ API $ of priced calls; turns with follow-ups = turns of 2+ calls",
  });
}
