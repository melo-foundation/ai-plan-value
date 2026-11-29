/**
 * Within-turn cache misses in a user's own Codex sessions (codex-quota misses): no calls, no quota.
 *
 * A follow-up call of a turn resends the turn's prompt prefix; the part Codex reports as uncached
 * (rollout-fit.mjs missTokens) is a within-turn miss, priced at the uncached input rate. The ChatGPT
 * meter does not charge it (2026-11 Plus agentic runs), so the miss share m = miss $ ÷ API $ of a
 * user's real work says how far API prices overstate what the meter counts.
 *
 * Reads rollouts in a period; drops the kit's own sessions (cwd under the kit's work folder or a
 * run manifest's root) and sessions without turn ids (token_usage_record, newer Codex). Reports
 * overall, per model, per effort and per week (UTC weeks from Monday): API $, miss tokens and $,
 * share, turns, turns with follow-up calls. The report holds counts, shares and model / effort
 * names only: no prompts, paths, session or turn ids, account ids.
 *
 * Zero dependencies (Node ≥ 20).
 */

import * as RF from "./rollout-fit.mjs";
import { dedupe } from "./weights.mjs";
import * as Smoke from "../../lib/smoke.mjs";

export const MISSES_SCHEMA = "codex-quota.misses/1";
export const MISSES_TEMPLATE = "cache-miss-share.yml";
export const DEFAULT_DAYS = 30;
/**
 * Fewest turns with follow-up calls for a report worth sending. Only follow-up calls can miss, and
 * a turn's calls share one cache, so the turn is the unit of the sample: at 100 turns the share of
 * turns with a miss is known to about ±10 percentage points (95%, worst case p = 0.5), and a few
 * long turns no longer decide the $-weighted share. Below it the report carries the low_sample
 * flag and the command says to wait for more work.
 */
export const MIN_FOLLOW_UP_TURNS = 100;
const NAME_RE = /^[a-z0-9][a-z0-9.-]{0,40}$/;
const DAY = 86400000;

const bucket = () => ({ calls: 0, turns: 0, turnsWithFollowUps: 0, followUpShare: null, apiUsd: 0, misses: { tokens: 0, usd: 0, share: null }, unpricedCalls: 0 });

/** Monday (UTC) of the week holding ms, YYYY-MM-DD. */
export function weekOf(ms) {
  const d = new Date(ms);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

/** A model or effort name as recorded, or "other" when it is not a plain slug. */
const safeName = (s) => (s == null ? "unrecorded" : NAME_RE.test(String(s)) ? String(s) : "other");

/**
 * scanMisses({ sessions, prices, fromMs, toMs, excludeRoots, files }) → report body (no kit fields).
 * sessions: parsed rollouts (rollout-fit.mjs parseRolloutText). excludeRoots: folders whose
 * sessions are the kit's own runs.
 */
export function scanMisses({ sessions, prices, fromMs = null, toMs = null, excludeRoots = [], files = null }) {
  const inRange = (e) => (fromMs == null || e.ts >= fromMs) && (toMs == null || e.ts <= toMs);
  const scanned = { files: files ?? sessions.length, sessionsInPeriod: 0, kitSessionsExcluded: 0, sessionsWithoutTurnIds: 0, sessionsCounted: 0 };
  const kept = [];
  for (const s of sessions) {
    const ev = s.events.filter((e) => e.kind === "call" && inRange(e));
    if (!ev.length) continue;
    scanned.sessionsInPeriod++;
    if (excludeRoots.some((r) => RF.isUnder(s.cwd, r))) {
      scanned.kitSessionsExcluded++;
      continue;
    }
    if (!s.hasTurns) {
      scanned.sessionsWithoutTurnIds++;
      continue;
    }
    scanned.sessionsCounted++;
    for (const e of ev) kept.push({ ...e, file: s.file });
  }
  kept.sort((a, b) => a.ts - b.ts || String(a.file).localeCompare(String(b.file)) || a.ord - b.ord);
  const calls = dedupe(kept);
  const overall = bucket();
  const byModel = {};
  const byEffort = {};
  const byWeek = {};
  const turnSets = new Map(); // bucket → Map(turn key → calls)
  const add = (b, e, usd, missUsd, priced) => {
    b.calls++;
    if (!priced) {
      b.unpricedCalls++;
      return;
    }
    b.apiUsd += usd;
    b.misses.tokens += e.miss;
    b.misses.usd += missUsd;
    const key = `${e.sessionId ?? e.file}|${e.turnId ?? `call-${e.ord}`}`;
    const m = turnSets.get(b) || new Map();
    m.set(key, (m.get(key) || 0) + 1);
    turnSets.set(b, m);
  };
  for (const e of calls) {
    const price = prices.models?.[e.model];
    const priced = !!price;
    const usd = priced ? RF.priceCall(e.usage, e.includesReasoning, price).usd : 0;
    const missUsd = priced ? (e.miss * price.input) / 1e6 : 0;
    const model = safeName(e.model);
    const effort = safeName(e.effort);
    const week = weekOf(e.ts);
    for (const b of [overall, (byModel[model] ||= bucket()), (byEffort[effort] ||= bucket()), (byWeek[week] ||= bucket())]) add(b, e, usd, missUsd, priced);
  }
  const finish = (b) => {
    const m = turnSets.get(b) || new Map();
    b.turns = m.size;
    b.turnsWithFollowUps = [...m.values()].filter((n) => n > 1).length;
    b.followUpShare = b.turns ? b.turnsWithFollowUps / b.turns : null;
    b.misses.share = b.apiUsd > 0 ? b.misses.usd / b.apiUsd : null;
    return b;
  };
  finish(overall);
  for (const g of [byModel, byEffort, byWeek]) for (const b of Object.values(g)) finish(b);
  const sorted = (g) => Object.fromEntries(Object.entries(g).sort(([a], [b]) => a.localeCompare(b)));
  const sample = { turnsWithFollowUps: overall.turnsWithFollowUps, minimum: MIN_FOLLOW_UP_TURNS, enough: overall.turnsWithFollowUps >= MIN_FOLLOW_UP_TURNS };
  const planTypes = [...new Set(calls.map((e) => e.rate?.planType).filter((t) => typeof t === "string" && NAME_RE.test(t)))].sort();
  return roundAll({
    period: { from: fromMs != null ? new Date(fromMs).toISOString().slice(0, 10) : null, to: toMs != null ? new Date(toMs).toISOString().slice(0, 10) : null, days: fromMs != null && toMs != null ? Math.round((toMs - fromMs) / DAY) : null },
    planTypes,
    prices: { source: "kits/codex/prices.json", asOf: prices.asOf ?? null },
    definition: "within-turn miss = max(0, min(input, previous call's input in the same turn) − cached) on every call after a turn's first, at the uncached input price; share = miss $ ÷ API $ of priced calls; turns with follow-ups = turns of 2+ calls",
    scanned,
    sample,
    flags: sample.enough ? [] : ["low_sample"],
    overall,
    byModel: sorted(byModel),
    byEffort: sorted(byEffort),
    byWeek: sorted(byWeek),
  });
}

export function roundAll(o) {
  if (Array.isArray(o)) return o.map(roundAll);
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, roundAll(v)]));
  if (typeof o === "number" && !Number.isInteger(o)) return Number(o.toPrecision(6));
  return o;
}

/**
 * Strings of the report through the smoke scrubber; any string that still trips a secret pattern,
 * the home folder or one of `secrets` becomes "[removed]". Numbers and keys stay.
 */
export function scrubReport(report, { clean = Smoke.cleaner(), secrets = [] } = {}) {
  const walk = (v) => {
    if (typeof v === "string") return Smoke.guard(clean(v, 400), { secrets });
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [Smoke.guard(k, { secrets }), walk(x)]));
    return v;
  };
  return walk(report);
}

const pct = (x) => (x == null ? "—" : `${(100 * x).toFixed(1)}%`);

/** Compact copy for the issue link: drops the weeks, then the efforts, until the URL fits. */
export function missesIssueUrl(r, { limit = Smoke.URL_LIMIT } = {}) {
  const q = (k, v) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "")}`;
  const plan = r.planTypes?.join(", ") || "";
  const title = `[cache-miss-share] ${plan || "codex"} · ${pct(r.overall?.misses?.share)} · ${r.overall?.turns ?? 0} turns`;
  const base = [q("template", MISSES_TEMPLATE), q("title", title), q("plan", plan), q("share", pct(r.overall?.misses?.share))];
  const variants = [r, { ...r, byWeek: undefined, trimmed: "byWeek" }, { ...r, byWeek: undefined, byEffort: undefined, trimmed: "byWeek,byEffort" }];
  for (const v of variants) {
    const url = `${Smoke.REPO_URL}/issues/new?${[...base, q("report", JSON.stringify(v))].join("&")}`;
    if (url.length <= limit) return { url, attach: false, trimmed: v.trimmed ?? null };
  }
  return { url: `${Smoke.REPO_URL}/issues/new?${base.join("&")}`, attach: true, trimmed: null };
}

/** The low-sample warning line, or null when the sample is large enough. */
export function lowSampleLine(r) {
  const n = r.sample?.turnsWithFollowUps ?? r.overall?.turnsWithFollowUps ?? 0;
  const min = r.sample?.minimum ?? MIN_FOLLOW_UP_TURNS;
  return n >= min ? null : `low sample: ${n} turns with follow-up calls, ${min} needed; use Codex for more agentic work, or pass a larger --days, and run misses again`;
}

/** Summary lines of a misses report. */
export function printMisses(r, log = console.log) {
  const line = (name, b) => `${name.padEnd(14)} share ${pct(b.misses.share).padStart(6)} · API $${b.apiUsd.toFixed(2)} · ${b.calls} calls · ${b.turns} turns · ${pct(b.followUpShare)} with follow-ups${b.unpricedCalls ? ` · ${b.unpricedCalls} unpriced` : ""}`;
  const s = r.scanned;
  log(`\nmisses · ${r.period.from ?? "—"} to ${r.period.to ?? "—"} · ${s.files} files · ${s.sessionsCounted} sessions counted · ${s.kitSessionsExcluded} kit sessions left out · ${s.sessionsWithoutTurnIds} without turn ids`);
  log(line("overall", r.overall));
  for (const [title, g] of [["model", r.byModel], ["effort", r.byEffort], ["week", r.byWeek]]) for (const [k, b] of Object.entries(g || {})) log(line(`${title} ${k}`, b));
}
