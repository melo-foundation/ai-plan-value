/**
 * GitHub Copilot rows that the AA Intelligence Index does not cover, read live on every refresh.
 *
 *  - Copilot Fusion (GA on every Copilot plan from 2026-12-07): a router that picks the models, the
 *    workflow and the reasoning effort for each turn. Its levels (Standard, High, Max) and the plans
 *    that offer each come from the "Copilot Fusion" section of github.com/features/copilot/plans.
 *    Fusion has no Intelligence Index; Artificial Analysis runs it as a coding agent
 *    (artificialanalysis.ai/agents/coding-agents), so its rows carry the Coding Agent Index only.
 *  - Models on Copilot's "Available models" list that AA has not scored on the Intelligence Index
 *    (MAI Code 2, MAI Code 2 Flash, MAI-Code-1.1-Flash on 2026-12-14) but has run in GitHub Copilot CLI.
 *
 * These "agent-only" rows have intelligenceIndex and aaCostPerTaskUsd null, so the page shows them
 * only with the Coding Agent score and the agent cost. Every parse failure is reported, never guessed:
 * a level whose plans can't be read is left out, and the error goes to sources.githubCopilot.
 *
 * Billing (docs.github.com/en/copilot/concepts/models/copilot-fusion): no separate charge; each model
 * Fusion uses is billed at its own rate in AI credits. A "N% off Copilot Fusion usage until <date>"
 * line on the plans page is applied to Fusion rows until that date.
 *
 * Zero external dependencies.
 */

export const FUSION_LEVELS = ["standard", "high", "max"];
export const FUSION_LEVEL_LABEL = { standard: "Standard", high: "High", max: "Max" };
// Plan ids on the plans page → the tier names refresh-data.mjs uses. Free has no paid credit pool.
export const COPILOT_TIER_KEYS = { Pro: "GitHub Copilot Pro", ProPlus: "GitHub Copilot Pro+", Max: "GitHub Copilot Max" };
const ALL_TIER_KEYS = ["Free", "Pro", "ProPlus", "Max"];

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const slug = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Balanced {...} at `start` as text (strings and escapes respected); null when unbalanced. */
function balancedObjectText(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** Every string inside a JSON value, in document order (rich-text docs, plain strings, labels). */
function textsOf(node, out = []) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const n of node) textsOf(n, out);
  else if (node && typeof node === "object") {
    // Skip mark lists ({type: "strikethrough"}) and ids; keep text values.
    for (const [k, v] of Object.entries(node)) if (k !== "marks" && k !== "type" && k !== "id") textsOf(v, out);
  }
  return out;
}

/** Tier key of an object key: customTextForProPlus / valueForPro / pro_plus / max → ProPlus / Pro / Max. */
function tierOfKey(key) {
  const k = String(key).replace(/[^A-Za-z]/g, "").toLowerCase();
  for (const [re, tier] of [[/proplus$/, "ProPlus"], [/free$/, "Free"], [/pro$/, "Pro"], [/max$/, "Max"]]) {
    if (re.test(k)) return tier;
  }
  return null;
}

/**
 * true / false / null (can't tell) for one plan's cell. Booleans are taken as they are; text cells
 * read as included unless they say "not included", "not available", "—", "-", "no" or are empty.
 */
const STATUS_ON = /^(included|available|enabled|check|checkmark|checked|yes|true|on|supported|full)$/;
const STATUS_OFF = /^(not-included|notincluded|unavailable|not-available|disabled|excluded|x|cross|dash|none|no|false|off|unsupported)$/;

function cellIncluded(value) {
  if (typeof value === "boolean") return value;
  if (value == null) return false;
  // Enum-style status cells ("included", "not-included", {status: "check"}): read the status word itself.
  const words = typeof value === "string" ? [value] : value && typeof value === "object" ? ["status", "state", "icon", "variant", "value", "type"].map((k) => value[k]).filter((v) => typeof v === "string") : [];
  for (const w of words) {
    const k = slug(w);
    if (STATUS_OFF.test(k)) return false;
    if (STATUS_ON.test(k)) return true;
  }
  const t = textsOf(value).join(" ").replace(/\s+/g, " ").trim().toLowerCase();
  if (!t || /^(—|–|-|no|none|n\/a|false|×|✕)$/.test(t)) return false;
  if (/\bnot (included|available|selectable)\b|\bunavailable\b/.test(t)) return false;
  if (/\bincluded\b|^(yes|true|✓|✔)$|\bavailable\b|\bunlimited\b/.test(t)) return true;
  return null;
}

/**
 * The innermost JSON object around `pos` that names at least three plan columns (Free/Pro/Pro+/Max).
 * Returns { obj, tiers: {Free?, Pro, ProPlus, Max} } or null.
 */
function rowAround(html, pos) {
  for (let i = pos, tries = 0; i >= 0 && tries < 40; tries++) {
    i = html.lastIndexOf("{", i - 1);
    if (i < 0) break;
    const txt = balancedObjectText(html, i);
    if (!txt || i + txt.length < pos) continue; // doesn't enclose pos
    let obj;
    try {
      obj = JSON.parse(txt);
    } catch {
      continue;
    }
    const tiers = {};
    for (const [k, v] of Object.entries(obj)) {
      const t = tierOfKey(k);
      if (t && !(t in tiers)) tiers[t] = v;
    }
    if (Object.keys(tiers).filter((t) => ALL_TIER_KEYS.includes(t)).length >= 3) return { obj, tiers };
    if (txt.length > 20000) break; // past the row, into the whole table
  }
  return null;
}

/**
 * Copilot Fusion levels and the plans that offer each, from the raw plans page.
 * Returns { levels: { standard: ["Free","Pro",...], high: [...], max: [...] }, promo, errors }.
 * Throws when the page has no "Copilot Fusion" section at all.
 */
export function parseCopilotFusion(html, { now = new Date() } = {}) {
  const src = String(html || "");
  if (!/Copilot Fusion/.test(src)) throw new Error('No "Copilot Fusion" section on github.com/features/copilot/plans');
  const levels = {};
  const errors = [];
  for (const level of FUSION_LEVELS) {
    const label = `Fusion ${FUSION_LEVEL_LABEL[level]}`;
    const re = new RegExp(`"${label}"`, "g");
    let m, row = null;
    while (!row && (m = re.exec(src)) !== null) row = rowAround(src, m.index);
    if (!row) {
      errors.push(`${label}: no plan columns found next to the label`);
      continue;
    }
    const on = [], unknown = [];
    for (const t of ALL_TIER_KEYS) {
      if (!(t in row.tiers)) continue;
      const v = cellIncluded(row.tiers[t]);
      if (v === null) unknown.push(t);
      else if (v) on.push(t);
    }
    if (unknown.length) {
      // Each unread cell's own value, cut short, so the log shows what to teach the reader (no page text).
      const shown = unknown.map((t) => `${t}=${JSON.stringify(row.tiers[t]).slice(0, 60)}`).join("; ");
      errors.push(`${label}: can't read the cell for ${unknown.join(", ")} (keys: ${Object.keys(row.obj).slice(0, 12).join(", ")}; cells: ${shown})`);
      continue;
    }
    if (!on.length) {
      errors.push(`${label}: no plan offers it`);
      continue;
    }
    levels[level] = on;
  }
  return { levels, promo: parseFusionPromo(src, now), errors };
}

/** "30% off Copilot Fusion usage until Dec 31" → { pct: 30, until: "2026-12-31" } (year: the next such date). */
export function parseFusionPromo(html, now = new Date()) {
  const text = String(html || "").replace(/<[^>]+>/g, " ").replace(/\\u0026/g, "&").replace(/\s+/g, " ");
  const m = text.match(/(\d{1,2})\s*%\s*off\s+(?:on\s+)?Copilot Fusion(?:\s+usage)?\s+(?:until|through)\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?/i);
  if (!m) return null;
  const pct = Number(m[1]);
  const mon = MONTHS[m[2].toLowerCase()];
  if (!(pct > 0 && pct < 100) || mon == null) return null;
  let year = m[4] ? Number(m[4]) : now.getUTCFullYear();
  // No year on the page: a date already more than 60 days past means next year's.
  if (!m[4] && Date.UTC(year, mon, Number(m[3])) < now.getTime() - 60 * 864e5) year++;
  const until = new Date(Date.UTC(year, mon, Number(m[3]))).toISOString().slice(0, 10);
  return { pct, until };
}

export const promoActive = (promo, today) => Boolean(promo && promo.until >= String(today).slice(0, 10));

/** Fusion level of an AA coding-agent config: effort slug or the label's parenthesis. */
function fusionLevelOf(c) {
  const words = [c.effort, ...(String(c.label || c.baseSlug || "").match(/\(([^)]+)\)/)?.[1]?.split(/[ ,]+/) || []), c.baseSlug]
    .map((w) => slug(w));
  for (const w of words) {
    if (/(^|-)max$/.test(w)) return "max";
    if (/(^|-)high$/.test(w)) return "high";
    if (/(^|-)(standard|default)$/.test(w)) return "standard";
  }
  return null;
}

/** AA coding-agent configs (routers included) that are a Copilot Fusion run, keyed by level. */
export function fusionRuns(configs) {
  const out = new Map();
  for (const c of configs || []) {
    const isCopilot = /copilot/i.test(`${c.agentSlug} ${c.agentName}`);
    const isFusion = /fusion/i.test(`${c.baseSlug} ${c.label || ""}`);
    if (!isCopilot || !isFusion) continue;
    const level = fusionLevelOf(c);
    if (!level) continue;
    const prev = out.get(level);
    if (!prev || (c.isDefault && !prev.isDefault)) out.set(level, c);
  }
  return out;
}

/**
 * One site entry for an agent-only row. `donor` is a scored row of the same plan (already through the
 * reliability pass): its subsidy chain carries over, and AA's measured agent run adds the same cost term
 * as the plan's measured Copilot CLI rows. intelligenceIndex and aaCostPerTaskUsd stay null.
 * h: { nowIso, planUrl, aaUrl, planSlug, color, creator, name, effortLabels, REL }
 */
export function agentOnlyEntry(r, donor, h) {
  const { REL } = h;
  const a = r.run;
  const dr = donor.rel || {};
  const rel = {
    s: dr.s ?? 0,
    // Token-mix σ per mode is the plan's own (the page reads w[mode]); cost σ only where the row has a cost.
    w: { ...(dr.w || {}), agent: dr.w?.agent ?? dr.w?.task ?? 0 },
    c: { agent: 0.05, ...(dr.c?.tokens > 0 ? { tokens: dr.c.tokens } : {}) },
    score: { ii: 0, agent: 0 },
    cap: dr.cap ?? null,
    kind: dr.kind || "published",
    gate: dr.gate ?? null,
    chain: dr.chain,
    flags: dr.flags || [],
    sd: Boolean(dr.sd),
    ce: [],
    cl: { agent: `AA agent run, ${a.agentName}` },
  };
  // rel.sigma / rel.level follow the default view's formula (task mode, Intelligence Index score error) like
  // every other row; the page recomputes the agent-mode level from w.agent, c.agent and score.agent.
  const sigma = REL.qsum(rel.s, rel.w.task, rel.c.task);
  rel.level = REL.worseLevel(REL.levelFromSigma(sigma, rel.kind), REL.levelFromScore(rel.score.ii), rel.cap, rel.gate);
  rel.sigma = REL.r4(sigma);

  let display = r.modelDisplay;
  if (r.kind === "model") {
    const lv = h.effortLabels?.[r.effort];
    display = lv ? `${h.name || r.modelDisplay} (${lv})` : h.name || r.modelDisplay;
  }
  const creator = r.kind === "fusion" ? "GitHub" : h.creator || r.modelCreator || "GitHub";
  const t = r.tier;
  const promoNote = r.promo ? `; ${r.promo.pct}% off Copilot Fusion usage until ${r.promo.until}` : "";
  return {
    id: `first-party::${h.planSlug(r.plan)}::${r.baseModelId}@${r.effort}`,
    origin: "github-copilot",
    agentOnly: true,
    isPreliminary: false,
    estimateType: null,
    replacesId: null,
    billing: "subscription",
    vendor: "GitHub",
    modelCreator: creator,
    color: h.color(creator),
    plan: r.plan,
    planLocal: r.plan,
    planUrl: h.planUrl,
    isOffPeak: false,
    isLegacy: false,
    isCnPortal: false,
    unmetered: false,
    modelId: r.effort === "default" ? r.baseModelId : `${r.baseModelId}--${r.effort}`,
    baseModelId: r.baseModelId,
    effort: r.effort,
    effortEstimate: null,
    modelDisplay: display,
    aaVariant: null,
    aaLive: true,
    aaUrl: h.aaUrl,
    isOpenWeights: false,
    contextWindowTokens: null,
    priceUsd: t.feeUsd,
    monthlyTokens: null,
    realUsdPerMtok: null,
    listBlendedUsdPerMtok: null,
    subsidyMultiple: Number(r.subsidyMultiple.toFixed(4)),
    intelligenceIndex: null,
    benchmarks: {},
    aaCostPerTaskUsd: null,
    aaPricing: null,
    aaSpeed: null,
    confidence: "high",
    dataDate: h.nowIso.slice(0, 10),
    sourceNote: `GitHub Copilot Plans ($${t.feeUsd}/mo → $${t.creditsUsd} AI credits)${promoNote}`,
    decisionNote:
      `No AA Intelligence Index; ranked on the AA Coding Agent Index only ($${t.creditsUsd} monthly credits for $${t.feeUsd}/mo = ${t.multiple.toFixed(2)}×` +
      (r.promo ? `, ÷ ${(1 - r.promo.pct / 100).toFixed(2)} for the Fusion promotion until ${r.promo.until})` : ")") +
      `. Coding Agent run in ${a.agentName}${a.unavailable ? ", which AA lists as unavailable" : ""}.`,
    ...(r.promo ? { promo: { pct: r.promo.pct, until: r.promo.until } } : {}),
    preliminary: null,
    aaSource: "agent",
    openEndpoint: donor.openEndpoint,
    harness: donor.harness,
    quotaWindows: donor.quotaWindows,
    quotaWindow: donor.quotaWindow,
    quotaWindowLabel: donor.quotaWindowLabel,
    codingAgent: {
      agent: a.agentName,
      agentSlug: a.agentSlug,
      index: a.index,
      costPerTaskUsd: a.costPerTaskUsd,
      wallTimeSec: a.wallTimeSec ?? null,
      ...(a.unavailable ? { unavailableOnAa: true } : {}),
      ...(a.tokens ? { tokens: a.tokens } : {}),
    },
    estimateConfidence: null,
    rel,
  };
}

/**
 * Agent-only rows for Copilot tiers.
 *  tiers: parseGithubCopilotPlansHtml output ({ plan, feeUsd, creditsUsd, multiple, availableModels })
 *  fusion: parseCopilotFusion output, or null when the section couldn't be read
 *  configs: parseAaCodingAgentsHtml output (routers included)
 *  unscored: Map(tier plan → Set(listed model slugs that got no Intelligence row))
 *  canonical: slug → AA base slug (aliases)
 * Returns { rows, fusionRows, modelRows, missing: [strings] }. Rows are partial entries; refresh-data adds rel.
 */
export function buildCopilotAgentOnlyRows({ tiers, fusion, configs, unscored, canonical = (s) => s, today }) {
  const rows = [];
  const missing = [];
  const runs = fusionRuns(configs);
  const promoOn = promoActive(fusion?.promo, today);
  // Runs in GitHub's own agents (Copilot CLI first, then the Copilot editor agent), kept even where AA marks
  // the run unavailable (MAI Code 2 and 2.1 on 2026-12-14): the plans page, not AA, says what a plan offers.
  const copilotCli = (configs || [])
    .filter((c) => /copilot/i.test(`${c.agentSlug} ${c.agentName}`) && !c.isRouter && !c.routerOnly)
    .sort((a, b) => (b.agentSlug === "copilot-cli") - (a.agentSlug === "copilot-cli"));
  let fusionRows = 0, modelRows = 0;
  if (fusion) {
    for (const level of FUSION_LEVELS) if (fusion.levels[level] && !runs.has(level)) missing.push(`Copilot Fusion ${FUSION_LEVEL_LABEL[level]}: no AA coding-agent run`);
  }
  for (const tier of tiers || []) {
    const tierKey = Object.entries(COPILOT_TIER_KEYS).find(([, name]) => name === tier.plan)?.[0];
    // Fusion levels this plan offers
    for (const level of FUSION_LEVELS) {
      if (!fusion || !tierKey || !fusion.levels[level]?.includes(tierKey)) continue;
      const run = runs.get(level);
      if (!run) continue;
      const discount = promoOn ? fusion.promo.pct / 100 : 0;
      rows.push({
        kind: "fusion",
        plan: tier.plan,
        tier,
        baseModelId: "copilot-fusion",
        effort: level === "standard" ? "default" : level,
        modelDisplay: `Copilot Fusion (${FUSION_LEVEL_LABEL[level]})`,
        modelCreator: "GitHub",
        run,
        subsidyMultiple: tier.multiple / (1 - discount),
        promo: discount ? fusion.promo : null,
      });
      fusionRows++;
    }
    // Listed models AA has run in Copilot CLI but not scored on the Intelligence Index
    for (const listed of unscored?.get(tier.plan) || []) {
      const base = slug(canonical(listed));
      // One run per effort, Copilot CLI's where AA has both.
      const found = [...new Map(copilotCli.filter((c) => slug(canonical(c.baseSlug)) === base).reverse().map((c) => [c.effort || "default", c])).values()];
      if (!found.length) {
        if (!missing.includes(`${listed}: no AA Intelligence Index or Copilot run`)) missing.push(`${listed}: no AA Intelligence Index or Copilot run`);
        continue;
      }
      for (const run of found) {
        rows.push({
          kind: "model",
          plan: tier.plan,
          tier,
          baseModelId: base,
          effort: run.effort || "default",
          modelDisplay: run.modelName || run.label || listed,
          modelCreator: run.modelCreator || null,
          run,
          subsidyMultiple: tier.multiple,
          promo: null,
        });
        modelRows++;
      }
    }
  }
  return { rows, fusionRows, modelRows, missing };
}
