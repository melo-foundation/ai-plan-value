/**
 * Provider adapters for the API plan kit. Each adapter names its API base URLs, the environment
 * variable holding the key, its meter (automatic reader or manual dashboard), the meter's windows,
 * and how one window converts to a month.
 *
 * A meter reading is { windows: { <name>: { used, capacity, unit, resetsAt } } }:
 *   used      amount of the window spent, in the window's own unit (never "remaining")
 *   capacity  size of the window in the same unit (100 for percentages; null when unknown)
 *   resetsAt  next reset, epoch seconds, or null
 *
 * Parsers are pure and exported for the fixture tests. They read numbers only: raw responses are
 * never stored or printed, so account ids, emails and keys in a response cannot reach a log or a
 * result file. On an unexpected shape they throw MeterShapeError naming the top-level keys only.
 *
 * Month conversion (monthFactor per window): the shared table kits/lib/windows.mjs, as every kit
 * and the site use it: monthly ×1; weekly ×4 (Fei2411 "×4周"), Kimi legacy weekly included;
 * daily ×28 (7 daily pools = the weekly basis, × 4); 5-hour and session windows have no month
 * factor and are reported per window only.
 *
 * Sources: kits/METHODS.md, and per adapter below.
 */

import { bindingWindow, monthFactor } from "../../lib/windows.mjs";

export class MeterShapeError extends Error {
  constructor(provider, detail) {
    super(`${provider} meter: unexpected response (${detail}). Rerun with --manual and type the dashboard value.`);
    this.name = "MeterShapeError";
  }
}

const keysOf = (o) => (o && typeof o === "object" ? Object.keys(o).slice(0, 12).join(", ") || "none" : typeof o);
const num = (v) => {
  if (v == null || v === "") return null;
  const n = typeof v === "string" ? Number(v.replace(/%$/, "")) : Number(v);
  return Number.isFinite(n) ? n : null;
};
/** Epoch seconds from epoch ms, epoch s, or an ISO / "YYYY-MM-DD HH:mm:ss" (UTC) string. */
export function toEpochS(v) {
  if (v == null || v === "" || v === 0) return null;
  if (typeof v === "number" || /^\d+$/.test(String(v))) {
    const n = Number(v);
    return n > 1e12 ? Math.floor(n / 1000) : n > 1e9 ? n : null;
  }
  const s = String(v).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(" ", "T")}Z` : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}
const pctWindow = (used, resetsAt = null) => ({ used, capacity: 100, unit: "%", resetsAt });
/** Model id as the allowance tables key it: vendor prefix dropped, lowercase, dots → hyphens (site.mjs siteModelId). */
const modelKey = (m) => String(m || "").trim().replace(/^.*\//, "").toLowerCase().replace(/[.\s_]+/g, "-").replace(/:.*$/, "");
const byModelKey = (table) => Object.fromEntries(Object.entries(table).map(([k, v]) => [modelKey(k), v]));

// ---------------------------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------------------------

/**
 * GLM Coding (Z.ai / BigModel): GET <host>/api/monitor/usage/quota/limit.
 * Shape from zai-org/zai-coding-plugins query-usage.mjs and CodexBar docs/zai.md:
 *   { data: { limits: [ { type: "TOKENS_LIMIT", percentage, unit?, number?, nextResetTime? }, { type: "TIME_LIMIT", … } ] } }
 * TOKENS_LIMIT (and CREDIT_LIMIT) entries are the coding windows; TIME_LIMIT is the MCP tool pool.
 * Window length from unit + number (CodexBar Plugins/zai.js) when present; otherwise the first
 * window is 5h, the second weekly.
 */
export function parseGlm(json) {
  const data = json?.data ?? json;
  const limits = data?.limits;
  if (!Array.isArray(limits)) throw new MeterShapeError("GLM", `no data.limits; top-level keys: ${keysOf(json)}`);
  const unitMin = { MINUTE: 1, MINUTES: 1, HOUR: 60, HOURS: 60, DAY: 1440, DAYS: 1440, WEEK: 10080, WEEKS: 10080, MONTH: 43200, MONTHS: 43200 };
  const coding = limits.filter((l) => l && (l.type === "TOKENS_LIMIT" || l.type === "CREDIT_LIMIT"));
  if (!coding.length) throw new MeterShapeError("GLM", `no TOKENS_LIMIT entry; limit types: ${limits.map((l) => l?.type).join(", ") || "none"}`);
  const withMin = coding.map((l, i) => {
    // numeric unit codes as CodexBar's zai.js reads them: 1 day, 3 hour, 5 minute, 6 week
    const u = typeof l.unit === "string" ? unitMin[l.unit.toUpperCase()] : { 1: 1440, 3: 60, 5: 1, 6: 10080 }[l.unit] ?? null;
    const minutes = u && num(l.number) ? u * num(l.number) : null;
    return { l, i, minutes };
  });
  withMin.sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity) || a.i - b.i);
  const windows = {};
  withMin.forEach(({ l, minutes }, j) => {
    let pct = num(l.percentage);
    const total = num(l.usage);
    const cur = num(l.currentValue);
    const rem = num(l.remaining);
    if (total > 0 && (cur != null || rem != null)) pct = (100 * (cur ?? total - rem)) / total;
    if (pct == null) throw new MeterShapeError("GLM", `TOKENS_LIMIT without percentage; fields: ${keysOf(l)}`);
    const name = minutes == null ? (j === 0 ? "5h" : "weekly") : minutes <= 300 ? "5h" : minutes <= 1440 ? "daily" : minutes <= 10080 ? "weekly" : "monthly";
    windows[windows[name] ? `${name}-${j}` : name] = pctWindow(pct, toEpochS(l.nextResetTime));
  });
  return { windows };
}

/**
 * MiniMax: GET https://www.minimax.io/v1/token_plan/remains (documented in the Token Plan FAQ;
 * fields undocumented). Field names from CodexBar MiniMaxModelRemains.swift:
 *   { model_remains: [ { model_name, current_interval_total_count, current_interval_usage_count,
 *     end_time, current_weekly_total_count, current_weekly_usage_count, weekly_end_time, … } ],
 *     base_resp: { status_code, status_msg } }   (sometimes wrapped in { data: … })
 * The *_usage_count fields hold the REMAINING count; used = total − remaining.
 * Some responses carry only current_interval_used_percent / current_weekly_used_percent.
 */
export function parseMinimax(json, { model = null } = {}) {
  const d = json?.data && !Array.isArray(json.data) ? json.data : json;
  const base = d?.base_resp ?? json?.base_resp;
  if (base && Number(base.status_code) !== 0) {
    const e = new Error(`MiniMax meter: status_code ${base.status_code}${Number(base.status_code) === 1004 ? " (key rejected: use the Token Plan key)" : ""}`);
    e.auth = Number(base.status_code) === 1004;
    throw e;
  }
  const list = d?.model_remains;
  if (!Array.isArray(list) || !list.length) throw new MeterShapeError("MiniMax", `no model_remains; top-level keys: ${keysOf(json)}`);
  const m = String(model || "").toLowerCase();
  const textLike = (x) => !/(image|video|speech|tts|music|hailuo|audio)/i.test(String(x.model_name || ""));
  const item = list.find((x) => m && String(x.model_name || "").toLowerCase() === m) || list.find((x) => m && m.startsWith(String(x.model_name || "").toLowerCase().replace(/\*$/, ""))) || list.find(textLike) || list[0];
  const win = (total, remaining, usedPct, end) => {
    const t = num(total);
    const r = num(remaining);
    if (t > 0 && r != null) return { used: t - r, capacity: t, unit: "count", resetsAt: toEpochS(end) };
    const p = num(usedPct);
    if (p != null) return pctWindow(p, toEpochS(end));
    return null;
  };
  const windows = {};
  const iv = win(item.current_interval_total_count, item.current_interval_usage_count, item.current_interval_used_percent, item.end_time);
  const wk = win(item.current_weekly_total_count, item.current_weekly_usage_count, item.current_weekly_used_percent, item.weekly_end_time);
  if (iv) windows["5h"] = iv;
  if (wk) windows.weekly = wk;
  if (!iv && !wk) throw new MeterShapeError("MiniMax", `model_remains entry without counts; fields: ${keysOf(item)}`);
  return { windows, meterModel: item.model_name ?? null };
}

/**
 * 阿里云百炼 / Qwen Token Plan: `bl usage token-plan --output json` (documented command; the
 * only documented field is hasQuotaData). Window fields from CodexBar OneConsoleTokenPlanSnapshot
 * (personal usage API v2): per5HourPercentage, per1WeekPercentage, per1MonthPercentage as used
 * ratios 0–1, with per5HourResetTime, per1WeekResetTime, per1MonthResetTime. Searched anywhere in
 * the output.
 *
 * Unit: a *Percentage field is a used ratio 0–1 (bl's own renderer prints percentage × 100; CodexBar
 * reads it as a ratio); a value above 1 can only be a percentage. Each window records raw and
 * scale ("ratio" from the field name, "percent" from the range); bailianScale() checks the range
 * across a run's readings, so a run whose window ever reads above 1 is read as percentages
 * throughout, low readings included.
 */
export function bailianScale(raws) {
  return raws.some((v) => Number.isFinite(v) && v > 1) ? "percent" : "ratio";
}

/** Rescale one window's readings [{ used, raw, scale }] in place to bailianScale() of their raws; returns how many changed. */
export function reconcileBailian(wins) {
  const ws = wins.filter((w) => w && Number.isFinite(w.raw));
  if (!ws.length) return 0;
  const scale = bailianScale(ws.map((w) => w.raw));
  let changed = 0;
  for (const w of ws) {
    if (w.scale === scale) continue;
    w.used = scale === "ratio" ? w.raw * 100 : w.raw;
    w.scale = scale;
    changed++;
  }
  return changed;
}

export function parseBailian(json) {
  if (json && json.hasQuotaData === false) throw new Error("Bailian meter: hasQuotaData is false (no Token Plan on this login). Run `bl auth login` with the account that holds the plan.");
  const KEYS = [
    ["5h", "per5HourPercentage", "per5HourResetTime"],
    ["weekly", "per1WeekPercentage", "per1WeekResetTime"],
    ["monthly", "per1MonthPercentage", "per1MonthResetTime"],
  ];
  let found = null;
  const seen = new Set();
  const walk = (o, depth) => {
    if (found || !o || typeof o !== "object" || depth > 8 || seen.has(o)) return;
    seen.add(o);
    if (KEYS.some(([, k]) => k in o)) {
      found = o;
      return;
    }
    for (const v of Object.values(o)) {
      if (typeof v === "string" && /^\s*[{[]/.test(v)) {
        try {
          walk(JSON.parse(v), depth + 1);
        } catch {
          /* not JSON */
        }
      } else walk(v, depth + 1);
    }
  };
  walk(json, 0);
  if (!found) throw new MeterShapeError("Bailian", `no per5HourPercentage / per1WeekPercentage / per1MonthPercentage; top-level keys: ${keysOf(json)}`);
  const windows = {};
  for (const [name, k, r] of KEYS) {
    const v = num(found[k]);
    if (v == null) continue;
    const scale = bailianScale([v]);
    windows[name] = { ...pctWindow(scale === "ratio" ? v * 100 : v, toEpochS(found[r])), raw: v, scale };
  }
  if (!Object.keys(windows).length) throw new MeterShapeError("Bailian", "window fields present but not numeric");
  return { windows };
}

/**
 * DeepRelay: `deeprelay billing subscription -o json` (documented). Fields from the docs page:
 * quota.input_tokens_monthly, usage.weighted_input_tokens, usage.week_resets_at, usage.by_model[],
 * usage.weekly_by_model[] with weighted_input_tokens / weighted_output_tokens. Monthly output and
 * weekly quota field names are not documented: read as quota.output_tokens_monthly,
 * quota.input_tokens_weekly, quota.output_tokens_weekly when present.
 * Windows: monthly-input, monthly-output, weekly-input, weekly-output (weighted tokens).
 */
export function parseDeeprelay(json) {
  if (!json || typeof json !== "object") throw new MeterShapeError("DeepRelay", `not a JSON object (${typeof json})`);
  if (json.usage === null) throw new Error("DeepRelay meter: usage is null (not subscribed, or the meter is unavailable). Check `deeprelay billing subscription`.");
  const q = json.quota;
  const u = json.usage;
  if (!q || !u) throw new MeterShapeError("DeepRelay", `no quota / usage; top-level keys: ${keysOf(json)}`);
  const sum = (list, k) => (Array.isArray(list) ? list.reduce((s, x) => s + (num(x?.[k]) ?? 0), 0) : null);
  const reset = toEpochS(u.week_resets_at);
  const windows = {};
  const add = (name, used, cap, resetsAt) => {
    if (used != null && num(cap) > 0) windows[name] = { used, capacity: num(cap), unit: "weighted tokens", resetsAt };
  };
  add("monthly-input", num(u.weighted_input_tokens) ?? sum(u.by_model, "weighted_input_tokens"), q.input_tokens_monthly, toEpochS(json.current_period_end ?? json.period_end) ?? null);
  add("monthly-output", num(u.weighted_output_tokens) ?? sum(u.by_model, "weighted_output_tokens"), q.output_tokens_monthly, toEpochS(json.current_period_end ?? json.period_end) ?? null);
  add("weekly-input", num(u.weekly_weighted_input_tokens) ?? sum(u.weekly_by_model, "weighted_input_tokens"), q.input_tokens_weekly, reset);
  add("weekly-output", num(u.weekly_weighted_output_tokens) ?? sum(u.weekly_by_model, "weighted_output_tokens"), q.output_tokens_weekly, reset);
  if (!windows["monthly-input"]) throw new MeterShapeError("DeepRelay", `no usage.weighted_input_tokens with quota.input_tokens_monthly; quota keys: ${keysOf(q)}`);
  return { windows };
}

/**
 * Ollama Cloud: GET https://ollama.com/api/balance (documented).
 *   current plans: { included: { balance_usd, allowance_usd, period: { from, until } }, purchased }
 *   legacy plans:  { included: { session: { remaining_percent, resets_at }, weekly: { … } }, purchased }
 * Current plans: one monthly window in USD credits, used = allowance − balance.
 */
export function parseOllama(json) {
  const inc = json?.included;
  if (!inc || typeof inc !== "object") throw new MeterShapeError("Ollama", `no included; top-level keys: ${keysOf(json)}`);
  const windows = {};
  if (num(inc.allowance_usd) > 0 && num(inc.balance_usd) != null) {
    windows.monthly = { used: num(inc.allowance_usd) - num(inc.balance_usd), capacity: num(inc.allowance_usd), unit: "USD credits", resetsAt: toEpochS(inc.period?.until) };
  }
  for (const [src, name] of [["session", "session"], ["weekly", "weekly"]]) {
    const w = inc[src];
    if (w && num(w.remaining_percent) != null) windows[name] = pctWindow(100 - num(w.remaining_percent), toEpochS(w.resets_at));
  }
  if (!Object.keys(windows).length) throw new MeterShapeError("Ollama", `included has no allowance_usd or remaining_percent; fields: ${keysOf(inc)}`);
  return { windows };
}

/**
 * Xiaomi MiMo Token Plan: GET https://token-plan-{cn|sgp}.xiaomimimo.com/v1/platform/token_plan
 * (documented: mimo.mi.com/docs/en-US/api/asset/credits-get).
 *   { object: "token_plan", period: { start_at, end_at }, quota: { total_credits, used_credits, remaining_credits } }
 */
export function parseMimo(json) {
  const q = json?.quota ?? json?.data?.quota;
  const total = num(q?.total_credits);
  const used = num(q?.used_credits) ?? (total != null && num(q?.remaining_credits) != null ? total - num(q.remaining_credits) : null);
  if (!(total > 0) || used == null) throw new MeterShapeError("MiMo", `no quota.total_credits / used_credits; top-level keys: ${keysOf(json)}`);
  const end = json?.period?.end_at ?? json?.data?.period?.end_at;
  return { windows: { monthly: { used, capacity: total, unit: "credits", resetsAt: toEpochS(end) } } };
}

/**
 * OpenCode Go: GET https://opencode.ai/inference/go/v1/usage with the Go key (documented,
 * opencode.ai/docs/go): { usage: { rolling, weekly, monthly: { status, percent, resetsAt } } },
 * percent a whole number, status "ok" or "rate-limited". rolling is the 5-hour window.
 */
export function parseOpencode(json) {
  const u = json?.usage ?? json?.data?.usage;
  if (!u || typeof u !== "object") throw new MeterShapeError("OpenCode Go", `no usage; top-level keys: ${keysOf(json)}`);
  const windows = {};
  for (const [src, name] of [["rolling", "5h"], ["weekly", "weekly"], ["monthly", "monthly"]]) {
    const p = num(u[src]?.percent);
    if (p != null) windows[name] = pctWindow(p, toEpochS(u[src].resetsAt));
  }
  if (!Object.keys(windows).length) throw new MeterShapeError("OpenCode Go", `usage has no rolling / weekly / monthly percent; fields: ${keysOf(u)}`);
  return { windows };
}

// ---------------------------------------------------------------------------------------------
// Dollar-allowance plans: stated $ per window and model
// ---------------------------------------------------------------------------------------------

/**
 * OpenDesign Go (go.open-design.ai, open-design.ai/model-credits, checked 2026-11-29). One Coding
 * Plan allowance for every model, drawn at the model's multiplier. The plan card prints Go $18 per
 * 5 hours, $55 per 7 days, $220 a month: the allowance at the cheapest multiplier (0.27×). The
 * per-model "Monthly usage" column gives Go $60 on every 1× model, $15 on 4×, $120 on 0.5×, $220
 * on 0.27×, so the 1× pool is $60 / $15 / $5 (inferred: 60 / 0.27 ≈ 220, 15 / 0.27 ≈ 55,
 * 5 / 0.27 ≈ 18; Fei2411/real-api-pricing PR 257 reads it the same way). Stated $ for a model =
 * min(card $, 1× pool ÷ multiplier). Plus, Pro, Max have a 7-day window only; their 7-day card
 * figures ($74 / $90 / $150) do not all fit ÷ 0.27 (Pro and Max fit ÷ 0.5), so the 1× pools for
 * them are the PR's ($20 / $45 / $75 weekly, $80 / $180 / $300 monthly) and the card caps them.
 * The dashboard shows 5-hour and weekly limits as % (no monthly counter, PR 257 screenshots).
 */
const OPENDESIGN_MODELS = {
  "deepseek-v4.1-flash": 0.5,
  "deepseek-v4.1-flash-eco": 0.27,
  "minimax-m3.1-flash": 1,
  "mimo-v2.6-pro": 4,
  "mimo-v2.6-flash": 4,
  "deepseek-v4-pro": 1,
  "deepseek-v4-flash": 1,
  "glm-5.3-flash": 1,
  "kimi-k2.7-code": 1,
  "hy4-preview": 1,
  "deepseek-v4-flash-vision-exp": 1,
  "claude-haiku-5.5": 4,
  "gpt-6-luna": 4,
};
const OPENDESIGN_MULTIPLIER = byModelKey(OPENDESIGN_MODELS);
const OPENDESIGN_SOURCE = "https://open-design.ai/model-credits/ (card and per-model monthly usage, 2026-11-29); 1× pools: Fei2411/real-api-pricing PR 257";
const opendesignPlan = (plan, usd, firstMonthUsd, base, card) => ({
  plan,
  usd,
  firstMonthUsd,
  // the fee record for a combined.json without the plan; site rows win when present (site.mjs planFee)
  notOnSite: true,
  source: "https://go.open-design.ai/",
  allowanceSource: OPENDESIGN_SOURCE,
  allowanceText: `card ${Object.entries(card).map(([w, v]) => `${w} $${v}`).join(", ")}; 1× models ${Object.entries(base).map(([w, v]) => `${w} $${v}`).join(", ")}`,
  allowanceFor: (m) => {
    const k = OPENDESIGN_MULTIPLIER[m];
    return k ? Object.fromEntries(Object.entries(base).map(([w, v]) => [w, Math.round(Math.min(card[w], v / k) * 100) / 100])) : null;
  },
});

/**
 * OpenCode Go (opencode.ai/docs/go, console/go and the `go.monthly_usage` field of
 * opencode.ai/inference/go/v1/models, checked 2026-11-29). One allowance shared by the paid models;
 * each model's monthly limit is what the plan covers on that model alone. 5-hour limit = 20% and
 * weekly = 50% of the monthly allowance. Usage is counted at Go's own token prices. Go Teams = Go
 * + $5 on every model.
 */
const OPENCODE_MODELS = {
  // model: [Go, Go Plus] monthly limit in $
  "deepseek-v4.1-flash": [100, 200],
  "deepseek-v4-pro": [15, 60],
  "glm-5.3": [200, 400],
  "glm-5.3-flash": [60, 180],
  "kimi-k2.7-code": [60, 180],
  "kimi-k3": [15, 60],
  "kimi-k3.1-pro": [60, 120],
  "minimax-m3.1-flash": [20, 80],
  "minimax-m3": [60, 180],
  "mimo-v2.6-pro": [15, 60],
  "mimo-v2.6-flash": [60, 120],
  "hy4-preview": [30, 120],
  hy4: [60, 240],
  hy3: [60, 240],
  "claude-haiku-5-5": [15, 60],
  "gpt-6-luna": [15, 60],
  "gpt-5.6-luna": [15, 60],
  "grok-4.7": [15, 60],
  "qwen4-max": [15, 60],
  "qwen3.8-max": [15, 60],
  "qwen3.8-flash": [30, 90],
  "qwen3.7-plus": [60, 180],
  "gemini-4-argon": [30, 120],
  "step-5-preview": [15, 60],
  "longcat-2.5": [60, 240],
  "muse-spark-1.2-contributor": [60, 120],
  "muse-spark-1.3-contributor": [60, 120],
};
const OPENCODE_MONTHLY = byModelKey(OPENCODE_MODELS);
const OPENCODE_SHARE = { "5h": 0.2, weekly: 0.5, monthly: 1 };
const opencodePlan = (plan, pick) => ({
  plan,
  source: "https://opencode.ai/docs/go/",
  allowanceSource: "https://opencode.ai/docs/go/ (5h 20%, weekly 50% of monthly); per-model monthly limits from opencode.ai/console/go (2026-11-29)",
  allowanceText: "per model: monthly limit, 5h 20%, weekly 50%",
  allowanceFor: (m) => {
    const row = OPENCODE_MONTHLY[m];
    return row ? Object.fromEntries(Object.entries(OPENCODE_SHARE).map(([w, s]) => [w, Math.round(s * pick(row) * 100) / 100])) : null;
  },
});

// ---------------------------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------------------------

/** A % window; its month factor from the shared table by window name. */
const PCT = (window, label) => ({ unit: "%", capacity: 100, monthFactor: monthFactor(window).perMonth, monthFactorSource: monthFactor(window).source, label });
/** A window in its own unit (credits, tokens); month factor from the shared table. */
const UNIT = (window, unit, label) => ({ unit, capacity: null, monthFactor: monthFactor(window).perMonth, monthFactorSource: monthFactor(window).source, label });

/**
 * Step Plan rows: the site's Step 5 value at the peak rate (忙时) and at the off-peak rate (闲时). Peak hours deduct 2× Credit
 * (platform.stepfun.com/docs/zh/step-plan/pricing.md, 分时段扣减); no middle value is published, so there is no (mixed) row.
 * The (off-peak) name is not in `plans` (off-peak rows are hidden by default on the site) but --plan takes it.
 */
export const STEP_PEAK_NOTE =
  "(peak): the site's value for calls Monday–Friday 09:00–12:00 and 14:00–18:00 Beijing time; (off-peak): every other hour. Pick (peak) when the whole run falls in those hours, else the same plan name with (off-peak).";

export const ADAPTERS = {
  kimi: {
    id: "kimi",
    defaultModel: "kimi-k3",
    provider: "Kimi",
    plans: ["Moderato", "Allegretto", "Allegro", "Plus", "Pro", "Max", "Ultra"],
    planTest: (p) => /^Kimi\b/.test(p),
    env: "KIMI_API_KEY",
    api: "openai",
    base: { default: { openai: "https://api.kimi.com/coding/v1", anthropic: "https://api.kimi.com/coding" } },
    meter: {
      modes: ["manual"],
      default: "manual",
      endpoint: "manual",
      dashboard: "https://www.kimi.com/membership/subscription?tab=quota",
      windows: { monthly: PCT("monthly", "monthly total"), weekly: PCT("weekly", "weekly (legacy plans)"), "5h": PCT("5h", "5-hour") },
      primary: "monthly",
    },
  },
  glm: {
    id: "glm",
    defaultModel: "glm-5.3",
    // the site lists GLM models as glm-5-3; the API takes glm-5.3
    apiModel: (m) => String(m).trim().toLowerCase().replace(/^glm-(\d+)[-.](\d+)(?=$|-)/, "glm-$1.$2"),
    provider: "GLM Coding (Z.ai)",
    plans: ["Lite", "Pro", "Max"],
    planTest: (p) => /^GLM Coding\b/.test(p),
    env: "ZAI_API_KEY",
    api: "openai",
    base: {
      default: { openai: "https://api.z.ai/api/coding/paas/v4", anthropic: "https://api.z.ai/api/anthropic" },
      cn: { openai: "https://open.bigmodel.cn/api/coding/paas/v4", anthropic: "https://open.bigmodel.cn/api/anthropic" },
    },
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "undocumented",
      url: { default: "https://api.z.ai/api/monitor/usage/quota/limit", cn: "https://open.bigmodel.cn/api/monitor/usage/quota/limit" },
      // official plugin sends the key without "Bearer"
      headers: (key) => ({ Authorization: key, "Accept-Language": "en-US,en" }),
      parse: parseGlm,
      dashboard: "https://z.ai/manage-apikey/coding-plan/personal/my-plan",
      windows: { weekly: PCT("weekly", "weekly"), daily: PCT("daily", "daily"), "5h": PCT("5h", "5-hour") },
      primary: "weekly",
      fallbackPrimary: "5h",
    },
  },
  minimax: {
    id: "minimax",
    defaultModel: "MiniMax-M3",
    provider: "MiniMax",
    plans: ["M Plan Go / Explore / Build", "Token Plan Plus / Max / Ultra"],
    planTest: (p) => /^MiniMax\b/.test(p),
    env: "MINIMAX_API_KEY",
    api: "anthropic",
    base: {
      default: { openai: "https://api.minimax.io/v1", anthropic: "https://api.minimax.io/anthropic" },
      cn: { openai: "https://api.minimaxi.com/v1", anthropic: "https://api.minimaxi.com/anthropic" },
    },
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "documented endpoint, undocumented fields",
      url: { default: "https://www.minimax.io/v1/token_plan/remains", cn: "https://www.minimaxi.com/v1/token_plan/remains" },
      headers: (key) => ({ Authorization: `Bearer ${key}` }),
      parse: parseMinimax,
      dashboard: "https://platform.minimax.io/console/usage",
      windows: { weekly: UNIT("weekly", "count", "weekly"), "5h": UNIT("5h", "count", "5-hour") },
      primary: "weekly",
      fallbackPrimary: "5h",
    },
  },
  bailian: {
    id: "bailian",
    defaultModel: "qwen4-max",
    provider: "阿里云百炼 / Qwen Token Plan",
    plans: ["Lite", "Essential", "Standard", "Pro", "Qwen Token Plan Standard (intl)"],
    planTest: (p) => /阿里云百炼|^Qwen Token Plan\b/.test(p),
    env: "BAILIAN_API_KEY",
    api: "openai",
    base: {
      default: { openai: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", anthropic: "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic" },
      intl: { openai: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", anthropic: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic" },
    },
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "documented command, undocumented fields",
      cli: { bin: "bl", option: "bl", args: ["usage", "token-plan", "--output", "json"] },
      parse: parseBailian,
      dashboard: "https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan",
      windows: { monthly: PCT("monthly", "monthly"), weekly: PCT("weekly", "7-day"), "5h": PCT("5h", "5-hour") },
      primary: "monthly",
      fallbackPrimary: "weekly",
    },
  },
  deeprelay: {
    id: "deeprelay",
    defaultModel: "deepseek-v4.1-flash-1017",
    provider: "DeepRelay",
    plans: ["Base", "Plus"],
    planTest: (p) => /^DeepRelay\b/.test(p),
    env: "DEEPRELAY_API_KEY",
    api: "openai",
    base: { default: { openai: "https://api.deeprelay.ai/v1" } },
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "documented",
      cli: { bin: "deeprelay", option: "deeprelay", args: ["billing", "subscription", "-o", "json"] },
      parse: parseDeeprelay,
      dashboard: "https://deeprelay.ai/dashboard",
      windows: {
        "monthly-input": UNIT("monthly", "weighted tokens", "monthly input"),
        "monthly-output": UNIT("monthly", "weighted tokens", "monthly output"),
        "weekly-input": UNIT("weekly", "weighted tokens", "weekly input"),
        "weekly-output": UNIT("weekly", "weighted tokens", "weekly output"),
      },
      primary: "monthly-input",
    },
  },
  ollama: {
    id: "ollama",
    defaultModel: "glm-5.3",
    provider: "Ollama Cloud",
    plans: ["Pro", "Max"],
    planTest: (p) => /^Ollama\b/.test(p),
    env: "OLLAMA_API_KEY",
    api: "ollama",
    base: { default: { ollama: "https://ollama.com", openai: "https://ollama.com/v1" } },
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "documented",
      url: { default: "https://ollama.com/api/balance" },
      headers: (key) => ({ Authorization: `Bearer ${key}` }),
      parse: parseOllama,
      minPollSec: 7, // 10 requests per minute per user
      dashboard: "https://ollama.com/settings",
      windows: { monthly: UNIT("monthly", "USD credits", "monthly credits"), weekly: PCT("weekly", "weekly (legacy plans)"), session: PCT("session", "session (legacy plans)") },
      primary: "monthly",
      fallbackPrimary: "weekly",
    },
  },
  step: {
    id: "step",
    // Step 5 replaced Step 5 Preview as the flagship; both stay on the plan
    // (platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api.md, checked 2026-12-03)
    defaultModel: "step-5",
    provider: "StepFun Step Plan",
    // on sale since 2026-11-20: Plus, Pro, Max ¥399; Mini and Max ¥699 renew for existing subscribers only
    // (platform.stepfun.com/docs/zh/announcements/step-plan-tier-adjustment.md)
    plans: ["Plus", "Pro", "Max", "Mini (existing subscribers)", "Max ¥699 (existing subscribers)"],
    planTest: (p) => /^Step Plan\b/.test(p),
    peakNote: STEP_PEAK_NOTE,
    env: "STEPFUN_API_KEY",
    api: "openai",
    base: {
      default: { openai: "https://api.stepfun.com/step_plan/v1", anthropic: "https://api.stepfun.com/step_plan" },
      intl: { openai: "https://api.stepfun.ai/step_plan/v1", anthropic: "https://api.stepfun.ai/step_plan" },
    },
    meter: {
      modes: ["manual"],
      default: "manual",
      endpoint: "manual",
      dashboard: "https://platform.stepfun.com/step-plan",
      windows: { monthly: PCT("monthly", "monthly credits"), weekly: PCT("weekly", "weekly"), "5h": PCT("5h", "5-hour") },
      primary: "monthly",
    },
  },
  mimo: {
    id: "mimo",
    defaultModel: "mimo-v2.6-pro",
    provider: "Xiaomi MiMo Token Plan",
    plans: ["Lite", "Standard", "Pro", "Max"],
    planTest: (p) => /^MiMo\b/.test(p),
    env: "MIMO_API_KEY",
    api: "openai",
    base: {
      default: { openai: "https://token-plan-cn.xiaomimimo.com/v1", anthropic: "https://token-plan-cn.xiaomimimo.com/anthropic" },
      sgp: { openai: "https://token-plan-sgp.xiaomimimo.com/v1", anthropic: "https://token-plan-sgp.xiaomimimo.com/anthropic" },
    },
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "documented",
      url: { default: "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan", sgp: "https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan" },
      headers: (key) => ({ Authorization: `Bearer ${key}` }),
      parse: parseMimo,
      dashboard: "https://platform.xiaomimimo.com/#/console/plan-manage",
      windows: { monthly: UNIT("monthly", "credits", "monthly credits") },
      primary: "monthly",
    },
  },
  opencode: {
    id: "opencode",
    defaultModel: "glm-5.3",
    provider: "OpenCode Go",
    plans: ["Go", "Go Plus", "Go Teams"],
    planTest: (p) => /^OpenCode Go\b/.test(p),
    planTable: [opencodePlan("OpenCode Go", (r) => r[0]), opencodePlan("OpenCode Go Plus", (r) => r[1]), opencodePlan("OpenCode Go Teams", (r) => r[0] + 5)],
    models: Object.keys(OPENCODE_MODELS),
    env: "OPENCODE_API_KEY",
    api: "openai",
    // every API serves every Go model (opencode.ai/docs/console/harnesses)
    base: { default: { openai: "https://opencode.ai/inference/go/openai/v1", anthropic: "https://opencode.ai/inference/go/anthropic" } },
    // Go needs a stable session id and a non-generic user agent (opencode.ai/docs/go)
    requestHeaders: (session) => ({ "x-opencode-session": session, "user-agent": "ai-plan-value-api-plan-kit" }),
    meter: {
      modes: ["auto", "manual"],
      default: "auto",
      endpoint: "documented",
      url: { default: "https://opencode.ai/inference/go/v1/usage" },
      headers: (key) => ({ Authorization: `Bearer ${key}` }),
      parse: parseOpencode,
      dashboard: "https://opencode.ai/console/go",
      windows: { monthly: PCT("monthly", "monthly"), weekly: PCT("weekly", "weekly"), "5h": PCT("5h", "5-hour") },
      primary: "monthly",
      fallbackPrimary: "weekly",
    },
  },
  opendesign: {
    id: "opendesign",
    defaultModel: "minimax-m3.1-flash",
    provider: "OpenDesign Go",
    plans: ["Go", "Go Plus", "Go Pro", "Go Max"],
    planTest: (p) => /^OpenDesign Go\b/.test(p),
    planTable: [
      // on the site since Fei2411 added opendesign_go (2026-11-23): a refreshed combined.json supplies the fee
      opendesignPlan("OpenDesign Go", 10, 8, { "5h": 5, weekly: 15, monthly: 60 }, { "5h": 18, weekly: 55, monthly: 220 }),
      opendesignPlan("OpenDesign Go Plus", 20, 16, { weekly: 20, monthly: 80 }, { weekly: 74, monthly: 290 }),
      opendesignPlan("OpenDesign Go Pro", 100, 80, { weekly: 45, monthly: 180 }, { weekly: 90, monthly: 660 }),
      opendesignPlan("OpenDesign Go Max", 200, 160, { weekly: 75, monthly: 300 }, { weekly: 150, monthly: 1110 }),
    ],
    models: Object.keys(OPENDESIGN_MODELS),
    // the key name in the official setup snippets (go.open-design.ai: Codex env_key, OpenCode {env:COROUTER_API_KEY})
    env: "COROUTER_API_KEY",
    api: "openai",
    base: { default: { openai: "https://amr-link.open-design.ai/v1", anthropic: "https://amr-link.open-design.ai" } },
    meter: {
      // the community-documented quota route (amr-api.open-design.ai …/billing/coding-plan-usage) takes a
      // browser session or a vela_ctrl_ key, not the sk-amr_ API key: manual only
      modes: ["manual"],
      default: "manual",
      endpoint: "manual",
      dashboard: "https://open-design.ai/cloud/dashboard",
      windows: { weekly: PCT("weekly", "weekly"), "5h": PCT("5h", "5-hour") },
      primary: "weekly",
    },
  },
};

export const adapterFor = (id) => ADAPTERS[String(id || "").toLowerCase()] || null;

/** --model in the form the provider's API takes (GLM: glm-5-3 and glm-5.3 both → glm-5.3); other adapters keep it as typed. */
export const apiModelOf = (adapter, model) => (model == null ? null : adapter?.apiModel ? adapter.apiModel(model) : String(model));

/** Peak / mixed / Day variants share one plan record. */
const planGroup = (plan) => String(plan || "").replace(/\s*\((peak|mixed|Day)\)$/, "");

/** The adapter's own record for a plan (planTable), or null. */
export function planRecord(adapter, plan) {
  return adapter?.planTable?.find((r) => r.plan === planGroup(plan)) || null;
}

/**
 * { usd: { <window>: stated $ }, source } for a dollar-allowance plan and model (planTable
 * allowanceFor), or null when the plan or model has no stated $ allowance.
 */
export function planAllowance(adapter, plan, model) {
  const r = planRecord(adapter, plan);
  const usd = r?.allowanceFor ? r.allowanceFor(modelKey(model)) : null;
  return usd ? { usd, source: r.allowanceSource || r.source } : null;
}

/**
 * Plan window of a dollar-allowance plan: the window that runs out first, i.e. the lowest stated $
 * × month factor (windows.mjs bindingWindow), over the windows the meter shows; on a tie the
 * smaller pool, which a run moves further per API $. Null when the plan states no $ allowance.
 */
export function allowancePrimary(adapter, plan, model) {
  const a = planAllowance(adapter, plan, model);
  if (!a) return null;
  const c = Object.entries(a.usd)
    .filter(([w]) => adapter.meter.windows[w])
    .map(([w, usd]) => ({ window: w, usd, monthly: windowDef(adapter, w).monthFactor ? usd * windowDef(adapter, w).monthFactor : null }))
    .sort((x, y) => x.usd - y.usd);
  return bindingWindow(c)?.window ?? null;
}

/** Adapter whose plans include this site plan name, or null. */
export const adapterForPlan = (plan) => Object.values(ADAPTERS).find((a) => a.planTest(plan)) || null;

/** API base URL for a region and API style; --base-url overrides. */
export function baseUrlFor(adapter, { region = null, api = null, override = null } = {}) {
  const style = api || adapter.api;
  if (override) return String(override).replace(/\/+$/, "");
  const r = adapter.base[region || "default"] || adapter.base.default;
  const url = r[style] || adapter.base.default[style];
  if (!url) throw new Error(`${adapter.id}: no ${style} endpoint; use --api ${Object.keys(adapter.base.default).join(" or ")} or --base-url`);
  return url;
}

/** Window definition, also for windows the adapter did not list (e.g. a second GLM window). */
export function windowDef(adapter, name) {
  if (adapter.meter.windows[name]) return adapter.meter.windows[name];
  const f = monthFactor(name);
  return { unit: null, capacity: null, monthFactor: f.perMonth, monthFactorSource: f.source, label: name };
}
