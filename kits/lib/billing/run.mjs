/**
 * The billing-check command shared by kits/billing-check.mjs and the kits' `billing-check`
 * subcommands: run the batch, read what the vendor billed, write and print the verdicts.
 *
 *   billing-check --vendor <id> [--tool api|claude-code|gemini|qwen] [--model <id>]
 *                 [--max-usd 1] [--target-usd 0.5] [--tasks N] [--wait <minutes>]
 *                 [--region <id>] [--price <model>=<in>,<cached>,<out>] [--out <file>]
 *   billing-check --collect <result file>
 *
 * Keys come from the vendor's (or tool's) environment variable only. They go to the tool child
 * in its environment, to the vendor in a request header, and nowhere else: every printed line
 * and the result file pass through the key redactor and the misses scrubber.
 * Failures (errors.mjs): one line naming the action. Setup failures (key, admin endpoint, credit,
 * network, tool) print no link; a failure once the vendor answered prints the failure report's
 * link. Every finished or failed run ends per kits/status.json billing (status.mjs endingLines).
 * Test hooks: BILLING_CHECK_API_BASE (vendor API), BILLING_CHECK_BILLING_BASE (usage, cost or
 * balance endpoint), BILLING_CHECK_FAST (polls and retries in milliseconds).
 * Prices: the site data (kits/lib/site-data.mjs); --site <file> or BILLING_CHECK_SITE uses a file.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import * as Smoke from "../smoke.mjs";
import { KITS_DIR } from "../misses/exclude.mjs";
import { sitePricer } from "../misses/prices.mjs";
import { loadSiteData } from "../site-data.mjs";
import * as C from "./core.mjs";
import * as M from "./methods.mjs";
import { TOOL_DRIVERS, runApiTask, runToolTask } from "./drivers.mjs";
import { MAX_TASKS, MAX_TOKENS, DEFAULT_TARGET_USD, TASKS_VERSION, TOOL_TURNS, TURNS, approxTokens, directTask } from "./tasks.mjs";
import { VENDORS, vendorFor } from "./vendors.mjs";
import * as E from "./errors.mjs";
import * as S from "./status.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = () => !!process.env.BILLING_CHECK_FAST;
const fin = (x) => typeof x === "number" && Number.isFinite(x);
/** Tool tasks: a-priori input tokens per turn (system prompt and tool list) before any task has run. */
const TOOL_PRIOR_INPUT = 40000;
const TOOL_PRIOR_OUTPUT = 2000;

/** --site <file>, else BILLING_CHECK_SITE (tests), else null: the live site data. */
const siteFile = (a) => (typeof a.site === "string" ? a.site : process.env.BILLING_CHECK_SITE || null);

/** A refusal or a setup failure (key, admin endpoint, credit, network, tool): nothing to report. `extra`: further lines. */
export class CheckError extends Error {
  constructor(msg, extra = []) {
    super(msg);
    this.extra = extra;
  }
}
/** A failure once the vendor answered: a finding, printed with the failure report's link. */
export class CheckFailure extends CheckError {
  constructor(msg, { extra = [], report, name }) {
    super(msg, extra);
    this.report = report;
    this.name_ = name;
  }
}
const fail = (msg) => {
  throw new CheckError(msg);
};
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return null;
  }
};

/** The failure report: counts, the kind, the HTTP status and code, the model id. */
function failureReport(ctx, c, reason, stage, calls) {
  return C.finish(
    {
      schema: C.FAILURE_SCHEMA,
      kit: ctx.kit,
      kitCommit: Smoke.kitCommit(KITS_DIR),
      date: Smoke.today(),
      os: Smoke.osFamily(),
      vendor: ctx.v.id,
      tool: ctx.tool,
      toolVersion: ctx.toolVersion ?? null,
      model: ctx.model ?? null,
      region: ctx.region ?? null,
      method: ctx.method,
      result: "fails",
      failure: c.kind,
      reason,
      http: { status: c.status ?? null, code: c.code ?? null },
      stage,
      tasks: ctx.taskCount ?? 0,
      calls,
    },
    ctx.secrets,
  );
}

/**
 * Stops the check on a classified failure c ({ kind, status, code }). Setup kinds throw
 * CheckError (no link). Other kinds throw CheckFailure (the link) when the batch logged no calls
 * or `always`; with calls logged they are kept in ctx.failure and the verdict still runs.
 */
async function stopOn(ctx, c, { what = "the chat request", stage = "batch", calls = 0, always = false, host = null, cleanup = () => {} } = {}) {
  const { v } = ctx;
  const msg = ctx.redact(E.messageOf(c, { v, keyEnv: ctx.keyEnv, model: ctx.model, priceAs: ctx.priceAs, host: host ?? hostOf(ctx.baseUrl), what, tool: ctx.driver?.name ?? null, logName: ctx.driver?.logName ?? null }));
  const extra = [];
  if (c.kind === "model") {
    const ids = await E.listModels(v, { baseUrl: ctx.baseUrl, key: ctx.key });
    if (ids) extra.push(ctx.redact(`closest ids: ${E.closestIds(ctx.model, ids).join(", ")}`));
  }
  if (E.isSetup(c.kind)) {
    cleanup();
    throw new CheckError(msg, extra);
  }
  if (!calls || always) {
    cleanup();
    throw new CheckFailure(msg, { extra, report: failureReport(ctx, c, msg, stage, calls), name: v.name });
  }
  ctx.failure = { kind: c.kind, status: c.status ?? null, code: c.code ?? null, reason: msg, stage };
  ctx.stopReason = "errors";
  ctx.failureExtra = extra;
}

/** EndpointError of a usage, cost or balance endpoint → { kind, status, code }; admin: 401 / 403 / 404 mean the admin key or account. */
function endpointKind(ctx, err, { admin = false } = {}) {
  if (!(err instanceof M.EndpointError)) return { kind: "http", status: null, code: null };
  if (err.shape) return { kind: "shape", status: err.status, code: null };
  if (err.status == null) return { kind: "network", status: null, code: E.safeCode(err.error) || "network" };
  const c = E.classify(ctx.v.id, err);
  if (admin && [401, 403, 404].includes(err.status) && c.kind !== "credit") return { ...c, kind: "admin" };
  return c;
}

/** Reads one line from stdin (the console readings). */
export function stdinAsk() {
  let rl = null;
  const queue = [];
  const waiting = [];
  return (prompt, log) => {
    log(prompt);
    if (!rl) {
      rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (l) => (waiting.length ? waiting.shift()(l) : queue.push(l)));
      rl.on("close", () => {
        while (waiting.length) waiting.shift()(null);
      });
    }
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((r) => waiting.push(r));
  };
}

/** --price <model>=<in>,<cached>,<out>[,<write5m>[,<write1h>]] (repeatable with ;) → Map. */
export function parsePrices(s) {
  const out = new Map();
  if (typeof s !== "string") return out;
  for (const part of s.split(";")) {
    const m = part.trim().match(/^([^=]+)=([\d.,]+)$/);
    const v = m ? m[2].split(",").map(Number) : [];
    if (!m || v.length < 3 || !v.every((x) => Number.isFinite(x) && x >= 0)) fail(`--price <model>=<input>,<cached>,<output> in USD per 1M tokens (got ${part})`);
    out.set(m[1].trim(), { input: v[0], cached: v[1], output: v[2], write5m: v[3] ?? v[0], write1h: v[4] ?? v[3] ?? v[0] });
  }
  return out;
}

/** The ceiling of one direct call: every input token at the dearest input rate, the full max_tokens of output. */
export function callCeilingUsd(inputTokens, p) {
  return ((1.3 * inputTokens * Math.max(p.input, p.write5m, p.write1h) + MAX_TOKENS * p.output) / 1e6);
}

/** A-priori ceiling of one task. */
export function taskCeilingUsd(tool, p) {
  if (tool === "api") {
    const sys = approxTokens(directTask(1).system);
    let s = 0;
    for (let i = 0; i < TURNS; i++) s += callCeilingUsd(sys + i * (MAX_TOKENS + 40), p);
    return s;
  }
  return (TOOL_TURNS * (TOOL_PRIOR_INPUT * Math.max(p.input, p.write5m, p.write1h) + TOOL_PRIOR_OUTPUT * p.output)) / 1e6;
}

function resultsFile(resultsDir, a, vendor, tool) {
  if (typeof a.out === "string") return path.resolve(a.out);
  return path.join(resultsDir, `billing-check-${vendor}-${tool}-${Smoke.today()}.json`);
}

/** The vendor's billing reading after the batch, polling until it settles or `waitMin` passes. */
async function readBilled(ctx, { batch, waitMin, log }) {
  const { v, method } = ctx;
  const priceOfModel = (m) => batch.byModel[m]?.price || null;
  const expectCalls = batch.calls;
  const every = FAST() ? 5 : 60000;
  const deadline = Date.now() + waitMin * (FAST() ? 50 : 60000);
  if (method === "b") return M.billedFromResponses(ctx.calls);
  if (method === "d") {
    if (!ctx.before) return { none: true };
    const t = await ctx.ask(`Open ${v.console}. When it shows the batch, type the ${v.manual.what} shown now (or "later" to collect later):`, log);
    if (t == null || /^later$/i.test(String(t).trim())) return { pending: true };
    const after = M.parseReading(t, v.manual.currency);
    if (!after) return { error: "reading not a number" };
    return M.billedFromReadings(ctx.before, after, { precision: ctx.before.precision, cnyPerUsd: ctx.cnyPerUsd, spend: v.manual.what !== "balance" });
  }
  for (let attempt = 0; ; attempt++) {
    let billed;
    try {
      if (method === "a") {
        const u = await v.usage.read({ adminKey: ctx.adminKey, base: ctx.billingBase, startS: ctx.window.startS - 60, endS: ctx.window.endS + 120, models: Object.keys(batch.byModel) });
        billed = M.billedFromUsage(u, { batch, priceOfModel, expectCalls });
        ctx.unlogged = u.unlogged;
      } else {
        const after = await M.readBalance(v.balance, { key: ctx.key, url: ctx.balanceUrl, region: ctx.region });
        const b = M.billedFromReadings(ctx.before, after, { precision: v.balance.precision, cnyPerUsd: ctx.cnyPerUsd });
        // a balance settles when two readings a poll apart agree
        if (!b.pending && !b.error && ctx.lastAfter && ctx.lastAfter.amount === after.amount) billed = b;
        else if (!b.pending && !b.error) billed = { pending: true };
        else billed = b;
        ctx.lastAfter = after;
      }
    } catch (err) {
      billed = { error: String(err.message).slice(0, 80) };
    }
    if (!billed.pending || Date.now() >= deadline) return billed;
    if (attempt === 0) log(`waiting for the vendor to record the batch (up to ${waitMin} min)…`);
    await sleep(every);
  }
}

function priceInfo(batch) {
  return Object.fromEntries(Object.entries(batch.byModel).map(([m, b]) => [m, b.price ? { input: b.price.input, cached: b.price.cached, output: b.price.output, write5m: b.price.write5m, write1h: b.price.write1h } : null]));
}

/** The result report (counts, $, names and times only). */
function buildReport(ctx, batch, billed, extra) {
  const verdicts = C.verdicts(batch, billed);
  return {
    schema: C.SCHEMA,
    kit: ctx.kit,
    kitCommit: Smoke.kitCommit(KITS_DIR),
    date: Smoke.today(),
    os: Smoke.osFamily(),
    siteData: ctx.siteData ?? null,
    vendor: ctx.v.id,
    tool: ctx.tool,
    toolVersion: ctx.toolVersion ?? null,
    model: ctx.model,
    region: ctx.region ?? null,
    method: ctx.method,
    methodName: { a: "usage API", b: "per-response cost", c: "balance", d: "console reading" }[ctx.method],
    tasksVersion: TASKS_VERSION,
    maxUsd: ctx.maxUsd,
    targetUsd: ctx.targetUsd,
    stopReason: ctx.stopReason,
    tasks: ctx.taskCount,
    calls: batch.calls,
    loggedUsd: batch.usd.total,
    tolerance: C.TOLERANCE,
    window: ctx.window,
    batch: { tokens: batch.tokens, usd: batch.usd, byModel: Object.fromEntries(Object.entries(batch.byModel).map(([m, b]) => [m, { calls: b.calls, tokens: b.tokens, usd: b.usd }])), unpriced: batch.unpriced },
    prices: { source: ctx.priceSource, asOf: ctx.priceAsOf, byModel: priceInfo(batch), priceUrl: ctx.v.priceUrl },
    before: ctx.before ? { amount: ctx.before.amount, currency: ctx.before.currency, precision: ctx.before.precision } : null,
    billed: billed ? { basis: billed.basis ?? null, totalUsd: billed.totalUsd ?? null, roundingUsd: billed.roundingUsd ?? null, requests: billed.requests ?? null, currency: billed.currency ?? null, fx: billed.fx ?? null, dayCosts: billed.dayCosts ?? null, source: billed.source ?? null, pending: !!billed.pending, error: billed.error ?? null } : null,
    unloggedBilledModels: ctx.unlogged ? Object.keys(ctx.unlogged).sort() : [],
    unloggedBilledTokens: ctx.unlogged || {},
    toolUsd: ctx.toolUsd ?? null,
    failure: ctx.failure ?? null,
    budgetExceeded: fin(batch.usd.total) && fin(ctx.maxUsd) && batch.usd.total > ctx.maxUsd,
    verdicts,
    definition: `verdict per token kind and for the total: billed $ vs the logged tokens at list prices; matches within ±${100 * C.TOLERANCE}% of the batch's logged $ (or the reading's rounding, two steps); billed $ from the method (usage API tokens priced at the same list prices: basis tokens; cost report, balance, console or per-response $: basis usd)`,
    ...extra,
  };
}

function printAndWrite(ctx, report, file, log) {
  const r = C.finish(report, ctx.secrets);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, ctx.redact(JSON.stringify(r, null, 2)) + "\n");
  for (const l of C.lines(r)) log(ctx.redact(l));
  if (r.unloggedBilledModels?.length) log(ctx.redact(`  billed models the tool did not log: ${r.unloggedBilledModels.join(", ")}`));
  // findings in a finished run: a failure after some calls, a budget guard that let the batch pass the cap, a billing endpoint error
  const findings = [];
  if (r.failure) findings.push(r.failure.reason, ...(ctx.failureExtra || []));
  if (r.budgetExceeded) findings.push(`the budget guard let logged $${r.loggedUsd.toFixed(4)} pass --max-usd ${r.maxUsd}: send the report`);
  if (r.billed?.error) findings.push(`${ctx.v.name} billing reading failed (${r.billed.error}): send the report`);
  for (const f of findings) log(ctx.redact(f));
  log(`\nwrote ${file.split(os.homedir()).join("~")}`);
  if (r.verdicts.total.reason === "pending") {
    log(`The vendor has not recorded the batch yet (${ctx.v.delay}). Later, with the same keys set, run:`);
    log(`  ${ctx.collectCmd} --collect ${file.split(os.homedir()).join("~")}`);
    return r;
  }
  const { url, attach } = C.issueUrl(r);
  for (const l of S.endingLines({ vendor: r.vendor, name: ctx.v.name, tool: r.tool, url: ctx.redact(url), attach, file, verdict: r.verdicts.total.verdict, finding: findings.length > 0 })) log(l);
  return r;
}

function context(a, { kit, vendorId, tool, collectCmd, ask, log, collecting = false }) {
  const v = vendorFor(vendorId);
  if (!v) fail(`--vendor ${Object.keys(VENDORS).join(" | ")}`);
  tool = tool || (typeof a.tool === "string" ? a.tool : v.tools[0]);
  if (!v.tools.includes(tool)) fail(`${v.name}: --tool ${v.tools.join(" | ")}`);
  const method = typeof a.method === "string" ? a.method : v.method;
  if (!v.methods.includes(method)) fail(`${v.name}: --method ${v.methods.join(" | ")}`);
  const keyEnv = tool === "api" ? v.keyEnv : v.toolKeyEnv?.[tool] || TOOL_DRIVERS[tool].keyEnv;
  const key = process.env[keyEnv] || "";
  if (!key) fail(`set ${keyEnv} to a ${v.name} API key with credit (about $${C.DEFAULT_MAX_USD} is spent)`);
  let adminKey = "";
  if (method === "a") {
    adminKey = process.env[v.adminKeyEnv] || "";
    if (!adminKey) fail(`set ${v.adminKeyEnv} to an admin key of the same organization (${v.adminKeyUrl}), or pass --method d to type console readings`);
  }
  const secrets = [key, adminKey].filter(Boolean);
  const redact = C.redactor(secrets);
  const region = typeof a.region === "string" ? a.region : null;
  if (region && !(region in (v.base || {}))) fail(`${v.name}: --region ${Object.keys(v.base).filter((r) => r !== "default").join(" | ") || "(none)"}`);
  const base = typeof a["base-url"] === "string" ? a["base-url"].replace(/\/+$/, "") : v.base?.[region || "default"];
  if (!collecting && !base && !process.env.BILLING_CHECK_API_BASE && (tool === "api" || tool === "qwen")) fail(`${v.name}: pass --base-url ${v.needsBaseUrl}`);
  const ctx = {
    kit,
    v,
    tool,
    method,
    key,
    adminKey,
    secrets,
    redact,
    region,
    ask,
    log,
    collectCmd,
    keyEnv,
    baseUrl: process.env.BILLING_CHECK_API_BASE || base,
    billingBase: process.env.BILLING_CHECK_BILLING_BASE || v.usage?.base,
    balanceUrl: v.balance ? (process.env.BILLING_CHECK_BILLING_BASE ? `${process.env.BILLING_CHECK_BILLING_BASE}${new URL(v.balance.urls?.[region || "default"] || v.balance.url).pathname}` : v.balance.urls?.[region || "default"] || v.balance.url) : null,
  };
  return ctx;
}

/**
 * The billing check. opts: { kit, vendor, tool, a, resultsDir, collectCmd, log, ask }.
 * Returns the written report. Throws CheckError on a refusal (nothing spent).
 */
export async function runBillingCheck({ kit = "any", vendor, tool = null, a = {}, resultsDir, collectCmd, log = console.log, ask = stdinAsk() }) {
  if (typeof a.collect === "string") return collect({ file: path.resolve(a.collect), log, ask, collectCmd });
  const ctx = context(a, { kit, vendorId: vendor ?? a.vendor, tool, collectCmd, ask, log });
  const { v } = ctx;
  ctx.model = typeof a.model === "string" ? a.model : v.defaultModel[ctx.tool] || v.defaultModel.api;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,80}$/.test(ctx.model)) fail("--model <model id>");
  ctx.maxUsd = a["max-usd"] == null ? C.DEFAULT_MAX_USD : Number(a["max-usd"]);
  if (!(ctx.maxUsd > 0 && ctx.maxUsd <= 20)) fail("--max-usd: dollars, above 0 and at most 20");
  ctx.targetUsd = a["target-usd"] == null ? Math.min(DEFAULT_TARGET_USD, ctx.maxUsd / 2) : Number(a["target-usd"]);
  if (!(ctx.targetUsd > 0 && ctx.targetUsd <= ctx.maxUsd)) fail("--target-usd: dollars, above 0 and at most --max-usd");
  const maxTasks = a.tasks == null ? MAX_TASKS : Number(a.tasks);
  if (!(Number.isInteger(maxTasks) && maxTasks >= 1 && maxTasks <= MAX_TASKS)) fail(`--tasks: whole number, 1–${MAX_TASKS}`);
  const waitMin = a.wait == null ? v.waitMin : Number(a.wait);
  if (!(waitMin >= 0 && waitMin <= 240)) fail("--wait: minutes, 0–240");
  // prices: the site's list prices, or --price
  let loaded;
  try {
    loaded = await loadSiteData({ site: siteFile(a) });
  } catch (err) {
    fail(err.message);
  }
  const site = loaded.data;
  ctx.siteData = loaded.siteData;
  const { priceOf: sitePrice, info } = sitePricer(site);
  const overrides = parsePrices(a.price);
  ctx.priceSource = overrides.size ? `${info.source}; --price for ${[...overrides.keys()].join(", ")}` : info.source;
  ctx.priceAsOf = info.asOf;
  ctx.cnyPerUsd = site.sources?.fxUsdCny?.cnyPerUsd ?? null;
  const provider = v.pricingProvider ?? null;
  const priceAs = typeof a["price-as"] === "string" ? a["price-as"] : null;
  ctx.priceAs = priceAs;
  // the vendor's own cache-write rates (OpenAI 30 m / 12 h) over the site's; --price is taken as given
  const priceOf = (c) => {
    if (overrides.has(c.model)) return overrides.get(c.model);
    const m = priceAs && c.model === ctx.model ? priceAs : c.model;
    const p = sitePrice({ ...c, model: m, provider: c.provider ?? provider });
    return p && v.writePrices ? v.writePrices(m, p) : p;
  };
  const mainPrice = priceOf({ model: ctx.model });
  if (!mainPrice) fail(`no list price on the site for ${ctx.model}: pass --price-as <site model id> or --price ${ctx.model}=<input>,<cached>,<output>`);
  if (priceAs) ctx.priceSource += `; ${ctx.model} at ${priceAs}`;
  const ceiling = taskCeilingUsd(ctx.tool, mainPrice);
  if (ceiling > ctx.maxUsd) fail(`one task may cost up to $${ceiling.toFixed(2)} on ${ctx.model}, above --max-usd ${ctx.maxUsd}: raise --max-usd`);

  // before: the key and endpoint check (the balance, or the usage API with the admin key); nothing spent
  if (ctx.method === "a") {
    const now = Math.floor(Date.now() / 1000);
    try {
      await v.usage.read({ adminKey: ctx.adminKey, base: ctx.billingBase, startS: now - 120, endS: now, models: [] });
    } catch (err) {
      await stopOn(ctx, endpointKind(ctx, err, { admin: true }), { what: v.adminWhat || "the usage API", stage: "before", host: hostOf(ctx.billingBase) });
    }
  } else if (ctx.method === "c") {
    try {
      ctx.before = { ...(await M.readBalance(v.balance, { key: ctx.key, url: ctx.balanceUrl, region: ctx.region })), precision: v.balance.precision };
    } catch (err) {
      const c = endpointKind(ctx, err);
      // a balance without the field (MiMo documents no sample response): a finding, then console readings
      if (c.kind === "shape" && v.balance.fallback === "d" && v.methods.includes("d")) {
        const msg = ctx.redact(E.messageOf(c, { v, keyEnv: ctx.keyEnv, model: ctx.model, what: "the balance endpoint" }));
        log(`error: ${msg}`);
        const { url } = C.failureIssueUrl(failureReport(ctx, c, msg, "before", 0));
        for (const l of S.endingLines({ vendor: v.id, name: v.name, tool: ctx.tool, url, finding: true })) log(l);
        log(`\n${v.name}: --method d`);
        ctx.method = "d";
      } else await stopOn(ctx, c, { what: "the balance endpoint", stage: "before", host: hostOf(ctx.balanceUrl) });
    }
  }
  if (ctx.method === "d") {
    const t = await ask(`Open ${v.console} and type the ${v.manual.what} shown now (e.g. 12.34):`, log);
    const r = M.parseReading(t, v.manual.currency);
    if (!r) fail("type the reading as a number, e.g. 12.34");
    ctx.before = { ...r, precision: r.decimals > 0 ? 10 ** -r.decimals : 1 };
  }

  // the batch
  const driver = ctx.tool === "api" ? null : TOOL_DRIVERS[ctx.tool];
  ctx.driver = driver;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "billing-check-"));
  const cleanup = () => fs.rmSync(work, { recursive: true, force: true });
  process.once("exit", cleanup);
  let tctx = null;
  if (driver) {
    tctx = { base: work, model: ctx.model, baseUrl: ctx.baseUrl, timeoutMs: (FAST() ? 0.5 : 10) * 60000, dropVars: Object.values(VENDORS).flatMap((x) => [x.keyEnv, x.adminKeyEnv]).filter(Boolean) };
    Object.assign(tctx, driver.setup(work));
    const bin = typeof a.bin === "string" ? a.bin : driver.bin;
    const vr = await (await import("./drivers.mjs")).runChild(bin, ["--version"], { cwd: work, env: driver.env(tctx, "x"), timeoutMs: 30000 });
    if (vr.error) {
      cleanup();
      fail(`${driver.name} not found: install it or pass --bin <path>`);
    }
    ctx.toolVersion = (vr.stdout.match(/\d+\.\d+\.\d+[\w.-]*/) || [null])[0];
    ctx.bin = bin;
  }
  log(ctx.redact(`billing-check · ${v.name} · ${driver ? driver.name : "direct API"} · ${ctx.model} · method ${ctx.method} (${{ a: "usage API", b: "per-response cost", c: "balance", d: "console reading" }[ctx.method]}) · target $${ctx.targetUsd} · stop before $${ctx.maxUsd}`));
  const calls = [];
  const taskUsd = [];
  ctx.stopReason = "done";
  ctx.taskCount = 0;
  ctx.toolUsd = driver ? 0 : null;
  const spent = () => C.priceBatch(calls, priceOf).usd.total;
  const startMs = Date.now();
  const fetchRetry = FAST() ? [1, 1, 1] : undefined;
  for (let i = 1; i <= maxTasks; i++) {
    const s0 = spent();
    if (s0 >= ctx.targetUsd) break;
    if (!C.mayStart(s0, C.nextEstimate(taskUsd, ceiling), ctx.maxUsd)) {
      ctx.stopReason = "max_usd";
      break;
    }
    let r;
    if (!driver) {
      r = await runApiTask(v, { baseUrl: ctx.baseUrl, key: ctx.key, model: ctx.model, seed: i, ord0: calls.length, retryMs: fetchRetry, rateMs: FAST() ? 1 : 10000, onRetry: ({ waitMs }) => log(`  ${v.name} rate-limited the key (HTTP 429): retrying once in ${Math.round(waitMs / 1000)} s`) });
      calls.push(...r.calls);
    } else {
      r = await runToolTask(driver, tctx, { bin: ctx.bin, key: ctx.key, model: ctx.model, seed: i, budgetLeft: () => ctx.maxUsd - spent(), log: (l) => log(ctx.redact(l)) });
      calls.length = 0;
      calls.push(...driver.calls(tctx));
      for (const t of r.turns) if (fin(t.toolUsd)) ctx.toolUsd += t.toolUsd;
    }
    ctx.taskCount = i;
    const s1 = spent();
    taskUsd.push(s1 - s0);
    log(ctx.redact(`  task ${String(i).padStart(2)}  calls ${String(calls.length).padStart(3)}  logged $${s1.toFixed(4)}`));
    const stopArgs = { calls: calls.length, cleanup };
    if (r.stop === "http_error") {
      await stopOn(ctx, E.classify(v.id, r.fail), stopArgs);
      break;
    }
    if (r.stop === "no_usage") {
      await stopOn(ctx, { kind: "no_usage", status: 200, code: null }, stopArgs);
      break;
    }
    if (r.stop === "tool_error") {
      const c = r.fail ? E.classify(v.id, r.fail) : { kind: "tool_error", status: null, code: E.safeCode(r.exit) };
      // a tool reports no network error code, and may print an error without a status: a tool error
      await stopOn(ctx, c.kind === "network" || (c.kind === "http" && c.status == null) ? { kind: "tool_error", status: null, code: E.safeCode(r.exit) } : c, stopArgs);
      break;
    }
    if (driver && !r.stop && calls.length === 0) await stopOn(ctx, { kind: "no_calls_logged", status: null, code: null }, stopArgs);
    if (r.stop === "not_api_key") {
      cleanup();
      fail(`${driver.name} did not use the API key (apiKeySource ${r.apiKeySource ?? "none"}): nothing to compare; update ${driver.name} and run billing-check again`);
    }
    if (r.stop === "tool_missing") {
      cleanup();
      fail(`${driver.name} not found: install it or pass --bin <path>`);
    }
    if (r.stop === "budget") {
      ctx.stopReason = "max_usd";
      break;
    }
    if (r.errors || (r.turns && r.turns.some((t) => t.code !== 0))) {
      ctx.stopReason = "errors";
      break;
    }
  }
  const endMs = Date.now();
  cleanup();
  ctx.calls = calls;
  ctx.window = { startS: Math.floor(startMs / 1000), endS: Math.ceil(endMs / 1000) };
  const batch = C.priceBatch(calls, priceOf);
  const billed = batch.calls ? await readBilled(ctx, { batch, waitMin, log }) : { none: true };
  const report = buildReport(ctx, batch, billed, {});
  const file = resultsFile(resultsDir, a, v.id, ctx.tool);
  return printAndWrite(ctx, report, file, log);
}

/** --collect <file>: the billing reading again for a pending result; rewrites the file. */
export async function collect({ file, log = console.log, ask = stdinAsk(), collectCmd }) {
  let r;
  try {
    r = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fail(`--collect: cannot read ${file}`);
  }
  if (r.schema !== C.SCHEMA) fail(`--collect: ${path.basename(file)} is not a billing-check result`);
  const ctx = context({ tool: r.tool, method: r.method, region: r.region ?? undefined }, { kit: r.kit, vendorId: r.vendor, tool: r.tool, collectCmd, ask, log, collecting: true });
  ctx.model = r.model;
  ctx.window = r.window;
  ctx.maxUsd = r.maxUsd;
  ctx.targetUsd = r.targetUsd;
  ctx.stopReason = r.stopReason;
  ctx.taskCount = r.tasks;
  ctx.toolVersion = r.toolVersion;
  ctx.toolUsd = r.toolUsd;
  ctx.failure = r.failure ?? null;
  ctx.priceSource = r.prices?.source;
  ctx.priceAsOf = r.prices?.asOf;
  ctx.calls = [];
  // the prices are the run's own; the site data only for the USD/CNY rate when the billing had none
  ctx.siteData = r.siteData ?? null;
  ctx.cnyPerUsd = r.billed?.fx ?? (await loadSiteData({ site: siteFile({}) })).data.sources?.fxUsdCny?.cnyPerUsd ?? null;
  if (r.before) ctx.before = r.before;
  if (r.method === "b") fail("--collect: a per-response result is complete when written");
  const batch = { calls: r.calls, tokens: r.batch.tokens, usd: r.batch.usd, unpriced: r.batch.unpriced || [], byModel: Object.fromEntries(Object.entries(r.batch.byModel).map(([m, b]) => [m, { ...b, price: r.prices.byModel[m] }])) };
  const billed = await readBilled(ctx, { batch, waitMin: 0, log });
  const report = buildReport(ctx, batch, billed, { collectedAt: new Date().toISOString().slice(0, 16) + "Z" });
  return printAndWrite(ctx, report, file, log);
}

/** Help text of the billing-check command; `cmd` is how the kit page spells it. */
export function helpText(cmd) {
  const rows = Object.values(VENDORS).map((v) => `  ${v.id.padEnd(10)} ${v.tools.join(", ").padEnd(17)} method ${v.methods.join(" or ")}  key ${v.keyEnv}${v.adminKeyEnv ? ` + ${v.adminKeyEnv}` : ""}`);
  return `${cmd} --vendor <id> [--tool <tool>] [--model <id>] [--max-usd ${C.DEFAULT_MAX_USD}] [--target-usd ${DEFAULT_TARGET_USD}] [--tasks N] [--wait <min>]
    [--method a|b|c|d] [--region <id>] [--base-url <url>] [--price-as <site model>] [--price <model>=<in>,<cached>,<out>] [--bin <path>] [--out <file>] [--site <combined.json>]
${cmd} --collect <result file>
vendors (tools, methods, keys):
${rows.join("\n")}`;
}

/** The command: prints the result or the refusal; returns the report or null. */
export async function cli(a, { kit, vendor = null, tool = null, resultsDir, collectCmd, log = console.log, err = console.error, ask }) {
  if (a.help) {
    log(helpText(collectCmd));
    return null;
  }
  try {
    return await runBillingCheck({ kit, vendor: vendor ?? a.vendor, tool, a, resultsDir, collectCmd, log, ask });
  } catch (e) {
    if (!(e instanceof CheckError)) throw e;
    err(`error: ${e.message}`);
    for (const l of e.extra || []) err(l);
    if (e instanceof CheckFailure) {
      const { url } = C.failureIssueUrl(e.report);
      for (const l of S.endingLines({ vendor: e.report.vendor, name: e.name_, tool: e.report.tool, url, finding: true })) log(l);
    }
    process.exitCode = 1;
    return null;
  }
}
