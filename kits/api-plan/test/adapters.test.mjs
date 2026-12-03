// node --test kits/api-plan/test/*.test.mjs
// Adapters: request format per API style, usage parsing, meter parsing against recorded shapes,
// manual input.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS, adapterFor, adapterForPlan, allowancePrimary, baseUrlFor, MeterShapeError, parseGlm, parseMinimax, parseBailian, parseDeeprelay, parseOllama, parseMimo, parseOpencode, planAllowance, reconcileBailian, toEpochS, windowDef } from "../scripts/adapters.mjs";
import { MONTH_FACTORS } from "../../lib/windows.mjs";
import { requestFor, requestOf, usageFrom, parseManual, redact } from "../scripts/api-plan.mjs";
import { promptAt, workloadHash, CYCLE } from "../workload/prompts.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FX = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "meters.json"), "utf8"));

test("every adapter has an env var, a base URL, a meter mode, a dashboard and a primary window with a month factor", () => {
  const ids = Object.keys(ADAPTERS);
  assert.deepEqual(ids.sort(), ["bailian", "deeprelay", "glm", "kimi", "mimo", "minimax", "ollama", "opencode", "opendesign", "step"]);
  for (const ad of Object.values(ADAPTERS)) {
    assert.match(ad.env, /^[A-Z][A-Z0-9_]*_API_KEY$/, ad.id);
    assert.match(baseUrlFor(ad), /^https:\/\//, ad.id);
    assert.ok(ad.meter.modes.includes(ad.meter.default), ad.id);
    assert.match(ad.meter.dashboard, /^https:\/\//, ad.id);
    assert.ok(ad.meter.windows[ad.meter.primary]?.monthFactor > 0, `${ad.id} primary ${ad.meter.primary}`);
    if (ad.meter.default === "auto") assert.equal(typeof ad.meter.parse, "function", ad.id);
    assert.ok(!("target" in ad.meter), "every run stops on the shared rule");
  }
  assert.equal(ADAPTERS.kimi.meter.default, "manual");
  assert.equal(ADAPTERS.step.meter.default, "manual");
  assert.equal(ADAPTERS.opendesign.meter.default, "manual");
  for (const id of ["glm", "minimax", "bailian", "deeprelay", "ollama", "mimo", "opencode"]) assert.equal(ADAPTERS[id].meter.default, "auto", id);
  assert.equal(ADAPTERS.glm.meter.endpoint, "undocumented");
});

test("site plan names map to their adapter", () => {
  const cases = {
    "Kimi Allegretto": "kimi",
    "Kimi Ultra": "kimi",
    "GLM Coding Lite ¥118 (mixed)": "glm",
    "MiniMax M Plan Go (CN)": "minimax",
    "MiniMax Token Plan Plus (Global)": "minimax",
    "阿里云百炼 Token Plan Pro (¥312)": "bailian",
    "Qwen Token Plan Standard": "bailian",
    "DeepRelay Base": "deeprelay",
    "Ollama Pro": "ollama",
    "Step Plan Plus (¥99)": "step",
    "Step Plan Max ¥399 (peak)": "step",
    "Step Plan Pro ¥199 (off-peak)": "step",
    "Step Plan Mini ¥49, existing subscribers (peak)": "step",
    "Step Plan Max ¥699, existing subscribers (off-peak)": "step",
    "MiMo Token Plan Lite (peak)": "mimo",
    "OpenCode Go": "opencode",
    "OpenCode Go Teams": "opencode",
    "OpenDesign Go": "opendesign",
    "OpenDesign Go Max": "opendesign",
  };
  for (const [plan, id] of Object.entries(cases)) assert.equal(adapterForPlan(plan)?.id, id, plan);
  assert.equal(adapterForPlan("Tencent Token Plan Lite"), null);
  assert.equal(adapterForPlan("ChatGPT Plus"), null);
});

test("base URLs per region and API style; --base-url wins", () => {
  assert.equal(baseUrlFor(ADAPTERS.glm), "https://api.z.ai/api/coding/paas/v4");
  assert.equal(baseUrlFor(ADAPTERS.glm, { region: "cn" }), "https://open.bigmodel.cn/api/coding/paas/v4");
  assert.equal(baseUrlFor(ADAPTERS.glm, { api: "anthropic" }), "https://api.z.ai/api/anthropic");
  assert.equal(baseUrlFor(ADAPTERS.minimax), "https://api.minimax.io/anthropic");
  assert.equal(baseUrlFor(ADAPTERS.bailian, { region: "intl" }), "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1");
  assert.equal(baseUrlFor(ADAPTERS.mimo, { region: "sgp" }), "https://token-plan-sgp.xiaomimimo.com/v1");
  assert.equal(baseUrlFor(ADAPTERS.ollama), "https://ollama.com");
  assert.equal(baseUrlFor(ADAPTERS.kimi, { override: "http://127.0.0.1:9/x/" }), "http://127.0.0.1:9/x");
  assert.throws(() => baseUrlFor(ADAPTERS.deeprelay, { api: "anthropic" }), /no anthropic endpoint/);
});

test("request format: OpenAI chat/completions, Anthropic messages with a cached system block, Ollama /api/chat", () => {
  const shared = promptAt(0, "t");
  const unique = promptAt(2, "t");
  const o = requestFor("openai", "https://h/v1", "KEY", "glm-5.3", shared, 4000);
  assert.equal(o.url, "https://h/v1/chat/completions");
  assert.equal(o.headers.authorization, "Bearer KEY");
  assert.equal(o.body.model, "glm-5.3");
  assert.equal(o.body.max_tokens, 4000);
  assert.equal(o.body.stream, false);
  assert.deepEqual(o.body.messages.map((m) => m.role), ["system", "user"]);
  const a = requestFor("anthropic", "https://h/anthropic", "KEY", "MiniMax-M3", shared, 1000);
  assert.equal(a.url, "https://h/anthropic/v1/messages");
  assert.equal(a.headers["x-api-key"], "KEY");
  assert.equal(a.headers["anthropic-version"], "2023-06-01");
  assert.deepEqual(a.body.system[0].cache_control, { type: "ephemeral" });
  assert.equal(typeof requestFor("anthropic", "https://h", "K", "m", unique, 10).body.system, "string", "unique prompts are not cache-marked");
  const l = requestFor("ollama", "https://ollama.com", "KEY", "deepseek-v4.1-flash", shared, 500);
  assert.equal(l.url, "https://ollama.com/api/chat");
  assert.equal(l.body.stream, false);
  assert.equal(l.body.options.num_predict, 500);
});

test("usage: OpenAI cached variants, Anthropic cache read / write, Ollama counts, missing usage", () => {
  assert.deepEqual(usageFrom("openai", { usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 50 } } }), { uncached: 200, cached: 800, cacheWrite: 0, output: 200, reasoning: 50 });
  assert.equal(usageFrom("openai", { usage: { prompt_tokens: 1000, completion_tokens: 5, cached_tokens: 300 } }).cached, 300, "Moonshot-style cached_tokens");
  assert.equal(usageFrom("openai", { usage: { prompt_tokens: 1000, completion_tokens: 5, prompt_cache_hit_tokens: 600 } }).cached, 600, "DeepSeek-style prompt_cache_hit_tokens");
  const over = usageFrom("openai", { usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 400 } } });
  assert.equal(over.uncached, 100);
  assert.equal(over.cached, 0);
  assert.equal(over.cachedExceedsInput, true);
  assert.deepEqual(usageFrom("anthropic", { usage: { input_tokens: 50, cache_read_input_tokens: 7000, cache_creation_input_tokens: 10, output_tokens: 900 } }), { uncached: 50, cached: 7000, cacheWrite: 10, output: 900, reasoning: 0 });
  assert.deepEqual(usageFrom("ollama", { prompt_eval_count: 3000, eval_count: 700 }), { uncached: 3000, cached: 0, cacheWrite: 0, output: 700, reasoning: 0 });
  assert.equal(usageFrom("openai", { choices: [] }), null);
  assert.equal(usageFrom("ollama", { message: {} }), null);
});

test("meter: GLM windows by unit + number, MCP pool ignored, ordinal fallback", () => {
  const r = parseGlm(FX.glm);
  assert.deepEqual(Object.keys(r.windows).sort(), ["5h", "weekly"]);
  assert.deepEqual(r.windows["5h"], { used: 23, capacity: 100, unit: "%", resetsAt: 1764337200 });
  assert.equal(r.windows.weekly.used, 41);
  assert.equal(r.windows.weekly.resetsAt, 1764806400);
  const n = parseGlm(FX.glmNoUnits);
  assert.equal(n.windows["5h"].used, 7);
  assert.equal(n.windows.weekly.used, 2);
  assert.throws(() => parseGlm({ data: {} }), (e) => e instanceof MeterShapeError && /--manual/.test(e.message));
  assert.throws(() => parseGlm({ data: { limits: [{ type: "TIME_LIMIT", percentage: 1 }] } }), /no TOKENS_LIMIT/);
});

test("meter: a GLM 1-day TOKENS_LIMIT is a daily window (× 28 on the weekly basis), not weekly", () => {
  const r = parseGlm({ data: { limits: [{ type: "TOKENS_LIMIT", unit: 1, number: 1, percentage: 9 }, { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 41 }, { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 23 }] } });
  assert.deepEqual(Object.keys(r.windows).sort(), ["5h", "daily", "weekly"]);
  assert.equal(r.windows.daily.used, 9);
  assert.equal(r.windows.weekly.used, 41);
  assert.equal(windowDef(ADAPTERS.glm, "daily").monthFactor, 28);
  assert.equal(windowDef(ADAPTERS.glm, "weekly").monthFactor, 4);
});

test("month factors come from the shared table: weekly × 4 everywhere (Kimi legacy too), monthly × 1, daily × 28, 5h none", () => {
  for (const ad of Object.values(ADAPTERS)) {
    for (const [name, def] of Object.entries(ad.meter.windows)) {
      const base = name.split("-")[0];
      assert.equal(def.monthFactor, MONTH_FACTORS[base].perMonth, `${ad.id} ${name}`);
      assert.ok(def.monthFactorSource, `${ad.id} ${name} source`);
    }
  }
  assert.equal(ADAPTERS.kimi.meter.windows.weekly.monthFactor, 4);
  assert.equal(windowDef(ADAPTERS.glm, "weekly-1").monthFactor, 4, "a second GLM weekly window");
});

test("meter: Bailian unit from the field name and the range across readings", () => {
  // *Percentage fields are used ratios 0–1 (bl renders percentage × 100)
  const a = parseBailian({ per1MonthPercentage: 0.5, per5HourPercentage: 0.02 });
  assert.equal(a.windows.monthly.used, 50);
  assert.equal(a.windows.monthly.scale, "ratio");
  // a value above 1 can only be a percentage
  const b = parseBailian({ per1MonthPercentage: 12.5 });
  assert.equal(b.windows.monthly.used, 12.5);
  assert.equal(b.windows.monthly.scale, "percent");
  // across a run: one reading above 1 makes the low readings percentages too
  const run = [0.5, 0.8, 1.6].map((v) => parseBailian({ per1MonthPercentage: v }).windows.monthly);
  assert.equal(reconcileBailian(run), 2);
  assert.deepEqual(run.map((w) => w.used), [0.5, 0.8, 1.6]);
  const low = [0.2, 0.25, 0.3].map((v) => parseBailian({ per1MonthPercentage: v }).windows.monthly);
  assert.equal(reconcileBailian(low), 0);
  assert.deepEqual(low.map((w) => Math.round(w.used * 1e9) / 1e9), [20, 25, 30]);
});

test("meter: MiniMax counts are remaining (used = total − remaining); percent variant; text model picked; bad key", () => {
  const r = parseMinimax(FX.minimax, { model: "MiniMax-M3" });
  assert.deepEqual(r.windows["5h"], { used: 363, capacity: 1500, unit: "count", resetsAt: 1764334800 });
  assert.deepEqual(r.windows.weekly, { used: 1350, capacity: 15000, unit: "count", resetsAt: 1764633600 });
  assert.equal(r.meterModel, "MiniMax-M*");
  const p = parseMinimax(FX.minimaxPercent);
  assert.equal(p.windows["5h"].used, 12);
  assert.equal(p.windows["5h"].unit, "%");
  assert.equal(p.windows.weekly.used, 7.5);
  assert.throws(() => parseMinimax(FX.minimaxBadKey), /status_code 1004 .*Token Plan key/);
  assert.throws(() => parseMinimax({ hello: 1 }), (e) => e instanceof MeterShapeError && /top-level keys: hello/.test(e.message));
});

test("meter: Bailian ratios inside an embedded JSON string; hasQuotaData false", () => {
  const r = parseBailian(FX.bailian);
  assert.ok(Math.abs(r.windows["5h"].used - 12.34) < 1e-9);
  assert.ok(Math.abs(r.windows.weekly.used - 5.67) < 1e-9);
  assert.ok(Math.abs(r.windows.monthly.used - 2.1) < 1e-9);
  assert.equal(r.windows.monthly.resetsAt, Date.parse("2026-12-01T00:00:00Z") / 1000);
  assert.throws(() => parseBailian(FX.bailianNoPlan), /hasQuotaData is false/);
  assert.throws(() => parseBailian({ requestId: "x", data: { other: 1 } }), (e) => e instanceof MeterShapeError && /--manual/.test(e.message));
});

test("meter: DeepRelay weighted tokens, monthly from usage and by_model, weekly from weekly_by_model", () => {
  const r = parseDeeprelay(FX.deeprelay);
  assert.deepEqual(r.windows["monthly-input"], { used: 41250000, capacity: 500000000, unit: "weighted tokens", resetsAt: null });
  assert.equal(r.windows["monthly-output"].used, 950000);
  assert.equal(r.windows["weekly-input"].used, 9000000);
  assert.equal(r.windows["weekly-input"].capacity, 125000000);
  assert.equal(r.windows["weekly-output"].used, 200000);
  assert.equal(r.windows["weekly-input"].resetsAt, Date.parse("2026-12-01T10:00:00Z") / 1000);
  assert.throws(() => parseDeeprelay(FX.deeprelayUnsubscribed), /usage is null/);
  assert.throws(() => parseDeeprelay({ quota: { foo: 1 }, usage: {} }), (e) => e instanceof MeterShapeError);
});

test("meter: Ollama current plan in USD credits, legacy plan in percent", () => {
  const r = parseOllama(FX.ollama);
  assert.deepEqual(r.windows.monthly, { used: 27.5, capacity: 100, unit: "USD credits", resetsAt: Date.parse("2026-10-15T09:30:00Z") / 1000 });
  const l = parseOllama(FX.ollamaLegacy);
  assert.equal(l.windows.session.used, 25);
  assert.equal(l.windows.weekly.used, 60);
  assert.equal(l.windows.monthly, undefined);
  assert.throws(() => parseOllama({ purchased: {} }), MeterShapeError);
});

test("meter: MiMo credits and UTC period end", () => {
  const r = parseMimo(FX.mimo);
  assert.deepEqual(r.windows.monthly, { used: 4500000, capacity: 60000000, unit: "credits", resetsAt: Date.parse("2026-12-01T00:00:00Z") / 1000 });
  assert.throws(() => parseMimo({ object: "token_plan" }), MeterShapeError);
});

test("meter: OpenCode Go usage percent per window, rolling = 5h, ISO resets; unknown shape", () => {
  const r = parseOpencode(FX.opencode);
  assert.deepEqual(r.windows["5h"], { used: 12, capacity: 100, unit: "%", resetsAt: Date.parse("2026-11-29T14:00:00Z") / 1000 });
  assert.equal(r.windows.weekly.used, 41);
  assert.equal(r.windows.monthly.used, 100);
  assert.throws(() => parseOpencode({ error: "x" }), MeterShapeError);
  assert.throws(() => parseOpencode({ usage: { rolling: {} } }), MeterShapeError);
});

test("OpenCode Go and OpenDesign Go: endpoints, key variables, request headers, fees and stated $ per window and model", () => {
  assert.equal(baseUrlFor(ADAPTERS.opencode), "https://opencode.ai/inference/go/openai/v1");
  assert.equal(baseUrlFor(ADAPTERS.opencode, { api: "anthropic" }), "https://opencode.ai/inference/go/anthropic");
  assert.equal(baseUrlFor(ADAPTERS.opendesign), "https://amr-link.open-design.ai/v1");
  assert.equal(baseUrlFor(ADAPTERS.opendesign, { api: "anthropic" }), "https://amr-link.open-design.ai");
  assert.equal(ADAPTERS.opencode.env, "OPENCODE_API_KEY");
  assert.equal(ADAPTERS.opendesign.env, "COROUTER_API_KEY");
  assert.equal(ADAPTERS.opencode.meter.url.default, "https://opencode.ai/inference/go/v1/usage");
  assert.deepEqual(ADAPTERS.opencode.meter.headers("K"), { Authorization: "Bearer K" });
  const ctx = { api: "openai", baseUrl: "https://h/v1", model: "kimi-k3", adapter: ADAPTERS.opencode, session: "s-1" };
  const req = requestOf(ctx, "KEY", promptAt(0, "t"), 100);
  assert.equal(req.url, "https://h/v1/chat/completions");
  assert.equal(req.headers.authorization, "Bearer KEY");
  assert.equal(req.headers["x-opencode-session"], "s-1");
  assert.equal(req.headers["user-agent"], "ai-plan-value-api-plan-kit");
  const a = requestOf({ ...ctx, api: "anthropic", baseUrl: "https://opencode.ai/inference/go/anthropic" }, "KEY", promptAt(0, "t"), 100);
  assert.equal(a.url, "https://opencode.ai/inference/go/anthropic/v1/messages");
  assert.equal(requestOf({ ...ctx, adapter: ADAPTERS.opendesign }, "KEY", promptAt(0, "t"), 100).headers["x-opencode-session"], undefined);
  // OpenCode Go: monthly limit per model, 5h 20%, weekly 50%; Teams = Go + $5; the monthly window runs out first
  assert.deepEqual(planAllowance(ADAPTERS.opencode, "OpenCode Go", "kimi-k3").usd, { "5h": 3, weekly: 7.5, monthly: 15 });
  assert.deepEqual(planAllowance(ADAPTERS.opencode, "OpenCode Go Plus", "opencode-go/glm-5.3").usd, { "5h": 80, weekly: 200, monthly: 400 });
  assert.deepEqual(planAllowance(ADAPTERS.opencode, "OpenCode Go Teams", "claude-haiku-5.5").usd, { "5h": 4, weekly: 10, monthly: 20 });
  assert.equal(allowancePrimary(ADAPTERS.opencode, "OpenCode Go", "kimi-k3"), "monthly");
  assert.equal(planAllowance(ADAPTERS.opencode, "OpenCode Go", "no-such-model"), null);
  // OpenDesign Go: min(card $, 1× pool ÷ multiplier); weekly ties monthly (× 4) and is the smaller pool
  assert.deepEqual(planAllowance(ADAPTERS.opendesign, "OpenDesign Go", "glm-5.3-flash").usd, { "5h": 5, weekly: 15, monthly: 60 });
  assert.deepEqual(planAllowance(ADAPTERS.opendesign, "OpenDesign Go", "deepseek-v4.1-flash").usd, { "5h": 10, weekly: 30, monthly: 120 });
  assert.deepEqual(planAllowance(ADAPTERS.opendesign, "OpenDesign Go", "deepseek-v4.1-flash-eco").usd, { "5h": 18, weekly: 55, monthly: 220 });
  assert.deepEqual(planAllowance(ADAPTERS.opendesign, "OpenDesign Go", "gpt-6-luna").usd, { "5h": 1.25, weekly: 3.75, monthly: 15 });
  assert.deepEqual(planAllowance(ADAPTERS.opendesign, "OpenDesign Go Pro", "deepseek-v4.1-flash-eco").usd, { weekly: 90, monthly: 660 });
  assert.equal(allowancePrimary(ADAPTERS.opendesign, "OpenDesign Go", "glm-5.3-flash"), "weekly");
  for (const [plan, usd, first] of [["OpenDesign Go", 10, 8], ["OpenDesign Go Plus", 20, 16], ["OpenDesign Go Pro", 100, 80], ["OpenDesign Go Max", 200, 160]]) {
    const r = ADAPTERS.opendesign.planTable.find((x) => x.plan === plan);
    assert.ok(r.notOnSite && r.usd === usd && r.firstMonthUsd === first && /^https:\/\//.test(r.source), plan);
  }
});

test("toEpochS reads ms, s, ISO and space-separated UTC", () => {
  assert.equal(toEpochS(1764334800000), 1764334800);
  assert.equal(toEpochS(1764334800), 1764334800);
  assert.equal(toEpochS("1764334800000"), 1764334800);
  assert.equal(toEpochS("2026-12-01 00:00:00"), Date.parse("2026-12-01T00:00:00Z") / 1000);
  assert.equal(toEpochS(0), null);
  assert.equal(toEpochS("soon"), null);
});

test("manual input: %, left, credits, commas, resolution; bad values rejected", () => {
  assert.deepEqual(parseManual("37.5%"), { used: 37.5, q: 0.1, left: false });
  assert.deepEqual(parseManual(" 1.92 "), { used: 1.92, q: 0.01, left: false });
  assert.deepEqual(parseManual("62.5% left"), { used: 37.5, q: 0.1, left: true });
  assert.deepEqual(parseManual("left 40%"), { used: 60, q: 1, left: true });
  assert.deepEqual(parseManual("1,234,567", { unit: "credits" }), { used: 1234567, q: 1, left: false });
  assert.deepEqual(parseManual("900 left", { unit: "credits", capacity: 1000 }), { used: 100, q: 1, left: true });
  assert.equal(parseManual("900 left", { unit: "credits" }).used, -900, "no capacity: left kept as a negative, the change is still right");
  assert.throws(() => parseManual("abc"), /type a number/);
  assert.throws(() => parseManual("120%"), /above 100/);
  assert.throws(() => parseManual("5%", { unit: "credits" }), /not %/);
  assert.throws(() => parseManual(""), /type a number/);
});

test("kits/NEEDED.md names this kit with each plan's meter mode", async () => {
  const MN = await import("../../../scripts/measurement-needs.mjs");
  const site = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "..", "public", "data", "combined.json"), "utf8"));
  let n = 0;
  for (const plan of new Set(site.entries.map((e) => e.plan))) {
    const ad = adapterForPlan(plan);
    if (!ad) continue;
    n++;
    const mode = ad.meter.default === "auto" ? "automatic" : "manual";
    const KS = await import("../../../scripts/kit-status.mjs");
    const suffix = KS.isTested(KS.entryOf(KS.loadStatus(), "api-plan", ad.id)) ? "" : MN.UNTESTED_SUFFIX;
    assert.equal(MN.kitText(plan), `[Kit: API plans (${mode})](api-plan/README.md)${suffix}`, plan);
  }
  assert.ok(n > 30);
});

test("adapterFor is case-insensitive; unknown is null", () => {
  assert.equal(adapterFor("GLM").id, "glm");
  assert.equal(adapterFor("nope"), null);
});

test("workload is fixed: same tag, same prompts; unique prompts differ by tag; 2:1 shared:unique", () => {
  assert.deepEqual(CYCLE, ["shared", "shared", "unique"]);
  assert.deepEqual(promptAt(5, "a"), promptAt(5, "a"));
  assert.notEqual(promptAt(2, "a").user, promptAt(2, "b").user);
  assert.equal(promptAt(0, "a").system, promptAt(1, "b").system, "shared prefix identical across runs");
  assert.ok(promptAt(0).system.length > 20000);
  assert.match(workloadHash(), /^[0-9a-f]{16}$/);
});

test("redact replaces registered keys only", () => {
  assert.equal(redact("nothing here"), "nothing here");
});

test("model ids: GLM takes glm-5-3, glm-5.3 and GLM-5.3 as glm-5.3; other adapters keep --model as typed; every adapter has a priced default", async () => {
  const { apiModelOf } = await import("../scripts/adapters.mjs");
  const { siteModelId, priceFromSite } = await import("../scripts/site.mjs");
  const glm = ADAPTERS.glm;
  for (const m of ["glm-5-3", "glm-5.3", "GLM-5.3"]) assert.equal(apiModelOf(glm, m), "glm-5.3", m);
  assert.equal(apiModelOf(glm, "glm-5-3-flash"), "glm-5.3-flash");
  assert.equal(apiModelOf(glm, "glm-5.3-flash"), "glm-5.3-flash");
  assert.equal(apiModelOf(ADAPTERS.minimax, "MiniMax-M3"), "MiniMax-M3");
  const site = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "..", "public", "data", "combined.json"), "utf8"));
  for (const ad of Object.values(ADAPTERS)) {
    assert.ok(ad.defaultModel, `${ad.id}: no defaultModel`);
    assert.ok(priceFromSite(site, siteModelId(ad.defaultModel)), `${ad.id}: default ${ad.defaultModel} has no site price`);
  }
});

test("plans prints the --model form and the peak / mixed line; estimate adds the 5-hour pause line", async () => {
  const { spawnSync } = await import("node:child_process");
  const SCRIPT = path.join(here, "..", "scripts", "api-plan.mjs");
  const p = spawnSync(process.execPath, [SCRIPT, "plans", "--provider", "glm"], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /--model: glm-5\.3, glm-5\.3-flash/);
  assert.ok(!/models: glm-5-3/.test(p.stdout));
  assert.match(p.stdout, /^default --model glm-5\.3$/m);
  assert.match(p.stdout, /^\(peak\): the site's value for calls in GLM's peak hours; \(mixed\): the value between peak and off-peak\. Pick \(peak\) when the whole run falls in peak hours, else \(mixed\)\.$/m);
  const k = spawnSync(process.execPath, [SCRIPT, "plans", "--provider", "kimi"], { encoding: "utf8" });
  assert.ok(!/\(peak\):/.test(k.stdout), "no peak line without peak plans");
  const e = spawnSync(process.execPath, [SCRIPT, "estimate"], { encoding: "utf8" });
  assert.match(e.stdout, /^Time: plus up to 5 h per pause when a 5-hour or session window fills\.$/m);
});

test("Step Plan: plans lists the default-visible (peak) names with the Step peak line; --plan takes (off-peak) and existing-subscriber names; CNY fee from the billing record", async () => {
  const { spawnSync } = await import("node:child_process");
  const { plansFor, planFee } = await import("../scripts/site.mjs");
  const SCRIPT = path.join(here, "..", "scripts", "api-plan.mjs");
  const aaPricing = { inputPer1M: 1.05, cacheHitPer1M: 0.105, outputPer1M: 3 };
  // the names scripts/refresh-data.mjs gives Fei2411's 忙时 / 闲时 / 老客 rows, with its flags
  const row = (plan, priceUsd, isOffPeak, isLegacy) => ({ id: `${plan}::step-5`, plan, billing: "subscription", priceUsd, isOffPeak, isLegacy, baseModelId: "step-5", subsidyMultiple: 10, aaPricing });
  const site = {
    sources: { fxUsdCny: { name: "ECB", cnyPerUsd: 6.6605, rateDate: "2026-12-02" } },
    entries: [
      row("Step Plan Plus ¥99 (peak)", 14.8637, false, false),
      row("Step Plan Plus ¥99 (off-peak)", 14.8637, true, false),
      row("Step Plan Max ¥399 (peak)", 59.9054, false, false),
      row("Step Plan Max ¥399 (off-peak)", 59.9054, true, false),
      row("Step Plan Mini ¥49, existing subscribers (peak)", 7.3568, false, true),
      row("Step Plan Max ¥699, existing subscribers (off-peak)", 104.9471, true, true),
    ],
  };
  assert.deepEqual(plansFor(site, ADAPTERS.step), ["Step Plan Max ¥399 (peak)", "Step Plan Plus ¥99 (peak)"]);
  for (const [plan, local] of [["Step Plan Plus ¥99 (off-peak)", 99], ["Step Plan Max ¥399 (peak)", 399], ["Step Plan Mini ¥49, existing subscribers (peak)", 49], ["Step Plan Max ¥699, existing subscribers (off-peak)", 699]]) {
    const fee = planFee(site, plan, ADAPTERS.step);
    assert.equal(fee.currency, "CNY", plan);
    assert.equal(fee.feeLocal, local, plan);
    assert.match(fee.billingSource, /^https:\/\/platform\.stepfun\.com\/docs\/zh\//, plan);
  }
  assert.equal(ADAPTERS.step.defaultModel, "step-5");
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR, "step-site-"));
  const file = path.join(dir, "combined.json");
  fs.writeFileSync(file, JSON.stringify(site));
  const p = spawnSync(process.execPath, [SCRIPT, "plans", "--provider", "step", "--site", file], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stderr.replace(os.homedir(), "~"), `site data: ${file.replace(os.homedir(), "~")}, built ${site.generatedAt ? `${new Date(site.generatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "unknown date"}\n`, "--site: that file, no download");
  assert.match(p.stdout, /^Step Plan Plus ¥99 \(peak\)  ·  ¥99 = \$14\.86\/month/m);
  assert.ok(!/off-peak\)  ·|existing subscribers/.test(p.stdout), "off-peak and existing-subscriber names are not listed");
  assert.match(p.stdout, /^\(peak\): the site's value for calls Monday–Friday 09:00–12:00 and 14:00–18:00 Beijing time; \(off-peak\): every other hour\. Pick \(peak\) when the whole run falls in those hours, else the same plan name with \(off-peak\)\.$/m);
  assert.ok(!/GLM's peak hours/.test(p.stdout), "no GLM line for Step");
});
