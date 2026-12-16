/**
 * Reliability model (docs/RELIABILITY.md).
 *
 * Every value is a product / quotient of positive numbers (real cost = API cost ÷ subsidy,
 * subsidy = anchor × ratios), so uncertainty is tracked as σ = sd of ln(value) per derivation
 * step and variances add along the chain (GUM §5.1.6 log linearization; ecoinvent pedigree
 * matrix). The total maps to four displayed levels by the width of the 80% band.
 * Step σ values are priors calibrated against Fei2411 revisions and Fei-vs-Priors overlaps
 * (reliability design doc §1.2); refit when a step type reaches n ≥ 15 replacements.
 */

export const Z80 = 1.2816;
export const LEVELS = ["high", "medium", "low", "speculative"];
const LEVEL_RANK = { high: 0, medium: 1, low: 2, speculative: 3 };
// Max σ per level: 80% of values within ×1.26 / ×1.67 / ×2.45 (e^(1.2816 σ)). High here is the absolute
// cutoff (published kind, σ_S checks); LEVEL_SIGMA_HIGH holds the per-kind High cutoffs.
export const LEVEL_SIGMA = { high: 0.18, medium: 0.4, low: 0.7 };
// High cutoff per kind (chainKind). `published`: the chain starts at a published allowance (S1 / S2)
// with no transfer. `measured`: everything else; its High also needs highGate to pass. Pinned constants
// (design 2026-11-30): published keeps the absolute 0.18; measured 0.26 puts about half of the shown
// measured rows at or under it. Recalibration is reported (recalDue), never applied.
export const LEVEL_SIGMA_HIGH = { published: 0.18, measured: 0.26 };
// Share of shown rows (High or Medium) at or under their kind's High cutoff: target band, and the number
// of consecutive recorded deploys outside it that sets recalDue.
export const RECAL_BAND = [0.35, 0.65];
export const RECAL_RUNS = 5;
// Max score error (± pts) per level.
export const LEVEL_SCORE_PTS = { high: 1.5, medium: 3, low: 5 };

// Starting σ by source type (A) and transfer steps (B).
export const STEP_SIGMA = {
  S1: 0.03, // official credit pool in $, rate table, API list price
  S2: 0.12, // official quota table through a workload mix
  S3: 0.1, // several accounts / sources, ≥100 pp, within ×1.1
  S4: 0.2, // one account, own token logs + first-party meter
  S5: 0.35, // one first-party screenshot with token breakdown and quota %
  S6: 0.45, // tweet, third-party gateway panel, verbal or rounded %
  S7: 0.7, // claim with no numbers
  // Two sources of one cell pooled by 1/σ² (Fei + Priors preliminary; own measurement + a confirming
  // upstream measurement). The chain step carries the pooled σ, 1 / √(Σ 1/σᵢ²); this is the typical value.
  pooled: 0.15,
  T: 0.3, // known account, large sample, figures in text only (between S4 and S5)
  promo: 0.2, // sample taken in a promo period and re-based
  attribution: 0.15, // other usage possible in the window
  raw: 0.1, // raw token total, no per-kind breakdown
  // Sibling plan whose name states its usage multiple of the measured plan (ChatGPT Pro 10x / 20x =
  // 10× / 20× Plus usage at 5× / 10× the price): vendor-stated; the step covers rounding and per-model limits.
  // SemiAnalysis measured Pro 200 ÷ Plus = 22.4 / 9.3 = 2.41 on GPT-6.2 Sol, not 2: the 80% range of the
  // rule must reach that ratio, ln(2.41 / 2) / 1.2816 = 0.146, rounded up (was 0.1).
  P0: 0.15,
  P1: 0.25, // sibling plan, official ratio
  P2: 0.35, // sibling plan, ruled ratio or window multiplier
  // Sibling plan via the model's measured ratio to an anchor model (+ a `ratio` step: the spread of the
  // measured ratios across plans, scripts/semianalysis.mjs ratioRule).
  X1: 0.15,
  // Other model on the same plan, valued as a vendor-stated multiple of a measured model's usage (OpenAI:
  // GPT-6.3 Astra gets "about 3×" GPT-6.2 Astra's included usage on Plus and Pro). The same evidence as P1, a
  // vendor's stated ratio for a cell no one measured, so the same σ: it covers the "about" and a meter
  // that might not count every token kind at a third.
  M0: 0.25,
  M1: 0.15, // other model, same pool, vendor-stated price-proportional draw (Devin's shared $ pool)
  M2: 0.3, // other model, same pool, official rate card not guaranteed (OpenAI)
  // Other model, price ratio assumed (the model draws the same $ quota at API list prices), any ratio.
  // SemiAnalysis 2026-12-03 against the rule's Claude rows as published before it: Max Sonnet 5.5
  // 76.82× vs 42.1× (×1.82), Ultra Sonnet 5.5 ×1.55, Max Haiku 5.5 ×1.43, Pro Haiku 5.5 ×0.98.
  // RMS of the log misses 0.41 (80% range ×1.70) leaves Max Sonnet out; the misses are one-sided and
  // n = 4, so the step's 80% half-width is set to the largest: ln(76.8195 / 42.1) / 1.2816 = 0.469
  // (was 0.25 for ≤ 5×, 0.45 for > 5×). The misses are no smaller on a ×2 price gap (Sonnet) than on
  // ×40 (Haiku), so one σ for every ratio. Applied to every vendor: the assumption is the same.
  M3: 0.47,
  // Ruled model weight (Fable), and any Fable row valued by another model's price. SemiAnalysis Fable 5.2
  // (whole week) vs the price ratio from Opus 5.5 on the same plan: ×2.33 (Max), ×2.38 (Ultra). With the
  // pooled Opus 5.5 anchors (σ 0.16–0.18) the 80% range covers both at a step of 0.70 (was 0.45).
  M3far: 0.7,
  // Other Gemini model on a Google AI plan, assumed to draw Gemini 4 Neon's pool at API prices, when no
  // ratio is measured on a sibling plan. SemiAnalysis 2026-12-03: Gemini 4 Carbon = Neon ÷ 3 on every
  // tier (Hydrogen = Neon). The 80% range covers a ×3 miss: ln 3 / 1.2816 = 0.857 (was M1 0.15).
  M3pool: 0.86,
  // Kimi K3 from measured K3.1 Pro traffic. A raw-token pool and a $ pool differ by × 1.5 on these rows
  // (docs/RELIABILITY.md § Disagreements worth measuring); ln 1.5 ÷ z80 (1.2816) = 0.316 covers both.
  M3proxy: 0.32,
  M4: 0.7, // successor assumed equal to predecessor
  M5: 1.0, // model with its own weight / cap valued by another model's multiple
  // Kimi: K3.1 Pro from K3's pool by list-price blend. The arithmetic undoes Fei2411's K3 conversion of
  // K3.1 Pro traffic (K3 row = measured tokens × K3 price), so a raw-token and a $ pool give the same
  // K3.1 Pro value; the step covers the untested pool share between the two models on the v2 plans.
  token: 0.15,
  T45: 0.15, // data older than 45 days
  T90: 0.3, // data older than 90 days
};
// Yearly billing fee from an official annual list price (same step as S1).
export const BILLING_STEP_SIGMA = STEP_SIGMA.S1;
export const UPSTREAM_FLOOR = { high: 0.08, medium: 0.18, low: 0.4 };

// Display buckets for step σ (Methodology table, docs/RELIABILITY.md).
// Snapped for display only; the computation keeps the unrounded values. Reasons:
//  - several values carry their own evidence (X1 0.15 from 7 quads RMS 0.145, M3 0.47 from the SemiAnalysis
//    misses of the price ratio, M1 0.15 from the
//    Gemini parity controls, the effort and agent terms from live LOOCV); snapping 0.15 to 0.2 or
//    0.25 to 0.2 would move them by 25–33% with no new data;
//  - the level thresholds (0.18 / 0.40 / 0.70) sit between buckets, so snapping would move rows
//    across levels on rounding alone;
//  - the calibration ledger compares fitted σ against the prior actually used.
// The buckets state the precision the priors really have; the exact values stay in
// stats.reliability.steps for anyone recomputing a row.
export const SIGMA_BUCKETS = [0.05, 0.1, 0.2, 0.35, 0.5, 0.7];
/** Nearest bucket in log space; anything ≥ 0.7 shows as 0.7 (Speculative territory). */
export function bucketSigma(s) {
  if (!(s > 0)) return 0;
  let best = SIGMA_BUCKETS[0];
  for (const b of SIGMA_BUCKETS) if (Math.abs(Math.log(s / b)) < Math.abs(Math.log(s / best))) best = b;
  return best;
}

// SDK / headless client weighting of the Claude 5-hour window (roadmap 2).
// T3 Code drives Claude through the Agent SDK (entrypoint `sdk-ts`), which the 5h meter charges
// faster than interactive clients for the same tokens:
//  - anthropics/claude-code#97074 (opened 2026-09-25): Max, Opus 5, controlled A/B 1.8×; Pro repro
//    2.0× (1.8–2.2); passive desktop-vs-sdk-cli logs 1.30–1.49×; kler/claude-usage-ab (Team,
//    Opus 5.5) sdk-ts 2.97× (2.80–3.15), sdk-cli 2.83× vs claude-vscode; T3 Code via sdk-ts on
//    Max 5x 2.4× (1.9–3); Theo (T3 Code maintainer) 1.6–1.7× on the 5h bar, weekly unchanged.
//  - anthropics/claude-code#111890 (opened 2026-11-23): Pro, 8 controlled runs, 1.86× overall,
//    1.54× in the latest single run.
// Central 2.1 is the refit across these reports; 1.8–2.9 is taken as the 80% range.
// Caveat: two reports (Theo; elmariodev 0–1 weekly pp per arm) see no weekly-bar effect. On a plan
// whose weekly limit binds at full use the factor would then be smaller than this.
export const SDK_CLIENT = { central: 2.1, lo: 1.8, hi: 2.9 };
export const SDK_CLIENT_SIGMA = Math.log(SDK_CLIENT.hi / SDK_CLIENT.lo) / (2 * 1.2816);

/**
 * T3 cross-harness σ from stats.reliability.t3Harness.
 * The old 0.35 came from max-effort turn lengths only (11.8 vs 7.3 min, n ≤ 3 per side). The
 * T3-vs-AA-agent gap (Codex 0.68, Claude Code 0.16) is mostly on the AA side: AA tasks run 16 vs
 * 53 min in the two harnesses, T3 turns 5.8 vs 6.8. So the term is the spread of T3 turn length
 * between harnesses: n-weighted sd of ln(min/turn) over groups with n ≥ 3, small-sample corrected.
 * Floor 0.15: the groups mix models and efforts, and effort-adjusted vendor offsets reach ±0.3
 * (Google); cap 0.35 (the old value). Fallback 0.2 with fewer than two usable groups.
 */
export function t3HarnessSigma(groups) {
  const g = Object.values(groups || {}).filter((x) => x.n >= 3 && x.minPerTurn > 0);
  if (g.length < 2) return { sigma: 0.2, raw: null, groups: g.length };
  const W = g.reduce((a, x) => a + x.n, 0);
  const mu = g.reduce((a, x) => a + x.n * Math.log(x.minPerTurn), 0) / W;
  const v = (g.reduce((a, x) => a + x.n * (Math.log(x.minPerTurn) - mu) ** 2, 0) / W) * (g.length / (g.length - 1));
  const raw = Math.sqrt(v);
  return { sigma: Math.min(0.35, Math.max(0.15, raw)), raw: Number(raw.toFixed(4)), groups: g.length };
}
export const TRANSFER_KINDS = new Set(["P0", "P1", "P2", "X1", "M0", "M1", "M2", "M3", "M3far", "M3pool", "M3proxy", "M4", "M5", "token"]);
export const CAPPED_KINDS = new Set(["M4", "M5"]);

export const qsum = (...xs) => Math.sqrt(xs.reduce((a, x) => a + (Number.isFinite(x) ? x * x : 0), 0));
/** Level from σ. `kind` (chainKind) sets the High cutoff; without one the absolute 0.18 (σ_S checks). */
export const levelFromSigma = (s, kind = "published") =>
  s <= (LEVEL_SIGMA_HIGH[kind] ?? LEVEL_SIGMA.high) + 1e-9
    ? "high"
    : s <= LEVEL_SIGMA.medium + 1e-9
      ? "medium"
      : s <= LEVEL_SIGMA.low + 1e-9
        ? "low"
        : "speculative";
export const levelFromScore = (p) =>
  !(p > 0) ? "high" : p <= LEVEL_SCORE_PTS.high ? "high" : p <= LEVEL_SCORE_PTS.medium ? "medium" : p <= LEVEL_SCORE_PTS.low ? "low" : "speculative";
export const worseLevel = (...ls) => ls.filter(Boolean).reduce((a, b) => (LEVEL_RANK[b] > LEVEL_RANK[a] ? b : a), "high");
export const levelRank = (l) => LEVEL_RANK[l] ?? 3;

/** A chain: steps origin-first ({k, s, t}), display lines nearest-first, anchors (entry ids). */
export function makeChain({ steps = [], lines = [], anchors = [], cap = null, flags = [], drop = 0 } = {}) {
  const c = { steps, lines, anchors, cap, flags, drop };
  c.s = qsum(...steps.map((x) => x.s));
  return c;
}
export function extendChain(base, step, line, extra = {}) {
  const prefix = extra.at ? `${extra.at}: ` : "";
  const keep = base.steps.filter((x) => !(extra.dropKinds || []).includes(x.k));
  const dropped = base.steps.filter((x) => (extra.dropKinds || []).includes(x.k));
  return makeChain({
    steps: [...keep, ...(Array.isArray(step) ? step : step ? [step] : [])],
    lines: [...(line ? [line] : []), ...base.lines.map((l, i) => (i === 0 ? prefix + l : l))],
    anchors: [...new Set([...(extra.anchorId ? [extra.anchorId] : []), ...base.anchors])],
    cap: extra.cap !== undefined ? extra.cap : base.cap,
    flags: [...new Set([...base.flags, ...(extra.flags || [])])],
    drop: dropped.reduce((a, x) => a + x.s * x.s, base.drop || 0),
  });
}
export const chainDerived = (c) => c.steps.some((x) => TRANSFER_KINDS.has(x.k));
export const chainCapped = (c) => c.steps.some((x) => CAPPED_KINDS.has(x.k)) || c.flags.includes("stale");

// One account, one screenshot, one tweet, one known account, one Priors user, or an anchor not parsed.
export const SINGLE_SOURCE_KINDS = new Set(["S4", "S5", "S6", "S7", "T", "prelim", "unresolved"]);
export const AGE_KINDS = new Set(["T45", "T90"]);
/** `published`: first step S1 / S2 and no transfer step; else `measured`. */
export const chainKind = (c) => {
  const first = c?.steps?.[0]?.k;
  return (first === "S1" || first === "S2") && !chainDerived(c) ? "published" : "measured";
};
/**
 * High gates of a measured-kind chain: a transfer step (†), a single-source step, an age step
 * (T45 / T90), or a data date more than HIGH_MAX_AGE days before the build (`dataDate`, `today`). Returns { level: "medium", why: [...] } when any holds, else null. Published chains: null.
 */
export const HIGH_MAX_AGE = 45; // days, data date (latest date in dataDate) to build date
export function highGate(c, { dataDate = null, today = null } = {}) {
  if (chainKind(c) !== "measured") return null;
  const why = [];
  if (chainDerived(c)) why.push("transfer");
  if (c.steps.some((x) => SINGLE_SOURCE_KINDS.has(x.k))) why.push("single source");
  const d = lastDate(dataDate);
  if (c.steps.some((x) => AGE_KINDS.has(x.k)) || (d && today && daysBetween(d, today) > HIGH_MAX_AGE)) why.push("older than 45 days");
  return why.length ? { level: "medium", why } : null;
}

/**
 * Per kind, the share of shown rows (level High or Medium) whose σ is at or under that kind's High
 * cutoff. `rows`: [{ kind, sigma, level }]. Returns { published, measured } (null when a kind has no rows).
 */
export function highShares(rows) {
  const out = {};
  for (const kind of Object.keys(LEVEL_SIGMA_HIGH)) {
    const shown = rows.filter((r) => r.kind === kind && (r.level === "high" || r.level === "medium"));
    out[kind] = shown.length ? r4(shown.filter((r) => r.sigma <= LEVEL_SIGMA_HIGH[kind] + 1e-9).length / shown.length) : null;
  }
  return out;
}

/**
 * Recalibration flag: a kind whose share (deploy line `highShare`) lies outside RECAL_BAND on each of the
 * last RECAL_RUNS deploy lines. A deploy line without the share breaks the run. Reported, never applied.
 */
export function recalDue(lines, { band = RECAL_BAND, runs = RECAL_RUNS } = {}) {
  const deploys = lines.filter((l) => l.t === "deploy");
  const last = deploys.slice(-runs);
  const kinds = Object.keys(LEVEL_SIGMA_HIGH).filter(
    (k) => last.length === runs && last.every((l) => Number.isFinite(l.highShare?.[k]) && (l.highShare[k] < band[0] || l.highShare[k] > band[1]))
  );
  return { due: kinds.length > 0, kinds };
}

/** Apply an upstream grade floor: the parsed chain may lower a level, never raise it. */
export function applyFloor(chain, grade, who) {
  const f = UPSTREAM_FLOOR[grade];
  if (f && chain.s < f) {
    chain.steps.push({ k: "floor", s: Number(Math.sqrt(f * f - chain.s * chain.s).toFixed(4)), t: `${who} ${grade}` });
    chain.s = qsum(...chain.steps.map((x) => x.s));
  }
  if (grade === "high" || grade === "medium" || grade === "low") chain.cap = chain.cap ? worseLevel(chain.cap, grade) : grade;
  return chain;
}

/** Add an inconsistency penalty in quadrature (one per cell: the largest). */
export function addPenalty(chain, sigma, line, flag = "inconsistent") {
  const prev = chain.steps.find((x) => x.k === "inconsistent");
  if (prev && prev.s >= sigma) return chain;
  if (prev) chain.steps.splice(chain.steps.indexOf(prev), 1);
  chain.steps.push({ k: "inconsistent", s: Number(sigma.toFixed(4)), t: line });
  if (!chain.flags.includes(flag)) chain.flags.push(flag);
  chain.lines = [...chain.lines.filter((l) => !l.startsWith("inconsistent")), line];
  chain.s = qsum(...chain.steps.map((x) => x.s));
  return chain;
}

// ---------- dates ----------
export function lastDate(raw) {
  const s = String(raw || "");
  let best = null;
  for (const m of s.matchAll(/(\d{4})-(\d{2})(?:-(\d{2}))?/g)) {
    const d = m[3] ? `${m[1]}-${m[2]}-${m[3]}` : new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).toISOString().slice(0, 10);
    if (!best || d > best) best = d;
  }
  return best;
}
export const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// ---------- Fei2411 chain parser (§4.2) ----------
const RE_TWEET = /X @|推文|twitter|x\.com/i;
const RE_GATEWAY = /第三方|网关|relay/i;
const RE_SHOT = /截图/;
const RE_MAINT = /维护者(本机|本地|实测|提供样本)/;
const RE_ISSUE = /issue #\d+/i;
const RE_BREAKDOWN = /(读|cache|缓存读)[^，；]{0,12}[\d.]+\s*[KMBkmb]?/i;
const RE_PROMO = /促销|活动期/;
const RE_ATTRIB = /为推断|是否全归|另有用量|若周内另有|归属.{0,10}推断/;

function parsePp(src, note) {
  const grab = (raw) => {
    const out = [];
    // An aside that names a dropped reading ("（旧 31pp / 8.70 亿不入权；…已丢弃）") is not the value's reading.
    const t = String(raw || "").replace(/（[^）]*(?:不入权|丢弃|不采)[^）]*）/g, "");
    for (const m of String(t || "").matchAll(/(\d+(?:\.\d+)?)%\s*→\s*(\d+(?:\.\d+)?)%/g)) out.push(Math.abs(Number(m[2]) - Number(m[1])));
    for (const m of String(t || "").matchAll(/\+?(\d+(?:\.\d+)?)\s*(?:pp|个百分点)/g)) out.push(Number(m[1]));
    for (const m of String(t || "").matchAll(/(?:＝|=|÷)\s*周额度[^0-9]{0,20}(\d+(?:\.\d+)?)%/g)) out.push(Number(m[1]));
    for (const m of String(t || "").matchAll(/÷\s*(\d+(?:\.\d+)?)%/g)) out.push(Number(m[1]));
    return out.filter((x) => x > 0 && x <= 400);
  };
  const a = grab(src);
  if (a.length) return Math.max(...a.slice(0, 3));
  const b = grab(note);
  return b.length ? Math.max(...b.slice(0, 3)) : null;
}

const CN_NUM = { 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const cnNum = (s) => CN_NUM[s] ?? Number(s);
/**
 * Accounts or sources a Fei2411 sample's source text states: "两个 Pro 账号" → 2 accounts, "五源" → 5
 * sources, "A 与 B … 按百分点合并" → 2 sources (+1 per 及). Returns { n, label } for n ≥ 2, else null.
 */
export function statedSources(src) {
  const t = String(src || "");
  const acc = /([两二三四五六七八九]|\d+)\s*个[^，；]{0,8}账号/.exec(t) || /\b(\d+)\s+accounts\b/i.exec(t);
  if (acc && cnNum(acc[1]) >= 2) return { n: cnNum(acc[1]), label: `${cnNum(acc[1])} accounts` };
  const srcN = /([两二三四五六七八九]|\d+)源/.exec(t);
  if (srcN && cnNum(srcN[1]) >= 2) return { n: cnNum(srcN[1]), label: `${cnNum(srcN[1])} sources` };
  const merged = /与([^；]{0,160}?)按百分点合并/.exec(t);
  if (merged) {
    const n = 2 + (merged[1].match(/及/g) || []).length;
    return { n, label: `${n} sources` };
  }
  return null;
}

/** Shorten a plan name for chain lines ("Claude Max" → "Max", "Google AI Ultra 5x" → "Ultra 5x"). */
export function shortPlan(plan) {
  return String(plan || "")
    .replace(/^(Claude|Google AI|ChatGPT|Kimi|SuperGrok|GitHub Copilot)\s+/i, "")
    .replace(/\s*\(9\/14\+\)/, "");
}
export function shortModel(m) {
  return String(m || "").replace(/^Claude\s+/i, "");
}

/**
 * Build the subsidy chain for one Fei2411 points.csv row. `ctx` = { byId, byPlanModel, today, cellName(row), memo }.
 */
export function feiChain(row, ctx, depth = 0, seen = new Set()) {
  if (ctx.memo.has(row.id)) return ctx.memo.get(row.id);
  const conf = String(row.confidence || "medium").toLowerCase();
  const src = String(row.source || "");
  const note = String(row.note || "");
  const text = `${src} ${note}`;
  const kind = row.data_date_kind;
  const date = lastDate(row.data_date);
  let chain;
  if (row.billing === "metered") {
    chain = makeChain({ steps: [{ k: "S1", s: STEP_SIGMA.S1, t: "list price" }], lines: ["list price"] });
    ctx.memo.set(row.id, chain);
    return chain;
  } else if (kind === "official") {
    const s = conf === "high" ? 0.05 : conf === "medium" ? STEP_SIGMA.S2 : 0.4;
    chain = makeChain({ steps: [{ k: conf === "high" ? "S1" : "S2", s, t: "official" }], lines: [`official${date ? `, ${date}` : ""}`] });
  } else if (kind === "sample") {
    const pp = parsePp(src, note);
    const maint = RE_MAINT.test(src);
    const issue = RE_ISSUE.test(src);
    const tweet = RE_TWEET.test(src) && !maint && !issue;
    const gateway = RE_GATEWAY.test(src);
    const shot = RE_SHOT.test(src) && !maint && !issue;
    const breakdown = RE_BREAKDOWN.test(text);
    let k, label;
    if (gateway || tweet || shot) {
      // Tweets and single screenshots start Low; Medium only with a first-party panel,
      // a token breakdown and ≥15 pp of quota (Admiralty-style source × information grading).
      if (!gateway && breakdown && pp >= 15) {
        k = "S5";
        label = tweet ? "tweet screenshot" : "1 screenshot";
      } else {
        k = "S6";
        label = gateway ? "gateway panel" : tweet ? "tweet" : "1 screenshot";
      }
    } else if (conf === "high" && statedSources(src)) {
      // S3 only when the source text states the accounts or sources; an upstream `high` alone is S4.
      k = "S3";
      label = statedSources(src).label;
    } else {
      k = "S4";
      label = "1 account";
    }
    const steps = [{ k, s: STEP_SIGMA[k], t: label }];
    if (pp > 0) {
      const sr = 0.41 / pp;
      if (sr > 0.02) steps.push({ k: "reading", s: Number(sr.toFixed(4)), t: `integer % over ${pp} pp` });
    }
    if (RE_PROMO.test(text)) steps.push({ k: "promo", s: STEP_SIGMA.promo, t: "promo period" });
    if (RE_ATTRIB.test(text)) steps.push({ k: "attribution", s: STEP_SIGMA.attribution, t: "attribution inferred" });
    if (String(row.workload || "").toLowerCase() === "measured" || /未折算/.test(text)) {
      steps.push({ k: "raw", s: STEP_SIGMA.raw, t: "raw tokens" });
    }
    if (date && ctx.today) {
      const age = daysBetween(date, ctx.today);
      if (age > 90) steps.push({ k: "T90", s: STEP_SIGMA.T90, t: `${age} d old` });
      else if (age > 45) steps.push({ k: "T45", s: STEP_SIGMA.T45, t: `${age} d old` });
    }
    // Kimi CN pools were measured on K3.1 Pro traffic; a K3 row needs a price-ratio model step.
    if (/^kimi-k3$/.test(row.model) && /k3\.1-pro/i.test(text)) {
      steps.push({ k: "M3proxy", s: STEP_SIGMA.M3proxy, t: "measured on K3.1 Pro" });
    }
    const line = [label, pp ? `${pp} pp` : null, date].filter(Boolean).join(", ");
    const proxy = steps.some((x) => x.k === "M3proxy");
    chain = makeChain({ steps, lines: proxy ? ["Kimi K3.1 Pro measurement (price ratio)", line] : [line] });
  } else {
    // derived: resolve the anchor, then classify the step
    let anchor = null;
    let step;
    let line;
    const m = /^由同套餐 (\S+) ([\d.]+) 亿 × ([\d.]+)/.exec(src);
    if (m) {
      anchor = ctx.byId.get(`${row.id.split("::")[0]}::${m[1]}`) || null;
      const r = Number(m[3]);
      // Google AI plans only (ids google_…); a Gemini model on another vendor's plan is a plain price ratio.
      const priceProp = /^google_/.test(row.id);
      // Google AI plans: "same pool at API prices", which SemiAnalysis found false for Gemini 4 Carbon (÷ 3).
      if (priceProp) step = { k: "M3pool", s: STEP_SIGMA.M3pool, t: "same pool at API prices" };
      else if (Math.abs(r - 1) < 1e-6) step = { k: "M1", s: STEP_SIGMA.M1, t: "same pool" };
      else if (/fable/i.test(row.model)) step = { k: "M3far", s: STEP_SIGMA.M3far, t: "ruled model weight" };
      else step = { k: "M3", s: STEP_SIGMA.M3, t: "price ratio" };
      // r scales the anchor's token allowance by the price ratio; in $ the quota is the same.
      line = `${shortModel(anchor ? ctx.modelName(anchor) : m[1])} tokens × ${Number(r.toFixed(3))} (price ratio)`;
    } else {
      if (/由 .* 共享周池/.test(src)) step = { k: "M1", s: STEP_SIGMA.M1, t: "shared $ pool" };
      else if (/官方/.test(text) && /(倍率|worth|\d+\/\d+|为.*的\d倍)/.test(text)) step = { k: "P1", s: STEP_SIGMA.P1, t: "official plan ratio" };
      else step = { k: "P2", s: STEP_SIGMA.P2, t: "ruled plan ratio" };
    }
    if (!anchor && row.data_date_from) {
      const want = row.data_date_from.split("、")[0].trim();
      anchor = ctx.byLabel.get(want) || null;
    }
    if (anchor && anchor.id === row.id) anchor = null;
    let base;
    if (anchor && depth < 6 && !seen.has(anchor.id)) {
      seen.add(row.id);
      base = feiChain(anchor, ctx, depth + 1, seen);
      if (!line) {
        const f = ctx.subsidyOf(row) / ctx.subsidyOf(anchor);
        line = `${ctx.cellName(anchor)} × ${Number.isFinite(f) ? Number(f.toFixed(3)) : "?"} (${step.t})`;
      }
      chain = extendChain(base, step, line, { at: ctx.cellName(anchor), anchorId: anchor.id });
    } else {
      const f = UPSTREAM_FLOOR[conf] || 0.4;
      chain = makeChain({
        steps: [{ k: "unresolved", s: f, t: "anchor not parsed" }, step],
        lines: [line || `derived (${step.t})`],
        flags: ["unresolved"],
      });
    }
  }
  applyFloor(chain, conf, "Fei");
  ctx.memo.set(row.id, chain);
  return chain;
}

// ---------- Claude quota token weighting (§3.3) ----------
// Scenarios (cacheRead, cacheWrite1h) consistent with Fei #98; index 1 is the central weight set.
export const MIX_SCENARIOS = [
  { cacheRead: 0.31, cacheWrite1h: 1.0 },
  { cacheRead: 0.5, cacheWrite1h: 0.625 },
  { cacheRead: 0.56, cacheWrite1h: 0.5 },
  { cacheRead: 0.81, cacheWrite1h: 0 },
];
export const MIX_CENTRAL = 1;

/** φ per scenario for a $ mix { read, w1h, w5m, input, output }. */
export function phiVector(d) {
  if (!d) return null;
  const tot = (d.read || 0) + (d.w1h || 0) + (d.w5m || 0) + (d.input || 0) + (d.output || 0);
  if (!(tot > 0)) return null;
  return MIX_SCENARIOS.map(
    (w) => (w.cacheRead * (d.read || 0) + w.cacheWrite1h * (d.w1h || 0) + (d.w5m || 0) + (d.input || 0) + (d.output || 0)) / tot
  );
}

/** Parse Fei's "段 worth $X（读 A×$p＋1h写 B×$p＋入 C×$p＋出 D×$p）" into list $ by kind. */
export function parseFeiSampleMix(note) {
  const t = String(note || "");
  // First "worth $X（…）" group: the sample's own list dollars by token kind.
  const m0 = /worth \$[\d.,]+\s*[（(]/.exec(t);
  if (!m0) return null;
  const seg = t.slice(m0.index, m0.index + 300).split(/[）)]/)[0];
  const out = { read: 0, w1h: 0, w5m: 0, input: 0, output: 0 };
  let any = false;
  const mult = { "": 1, k: 1e3, K: 1e3, m: 1e6, M: 1e6, b: 1e9, B: 1e9 };
  for (const m of seg.matchAll(/(cache读|缓存读|读|1h\s*写|5m\s*写|写|非缓存输入|入|输出|出)\s*([\d.,]+)\s*([KMBkmb]?)\s*×\s*\$([\d.]+)/g)) {
    const n = Number(m[2].replace(/,/g, "")) * (mult[m[3]] ?? 1);
    const usd = (n / 1e6) * Number(m[4]);
    if (!Number.isFinite(usd)) continue;
    const kind = m[1].replace(/\s+/g, "");
    if (/读/.test(kind)) out.read += usd;
    else if (kind === "1h写") out.w1h += usd;
    else if (/写/.test(kind)) out.w5m += usd;
    else if (/入/.test(kind)) out.input += usd;
    else out.output += usd;
    any = true;
  }
  // The row's stated list worth (φ denominator for the fitted correction; phiVector ignores it).
  const worth = Number((/worth \$([\d.,]+)/.exec(m0[0])?.[1] || "").replace(/,/g, ""));
  if (any && worth > 0) out.worth = worth;
  // "写入是 1h，仍按 5 分钟 $5": 1-hour writes priced at the 5-minute rate.
  if (any && out.w5m > 0 && /写入(是|为)\s*1h/.test(t)) out.w5mAre1h = true;
  return any ? out : null;
}

/** Same $ mix with its cache writes counted as 1-hour writes (for the TTL-unknown range). */
export const asHourWrites = (d) => (d ? { ...d, w1h: (d.w1h || 0) + (d.w5m || 0), w5m: 0 } : null);

/** $ mix from token counts and per-1M prices (5-minute writes at 1.25× input). */
export function dollarMixFromTokens(tok, p) {
  if (!tok || !p || p.inputPer1M == null || p.outputPer1M == null) return null;
  const cached = p.cacheHitPer1M ?? p.inputPer1M * 0.1;
  return {
    read: ((tok.cached || 0) / 1e6) * cached,
    w1h: 0,
    w5m: ((tok.written || 0) / 1e6) * p.inputPer1M * 1.25,
    input: ((tok.fresh || 0) / 1e6) * p.inputPer1M,
    output: ((tok.output || 0) / 1e6) * p.outputPer1M,
  };
}

/** AA Intelligence Index cost breakdown → $ mix (AA cache writes taken as 5-minute). */
export function dollarMixFromAa(b) {
  if (!b || !(b.total > 0)) return null;
  return { read: b.cacheRead || 0, w1h: 0, w5m: b.cacheWrite || 0, input: b.nonCacheInput || 0, output: b.output || 0 };
}

/** Fei's anthropic workload convention (tokens) priced at the model's list prices. */
export function conventionMix(mixTok, p) {
  if (!mixTok || !p || p.inputPer1M == null) return null;
  const cached = p.cacheHitPer1M ?? p.inputPer1M * 0.1;
  return {
    read: (mixTok.cache || 0) * cached,
    w1h: 0,
    w5m: (mixTok.cacheWrite || 0) * p.inputPer1M * 1.25,
    input: (mixTok.input || 0) * p.inputPer1M,
    output: (mixTok.output || 0) * (p.outputPer1M || 0),
  };
}

/** Correction factor S_eff / S = φ(sample) / φ(metric), central and scenario range; σ from the range. */
export function mixFactor(phiSample, phiMetric, phiMetricAlt = null) {
  if (!phiSample || !phiMetric) return null;
  const f = phiSample.map((x, i) => x / phiMetric[i]);
  // The metric's cache-write TTL is not published: the range also spans its writes weighted as 1-hour writes.
  const fAlt = phiMetricAlt ? phiSample.map((x, i) => x / phiMetricAlt[i]) : [];
  const lo = Math.min(...f, ...fAlt);
  const hi = Math.max(...f, ...fAlt);
  // Treat the scenario spread as an 80% interval.
  const sigma = Math.max(0.05, Math.log(hi / lo) / (2 * Z80));
  return { f: Number(f[MIX_CENTRAL].toFixed(4)), lo: Number(lo.toFixed(4)), hi: Number(hi.toFixed(4)), sigma: Number(sigma.toFixed(4)) };
}

// ---------- Quota-weight fit (data/quota-weights/fit.json, docs/QUOTA-WEIGHTS.md) ----------
export const QUOTA_FIT_SCHEMA = "quota-weights.fit/1";
export const QUOTA_KINDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"];
export const QUOTA_STATUS = ["validated", "provisional", "unmeasured"];
const STATUS_RANK = { validated: 0, provisional: 1, unmeasured: 2 };
export const worseStatus = (...ss) => ss.reduce((a, b) => ((STATUS_RANK[b] ?? 2) > (STATUS_RANK[a] ?? 2) ? b : a), "validated");
export const MIX_SIGMA_FLOOR = 0.03;

/** Parse fit.json text; missing or unreadable → no cells (every cell unmeasured). */
export function parseQuotaFit(text) {
  try {
    const j = JSON.parse(text);
    if (j?.schema !== QUOTA_FIT_SCHEMA || !Array.isArray(j.cells)) return { present: false, error: `schema ${j?.schema}`, cells: new Map() };
    return { present: true, generatedAt: j.generatedAt || null, cells: new Map(j.cells.map((c) => [c.key, c])) };
  } catch (err) {
    return { present: false, error: String(err?.message || err), cells: new Map() };
  }
}
export const quotaCellKey = (model, bar, cls, vendor = "anthropic") => `${vendor}/${model}/${bar}/${cls}`;
/** Client class of a Fei sample from its source / note text: `sdk` for -p, SDK or relay traffic. */
export const sampleClientClass = (text) => (/(^|\s)-p\b|claude -p|无头|headless|Agent SDK|\bSDK\b|relay|第三方/i.test(String(text || "")) ? "sdk" : "interactive");

/**
 * φ of a $ mix { read, w1h, w5m, input, output } under quota weights w (QUOTA_KINDS names).
 * `writesAs1h`: the mix's write dollars are 5-minute list $ of writes metered at the 1-hour rate
 * (benchmark mixes on a plan client; Fei rows flagged `w5mAre1h`), so their weight is w_1h × p1h / p5m. Denominator: `d.worth`
 * when given (the list worth the subsidy was computed from), else the mix total.
 * Returns null when a weight the mix needs is null.
 */
export function phiQuota(d, w, { writesAs1h = false, p1hOver5m = 1.6 } = {}) {
  if (!d || !w) return null;
  writesAs1h = writesAs1h || d.w5mAre1h === true;
  const parts = [
    ["cacheRead", d.read],
    ["cacheWrite1h", d.w1h],
    [writesAs1h ? "cacheWrite1h" : "cacheWrite5m", d.w5m, writesAs1h ? p1hOver5m : 1],
    ["input", d.input],
    ["output", d.output],
  ];
  let num = 0;
  let tot = 0;
  for (const [k, usd, mult = 1] of parts) {
    const x = usd || 0;
    tot += x;
    if (!(x > 0)) continue;
    const wk = w[k];
    if (wk == null || !Number.isFinite(wk)) return null;
    num += wk * mult * x;
  }
  const den = d.worth > 0 ? d.worth : tot;
  return den > 0 ? num / den : null;
}
const drawWeights = (cell, i) => {
  const d = cell?.draws?.[i];
  return d ? Object.fromEntries((cell.drawKinds || QUOTA_KINDS).map((k, j) => [k, d[j]])) : null;
};

/**
 * Correction S_eff / S = φ(sample) / φ(metric) from validated cells (§5.4): central from the fitted
 * weights, range and σ from paired bootstrap draws (the same draw when both mixes use one cell).
 * G6: when the 95% range of F contains 1, F = 1. σ = √(sd(ln F)² + τ_b² + 0.03²).
 */
export function quotaMixFromCells({ sampleMix, metricMix, sampleCell, metricCell, metricWritesAs1h = true, p1hOver5m = 1.6 }) {
  if (!sampleMix || !metricMix || !sampleCell || !metricCell) return null;
  const ps = phiQuota(sampleMix, sampleCell.weights);
  const pm = phiQuota(metricMix, metricCell.weights, { writesAs1h: metricWritesAs1h, p1hOver5m });
  if (!(ps > 0) || !(pm > 0)) return null;
  const n = Math.min(sampleCell.draws?.length || 0, metricCell.draws?.length || 0);
  const lnF = [];
  for (let i = 0; i < n; i++) {
    const a = phiQuota(sampleMix, drawWeights(sampleCell, i));
    const b = phiQuota(metricMix, drawWeights(metricCell, i), { writesAs1h: metricWritesAs1h, p1hOver5m });
    if (a > 0 && b > 0) lnF.push(Math.log(a / b));
  }
  if (lnF.length < 20) return null;
  const sorted = [...lnF].sort((x, y) => x - y);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
  const m = lnF.reduce((s, x) => s + x, 0) / lnF.length;
  const sdLn = Math.sqrt(lnF.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, lnF.length - 1));
  const tauB = Math.max(0, ...Object.values(sampleCell.tauBetween || {}), ...Object.values(metricCell.tauBetween || {}).filter(Number.isFinite));
  let f = ps / pm;
  const lo = Math.exp(q(0.025));
  const hi = Math.exp(q(0.975));
  const containsOne = lo <= 1 && hi >= 1;
  if (containsOne) f = 1;
  const sigma = qsum(sdLn, tauB, MIX_SIGMA_FLOOR);
  return { f: Number(f.toFixed(4)), lo: Number(lo.toFixed(4)), hi: Number(hi.toFixed(4)), sigma: Number(sigma.toFixed(4)), g6: containsOne };
}

/**
 * Whether the build applies the fitted correction to a row: only when every cell the row uses is
 * `validated`, the sample has its own token mix, the sample comes from one model, and the
 * correction is not forced off. Returns { apply, status } (status = worst cell status).
 */
export function quotaMixDecision({ forcedOff = false, cells = [], sampleKnown = true, singleSampleModel = true }) {
  const status = cells.length ? worseStatus(...cells.map((c) => c?.status || "unmeasured")) : "unmeasured";
  return { apply: !forcedOff && status === "validated" && sampleKnown && singleSampleModel, status };
}

// ---------- cost and score steps (C) ----------
const sigmaFromPct = (pct, fallback) => (Number.isFinite(pct) && pct > 0 ? Math.log(1 + pct / 100) / 0.6745 : fallback);

export function costSteps(effortAcc, agentAcc, t3HarnessS = 0.2) {
  const x = effortAcc?.extrap || {};
  return {
    aa: 0.05,
    interp: sigmaFromPct(effortAcc?.interp?.costPct, 0.17),
    extrap: [sigmaFromPct(x.costPct1, 0.21), sigmaFromPct(x.costPct2, 0.37), sigmaFromPct(x.costPct3, 0.52), 0.7],
    arc: 0.39,
    agentSame: sigmaFromPct(agentAcc?.sameModel?.costPct, 0.16),
    agentCross: sigmaFromPct(agentAcc?.crossAgent?.costPct, 0.4),
    agentFit: sigmaFromPct(agentAcc?.model?.costPct, 0.25),
    agentFitBelow: 0.6,
    t3: (turns) => (turns >= 1000 ? 0.1 : turns >= 100 ? 0.25 : 0.4),
    t3Harness: t3HarnessS, // no fixed task: cross-harness turn length spread (t3HarnessSigma)
    cursor: 0.1,
    // Arena agent cost per task: the median of real Agent Mode tasks, so its error is the sample's (sessions).
    arena: (sessions) => (sessions >= 1000 ? 0.1 : sessions >= 100 ? 0.2 : 0.35),
    tokens: 0.03,
    pts: {
      interp: effortAcc?.interp?.intelPts ?? 1.1,
      extrap: [x.intelPts1 ?? 1.4, x.intelPts2 ?? 2.5, x.intelPts3 ?? 3.1, 4.6],
      arc: 2.9,
      agentSame: agentAcc?.sameModel?.pts ?? 1.4,
      agentCross: agentAcc?.crossAgent?.pts ?? 2.7,
      agentFit: agentAcc?.model?.pts ?? 2.8,
      agentFitBelow: 4.6,
    },
  };
}

export const r4 = (v) => Number(v.toFixed(4));

// ---------- Own quota measurements (data/quota-measurements, docs/RELIABILITY.md "Own measurements") ----------
const SEV_RANK = { error: 2, warning: 1 };
/**
 * Verdict of one measurement file after its known false positives: `falsePositives: [{ code,
 * reason }]` drops every flag with that code; the verdict is then the worst remaining severity
 * (error → contaminated, warning → check, else clean). A file without flags keeps its `verdict`.
 */
export function ownMeasurementVerdict(m) {
  const fp = (Array.isArray(m?.falsePositives) ? m.falsePositives : []).filter((x) => x?.code && x?.reason);
  const codes = new Set(fp.map((x) => x.code));
  if (!Array.isArray(m?.flags)) return { verdict: m?.verdict ?? null, falsePositives: fp };
  const worst = Math.max(0, ...m.flags.filter((f) => !codes.has(f.code)).map((f) => SEV_RANK[f.severity] ?? 0));
  const verdict = worst === 2 ? "contaminated" : worst === 1 ? "check" : "clean";
  return { verdict, falsePositives: fp };
}

/** API $ shares { uncachedInput, cachedInput, output } of a measurement file (its apiUsd). */
export function usdShares(m) {
  const u = m?.apiUsd;
  if (!(u?.total > 0)) return null;
  return { uncachedInput: u.uncachedInput / u.total, cachedInput: u.cachedInput / u.total, output: u.output / u.total };
}

/** $ shares of the per-1M-tokens metric: 3:1 input:output, no cache. */
export function tokensMetricShares(p) {
  if (!(p?.inputPer1M > 0) || !(p?.outputPer1M > 0)) return null;
  const tot = 3 * p.inputPer1M + p.outputPer1M;
  return { uncachedInput: (3 * p.inputPer1M) / tot, cachedInput: 0, output: p.outputPer1M / tot };
}

const shareDist = (a, b) => Math.hypot(a.uncachedInput - b.uncachedInput, a.cachedInput - b.cachedInput, a.output - b.output);

/** Widest workload gap of one cell: |ln| of the subsidy ratio and the $-share distance of the two files. */
export function workloadGap(ms) {
  let best = null;
  for (let i = 0; i < ms.length; i++)
    for (let j = i + 1; j < ms.length; j++) {
      const a = ms[i];
      const b = ms[j];
      const sa = usdShares(a);
      const sb = usdShares(b);
      if (!sa || !sb || !(a.subsidy?.est > 0) || !(b.subsidy?.est > 0)) continue;
      const lnGap = Math.abs(Math.log(a.subsidy.est / b.subsidy.est));
      const dist = shareDist(sa, sb);
      if (dist > 0 && (!best || lnGap > best.lnGap)) best = { lnGap: r4(lnGap), dist: r4(dist), files: [a.file ?? a.tag, b.file ?? b.tag] };
    }
  return best;
}

/** Token-mix σ (W1) of a vendor from a measured workload gap: the gap is an 80% range, floor 0.05. */
export function workloadGapSigma(lnGap) {
  return lnGap > 0 ? r4(Math.max(0.05, lnGap / (2 * Z80))) : 0.05;
}

/**
 * Extrapolation σ of a measured subsidy applied to a metric whose API $ mix lies away from the
 * measured workload: shift = lnGap × (distance from the measured workload ÷ distance between the
 * two measured workloads), in $-share space; the shift is the 80% bound either way (σ = shift ÷ Z80).
 */
export function extrapolationSigma({ gap, from, to }) {
  if (!gap || !from || !to || !(gap.dist > 0)) return null;
  const shift = (gap.lnGap * shareDist(from, to)) / gap.dist;
  return shift > 0 ? r4(shift / Z80) : null;
}

// ---------- ChatGPT token subsidy and re-sent input the meter skips (docs/RELIABILITY.md "Token subsidy") ----------
/**
 * Token-mix σ of a cell whose subsidy comes from fitted token weights: the widest 95% interval of
 * an identified weight, as a ln half-width ÷ 1.96; floor 0.05.
 */
export function tokenWeightSigma(file) {
  const halves = Object.values(file?.weights || {})
    .filter((w) => w?.identified && Array.isArray(w.ci95) && w.ci95[0] > 0)
    .map((w) => Math.log(w.ci95[1] / w.ci95[0]) / 2);
  return r4(Math.max(0.05, halves.length ? Math.max(...halves) / 1.959964 : 0));
}

/**
 * The agentic runs of a miss-share file: run count, smallest and largest miss share of API $,
 * the largest miss share of uncached-input $ (`phiHi`), and ln of the widest effective ÷ token
 * subsidy ratio, −ln(1 − largest share).
 */
export function missSummary(file) {
  const runs = (file?.runs || []).filter((r) => r.missShare > 0 && r.missUsd > 0 && r.uncachedInputUsd > 0);
  if (!runs.length) return null;
  // `shares[]` is the list new measurements are appended to; without it, the runs' own shares.
  const listed = (file?.shares || []).map((x) => x.missShare).filter((v) => v > 0 && v < 1);
  const m = (listed.length ? listed : runs.map((r) => r.missShare)).sort((a, b) => a - b);
  const hi = m.at(-1);
  return { runs: m.length, shares: m, lo: m[0], hi, phiHi: Math.max(...runs.map((r) => r.missUsd / r.uncachedInputUsd)), lnGap: r4(-Math.log(1 - hi)) };
}

/** Uncached-input share of the API $ of a token count { uncached, cached, output } at AA prices. */
export function uncachedUsdShare(tok, p) {
  if (!tok || !(p?.inputPer1M > 0) || !(p?.outputPer1M > 0)) return null;
  const unc = (tok.uncached || 0) * p.inputPer1M;
  const tot = unc + (tok.cached || 0) * (p.cacheHitPer1M ?? p.inputPer1M * 0.1) + (tok.output || 0) * p.outputPer1M;
  return tot > 0 && unc >= 0 ? unc / tot : null;
}

/**
 * Subsidy factor of a cost whose uncached input may hold re-sent input the meter does not charge.
 * Range: ×1 (no such input) to ×hiRatio (the highest subsidy measured ÷ the token subsidy).
 * Point: 1 ÷ √(1 − share), share = uncached-input share × phiHi, the largest part of this cost
 * that can be such input; the log-middle of the range when that falls outside it.
 * sigma = half the range in ln ÷ Z80; shift = ln distance from the point up to the range's middle
 * (the page moves the 80% band of the cost down by it, so the step alone spans ×1 to ×hiRatio).
 */
export function cacheMissFactor(uncachedShare, phiHi, hiRatio) {
  if (!(uncachedShare > 0) || !(phiHi > 0) || !(hiRatio > 1)) return null;
  const share = Math.min(0.9, uncachedShare * phiHi);
  let f = 1 / Math.sqrt(1 - share);
  if (!(f > 1 && f < hiRatio)) f = Math.sqrt(hiRatio);
  const ln = Math.log(hiRatio);
  return { f: r4(f), lo: 1, hi: r4(hiRatio), share: r4(share), sigma: r4(ln / (2 * Z80)), shift: r4(ln / 2 - Math.log(f)) };
}

// ---------- calibration ledger (roadmap 3; data/reliability/history.jsonl) ----------
// One line per derived subsidy cell whenever its value, σ or chain kinds change, one line when a
// previously derived cell turns direct, and one "deploy" summary line per recorded run.
export const CALIBRATION_MIN_N = 15;
export const CALIBRATION_MIN_COVERAGE = 0.6;

/** Compact ledger record for one subsidy cell. */
export function historyCell(id, value, sigma, kinds, derived, date) {
  return {
    d: date,
    id,
    v: Number(value.toPrecision(5)),
    s: r4(sigma),
    lo: Number((value * Math.exp(-Z80 * sigma)).toPrecision(4)),
    hi: Number((value * Math.exp(Z80 * sigma)).toPrecision(4)),
    k: [...new Set(kinds)],
    x: derived ? 1 : 0,
  };
}

/** Records to append: derived cells that are new or changed; direct cells right after a derived record. */
export function historyAppend(lines, cells) {
  const latest = new Map();
  for (const l of lines) if (!l.t) latest.set(l.id, l);
  const out = [];
  for (const c of cells) {
    const p = latest.get(c.id);
    if (c.x) {
      const same = p && p.x === 1 && Math.abs(p.v / c.v - 1) < 0.005 && Math.abs(p.s - c.s) < 0.005 && p.k.join() === c.k.join();
      if (!same) out.push(c);
    } else if (p && p.x === 1) {
      out.push(c);
    }
  }
  return out;
}

/**
 * Coverage of the old 80% subsidy ranges once a derived cell gets a direct measurement.
 * Per step kind: n, coverage, mean and sd of ln(direct / derived), and from n ≥ 15 the fitted σ of
 * that kind by moments: σ_k² = mean[ln² r − (σ_pred² − σ_k,prior²) − σ_direct²]. Never applied.
 */
export function calibrate(lines, priors = STEP_SIGMA) {
  const lastDerived = new Map();
  const cases = [];
  for (const l of lines) {
    if (l.t) continue;
    if (l.x) {
      lastDerived.set(l.id, l);
      continue;
    }
    const p = lastDerived.get(l.id);
    if (!p) continue;
    lastDerived.delete(l.id);
    cases.push({
      id: l.id, from: p.d, at: l.d, pred: p.v, lo: p.lo, hi: p.hi, s: p.s, v: l.v, sv: l.s, k: p.k,
      inside: l.v >= p.lo && l.v <= p.hi, lnr: r4(Math.log(l.v / p.v)),
    });
  }
  const byKind = {};
  for (const c of cases) for (const k of c.k) (byKind[k] ||= []).push(c);
  const summary = (cs, prior) => {
    const n = cs.length;
    const mean = cs.reduce((a, c) => a + c.lnr, 0) / n;
    const sd = n > 1 ? Math.sqrt(cs.reduce((a, c) => a + (c.lnr - mean) ** 2, 0) / (n - 1)) : null;
    const out = { n, coverage: r4(cs.filter((c) => c.inside).length / n), meanLn: r4(mean), sdLn: sd == null ? null : r4(sd) };
    if (prior != null) out.prior = prior;
    if (n >= CALIBRATION_MIN_N) {
      out.refitDue = true;
      if (prior != null) {
        const v = cs.reduce((a, c) => a + c.lnr * c.lnr - (c.s * c.s - prior * prior) - (c.sv || 0) ** 2, 0) / n;
        out.fitted = r4(Math.sqrt(Math.max(0, v)));
      }
      out.lowCoverage = out.coverage < CALIBRATION_MIN_COVERAGE;
    }
    return out;
  };
  const kinds = {};
  for (const [k, cs] of Object.entries(byKind)) kinds[k] = summary(cs, priors[k] ?? null);
  return {
    cases: cases.length,
    coverage: cases.length ? r4(cases.filter((c) => c.inside).length / cases.length) : null,
    target: 0.8,
    minN: CALIBRATION_MIN_N,
    minCoverage: CALIBRATION_MIN_COVERAGE,
    kinds,
    refitDue: Object.keys(kinds).filter((k) => kinds[k].refitDue),
    lowCoverage: Object.keys(kinds).filter((k) => kinds[k].lowCoverage),
    recent: cases.slice(-50),
  };
}
