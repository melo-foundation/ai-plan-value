/**
 * SemiAnalysis subsidy figures (data/upstream/semianalysis-*.json), the third upstream subsidy source
 * after Fei2411 and Priors. docs/RELIABILITY.md § Sources, "SemiAnalysis".
 *
 * Grade S4 (σ 0.2): one lab, own per-token-type experiments with a stated ±5% precision per rate,
 * number of accounts not stated. The same grade as our own single-account kit measurement, which it
 * matched within 3% on ChatGPT Plus × GPT-6.2 Sol (9.3× vs 9.59×) from an independent setup.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STEP_SIGMA, r4 } from "./reliability.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SEMI_DIR = path.join(__dirname, "..", "data", "upstream");
export const SEMI_SCHEMA = "ai-plan-value.upstream-subsidies/1";
export const SEMI_STEP = { k: "S4", s: STEP_SIGMA.S4, t: "SemiAnalysis, per-token-type experiments" };

const fmtX = (x) => `${x.toFixed(x >= 10 ? 1 : 2)}×`;

/**
 * Records mapped to site cells. `shared` is the whole-week reading the site uses by default; a
 * `fableHalf` record (Fable's capped half of the weekly limit) is ÷ capShare to get it.
 * Records with no site plan (`notOnSite`) are returned separately and never become rows.
 */
export function parseSemiAnalysis(json, { capShare = 0.5 } = {}) {
  if (!json || json.schema !== SEMI_SCHEMA) throw new Error(`SemiAnalysis: schema ${json?.schema} ≠ ${SEMI_SCHEMA}`);
  const onSite = [];
  const notOnSite = [];
  const seen = new Set();
  for (const r of json.records || []) {
    if (!(r.multiple > 0) || !r.siteModelId) throw new Error(`SemiAnalysis: bad record ${JSON.stringify(r)}`);
    const date = r.date || json.date;
    const url = r.url || json.thread;
    if (!r.plan || r.notOnSite) {
      notOnSite.push({ sourcePlan: r.sourcePlan, siteModelId: r.siteModelId, multiple: r.multiple, sourceFeeUsd: r.sourceFeeUsd ?? null });
      continue;
    }
    const key = `${r.plan}|${r.siteModelId}`;
    if (seen.has(key)) throw new Error(`SemiAnalysis: duplicate cell ${key}`);
    seen.add(key);
    const shared = r.fableHalf ? r4(r.multiple / capShare) : r.multiple;
    onSite.push({
      plan: r.plan,
      modelId: r.siteModelId,
      multiple: r.multiple,
      shared,
      own: r.fableHalf ? r.multiple : null,
      fableHalf: Boolean(r.fableHalf),
      sourcePlan: r.sourcePlan || r.plan,
      sourceFeeUsd: r.sourceFeeUsd ?? null,
      usdPerMonth: r.usdPerMonth ?? null,
      quote: r.quote || "",
      url,
      date,
      line: r.fableHalf
        ? `SemiAnalysis measured ${fmtX(r.multiple)} for Fable's half of the weekly limit (${date}), per-token-type experiments at ±5%; doubled to count the whole week.`
        : `SemiAnalysis measured ${fmtX(r.multiple)} (${date}), per-token-type experiments at ±5%.`,
    });
  }
  return { date: json.date, methodDate: json.method?.date || null, methodUrl: json.method?.url || null, thread: json.thread, records: onSite, notOnSite };
}

/**
 * Plan families whose models' ratios to an anchor model SemiAnalysis measured on several plans
 * (docs/RELIABILITY.md § Assumptions to test, "Measured model ratio"). A rule row of another model on a
 * family plan is valued as the anchor's row there × the ratio measured on the sibling plans.
 */
export const RATIO_FAMILIES = [
  { family: "Claude", plans: ["Claude Pro", "Claude Max", "Claude Ultra"], anchorModel: "claude-opus-5-5", vendor: "Anthropic" },
  { family: "Google AI", plans: ["Google AI Pro", "Google AI Ultra 5x", "Google AI Ultra 20x"], anchorModel: "gemini-4-neon", vendor: "Google" },
];
// Spread floor of a measured ratio: SemiAnalysis' stated ±5% per rate.
export const RATIO_SPREAD_FLOOR = 0.05;
// One sibling plan and no model of the family measured on two: one S4 reading.
export const RATIO_SPREAD_ONE = 0.2;

/**
 * Model ÷ anchor ratios per plan of a family, from parsed records (whole-week readings).
 * @returns {Map<string, {plan:string, ratio:number, lr:number}[]>} modelId → per-plan ratios
 */
export function modelRatios(records, { plans, anchorModel }) {
  const out = new Map();
  for (const p of plans) {
    const a = records.find((r) => r.plan === p && r.modelId === anchorModel);
    if (!a) continue;
    for (const r of records) {
      if (r.plan !== p || r.modelId === anchorModel) continue;
      const ratio = r.shared / a.shared;
      if (!out.has(r.modelId)) out.set(r.modelId, []);
      out.get(r.modelId).push({ plan: p, ratio: r4(ratio), lr: Math.log(ratio) });
    }
  }
  return out;
}

const sdLn = (xs) => {
  const mu = xs.reduce((a, x) => a + x.lr, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x.lr - mu) ** 2, 0) / (xs.length - 1));
};

/**
 * Measured-ratio rule for `model` on `plan`: the geometric mean of its ratios on the other plans.
 * σ (the `ratio` step, before the X1 transfer step): sample sd of the log ratios × √(1 + 1/n), at least
 * RATIO_SPREAD_FLOOR; with one sibling plan, the largest such sd of the family's other models × √2, else
 * RATIO_SPREAD_ONE. The cell itself is never used, so the same call is the leave-one-out prediction.
 * @returns {{ratio:number, s:number, n:number, plans:string[]} | null}
 */
export function ratioRule(ratios, model, plan) {
  const refs = (ratios.get(model) || []).filter((x) => x.plan !== plan);
  if (!refs.length) return null;
  const n = refs.length;
  const mu = refs.reduce((a, x) => a + x.lr, 0) / n;
  let s;
  if (n >= 2) s = sdLn(refs) * Math.sqrt(1 + 1 / n);
  else {
    const others = [...ratios.entries()].filter(([m, xs]) => m !== model && xs.length >= 2).map(([, xs]) => sdLn(xs));
    s = others.length ? Math.max(...others) * Math.SQRT2 : RATIO_SPREAD_ONE;
  }
  return { ratio: Math.exp(mu), s: r4(Math.max(RATIO_SPREAD_FLOOR, s)), n, plans: refs.map((x) => x.plan) };
}

/** Newest data/upstream/semianalysis-*.json, or null. */
export function loadSemiAnalysis(dir = SEMI_DIR) {
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).filter((x) => /^semianalysis-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort().at(-1);
  if (!f) return null;
  return { file: `data/upstream/${f}`, json: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) };
}

/**
 * Pool readings of one cell by 1/σ² in log space: value = exp(Σ wᵢ ln xᵢ / Σ wᵢ), σ = 1/√Σ wᵢ, wᵢ = 1/σᵢ².
 * @param {{x:number, s:number}[]} parts
 */
export function poolLog(parts) {
  const ws = parts.map((p) => 1 / (p.s * p.s));
  const W = ws.reduce((a, w) => a + w, 0);
  return {
    value: Math.exp(parts.reduce((a, p, i) => a + ws[i] * Math.log(p.x), 0) / W),
    s: 1 / Math.sqrt(W),
    weights: ws.map((w) => w / W),
  };
}

/** Same-cell decision for a direct upstream row vs SemiAnalysis: pool within 2σ, else keep the lower σ. */
export function poolOrKeep(a, b) {
  const d = Math.abs(Math.log(a.x / b.x));
  const lim = 2 * Math.sqrt(a.s * a.s + b.s * b.s);
  if (d <= lim) return { action: "pool", d, ...poolLog([a, b]) };
  return { action: a.s <= b.s ? "keep" : "replace", d, widen: d / 2 };
}
