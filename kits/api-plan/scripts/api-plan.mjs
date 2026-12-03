#!/usr/bin/env node
/**
 * api-plan: measures the API dollars behind a coding plan's quota meter when the plan is used
 * through an API key (Kimi, MiniMax, GLM Coding, 百炼 / Qwen Token Plan, DeepRelay, Ollama Cloud,
 * StepFun Step Plan, Xiaomi MiMo Token Plan, OpenCode Go, OpenDesign Go), and the plan's monthly
 * API value and subsidy multiple; on dollar-allowance plans (OpenCode Go, OpenDesign Go) also the
 * list-price $ of each window's stated $ (fit.mjs allowanceCheck). Usage: kits/api-plan/README.md.
 *
 *   node kits/api-plan/scripts/api-plan.mjs providers
 *   node kits/api-plan/scripts/api-plan.mjs plans --provider <id>
 *   node kits/api-plan/scripts/api-plan.mjs smoke --provider <id> --model <model> [--plan <name>]
 *   node kits/api-plan/scripts/api-plan.mjs check --provider <id> --model <model> [--plan <name>]
 *   node kits/api-plan/scripts/api-plan.mjs run --provider <id> --model <model> --plan <name> [options]
 *   node kits/api-plan/scripts/api-plan.mjs analyse --run <tag>
 *   node kits/api-plan/scripts/api-plan.mjs estimate
 *
 * Sends a fixed workload (workload/prompts.mjs) straight to the provider's OpenAI- or
 * Anthropic-compatible endpoint, one call at a time, reads each response's usage field, prices it
 * at the model's API list price, and reads the plan's meter (automatically, or typed from the
 * dashboard) before, during and after the run.
 *
 * Keys: read from the adapter's environment variable only. A key is never printed, logged or
 * written: every line this script prints passes through redact(), and run / result files hold
 * token counts, prices and meter numbers only (no prompts, no raw responses, no account ids).
 * Zero dependencies (Node ≥ 20).
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ADAPTERS, adapterFor, allowancePrimary, apiModelOf, baseUrlFor, planAllowance, windowDef, MeterShapeError } from "./adapters.mjs";
import { siteModelId, priceFromSite, parsePriceOption, nearModels, priceUsage, plansFor, planFee, siteRef } from "./site.mjs";
import { analyseRun, apiStop, armBudget, finerWindow, RESULT_SCHEMA, RUN_SCHEMA, typedResolution, windowRatio } from "./fit.mjs";
import { ARM_POINTS_5H, ARM_POINTS_WHOLE, CAP_SLACK_PP, CAP_SLACK_TEXT, DEFAULT_CEILING_PCT, DEFAULT_PRECISION, armPlanPoints, capFor, capText, monthSharePct, wholePercent, MIN_STOP_STEPS, manualEvery, lowPrecisionReason, precisionText, ruleRecord, updateRule, weightsPrecisionLine } from "../../lib/stop.mjs";
import { WORKLOAD_CYCLE, promptAt, WORKLOAD_VERSION, workloadHash, approxTokens } from "../workload/prompts.mjs";
import { API_ARM_CYCLE, API_ARMS, ARM_MAX_TOKENS, ARM_WORKLOAD_VERSION, armPromptAt, armWorkloadHash } from "../workload/arms.mjs";
import * as WT from "./weights.mjs";
import * as Smoke from "../../lib/smoke.mjs";
import { claimTag, freeTag, tagBase, tagLine } from "../../lib/tags.mjs";
import * as DT from "../../lib/detach.mjs";
import { cli as billingCheck } from "../../lib/billing/run.mjs";
import { loadSiteData, mergeSiteData } from "../../lib/site-data.mjs";

const __filename = fileURLToPath(import.meta.url);
export const KIT_VERSION = "1.1.0";
const KIT_DIR = path.resolve(path.dirname(__filename), "..");
// API_PLAN_SCRATCH (tests): runs and results go under it.
const SCRATCH = process.env.API_PLAN_SCRATCH ? path.resolve(process.env.API_PLAN_SCRATCH) : null;
const RESULTS_DIR = SCRATCH ? path.join(SCRATCH, "results") : path.join(KIT_DIR, "results");
const RUNS_DIR = path.join(RESULTS_DIR, "runs");

// ---------------------------------------------------------------------------------------------
// Output with key redaction
// ---------------------------------------------------------------------------------------------

const SECRETS = new Set();
export function redact(s) {
  let out = String(s);
  for (const k of SECRETS) if (k && k.length >= 6) out = out.split(k).join("[key]");
  return out;
}
const log = (...a) => console.log(redact(a.join(" ")));
const fail = (msg) => {
  console.error(redact(`error: ${msg}`));
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const f = (x, d = 2) => (x == null || !Number.isFinite(x) ? "—" : x.toFixed(d));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) out[k] = true;
    else {
      out[k] = next;
      i++;
    }
  }
  return out;
}

const numOpt = (a, k, dflt) => {
  if (a[k] == null) return dflt;
  const n = Number(a[k]);
  if (!Number.isFinite(n) || n < 0) fail(`--${k} takes a number (got ${a[k]})`);
  return n;
};

// ---------------------------------------------------------------------------------------------
// Context: adapter, key, prices, plan
// ---------------------------------------------------------------------------------------------

/** The site data of this invocation (kits/lib/site-data.mjs): live, cached 6 h, else the repo copy; --site <file> uses a file. main() loads it once. */
let SITE = null;
async function initSite(a) {
  try {
    SITE ||= await loadSiteData({ site: typeof a.site === "string" ? a.site : null });
  } catch (err) {
    fail(err.message);
  }
  return SITE;
}
function loadSite() {
  if (!SITE) fail("site data not loaded");
  return SITE.data;
}

function context(a, { needModel = true } = {}) {
  const adapter = adapterFor(a.provider);
  if (!adapter) fail(`--provider ${Object.keys(ADAPTERS).join(" | ")}`);
  const region = typeof a.region === "string" ? a.region : null;
  if (region && !adapter.base[region]) fail(`--region for ${adapter.id}: ${Object.keys(adapter.base).filter((r) => r !== "default").join(", ") || "none"}`);
  const api = typeof a.api === "string" ? a.api : adapter.api;
  if (!["openai", "anthropic", "ollama"].includes(api)) fail("--api openai | anthropic | ollama");
  let baseUrl;
  try {
    baseUrl = baseUrlFor(adapter, { region, api, override: typeof a["base-url"] === "string" ? a["base-url"] : null });
  } catch (err) {
    fail(err.message);
  }
  const key = process.env[adapter.env] || null;
  if (key) SECRETS.add(key);
  const mode = a.manual ? "manual" : adapter.meter.default;
  if (!adapter.meter.modes.includes(mode)) fail(`${adapter.id} meter modes: ${adapter.meter.modes.join(", ")}`);
  const site = loadSite(a);
  const model = typeof a.model === "string" ? apiModelOf(adapter, a.model) : adapter.defaultModel ?? null;
  if (needModel && !model) fail("--model <model name as the provider's API takes it>, e.g. --model glm-5.3");
  const siteModel = typeof a["site-model"] === "string" ? a["site-model"] : siteModelId(model);
  let price = null;
  if (typeof a.price === "string") {
    try {
      price = parsePriceOption(a.price);
    } catch (err) {
      fail(err.message);
    }
  } else if (model) {
    price = priceFromSite(site, siteModel);
    if (!price && needModel) fail(`no API price for ${siteModel} in combined.json: pass --site-model <id> (priced: ${nearModels(site, siteModel).join(", ")}) or --price input,cached,output`);
  }
  let fee = null;
  let ref = null;
  let allowance = null;
  if (typeof a.plan === "string") {
    if (!adapter.planTest(a.plan)) fail(`plan "${a.plan}" is not a ${adapter.provider} plan; run: node kits/api-plan/scripts/api-plan.mjs plans --provider ${adapter.id}`);
    try {
      fee = planFee(site, a.plan, adapter);
    } catch (err) {
      fail(`${err.message}; run: node kits/api-plan/scripts/api-plan.mjs plans --provider ${adapter.id}`);
    }
    ref = siteRef(site, a.plan, siteModel);
    allowance = planAllowance(adapter, a.plan, model);
  }
  const meterUrl = typeof a["meter-url"] === "string" ? a["meter-url"] : adapter.meter.url ? adapter.meter.url[region || "default"] || adapter.meter.url.default : null;
  const cliBin = adapter.meter.cli ? (typeof a[adapter.meter.cli.option] === "string" ? a[adapter.meter.cli.option] : adapter.meter.cli.bin) : null;
  // one random session id per process (OpenCode Go asks for a stable one); not a secret
  return { adapter, region, api, baseUrl, key, mode, site, siteData: SITE.siteData, model, siteModel, price, fee, ref, allowance, session: `ai-plan-value-${randomUUID()}`, meterUrl, cliBin, expectModel: typeof a["expect-model"] === "string" ? a["expect-model"] : null };
}

/** Default plan window: the adapter's, or for a dollar-allowance plan the one that runs out first. */
const defaultWindow = (ctx) => (ctx.fee ? allowancePrimary(ctx.adapter, ctx.fee.plan, ctx.model) : null) || ctx.adapter.meter.primary;

const hostOf = (u) => {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------------------------
// Model calls
// ---------------------------------------------------------------------------------------------

/**
 * One model request. prompt.effort (token-weight arms; dropped with { effort: false }): OpenAI
 * `reasoning_effort`; Anthropic `thinking` with a budget below max_tokens when high; Ollama `think`.
 */
export function requestFor(api, baseUrl, key, model, prompt, maxTokens, { effort = true } = {}) {
  const eff = effort ? prompt.effort ?? null : null;
  if (api === "anthropic") {
    const system = prompt.cacheSystem ? [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }] : prompt.system;
    return {
      url: `${baseUrl}/v1/messages`,
      headers: { "content-type": "application/json", "x-api-key": key, authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01" },
      body: { model, max_tokens: maxTokens, system, messages: [{ role: "user", content: prompt.user }], ...(eff === "high" ? { thinking: { type: "enabled", budget_tokens: Math.max(1024, Math.min(12000, maxTokens - 2000)) } } : {}) },
    };
  }
  if (api === "ollama") {
    return {
      url: `${baseUrl}/api/chat`,
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: { model, stream: false, options: { num_predict: maxTokens }, messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }], ...(eff ? { think: eff === "high" } : {}) },
    };
  }
  return {
    url: `${baseUrl}/chat/completions`,
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: { model, max_tokens: maxTokens, stream: false, messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }], ...(eff ? { reasoning_effort: eff } : {}) },
  };
}

/** requestFor with the adapter's own request headers (OpenCode Go: session id and user agent). */
export function requestOf(ctx, key, prompt, maxTokens, opts) {
  const req = requestFor(ctx.api, ctx.baseUrl, key, ctx.model, prompt, maxTokens, opts);
  Object.assign(req.headers, ctx.adapter.requestHeaders?.(ctx.session) ?? {});
  return req;
}

/**
 * Normalized usage { uncached, cached, cacheWrite, output, reasoning } from a response body, or null.
 * OpenAI: prompt_tokens includes cached (prompt_tokens_details.cached_tokens; also the
 * cached_tokens and prompt_cache_hit_tokens variants); completion_tokens includes reasoning.
 * Anthropic: input_tokens excludes cache reads and writes. Ollama: prompt_eval_count, eval_count.
 */
export function usageFrom(api, body) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  if (api === "ollama") {
    if (body?.prompt_eval_count == null && body?.eval_count == null) return null;
    return { uncached: n(body.prompt_eval_count), cached: 0, cacheWrite: 0, output: n(body.eval_count), reasoning: 0 };
  }
  const u = body?.usage;
  if (!u || typeof u !== "object") return null;
  if (api === "anthropic" || (u.input_tokens != null && u.prompt_tokens == null)) {
    return { uncached: n(u.input_tokens), cached: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens), output: n(u.output_tokens), reasoning: 0 };
  }
  const prompt = n(u.prompt_tokens);
  const cached = n(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens);
  const exceeds = cached > prompt;
  return { uncached: exceeds ? prompt : prompt - cached, cached: exceeds ? 0 : cached, cacheWrite: 0, output: n(u.completion_tokens), reasoning: n(u.completion_tokens_details?.reasoning_tokens), ...(exceeds ? { cachedExceedsInput: true } : {}) };
}

async function httpJson(url, { method = "GET", headers = {}, body = null, timeoutMs = 300000 } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { status: null, error: err?.cause?.code || err?.name || "network error", json: null, text: "" };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, retryAfter: Number(res.headers.get("retry-after")) || null };
}

const excerpt = (r) => redact((r.json?.error?.message || r.json?.message || r.json?.msg || r.text || r.error || "").toString().replace(/\s+/g, " ").slice(0, 200));

async function callOnce(ctx, prompt, maxTokens, timeoutMs) {
  const req = requestOf(ctx, ctx.key, prompt, maxTokens, { effort: ctx.effortParam !== false });
  const delays = [5000, 20000, 60000];
  for (let attempt = 0; ; attempt++) {
    const t0 = Date.now();
    const r = await httpJson(req.url, { method: "POST", headers: req.headers, body: req.body, timeoutMs });
    const t1 = Date.now();
    if (r.status === 200 && r.json) {
      return { ok: true, status: 200, t0, t1, usage: usageFrom(ctx.api, r.json), responseModel: r.json.model ?? null };
    }
    if (r.status === 401 || r.status === 403) fail(`${ctx.adapter.provider} rejected the key in $${ctx.adapter.env} (HTTP ${r.status}): ${excerpt(r)}`);
    const retry = r.status == null || r.status === 429 || r.status >= 500;
    if (retry && attempt < delays.length && !interrupted) {
      const wait = r.retryAfter ? r.retryAfter * 1000 : delays[attempt] * (process.env.API_PLAN_FAST_RETRY ? 0.001 : 1);
      log(`  HTTP ${r.status ?? r.error}: retry in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
      continue;
    }
    return { ok: false, status: r.status ?? r.error, t0, t1, usage: null, responseModel: null, error: excerpt(r) };
  }
}

// ---------------------------------------------------------------------------------------------
// Meter
// ---------------------------------------------------------------------------------------------

/** Typed dashboard value → { used, q }. Formats: 37.5%, 37.5, 62.5% left, 1,234,567, 1234567 left. */
export function parseManual(text, { unit = "%", capacity = null } = {}) {
  const t = String(text).trim().toLowerCase();
  const m = t.match(/^(left|remaining)?\s*([\d][\d,]*(?:\.\d+)?)\s*(%)?\s*(left|remaining|used)?$/);
  if (!m) throw new Error(`type a number like ${unit === "%" ? "37.5% or 62.5% left" : "1234567 or 1234567 left"}`);
  const raw = m[2].replace(/,/g, "");
  const v = Number(raw);
  const pct = !!m[3];
  if (pct && unit !== "%") throw new Error(`this window counts ${unit}, not %: type the ${unit} figure`);
  if (unit === "%" && v > 100) throw new Error("a percentage cannot be above 100");
  const left = !!m[1] || m[4] === "left" || m[4] === "remaining";
  const cap = unit === "%" ? 100 : capacity;
  if (left && !(cap > 0)) return { used: -v, q: typedResolution(raw), left: true };
  return { used: left ? cap - v : v, q: typedResolution(raw), left };
}

let lineReader = null;
let pendingLines = [];
let lineWaiters = [];
function nextLine() {
  if (!lineReader) {
    lineReader = readline.createInterface({ input: process.stdin });
    lineReader.on("line", (l) => (lineWaiters.length ? lineWaiters.shift()(l) : pendingLines.push(l)));
    lineReader.on("close", () => {
      for (const w of lineWaiters) w(null);
      lineWaiters = [];
      pendingLines.push(null);
    });
  }
  if (pendingLines.length) return Promise.resolve(pendingLines.shift());
  return new Promise((r) => lineWaiters.push(r));
}

async function readManual(ctx, w, label, capacity) {
  const def = windowDef(ctx.adapter, w);
  for (;;) {
    process.stdout.write(redact(`\n${label}: open ${ctx.adapter.meter.dashboard} and type the ${def.label} usage (${def.unit === "%" ? "% used, or N% left" : `${def.unit} used, or N left`})\nmeter> `));
    const line = await nextLine();
    if (line == null) fail("stdin closed before a meter value was typed");
    try {
      const r = parseManual(line, { unit: def.unit, capacity });
      return { windows: { [w]: { used: r.used, capacity: def.unit === "%" ? 100 : capacity, unit: def.unit, resetsAt: null } }, resolution: { [w]: r.q } };
    } catch (err) {
      log(`  ${err.message}`);
    }
  }
}

async function readAuto(ctx) {
  const m = ctx.adapter.meter;
  let json;
  if (m.cli) {
    const r = spawnSync(ctx.cliBin, m.cli.args, { encoding: "utf8", timeout: 60000, env: process.env });
    if (r.error?.code === "ENOENT") throw new Error(`${ctx.cliBin} not found: install it, pass --${m.cli.option} <path>, or rerun with --manual`);
    if (r.status !== 0) throw new Error(`\`${m.cli.bin} ${m.cli.args.join(" ")}\` exited ${r.status}: ${redact((r.stderr || "").trim().split("\n")[0] || "").slice(0, 200)}`);
    try {
      json = JSON.parse(r.stdout);
    } catch {
      throw new MeterShapeError(ctx.adapter.provider, `\`${m.cli.bin}\` printed no JSON`);
    }
  } else {
    const r = await httpJson(ctx.meterUrl, { headers: { accept: "application/json", ...m.headers(ctx.key), ...(ctx.adapter.requestHeaders?.(ctx.session) ?? {}) }, timeoutMs: 60000 });
    if (r.status === 401 || r.status === 403) throw new Error(`${ctx.adapter.provider} meter rejected the key in $${ctx.adapter.env} (HTTP ${r.status}): ${excerpt(r)}`);
    if (r.status === 429) {
      await sleep((r.retryAfter || 10) * 1000);
      return readAuto(ctx);
    }
    if (r.status !== 200) throw new Error(`${ctx.adapter.provider} meter HTTP ${r.status ?? r.error}: ${excerpt(r)}. Rerun with --manual.`);
    if (!r.json) throw new MeterShapeError(ctx.adapter.provider, "body is not JSON");
    json = r.json;
  }
  const parsed = m.parse(json, { model: ctx.model });
  return { windows: parsed.windows, fields: Smoke.fieldNames(json) };
}

const pctOf = (x) => (x && x.capacity > 0 ? (100 * x.used) / x.capacity : null);
const fmtReading = (r) =>
  Object.entries(r.windows)
    .map(([w, x]) => `${w} ${x.unit === "%" ? `${f(x.used, 2)}%` : `${f(x.used, 0)}${x.capacity ? `/${f(x.capacity, 0)}` : ""} ${x.unit}`}${x.resetsAt ? ` (resets ${new Date(x.resetsAt * 1000).toLocaleString()})` : ""}`)
    .join(" · ");

function choosePrimary(adapter, reading, override) {
  const ws = Object.keys(reading.windows);
  if (override) {
    if (!ws.includes(override)) fail(`--window ${override}: the meter reports ${ws.join(", ")}`);
    return override;
  }
  for (const w of [adapter.meter.primary, adapter.meter.fallbackPrimary]) if (w && ws.includes(w)) return w;
  return ws.find((w) => windowDef(adapter, w).monthFactor) || ws[0];
}

/** Result files of mixed (not token-weight) runs of this provider and plan, newest first (fit.mjs windowRatio). */
function fitResults(adapterId, plan) {
  if (!fs.existsSync(RESULTS_DIR)) return [];
  const out = [];
  for (const name of fs.readdirSync(RESULTS_DIR)) {
    if (!name.endsWith(".json")) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, name), "utf8"));
      if (r.schema === RESULT_SCHEMA && r.adapter === adapterId && (plan == null || r.plan === plan) && !String(r.workload?.version ?? "").startsWith("arms-")) out.push(r);
    } catch {
      /* not a result file */
    }
  }
  return out.sort((x, y) => String(y.run?.end ?? "").localeCompare(String(x.run?.end ?? "")));
}

/** Expected API $ per percentage point of a window: 1% of its stated $ allowance (dashboard $ = list $), else from the site's multiple. */
function expectedUsdPerPp(ctx, w) {
  const stated = ctx.allowance?.usd?.[w];
  if (stated > 0) return stated / 100;
  const mf = windowDef(ctx.adapter, w).monthFactor;
  if (!ctx.ref?.subsidy || !ctx.fee?.feeUsd || !mf) return null;
  return (ctx.ref.subsidy * ctx.fee.feeUsd) / mf / 100;
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

/** GLM plan rows: the site's peak figure (忙时) and the middle value between peak and off-peak (中间值). */
export const PEAK_MIXED_NOTE = "(peak): the site's value for calls in GLM's peak hours; (mixed): the value between peak and off-peak. Pick (peak) when the whole run falls in peak hours, else (mixed).";
/** The estimate's time leaves out the waits for a full 5-hour or session window (run: pause until its reset). */
export const ESTIMATE_PAUSE_NOTE = "Time: plus up to 5 h per pause when a 5-hour or session window fills.";

function cmdProviders() {
  log("provider   env var            meter    endpoint                                  plans");
  for (const ad of Object.values(ADAPTERS)) {
    log(`${ad.id.padEnd(10)} ${ad.env.padEnd(18)} ${ad.meter.default.padEnd(8)} ${ad.meter.endpoint.padEnd(41)} ${ad.provider}: ${ad.plans.join(", ")}`);
  }
}

function cmdPlans(a) {
  const ad = adapterFor(a.provider);
  if (!ad) fail(`--provider ${Object.keys(ADAPTERS).join(" | ")}`);
  const site = loadSite(a);
  for (const p of plansFor(site, ad)) {
    const fee = planFee(site, p, ad);
    const onSite = [...new Set(site.entries.filter((e) => e.plan === p && e.billing === "subscription").map((e) => e.baseModelId))].sort();
    const models = (onSite.length ? onSite : ad.models || []).map((m) => apiModelOf(ad, m));
    const al = ad.planTable?.find((r) => r.plan === p);
    const alText = al?.allowanceText ? `  ·  allowance ${al.allowanceText}` : "";
    log(`${p}  ·  ${fee.currency === "CNY" ? `¥${fee.feeLocal} = ` : ""}$${f(fee.feeUsd)}/month${fee.firstMonthUsd != null ? ` ($${f(fee.firstMonthUsd)} first month)` : ""}${fee.notOnSite ? " (not on the site)" : ""}${alText}  ·  ${ad.apiModel ? "--model" : "models"}: ${models.join(", ")}`);
  }
  if (ad.defaultModel) log(`default --model ${ad.defaultModel}`);
  if (plansFor(site, ad).some((p) => /\((peak|mixed)\)$/.test(p))) log(ad.peakNote || PEAK_MIXED_NOTE);
}

async function cmdCheck(a) {
  const ctx = context(a, { needModel: !!a.model });
  const warn = [];
  log(`node ${process.versions.node}${Number(process.versions.node.split(".")[0]) < 20 ? "  (needs 20+)" : ""}`);
  log(`provider ${ctx.adapter.provider} · api ${ctx.api} ${ctx.baseUrl}`);
  log(`key $${ctx.adapter.env} ${ctx.key ? "set" : "not set"}`);
  if (!ctx.key) warn.push(`set ${ctx.adapter.env}`);
  if (ctx.model) log(`price ${ctx.siteModel}: ${ctx.price ? `$${ctx.price.input} / $${ctx.price.cachedInput} / $${ctx.price.output} per 1M (input / cached / output), ${ctx.price.source}${ctx.price.asOf ? `, as of ${ctx.price.asOf}` : ""}` : "none"}`);
  if (ctx.fee) log(`plan ${ctx.fee.plan} · ${ctx.fee.currency === "CNY" ? `¥${ctx.fee.feeLocal} at ${ctx.fee.cnyPerUsd} CNY/USD = ` : ""}$${f(ctx.fee.feeUsd)}/month · site ${ctx.ref ? `${f(ctx.ref.subsidy)}× (${ctx.ref.id})` : ctx.fee.notOnSite ? `not on the site (fee from ${ctx.fee.billingSource})` : `no ${ctx.siteModel} row`}`);
  else warn.push("pass --plan (see the plans command)");
  if (ctx.allowance) log(`allowance ${Object.entries(ctx.allowance.usd).map(([w, usd]) => `${w} $${usd}`).join(" · ")} (stated for ${ctx.model}, ${ctx.allowance.source}) · plan window ${defaultWindow(ctx)}`);
  log(`meter ${ctx.mode} · ${ctx.mode === "manual" ? ctx.adapter.meter.dashboard : ctx.adapter.meter.cli ? `${ctx.cliBin} ${ctx.adapter.meter.cli.args.join(" ")}` : ctx.meterUrl}`);
  if (ctx.mode === "auto" && (ctx.key || ctx.adapter.meter.cli)) {
    try {
      const r = await readAuto(ctx);
      log(`meter reading ${fmtReading(r)}`);
    } catch (err) {
      log(`meter reading failed: ${err.message}`);
      warn.push("meter unreadable: fix the error above or use --manual");
    }
  }
  log(`workload v${WORKLOAD_VERSION} ${workloadHash()}`);
  if (warn.length) {
    log("\nwarnings:");
    for (const w of warn) log(`  ${w}`);
    process.exitCode = 1;
  } else log("\nok");
}

// ---------------------------------------------------------------------------------------------
// smoke
// ---------------------------------------------------------------------------------------------

/** Raw usage field names of a response body: usage{} keys and their *_details{} keys; Ollama's counters. */
export function usageFieldNames(api, body) {
  if (api === "ollama") return Smoke.fieldNames(body).filter((k) => /_count$|_duration$/.test(k));
  const u = body?.usage;
  const out = Smoke.fieldNames(u);
  for (const k of out.slice()) if (u[k] && typeof u[k] === "object") for (const j of Smoke.fieldNames(u[k])) out.push(`${k}.${j}`);
  return out;
}

/** Reply text of a response body (OpenAI choices, Anthropic content blocks, Ollama message). */
export function replyOf(api, body) {
  if (api === "anthropic") return (Array.isArray(body?.content) ? body.content : []).filter((b) => b?.type === "text").map((b) => b.text).join("");
  if (api === "ollama") return String(body?.message?.content ?? "");
  const c = body?.choices?.[0]?.message?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "";
}

/** One typed meter reading for the smoke check; null when stdin ends. Never fatal. */
async function smokeManual(ctx, w, capacity) {
  const def = windowDef(ctx.adapter, w);
  for (let tries = 0; tries < 3; tries++) {
    process.stdout.write(redact(`\nopen ${ctx.adapter.meter.dashboard} and type the ${def.label} usage (${def.unit === "%" ? "37.5% or 62.5% left" : `${def.unit}, or N left`})\n${def.unit} used: `));
    const line = await nextLine();
    if (line == null) return null;
    try {
      const r = parseManual(line, { unit: def.unit, capacity });
      return { ok: true, unit: def.unit, label: def.label, used: r.used, q: r.q };
    } catch (err) {
      log(`  ${err.message}`);
    }
  }
  return { ok: false, unit: def.unit, label: def.label };
}

/**
 * One request of a one-line prompt (no system prompt, no tools) to the plan's endpoint, one meter
 * reading. Writes kits/api-plan/results/smoke-<provider>-<date>.json.
 */
async function cmdSmoke(a) {
  const ctx = context(a, { needModel: false });
  const ad = ctx.adapter;
  if (!ctx.model) fail("--model <model name as the provider's API takes it>, e.g. --model glm-5.3");
  const clean = Smoke.cleaner(redact);
  const S = Smoke.stepList();
  const fields = { usage: [], meter: [] };
  let toolVersion = null;

  const host = hostOf(ctx.baseUrl);
  S.add("endpoint", host ? "pass" : "fail", host ? `${ctx.api} API, ${typeof a["base-url"] === "string" ? "custom --base-url" : `${ctx.region || "default"} region`}` : "the API base URL is not a URL: fix --base-url");
  S.add("key", ctx.key ? "pass" : "fail", ctx.key ? `$${ad.env} set (not printed)` : `set ${ad.env}`);
  // setup steps (endpoint, key): on a failure nothing else runs, no reading is asked and no link is printed
  let setupFailed = !host || !ctx.key;

  let json = null;
  if (setupFailed) S.add("prompt", "skipped", `setup failed at ${host ? "key" : "endpoint"}`);
  else {
    const req = requestOf(ctx, ctx.key, { system: "", user: Smoke.SMOKE_PROMPT }, 256);
    if (ctx.api === "anthropic") delete req.body.system;
    else req.body.messages = req.body.messages.filter((m) => m.role !== "system");
    log(`smoke · ${ad.provider} · ${ctx.model} · one prompt: ${Smoke.SMOKE_PROMPT}`);
    const r = await httpJson(req.url, { method: "POST", headers: req.headers, body: req.body, timeoutMs: 120000 });
    if (r.status === 200 && r.json) {
      json = r.json;
      S.add("prompt", "pass", "HTTP 200");
    } else if (r.status === 401 || r.status === 403) S.add("prompt", "fail", `key rejected (HTTP ${r.status}): use the plan's own key in $${ad.env}`);
    else if (r.status == null) {
      // no answer from the host at all: a network or --base-url problem, fixed locally
      Object.assign(S.get("endpoint"), { status: "fail", reason: `no response from ${host} (${r.error}): check the network, --region or --base-url` });
      S.add("prompt", "skipped", "setup failed at endpoint");
      setupFailed = true;
    } else S.add("prompt", "fail", `HTTP ${r.status}${r.status === 200 ? ", body is not JSON" : ""}`);
  }

  checks: {
    if (setupFailed) break checks;
    if (json) {
      const u = usageFrom(ctx.api, json);
      fields.usage = usageFieldNames(ctx.api, json);
      if (!u) S.add("usage", "fail", "the response has no usage field");
      else {
        const found = ["uncached", "cached", "cacheWrite", "output", "reasoning"].filter((k) => u[k] > 0);
        S.add("usage", u.output > 0 && u.uncached + u.cached + u.cacheWrite > 0 ? "pass" : "fail", `parsed: ${found.join(", ") || "nothing"}`);
      }
      const want = ctx.expectModel || ctx.model;
      const got = typeof json.model === "string" ? json.model : null;
      const same = got && got.toLowerCase() === want.toLowerCase();
      if (!got) S.add("model", "skipped", "the response names no model");
      else S.add("model", same ? "pass" : "fail", same ? `${got} as requested` : `requested ${want}, response says ${got}: pass --expect-model if it is an alias`);
    } else for (const id of ["usage", "model"]) S.add(id, "skipped", "the prompt did not run");


    const capacity = a.capacity != null ? numOpt(a, "capacity", null) : null;
    let autoOk = false;
    let first = null; // { pct (native units used), resetsAt, mode, q? }
    let firstWindow = null;
    if (ctx.mode === "auto") {
      if (ad.meter.cli) {
        const vr = spawnSync(ctx.cliBin, ["--version"], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
        if (vr.status === 0 && vr.stdout.trim()) toolVersion = `${ad.meter.cli.bin} ${vr.stdout.trim().split("\n")[0]}`;
      }
      if (!ctx.key && !ad.meter.cli) {
        S.add("meter-auto", "skipped", "no key");
        S.add("meter-fields", "skipped", "no key");
      } else {
        try {
          const r = await readAuto(ctx);
          const ws = Object.keys(r.windows);
          autoOk = ws.length > 0;
          if (autoOk) {
            firstWindow = choosePrimary(ad, r, typeof a.window === "string" && ws.includes(a.window) ? a.window : ws.includes(defaultWindow(ctx)) ? defaultWindow(ctx) : null);
            const x = r.windows[firstWindow];
            first = { pct: x.used, resetsAt: x.resetsAt ?? null, mode: "auto" };
          }
          fields.meter = r.fields || [];
          const units = [...new Set(Object.values(r.windows).map((x) => x.unit))];
          S.add("meter-auto", autoOk ? "pass" : "fail", autoOk ? `automatic: parsed ${ws.join(", ")} (unit ${units.join(", ")})` : "automatic: no windows in the response");
          S.add("meter-fields", fields.meter.length ? "pass" : "fail", fields.meter.length ? "response field names recorded" : "no field names");
        } catch (err) {
          S.add("meter-auto", "fail", `automatic: ${err.message}`);
          S.add("meter-fields", "skipped", "no response");
        }
      }
    } else {
      S.add("meter-auto", "skipped", ad.meter.modes.includes("auto") ? "--manual" : "no automatic meter");
      S.add("meter-fields", "skipped", "no automatic meter read");
    }
    if (autoOk) S.add("meter-manual", "skipped", "the automatic reading worked");
    // typed readings only on a manual meter or with --manual, never as a silent fallback
    else if (ctx.mode === "auto") S.add("meter-manual", "skipped", "the automatic meter failed: fix the meter-auto error, or rerun smoke with --manual to type the readings");
    else {
      const w = typeof a.window === "string" ? a.window : defaultWindow(ctx);
      const m = await smokeManual(ctx, w, capacity);
      if (!m) S.add("meter-manual", "skipped", "no reading typed");
      else S.add("meter-manual", m.ok ? "pass" : "fail", m.ok ? `manual: ${m.label} reading parsed (unit ${m.unit})` : `manual: three readings did not parse (unit ${m.unit})`);
      if (m?.ok && m.used >= 0) {
        firstWindow = w;
        first = { pct: m.used, resetsAt: null, mode: "manual", q: m.q };
      }
    }

    // second call: the first exchange resent as context, no tools
    let json2 = null;
    if (json) {
      const reply = replyOf(ctx.api, json);
      const req = requestOf(ctx, ctx.key, { system: "", user: Smoke.SMOKE_PROMPT }, 256);
      if (ctx.api === "anthropic") delete req.body.system;
      req.body.messages = [{ role: "user", content: Smoke.SMOKE_PROMPT }, { role: "assistant", content: reply || "ok" }, { role: "user", content: Smoke.FOLLOW_UP_PROMPT }];
      log(`smoke · second call with the first exchange as context: ${Smoke.FOLLOW_UP_PROMPT}`);
      const r = await httpJson(req.url, { method: "POST", headers: req.headers, body: req.body, timeoutMs: 120000 });
      if (r.status === 200 && r.json) json2 = r.json;
      const u1 = usageFrom(ctx.api, json);
      const u2 = json2 ? usageFrom(ctx.api, json2) : null;
      const inTok = (u) => u.uncached + u.cached + u.cacheWrite;
      if (!json2) S.add("turn-usage", "fail", r.status == null ? `second call: no response (${r.error})` : `second call: HTTP ${r.status}`);
      else if (!u1 || !u2) S.add("turn-usage", "fail", "a call of the two has no usage field");
      else if (!(inTok(u2) > inTok(u1))) S.add("turn-usage", "fail", "call 2's input is not larger than call 1's: the first exchange was not counted as context");
      else S.add("turn-usage", "pass", "usage parsed on both calls; call 2's input holds call 1 as context");
      if (json2) fields.usage = [...fields.usage, ...usageFieldNames(ctx.api, json2)];
      const cachedField = json2 && (ctx.api === "anthropic" ? json2.usage?.cache_read_input_tokens != null : ctx.api === "openai" ? json2.usage?.prompt_tokens_details?.cached_tokens != null || json2.usage?.cached_tokens != null || json2.usage?.prompt_cache_hit_tokens != null : false);
      if (!u2) S.add("cached", "skipped", "no usage on call 2");
      else if (u2.cached > 0) S.add("cached", "pass", "call 2 reports cached input tokens");
      else if (cachedField) S.add("cached", "skipped", "call 2 reports 0 cached tokens: the context is under the provider's cache minimum");
      else S.add("cached", "skipped", "the response has no cached-token field");
    } else for (const id of ["turn-usage", "cached"]) S.add(id, "skipped", "the prompt did not run");

    // second meter reading, after the second call
    if (!first) S.add("meter-moved", "skipped", "no first reading");
    else if (!json) S.add("meter-moved", "skipped", "the prompt did not run");
    else {
      let second = null;
      let err = null;
      if (first.mode === "auto") {
        try {
          const x = (await readAuto(ctx)).windows[firstWindow];
          if (x) second = { pct: x.used, resetsAt: x.resetsAt ?? null };
          else err = `the second reading has no ${firstWindow} window`;
        } catch (e) {
          err = `second automatic reading: ${e.message}`;
        }
      } else {
        const m = await smokeManual(ctx, firstWindow, capacity);
        if (m?.ok && m.used >= 0) second = { pct: m.used, resetsAt: null, q: m.q };
      }
      if (err) S.add("meter-moved", "fail", err);
      else {
        const q = Math.max(first.q ?? 0, second?.q ?? 0);
        const mv = Smoke.meterMoved(first, second, { coarse: first.mode === "manual" ? !(q > 0 && q < 1) : null });
        S.add("meter-moved", mv.status, mv.reason);
      }
    }
  }
  if (lineReader) lineReader.close();
  if (setupFailed) {
    const why = `setup failed at ${S.steps.find((s) => s.status === "fail").id}`;
    for (const id of ["usage", "model", "meter-auto", "meter-fields", "meter-manual", "turn-usage", "cached", "meter-moved"]) if (!S.get(id)) S.add(id, "skipped", why);
  }

  const report = Smoke.buildReport({ kit: "api-plan", kitDir: KIT_DIR, kitVersion: KIT_VERSION, adapter: ad.id, toolVersion, plan: typeof a.plan === "string" ? a.plan : null, model: ctx.model, steps: S.steps, fields, critical: ["endpoint", "key", "prompt"], clean, secrets: [...SECRETS], siteData: ctx.siteData });
  const file = Smoke.writeReport(RESULTS_DIR, report);
  Smoke.printReport(report, file, log, { setup: ["endpoint", "key"] });
  if (report.result === "fails") process.exitCode = 1;
  return report;
}

let interrupted = 0;

async function cmdRun(a) {
  const ctx = context(a);
  const ad = ctx.adapter;
  const arm = a.arm == null ? null : String(a.arm).toLowerCase();
  if (arm != null && !API_ARMS.includes(arm)) fail(`--arm ${API_ARMS.join(" | ")}`);
  if (arm === "write" && ctx.api !== "anthropic") fail("--arm write needs the Anthropic API (--api anthropic): OpenAI-style APIs do not bill cache writes");
  if (arm && ctx.mode === "manual") fail(`--arm ${arm} needs an automatic meter: ${ad.provider} is read by hand`);
  ctx.effortParam = !a["no-effort"];
  if (a.tag != null && (typeof a.tag !== "string" || !/^[\w.-]+$/.test(a.tag))) fail("--tag: letters, digits, . _ - only");
  const tagPaths = (t) => [path.join(RUNS_DIR, t), path.join(RESULTS_DIR, `${t}.json`)];
  // without --tag: the provider, plan and arm's first free tag (glm-coding-lite-118-mixed-run1, …-cache1, …)
  const tag = a.tag || freeTag(tagBase(ad.id, ctx.fee?.plan, arm ?? "run"), tagPaths);
  const resultFile = path.join(RESULTS_DIR, `${tag}.json`);
  const maxTokens = numOpt(a, "max-tokens", arm ? ARM_MAX_TOKENS[arm] : 4000);
  const promptOf = (n) => (arm ? armPromptAt(arm, n, tag) : promptAt(n, tag));
  const idleMin = numOpt(a, "idle-min", ctx.mode === "manual" ? 2 : 3);
  const settleMin = numOpt(a, "settle-min", ctx.mode === "manual" ? 5 : 2);
  for (const old of ["target", "usd-target"]) if (a[old] != null) fail(`--${old} is gone: the run stops at --precision (default 0.1) or --max-pct points of the plan's window (default 2.5% of a month of the plan's allowance: ${capFor({ window: "weekly" })} on a weekly window, ${capFor({ window: "monthly" })} on a whole-% monthly one, ${capFor({ window: "monthly", decimalKnown: true })} on a decimal monthly one)`);
  const precision = numOpt(a, "precision", DEFAULT_PRECISION);
  if (!(precision > 0 && precision < 1)) fail("--precision: a fraction between 0 and 1, e.g. 0.1");
  // cap: --max-pct, else 2.5% of a month of the plan's allowance in points of the plan window
  // (kits/lib/stop.mjs capFor): weekly 10, monthly 4 on a whole-percent meter and 2.5 on a decimal one
  const maxOpt = a["max-pct"] != null ? numOpt(a, "max-pct", null) : null;
  if (maxOpt != null && !(maxOpt > 0)) fail("--max-pct: a number above 0");
  let maxPct = maxOpt;
  // token-weight arms: a fixed budget, cap only: 8 points of an automatic 5-hour or session window
  // with a plan-window guard of 0.625% of a month, else that share of the plan window (fit.mjs armBudget)
  const set = typeof a.set === "string" ? a.set : new Date().toISOString().slice(0, 10);
  if (!/^[\w.-]+$/.test(set)) fail("--set: letters, digits, . _ - only");
  const ceilingPct = numOpt(a, "ceiling-pct", DEFAULT_CEILING_PCT);
  const maxCalls = numOpt(a, "max-calls", 3000);
  const pollEvery = Math.max(1, Math.round(numOpt(a, "poll-every", 1)));
  // manual readings: --every, else after every call unless the first typed reading shows decimals
  const everyOpt = a.every != null ? Math.max(1, Math.round(numOpt(a, "every", 1))) : null;
  // a precision stop waits for one full cycle of the workload's prompt profiles (the arms repeat one shape)
  const cycleLength = arm ? API_ARM_CYCLE[arm] ?? 1 : WORKLOAD_CYCLE;
  // a weight arm's plan-window budget as the stop line states it (kits/lib/stop.mjs armPlanPoints)
  const planArmText = (w, finer) => {
    const t = (x) => (x == null ? (finer ? "the first tick" : `+${ARM_POINTS_WHOLE} pp`) : `+${x} pp`);
    const wh = armPlanPoints({ window: w });
    const dc = armPlanPoints({ window: w, decimal: true });
    return wh === dc ? t(wh) : `${t(wh)} (${t(dc)} on a decimal meter)`;
  };
  // b: the run's armBudget once the start reading is in; before it (dry run) the window's defaults
  const stopLine = (w, finer = null, b = null) =>
    !arm
      ? `${precisionText(precision, "meter", cycleLength, "call")}, or ${b ? `+${b.maxPct} pp` : capText(maxOpt, w)} of ${w}, ${CAP_SLACK_TEXT} · ceiling ${ceilingPct}%`
      : finer
        ? `+${b ? b.maxPct : maxOpt ?? ARM_POINTS_5H} pp of ${finer}, ${CAP_SLACK_TEXT}, or ${b ? `+${b.guardPct} pp` : planArmText(w, true)} of ${w}, cap only · ceiling ${ceilingPct}%`
        : `${b ? `+${b.maxPct} pp` : maxOpt != null ? `+${maxOpt} pp` : planArmText(w, false)} of ${w}, ${CAP_SLACK_TEXT}, cap only · ceiling ${ceilingPct}%`;
  const callTimeoutMs = numOpt(a, "call-timeout-s", 300) * 1000;
  const capacityOpt = a.capacity != null ? numOpt(a, "capacity", null) : null;
  const dry = !!a["dry-run"];
  const runDir = path.join(RUNS_DIR, tag);

  const prompt0 = promptOf(0);
  if (dry) {
    const req = requestOf(ctx, `$${ad.env}`, prompt0, maxTokens, { effort: ctx.effortParam });
    log(`dry run · ${ad.provider} · tag ${tag} · model ${ctx.model} · meter ${ctx.mode}${arm ? ` · arm ${arm}` : ""}`);
    log(`price     ${ctx.siteModel} $${ctx.price.input} / $${ctx.price.cachedInput} / $${ctx.price.output} per 1M (input / cached / output) · ${ctx.price.source}`);
    if (ctx.fee) log(`plan      ${ctx.fee.plan} · $${f(ctx.fee.feeUsd)}/month${ctx.fee.currency === "CNY" ? ` (¥${ctx.fee.feeLocal})` : ""} · site ${ctx.ref ? `${f(ctx.ref.subsidy)}×` : "none"}`);
    log(`key       $${ad.env} ${ctx.key ? "set" : "not set"}`);
    log(`request   POST ${req.url}`);
    for (const [k, v] of Object.entries(req.headers)) log(`  ${k}: ${v}`);
    log(`  body: ${JSON.stringify({ ...req.body, system: "…", messages: "…" })}`);
    log(`meter     ${ctx.mode === "manual" ? `typed from ${ad.meter.dashboard}` : ad.meter.cli ? `${ctx.cliBin} ${ad.meter.cli.args.join(" ")}` : `GET ${ctx.meterUrl}`}`);
    const w = typeof a.window === "string" ? a.window : defaultWindow(ctx);
    const per = expectedUsdPerPp(ctx, w);
    // the meter is not read in a dry run: a weight arm stops on the adapter's finer window when it lists one
    const finer = arm && ctx.mode === "auto" ? Object.keys(ad.meter.windows).find((x) => x !== w && !windowDef(ad, x).monthFactor) ?? null : null;
    const ratio = finer ? windowRatio({ adapter: ad, plan: ctx.fee?.plan, model: ctx.model, primary: w, finer, results: fitResults(ad.id, ctx.fee?.plan) }) : null;
    // the meter is not read either: the whole-% budget, the larger where whole and decimal differ
    const decimalDry = windowDef(ad, w).unit != null && windowDef(ad, w).unit !== "%";
    const b = arm ? armBudget({ finer, window: w, decimal: decimalDry, ratio: ratio?.ratio ?? null, maxOpt }) : null;
    const planPts = arm ? (b.planPp ?? b.guardPct) : capFor({ option: maxOpt, window: w, decimalKnown: decimalDry });
    log(`stop      ${stopLine(w, finer, ratio ? b : null)}${per ? ` · +${f(planPts)} pp of ${w} ≈ $${f(per * planPts)} of API usage` : ""} · max ${maxCalls} calls`);
    if (finer) log(`window    +${b.maxPct} pp of ${finer} ≈ ${ratio ? `+${f(b.planPp)} pp of ${w} (${ratio.source})` : `at most +${b.guardPct} pp of ${w} (ratio unknown)`}`);
    log(`pacing    ${ctx.mode === "manual" ? (everyOpt != null && everyOpt > 1 ? `manual reading every ${everyOpt} calls` : `manual reading after every call${everyOpt == null ? "; every 5 calls when the first reading shows decimals" : ""}`) : pollEvery > 1 ? `meter read every ${pollEvery} calls` : "meter read after every call"}`);
    if (arm) log(`workload  arms v${ARM_WORKLOAD_VERSION} ${armWorkloadHash()} · ${arm} · ~${Math.round((prompt0.system.length + prompt0.user.length) / 4)} input tokens · max_tokens ${maxTokens}${prompt0.effort && ctx.effortParam ? ` · effort ${prompt0.effort}` : ""}`);
    else log(`workload  v${WORKLOAD_VERSION} ${workloadHash()} · shared, shared, unique · ~${approxTokens().shared} / ~${approxTokens().unique} input tokens · max_tokens ${maxTokens}`);
    log(`tag       ${tagLine(tag, tagPaths, !!a.overwrite)}`);
    log(`run dir   ${runDir}`);
    log(`result    ${resultFile}`);
    log("\nNo calls made.");
    return;
  }

  claimTag({ tag, pathsOf: tagPaths, overwrite: !!a.overwrite, fail, log });
  if (!ctx.key) fail(`set ${ad.env} to the plan's API key`);
  if (!ctx.fee) fail(`--plan <name>; run: node kits/api-plan/scripts/api-plan.mjs plans --provider ${ad.id}`);
  fs.mkdirSync(runDir, { recursive: true });

  const run = {
    schema: RUN_SCHEMA,
    kitVersion: KIT_VERSION,
    tag,
    adapter: ad.id,
    provider: ad.provider,
    region: ctx.region,
    api: ctx.api,
    apiHost: hostOf(ctx.baseUrl),
    meterEndpoint: ctx.mode === "manual" ? "manual" : ad.meter.endpoint,
    mode: ctx.mode,
    model: ctx.model,
    expectModel: ctx.expectModel,
    siteModel: ctx.siteModel,
    price: ctx.price,
    fee: ctx.fee,
    siteRef: ctx.ref,
    siteData: ctx.siteData,
    allowance: ctx.allowance,
    workload: arm ? { version: `arms-${ARM_WORKLOAD_VERSION}`, hash: armWorkloadHash() } : { version: WORKLOAD_VERSION, hash: workloadHash() },
    arm,
    ...(arm ? { set } : {}),
    effortParam: arm ? ctx.effortParam : null,
    maxTokens,
    primary: null,
    stopRule: null,
    ceilingPct,
    startedAt: nowIso(),
    endedAt: null,
    stopReason: null,
    calls: [],
    readings: [],
    idle: [],
    pauses: [],
  };
  const save = () => fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(run, null, 2) + "\n");
  save();
  log(`run ${tag} · ${ad.provider} · ${ctx.model} · plan ${ctx.fee.plan} · meter ${ctx.mode}`);
  log(`run file ${path.join(runDir, "run.json")}`);
  log(`result   ${resultFile}`);

  process.on("SIGINT", () => {
    interrupted++;
    if (interrupted === 1) log("\nstopping after the current call; Ctrl-C again to quit now");
    else process.exit(130);
  });

  let lastPollMs = 0;
  let primary = typeof a.window === "string" ? a.window : null;
  const read = async (phase, label = phase) => {
    let r;
    if (ctx.mode === "manual") {
      const w = primary || ad.meter.primary;
      r = await readManual(ctx, w, label, capacityOpt);
    } else {
      // API_PLAN_MIN_POLL_SEC (tests) overrides the provider's meter rate limit
      const minPoll = process.env.API_PLAN_MIN_POLL_SEC != null ? Number(process.env.API_PLAN_MIN_POLL_SEC) : ad.meter.minPollSec || 0;
      const wait = minPoll * 1000 - (Date.now() - lastPollMs);
      if (wait > 0) await sleep(wait);
      try {
        r = await readAuto(ctx);
      } catch (err) {
        run.stopReason = `meter error: ${redact(err.message)}`;
        save();
        fail(err.message);
      }
      lastPollMs = Date.now();
      if (capacityOpt) for (const x of Object.values(r.windows)) if (!x.capacity) x.capacity = capacityOpt;
    }
    const rec = { ts: Date.now(), phase, afterCall: run.calls.length, windows: r.windows, ...(r.resolution ? { resolution: r.resolution } : {}) };
    run.readings.push(rec);
    save();
    return rec;
  };
  const idle = async (phase, minutes) => {
    const from = run.readings.length;
    await read(`${phase}-0`);
    log(`idle check (${phase}): ${minutes} min with no calls`);
    await sleep(minutes * 60000);
    await read(`${phase}-1`);
    run.idle.push({ phase, from, to: run.readings.length - 1 });
    save();
  };

  // before
  if (ctx.mode === "auto") {
    const first = await read("first");
    run.readings.pop();
    primary = choosePrimary(ad, first, primary || (first.windows[defaultWindow(ctx)] ? defaultWindow(ctx) : null));
    log(`meter ${fmtReading(first)}`);
  } else primary ||= defaultWindow(ctx);
  run.primary = primary;
  await idle("before", idleMin);
  const startIdx = run.readings.length - 1;
  const start = run.readings[startIdx];
  const startX = start.windows[primary];
  const cap = startX?.capacity || null;
  const per = expectedUsdPerPp(ctx, primary);
  const q0 = start.resolution?.[primary] ?? null;
  const q0Pts = q0 == null ? null : startX?.unit === "%" ? q0 : cap ? (100 * q0) / cap : null;
  const decimalKnown = q0Pts != null && q0Pts < 1;
  // token-weight arms: the automatic 5-hour or session window when the meter reads one (fit.mjs armBudget)
  const finer = arm && ctx.mode === "auto" ? finerWindow(ad, start.windows, primary) : null;
  const ratio = finer ? windowRatio({ adapter: ad, plan: ctx.fee?.plan, model: ctx.model, primary, finer, windows: start.windows, results: fitResults(ad.id, ctx.fee?.plan) }) : null;
  const sw = finer || primary;
  let guardPct = null;
  const capNow = () => {
    const vals = run.readings.slice(startIdx).map((r) => pctOf(r.windows?.[primary])).filter((x) => x != null);
    const decimal = decimalKnown || !wholePercent(vals);
    if (arm) {
      const b = armBudget({ finer, window: primary, decimal, ratio: ratio?.ratio ?? null, maxOpt });
      guardPct = b.guardPct;
      return b.maxPct;
    }
    return capFor({ option: maxOpt, window: primary, values: vals, decimalKnown });
  };
  maxPct = capNow();
  const planBudget = guardPct ?? maxPct;
  const maxUsd = a["max-usd"] != null ? numOpt(a, "max-usd", null) : per ? 3 * per * planBudget : Infinity;
  const startPct = pctOf(startX);
  if (startPct != null && startPct + planBudget > ceilingPct) fail(`${primary} at ${f(startPct, 1)}%: +${planBudget} pp would pass ${ceilingPct}%; run after the reset`);
  if (finer) {
    // the run pauses at 95% of a window without a month factor: start where the arm's points fit below it
    const s = pctOf(start.windows[finer]);
    const most = 95 - maxPct - CAP_SLACK_PP;
    if (s != null && s > most) fail(`${finer} at ${f(s, 1)}%: start a weight arm at ${f(most, 0)}% or less; run after the ${finer} reset`);
  }
  const fine = Object.keys(start.windows).filter((w) => w !== sw && (w === primary || !windowDef(ad, w).monthFactor));
  run.stopRule = ruleRecord({ precision, maxPct, window: sw, fineWindow: fine.length ? fine.join(",") : null, cycleLength, capOnly: !!arm, extra: finer ? { planWindow: primary, guardPct, planUsedPp: 0, windowRatio: ratio?.ratio ?? null, windowRatioSource: ratio?.source ?? null } : {} });
  // the start reading's shown step, in points of the window
  const q = start.resolution?.[primary] ?? null;
  const qPts = q == null ? null : startX?.unit === "%" ? q : cap ? (100 * q) / cap : null;
  const every = ctx.mode === "manual" ? manualEvery({ every: everyOpt, resolution: qPts, fine: 5 }) : pollEvery;
  run.every = every;
  save();
  log(`stop ${stopLine(primary, finer, { maxPct, guardPct })}${cap ? "" : ` (${primary} reports no window size: no cap)`}${Number.isFinite(maxUsd) ? ` · max $${f(maxUsd)}` : ""}`);
  if (finer) log(`window +${maxPct} pp of ${finer} ≈ ${ratio ? `+${f(Math.min(guardPct, ratio.ratio * maxPct))} pp of ${primary} (${ratio.source})` : `at most +${guardPct} pp of ${primary}`}`);
  log(`pacing ${ctx.mode === "manual" ? "manual " : ""}reading ${every === 1 ? "after every call" : `every ${every} calls`}`);
  const stopNow = () => {
    maxPct = capNow();
    const r = apiStop({ run, primary, fromIdx: startIdx, precision, maxPct, cycleLength, capOnly: !!arm, stopWindow: finer, guardPct });
    updateRule(run.stopRule, r);
    if (finer) Object.assign(run.stopRule, { guardPct, planUsedPp: r.planUsedPp, usedMonthSharePct: monthSharePct(r.planUsedPp, primary) });
    return r;
  };
  let rule = { stop: false, usedPp: 0, halfWidth: null, steps: 0, window: sw };
  const swX = start.windows[sw];
  const swCap = swX?.capacity || null;

  let usd = 0;
  let fails = 0;
  let n = 0;
  const loopStart = Date.now();
  let last = start;
  while (!interrupted) {
    const p = promptOf(n);
    const r = await callOnce(ctx, p, maxTokens, callTimeoutMs);
    const rec = { n, id: p.id, profile: p.profile, t0: r.t0, t1: r.t1, ok: r.ok, status: r.status, usage: r.usage, responseModel: r.responseModel, usd: 0, parts: null };
    if (r.ok && r.usage) {
      const pr = priceUsage(r.usage, ctx.price);
      rec.usd = pr.usd;
      rec.parts = pr.parts;
    }
    if (!r.ok) rec.error = r.error;
    run.calls.push(rec);
    usd += rec.usd;
    n++;
    save();
    const u = r.usage;
    const callLine = `${hhmm(Date.now())} ${p.id} ${p.profile.padEnd(6)} ${String(r.status).padEnd(3)} in ${u ? u.uncached + u.cached + u.cacheWrite : "—"} (cached ${u ? u.cached : "—"}) out ${u ? u.output : "—"}  $${f(rec.usd, 4)}  Σ$${f(usd, 3)}`;
    if (n % every === 0) {
      if (ctx.mode === "manual") log(callLine);
      last = await read("run", `reading after call ${n}`);
      // a new reading: refit
      rule = stopNow();
      save();
    }
    // progress on the stop window (the plan window, or a weight arm's 5-hour or session window)
    const x = last.windows[sw];
    const moved = x && swX ? x.used - swX.used : 0;
    const movedPp = swCap ? (100 * moved) / swCap : moved;
    const mins = (Date.now() - loopStart) / 60000;
    const eta = rule.usedPp > 0 && !rule.stop ? ((maxPct - rule.usedPp) / rule.usedPp) * mins : null;
    const others = ctx.mode === "auto" ? Object.entries(last.windows).filter(([w]) => w !== sw).map(([w, y]) => `${w} ${f(pctOf(y) ?? y.used, 1)}${pctOf(y) != null ? "%" : ""}${w === primary && guardPct != null && rule.planUsedPp != null ? ` +${f(rule.planUsedPp, 2)}/${guardPct}` : ""}`).join("  ") : "";
    const hw = rule.halfWidth == null ? "no interval yet" : `±${f(100 * rule.halfWidth, 1)}%`;
    log(`${ctx.mode === "manual" && n % every === 0 ? " " : callLine}  ${sw} ${f(pctOf(x) ?? x?.used, 2)}${swCap ? "%" : ""} +${f(movedPp, 2)}/${maxPct}  ${hw} (${rule.steps} steps, ${rule.window})  ${others}${eta != null && eta > 0 ? `  cap in ~${Math.round(eta)} min` : ""}`);
    if (!r.ok) {
      fails++;
      log(`  failed: ${r.error || r.status}`);
      if (n === 1) {
        run.stopReason = "first call failed";
        break;
      }
    } else fails = 0;
    if (fails >= 3) {
      run.stopReason = "3 failed calls in a row";
      break;
    }
    if (interrupted) break;
    if (rule.stop) {
      run.stopReason = rule.reason;
      break;
    }
    if (usd >= maxUsd) {
      run.stopReason = `ceiling: max-usd ${f(maxUsd)}`;
      break;
    }
    if (n >= maxCalls) {
      run.stopReason = `ceiling: max-calls ${maxCalls}`;
      break;
    }
    {
      const over = Object.entries(last.windows).find(([w, y]) => windowDef(ad, w).monthFactor && pctOf(y) != null && pctOf(y) >= ceilingPct);
      if (over) {
        run.stopReason = `ceiling: ${over[0]} at ${f(pctOf(over[1]), 1)}%`;
        break;
      }
      const short = Object.entries(last.windows).find(([w, y]) => !windowDef(ad, w).monthFactor && pctOf(y) != null && pctOf(y) >= 95);
      if (short) {
        const until = (short[1].resetsAt ? short[1].resetsAt * 1000 : Date.now() + 1800000) + 60000;
        log(`${short[0]} at ${f(pctOf(short[1]), 1)}%: paused until ${hhmm(until)}`);
        run.pauses.push({ from: nowIso(), until: new Date(until).toISOString(), window: short[0] });
        save();
        while (Date.now() < until && !interrupted) await sleep(Math.min(60000, until - Date.now()));
        last = await read("run", "reading after the pause");
        rule = stopNow();
        save();
      }
    }
  }
  if (interrupted) run.stopReason = "interrupted";
  log(`\nstopped: ${run.stopReason}`);
  if (!arm && !run.stopRule.reached && run.calls.length) log(`low precision: ${lowPrecisionReason({ precision, ...run.stopRule }).short}`);
  if (interrupted < 2) {
    if (ctx.mode === "manual") log(`waiting ${settleMin} min for the dashboard to update`);
    await sleep(settleMin * 60000);
    await idle("after", idleMin);
  }
  run.endedAt = nowIso();
  save();
  if (lineReader) lineReader.close();
  analyseAndWrite({ run: tag });
  log(`run ${tag} · result ${resultFile}`);
}

function analyseAndWrite(a) {
  if (typeof a.run !== "string") fail("analyse --run <tag>");
  const p = path.join(RUNS_DIR, a.run, "run.json");
  if (!fs.existsSync(p)) fail(`${p} not found`);
  const run = JSON.parse(fs.readFileSync(p, "utf8"));
  const res = analyseRun(run);
  res.generatedAt = nowIso();
  // the run priced at the site data loaded when it started (run.json price, fee, siteRef)
  res.siteData = run.siteData ?? null;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const out = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `${run.tag}.json`);
  fs.writeFileSync(out, redact(JSON.stringify(res, null, 2)) + "\n");
  printSummary(res);
  log(`\nwrote ${out}`);
  return res;
}

function printSummary(r) {
  log(`\n${r.tag} · ${r.provider} · ${r.model} · ${r.plan ?? "no plan"} · verdict ${r.verdict}`);
  log(`calls ${r.run.okCalls}/${r.run.calls} · ${f(r.run.minutes, 0)} min · stopped: ${r.run.stopReason}`);
  log(`tokens input ${r.tokens.input} (cached ${r.tokens.cachedInput}, cache write ${r.tokens.cacheWrite}) · output ${r.tokens.output} (reasoning ${r.tokens.reasoning}) · cache share ${r.cacheShare == null ? "—" : `${f(100 * r.cacheShare, 1)}%`}`);
  log(`API $${f(r.usd.total, 4)} at ${r.prices.input} / ${r.prices.cachedInput} / ${r.prices.output} per 1M (${r.prices.source})`);
  for (const [w, x] of Object.entries(r.windows)) {
    if (!x.usable) {
      log(`${w.padEnd(14)} ${x.first ?? "—"} → ${x.last ?? "—"} · ${x.reason}`);
      continue;
    }
    const u = x.usdPerUnit;
    const ci = u.ci95 ? `${f(u.ci95[0], 6)}–${f(u.ci95[1], 6)}` : "—";
    log(`${w.padEnd(14)} ${f(x.first, 4)} → ${f(x.last, 4)} ${x.unit} · $${f(u.est, 6)} per ${x.unit === "%" ? "pp" : x.unit} (95% fit precision for this workload ${ci})${x.poolUsd ? ` · window $${f(x.poolUsd.est)}` : ""}${x.monthlyApiUsd ? ` · month $${f(x.monthlyApiUsd.est)}` : ""}`);
  }
  if (r.cycles?.usable) {
    const c = r.cycles;
    const u = c.usdPerPp;
    log(`whole cycles ${c.cycles} × ${c.cycleLength} calls · ${c.window} ${f(c.from.pct, 4)} → ${f(c.to.pct, 4)} · $${f(u.est, 6)} per point (95% fit precision for this workload, with between-cycle spread ${u.ci95 ? `${f(u.ci95[0], 6)}–${f(u.ci95[1], 6)}` : "—"})`);
  } else if (r.cycles) log(`whole cycles: ${r.cycles.reason}`);
  if (r.allowance?.listPerDashboardUsd) {
    const al = r.allowance;
    const ci = (c, d = 2) => (c ? `${f(c[0], d)}–${f(c[1], d)}` : "—");
    log(`dashboard $ → list-price $ ${f(al.listPerDashboardUsd.est, 3)} per dashboard $ (95% ${ci(al.listPerDashboardUsd.ci95, 3)}) on ${al.ratioWindow} · ${al.differs ? `differs by more than ±${Math.round(100 * al.tolerance)}%` : `within ±${Math.round(100 * al.tolerance)}%`}`);
    for (const [w, x] of Object.entries(al.windows)) log(`allowance ${w.padEnd(8)} $${f(x.dashboardUsd)} dashboard = $${f(x.listUsd.est)} list price (95% ${ci(x.listUsd.ci95)}, ${x.source})`);
  }
  if (r.subsidy) {
    const s = r.subsidy;
    const ci = (c) => (c ? `${f(c[0])}–${f(c[1])}` : "—");
    log(`monthly API value $${f(s.monthlyApiUsd.est)} (95% fit precision for this workload ${ci(s.monthlyApiUsd.ci95)}) from ${s.window}${s.multiple ? ` · subsidy ${f(s.multiple.est)}× (95% fit precision for this workload ${ci(s.multiple.ci95)}) on $${f(r.fee.feeUsd)}${r.fee.currency === "CNY" ? ` (¥${r.fee.feeLocal})` : ""}` : ""}`);
    if (s.site) log(`site ${f(s.site.value)}× · measured ÷ site ${f(s.site.ratio, 3)}`);
  }
  for (const fl of r.flags) log(`${fl.severity.padEnd(7)} ${fl.code}: ${fl.detail}`);
}

/** weights --pool: pool weight result files (one or more sets each, any contributors). */
function cmdPool(a) {
  const files = String(a.pool).split(",").map((x) => x.trim()).filter(Boolean);
  const results = files.map((f) => {
    const p = path.resolve(f);
    if (!fs.existsSync(p)) fail(`${p} not found`);
    const r = JSON.parse(fs.readFileSync(p, "utf8"));
    if (r.schema !== WT.WEIGHTS_SCHEMA) fail(`${p}: not a weights result (${r.schema ?? "no schema"})`);
    return { ...r, plan: `${r.adapter}|${r.plan ?? ""}`, file: path.basename(p) };
  });
  let out;
  try {
    out = WT.poolWeightResults(results, { kitVersion: KIT_VERSION });
  } catch (err) {
    fail(err.message.replace(/\|/g, " "));
  }
  out.generatedAt = nowIso();
  out.siteData = mergeSiteData(results.map((r) => r.siteData));
  const slug = (s) => String(s || "no-plan").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `weights-${slug(out.plan ?? out.adapter)}-${slug(out.model)}-pooled.json`);
  fs.writeFileSync(file, redact(JSON.stringify(out, null, 2)) + "\n");
  for (const s of out.setsIn) log(`set ${String(s.set).padEnd(14)} ${s.file ?? ""}`);
  printPooledWeights(out);
  log(`\nwrote ${file}`);
  return out;
}

function printPooledWeights(out) {
  for (const [w, x] of Object.entries(out.pooled.windows)) {
    if (!x.usable) {
      log(`\npooled ${w}: ${x.reason}`);
      continue;
    }
    log(`\npooled ${w} · ${x.sets} set${x.sets === 1 ? " (single_set)" : "s"} · $${f(x.scale.usdPerUnit, 6)} per ${x.unit ?? "unit"} at weight 1 (95% ${x.scale.ci95 ? `${f(x.scale.ci95[0], 6)}–${f(x.scale.ci95[1], 6)}` : "—"})`);
    for (const k of out.kinds) {
      const v = x.weights[k];
      if (!v) continue;
      const label = WT.KIND_LABEL[k].padEnd(15);
      if (v.fixed) log(`  ${label} 1 (reference)`);
      else if (v.est == null) log(`  ${label} —`);
      else log(`  ${label} ${f(v.est)} (95% ${v.ci95 ? `${f(v.ci95[0])}–${f(v.ci95[1])}` : "—"})`);
    }
  }
  if (out.precision) log(`\n${weightsPrecisionLine(out.precision)}`);
}

function cmdWeights(a) {
  if (typeof a.pool === "string") return cmdPool(a);
  if (typeof a.runs !== "string") fail("weights --runs <tag>,<tag>,… (cache, input, output, reasoning, write runs; mixed runs as holdouts)");
  const tags = a.runs.split(",").map((x) => x.trim()).filter(Boolean);
  const holdout = new Set(typeof a.holdout === "string" ? a.holdout.split(",").map((x) => x.trim()) : []);
  for (const h of holdout) if (!tags.includes(h)) tags.push(h);
  const dirs = [RUNS_DIR, ...(typeof a["runs-dir"] === "string" ? a["runs-dir"].split(",").map((d) => path.resolve(d)) : [])];
  const records = tags.map((t) => {
    const p = dirs.map((d) => path.join(d, t, "run.json")).find((x) => fs.existsSync(x));
    if (!p) fail(`run ${t} not found in ${dirs.join(", ")}: pass --runs-dir <folder holding <tag>/run.json>`);
    return JSON.parse(fs.readFileSync(p, "utf8"));
  });
  const one = (k, label) => {
    const vals = [...new Set(records.map((r) => r[k]))];
    if (vals.length > 1) fail(`runs on different ${label}s (${vals.join(", ")}): fit one ${label} at a time`);
  };
  one("adapter", "provider");
  one("model", "model");
  if (records.some((r) => r.mode === "manual")) fail("weights need automatic meter readings after every call; manual runs have two readings");
  const boot = a.boot != null ? Number(a.boot) : 400;
  if (!(Number.isInteger(boot) && boot >= 20)) fail("--boot: a whole number, 20 or more");
  const out = WT.fitRuns({ records, holdout, boot, seed: a.seed != null ? Number(a.seed) : 1, kitVersion: KIT_VERSION, set: typeof a.set === "string" ? a.set : null });
  out.generatedAt = nowIso();
  out.siteData = mergeSiteData(records.map((r) => r.siteData));
  const slug = (s) => String(s || "no-plan").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `weights-${slug(records[0].fee?.plan ?? records[0].adapter)}-${slug(records[0].model)}.json`);
  fs.writeFileSync(file, redact(JSON.stringify(out, null, 2)) + "\n");
  log(`\nweights · ${out.provider} · ${out.plan ?? "no plan"} · ${out.model} · verdict ${out.verdict} · weight 1 = API price; uncached input fixed at 1`);
  for (const r of out.runs) log(`${r.tag.padEnd(18)} ${String(r.arm ?? "mixed").padEnd(9)} ${r.role.padEnd(7)} calls ${String(r.calls).padStart(4)}  API $${f(r.apiUsd, 3)}`);
  for (const [w, x] of Object.entries(out.windows)) {
    if (!x.usable) {
      log(`${w}: ${x.reason}`);
      continue;
    }
    log(`\n${w} · ${x.crossings} steps · lag ${x.lag} · $${f(x.scale.usdPerUnit, 6)} per ${x.unit} at weight 1 (95% ${x.scale.ci95 ? `${f(x.scale.ci95[0], 6)}–${f(x.scale.ci95[1], 6)}` : "—"})`);
    for (const k of out.kinds) {
      const v = x.weights[k];
      const label = WT.KIND_LABEL[k].padEnd(15);
      if (v.fixed) log(`  ${label} 1 (reference)`);
      else if (v.est == null) log(`  ${label} —  ${v.reason}`);
      else log(`  ${label} ${f(v.est)} (95% ${v.ci95 ? `${f(v.ci95[0])}–${f(v.ci95[1])}` : "—"})${v.identified ? "" : `  not identified: ${v.reason}`}`);
    }
    for (const h of x.holdout) log(h.usable ? `  holdout ${h.tag.padEnd(14)} predicted ÷ measured ${f(h.ratio.est, 3)} (95% ${f(h.ratio.ci95[0], 3)}–${f(h.ratio.ci95[1], 3)})${h.inside ? "" : "  outside"} · at API prices ${f(h.apiPriceRatio.est, 3)}` : `  holdout ${h.tag}: ${h.reason}`);
  }
  for (const c of out.windowsCompared) if (c.comparable) log(`\n${c.windows.join(" ÷ ")}: ${Object.entries(c.kinds).map(([k, v]) => `${k} ${f(v.ratio)}${v.ci95 ? ` (95% ${f(v.ci95[0])}–${f(v.ci95[1])})` : ""}`).join(" · ")} · ${c.same ? "same weights" : "weights differ"}`);
  printPooledWeights(out);
  for (const fl of out.flags) log(`${fl.severity.padEnd(7)} ${fl.code}: ${fl.detail}`);
  log(`\nwrote ${file}`);
  return out;
}

/** Per-plan run estimates from the site's multiples and the workload's token sizes. */
export function estimates(site, { secondsPerCall = 20, outputTokens = 1200 } = {}) {
  const tk = approxTokens();
  const rows = [];
  for (const ad of Object.values(ADAPTERS)) {
    for (const plan of plansFor(site, ad)) {
      const fee = planFee(site, plan, ad);
      const cand = site.entries.filter((e) => e.plan === plan && Number.isFinite(e.subsidyMultiple) && priceFromSite(site, e.baseModelId));
      cand.sort((a, b) => (b.intelligenceIndex ?? -1) - (a.intelligenceIndex ?? -1) || (a.id < b.id ? -1 : 1));
      // plans not on the site: the first of the adapter's models with a site price and a stated allowance
      const e = cand[0] || (ad.models || []).map((m) => ({ baseModelId: siteModelId(m), subsidyMultiple: null })).find((x) => priceFromSite(site, x.baseModelId) && planAllowance(ad, plan, x.baseModelId));
      if (!e) continue;
      // dollar-allowance plans: 1% of the stated $ of the window that runs out first; others: the site's multiple
      const stated = planAllowance(ad, plan, e.baseModelId);
      const w = allowancePrimary(ad, plan, e.baseModelId) || ad.meter.primary;
      const mf = windowDef(ad, w).monthFactor;
      const p = priceFromSite(site, e.baseModelId);
      const shared = (0.05 * tk.shared * p.input + 0.95 * tk.shared * p.cachedInput + outputTokens * p.output) / 1e6;
      const unique = (tk.unique * p.input + outputTokens * p.output) / 1e6;
      const perCall = (2 * shared + unique) / 3;
      const perPp = stated?.usd?.[w] > 0 ? stated.usd[w] / 100 : (e.subsidyMultiple * fee.feeUsd) / mf / 100;
      const target = capFor({ window: w, decimalKnown: windowDef(ad, w).unit !== "%" });
      const usd = perPp * target;
      const calls = Math.ceil(usd / perCall);
      const idle = ad.meter.default === "manual" ? 2 * 2 + 5 : 2 * 3 + 2;
      rows.push({ adapter: ad.id, plan, model: e.baseModelId, subsidy: e.subsidyMultiple, feeUsd: fee.feeUsd, window: w, target, usdPerPp: perPp, usd, perCall, calls, minutes: Math.round((calls * secondsPerCall) / 60 + idle) });
    }
  }
  return rows;
}

function cmdEstimate(a) {
  const rows = estimates(loadSite(a));
  log("| Plan | Model | Site multiple | Meter use | API $ | Calls | Time |");
  log("|---|---|---|---|---|---|---|");
  for (const r of rows) log(`| ${r.plan} | ${r.model} | ${r.subsidy == null ? "—" : `${f(r.subsidy, 1)}×`} | up to +${r.target}% of ${r.window} | $${f(r.usd)} | ${r.calls} | ${r.minutes < 90 ? `${r.minutes} min` : `${f(r.minutes / 60, 1)} h`} |`);
  log(`\n${ESTIMATE_PAUSE_NOTE}`);
}

// ---------------------------------------------------------------------------------------------
// start, status (kits/lib/detach.mjs)
// ---------------------------------------------------------------------------------------------

const ME = "node kits/api-plan/scripts/api-plan.mjs";
/** Hours `start` lets the mixed run and each token-weight arm go before it stops them (Ctrl-C). */
export const START_MAX_HOURS = { run: 4, arm: 2 };

/**
 * start [--full]: the mixed run, or the mixed run, the token-weight arms (write on the Anthropic
 * API) and `weights` with the mixed run as holdout, as one detached job. Automatic meters only.
 * The key reaches the job through its environment and is never written.
 */
function cmdStart(a) {
  for (const k of ["tag", "overwrite", "arm", "manual", "set"]) if (a[k] != null) fail(`start takes no --${k}: it runs ${a.full ? "the mixed run, the token-weight arms and weights" : "the mixed run"} with their default tags and the automatic meter`);
  const ctx = context(a);
  const ad = ctx.adapter;
  if (ctx.mode === "manual") fail(`${ad.provider}: the meter is typed in: run \`${ME} run\` in a terminal and type each reading`);
  if (!ctx.key) fail(`set ${ad.env} to the plan's API key`);
  if (!ctx.fee) fail(`--plan <name>; run: ${ME} plans --provider ${ad.id}`);
  const pass = DT.passArgs(a, ["max-hours"]);
  const hours = a["max-hours"] != null ? { run: Number(a["max-hours"]), arm: Number(a["max-hours"]) } : START_MAX_HOURS;
  if (!(hours.run > 0)) fail("--max-hours: a number above 0");
  const tail = numOpt(a, "call-timeout-s", 300) / 60 + 2 * numOpt(a, "idle-min", 3) + numOpt(a, "settle-min", 2) + 5;
  const arms = a.full ? ["cache", "input", "output", "reasoning", ...(ctx.api === "anthropic" ? ["write"] : [])] : [];
  const tagOf = (arm) => {
    const d = DT.nodeOut([__filename, "run", ...(arm ? ["--arm", arm] : []), ...pass, "--dry-run"]);
    if (d.status !== 0) fail(`run${arm ? ` --arm ${arm}` : ""} --dry-run failed:\n${d.out.trim()}`);
    const tag = DT.freeTagOf(d.out);
    if (!tag) fail(`run${arm ? ` --arm ${arm}` : ""}: ${/^tag\s+(.*)$/m.exec(d.out)?.[1] ?? "no tag line"}`);
    return tag;
  };
  const runs = [{ arm: null, tag: tagOf(null) }, ...arms.map((arm) => ({ arm, tag: tagOf(arm) }))];
  const steps = runs.map((r) => ({ label: r.arm ? `run --arm ${r.arm}` : "run", args: [__filename, "run", ...(r.arm ? ["--arm", r.arm] : []), "--tag", r.tag, ...pass], deadlineMin: 60 * (r.arm ? hours.arm : hours.run), tailMin: Math.ceil(tail) }));
  const expected = runs.slice(0, 1).map((r) => path.join(RESULTS_DIR, `${r.tag}.json`));
  if (a.full) steps.push({ label: "weights", args: [__filename, "weights", "--runs", [...runs.slice(1), runs[0]].map((r) => r.tag).join(",")], deadlineMin: 0, tailMin: 2 });
  const tag = runs[0].tag;
  DT.startJob(
    {
      kit: "api-plan",
      tool: `the ${ad.env} key`,
      plan: ctx.fee.plan,
      tag,
      runsDir: RUNS_DIR,
      statusCmd: `${ME} status ${tag}`,
      steps,
      expected,
      send: [`send     open ${DT.ISSUE_URL}, pick harness \`API plan kit\`, and attach the files on the attach lines`],
      attach: [`(^|/)${tag.replace(/[.]/g, "\\.")}\\.json$`, "(^|/)weights-[^/]*\\.json$"],
      waitS: a["wait-s"] != null ? Number(a["wait-s"]) : DT.START_WAIT_S,
      notify: !a["no-notify"],
    },
    { dryRun: !!a["dry-run"] },
  );
}

function cmdStatus(a) {
  const tag = a._[1] && a._[1] !== "--latest" ? a._[1] : null;
  DT.printStatus({ runsDir: RUNS_DIR, tag });
}

const HELP = `api-plan ${KIT_VERSION}

  node kits/api-plan/scripts/api-plan.mjs providers
  node kits/api-plan/scripts/api-plan.mjs plans --provider <id>
  node kits/api-plan/scripts/api-plan.mjs smoke --provider <id> --model <m> [--plan <name>] [--manual]
  node kits/api-plan/scripts/api-plan.mjs check --provider <id> [--model <m>] [--plan <name>]
  node kits/api-plan/scripts/api-plan.mjs run --provider <id> --model <m> --plan <name> [options]
  node kits/api-plan/scripts/api-plan.mjs analyse --run <tag> [--out <file>]
  node kits/api-plan/scripts/api-plan.mjs estimate
  node kits/api-plan/scripts/api-plan.mjs weights --runs <tag>,<tag>,… [--holdout <tags>] [--runs-dir <dir>] [--set <id>] [--boot N] [--out <file>]
  node kits/api-plan/scripts/api-plan.mjs weights --pool <weights.json>,<weights.json>,… [--out <file>]
  node kits/api-plan/scripts/api-plan.mjs start --provider <id> --model <m> --plan <name> [--full] [--max-hours N] [--no-notify] [--wait-s N] [--dry-run] [run options]
  node kits/api-plan/scripts/api-plan.mjs status [<tag> | --latest]   (no calls)
  node kits/api-plan/scripts/api-plan.mjs billing-check --vendor <id> [--model <id>] [--max-usd 1] [--collect <file>]   (the vendor's API key; about $0.50 of API credit)

start options
  --full              the mixed run, the token-weight arms, then weights (default: the mixed run)
  --max-hours N       hours per run before start stops it (default ${START_MAX_HOURS.run}; arms ${START_MAX_HOURS.arm})
  --no-notify         no desktop notification at the end or at a pause
  --wait-s N          seconds before the first run (default ${DT.START_WAIT_S})

providers: ${Object.keys(ADAPTERS).join(", ")}

run options
  --arm <arm>         cache | input | output | reasoning | write (Anthropic API): token-weight workload
  --no-effort         send no reasoning_effort / thinking / think field (arms output, reasoning)
  --manual            type the meter from the dashboard
  --window <name>     the plan window: cap and subsidy (default: the adapter's)
  --precision F       stop when the 95% interval of $ per unit is within ± this fraction (default ${DEFAULT_PRECISION})
  --max-pct N         stop after N points of the plan window since the start (default 2.5% of a month: weekly ${capText(null, "weekly")}, monthly ${capText(null, "monthly")}; --arm: ${ARM_POINTS_5H} points of an automatic 5h or session window with a guard of 0.625% of a month, weekly ${armPlanPoints({ window: "weekly" })} (${armPlanPoints({ window: "weekly", decimal: true })} decimal), else that guard on the plan window, cap only)
  --set <id>          --arm: set id in the run record (default today's date, UTC)
  --ceiling-pct N     never pass N% of a monthly or weekly window (default ${DEFAULT_CEILING_PCT})
  --every N           calls between manual readings (default 1; 5 when the first reading shows decimals)
  --tag <tag>         run name (default: the first free <provider>-<plan>-<arm or run>N)
  --region <r>        cn | intl | sgp (per adapter)
  --api <style>       openai | anthropic | ollama
  --base-url <url>    API base URL
  --meter-url <url>   meter URL
  --bl / --deeprelay <path>   meter CLI
  --price i,c,o       USD per 1M tokens: input, cached input, output
  --site-model <id>   combined.json baseModelId for the price and site multiple
  --site <file>       combined.json to price from (default: the live site data, cached 6 h)
  --expect-model <m>  model name the responses carry
  --capacity N        window size when the meter does not report it
  --max-usd N         stop at N API $ (default 3 × the expected $ of --max-pct points)
  --max-calls N       default 3000
  --max-tokens N      default 4000
  --poll-every N      calls between meter reads (default 1)
  --idle-min N        idle check length (default 3; manual 2)
  --settle-min N      wait after the run (default 2; manual 5)
  --overwrite         delete the run folder and result of a used --tag and start it again
  --dry-run           print the request and plan; no calls
`;

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (!cmd || a.help || cmd === "help") return log(HELP);
  if (["plans", "smoke", "check", "run", "estimate", "start"].includes(cmd)) await initSite(a);
  if (cmd === "providers") return cmdProviders();
  if (cmd === "plans") return cmdPlans(a);
  if (cmd === "smoke") return cmdSmoke(a);
  if (cmd === "check") return cmdCheck(a);
  if (cmd === "run") return cmdRun(a);
  if (cmd === "analyse" || cmd === "analyze") return analyseAndWrite(a);
  if (cmd === "estimate") return cmdEstimate(a);
  if (cmd === "weights") return cmdWeights(a);
  if (cmd === "start") return cmdStart(a);
  if (cmd === "status") return cmdStatus(a);
  // API billing check of a vendor's pay-as-you-go API (kits/lib/billing); spends API credit
  if (cmd === "billing-check") return billingCheck(a, { kit: "api-plan", tool: "api", resultsDir: RESULTS_DIR, collectCmd: "node kits/api-plan/scripts/api-plan.mjs billing-check" });
  fail(`unknown command ${cmd}\n${HELP}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(redact(err?.stack || err));
    process.exit(1);
  });
}
