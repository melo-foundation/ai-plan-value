#!/usr/bin/env node
/**
 * codex-quota: measures API-priced usage per percentage point of the Codex usage meter (ChatGPT
 * Plus, Pro 10x / 20x / 500; GPT-6.2 Sol by default, any model via --model) from Codex CLI rollout
 * files, and the monthly API value and subsidy multiple the site uses. Usage: kits/codex/README.md.
 *
 *   node kits/codex/scripts/codex-quota.mjs smoke [--plan <plan>] [--model <slug>]
 *   node kits/codex/scripts/codex-quota.mjs check [--plan <plan>]
 *   node kits/codex/scripts/codex-quota.mjs run --arm A|B|cache|input|output|reasoning [--plan <plan>] [--model <slug>] [--tag <tag>] [--precision F] [--max-pct N] [--arm-points N] [--set <id>] [--dry-run] [options]
 *   node kits/codex/scripts/codex-quota.mjs analyse --run <tag> | --dir <folder> | --from <ISO> --to <ISO> [options]
 *   node kits/codex/scripts/codex-quota.mjs weights --runs <tag>,<tag>,… [--runs-dir <folder>] [options]
 *   node kits/codex/scripts/codex-quota.mjs weights --pool <weights.json>,<weights.json>,… [--out <file>]
 *   node kits/codex/scripts/codex-quota.mjs compare <result-a.json> <result-b.json> | --latest [--plan <plan>] [--model <slug>]
 *   node kits/codex/scripts/codex-quota.mjs prices [--site <combined.json>] [--models a,b]
 *
 * Prices: the site data (kits/lib/site-data.mjs: live, cached 6 h, else the repo copy; --site
 * <file> uses a file) through pricesFromSite(); kits/codex/prices.json (written by `prices`) when
 * the site data cannot price a model, or offline when it is newer than the repo copy.
 *   node kits/codex/scripts/codex-quota.mjs misses [--days N | --from <date> --to <date>]   (no calls)
 *   node kits/codex/scripts/codex-quota.mjs api-check [--max-usd N] [--rounds N]   (OPENAI_API_KEY, OPENAI_ADMIN_KEY, temporary CODEX_HOME)
 *   node kits/codex/scripts/codex-quota.mjs start [--full] [--no-notify]   (run A, or A + B + compare, as one detached job)
 *   node kits/codex/scripts/codex-quota.mjs status [<tag> | --latest]   (the job's log and DONE marker; no calls)
 *
 * Runs `codex exec` headless in a throwaway directory under ~/.cache/codex-quota-runs/<tag>/, one
 * subdirectory per task, with the workspace-write sandbox limited to that subdirectory (no /tmp,
 * no $TMPDIR, no network) for arm A and the read-only sandbox for arm B and the idle pings.
 *
 * Privacy: ~/.codex/auth.json is never opened. Result files hold no prompts, paths or account ids;
 * other sessions are listed by session id only. Run manifests, rollout copies and results stay in kits/codex/results/ (git-ignored).
 * Zero dependencies (Node ≥ 20).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as RF from "./rollout-fit.mjs";
import { TASKS_A, taskB, WORKLOAD_VERSION, workloadHash, B_ROWS } from "../workload/tasks.mjs";
import { PLANS, PLAN_IDS, DEFAULT_PLAN_ID, planById, planFee, resolvePlan } from "./plans.mjs";
import * as Smoke from "../../lib/smoke.mjs";
import { claimTag, freeTag, tagLine, tagPart } from "../../lib/tags.mjs";
import { ARM_CYCLE, WEIGHT_ARMS, ARM_WORKLOAD_VERSION, armWorkloadHash, armPrompt, cacheFirst, cacheFresh } from "../workload/arms.mjs";
import * as WT from "./weights.mjs";
import * as MS from "./misses.mjs";
import * as MX from "../../lib/misses/exclude.mjs";
import * as AC from "./api-check.mjs";
import * as BC from "../../lib/billing/core.mjs";
import * as BillingStatus from "../../lib/billing/status.mjs";
import { ARM_POINTS_5H, ARM_POINTS_WEEKLY, CAP_SLACK_PP, CAP_SLACK_TEXT, DEFAULT_CEILING_PCT, DEFAULT_PRECISION, capFor, MIN_STOP_STEPS, lowPrecisionReason, precisionText, ruleRecord, updateRule, weightsPrecisionLine } from "../../lib/stop.mjs";
import { cycleDecide, cycleResult } from "../../lib/cycles.mjs";
import * as DT from "../../lib/detach.mjs";
import { launcherSplit, launcherLine } from "../../lib/detach.mjs";
import { builtText, loadSiteData, mergeSiteData } from "../../lib/site-data.mjs";

const __filename = fileURLToPath(import.meta.url);
const KIT_VERSION = "1.5.3";
const KIT_DIR = path.resolve(path.dirname(__filename), "..");
// CODEX_QUOTA_SCRATCH (tests): runs, results and work dirs go under it.
const SCRATCH = process.env.CODEX_QUOTA_SCRATCH ? path.resolve(process.env.CODEX_QUOTA_SCRATCH) : null;
const LOCAL_DIR = path.join(KIT_DIR, "results");
const RUNS_DIR = SCRATCH ? path.join(SCRATCH, "runs") : path.join(LOCAL_DIR, "runs");
const RESULTS_DIR = SCRATCH ? path.join(SCRATCH, "results") : LOCAL_DIR;
// Tests (CODEX_QUOTA_SCRATCH set) read test/fixtures/prices.json, so live price updates never change test outcomes; CODEX_QUOTA_PRICES overrides.
// Either one is the only price source: no site data is loaded for prices.
const TEST_PRICES = path.join(KIT_DIR, "test", "fixtures", "prices.json");
const PRICES_FILE = path.join(KIT_DIR, "prices.json");
const PRICES_OVERRIDE = process.env.CODEX_QUOTA_PRICES || (process.env.CODEX_QUOTA_SCRATCH && fs.existsSync(TEST_PRICES) ? TEST_PRICES : null);
/** The file `prices` writes: the override in tests, else kits/codex/prices.json. */
const PRICES_PATH = PRICES_OVERRIDE || PRICES_FILE;
const WORK_BASE = SCRATCH ? path.join(SCRATCH, "work") : path.join(os.homedir(), ".cache", "codex-quota-runs");
const SESSIONS_DIR = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
export const DEFAULT_MODEL = "gpt-6.2-sol";
/** Models `prices` reads from the site by default. Codex slug → site baseModelId: dots become hyphens. */
export const PRICED_MODELS = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"];
const siteBaseId = (slug) => slug.replace(/\./g, "-");
// Arms A and B stop on the shared rule (kits/lib/stop.mjs): ±--precision of the fitted weekly $/pp
// over 2+ whole cycles, or +--max-pct weekly pp since the start; maxHours is one more cap (once the
// meter has made MIN_STOP_STEPS steps). Weight arms stop on a fixed budget, cap only: --arm-points
// points of the 5h meter (ARM_POINTS_5H), or of the weekly meter where the plan has no 5h one
// (ARM_POINTS_WEEKLY, Pro); no hours cap. usdPerHour: API $ one task stream spends per hour
// on DEFAULT_MODEL, from the 2026-11-27 Plus runs (A $7.43 in about 2 h, B $4.00 in about 1.25 h);
// only used to size parallel streams and the dry-run estimate.
// Weight arms (workload/arms.mjs): one token type each; usdPerHour per stream is an estimate at API
// prices from the prompt sizes (cache ≈ 45k cached tokens in ≈ 7 s, input ≈ 30k uncached in ≈ 15 s,
// output ≈ 6k tokens in ≈ 70 s, reasoning ≈ 7k reasoning tokens in ≈ 120 s).
export const ARMS = {
  A: { maxHours: 3, usdPerHour: 3.7, effort: "medium", sandbox: "workspace-write", label: "coding tasks, medium effort" },
  B: { maxHours: 2, usdPerHour: 3.2, effort: "medium", sandbox: "read-only", label: "low-cache prompts, medium effort" },
  cache: { maxHours: 2, usdPerHour: 2.6, parallel: 2, effort: "low", sandbox: "read-only", label: "cached input: one long prefix resent", weights: true },
  input: { maxHours: 2, usdPerHour: 15, parallel: 1, effort: "low", sandbox: "read-only", label: "uncached input: unique long prompts", weights: true },
  output: { maxHours: 2, usdPerHour: 3.2, parallel: 3, effort: "low", sandbox: "read-only", label: "visible output: long answers, low effort", weights: true },
  reasoning: { maxHours: 2, usdPerHour: 2.1, parallel: 3, effort: "high", sandbox: "read-only", label: "reasoning: short puzzles, high effort", weights: true },
};
/** --arm value → ARMS key (A, B upper case; weight arms lower case). */
export const armKey = (x) => {
  const s = String(x ?? "");
  if (ARMS[s.toUpperCase()] && !ARMS[s.toUpperCase()].weights) return s.toUpperCase();
  return ARMS[s.toLowerCase()]?.weights ? s.toLowerCase() : null;
};
const CACHE_TURNS_PER_SESSION = 200;
export const MAX_PARALLEL = 6;
const READING_LOOKBACK_MS = 8 * 86400000;
const FIVE_H_PAUSE_PCT = 95;
// A task cannot be stopped part-way on the meter, so the 5h pause also keeps room for the largest
// 5h move one task has made so far. Sol arm A tasks move the 5h meter < 1.5 pp; Astra (≈4× the API
// price per token, ≈0.4× the $ per pp) moves it about 9× as much per task, enough to hit 100%
// mid-task when the fixed 95% threshold alone decides.
const FIVE_H_HARD_PCT = 100;
/** Weight arms on the 5h meter start at or below this 5h %: 8 points, a parallel batch and the idle check fit below the pause. */
export const ARM_START_5H_MAX = 55;
/** 5h points per weekly point on Plus: 6.37–6.49 on five real runs (2026-11-27/28); sizes the weekly room and the estimates only. */
export const FIVE_H_PER_WEEKLY = 6.4;
/** Cap of arms A and B: 2.5% of a month of the plan's allowance in weekly points (kits/lib/stop.mjs capFor), 10. */
export const WEEKLY_CAP = capFor({ window: "weekly" });

const log = (...a) => console.log(...a);
const fail = (msg) => {
  console.error(`error: ${msg}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const sq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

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

const readJsonOrNull = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/**
 * This invocation's prices: { prices (prices.json shape), siteData { source, generatedAt }, label }.
 * main() loads them once for the commands that price. An override file (tests, CODEX_QUOTA_PRICES)
 * is used as is. Else the site data through pricesFromSite() for PRICED_MODELS and every model in
 * prices.json; prices.json when the site data cannot price one of them, or when the site data is
 * the repo copy (offline) and prices.json was written from a newer build.
 */
let PRICES = null;
async function initPrices(a) {
  if (PRICES) return PRICES;
  if (PRICES_OVERRIDE) {
    const p = readJsonOrNull(PRICES_OVERRIDE);
    PRICES = { prices: p, siteData: p ? { source: "path", generatedAt: p.siteGeneratedAt ?? null } : null, label: path.basename(PRICES_OVERRIDE) };
    return PRICES;
  }
  const file = readJsonOrNull(PRICES_FILE);
  const fromFile = () => (file ? { prices: file, siteData: { source: "repo", generatedAt: file.siteGeneratedAt ?? null }, label: "kits/codex/prices.json" } : null);
  let site = null;
  try {
    site = await loadSiteData({ site: typeof a.site === "string" ? a.site : null });
  } catch (err) {
    if (typeof a.site === "string") fail(err.message);
    console.error(`prices: ${err.message}`);
  }
  const fileNewer = file && site?.siteData.source === "repo" && Date.parse(file.siteGeneratedAt ?? "") > Date.parse(site.siteData.generatedAt ?? "");
  if (site && !fileNewer) {
    try {
      const models = [...new Set([...PRICED_MODELS, ...Object.keys(file?.models || {})])];
      // --model outside that list: priced when the site data has it, else priceFor() names it
      const asked = typeof a.model === "string" && MODEL_SLUG.test(a.model) && !models.includes(a.model) ? [a.model] : [];
      let prices;
      try {
        prices = pricesFromSite(site.data, [...models, ...asked], "site data");
      } catch (err) {
        if (!asked.length) throw err;
        prices = pricesFromSite(site.data, models, "site data");
      }
      PRICES = { prices, siteData: site.siteData, label: "site data combined.json aaPricing" };
      return PRICES;
    } catch (err) {
      if (typeof a.site === "string" || !file) fail(err.message);
      console.error(`prices: ${err.message}`);
    }
  }
  PRICES = fromFile();
  if (PRICES) console.error(`prices: kits/codex/prices.json, built ${builtText(file.siteGeneratedAt)}`);
  return PRICES;
}

function loadPrices() {
  if (!PRICES?.prices) fail(`no prices: the site data did not load and ${PRICES_PATH} is missing; pass --site <path to combined.json>`);
  return PRICES.prices;
}
const pricesSiteData = () => PRICES?.siteData ?? null;

/** API price of one model from prices.json; throws when the model has none. */
export function priceFor(prices, model) {
  const p = prices?.models?.[model];
  if (!p || ![p.input, p.cachedInput, p.output].every(Number.isFinite)) {
    throw new Error(`no price for ${model} in prices.json (priced: ${Object.keys(prices?.models || {}).join(", ") || "none"}): run \`node kits/codex/scripts/codex-quota.mjs prices --models ${[...new Set([...Object.keys(prices?.models || {}), model])].join(",")}\``);
  }
  return p;
}

/** Site subsidy multiple for one model on one plan (site plan name), as analyse() takes it; null when absent. */
export function siteRefFor(prices, model, planName = "ChatGPT Plus") {
  const s = prices?.sites ? prices.sites[planName]?.[model] : planName === "ChatGPT Plus" ? prices?.site?.[model] : null;
  return s?.subsidy ? { subsidy: s.subsidy, source: `${s.basis === "upstream" ? "upstream " : ""}${s.id}: ${(s.chain || []).join("; ")}`, basis: s.basis ?? "site" } : null;
}

/**
 * Default pacing of one run on one plan: the site's $ per weekly pp for the model on the plan
 * (subsidy × fee ÷ 400), the arm's API $ per hour per task stream scaled by the model's price, and
 * from them the parallel task streams (fewest that reach the +maxPct weekly pp cap within maxHours,
 * at most MAX_PARALLEL) and the most the run can take before a cap stops it: hours, weekly pp and
 * API $ (est; the precision stop usually comes earlier). Explicit parallel / maxHours are kept.
 */
export function pacing({ arm, plan, model, prices, parallel = null, maxHours = null, maxPct = WEEKLY_CAP, armPoints = null, stopWindow = null }) {
  const cfg = ARMS[arm];
  // weight arms: a fixed budget on the stop window, in weekly points for the sizing below
  const win = cfg.weights ? stopWindow ?? (plan.id === "plus" ? "5h" : "weekly") : "weekly";
  const pts = cfg.weights ? armPoints ?? (win === "5h" ? ARM_POINTS_5H : ARM_POINTS_WEEKLY) : null;
  if (cfg.weights) maxPct = win === "5h" ? pts / FIVE_H_PER_WEEKLY : pts;
  const fee = planFee(plan);
  // pacing sizes the run on the site's own value (our measurement where there is one), not the
  // upstream reference the result compares against
  const ref = siteRefFor(prices, model, plan.name);
  const raw = prices?.sites ? prices.sites[plan.name]?.[model] : null;
  const paceSubsidy = raw?.siteValue?.subsidy ?? ref?.subsidy ?? null;
  const usdPerPp = paceSubsidy && fee ? (paceSubsidy * fee) / (100 * RF.WEEKS_PER_MONTH) : null;
  const base = prices?.models?.[DEFAULT_MODEL];
  const m = prices?.models?.[model];
  const scale = base && m ? (m.input + m.output) / (base.input + base.output) : 1;
  const usdPerHour = cfg.usdPerHour * scale;
  const hours = maxHours ?? cfg.maxHours;
  const ppPerHour = usdPerPp ? usdPerHour / usdPerPp : null;
  let par = parallel;
  if (par == null) {
    par = cfg.parallel ?? 1;
    if (ppPerHour) while (par < MAX_PARALLEL && par * ppPerHour * hours < maxPct) par++;
  }
  let est = null;
  if (ppPerHour) {
    const rate = par * ppPerHour;
    // the hours cap counts once the meter has made MIN_STOP_STEPS steps
    const h = cfg.weights ? maxPct / rate : Math.max(Math.min(maxPct / rate, hours), Math.min(MIN_STOP_STEPS, maxPct) / rate);
    const pp = Math.min(maxPct, rate * h);
    // the 5h points the run uses: the weight arms' stop window on Plus; arms A and B report it (about 65% of one 5-hour limit at the cap)
    const has5h = cfg.weights ? win === "5h" : plan.id === "plus";
    est = { hours: RF.round(h, 2), pp: RF.round(pp, 2), usd: RF.round(pp * usdPerPp, 2), ...(has5h ? { pp5h: RF.round(pp * FIVE_H_PER_WEEKLY, 2) } : {}) };
  }
  // arms A and B: the hours cap, or the time the meter takes for MIN_STOP_STEPS steps when that is
  // longer. The +maxPct cap is left out: it comes sooner only at the estimated rate, and a real run
  // can spend more $ per pp than the site value and take longer to reach it.
  const longestHours = cfg.weights ? null : ppPerHour ? Math.max(hours, Math.min(MIN_STOP_STEPS, maxPct) / (par * ppPerHour)) : hours;
  return { usdPerPp, usdPerHour: usdPerHour * par, parallel: par, maxHours: hours, maxPct, est, ...(cfg.weights ? { stopWindow: win, armPoints: pts } : { longestHours }) };
}

export const DEFAULT_SETTLE_MIN = 2;
export const DEFAULT_IDLE_MIN = 5;
/** Minutes of one run's idle checks: ping, settle, ping, idle, ping, before and after the tasks (14 at the defaults). */
export const idleCheckMin = (settleMin = DEFAULT_SETTLE_MIN, idleMin = DEFAULT_IDLE_MIN) => 2 * (settleMin + idleMin);

/**
 * Longest time of one arm-A or B run in minutes, rounded up to 5: pacing()'s longestHours (the
 * --max-hours cap, or the estimated time to MIN_STOP_STEPS meter steps when that is longer) plus
 * the idle checks. A 5h pause is not included. The README's Values table carries these numbers
 * for the default model (a test compares them). A is longer than B where the hours cap decides
 * (A 3 h, B 2 h); B is longer where the steps decide (Pro 500): one B stream spends fewer API $
 * per hour than one A stream, so the meter takes longer to make its steps.
 */
export function longestMin(pace, idleMin = idleCheckMin()) {
  return Math.ceil(((pace.longestHours ?? pace.maxHours) * 60 + idleMin) / 5) * 5;
}

/** 125 → "2 h 5 min"; 45 → "45 min"; 120 → "2 h". */
export function hm(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return [h ? `${h} h` : "", m || !h ? `${m} min` : ""].filter(Boolean).join(" ");
}

/** Latest plan_type in a reading list, as resolvePlan takes it. */
const typesOf = (reading) => (reading?.rate?.planType ? [reading.rate.planType] : []);

/** Expected model and effort for analyse: flags first, then the run manifest, then the default. */
export function expectedFrom(a, manifest) {
  return { model: a.model || manifest?.model || DEFAULT_MODEL, effort: a.effort || manifest?.effort || null };
}

const MODEL_SLUG = /^[a-z0-9][a-z0-9.-]*$/;

/** Pause before the next task: limit reached, 5h at the pause threshold, or no room left for the largest task so far. */
export function fiveHourPause(fh, maxTask5h, reachedType = null) {
  return !!reachedType || (fh != null && (fh.pct >= FIVE_H_PAUSE_PCT || fh.pct + maxTask5h >= FIVE_H_HARD_PCT));
}

/**
 * The stopping rule on a run's rollouts so far: sessions (parsed, the run's only), from the start
 * reading's time on. stopWindow "weekly" (arms A and B): the weekly meter is the plan window:
 * precision, cap and subsidy; the 5h meter, when the readings have one (Plus), is fitted and
 * reported in fine[] but never stops the run. Pro reports weekly only. stopWindow "5h" with
 * capOnly (weight arms on Plus): points come from the 5h readings and the run stops at maxPct of
 * them; the weekly meter is reported in fine[].
 * Tick-aligned whole-cycle rule (kits/lib/cycles.mjs). cycle: { length, taskEnds } tasks in one
 * workload cycle and the end times (ms) of the run's finished tasks; a reading's task count is
 * the tasks ended by its time (null: every call is a task, cycle 1).
 * Returns cycleDecide()'s result plus fineWindow and weeklySteps (the subsidy window's steps).
 */
export function codexStop({ sessions, prices, model, fromMs = null, precision = DEFAULT_PRECISION, maxPct = null, cycle = null, stopWindow = "weekly", capOnly = false }) {
  const priced = RF.priceTimeline(RF.buildTimeline(sessions, { fromMs }).events, prices.models, model);
  const weekly = RF.readingsFor(priced, "weekly");
  const other = stopWindow === "5h" ? "weekly" : "5h";
  const fineWindow = RF.readingsFor(priced, other).length >= 2 ? other : null;
  const wk = RF.fitWindow(priced, "weekly");
  const ends = cycle?.taskEnds ? [...cycle.taskEnds].sort((a, b) => a - b) : null;
  let calls = 0;
  const doneAt = (x) => (ends ? ends.filter((e) => e <= x.ts).length : calls);
  const points = [];
  priced.forEach((e) => {
    if (e.kind === "call") calls++;
    const w = e.rate?.windows?.[stopWindow];
    if (w && Number.isFinite(w.pct)) points.push({ ts: e.ts, pct: w.pct, usd: e.ca, cb: e.cb, ca: e.ca, resetsAt: w.resetsAt, done: doneAt(e) });
  });
  const fine = fineWindow ? [{ window: fineWindow, fit: RF.fitWindow(priced, fineWindow) }] : [];
  const done = ends ? ends.length : calls;
  return { ...cycleDecide({ points, cycleLength: cycle?.length ?? 1, done, precision, maxPct, window: stopWindow, fine, capOnly }), fineWindow, weeklySteps: wk.usable ? wk.crossings : 0, readings: weekly.length };
}

/**
 * The run's whole-cycle estimate (kits/lib/cycles.mjs): weekly readings from the last reading
 * before the first task, tasks counted by their end times, the arm's cycle. null without a manifest.
 */
export function runCycles({ sessions, prices, model, manifest, root = null, fromMs = null, toMs = null }) {
  if (!manifest?.tasks?.length) return null;
  const arm = armKey(manifest.arm);
  const length = arm === "A" ? TASKS_A.length : ARMS[arm]?.weights ? ARM_CYCLE[arm] ?? 1 : 1;
  const t0 = Date.parse(manifest.tasks[0].startedAt);
  const all = RF.priceTimeline(RF.buildTimeline(sessions, { root, fromMs, toMs }).events, prices.models, model);
  const start = [...all].reverse().find((e) => e.ts < t0 && e.rate?.windows?.weekly);
  const ends = manifest.tasks.filter((t) => t.endedAt).map((t) => Date.parse(t.endedAt));
  const points = all
    .filter((e) => (!start || e.ts >= start.ts) && e.rate?.windows?.weekly && Number.isFinite(e.rate.windows.weekly.pct))
    .map((e) => ({ ts: e.ts, pct: e.rate.windows.weekly.pct, usd: e.ca, cb: e.cb, ca: e.ca, resetsAt: e.rate.windows.weekly.resetsAt, done: ends.filter((x) => x <= e.ts).length }));
  const r = cycleResult(points, { cycleLength: length });
  if (!r.usable) return { window: "weekly", ...r };
  const fee = manifest.plan?.feeUsd ?? null;
  const mult = (x) => (fee ? (100 * x * RF.WEEKS_PER_MONTH) / fee : null);
  return { window: "weekly", ...r, multiple: fee ? { est: mult(r.usdPerPp.est), ci95: r.usdPerPp.ci95 ? r.usdPerPp.ci95.map(mult) : null } : null };
}

function codexVersion(bin) {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim().replace(/^codex-cli\s*/, "") : null;
}

/**
 * Other Codex or pi processes (read from /proc; nothing is signalled): every one but the session
 * that launched this kit (its ancestors, or the ones `start` recorded) and that session's children.
 */
function otherAgentProcesses() {
  return agentProcesses().others;
}

/** Codex or pi processes, split into the launching session ({ launcher }) and the others. */
function agentProcesses() {
  return launcherSplit(allAgentProcesses());
}

function allAgentProcesses() {
  const out = [];
  if (!fs.existsSync("/proc")) return out;
  const mine = new Set([process.pid]); // the parent and other ancestors: launcherSplit
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || mine.has(Number(d))) continue;
    let cmd;
    try {
      cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").filter(Boolean);
    } catch {
      continue;
    }
    if (!cmd.length) continue;
    const joined = cmd.join(" ");
    if (joined.includes("codex-quota.mjs")) continue;
    const base = (s) => path.basename(s || "");
    const isCodex = cmd.slice(0, 3).some((x) => /^codex(\.js)?$/.test(base(x))) || /@openai\/codex/.test(joined);
    const isPi = cmd.slice(0, 3).some((x) => base(x) === "pi") || /pi-coding-agent|@mariozechner\/pi/.test(joined);
    if (isCodex || isPi) out.push({ pid: Number(d), kind: isCodex ? "codex" : "pi", cmd: base(cmd[0]) + (cmd[1] ? ` ${base(cmd[1])}` : "") });
  }
  return out;
}

/** Latest reading in the newest rollout file, without any API call. */
function latestReading(sinceMs = null) {
  const files = RF.listRolloutFiles(SESSIONS_DIR, sinceMs);
  let best = null;
  for (const f of files) {
    const s = RF.parseRolloutFile(f);
    for (const e of s.events) if (e.rate && (!best || e.ts > best.ts)) best = { ts: e.ts, rate: e.rate };
  }
  return best;
}

function fmtRate(rate) {
  if (!rate) return "—";
  const w = rate.windows || {};
  const f = (x) => (x ? `${x.pct}% (resets ${x.resetsAt ? new Date(x.resetsAt * 1000).toLocaleString() : "—"})` : "—");
  return `5h ${f(w["5h"])} · weekly ${f(w.weekly)} · plan ${rate.planType ?? "—"}`;
}

// ---------------------------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------------------------

function cmdCheck(a) {
  const bin = a.codex || "codex";
  const model = typeof a.model === "string" ? a.model : DEFAULT_MODEL;
  const v = codexVersion(bin);
  const warn = [];
  log(`node ${process.versions.node}${Number(process.versions.node.split(".")[0]) < 20 ? "  (needs 20+)" : ""}`);
  log(`codex ${v ?? "not found"}`);
  if (!v) warn.push(`codex not found: install codex-cli or pass --codex <path>`);
  log(`sessions ${fs.existsSync(SESSIONS_DIR) ? SESSIONS_DIR : "missing"}`);
  if (!fs.existsSync(SESSIONS_DIR)) warn.push("no ~/.codex/sessions: run codex once and log in");
  const { others: procs, launcher } = agentProcesses();
  log(`other codex / pi processes ${procs.length ? procs.map((p) => `${p.kind} pid ${p.pid} (${p.cmd})`).join(", ") : "none"}`);
  if (launcher.length) log(`${launcherLine("Codex")} (pid ${launcher.map((p) => p.pid).join(", ")})`);
  if (procs.length) warn.push("close the processes listed above");
  const last = latestReading(Date.now() - READING_LOOKBACK_MS);
  log(`last meter reading ${last ? `${new Date(last.ts).toLocaleString()}: ${fmtRate(last.rate)}` : "none"}`);
  const p = PRICES?.prices ?? null;
  let plan = null;
  try {
    plan = resolvePlan({ planTypes: typesOf(last), requested: a.plan ?? null });
  } catch (err) {
    warn.push(err.message);
  }
  if (plan) {
    const fee = planFee(plan);
    log(`plan ${plan.name} · ${fee != null ? `$${fee}/month` : "no fee"}`);
    if (fee == null) warn.push(`${plan.name}: no monthly fee in scripts/billing-periods.mjs`);
  }
  // the tags `run` without --tag takes next (Plus until a reading or --plan names the plan, as in `run`)
  const tagPlan = plan || (a.plan ? null : planById(DEFAULT_PLAN_ID));
  if (tagPlan) log(`next tags ${["A", "B"].map((arm) => freeTag(`${tagPart(tagPlan.id)}-${arm}`, tagPaths)).join(" · ")}`);
  const wk = last?.rate?.windows?.weekly?.pct;
  // Full: run A, then run B, each at most WEEKLY_CAP weekly points
  const need = 2 * WEEKLY_CAP;
  if (wk != null && wk + need > DEFAULT_CEILING_PCT) warn.push(`weekly at ${wk}%: A + B use up to ${need} pp; start below ${DEFAULT_CEILING_PCT - need}%`);
  // the README's reset step reads this line: a run that crosses the weekly reset is unusable
  const resetS = last?.rate?.windows?.weekly?.resetsAt;
  if (resetS) {
    const left = resetS * 1000 - Date.now();
    const h = Math.floor(left / 3600000);
    log(left > 0 ? `weekly reset ${new Date(resetS * 1000).toLocaleString()} · in ${h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h} h ${Math.floor((left % 3600000) / 60000)} min`}` : "weekly reset passed since the last reading: run smoke for a fresh one");
  }
  if (p) for (const [id, m] of Object.entries(p.models)) log(`prices ${id} $${m.input} / $${m.cachedInput} / $${m.output} per 1M (input / cached / output), as of ${m.asOf ?? p.asOf} · ${PRICES.label}`);
  else log("prices missing");
  if (!p) warn.push("no prices: pass --site <path to combined.json>");
  else if (!p.models[DEFAULT_MODEL]) warn.push(`prices.json has no ${DEFAULT_MODEL}`);
  log(`workload v${WORKLOAD_VERSION} ${workloadHash()}`);
  if (warn.length) {
    log("\nwarnings:");
    for (const w of warn) log(`  ${w}`);
    process.exitCode = 1;
  } else log("\nok");
}

// ---------------------------------------------------------------------------------------------
// prices
// ---------------------------------------------------------------------------------------------

/**
 * prices.json content from the site's combined.json: per model, the Artificial Analysis list
 * prices on that model's rows and the ChatGPT Plus subsidyMultiple. Throws when a model has no
 * aaPricing row.
 */
export function pricesFromSite(d, models = PRICED_MODELS, siteLabel = "combined.json") {
  const aaAt = d.sources?.artificialAnalysis?.fetchedAt || d.generatedAt;
  if (!aaAt) throw new Error(`${siteLabel}: no sources.artificialAnalysis.fetchedAt or generatedAt`);
  const asOf = aaAt.slice(0, 10);
  const pick = (base) => d.entries.find((e) => e.baseModelId === base && [e.aaPricing?.inputPer1M, e.aaPricing?.cacheHitPer1M, e.aaPricing?.outputPer1M].every(Number.isFinite));
  const onPlan = (name, base) => d.entries.find((e) => e.plan === name && e.baseModelId === base);
  const chain = (e) => d.stats?.chains?.[e?.rel?.chain] || null;
  // A row our own measurement set is circular as a reference: use the upstream (Fei / Priors) value it replaced.
  const ref = (e) => {
    if (!e) return null;
    const own = { id: e.id.replace(/@.*/, ""), subsidy: e.subsidyMultiple, level: e.rel?.level ?? null, sigma: e.rel?.s ?? null, dataDate: e.dataDate, chain: chain(e)?.lines ?? null };
    if (e.origin !== "own-measurement") return { ...own, basis: "site" };
    if (!(e.replaced?.subsidy > 0)) return null;
    return { id: e.replaced.id, subsidy: e.replaced.subsidy, basis: "upstream", origin: e.replaced.origin ?? null, chain: e.replaced.lines ?? null, siteValue: { id: own.id, subsidy: own.subsidy } };
  };
  const out = {
    source:
      "AI Plan Value site data (combined.json), entries[].aaPricing (Artificial Analysis: price1mInputTokens → inputPer1M, cacheHitPrice → cacheHitPer1M, price1mOutputTokens → outputPer1M)",
    asOf,
    fetchedAt: aaAt,
    siteGeneratedAt: d.generatedAt,
    unit: "USD per 1M tokens",
    convention: "input_tokens includes cached_input_tokens (priced at cachedInput); uncached = input − cached (priced at input); output_tokens includes reasoning (priced at output)",
    models: {},
    site: {},
    sites: {},
  };
  const planNames = PLANS.map((p) => p.name).filter((n) => d.entries.some((e) => e.plan === n));
  for (const n of planNames) out.sites[n] = {};
  const missing = [];
  for (const id of models) {
    const base = siteBaseId(id);
    const e = pick(base);
    if (!e) {
      missing.push(`${id} (baseModelId ${base})`);
      continue;
    }
    out.models[id] = { input: e.aaPricing.inputPer1M, cachedInput: e.aaPricing.cacheHitPer1M, output: e.aaPricing.outputPer1M, asOf, baseModelId: base };
    out.site[id] = ref(onPlan("ChatGPT Plus", base));
    for (const n of planNames) out.sites[n][id] = ref(onPlan(n, base));
  }
  if (missing.length) throw new Error(`no aaPricing (inputPer1M, cacheHitPer1M, outputPer1M) in ${siteLabel} for ${missing.join(", ")}`);
  out.site.definition = "subsidyMultiple = monthlyTokens × listBlendedUsdPerMtok ÷ priceUsd; Fei2411 monthly = weekly pool × 4";  return out;
}

/** prices: writes prices.json (the offline fallback) from the site data, or from --site <file>. */
async function cmdPrices(a) {
  const models = typeof a.models === "string" ? a.models.split(",").map((x) => x.trim()).filter(Boolean) : PRICED_MODELS;
  for (const m of models) if (!MODEL_SLUG.test(m)) fail(`--models: bad model slug ${m}`);
  let out;
  try {
    const site = await loadSiteData({ site: typeof a.site === "string" ? a.site : null });
    out = pricesFromSite(site.data, models, typeof a.site === "string" ? a.site : "site data");
  } catch (err) {
    fail(err.message);
  }
  fs.writeFileSync(PRICES_PATH, JSON.stringify(out, null, 2) + "\n");
  log(`wrote ${PRICES_PATH}`);
  for (const [id, m] of Object.entries(out.models)) {
    const sites = Object.entries(out.sites).map(([n, s]) => `${planById(n)?.short ?? n} ${s[id] ? `${s[id].subsidy}×${s[id].basis === "upstream" ? ` (upstream ${s[id].id})` : ""}` : "none"}`);
    log(`${id.padEnd(15)} $${m.input} / $${m.cachedInput} / $${m.output} per 1M · site ${sites.join(" · ")} · as of ${m.asOf}`);
  }
  for (const [n, s] of Object.entries(out.sites)) for (const id of Object.keys(out.models)) if (!s[id]) log(`warning: no ${n} row for ${id}; measured ÷ site will be empty`);
}

// ---------------------------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------------------------

// Web search stays at Codex's default. With web_search="disabled" the tool list differs from every
// default Codex session, and follow-up calls lost their whole cached prefix (12 of 328 calls against
// 0 of 441 with the default tool list, docs/CODEX-CACHE-MISSES.md). The sandbox keeps the network off.
// disableWebSearch: api-check only, which needs those zero-cached calls to see how they are billed.
export function codexArgs({ dir, sandbox, model, effort, lastFile, disableWebSearch = false }) {
  const args = ["exec", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-s", sandbox, "-C", dir, "-m", model, "-c", `model_reasoning_effort="${effort}"`];
  if (disableWebSearch) args.push("-c", `web_search="disabled"`);
  if (sandbox === "workspace-write") {
    args.push("-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true");
  }
  args.push("--json");
  if (lastFile) args.push("-o", lastFile);
  args.push("-");
  return args;
}

/**
 * `codex exec resume <session> -` with the run's model and effort; resume takes no -s / -C, so the
 * sandbox goes in as config and the child starts in the session's folder.
 */
export function resumeArgs({ sessionId, model, effort, lastFile }) {
  const args = ["exec", "resume", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "-m", model, "-c", `model_reasoning_effort="${effort}"`, "-c", `sandbox_mode="read-only"`, "--json"];
  if (lastFile) args.push("-o", lastFile);
  args.push(sessionId, "-");
  return args;
}

const activeChildren = new Set();
let interrupted = 0;

function runCodex(bin, args, prompt, { timeoutMs, logFile, cwd = undefined, env = undefined, watch = null }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], cwd, env });
    // watch(): true stops the own child (api-check's --max-usd)
    let stopped = false;
    const poll = watch
      ? setInterval(() => {
          if (!stopped && watch()) {
            stopped = true;
            child.kill("SIGTERM"); // own child only
          }
        }, 2000)
      : null;
    activeChildren.add(child);
    const out = fs.createWriteStream(logFile);
    let stderr = "";
    let threadId = null;
    let buf = "";
    child.stdout.on("data", (d) => {
      out.write(d);
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const m = line.match(/"thread_id"\s*:\s*"([^"]+)"/);
        if (m && !threadId) threadId = m[1];
      }
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM"); // own child only
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      out.end();
      activeChildren.delete(child);
      resolve({ code, signal, stderr, threadId, timedOut: signal === "SIGTERM" && !interrupted && !stopped, stopped });
    });
    child.stdin.end(prompt);
  });
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files || {})) {
    const p = path.join(dir, rel);
    if (!RF.isUnder(p, dir)) throw new Error(`starter file outside task dir: ${rel}`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

function sessionsUnder(dir, sinceMs) {
  return RF.listRolloutFiles(SESSIONS_DIR, sinceMs)
    .map((f) => RF.parseRolloutFile(f))
    .filter((s) => RF.isUnder(s.cwd, dir));
}

function lastRateEvent(sessions) {
  let best = null;
  for (const s of sessions) for (const e of s.events) if (e.rate && (!best || e.ts > best.ts)) best = e;
  return best;
}
const lastRate = (sessions) => lastRateEvent(sessions)?.rate || null;

const numOpt = (a, k) => (a[k] == null ? null : Number(a[k]));

/** Every path a run tag uses: run folder, work folder, result file (kits/lib/tags.mjs). */
const tagPaths = (t) => [path.join(RUNS_DIR, t), path.join(WORK_BASE, t), path.join(RESULTS_DIR, `${t}.json`)];

function saveManifest(dir, m) {
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
}

async function cmdRun(a) {
  const arm = armKey(a.arm);
  if (!arm) fail(`--arm ${Object.keys(ARMS).join(" | ")}`);
  const cfg = ARMS[arm];
  if (a["target-pp"] != null) fail(`--target-pp is gone: the run stops at --precision (default 0.1) or --max-pct points of the weekly meter (default ${WEEKLY_CAP})`);
  if (a.window != null) fail(`--window is gone: the run tests the 5h and weekly meters and stops at --precision (default 0.1) or --max-pct weekly points (default ${WEEKLY_CAP})`);
  const cacheMode = a["cache-mode"] == null ? "resume" : String(a["cache-mode"]);
  if (!["resume", "fresh"].includes(cacheMode)) fail("--cache-mode resume | fresh");
  const effort = a.effort || cfg.effort;
  const model = a.model || DEFAULT_MODEL;
  if (model === true || !MODEL_SLUG.test(model)) fail("--model <slug>, e.g. gpt-6.2-astra");
  // --max-weekly: the old name of --ceiling-pct
  const maxWeekly = Number(a["ceiling-pct"] ?? a["max-weekly"] ?? DEFAULT_CEILING_PCT);
  const precision = Number(a.precision ?? DEFAULT_PRECISION);
  // cap: --max-pct, else 2.5% of a month of the plan's allowance, 10 points of the weekly meter
  // (kits/lib/stop.mjs capFor), whole-% or decimal
  const maxOpt = a["max-pct"] != null ? Number(a["max-pct"]) : null;
  let maxPct = maxOpt ?? WEEKLY_CAP;
  const idleMin = Number(a["idle-min"] ?? DEFAULT_IDLE_MIN);
  const settleMin = Number(a["settle-min"] ?? DEFAULT_SETTLE_MIN);
  const timeoutMs = Number(a["task-timeout-min"] ?? 25) * 60000;
  if (cfg.weights && maxOpt != null) fail(`--max-pct is for arms A and B: weight arms take --arm-points (default ${ARM_POINTS_5H} points of the 5h meter; ${ARM_POINTS_WEEKLY} of the weekly meter without one)`);
  if (!cfg.weights && a["arm-points"] != null) fail("--arm-points is for the weight arms (cache, input, output, reasoning): arms A and B take --max-pct");
  const armOpt = cfg.weights && a["arm-points"] != null ? Number(a["arm-points"]) : null;
  if (armOpt != null && !(armOpt > 0)) fail("--arm-points: a number above 0");
  const set = typeof a.set === "string" ? a.set : new Date().toISOString().slice(0, 10);
  if (!/^[\w.-]+$/.test(set)) fail("--set: letters, digits, . _ - only");
  const asked = { parallel: numOpt(a, "parallel"), maxHours: numOpt(a, "max-hours"), maxPct, armPoints: armOpt };
  if (asked.parallel != null && !(Number.isInteger(asked.parallel) && asked.parallel >= 1 && asked.parallel <= MAX_PARALLEL)) fail(`--parallel 1 to ${MAX_PARALLEL}`);
  if (!(precision > 0 && precision < 1)) fail("--precision: a fraction between 0 and 1, e.g. 0.1");
  if (!(maxPct > 0)) fail("--max-pct: a number above 0");
  if (!(maxWeekly > 0 && maxWeekly <= 100)) fail("--ceiling-pct: a number from 0 to 100");
  if (asked.maxHours != null && !(asked.maxHours > 0)) fail("--max-hours: a number above 0");
  // a path is made absolute: resumed calls start in the stream's folder
  const bin = typeof a.codex === "string" ? (a.codex.includes("/") ? path.resolve(a.codex) : a.codex) : "codex";
  if (a.tag != null && (typeof a.tag !== "string" || !/^[\w.-]+$/.test(a.tag))) fail("--tag: letters, digits, . _ - only");
  const dry = !!a["dry-run"];
  const taskAt = (n) => {
    if (cfg.weights) {
      const id = `${arm}-${String(n + 1).padStart(4, "0")}`;
      if (arm === "cache") return { id, n, prompt: cacheMode === "fresh" ? cacheFresh(tag, n) : armPrompt("cache", tag, n), files: {}, round: 1 };
      return { id, n, prompt: armPrompt(arm, tag, n), files: {}, round: 1 };
    }
    if (arm === "A") {
      const base = TASKS_A[n % TASKS_A.length];
      const round = Math.floor(n / TASKS_A.length) + 1;
      return { ...base, id: `r${round}-${base.id}`, round };
    }
    return { ...taskB(n), round: 1 };
  };
  const pingArgs = (dir) => codexArgs({ dir, sandbox: "read-only", model, effort, lastFile: null });
  const PING = "Reply with the single word ok.";

  const prices = loadPrices();
  let price;
  try {
    price = priceFor(prices, model);
  } catch (err) {
    fail(err.message);
  }
  // Plan before any call: --plan, else the newest local meter reading, else Plus. Checked again
  // on the first ping's reading.
  const pre = latestReading(Date.now() - READING_LOOKBACK_MS);
  let plan;
  try {
    plan = resolvePlan({ planTypes: a.plan ? [] : typesOf(pre), requested: a.plan ?? null }) || planById(DEFAULT_PLAN_ID);
  } catch (err) {
    fail(err.message);
  }
  if (planFee(plan) == null) fail(`${plan.name}: no monthly fee in scripts/billing-periods.mjs`);
  // without --tag: the plan and arm's first free tag (plus-A1, plus-A2, …)
  const tag = a.tag || freeTag(`${tagPart(plan.id)}-${arm}`, tagPaths);
  const runDir = path.join(RUNS_DIR, tag);
  const workRoot = path.join(WORK_BASE, tag);
  const resultFile = path.join(RESULTS_DIR, `${tag}.json`);
  let pace = pacing({ arm, plan, model, prices, ...asked });
  // arms A and B: only the weekly meter decides; Plus's 5h meter is reported. Weight arms: a fixed
  // budget on the 5h meter (weekly where the plan has none), the other meter reported
  // a precision stop waits for one full cycle of arm A's tasks (arm B and the weight arms repeat one prompt shape)
  const cycleLength = arm === "A" ? TASKS_A.length : cfg.weights ? ARM_CYCLE[arm] ?? 1 : 1;
  const stopText = (fine) =>
    cfg.weights
      ? `+${pace.armPoints} pp of the ${pace.stopWindow} meter, ${CAP_SLACK_TEXT} · ceiling ${maxWeekly}% weekly${fine ? ` · ${pace.stopWindow === "5h" ? "weekly" : "5h"} meter reported` : ""}`
      : `${precisionText(precision, "weekly meter", cycleLength)}, or +${maxPct} pp of the weekly meter, ${CAP_SLACK_TEXT}, or ${pace.maxHours} h · ceiling ${maxWeekly}%${fine ? " · 5h meter reported" : ""}`;
  const paceLine = (p, fine) =>
    `plan       ${plan.name} · $${planFee(plan)}/month · ${p.usdPerPp ? `site $${p.usdPerPp.toFixed(2)}/weekly pp` : "no site value"}\n` +
    `stop       ${stopText(fine)}\n` +
    `pacing     ${p.parallel} parallel${p.est ? ` · ${cfg.weights ? `about ${p.est.hours} h, ` : "at most "}${p.est.pp5h != null ? `+${p.est.pp5h} pp 5h ≈ ` : ""}+${p.est.pp} pp weekly${cfg.weights ? "" : ` (+${p.est.pp + CAP_SLACK_PP} with the cycle slack)`}, API $${p.est.usd}` : ""}` +
    (cfg.weights
      ? `\nset        ${set}`
      : `\nlongest    ${hm(longestMin(p, idleCheckMin(settleMin, idleMin)))}, ${idleCheckMin(settleMin, idleMin)} min of idle checks included${fine ? " · a 5-hour pause adds up to 5 h" : ""}`);

  if (dry) {
    log(`dry run · arm ${arm} (${cfg.label}) · tag ${tag} · model ${model} · effort ${effort}`);
    log(paceLine(pace, plan.id === "plus"));
    log(`prices     ${model} $${price.input} / $${price.cachedInput} / $${price.output} per 1M (input / cached / output), as of ${price.asOf ?? prices.asOf}`);
    log(`tag        ${tagLine(tag, tagPaths, !!a.overwrite)}`);
    log(`work dir   ${workRoot}`);
    log(`run dir    ${runDir}`);
    log(`result     ${resultFile}`);
    if (cfg.weights) log(`workload   arms v${ARM_WORKLOAD_VERSION} ${armWorkloadHash()} · ${cfg.label}${arm === "cache" ? ` · ${cacheMode}` : ""}`);
    else log(`workload   v${WORKLOAD_VERSION} ${workloadHash()}${arm === "B" ? ` · ${B_ROWS} CSV rows per prompt` : ` · ${TASKS_A.length} tasks, repeated in rounds until the stop`}`);
    log(`\nidle check (before and after): ping, ${settleMin} min, ping, ${idleMin} min, ping`);
    log(`  echo ${sq(PING)} | ${bin} ${pingArgs(path.join(workRoot, "ping")).map(sq).join(" ")}`);
    if (arm === "cache" && cacheMode === "resume") {
      const dir = path.join(workRoot, "stream-1");
      const first = cacheFirst(tag);
      log(`\nstream 1, first call · prompt ${first.length} chars`);
      log(`  ${bin} ${codexArgs({ dir, sandbox: cfg.sandbox, model, effort, lastFile: path.join(runDir, "logs", "stream-1-0.last.txt") }).map(sq).join(" ")}  < prompt`);
      log(`  prompt: … ${first.slice(-80).replace(/\n/g, " ")}`);
      for (let n = 0; n < 2; n++) {
        const t = taskAt(n);
        log(`\ncall ${t.id} · in ${dir} · prompt ${t.prompt.length} chars`);
        log(`  ${bin} ${resumeArgs({ sessionId: "<stream 1 session id>", model, effort, lastFile: path.join(runDir, "logs", `${t.id}.last.txt`) }).map(sq).join(" ")}  < prompt`);
        log(`  prompt: ${t.prompt}`);
      }
      log(`\n… ${pace.parallel} stream(s), each one session resumed up to ${CACHE_TURNS_PER_SESSION} times, until ${stopText(plan.id === "plus").split(" · ")[0]}. No calls made.`);
      return;
    }
    for (let n = 0; n < 3; n++) {
      const t = taskAt(n);
      const dir = path.join(workRoot, t.id);
      log(`\ntask ${t.id}${Object.keys(t.files).length ? ` · starter files: ${Object.keys(t.files).join(", ")}` : ""} · prompt ${t.prompt.length} chars`);
      log(`  ${bin} ${codexArgs({ dir, sandbox: cfg.sandbox, model, effort, lastFile: path.join(runDir, "logs", `${t.id}.last.txt`) }).map(sq).join(" ")}  < prompt`);
      log(`  prompt: ${t.prompt.split("\n")[0].slice(0, 160)}${t.prompt.length > 160 ? " …" : ""}`);
    }
    log(`\n… then more tasks, ${pace.parallel} at a time, until ${stopText(plan.id === "plus").split(" · ")[0]}. No calls made.`);
    return;
  }

  claimTag({ tag, pathsOf: tagPaths, overwrite: !!a.overwrite, fail, log });
  const v = codexVersion(bin);
  if (!v) fail(`codex not found (${bin})`);
  const { others: procs, launcher } = agentProcesses();
  if (procs.length && !a.force) fail(`close these first (or pass --force): ${procs.map((p) => `${p.kind} pid ${p.pid}`).join(", ")}`);
  if (launcher.length) log(launcherLine("Codex"));
  fs.mkdirSync(workRoot, { recursive: true });
  if (spawnSync("git", ["-C", workRoot, "rev-parse"], { stdio: "ignore" }).status === 0) fail(`${workRoot} is inside a git repository`);
  fs.mkdirSync(path.join(runDir, "logs"), { recursive: true });

  const startMs = Date.now();
  const m = {
    schema: RF.RUN_SCHEMA,
    kitVersion: KIT_VERSION,
    tag,
    arm,
    label: cfg.label,
    model,
    effort,
    sandbox: cfg.sandbox,
    codexVersion: v,
    workload: cfg.weights ? { version: `arms-${ARM_WORKLOAD_VERSION}`, hash: armWorkloadHash() } : { version: WORKLOAD_VERSION, hash: workloadHash() },
    plan: { id: plan.id, name: plan.name, feeUsd: planFee(plan), planType: null },
    siteData: pricesSiteData(),
    ...(arm === "cache" ? { cacheMode } : {}),
    ...(cfg.weights ? { set } : {}),
    stopRule: cfg.weights ? ruleRecord({ precision, maxPct: pace.armPoints, window: pace.stopWindow, cycleLength, capOnly: true }) : ruleRecord({ precision, maxPct, window: "weekly", cycleLength, extra: { maxHours: pace.maxHours } }),
    maxHours: pace.maxHours,
    parallel: pace.parallel,
    maxWeeklyPct: maxWeekly,
    root: workRoot,
    startedAt: nowIso(),
    endedAt: null,
    concurrentCodex: procs.map((p) => ({ kind: p.kind })),
    launcher: launcher.map((p) => ({ kind: p.kind })),
    idle: [],
    tasks: [],
    pauses: [],
    stopReason: null,
  };
  saveManifest(runDir, m);
  log(`run ${tag} · arm ${arm} (${cfg.label}) · ${model} ${effort}`);
  log(`work dir ${workRoot}`);
  log(`run dir  ${runDir}`);
  log(`result   ${resultFile}`);

  process.on("SIGINT", () => {
    interrupted++;
    if (interrupted === 1) {
      log("\nstopping after the current call; Ctrl-C again to quit now");
      for (const c of activeChildren) c.kill("SIGTERM"); // own children only
    } else process.exit(130);
  });

  const ping = async (label) => {
    const dir = path.join(workRoot, "ping");
    fs.mkdirSync(dir, { recursive: true });
    const r = await runCodex(bin, pingArgs(dir), PING, { timeoutMs: 5 * 60000, logFile: path.join(runDir, "logs", `ping-${label}.jsonl`) });
    if (r.code !== 0 && !interrupted) fail(`ping failed (exit ${r.code}):\n${r.stderr.slice(-2000)}`);
    return nowIso();
  };
  const idleCheck = async (phase) => {
    log(`idle check (${phase}): ${settleMin + idleMin} min`);
    await ping(`${phase}-0`);
    await sleep(settleMin * 60000);
    if (interrupted) return;
    const start = await ping(`${phase}-1`);
    await sleep(idleMin * 60000);
    if (interrupted) return;
    const end = await ping(`${phase}-2`);
    m.idle.push({ phase, start, end });
    saveManifest(runDir, m);
    const rate = lastRate(sessionsUnder(path.join(workRoot, "ping"), startMs));
    log(`  ${fmtRate(rate)}`);
  };

  await idleCheck("before");
  const firstEv = lastRateEvent(sessionsUnder(workRoot, startMs));
  const first = firstEv?.rate;
  // the ping's reading decides the plan; pacing follows it
  try {
    const seen = resolvePlan({ planTypes: typesOf(firstEv), requested: a.plan ?? null });
    if (seen && seen.id !== plan.id) {
      plan = seen;
      if (planFee(plan) == null) fail(`${plan.name}: no monthly fee in scripts/billing-periods.mjs`);
      pace = pacing({ arm, plan, model, prices, ...asked });
    }
  } catch (err) {
    fail(err.message);
  }
  const has5h = !!first?.windows?.["5h"];
  // weight arms stop on the 5h meter when the reading has one
  const stopWindow = cfg.weights && has5h ? "5h" : "weekly";
  if (cfg.weights && pace.stopWindow !== stopWindow) pace = pacing({ arm, plan, model, prices, ...asked, stopWindow });
  const fine = cfg.weights ? (stopWindow === "5h" ? "weekly" : null) : has5h ? "5h" : null;
  m.stopRule.fineWindow = fine;
  if (cfg.weights) Object.assign(m.stopRule, { window: stopWindow, maxPct: pace.armPoints });
  else Object.assign(m.stopRule, { maxHours: pace.maxHours });
  Object.assign(m, { plan: { id: plan.id, name: plan.name, feeUsd: planFee(plan), planType: first?.planType ?? null }, maxHours: pace.maxHours, parallel: pace.parallel });
  saveManifest(runDir, m);
  log(paceLine(pace, !!fine));
  const parallel = pace.parallel;
  const w0 = first?.windows?.weekly?.pct;
  if (w0 == null) fail("no weekly reading after the ping");
  if (cfg.weights) {
    maxPct = pace.armPoints;
    const fh0 = first?.windows?.["5h"]?.pct;
    if (stopWindow === "5h" && fh0 > ARM_START_5H_MAX) fail(`5h at ${fh0}%: start a weight arm at ${ARM_START_5H_MAX}% or less; run after the 5h reset`);
    const weeklyPp = stopWindow === "5h" ? Math.ceil(maxPct / FIVE_H_PER_WEEKLY) : maxPct;
    if (w0 + weeklyPp > maxWeekly) fail(`weekly at ${w0}%: +${weeklyPp} pp would pass ${maxWeekly}%`);
  } else {
    maxPct = capFor({ option: maxOpt, window: "weekly", values: [w0] });
    m.stopRule.maxPct = maxPct;
    if (w0 + maxPct > maxWeekly) fail(`weekly at ${w0}%: +${maxPct} pp would pass ${maxWeekly}%`);
  }
  // the rule's readings start at the ping's reading; parsed rollouts are kept while their size holds
  const parsed = new Map();
  const runSessions = () =>
    RF.listRolloutFiles(SESSIONS_DIR, startMs)
      .map((f) => {
        const size = fs.statSync(f).size;
        const c = parsed.get(f);
        if (c && c.size === size) return c.s;
        const s = RF.parseRolloutFile(f);
        parsed.set(f, { size, s });
        return s;
      })
      .filter((s) => RF.isUnder(s.cwd, workRoot));
  const stopNow = () => {
    const r = codexStop({ sessions: runSessions(), prices, model, fromMs: firstEv.ts, precision, maxPct: cfg.weights ? pace.armPoints : maxOpt, cycle: { length: cycleLength, taskEnds: m.tasks.filter((t) => t.endedAt).map((t) => Date.parse(t.endedAt)) }, stopWindow, capOnly: !!cfg.weights });
    updateRule(m.stopRule, r);
    if (r.maxPct != null) maxPct = r.maxPct;
    return r;
  };
  const st = { ts: firstEv.ts, weekly: w0, fiveH: first?.windows?.["5h"]?.pct ?? null, maxTask5h: 0, failures: 0, rule: { stop: false, usedPp: 0, halfWidth: null, steps: 0, weeklySteps: 0, window: stopWindow } };
  let pauseUntil = null;
  let n = 0;
  const loopStart = Date.now();
  // cache arm (resume): one session per stream, resumed with a one-word question per call
  const streams = Array.from({ length: parallel }, (_, s) => ({ s: s + 1, dir: path.join(workRoot, `stream-${s + 1}`), sessionId: null, turns: 0, busy: false, sessions: 0 }));

  const runTask = async (t, idx) => {
    const resume = arm === "cache" && cacheMode === "resume";
    const stream = resume ? streams.find((x) => !x.busy) : null;
    if (stream) stream.busy = true;
    const dir = stream ? stream.dir : path.join(workRoot, t.id);
    fs.mkdirSync(dir, { recursive: true });
    writeFiles(dir, t.files);
    const tStart = Date.now();
    const rec = { id: t.id, dir, startedAt: nowIso(), endedAt: null, exit: null, threadId: null, ...(stream ? { stream: stream.s } : {}) };
    m.tasks.push(rec);
    saveManifest(runDir, m);
    const lastFile = path.join(runDir, "logs", `${t.id}.last.txt`);
    const logFile = path.join(runDir, "logs", `${t.id}.jsonl`);
    let r;
    if (stream && stream.sessionId && stream.turns < CACHE_TURNS_PER_SESSION) {
      r = await runCodex(bin, resumeArgs({ sessionId: stream.sessionId, model, effort, lastFile }), t.prompt, { timeoutMs, logFile, cwd: dir });
      rec.resumed = true;
      stream.turns++;
    } else if (stream) {
      // new session: the long prefix, then resumes of it
      r = await runCodex(bin, codexArgs({ dir, sandbox: cfg.sandbox, model, effort, lastFile }), cacheFirst(tag), { timeoutMs, logFile });
      stream.sessionId = r.code === 0 ? r.threadId : null;
      stream.turns = 0;
      stream.sessions++;
      rec.first = true;
    } else r = await runCodex(bin, codexArgs({ dir, sandbox: cfg.sandbox, model, effort, lastFile }), t.prompt, { timeoutMs, logFile });
    if (stream) stream.busy = false;
    rec.endedAt = nowIso();
    rec.exit = r.timedOut ? "timeout" : r.code;
    rec.threadId = r.threadId;
    const ss = sessionsUnder(dir, tStart);
    // a resumed rollout holds the session's earlier calls too: count this call's events only
    const priced = RF.priceTimeline(RF.buildTimeline(ss, { fromMs: cfg.weights ? tStart : null }).events, prices.models, model);
    const usd = priced.length ? priced[priced.length - 1].ca : 0;
    rec.calls = priced.filter((e) => e.kind === "call").length;
    rec.usd = RF.round(usd, 6);
    if (cfg.weights) {
      const c = priced.filter((e) => e.kind === "call");
      const inTok = c.reduce((s, e) => s + e.priced.tokens.input, 0);
      rec.cachedShare = inTok > 0 ? RF.round(c.reduce((s, e) => s + e.priced.tokens.cached, 0) / inTok, 4) : null;
    }
    saveManifest(runDir, m);
    // parallel tasks finish out of order: only a reading newer than the last one moves the counters
    const ev = lastRateEvent(ss);
    const rate = ev?.rate;
    const wk = rate?.windows?.weekly;
    const fh = rate?.windows?.["5h"];
    if (ev && ev.ts > st.ts) {
      st.ts = ev.ts;
      if (wk) st.weekly = wk.pct;
      if (fh) {
        if (st.fiveH != null && fh.pct >= st.fiveH) st.maxTask5h = Math.max(st.maxTask5h, fh.pct - st.fiveH);
        st.fiveH = fh.pct;
      }
      // a new reading: refit
      st.rule = stopNow();
      saveManifest(runDir, m);
    }
    const hours = (Date.now() - loopStart) / 3600000;
    const used = st.rule.usedPp ?? 0;
    const rateH = used > 0 ? used / hours : null;
    const etaCap = rateH ? (cfg.weights ? ((maxPct - used) / rateH) * 60 : Math.min(((maxPct - used) / rateH) * 60, Math.max((pace.maxHours - hours) * 60, 0))) : null;
    const hw = st.rule.halfWidth == null ? "no interval yet" : `±${Math.round(st.rule.halfWidth * 1000) / 10}%`;
    log(`${hhmm(Date.now())} ${t.id.padEnd(16)} exit ${String(rec.exit).padEnd(7)} calls ${String(rec.calls).padStart(3)}  $${usd.toFixed(3).padStart(7)}  ${st.fiveH != null ? `5h ${st.fiveH}%  ` : ""}weekly ${st.weekly}%  +${RF.round(used, 2)}/${maxPct} pp  ${hw} (${st.rule.steps} steps, ${st.rule.window})${rec.cachedShare != null && arm === "cache" ? `  cached ${Math.round(100 * rec.cachedShare)}%` : ""}${etaCap != null && etaCap > 0 ? `  cap in ~${Math.round(etaCap)} min` : ""}`);
    if (arm === "cache" && idx === 4 && rec.cachedShare != null && rec.cachedShare < 0.8) log(`  cached ${Math.round(100 * rec.cachedShare)}% of input: below 80%; stop with Ctrl-C and rerun with --cache-mode fresh if it stays there`);
    if (interrupted || m.stopReason) return;
    if (rec.exit !== 0) {
      st.failures++;
      if (r.stderr.trim()) log(`  stderr: ${r.stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`);
      if (rec.calls === 0 && idx === 0) {
        m.stopReason = "first task made no calls";
        return;
      }
    } else st.failures = 0;
    if (st.failures >= 3) m.stopReason = "3 failed tasks in a row";
    else if (st.rule.stop) m.stopReason = st.rule.reason;
    else if (st.weekly >= maxWeekly) m.stopReason = `weekly at ${st.weekly}%`;
    else if (!cfg.weights && hours >= pace.maxHours && st.rule.weeklySteps >= MIN_STOP_STEPS) m.stopReason = `${pace.maxHours} h cap reached with ${st.rule.weeklySteps} weekly steps`;
    else if (!pauseUntil && fiveHourPause(st.fiveH != null ? { pct: st.fiveH } : null, st.maxTask5h * parallel, rate?.reachedType)) {
      pauseUntil = (fh?.resetsAt ? fh.resetsAt * 1000 : Date.now() + 3600000) + 60000;
      log(`5h at ${st.fiveH}% (largest task +${st.maxTask5h} pp): paused until ${hhmm(pauseUntil)}`);
      m.pauses.push({ from: nowIso(), until: new Date(pauseUntil).toISOString() });
      saveManifest(runDir, m);
    }
  };

  const running = new Set();
  while (!interrupted && !m.stopReason) {
    while (running.size < parallel && !pauseUntil && !interrupted && !m.stopReason) {
      const idx = n++;
      const p = runTask(taskAt(idx), idx).finally(() => running.delete(p));
      running.add(p);
    }
    if (running.size) await Promise.race(running);
    else if (pauseUntil) {
      while (Date.now() < pauseUntil && !interrupted) await sleep(Math.min(60000, pauseUntil - Date.now()));
      pauseUntil = null;
      st.fiveH = null;
    }
  }
  await Promise.all(running);
  // tasks still running at another stop add readings: refit on everything the run did
  if (m.tasks.length && !m.stopRule.reached) stopNow();
  if (interrupted) m.stopReason = "interrupted";
  else await idleCheck("after");
  m.endedAt = nowIso();
  saveManifest(runDir, m);
  if (!cfg.weights && !m.stopRule.reached && m.tasks.length) log(`low precision: ${lowPrecisionReason({ precision, ...m.stopRule }).short}`);

  // other Codex sessions during the run (ids only)
  const all = RF.listRolloutFiles(SESSIONS_DIR, startMs).map((f) => RF.parseRolloutFile(f));
  const tl = RF.buildTimeline(all, { root: workRoot, fromMs: startMs, toMs: Date.now() });
  m.otherSessions = tl.otherSessions;
  // web search is available to the tasks; a run that used it is flagged, the tasks never need it
  const own = all.filter((s) => RF.isUnder(s.cwd, workRoot));
  m.webSearch = { tool: "default", calls: own.reduce((n, s) => n + (s.webCalls || 0), 0), sessions: own.filter((s) => s.webCalls > 0).length };
  if (m.webSearch.calls) log(`web search used: ${m.webSearch.calls} calls in ${m.webSearch.sessions} sessions`);
  // follow-up calls with no cached tokens (kits/lib/misses/health.mjs); analyse flags cache_loss
  m.cacheHealth = RF.cacheHealthOfCalls(tl.events);
  if (m.cacheHealth.followUpCalls) log(`follow-up calls ${m.cacheHealth.followUpCalls} · zero-cached ${m.cacheHealth.zeroCachedFollowUpCalls} · miss ÷ resent ${pct(m.cacheHealth.missPerResent)}`);
  saveManifest(runDir, m);
  // copy the run's rollouts
  const dest = path.join(runDir, "rollouts");
  fs.mkdirSync(dest, { recursive: true });
  for (const s of all.filter((s) => RF.isUnder(s.cwd, workRoot))) fs.copyFileSync(s.file, path.join(dest, path.basename(s.file)));
  log(`\nstopped: ${m.stopReason}`);
  analyseAndWrite({ run: tag });
  log(`run ${tag} · result ${resultFile}`);
}

// ---------------------------------------------------------------------------------------------
// smoke
// ---------------------------------------------------------------------------------------------

/** Raw field names in a rollout file: token usage objects and rate_limits (names only). */
function rolloutFieldNames(file) {
  const usage = new Set();
  const meter = new Set();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { usage: [], meter: [] };
  }
  for (const line of text.split("\n")) {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const p = o?.payload;
    if (o?.type !== "event_msg" || p?.type !== "token_count") continue;
    for (const k of Smoke.fieldNames(p.info?.last_token_usage || p.info?.total_token_usage)) usage.add(k);
    for (const k of Smoke.fieldNames(p.rate_limits)) meter.add(k);
  }
  return { usage: [...usage], meter: [...meter] };
}

function loadPricesOrNull() {
  return PRICES?.prices ?? null;
}

/**
 * Per-call and per-task usage of a rollout: last_token_usage of each token_count whose
 * total_token_usage grew, and the final total_token_usage (minus the first one's starting point).
 */
export function rolloutTurnUsage(text) {
  const kinds = (u) => {
    const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
    return { uncached: n(u.input_tokens) - n(u.cached_input_tokens), cached: n(u.cached_input_tokens), cacheWrite: n(u.cache_write_input_tokens), output: n(u.output_tokens), reasoning: n(u.reasoning_output_tokens) };
  };
  const perCall = [];
  let prev = null;
  let total = null;
  for (const line of String(text).split("\n")) {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const info = o?.type === "event_msg" && o.payload?.type === "token_count" ? o.payload.info : null;
    if (!info?.total_token_usage) continue;
    const t = info.total_token_usage;
    if (prev && Number(t.total_tokens) <= Number(prev.total_tokens)) continue;
    if (info.last_token_usage) perCall.push(kinds(info.last_token_usage));
    prev = t;
    total = kinds(t);
  }
  return { perCall: perCall.length ? perCall : null, perTask: total };
}

/** tool, sandbox, turn-calls, turn-usage and misses steps of the smoke check from the tool task run. */
function smokeToolSteps(S, tool, { fields, prices }) {
  const ids = ["tool", "sandbox", "turn-calls", "turn-usage", "misses"];
  if (!tool) {
    for (const id of ids) S.add(id, "skipped", "the prompt did not run");
    return;
  }
  const { r } = tool;
  const sandboxErr = /bwrap|bubblewrap|landlock|seccomp|sandbox/i.test(r.stderr || "");
  const hint = process.platform === "linux" && sandboxErr ? "the workspace-write sandbox did not start: install bubblewrap (dnf install bubblewrap / apt install bubblewrap) and allow unprivileged user namespaces" : r.timedOut ? "timed out after 10 min" : "";
  const t = Smoke.toolCheck({ reply: tool.reply, dir: tool.dir, exitOk: r.code === 0, hint });
  S.add("tool", t.status, t.reason);
  // the existing confinement checks: the rollout's cwd is the task folder, nothing outside changed
  const outside = [...tool.outside];
  if (!tool.sessions.length) outside.push("no rollout with the task folder as its cwd");
  const sb = Smoke.sandboxCheck({ outside, warnings: process.platform === "linux" && sandboxErr && !fs.existsSync(path.join(tool.dir, Smoke.TOOL_FILE)) ? [hint] : [], what: `the ${ARMS.A.sandbox} sandbox` });
  S.add("sandbox", sb.status, sb.reason);
  for (const s of tool.sessions) {
    const f = rolloutFieldNames(s.file);
    fields.usage.push(...f.usage);
    fields.meter.push(...f.meter);
  }
  const calls = tool.sessions.flatMap((s) => s.events.filter((e) => e.kind === "call"));
  const tc = tool.sessions.length ? Smoke.turnCalls(calls.length) : { status: "fail", reason: "no rollout for the tool task in the Codex sessions folder" };
  S.add("turn-calls", tc.status, tc.reason);
  if (tool.sessions.length) {
    const parts = tool.sessions.map((s) => rolloutTurnUsage(fs.readFileSync(s.file, "utf8")));
    const perCall = parts.flatMap((p) => p.perCall || []);
    const perTask = parts.every((p) => p.perTask) ? Smoke.sumUsage(parts.map((p) => p.perTask)) : null;
    const tu = Smoke.turnUsage({ perCall: perCall.length ? perCall : null, perTask });
    S.add("turn-usage", tu.status, tu.reason);
  } else S.add("turn-usage", "fail", "no rollout for the tool task");
  // within-turn miss split (misses.mjs) on the tool task's own calls: counts only
  if (!tool.sessions.length) S.add("misses", "skipped", "no rollout for the tool task");
  else if (!tool.sessions.some((s) => s.hasTurns)) S.add("misses", "skipped", "no turn ids in the rollout (token_usage_record): update the Codex CLI");
  else if (!prices) S.add("misses", "fail", "no prices: pass --site <path to combined.json>");
  else {
    try {
      const m = MS.scanMisses({ sessions: tool.sessions, prices, excludeRoots: [] });
      const follow = calls.filter((e) => e.turnCall > 0);
      const missed = follow.filter((e) => e.miss > 0).length;
      if (m.overall.unpricedCalls) S.add("misses", "fail", `the model has no price in the site data: run \`node kits/codex/scripts/codex-quota.mjs prices --models <model>\``);
      else S.add("misses", "pass", `split computed: ${missed} of ${follow.length} follow-up calls with a within-turn miss`);
    } catch (e) {
      S.add("misses", "fail", `split failed: ${e.message}`);
    }
  }
}

/**
 * One `codex exec` of a one-line prompt in a throwaway folder, with the idle-ping command shape
 * (read-only sandbox, the run's model and effort), then the tool task (Smoke.TOOL_PROMPT) with arm A's
 * workspace-write sandbox in a second folder; the second meter reading is the tool task's last
 * rate_limits. Writes kits/codex/results/smoke-codex-<date>.json.
 */
async function cmdSmoke(a) {
  const bin = a.codex || "codex";
  const model = typeof a.model === "string" ? a.model : DEFAULT_MODEL;
  if (!MODEL_SLUG.test(model)) fail("--model <slug>, e.g. gpt-6.2-sol");
  const effort = typeof a.effort === "string" ? a.effort : ARMS.A.effort;
  if (a.plan != null && (a.plan === true || !planById(a.plan))) fail(`--plan ${PLAN_IDS.join(" | ")}`);
  const clean = Smoke.cleaner();
  const S = Smoke.stepList();
  const fields = { usage: [], meter: [] };
  let planId = typeof a.plan === "string" ? planById(a.plan).id : null;

  const v = codexVersion(bin);
  S.add("binary", v ? "pass" : "fail", v ? `codex-cli ${v}` : "codex not found: install the Codex CLI or pass --codex <path>");
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const loggedIn = fs.existsSync(path.join(codexHome, "auth.json"));
  S.add("login", loggedIn ? "pass" : "fail", loggedIn ? "auth.json present (not opened)" : "no auth.json in the Codex home: run codex and log in");

  let run = null;
  let dir = null;
  let base = null;
  if (v) {
    const procs = otherAgentProcesses();
    if (procs.length && !a.force) fail(`close these first (or pass --force): ${procs.map((p) => `${p.kind} pid ${p.pid}`).join(", ")}`);
    fs.mkdirSync(WORK_BASE, { recursive: true });
    base = fs.mkdtempSync(path.join(WORK_BASE, "smoke-"));
    dir = path.join(base, "ping");
    fs.mkdirSync(dir);
    const startMs = Date.now();
    log(`smoke · codex exec -m ${model} · effort ${effort} · one prompt: ${Smoke.SMOKE_PROMPT}`);
    const r = await runCodex(bin, codexArgs({ dir, sandbox: "read-only", model, effort, lastFile: null }), Smoke.SMOKE_PROMPT, { timeoutMs: 5 * 60000, logFile: path.join(base, "exec.jsonl") });
    run = { r, sessions: sessionsUnder(dir, startMs) };
    S.add("prompt", r.code === 0 ? "pass" : "fail", r.timedOut ? "timed out after 5 min" : `exit ${r.code ?? r.signal}`);
  } else S.add("prompt", "skipped", "no codex binary");

  if (run) {
    const events = run.sessions.flatMap((s) => s.events);
    for (const s of run.sessions) {
      const f = rolloutFieldNames(s.file);
      fields.usage.push(...f.usage);
      fields.meter.push(...f.meter);
    }
    const calls = events.filter((e) => e.kind === "call");
    if (!run.sessions.length) S.add("usage", "fail", "no rollout file for the prompt in the Codex sessions folder");
    else if (!calls.length) S.add("usage", "fail", "no token_count event with usage in the rollout");
    else {
      const found = ["input", "cached", "output", "reasoning"].filter((k) => calls.some((c) => c.usage?.[k] > 0));
      S.add("usage", found.includes("input") && found.includes("output") ? "pass" : "fail", `parsed: ${found.join(", ") || "nothing"}`);
    }
    const seen = [...new Set(events.map((e) => e.model).filter(Boolean))];
    if (!seen.length) S.add("model", "skipped", "the rollout names no model");
    else S.add("model", seen.every((m) => m === model) ? "pass" : "fail", seen.every((m) => m === model) ? `${model} as requested` : `requested ${model}, rollout says ${seen.join(", ")}`);
    const ev = lastRateEvent(run.sessions);
    const w = ev?.rate?.windows || {};
    if (!ev) S.add("meter", "fail", "automatic: no rate_limits in the rollout");
    else if (!w.weekly) S.add("meter", "fail", `automatic: no weekly window (windows: ${Object.keys(w).join(", ") || "none"})`);
    else S.add("meter", "pass", `automatic: weekly % parsed (unit % of the weekly limit; windows ${Object.keys(w).join(", ")})`);
    S.add("meter-fields", fields.meter.length ? "pass" : "fail", fields.meter.length ? "rate_limits field names recorded" : "no rate_limits fields");
    if (ev?.rate?.planType) {
      try {
        const p = resolvePlan({ planTypes: [ev.rate.planType], requested: a.plan ?? null });
        planId = p.id;
        S.add("plan", "pass", `plan_type ${ev.rate.planType} is ${p.name}`);
      } catch (err) {
        S.add("plan", "fail", err.message);
      }
    } else S.add("plan", "skipped", "no plan_type in the rollout");
  } else for (const id of ["usage", "model", "meter", "meter-fields", "plan"]) S.add(id, "skipped", "the prompt did not run");

  // tool task: arm A's workspace-write sandbox and flags, in its own folder next to the ping's
  const firstRate = run ? lastRateEvent(run.sessions)?.rate : null;
  let tool = null;
  if (run && run.r.code === 0) {
    const tdir = path.join(base, "tool");
    fs.mkdirSync(tdir);
    const lastFile = path.join(base, "tool.last.txt");
    const watch = Smoke.outsideWatch({ base, extra: [os.homedir(), process.cwd()] });
    const startMs = Date.now();
    log(`smoke · tool task · codex exec -s ${ARMS.A.sandbox}: ${Smoke.TOOL_PROMPT}`);
    const r = await runCodex(bin, codexArgs({ dir: tdir, sandbox: ARMS.A.sandbox, model, effort, lastFile }), Smoke.TOOL_PROMPT, { timeoutMs: 10 * 60000, logFile: path.join(base, "tool.jsonl") });
    const outside = watch.check(["tool.last.txt", "tool.jsonl"]);
    let reply = "";
    try {
      reply = fs.readFileSync(lastFile, "utf8");
    } catch {}
    tool = { r, dir: tdir, reply, outside, sessions: sessionsUnder(tdir, startMs) };
  }
  smokeToolSteps(S, tool, { fields, prices: tool ? loadPricesOrNull() : null });

  // second meter reading: the tool task's last rate_limits
  const secondRate = tool ? lastRateEvent(tool.sessions)?.rate : null;
  const wk = (rate) => (rate?.windows?.weekly ? { pct: rate.windows.weekly.pct, resetsAt: rate.windows.weekly.resetsAt } : null);
  if (!tool) S.add("meter-moved", "skipped", "the tool task did not run");
  else if (!wk(firstRate)) S.add("meter-moved", "skipped", "no first weekly reading");
  else if (!wk(secondRate)) S.add("meter-moved", "fail", "no rate_limits in the tool task's rollout");
  else {
    const m = Smoke.meterMoved(wk(firstRate), wk(secondRate));
    S.add("meter-moved", m.status, m.reason);
  }
  if (base) fs.rmSync(base, { recursive: true, force: true });

  const report = Smoke.buildReport({ kit: "codex", kitDir: KIT_DIR, kitVersion: KIT_VERSION, adapter: "codex", toolVersion: v ? `codex-cli ${v}` : null, plan: planId, model, steps: S.steps, fields, critical: ["binary", "prompt"], clean, siteData: pricesSiteData() });
  const file = Smoke.writeReport(RESULTS_DIR, report);
  Smoke.printReport(report, file, log, { statusId: report.plan });
  if (report.result === "fails") process.exitCode = 1;
  return report;
}

// ---------------------------------------------------------------------------------------------
// misses
// ---------------------------------------------------------------------------------------------

/**
 * Task folders of the kit's own runs: the work folder (runs, smoke's smoke-* folders, api-check's
 * temp home) and every run manifest's root, each also by its real path (Codex may record the cwd
 * of a symlinked ~/.cache resolved).
 */
function kitRoots() {
  const roots = [WORK_BASE];
  if (fs.existsSync(RUNS_DIR)) {
    for (const d of fs.readdirSync(RUNS_DIR)) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, d, "manifest.json"), "utf8"));
        if (typeof m.root === "string" && m.root) roots.push(m.root);
      } catch {
        // not a run folder
      }
    }
  }
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  // every other kit's work roots and run manifests too (kits/lib/misses/exclude.mjs)
  return [...new Set([...roots, ...roots.map(real).filter(Boolean), ...MX.kitRoots()])];
}

/**
 * Within-turn miss share of the user's own Codex sessions in a period (misses.mjs). No calls.
 * Writes kits/codex/results/misses-<date>.json and prints the issue link.
 */
function cmdMisses(a) {
  const now = Date.now();
  let fromMs;
  let toMs;
  if (a.from != null || a.to != null) {
    fromMs = typeof a.from === "string" ? Date.parse(a.from) : NaN;
    toMs = typeof a.to === "string" ? Date.parse(a.to) : now;
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) fail("--from <ISO date> [--to <ISO date>]");
    if (typeof a.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.to)) toMs += 86400000 - 1;
  } else {
    const days = a.days == null ? MS.DEFAULT_DAYS : Number(a.days);
    if (!(Number.isInteger(days) && days >= 1 && days <= 3660)) fail("--days N: a whole number of days, 1 or more");
    toMs = now;
    fromMs = now - days * 86400000;
  }
  const dir = typeof a["sessions-dir"] === "string" ? path.resolve(a["sessions-dir"]) : SESSIONS_DIR;
  if (!fs.existsSync(dir)) fail(`no Codex sessions folder at ${dir}: run codex once, or pass --sessions-dir <folder>`);
  const prices = loadPrices();
  const files = RF.listRolloutFiles(dir, fromMs, toMs);
  const sessions = files.map((f) => RF.parseRolloutFile(f));
  const body = MS.scanMisses({ sessions, prices, priceSource: PRICES.label, fromMs, toMs, excludeRoots: kitRoots(), isExcluded: MX.excluder(), files: files.length });
  const report = MS.scrubReport({ schema: MS.MISSES_SCHEMA, kit: "codex", kitVersion: KIT_VERSION, kitCommit: Smoke.kitCommit(KIT_DIR), date: Smoke.today(), os: Smoke.osFamily(), siteData: pricesSiteData(), ...body });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `misses-${report.date}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  MS.printMisses(report, log);
  log(`\nwrote ${file}`);
  if (!report.overall.turns) log("no Codex turns with turn ids in this period: nothing to send");
  else {
    // a low-sample report is not sent: no link, only what to do
    const low = MS.lowSampleLine(report);
    if (low) {
      log(`\n${low}`);
      return report;
    }
    const { url, attach } = MS.missesIssueUrl(report);
    log(attach ? `\nOpen this link and attach ${path.basename(file)} (too long to fill in):` : "\nSend the report: open this link and press Create.");
    log(url);
  }
  return report;
}

// ---------------------------------------------------------------------------------------------
// api-check
// ---------------------------------------------------------------------------------------------

/**
 * API billing check (api-check.mjs): --rounds rounds of five arm-A tasks, web search disabled, on
 * the contributor's OPENAI_API_KEY in a temporary Codex home under the work folder
 * (CODEX_HOME=<temp>, `codex login --with-api-key` with the key on stdin); the user's Codex home
 * is never touched. Refuses a ChatGPT login, other Codex processes and a missing OPENAI_ADMIN_KEY
 * (without --no-org); stops past --max-usd of reported usage at list prices. Keys never reach the
 * agent's environment, the console or the report. Writes kits/codex/results/api-check-<date>.json.
 */
async function cmdApiCheck(a) {
  const key = process.env.OPENAI_API_KEY || "";
  const adminKey = process.env.OPENAI_ADMIN_KEY || "";
  if (!key) fail("set OPENAI_API_KEY to an OpenAI API key with credit (about $1 is spent)");
  if (!adminKey && !a["no-org"]) fail("set OPENAI_ADMIN_KEY to an admin key of the same organization (platform.openai.com/settings/organization/admin-keys), or pass --no-org (billing verdict undetermined)");
  const rounds = a.rounds == null ? AC.API_ROUNDS : Number(a.rounds);
  if (!(Number.isInteger(rounds) && rounds >= 1 && rounds <= 20)) fail("--rounds: whole number, 1–20");
  const bin = a.codex || "codex";
  const model = typeof a.model === "string" ? a.model : DEFAULT_MODEL;
  if (!MODEL_SLUG.test(model)) fail("--model <slug>, e.g. gpt-6.2-sol");
  const effort = typeof a.effort === "string" ? a.effort : ARMS.A.effort;
  const maxUsd = a["max-usd"] == null ? AC.DEFAULT_MAX_USD : Number(a["max-usd"]);
  if (!(maxUsd > 0)) fail("--max-usd: dollars, above 0");
  const prices = loadPrices();
  let price;
  try {
    price = priceFor(prices, model);
  } catch (err) {
    fail(err.message);
  }
  const v = codexVersion(bin);
  if (!v) fail("codex not found: install the Codex CLI or pass --codex <path>");
  const procs = otherAgentProcesses();
  if (procs.length && !a.force) fail(`close these first: ${procs.map((p) => `${p.kind} pid ${p.pid}`).join(", ")}`);
  const secrets = [key, adminKey].filter(Boolean);
  const scrub = (s) => secrets.reduce((t, k) => t.split(k).join("[key]"), String(s ?? ""));

  fs.mkdirSync(WORK_BASE, { recursive: true });
  const base = fs.mkdtempSync(path.join(WORK_BASE, "api-check-"));
  const home = path.join(base, "codex-home");
  fs.mkdirSync(home);
  // children: the temporary home, and no key in the agent's environment
  const env = { ...process.env, CODEX_HOME: home };
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_ADMIN_KEY;
  delete env.CODEX_API_KEY;
  const cleanup = () => fs.rmSync(base, { recursive: true, force: true });
  // the temporary home holds the key in its auth.json: removed on every way out
  process.once("exit", cleanup);
  process.once("SIGINT", () => {
    for (const c of activeChildren) c.kill("SIGTERM"); // own children only
    cleanup();
    process.exit(130);
  });
  const refuse = (msg) => {
    cleanup();
    fail(msg);
  };
  const login = spawnSync(bin, ["login", "--with-api-key"], { input: key + "\n", env, encoding: "utf8", timeout: 60000 });
  if (login.status !== 0) refuse(`codex login --with-api-key failed (exit ${login.status ?? login.signal})`);
  const status = spawnSync(bin, ["login", "status"], { env, encoding: "utf8", timeout: 60000 });
  if (!AC.isApiKeyLogin(`${status.stdout}\n${status.stderr}`)) refuse("the temporary Codex home is not logged in with an API key (codex login status names no API key, or ChatGPT): nothing run");

  const order = AC.apiRunOrder(rounds);
  log(`api-check · codex-cli ${v} · ${model} · effort ${effort} · web search disabled · ${order.length} arm-A tasks (${rounds} × ${AC.API_TASKS.length}) · stop past ${maxUsd}`);
  const sessionsDir = path.join(home, "sessions");
  const startMs = Date.now();
  const readAll = () => RF.listRolloutFiles(sessionsDir).map((f) => RF.parseRolloutFile(f));
  let summary = AC.summarizeApiRun([], prices, model);
  let stopReason = "done";
  const tasks = [];
  for (const { task: t, round, name } of order) {
    if (summary.apiUsd > maxUsd) {
      stopReason = "max_usd";
      break;
    }
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    writeFiles(dir, t.files);
    const watch = () => AC.summarizeApiRun(readAll(), prices, model).apiUsd > maxUsd;
    // web search disabled on purpose: that tool list gives the zero-cached follow-up calls whose
    // billing this check reads (docs/CODEX-CACHE-MISSES.md); measurement runs keep the default
    const r = await runCodex(bin, codexArgs({ dir, sandbox: ARMS.A.sandbox, model, effort, lastFile: null, disableWebSearch: true }), t.prompt, { timeoutMs: 25 * 60000, logFile: path.join(base, `${name}.jsonl`), env, watch });
    summary = AC.summarizeApiRun(readAll(), prices, model);
    tasks.push({ id: t.id, round, exit: r.code ?? null, stopped: !!r.stopped });
    log(`  ${name.padEnd(12)} exit ${String(r.code ?? r.signal).padEnd(7)} calls ${String(summary.calls).padStart(3)}  ${summary.apiUsd.toFixed(3)}  misses ${summary.misses.tokens}  zero-cached ${summary.zeroCached.calls}`);
    if (summary.chatgptPlanTypes.length) {
      stopReason = "chatgpt_login";
      break;
    }
    if (r.stopped || summary.apiUsd > maxUsd) {
      stopReason = "max_usd";
      break;
    }
    if (r.code !== 0 && tasks.filter((x) => x.exit !== 0).length >= 2) {
      stopReason = "codex_errors";
      break;
    }
  }
  const endMs = Date.now();
  let org = null;
  if (adminKey) {
    // give the usage API a minute to record the last calls
    if (!SCRATCH) await sleep(60000);
    org = await AC.orgUsage({ adminKey, startS: Math.floor(startMs / 1000) - 60, endS: Math.ceil(endMs / 1000) + 60, model, price, reported: summary, base: process.env.CODEX_QUOTA_OPENAI_BASE || AC.OPENAI_BASE });
  }
  cleanup();
  const billing = AC.billingVerdict(summary, org, price, { chatgptLogin: stopReason === "chatgpt_login" });
  billing.kinds = AC.kindVerdicts(summary, org, price);
  const report = MS.roundAll(MS.scrubReport(
    {
      schema: AC.API_CHECK_SCHEMA,
      kit: "codex",
      kitVersion: KIT_VERSION,
      kitCommit: Smoke.kitCommit(KIT_DIR),
      date: Smoke.today(),
      os: Smoke.osFamily(),
      codexVersion: v,
      model,
      effort,
      maxUsd,
      rounds,
      webSearch: "disabled",
      stopReason,
      minutes: Math.round((endMs - startMs) / 6000) / 10,
      tasks: tasks.map((x) => ({ id: x.id, round: x.round, exit: x.exit, stopped: x.stopped })),
      billing,
      missesReportedUncached: stopReason === "chatgpt_login" ? null : summary.missesReportedUncached,
      missShare: summary.missShare,
      calls: summary.calls,
      turns: summary.turns,
      turnsWithFollowUps: summary.turnsWithFollowUps,
      followUpCalls: summary.followUpCalls,
      followUpCallsWithMiss: summary.followUpCallsWithMiss,
      tokens: summary.tokens,
      apiUsd: summary.apiUsd,
      misses: summary.misses,
      zeroCached: summary.zeroCached,
      prices: { source: PRICES.label, asOf: price.asOf ?? prices.asOf ?? null, input: price.input, cachedInput: price.cachedInput, output: price.output },
      siteData: pricesSiteData(),
      org,
      definition: "billing.verdict: how the organization usage billed the zero-cached calls (follow-up calls reporting 0 cached and 1024+ resent tokens): uncached when the billed uncached input matches the reported one within 25% of their resent tokens, cached when it is lower by their resent tokens; missesReportedUncached: true when a follow-up call of a turn reports 1024+ of its resent prefix tokens uncached; false when 5+ follow-up calls report none; within-turn miss as in misses",
    },
    { secrets },
  ));
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `api-check-${report.date}.json`);
  fs.writeFileSync(file, scrub(JSON.stringify(report, null, 2)) + "\n");
  const sh = report.missShare == null ? "—" : `${(100 * report.missShare).toFixed(1)}%`;
  log(scrub(`\napi-check · ${stopReason} · ${report.calls} calls · ${report.turns} turns · API $${report.apiUsd.toFixed(3)} · miss share ${sh} · missesReportedUncached ${report.missesReportedUncached}`));
  if (org?.usage) log(scrub(`organization usage: uncached input ${org.usage.uncached} · requests ${org.usage.requests} · at list prices $${org.billedUsdAtList?.toFixed(3) ?? "—"}${org.costsUsd != null ? ` · costs (whole days) $${org.costsUsd.toFixed(3)}` : ""}`));
  log(scrub(AC.billingLine(billing)));
  for (const l of BC.lines({ vendor: "openai", tool: "codex", method: "a", calls: summary.calls, loggedUsd: billing.kinds.total.loggedUsd, verdicts: billing.kinds }).slice(1)) log(scrub(l));
  if (org?.usageError || org?.costsError) log(scrub(`organization usage: ${org.usageError ?? ""} ${org.costsError ?? ""}`.trim()));
  log(`\nwrote ${file}`);
  if (stopReason === "chatgpt_login") {
    log("the rollouts carry a ChatGPT plan_type: the run used a ChatGPT login and stopped; do not send this report");
    process.exitCode = 1;
    return report;
  }
  const { url, attach } = AC.apiCheckIssueUrl(report);
  // the billing check's status for OpenAI on Codex (kits/status.json billing.openai.tools.codex)
  for (const l of BillingStatus.endingLines({ vendor: "openai", name: "OpenAI", tool: "codex", url: scrub(url), attach, file, verdict: billing.kinds?.total?.verdict ?? null })) log(l);
  return report;
}

// ---------------------------------------------------------------------------------------------
// analyse
// ---------------------------------------------------------------------------------------------

function analyseAndWrite(a) {
  const prices = loadPrices();
  let manifest = null;
  let sessions;
  let root = a.root ? path.resolve(a.root) : null;
  let fromMs = a.from ? Date.parse(a.from) : null;
  let toMs = a.to ? Date.parse(a.to) : null;
  let tag = a.tag || null;
  if (a.run) {
    const mp = path.join(RUNS_DIR, a.run, "manifest.json");
    if (!fs.existsSync(mp)) fail(`${mp} not found`);
    manifest = JSON.parse(fs.readFileSync(mp, "utf8"));
    root = manifest.root;
    fromMs = Date.parse(manifest.startedAt);
    toMs = manifest.endedAt ? Date.parse(manifest.endedAt) : Date.now();
    tag = manifest.tag;
    const copies = path.join(RUNS_DIR, a.run, "rollouts");
    const files = fs.existsSync(copies) && fs.readdirSync(copies).length ? fs.readdirSync(copies).map((f) => path.join(copies, f)) : RF.listRolloutFiles(SESSIONS_DIR, fromMs, toMs);
    sessions = files.map((f) => RF.parseRolloutFile(f));
  } else if (a.dir) {
    // a folder of rollouts, searched recursively: a run's rollouts/ copy or ~/.codex/sessions
    // (narrow with --root, --from, --to)
    const dir = path.resolve(a.dir);
    if (!fs.existsSync(dir)) fail(`${dir} not found`);
    sessions = RF.listRolloutFiles(dir, fromMs, toMs).map((f) => RF.parseRolloutFile(f));
    tag ||= path.basename(dir);
  } else if (fromMs != null) {
    sessions = RF.listRolloutFiles(a["sessions-dir"] || SESSIONS_DIR, fromMs, toMs).map((f) => RF.parseRolloutFile(f));
    tag ||= `range-${new Date(fromMs).toISOString().slice(0, 16).replace(/:/g, "")}`;
  } else fail("analyse needs --run <tag>, --dir <folder> or --from <ISO> [--to <ISO>]");
  if (fromMs != null && !Number.isFinite(fromMs)) fail("--from is not a date");
  if (a.model === true || (a.model && !MODEL_SLUG.test(a.model))) fail("--model <slug>, e.g. gpt-6.2-astra");
  const expected = expectedFrom(a, manifest);
  try {
    priceFor(prices, expected.model);
  } catch (err) {
    fail(err.message);
  }
  // plan: --plan, else the manifest's, else the rollouts' plan_type (fails when it names several plans)
  let plan = null;
  if (a.plan != null) {
    plan = planById(a.plan === true ? "" : a.plan);
    if (!plan) fail(`--plan ${a.plan === true ? "" : a.plan}: use ${PLAN_IDS.join(", ")}`);
  } else if (manifest?.plan?.id) plan = planById(manifest.plan.id);
  if (!plan) {
    const inRange = (e) => (fromMs == null || e.ts >= fromMs) && (toMs == null || e.ts <= toMs);
    const types = sessions.filter((s) => !root || RF.isUnder(s.cwd, root)).flatMap((s) => s.events.filter(inRange).map((e) => e.rate?.planType));
    try {
      plan = resolvePlan({ planTypes: types });
    } catch (err) {
      if (!/is not a plan this kit measures|plan_type changes/.test(err.message)) fail(err.message);
    }
  }
  const res = RF.analyse({
    plan,
    sessions,
    prices,
    manifest,
    expected,
    root,
    fromMs,
    toMs,
    site: siteRefFor(prices, expected.model, (plan || planById(DEFAULT_PLAN_ID)).name),
    otherSessionsExtra: manifest?.otherSessions || [],
  });
  res.cycles = runCycles({ sessions, prices, model: expected.model, manifest, root, fromMs, toMs });
  res.tag = tag;
  res.kitVersion = KIT_VERSION;
  res.workload = manifest?.workload ?? null;
  res.generatedAt = nowIso();
  res.siteData = pricesSiteData();
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const out = a.out ? path.resolve(a.out) : path.join(RESULTS_DIR, `${tag}.json`);
  fs.writeFileSync(out, JSON.stringify(res, null, 2) + "\n");
  printSummary(res);
  log(`\nwrote ${out}`);
  return res;
}

function pct(x) {
  return x == null ? "—" : `${(100 * x).toFixed(1)}%`;
}

function printSummary(r) {
  const f2 = (x) => (x == null ? "—" : x.toFixed(2));
  const f4 = (x) => (x == null ? "—" : x.toFixed(4));
  const P = planById(r.plan);
  log(`\n${r.tag} · arm ${r.arm ?? "—"} · ${r.planName ?? r.plan} · ${r.model} · verdict ${r.verdict}`);
  log(`calls ${r.run.calls} · sessions ${r.run.sessions} · ${r.run.minutes.toFixed(0)} min · effort ${Object.entries(r.effort).map(([k, v]) => `${k} ${v.calls}`).join(", ")}`);
  log(`tokens input ${r.tokens.input} (cached ${r.tokens.cachedInput}) · output ${r.tokens.output} (reasoning ${r.tokens.reasoning})`);
  log(`API $${f2(r.usd.total)} · uncached ${pct(r.usdShare?.uncachedInput)} · cached ${pct(r.usdShare?.cachedInput)} · output ${pct(r.usdShare?.output)} · cache share of input tokens ${pct(r.cacheShare.tokens)}`);
  for (const w of ["5h", "weekly"]) {
    const x = r.windows[w];
    if (!x) continue;
    if (!x.usable) {
      log(`${w.padEnd(6)} ${x.firstReading ?? "—"}% → ${x.lastReading ?? "—"}% · ${x.reason}`);
      continue;
    }
    const u = x.usdPerPp;
    log(`${w.padEnd(6)} ${x.firstReading}% → ${x.lastReading}% · ${x.crossings} steps · $${f4(u.est)}/pp (95% fit precision for this workload ${u.ci95 ? `${f4(u.ci95[0])}–${f4(u.ci95[1])}` : "—"}) · first–last $${f4(u.naiveFirstLast)} · lag ${x.lag}`);
  }
  if (r.cycles?.usable) {
    const c = r.cycles;
    log(`whole cycles ${c.cycles} × ${c.cycleLength} tasks · weekly ${c.from.pct}% → ${c.to.pct}% · $${f4(c.usdPerPp.est)}/pp (95% fit precision for this workload, with between-cycle spread ${c.usdPerPp.ci95 ? `${f4(c.usdPerPp.ci95[0])}–${f4(c.usdPerPp.ci95[1])}` : "—"})${c.multiple ? ` · ${f2(c.multiple.est)}×` : ""}`);
  } else if (r.cycles) log(`whole cycles: ${r.cycles.reason}`);
  if (r.subsidy) {
    const s = r.subsidy;
    log(`monthly API value $${f2(s.monthlyApiUsd.est)} (95% fit precision for this workload ${s.monthlyApiUsd.ci95 ? `${f2(s.monthlyApiUsd.ci95[0])}–${f2(s.monthlyApiUsd.ci95[1])}` : "—"}) · subsidy ${f2(s.multiple.est)}× (95% fit precision for this workload ${s.multiple.ci95 ? `${f2(s.multiple.ci95[0])}–${f2(s.multiple.ci95[1])}` : "—"})`);
    if (s.site) {
      const ref = s.site.basis ?? (/^upstream /.test(s.site.source ?? "") ? "upstream" : "site");
      log(`${ref} ${r.model} ${P?.short ?? r.plan} ${f2(s.site.value)}× (${s.site.source ?? "—"}) · measured ÷ ${ref} ${f4(s.site.ratio)}`);
    }
  }
  if (r.fiveHourWindowsPerWeek) log(`5h windows per weekly pool ${f2(r.fiveHourWindowsPerWeek.est)}`);
  if (r.cacheHealth?.followUpCalls) log(`follow-up calls ${r.cacheHealth.followUpCalls} · zero-cached ${r.cacheHealth.zeroCachedFollowUpCalls} · miss ÷ resent ${pct(r.cacheHealth.missPerResent)}`);
  for (const fl of r.flags) log(`${fl.severity.padEnd(7)} ${fl.code}: ${fl.detail}`);
}

// ---------------------------------------------------------------------------------------------
// compare
// ---------------------------------------------------------------------------------------------

/**
 * compare --latest: the newest arm A and arm B result files in `dir` for one plan and model (by
 * the run's first call, else generatedAt). plan: a plan id, or null for the plan of the newest A
 * or B result of the model. Returns { plan, model, a, b } with file paths (null when none).
 */
export function latestPair(dir, { plan = null, model = DEFAULT_MODEL } = {}) {
  const rows = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith(".json")) continue;
    let r;
    try {
      r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {
      continue;
    }
    if (r?.schema !== RF.RESULT_SCHEMA || !["A", "B"].includes(r.arm) || r.model !== model) continue;
    rows.push({ file: path.join(dir, f), arm: r.arm, plan: r.plan, at: Date.parse(r.run?.start ?? r.generatedAt ?? "") || 0 });
  }
  rows.sort((x, y) => y.at - x.at || y.file.localeCompare(x.file));
  const p = plan ?? rows[0]?.plan ?? null;
  const pick = (arm) => rows.find((x) => x.arm === arm && x.plan === p)?.file ?? null;
  return { plan: p, model, a: pick("A"), b: pick("B") };
}

function cmdCompare(a) {
  let [fa, fb] = a._.slice(1);
  if (a.latest) {
    if (fa || fb) fail("compare --latest takes no files");
    const model = typeof a.model === "string" ? a.model : DEFAULT_MODEL;
    const L = latestPair(RESULTS_DIR, { plan: typeof a.plan === "string" ? a.plan : null, model });
    if (!L.a || !L.b) fail(`compare --latest: no ${[!L.a && "arm A", !L.b && "arm B"].filter(Boolean).join(" or ")} result for ${L.plan ?? "any plan"} · ${model} in ${RESULTS_DIR}`);
    [fa, fb] = [L.a, L.b];
    log(`A  ${fa}`);
    log(`B  ${fb}`);
  }
  if (!fa || !fb) fail("usage: compare <result-a.json> <result-b.json> | compare --latest [--plan <plan>] [--model <slug>]");
  const A = JSON.parse(fs.readFileSync(fa, "utf8"));
  const B = JSON.parse(fs.readFileSync(fb, "utf8"));
  const c = RF.compareResults(A, B);
  if (!c.ok) fail(c.reason);
  c.generatedAt = nowIso();
  c.siteData = mergeSiteData([A.siteData, B.siteData]);
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const out = a.out ? path.resolve(a.out) : path.join(RESULTS_DIR, `compare-${A.tag}-vs-${B.tag}.json`);
  fs.writeFileSync(out, JSON.stringify(c, null, 2) + "\n");
  log(`weekly $/pp  ${A.tag} ${c.a.usdPerPp.toFixed(4)} · ${B.tag} ${c.b.usdPerPp.toFixed(4)}`);
  log(`ratio ${c.ratio.est.toFixed(3)} (95% ${c.ratio.ci95[0].toFixed(3)}–${c.ratio.ci95[1].toFixed(3)}) · p ${c.ratio.p.toFixed(3)}`);
  log(`uncached-input $ share ${pct(c.a.uncachedInputShare)} vs ${pct(c.b.uncachedInputShare)}`);
  if (c.uncachedInputWeight) log(`uncached-input meter weight ${c.uncachedInputWeight.est.toFixed(2)} (95% ${c.uncachedInputWeight.ci95[0].toFixed(2)}–${c.uncachedInputWeight.ci95[1].toFixed(2)})`);
  log(`verdict ${c.verdict}`);
  log(`\nwrote ${out}`);
}

// ---------------------------------------------------------------------------------------------
// start, status (kits/lib/detach.mjs)
// ---------------------------------------------------------------------------------------------

const ME = "node kits/codex/scripts/codex-quota.mjs";

/**
 * start [--full]: the standard measurement (run A) or the full one (run A, run B, compare) as one
 * detached job. The tags, the longest times and the 5-hour pause come from each run's dry run (no
 * quota). Each run is stopped (Ctrl-C) at its longest time plus the 5-hour pause plus 15 min; the
 * worst-case end adds the task timeout and the idle checks a stopped run still takes.
 */
function cmdStart(a) {
  for (const k of ["tag", "overwrite", "force", "arm", "set", "arm-points", "cache-mode"]) if (a[k] != null) fail(`start takes no --${k}: it runs ${a.full ? "run A, run B and compare" : "run A"} with their default tags`);
  const pass = DT.passArgs(a);
  const arms = a.full ? ["A", "B"] : ["A"];
  const taskTimeout = Number(a["task-timeout-min"] ?? 25);
  const idle = idleCheckMin(Number(a["settle-min"] ?? DEFAULT_SETTLE_MIN), Number(a["idle-min"] ?? DEFAULT_IDLE_MIN));
  const runs = arms.map((arm) => {
    const d = DT.nodeOut([__filename, "run", "--arm", arm, ...pass, "--dry-run"]);
    if (d.status !== 0) fail(`run --arm ${arm} --dry-run failed:\n${d.out.trim()}`);
    const tag = DT.freeTagOf(d.out);
    if (!tag) fail(`run --arm ${arm}: ${/^tag\s+(.*)$/m.exec(d.out)?.[1] ?? "no tag line"}`);
    const longest = DT.minutesOf(/^longest\s+(.+?),/m.exec(d.out)?.[1]);
    if (longest == null) fail(`run --arm ${arm} --dry-run: no longest line`);
    const pause = /5-hour pause adds up to 5 h/.test(d.out) ? 300 : 0;
    const plan = /^plan\s+(.+?) · /m.exec(d.out)?.[1] ?? "ChatGPT";
    return { arm, tag, plan, deadlineMin: longest + pause + 15, tailMin: taskTimeout + idle };
  });
  const { others, launcher } = agentProcesses();
  if (others.length && !a["dry-run"]) fail(`close these first: ${others.map((p) => `${p.kind} pid ${p.pid}`).join(", ")}`);
  const resultOf = (t) => path.join(RESULTS_DIR, `${t}.json`);
  const steps = runs.map((r) => ({ label: `run ${r.arm}`, args: [__filename, "run", "--arm", r.arm, "--tag", r.tag, ...pass], deadlineMin: r.deadlineMin, tailMin: r.tailMin }));
  const expected = runs.map((r) => resultOf(r.tag));
  if (a.full) {
    steps.push({ label: "compare", args: [__filename, "compare", resultOf(runs[0].tag), resultOf(runs[1].tag)], deadlineMin: 0, tailMin: 1 });
    expected.push(path.join(RESULTS_DIR, `compare-${runs[0].tag}-vs-${runs[1].tag}.json`));
  }
  const tag = runs[0].tag;
  DT.startJob(
    {
      kit: "codex",
      tool: "Codex",
      plan: runs[0].plan,
      tag,
      runsDir: RUNS_DIR,
      statusCmd: `${ME} status ${tag}`,
      steps,
      expected,
      send: [`send     open ${DT.ISSUE_URL} and attach the files on the attach lines`],
      waitS: a["wait-s"] != null ? Number(a["wait-s"]) : DT.START_WAIT_S,
      notify: !a["no-notify"],
      launcher: launcher.map((p) => ({ pid: p.pid, kind: p.kind })),
    },
    { dryRun: !!a["dry-run"] },
  );
}

function cmdStatus(a) {
  const tag = a._[1] && a._[1] !== "--latest" ? a._[1] : null;
  DT.printStatus({ runsDir: RUNS_DIR, tag });
}

// ---------------------------------------------------------------------------------------------
// weights
// ---------------------------------------------------------------------------------------------

/** weights --pool: pool weight result files (one or more sets each, any contributors). */
function cmdPool(a) {
  const files = String(a.pool).split(",").map((x) => x.trim()).filter(Boolean);
  if (!files.length) fail("weights --pool <weights.json>,<weights.json>,…");
  const results = files.map((f) => {
    const p = path.resolve(f);
    if (!fs.existsSync(p)) fail(`${p} not found`);
    const r = JSON.parse(fs.readFileSync(p, "utf8"));
    if (r.schema !== WT.WEIGHTS_SCHEMA) fail(`${p}: not a weights result (${r.schema ?? "no schema"})`);
    return { ...r, file: path.basename(p) };
  });
  let out;
  try {
    out = WT.poolWeightResults(results, { prices: loadPrices(), kitVersion: KIT_VERSION });
  } catch (err) {
    fail(err.message);
  }
  out.generatedAt = nowIso();
  out.siteData = pricesSiteData();
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `weights-${out.plan}-${out.model}-pooled.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  for (const s of out.setsIn) log(`set ${String(s.set).padEnd(14)} ${s.file ?? ""}${s.runs ? `  ${s.runs.join(", ")}` : ""}`);
  printPooled(out, log);
  log(`\nwrote ${file}`);
  return out;
}

function cmdWeights(a) {
  if (typeof a.pool === "string") return cmdPool(a);
  if (typeof a.runs !== "string") fail("weights --runs <tag>,<tag>,… (cache, input, output, reasoning runs; A and B runs as holdouts), or weights --pool <weights.json>,…");
  const setOpt = typeof a.set === "string" ? a.set : null;
  const entries = a.runs.split(",").map((x) => x.trim()).filter(Boolean);
  const holdout = new Set(typeof a.holdout === "string" ? a.holdout.split(",").map((x) => x.trim()) : []);
  for (const h of holdout) if (!entries.includes(h)) entries.push(h);
  // --fit: runs fitted although not a weight arm (an agentic A run measures the within-turn miss weight)
  const fitAlso = new Set(typeof a.fit === "string" ? a.fit.split(",").map((x) => x.trim()).filter(Boolean) : []);
  for (const f of fitAlso) {
    if (holdout.has(f)) fail(`${f} is in both --fit and --holdout`);
    if (!entries.includes(f)) entries.push(f);
  }
  const runsDirs = [RUNS_DIR, ...(typeof a["runs-dir"] === "string" ? a["runs-dir"].split(",").map((d) => path.resolve(d)) : [])];
  const sessionsDir = typeof a["sessions-dir"] === "string" ? path.resolve(a["sessions-dir"]) : SESSIONS_DIR;
  const prices = loadPrices();
  const boot = a.boot != null ? Number(a.boot) : 400;
  const seed = a.seed != null ? Number(a.seed) : 1;
  if (!(Number.isInteger(boot) && boot >= 20)) fail("--boot: a whole number, 20 or more");
  const runs = [];
  let model = typeof a.model === "string" ? a.model : null;
  let planId = typeof a.plan === "string" ? a.plan : null;
  if (planId && !planById(planId)) fail(`--plan ${PLAN_IDS.join(" | ")}`);
  const cache = new Map();
  const parse = (f) => cache.get(f) || cache.set(f, RF.parseRolloutFile(f)).get(f);
  for (const e of entries) {
    let loc;
    try {
      loc = WT.locateRun(e, { runsDirs, sessionsDir, workBase: WORK_BASE });
    } catch (err) {
      fail(err.message);
    }
    const m = loc.manifest;
    const runModel = m?.model ?? null;
    model ||= runModel || DEFAULT_MODEL;
    if (runModel && runModel !== model) fail(`${loc.tag} ran ${runModel}, not ${model}: fit one model at a time`);
    if (!planId && m?.plan?.id) planId = m.plan.id;
    else if (m?.plan?.id && m.plan.id !== planId) fail(`${loc.tag} ran on ${m.plan.id}, not ${planId}: fit one plan at a time`);
    // a run without a manifest (found by its work folder): arm A or B from a tag ending -A1 / -B2 …,
    // for the subsidy-by-mix anchors
    const arm = m?.arm ?? /-(A|B)\d*$/.exec(loc.tag)?.[1] ?? null;
    const sessions = loc.files.map(parse);
    try {
      priceFor(prices, model);
    } catch (err) {
      fail(err.message);
    }
    const run = WT.runFromSessions({ tag: loc.tag, arm, role: holdout.has(e) || holdout.has(loc.tag) ? "holdout" : fitAlso.has(e) || fitAlso.has(loc.tag) ? "fit" : null, sessions, prices, model, root: loc.root, fromMs: loc.fromMs, toMs: loc.toMs });
    const res = RF.analyse({ sessions, prices, manifest: m, expected: expectedFrom({}, m), root: loc.root, fromMs: loc.fromMs, toMs: loc.toMs, plan: planId ? planById(planId) : null });
    run.verdict = res.verdict;
    run.flags = res.flags;
    run.source = loc.source;
    run.stopRule = m?.stopRule ?? null;
    if (run.role === "fit") run.set = setOpt ?? m?.set ?? WT.DEFAULT_SET;
    else if (res.subsidy?.multiple?.est > 0) run.subsidy = { est: res.subsidy.multiple.est, ci95: res.subsidy.multiple.ci95 ?? null };
    if (!run.calls) fail(`${loc.tag}: no calls in its rollouts (${loc.source})`);
    runs.push(run);
    log(`${loc.tag.padEnd(18)} ${String(arm ?? "—").padEnd(9)} ${run.role.padEnd(7)} ${run.role === "fit" ? `set ${run.set}  ` : ""}calls ${String(run.calls).padStart(4)}  API $${run.usd.reduce((x, y) => x + y, 0).toFixed(3)}  ${loc.source}  verdict ${res.verdict}`);
  }
  const plan = planId ? planById(planId) : planById(DEFAULT_PLAN_ID);
  const out = WT.fitRuns({ runs, model, plan, prices, boot, seed, kitVersion: KIT_VERSION });
  out.generatedAt = nowIso();
  out.siteData = pricesSiteData();
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const file = typeof a.out === "string" ? path.resolve(a.out) : path.join(RESULTS_DIR, `weights-${plan.id}-${model}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  printWeights(out, log);
  log(`\nwrote ${file}`);
  return out;
}

export function printWeights(r, out = console.log) {
  const f = (x, d = 2) => (x == null || !Number.isFinite(x) ? "—" : x.toFixed(d));
  const ci = (c, d = 2) => (c ? `${f(c[0], d)}–${f(c[1], d)}` : "—");
  out(`\nweights · ${r.planName ?? r.plan} · ${r.model} · verdict ${r.verdict} · weight 1 = API price; uncached input fixed at 1`);
  for (const [w, x] of Object.entries(r.windows)) {
    if (!x.usable) {
      out(`${w}: ${x.reason}`);
      continue;
    }
    out(`\n${w} · ${x.crossings} steps in ${x.segments} segments · lag ${x.lag} · $${f(x.scale.usdPerUnit, 4)}/pp at weight 1 (95% ${ci(x.scale.ci95, 4)})`);
    for (const k of r.kinds) {
      const v = x.weights[k];
      const label = (r.kindLabels?.[k] ?? k).padEnd(15);
      if (v.fixed) out(`  ${label} 1 (reference)`);
      else if (v.est == null) out(`  ${label} —  ${v.reason}`);
      else out(`  ${label} ${f(v.est)} (95% ${ci(v.ci95)})${v.identified ? "" : `  not identified: ${v.reason}`}`);
    }
    for (const h of x.holdout) out(h.usable ? `  holdout ${h.tag.padEnd(14)} predicted ÷ measured ${f(h.ratio.est, 3)} (95% ${ci(h.ratio.ci95, 3)})${h.inside ? "" : "  outside"} · at API prices ${f(h.apiPriceRatio.est, 3)}` : `  holdout ${h.tag}: ${h.reason}`);
  }
  const c = r.windowsCompared;
  if (c?.comparable) {
    out(`\n5h ÷ weekly: ${Object.entries(c.kinds).map(([k, v]) => `${k} ${f(v.ratio)} (95% ${ci(v.ci95)})`).join(" · ")} · ${c.same ? "same weights" : "weights differ"}`);
  }
  if (r.pooled) printPooled(r, out, { flags: false });
  else if (r.precision) out(`\n${weightsPrecisionLine(r.precision)}`);
  for (const fl of r.flags) out(`${fl.severity.padEnd(7)} ${fl.code}: ${fl.detail}`);
}

/** Pooled weights (sets), derived subsidies and the precision line of a weights or pooled result. */
export function printPooled(r, out = console.log, { flags = true } = {}) {
  const f = (x, d = 2) => (x == null || !Number.isFinite(x) ? "—" : x.toFixed(d));
  const ci = (c, d = 2) => (c ? `${f(c[0], d)}–${f(c[1], d)}` : "—");
  for (const [w, x] of Object.entries(r.pooled.windows)) {
    if (!x.usable) {
      out(`\npooled ${w}: ${x.reason}`);
      continue;
    }
    out(`\npooled ${w} · ${x.sets} set${x.sets === 1 ? " (single_set)" : "s"}${x.betweenSd != null ? ` · between-set SD ${f(100 * x.betweenSd, 1)}%` : ` · arm-level ${f(100 * x.assumedArmSd, 0)}% assumed`} · $${f(x.scale.usdPerUnit, 4)}/pp at weight 1 (95% ${ci(x.scale.ci95, 4)})`);
    for (const k of r.kinds) {
      const v = x.weights[k];
      const label = (r.kindLabels?.[k] ?? k).padEnd(15);
      if (!v) continue;
      if (v.fixed) out(`  ${label} 1 (reference)`);
      else if (v.est == null) out(`  ${label} —`);
      else out(`  ${label} ${f(v.est)} (95% ${ci(v.ci95)})`);
    }
  }
  const s = r.subsidyByMix;
  if (s?.usable) {
    out(`\nsubsidy by mix · ${s.window} weights · anchored on ${s.anchors.join(", ")}`);
    for (const [name, m] of Object.entries(s.mixes)) out(`  ${name.padEnd(8)} ${m.byAnchor.map((b) => `${f(b.est, 1)}× (95% ${ci(b.ci95, 1)}) from ${b.tag}`).join(" · ")}`);
  }
  if (r.precision) out(`\n${weightsPrecisionLine(r.precision)}`);
  if (flags) for (const fl of r.flags || []) out(`${fl.severity.padEnd(7)} ${fl.code}: ${fl.detail}`);
}

// ---------------------------------------------------------------------------------------------

const HELP = `codex-quota ${KIT_VERSION}

  node kits/codex/scripts/codex-quota.mjs smoke [--plan <plan>] [--model <slug>] [--codex <path>]
  node kits/codex/scripts/codex-quota.mjs check [--plan <plan>] [--model <slug>] [--codex <path>]
  node kits/codex/scripts/codex-quota.mjs run --arm A|B|cache|input|output|reasoning [options]
  node kits/codex/scripts/codex-quota.mjs analyse --run <tag> | --dir <folder> | --from <ISO> [--to <ISO>] [options]
  node kits/codex/scripts/codex-quota.mjs compare <result-a.json> <result-b.json> | --latest [--plan <plan>] [--model <slug>] [--out <file>]
  node kits/codex/scripts/codex-quota.mjs weights --runs <tag>,<tag>,… [--runs-dir <folder>] [options]
  node kits/codex/scripts/codex-quota.mjs weights --pool <weights.json>,<weights.json>,… [--out <file>]
  node kits/codex/scripts/codex-quota.mjs prices [--site <combined.json>] [--models ${PRICED_MODELS.join(",")}]
  node kits/codex/scripts/codex-quota.mjs misses [--days N | --from <date> [--to <date>]] [--sessions-dir <folder>] [--out <file>]
  node kits/codex/scripts/codex-quota.mjs api-check | billing-check [--max-usd N] [--rounds N] [--no-org] [--model <slug>] [--codex <path>] [--out <file>]   (OPENAI_API_KEY, OPENAI_ADMIN_KEY)
  node kits/codex/scripts/codex-quota.mjs start [--full] [--plan <plan>] [--model <slug>] [--no-notify] [--wait-s N] [--dry-run] [run options]   (detached: run A; --full: run A, run B, compare)
  node kits/codex/scripts/codex-quota.mjs status [<tag> | --latest]   (no calls)

run options
  --arm               A (coding tasks) | B (low-cache prompts) | cache | input | output | reasoning (token weights)
  --cache-mode        resume | fresh (cache arm; default resume)
  --plan              ${PLAN_IDS.join(" | ")} (default from plan_type; required for Pro)
  --model             codex model slug, passed as -m (default ${DEFAULT_MODEL}); needs a price in the site data
  --site <file>       combined.json to price from (default: the live site data, cached 6 h)
  --tag               run name (default: the first free <plan>-<arm>N, e.g. plus-A1)
  --precision         stop when the 95% interval of weekly $/pp is within ± this fraction (default ${DEFAULT_PRECISION})
  --max-pct           A, B: stop after this many weekly points since the start (default ${WEEKLY_CAP})
  --max-hours         A, B: stop after this many hours once weekly made ${MIN_STOP_STEPS} steps (default A ${ARMS.A.maxHours}, B ${ARMS.B.maxHours})
  --arm-points        weight arms: stop after this many points of the 5h meter (default ${ARM_POINTS_5H}; weekly meter without a 5h one, default ${ARM_POINTS_WEEKLY})
  --set <id>          weight arms: set id in the manifest (default today's date, UTC)
  --parallel          tasks at a time, 1 to ${MAX_PARALLEL} (default per plan)
  --ceiling-pct       never pass this weekly % (default ${DEFAULT_CEILING_PCT})
  --effort            default medium (A, B); low (cache, input, output); high (reasoning)
  --idle-min          idle check length, minutes (default 5)
  --settle-min        wait before the idle check, minutes (default 2)
  --task-timeout-min  per task (default 25)
  --codex             codex binary (default codex)
  --force             start with other codex / pi processes running
  --overwrite         delete the run, work folder and result of a used --tag and start it again
  --dry-run           print the commands; no calls

analyse options
  --run <tag>         kits/codex/results/runs/<tag>/ (manifest + rollouts)
  --dir <folder>      every rollout-*.jsonl under a folder (e.g. ~/.codex/sessions)
  --from / --to       ISO times; rollouts from ~/.codex/sessions (or --sessions-dir)
  --root <dir>        keep sessions whose cwd is under <dir>
  --model / --effort  expected model and effort (default from the manifest)
  --plan              ${PLAN_IDS.join(" | ")} (default from the manifest, else plan_type)
  --out <file>        default kits/codex/results/<tag>.json

weights options
  --runs <list>       run tags or folders, comma-separated: run folders (manifest.json), tags under
                      kits/codex/results/runs or --runs-dir, or folders of rollout-*.jsonl
  --runs-dir <dirs>   more folders holding <tag>/manifest.json, comma-separated
  --set <id>          set id for every fit run (default from the manifests, else ${WT.DEFAULT_SET})
  --pool <files>      pool weights-*.json result files instead of fitting runs
  --holdout <list>    runs to predict, not fit (default: every run that is not cache, input, output or reasoning)
  --fit <list>        runs to fit although not a weight arm (an A run: fits the within-turn miss weight)
  --sessions-dir      rollouts for runs without copies (default ~/.codex/sessions)
  --plan / --model    default from the manifests
  --boot N            bootstrap draws (default 400)
  --seed N            default 1
  --out <file>        default kits/codex/results/weights-<plan>-<model>.json

misses options (no calls)
  --days N            last N days (default ${MS.DEFAULT_DAYS})
  --from / --to       dates instead of --days
  --sessions-dir      default ~/.codex/sessions
  --out <file>        default kits/codex/results/misses-<date>.json

api-check options (spends API credit, about $1; OPENAI_ADMIN_KEY for the billing verdict)
  --max-usd N         stop past N dollars of reported usage at list prices (default ${AC.DEFAULT_MAX_USD})
  --rounds N          rounds of the five tasks (default ${AC.API_ROUNDS}, about $0.25–0.33 each)
  --no-org            run without OPENAI_ADMIN_KEY (verdict undetermined)
  --model / --effort  default ${DEFAULT_MODEL}, medium
  --codex <path>      default codex
  --out <file>        default kits/codex/results/api-check-<date>.json
`;

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (!cmd || a.help || cmd === "help") return log(HELP);
  if (["smoke", "check", "run", "analyse", "analyze", "weights", "misses", "api-check", "billing-check"].includes(cmd)) await initPrices(a);
  if (cmd === "smoke") return cmdSmoke(a);
  if (cmd === "check") return cmdCheck(a);
  if (cmd === "prices") return cmdPrices(a);
  if (cmd === "run") return cmdRun(a);
  if (cmd === "analyse" || cmd === "analyze") return analyseAndWrite(a);
  if (cmd === "compare") return cmdCompare(a);
  if (cmd === "weights") return cmdWeights(a);
  if (cmd === "misses") return cmdMisses(a);
  if (cmd === "api-check" || cmd === "billing-check") return cmdApiCheck(a);
  if (cmd === "start") return cmdStart(a);
  if (cmd === "status") return cmdStatus(a);
  fail(`unknown command ${cmd}\n${HELP}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
