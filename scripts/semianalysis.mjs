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
