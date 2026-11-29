/**
 * Output of a misses report: the scrubber, the summary lines, the low-sample line and the
 * prefilled cache-miss-share issue link (kept under Smoke.URL_LIMIT by dropping detail).
 */

import * as Smoke from "../smoke.mjs";
import { MIN_FOLLOW_UP_TURNS } from "./core.mjs";

export const MISSES_TEMPLATE = "cache-miss-share.yml";
export const TOOL_NAMES = { codex: "Codex", "claude-code": "Claude Code", pi: "pi", kimi: "Kimi Code", qwen: "Qwen Code", gemini: "Gemini CLI", antigravity: "Antigravity CLI" };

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

export const pct = (x) => (x == null ? "—" : `${(100 * x).toFixed(1)}%`);

/** The share line of a report: the miss share, and with cache writes (a) and (b). */
export function shareText(r) {
  const o = r.overall || {};
  const miss = pct(o.misses?.share);
  if (!(o.cache?.cacheWriteTokens > 0)) return miss;
  return `miss ${miss} · follow-up writes ${pct(o.followUpWrites?.share)} · re-written ${pct(o.rewrites?.shareOfResent)} of resent`;
}

/** A bucket cut to its headline numbers. */
const compact = (b) =>
  b && {
    calls: b.calls,
    turns: b.turns,
    turnsWithFollowUps: b.turnsWithFollowUps,
    callsPerTurn: b.callsPerTurn,
    apiUsd: b.apiUsd,
    missShare: b.misses?.share ?? null,
    followUpWriteShare: b.followUpWrites?.share ?? null,
    rewriteShareOfResent: b.rewrites?.shareOfResent ?? null,
    cachedShare: b.cache?.cachedShare ?? null,
    unpricedCalls: b.unpricedCalls,
  };
const compactGroup = (g) => g && Object.fromEntries(Object.entries(g).map(([k, b]) => [k, compact(b)]));

/** Groups of a report other than overall, byWeek last. */
const groupKeys = (r) => Object.keys(r).filter((k) => /^by[A-Z]/.test(k) && k !== "byWeek");

/**
 * Issue link with the report in it: whole, then without weeks, then without the other groups
 * but byModel, then with every bucket cut to its headline numbers; else the link without the
 * report and attach true.
 */
export function missesIssueUrl(r, { limit = Smoke.URL_LIMIT } = {}) {
  const q = (k, v) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "")}`;
  const plan = r.planTypes?.join(", ") || "";
  const tool = r.tool || r.kit || "";
  const title = `[cache-miss-share] ${[tool, plan].filter(Boolean).join(" · ")} · ${shareText(r)} · ${r.overall?.turns ?? 0} turns`;
  const base = [q("template", MISSES_TEMPLATE), q("title", title), q("tool", tool), q("plan", plan), q("share", shareText(r))];
  const drop = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
  const noWeeks = { ...drop(r, ["byWeek", "definitions"]), trimmed: "byWeek" };
  const others = groupKeys(r).filter((k) => k !== "byModel");
  const modelsOnly = { ...drop(noWeeks, others), trimmed: ["byWeek", ...others].join(",") };
  const small = { ...modelsOnly, overall: compact(r.overall), byModel: compactGroup(r.byModel), trimmed: `${modelsOnly.trimmed},detail` };
  const variants = [r, noWeeks, modelsOnly, small];
  for (const v of variants) {
    const url = `${Smoke.REPO_URL}/issues/new?${[...base, q("report", JSON.stringify(v))].join("&")}`;
    if (url.length <= limit) return { url, attach: false, trimmed: v.trimmed ?? null };
  }
  return { url: `${Smoke.REPO_URL}/issues/new?${base.join("&")}`, attach: true, trimmed: null };
}

/** The low-sample warning line, or null when the sample is large enough. */
export function lowSampleLine(r, toolName = TOOL_NAMES[r.tool] || r.tool || "the tool") {
  const n = r.sample?.turnsWithFollowUps ?? r.overall?.turnsWithFollowUps ?? 0;
  const min = r.sample?.minimum ?? MIN_FOLLOW_UP_TURNS;
  return n >= min ? null : `low sample: ${n} turns with follow-up calls, ${min} needed; use ${toolName} for more agentic work, or pass a larger --days, and run misses again`;
}

/** Summary lines of a misses report. */
export function printMisses(r, log = console.log) {
  const writes = (b) => (b.cache?.cacheWriteTokens > 0 ? ` · follow-up writes ${pct(b.followUpWrites?.share)} · re-written ${pct(b.rewrites?.shareOfResent)} of resent` : "");
  const line = (name, b) =>
    `${name.padEnd(14)} share ${pct(b.misses.share).padStart(6)}${writes(b)} · cached ${pct(b.cache?.cachedShare)} · API $${b.apiUsd.toFixed(2)} · ${b.calls} calls · ${b.turns} turns · ${pct(b.followUpShare)} with follow-ups${b.unpricedCalls ? ` · ${b.unpricedCalls} unpriced` : ""}`;
  const s = r.scanned;
  log(`\nmisses${r.tool ? ` · ${r.tool}` : ""} · ${r.period.from ?? "—"} to ${r.period.to ?? "—"} · ${s.files} files · ${s.sessionsCounted} sessions counted · ${s.kitSessionsExcluded} kit sessions left out · ${s.sessionsWithoutTurnIds} without turn ids`);
  log(line("overall", r.overall));
  for (const g of [...groupKeys(r), "byWeek"]) {
    const title = g.slice(2).toLowerCase();
    for (const [k, b] of Object.entries(r[g] || {})) log(line(`${title} ${k}`, b));
  }
  if (r.unpricedModels?.length) log(`unpriced models: ${r.unpricedModels.join(", ")}`);
}

/**
 * The closing lines: nothing to send, the low-sample line, or the link. Returns the link or null.
 * `file`: the report file, named when the link is too long to hold it.
 */
export function printSend(r, { log = console.log, file = null, toolName } = {}) {
  if (!r.overall.turns) {
    log(`no ${toolName || TOOL_NAMES[r.tool] || r.tool} turns in this period: nothing to send`);
    return null;
  }
  const low = lowSampleLine(r, toolName);
  if (low) {
    log(`\n${low}`);
    return null;
  }
  const { url, attach } = missesIssueUrl(r);
  log(attach ? `\nOpen this link and attach ${file ? file.split(/[\\/]/).pop() : "the report file"} (too long to fill in):` : "\nSend the report: open this link and press Create.");
  log(url);
  return url;
}
