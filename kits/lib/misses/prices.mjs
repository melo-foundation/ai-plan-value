/**
 * API prices for the misses scan, per 1M tokens: { input, cached, output, write5m, write1h }.
 *
 * From the site data's entries[].aaPricing (Artificial Analysis list prices; kits/lib/site-data.mjs):
 * inputPer1M, cacheHitPer1M, outputPer1M and cacheWritePer1M where present, keyed by the
 * entry's baseModelId. A recorded model name becomes a baseModelId by modelKeys() below.
 *
 * Cache writes: Anthropic bills a 5-minute write at 1.25× and a 1-hour write at 2× the input
 * price (docs.anthropic.com prompt caching pricing). aaPricing.cacheWritePer1M is the 5-minute
 * rate where AA lists it; where it does not, an Anthropic model (claude-*, or provider anthropic)
 * gets 1.25× input, and the 1-hour rate is always 2× input for Anthropic. Other providers bill no
 * separate write price: their write tokens, if any, are priced at aaPricing.cacheWritePer1M when
 * listed, else at the input rate.
 */

import fs from "node:fs";
import { REPO_SITE } from "../site-data.mjs";

/** The repo copy; kits load the site data with kits/lib/site-data.mjs loadSiteData(). */
export const SITE_FILE = REPO_SITE;
const EFFORT_SUFFIX = /-(?:none|minimal|low|medium|high|xhigh|max)$/;
const fin = (x) => Number.isFinite(x);

export const isAnthropic = (model, provider = null) => provider === "anthropic" || /^claude-/.test(String(model || "").toLowerCase().replace(/^.*\//, ""));

/** baseModelId candidates for a recorded model name, most likely first. */
export function modelKeys(raw) {
  if (raw == null) return [];
  let s = String(raw).toLowerCase().trim();
  s = s.replace(/\[[^\]]*\]$/, ""); // claude-opus-5-5[1m]
  s = s.replace(/^.*\//, ""); // anthropic/…, kimi-code/…, models/…
  s = s.replace(/-20\d{6}$/, "").replace(/-20\d\d-\d\d-\d\d$/, "").replace(/@.*$/, "");
  const h = s.replace(/[._]/g, "-");
  const keys = [h, h.replace(EFFORT_SUFFIX, ""), h.replace(/^qwen(\d+)-(\d+)-/, "qwen-$1-$2-")];
  return [...new Set(keys)];
}

/** Price table from combined.json: Map baseModelId → aaPricing-shaped prices, the entry with a write price first. */
export function siteTable(site) {
  const t = new Map();
  for (const e of site.entries || []) {
    const p = e.aaPricing;
    if (!e.baseModelId || !p || !fin(p.inputPer1M) || !fin(p.cacheHitPer1M) || !fin(p.outputPer1M)) continue;
    const have = t.get(e.baseModelId);
    if (have && (fin(have.cacheWritePer1M) || !fin(p.cacheWritePer1M))) continue;
    t.set(e.baseModelId, p);
  }
  return t;
}

/** One site file, read as is (tests, fakes); kits use loadSiteData(). */
export function loadSite(file = SITE_FILE) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Full price of a model from an aaPricing record, writes per the rule above. */
export function fromAa(p, { anthropic = false } = {}) {
  const input = p.inputPer1M;
  const listed = fin(p.cacheWritePer1M) ? p.cacheWritePer1M : null;
  return {
    input,
    cached: p.cacheHitPer1M,
    output: p.outputPer1M,
    write5m: listed ?? (anthropic ? 1.25 * input : input),
    write1h: anthropic ? 2 * input : listed ?? input,
  };
}

/**
 * priceOf(call) over combined.json, and { source, asOf } for the report. Unknown models → null.
 */
export function sitePricer(site) {
  const table = siteTable(site);
  const memo = new Map();
  const priceOf = (c) => {
    const k = `${c.provider ?? ""}|${c.model ?? ""}`;
    if (memo.has(k)) return memo.get(k);
    let price = null;
    for (const key of modelKeys(c.model)) {
      const p = table.get(key);
      if (p) {
        price = fromAa(p, { anthropic: isAnthropic(c.model, c.provider) });
        break;
      }
    }
    memo.set(k, price);
    return price;
  };
  const at = site.sources?.artificialAnalysis?.fetchedAt || site.generatedAt || null;
  return { priceOf, info: { source: "site data combined.json aaPricing", asOf: at ? String(at).slice(0, 10) : null } };
}

/** priceOf over the Codex kit's prices ({ models: { slug: { input, cachedInput, output } } }); source: where they came from. */
export function codexPricer(prices, source = "kits/codex/prices.json") {
  const priceOf = (c) => {
    const p = prices.models?.[c.model];
    return p ? { input: p.input, cached: p.cachedInput, output: p.output, write5m: p.input, write1h: p.input } : null;
  };
  return { priceOf, info: { source, asOf: prices.asOf ?? null } };
}
