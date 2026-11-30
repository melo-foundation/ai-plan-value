/**
 * Token weights for the Codex kit: rollouts of several runs → one joint fit per meter window
 * (kits/lib/token-weights.mjs). Kinds: uncached input (reference, weight 1), cached input, visible
 * output (output_tokens − reasoning_output_tokens), reasoning (reasoning_output_tokens) and
 * within-turn misses (uncached input a follow-up call of a turn reports on the prefix it resends;
 * see RULES), each priced at the model's API list price (reasoning at the output price, misses at
 * the input price). Codex reports no billed cache writes (cache_write_input_tokens counts as
 * uncached input, as in rollout-fit.mjs).
 *
 * Runs of the weight arms (cache, input, output, reasoning) are fitted; every other run (arms A
 * and B, folders of rollouts) is a holdout unless listed as a fit run (weights --fit).
 *
 * Sets: a set is the four weight arms one account ran together (manifest `set`, run --set). Each
 * set is fitted on its own and the sets pooled with an arm-level random effect (token-weights.mjs
 * poolSets); one set is pooled with an assumed 3% arm-level term and flagged single_set. The
 * joint fit of every fit run (windows) stays as the diagnostic: holdouts, 5h ÷ weekly.
 * poolWeightResults pools result files of several contributors (weights --pool).
 */

import fs from "node:fs";
import path from "node:path";
import * as RF from "./rollout-fit.mjs";
import * as TW from "../../lib/token-weights.mjs";
import { WEIGHT_ARMS, ARM_KIND } from "../workload/arms.mjs";
import { DEFAULT_PRECISION, weightsPrecision } from "../../lib/stop.mjs";

export const WEIGHTS_SCHEMA = "codex-quota.weights/1";
export const KINDS = ["input", "cached", "output", "reasoning", "miss"];
export const REF = "input";
export const KIND_LABEL = { input: "uncached input", cached: "cached input", output: "visible output", reasoning: "reasoning", miss: "within-turn miss" };
/**
 * Within-turn misses (rollout-fit.mjs missTokens), split out of uncached input: held at 0 when no
 * fit run has 5%+ of its API $ in them (2026-11 agentic analysis: 0.000, 95% 0–0.033); identified
 * from API $ alone, as the fitted weight may be 0. Only agentic runs (arm A) carry misses: pass
 * them with --fit to fit the weight.
 */
export const MISS_HELD = 0;
export const RULES = { miss: { holdAt: MISS_HELD, identShare: TW.MINOR_SHARE } };
/** Set id of fit runs whose manifest has none (made before run --set). */
export const DEFAULT_SET = "1";

/**
 * Token mixes whose subsidy the weights derive (API $ shares by kind, at the model's prices):
 *   3:1        3 input tokens per output token (the usual blended price), uncached; output split
 *              into visible and reasoning as run B's output API $ (else every holdout's, else visible)
 *   aa         AA Intelligence: run B's mix
 *   agentic    run A's mix
 * anchors: holdout runs [{ arm, mix[K] }].
 */
export function mixesFor(price, anchors) {
  const out = {};
  const b = anchors.find((a) => a.arm === "B");
  const a = anchors.find((x) => x.arm === "A");
  const src = b ? [b] : anchors;
  const vis = src.reduce((s, x) => s + x.mix[2], 0);
  const rea = src.reduce((s, x) => s + x.mix[3], 0);
  const r = vis + rea > 0 ? rea / (vis + rea) : 0;
  if (price?.input > 0 && price?.output > 0) {
    const t = 3 * price.input + price.output;
    out["3:1"] = { shares: [(3 * price.input) / t, 0, (price.output * (1 - r)) / t, (price.output * r) / t, 0], definition: `3 uncached input : 1 output tokens; output ${Math.round(100 * r)}% reasoning (${b ? `run ${b.tag}` : src.length ? "the holdouts" : "none"})` };
  }
  if (b) out.aa = { shares: b.mix, definition: `AA Intelligence: run ${b.tag}'s mix` };
  if (a) out.agentic = { shares: a.mix, definition: `agentic: run ${a.tag}'s mix` };
  return out;
}

export const POOLED_SCHEMA = "codex-quota.weights-pooled/1";

/** Derived subsidies at the pooled weights of the 5h window (weekly where there is none). */
function pooledSubsidy(pooled, anchors, price) {
  const win = pooled.windows["5h"]?.usable ? "5h" : pooled.windows.weekly?.usable ? "weekly" : null;
  return win ? { ...TW.subsidyByMix({ window: pooled.windows[win], kinds: KINDS, anchors, mixes: mixesFor(price, anchors) }), window: win } : null;
}
const singleSetFlag = () => ({ code: "single_set", severity: "info", detail: `one set: intervals include an assumed ${100 * TW.ARM_SD}% arm-level term; provisional until a second set is pooled` });

/**
 * Pool weight result files (weights --pool; the site build can call this on submitted results):
 * results: parsed codex-quota.weights/1 objects with sets and anchors, each optionally { file }.
 * Returns the pooled result (schema codex-quota.weights-pooled/1); throws on mixed plans or models.
 */
export function poolWeightResults(results, { prices = null, kitVersion = null } = {}) {
  const p = TW.poolResults(results, { kinds: KINDS, rules: RULES });
  const price = prices?.models?.[p.model] ?? results[0].prices ?? null;
  const subsidy = pooledSubsidy(p.pooled, p.anchors, price);
  const flags = [];
  if (Object.values(p.pooled.windows).some((x) => x.usable && x.singleSet)) flags.push(singleSetFlag());
  const precision = weightsPrecision({ windows: {}, runs: [], pooled: p.pooled });
  return TW.roundDeep({ schema: POOLED_SCHEMA, kitVersion, plan: p.plan, planName: results[0].planName ?? null, model: p.model, kinds: KINDS, kindLabels: KIND_LABEL, reference: REF, setsIn: p.setsIn, pooled: p.pooled, anchors: p.anchors, subsidyByMix: subsidy, precision, flags });
}

/** API $ of one call split by kind; miss: the call's within-turn miss tokens, taken out of uncached input. */
export function kindUsd(usage, includesReasoning, price, miss = 0) {
  const cachedExceeds = usage.cached > usage.input;
  const uncached = cachedExceeds ? usage.input : usage.input - usage.cached;
  const m = Math.max(0, Math.min(miss || 0, uncached));
  const out = includesReasoning ? usage.output : usage.output + usage.reasoning;
  const reasoning = Math.min(usage.reasoning, out);
  const visible = out - reasoning;
  const tokens = [uncached - m, usage.cached, visible, reasoning, m];
  const per = [price.input, price.cachedInput, price.output, price.output, price.input];
  return { tokens, usd: tokens.map((t, i) => (t * per[i]) / 1e6) };
}

/** Drop calls a resumed session's rollout may repeat (same session, time and usage). */
export function dedupe(events) {
  const seen = new Set();
  return events.filter((e) => {
    const k = `${e.sessionId}|${e.ts}|${e.kind}|${e.usage ? `${e.usage.input}/${e.usage.cached}/${e.usage.output}/${e.usage.reasoning}` : JSON.stringify(e.rate?.windows || {})}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * One run in the fit's shape: { tag, arm, role, usd[K], tokens[K], calls, windows: { w: readings } }.
 * Readings carry the cumulative API $ vector through the reading's call (lag 0) and before it (lag 1).
 */
export function runFromSessions({ tag, arm = null, role = null, sessions, prices, model, root = null, fromMs = null, toMs = null }) {
  const tl = RF.buildTimeline(sessions, { root, fromMs, toMs });
  const events = dedupe(tl.events);
  const cum = new Array(KINDS.length).fill(0);
  const tok = new Array(KINDS.length).fill(0);
  const windows = {};
  let calls = 0;
  let wrongModel = 0;
  for (const e of events) {
    const before = cum.slice();
    if (e.kind === "call") {
      const price = prices.models[e.model] || prices.models[model];
      if (!price) throw new Error(`no price for model ${e.model}`);
      if (e.model && e.model !== model) wrongModel++;
      const k = kindUsd(e.usage, e.includesReasoning, price, e.miss);
      k.usd.forEach((x, i) => (cum[i] += x));
      k.tokens.forEach((x, i) => (tok[i] += x));
      calls++;
    }
    for (const [w, x] of Object.entries(e.rate?.windows || {})) {
      if (!Number.isFinite(x.pct)) continue;
      (windows[w] ||= []).push({ r: x.pct, resetsAt: x.resetsAt ?? null, ref: [cum.slice(), e.kind === "call" ? before : cum.slice()] });
    }
  }
  return { tag, arm, role: role || (WEIGHT_ARMS.includes(arm) ? "fit" : "holdout"), usd: cum, tokens: tok, calls, wrongModel, windows };
}

// ---------------------------------------------------------------------------------------------
// Finding a run's rollouts
// ---------------------------------------------------------------------------------------------

/**
 * Resolve one --runs entry to { tag, manifest, sessions, root, fromMs, toMs, source }.
 *   a run folder with manifest.json (rollouts/ copies, else the sessions folder in the run's time);
 *   a tag under each of runsDirs (kits/codex/results/runs first);
 *   a tag whose work folder <workBase>/<tag> exists: sessions under it from the sessions folder;
 *   a folder of rollout-*.jsonl (searched recursively).
 */
export function locateRun(entry, { runsDirs, sessionsDir, workBase }) {
  const fromManifestDir = (dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    const copies = path.join(dir, "rollouts");
    const fromMs = Date.parse(manifest.startedAt);
    const toMs = manifest.endedAt ? Date.parse(manifest.endedAt) : null;
    const hasCopies = fs.existsSync(copies) && fs.readdirSync(copies).some((f) => f.endsWith(".jsonl"));
    const files = hasCopies ? RF.listRolloutFiles(copies) : RF.listRolloutFiles(sessionsDir, fromMs, toMs);
    return { tag: manifest.tag, manifest, files, root: manifest.root, fromMs, toMs, source: hasCopies ? "run folder" : "sessions folder" };
  };
  if (fs.existsSync(entry) && fs.statSync(entry).isDirectory()) {
    if (fs.existsSync(path.join(entry, "manifest.json"))) return fromManifestDir(entry);
    const files = RF.listRolloutFiles(entry);
    if (!files.length) throw new Error(`${entry}: no rollout-*.jsonl and no manifest.json`);
    return { tag: path.basename(path.resolve(entry)), manifest: null, files, root: null, fromMs: null, toMs: null, source: "folder" };
  }
  if (!/^[\w.-]+$/.test(entry)) throw new Error(`${entry}: not a folder, and not a run tag`);
  for (const d of runsDirs) {
    const dir = path.join(d, entry);
    if (fs.existsSync(path.join(dir, "manifest.json"))) return fromManifestDir(dir);
  }
  const work = path.join(workBase, entry);
  if (fs.existsSync(work)) return { tag: entry, manifest: null, files: RF.listRolloutFiles(sessionsDir), root: work, fromMs: null, toMs: null, source: "sessions folder" };
  throw new Error(`run ${entry} not found in ${runsDirs.join(", ")} or ${workBase}: pass --runs-dir <folder holding <tag>/manifest.json>`);
}

// ---------------------------------------------------------------------------------------------
// Joint fit
// ---------------------------------------------------------------------------------------------

/**
 * fitRuns({ runs, model, plan, prices, boot, seed }) → result object (schema codex-quota.weights/1).
 * runs: from runFromSessions, each optionally with { verdict, flags, source }.
 */
export function fitRuns({ runs, model, plan = null, prices, boot = 400, seed = 1, kitVersion = null }) {
  const flags = [];
  const flag = (code, severity, detail) => flags.push({ code, severity, detail });
  const fit = runs.filter((r) => r.role === "fit");
  if (!fit.length) flag("no_fit_runs", "error", "no cache, input, output or reasoning run among --runs");
  for (const arm of WEIGHT_ARMS) if (fit.length && !fit.some((r) => r.arm === arm)) flag("arm_missing", "warning", `no ${arm} run: ${KIND_LABEL[ARM_KIND[arm]]} is fitted from the other runs only`);
  for (const r of runs) {
    if (r.wrongModel) flag("model_mismatch", "error", `${r.tag}: ${r.wrongModel} of ${r.calls} calls not on ${model}`);
    if (r.verdict === "contaminated") flag("run_contaminated", r.role === "fit" ? "error" : "warning", `${r.tag}${r.role === "fit" ? "" : " (holdout)"}: ${(r.flags || []).filter((f) => f.severity === "error").map((f) => f.code).join(", ")}`);
    const total = r.usd.reduce((a, b) => a + b, 0);
    if (r.role === "fit" && ARM_KIND[r.arm] && total > 0) {
      const k = KINDS.indexOf(ARM_KIND[r.arm]);
      const share = r.usd[k] / total;
      if (share < TW.IDENT_SHARE) flag("arm_impure", "warning", `${r.tag}: ${KIND_LABEL[ARM_KIND[r.arm]]} is ${Math.round(100 * share)}% of its API $`);
    }
    if (r.arm === "cache") {
      const inTok = r.tokens[0] + r.tokens[1] + r.tokens[4];
      const cs = inTok > 0 ? r.tokens[1] / inTok : 0;
      if (cs < 0.8) flag("cache_low", "warning", `${r.tag}: ${Math.round(100 * cs)}% of input tokens cached (want 80%+): rerun with --cache-mode fresh or check the rollouts`);
    }
  }
  const names = [...new Set(runs.flatMap((r) => Object.keys(r.windows)))].sort((a, b) => (a === "weekly") - (b === "weekly"));
  // arms that stopped on the 5h meter leave the weekly one too few steps: expected, not an error
  const on5h = fit.length > 0 && fit.every((r) => r.stopRule?.stopWindow === "5h");
  const windows = {};
  for (const w of names) {
    windows[w] = TW.fitWindow({ runs, kinds: KINDS, ref: REF, window: w, boot, seed, unit: "pp", rules: RULES });
    const x = windows[w];
    if (!x.usable) flag("window_unusable", w === "weekly" ? (on5h ? "info" : "error") : "warning", `${w}: ${x.reason}`);
    else {
      for (const p of x.perRun) if (p.crossings < TW.MIN_STEPS) flag("run_short", "warning", `${w}: ${p.tag} made ${p.crossings} steps (want ${TW.MIN_STEPS}+)`);
      for (const h of x.holdout) if (h.usable && !h.inside) flag("holdout_miss", "warning", `${w}: ${h.tag} predicted ÷ measured ${h.ratio.est.toFixed(3)} (95% ${h.ratio.ci95.map((v) => v.toFixed(3)).join("–")})`);
      for (const [k, v] of Object.entries(x.weights)) if (!v.fixed && v.est != null && !v.identified) flag("weight_unidentified", "info", `${w}: ${k}: ${v.reason}`);
      const m = x.weights.miss;
      if (m && m.est == null) flag("miss_weight_held", "info", `${w}: ${KIND_LABEL.miss} held at ${m.held}: ${m.reason}; fit an agentic run (--fit <A tag>) to measure it`);
    }
  }
  const compared = windows["5h"] && windows.weekly ? TW.compareWindows(windows["5h"], windows.weekly, KINDS) : null;
  if (compared?.comparable && compared.same === false) flag("windows_differ", "info", `5h and weekly weights differ: ${Object.entries(compared.kinds).filter(([, v]) => v.same === false).map(([k]) => k).join(", ")}`);
  // sets: each fitted on its own (with every holdout), then pooled
  const setIds = [...new Set(fit.map((r) => r.set ?? DEFAULT_SET))];
  const sets = setIds.map((id) => {
    const mine = runs.filter((r) => r.role !== "fit" || (r.set ?? DEFAULT_SET) === id);
    const own = setIds.length === 1 ? windows : Object.fromEntries(names.map((w) => [w, TW.fitWindow({ runs: mine, kinds: KINDS, ref: REF, window: w, boot, seed, unit: "pp", rules: RULES })]));
    return { set: id, runs: mine.filter((r) => r.role === "fit").map((r) => r.tag), windows: TW.setSummary(own) };
  });
  const pooled = TW.poolSets(sets, { kinds: KINDS, rules: RULES });
  if (Object.values(pooled.windows).some((x) => x.usable && x.singleSet)) flags.push(singleSetFlag());
  const anchors = runs.filter((r) => r.role === "holdout" && r.subsidy?.est > 0).map((r) => {
    const total = r.usd.reduce((a, b) => a + b, 0);
    return { tag: r.tag, arm: r.arm, mix: r.usd.map((x) => (total > 0 ? x / total : 0)), subsidy: { est: r.subsidy.est, ci95: r.subsidy.ci95 ?? null } };
  });
  const subsidyByMix = pooledSubsidy(pooled, anchors, prices.models[model]);
  // arms on the fixed budget report no precision of their own; precision comes from pooled sets
  const precision = weightsPrecision({ windows, runs, target: runs.find((r) => r.stopRule)?.stopRule.precision ?? DEFAULT_PRECISION, pooled });
  for (const r of precision.runs) if (r.reached === false && !r.capOnly) flag("arm_low_precision", "info", `${r.tag}: ${r.lowPrecision ?? `${r.halfWidth == null ? "no 95% interval" : `±${Math.round(r.halfWidth * 1000) / 10}%`} on the ${r.stopWindow} meter at its stop; target ±${Math.round(precision.target * 100)}%`}`);
  const sev = new Set(flags.map((f) => f.severity));
  const p = prices.models[model];
  return TW.roundDeep({
    schema: WEIGHTS_SCHEMA,
    kitVersion,
    plan: plan?.id ?? null,
    planName: plan?.name ?? null,
    model,
    prices: { source: prices.source, asOf: p?.asOf ?? prices.asOf, unit: "USD per 1M tokens", input: p?.input, cachedInput: p?.cachedInput, output: p?.output, reasoning: p?.output },
    kinds: KINDS,
    kindLabels: KIND_LABEL,
    reference: REF,
    definition: "meter units per call = Σ_kind w_kind × API $_kind ÷ scale; w = 1 is the kind's API price; scale = API $ per pp at weight 1",
    verdict: sev.has("error") ? "contaminated" : sev.has("warning") ? "check" : "clean",
    runs: runs.map((r) => {
      const total = r.usd.reduce((a, b) => a + b, 0);
      const inTok = r.tokens[0] + r.tokens[1] + r.tokens[4];
      return {
        tag: r.tag,
        arm: r.arm,
        role: r.role,
        set: r.role === "fit" ? r.set ?? DEFAULT_SET : null,
        source: r.source ?? null,
        calls: r.calls,
        apiUsd: total,
        apiShare: Object.fromEntries(KINDS.map((k, i) => [k, total > 0 ? r.usd[i] / total : null])),
        tokens: Object.fromEntries(KINDS.map((k, i) => [k, r.tokens[i]])),
        cachedShareOfInput: inTok > 0 ? r.tokens[1] / inTok : null,
        misses: { tokens: r.tokens[4], usd: r.usd[4], share: total > 0 ? r.usd[4] / total : null },
        verdict: r.verdict ?? null,
        flags: (r.flags || []).map((f) => f.code),
      };
    }),
    windows,
    windowsCompared: compared,
    sets,
    pooled,
    anchors,
    subsidyByMix,
    precision,
    options: { boot, seed },
    flags,
  });
}
