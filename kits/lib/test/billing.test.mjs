// Billing check (kits/lib/billing): the verdicts, each method (a)–(d) end to end on fake tools and
// a fake vendor on a random free port, the budget cap, key redaction, the temporary home, --collect.
// No real provider is called.

import { root, tmpdir, ownChild } from "./tmp.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as C from "../billing/core.mjs";
import * as M from "../billing/methods.mjs";
import { VENDORS } from "../billing/vendors.mjs";
import { callFromBody } from "../billing/drivers.mjs";
import { parsePrices, taskCeilingUsd } from "../billing/run.mjs";
import { startVendor } from "./fake-vendor.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const KITS = path.resolve(here, "..", "..");
const SCRIPT = path.join(KITS, "billing-check.mjs");
const FAKE_CLAUDE = path.join(here, "fake-claude-bc.mjs");
const FAKE_GEMINI = path.join(here, "fake-gemini-bc.mjs");
for (const f of [FAKE_CLAUDE, FAKE_GEMINI]) fs.chmodSync(f, 0o755);
const KEY = "sk-test-key-0123456789abcdef";
const ADMIN = "sk-admin-test-9876543210fedcba";
void root;

/** Runs billing-check in a child; resolves { code, out, err, report, file, scratch }. */
function run(args, { env = {}, input = null, home = null } = {}) {
  const scratch = tmpdir("bc-scratch");
  const fakeHome = home || tmpdir("bc-home");
  const full = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, BILLING_CHECK_SCRATCH: scratch, BILLING_CHECK_FAST: "1", ...env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_ADMIN_KEY", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY", "DEEPSEEK_API_KEY", "MOONSHOT_API_KEY", "STEPFUN_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "DASHSCOPE_API_KEY"]) if (!(k in env)) delete full[k];
  return new Promise((resolve) => {
    const child = ownChild(spawn(process.execPath, [SCRIPT, ...args], { env: full }));
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    if (input != null) child.stdin.end(input);
    child.on("close", (code) => {
      const dir = path.join(scratch, "results");
      const f = fs.existsSync(dir) ? fs.readdirSync(dir).find((x) => /^billing-check-/.test(x)) : null;
      const file = f ? path.join(dir, f) : null;
      resolve({ code, out, err, file, scratch, home: fakeHome, report: file ? JSON.parse(fs.readFileSync(file, "utf8")) : null });
    });
  });
}

const noSecrets = (r, ...texts) => {
  for (const t of [...texts, r.report ? JSON.stringify(r.report) : ""]) {
    assert.ok(!t.includes(KEY), "the API key leaked");
    assert.ok(!t.includes(ADMIN), "the admin key leaked");
  }
};
const leftovers = () => fs.readdirSync(process.env.TMPDIR || "/tmp").filter((x) => x.startsWith("billing-check-"));
const hashTree = (dir) => {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else h.update(`${p}\n${fs.statSync(p).mtimeMs}\n`).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
};

// ---------------------------------------------------------------------------------------------
// core
// ---------------------------------------------------------------------------------------------

const P = { input: 2, cached: 0.1, write5m: 2.5, write1h: 4, output: 10 };
const batchOf = (calls) => C.priceBatch(calls, () => P);
const BATCH = batchOf([{ model: "m", uncached: 100000, cachedRead: 1000000, cacheWrite: 100000, write1h: 40000, output: 10000, reasoning: 5000 }]);

test("verdicts: matches, billed higher, billed lower, per kind with the batch tolerance", () => {
  assert.equal(C.TOLERANCE, 0.05);
  const kinds = (f) => Object.fromEntries(["uncached", "cacheRead", "write5m", "write1h", "out"].map((k) => [k, { tokens: BATCH.tokens[k] * (f[k] ?? 1), usd: BATCH.usd[k] * (f[k] ?? 1) }]));
  const same = C.verdicts(BATCH, { kinds: kinds({}), basis: "usd" });
  assert.equal(same.total.verdict, "matches");
  for (const k of ["uncached", "cacheRead", "write5m", "write1h", "out"]) assert.equal(same.kinds[k].verdict, "matches", k);
  assert.equal(same.kinds.reasoning.reason, "with_output");
  const hi = C.verdicts(BATCH, { kinds: kinds({ write1h: 1.6 }), basis: "usd" });
  assert.equal(hi.kinds.write1h.verdict, "billed_higher");
  assert.ok(Math.abs(hi.kinds.write1h.byPct - 60) < 1e-9);
  assert.equal(hi.kinds.uncached.verdict, "matches");
  const lo = C.verdicts(BATCH, { kinds: kinds({ uncached: 0 }), basis: "tokens" });
  assert.equal(lo.kinds.uncached.verdict, "billed_lower");
  assert.equal(lo.kinds.uncached.byPct, -100);
  // a difference inside 5% of the batch matches even when large for a cheap kind
  const tiny = C.verdicts(BATCH, { kinds: kinds({ cacheRead: 1.2 }), basis: "usd" });
  assert.equal(tiny.kinds.cacheRead.verdict, BATCH.usd.cacheRead * 0.2 <= 0.05 * BATCH.usd.total ? "matches" : "billed_higher");
});

test("verdicts: every undetermined reason", () => {
  const reason = (b, batch = BATCH) => C.verdicts(batch, b).total.reason;
  assert.equal(reason({ none: true }), "no_billing");
  assert.equal(reason({ pending: true }), "pending");
  assert.equal(reason({ error: "HTTP 500" }), "billing_error");
  assert.equal(reason({ totalUsd: 1, requests: 9 }), "other_usage");
  assert.equal(reason({ totalUsd: BATCH.usd.total, roundingUsd: BATCH.usd.total }), "below_precision");
  assert.equal(reason({ totalUsd: 1 }, batchOf([])), "no_calls");
  assert.equal(reason({ totalUsd: 1 }, C.priceBatch([{ model: "x", uncached: 5 }], () => null)), "unpriced");
  const totalOnly = C.verdicts(BATCH, { totalUsd: BATCH.usd.total, roundingUsd: 0.02, basis: "usd" });
  assert.equal(totalOnly.total.verdict, "matches");
  for (const v of Object.values(totalOnly.kinds)) assert.equal(v.reason, "total_only");
  // a kind the batch did not use and the vendor did not bill: nothing tested
  const noWrites = batchOf([{ model: "m", uncached: 1000, cachedRead: 5000, output: 100 }]);
  const v = C.verdicts(noWrites, { kinds: { uncached: { tokens: 1000, usd: 0.002 }, cacheRead: { tokens: 5000, usd: 0.0005 }, out: { tokens: 100, usd: 0.001 } }, basis: "tokens" });
  assert.equal(v.kinds.write1h.reason, "none_in_batch");
  assert.equal(v.total.verdict, "matches");
});

test("budget: mayStart stops before the cap; a task's ceiling covers every turn", () => {
  assert.equal(C.mayStart(0.8, 0.15, 1), true);
  assert.equal(C.mayStart(0.9, 0.15, 1), false);
  assert.equal(C.nextEstimate([], 0.4), 0.4);
  assert.equal(C.nextEstimate([0.1, 0.2], 0.4), 0.2 * 1.5);
  assert.ok(taskCeilingUsd("api", P) > 0 && taskCeilingUsd("claude-code", P) > taskCeilingUsd("api", P));
  assert.deepEqual(parsePrices("m=1,0.1,5").get("m"), { input: 1, cached: 0.1, output: 5, write5m: 1, write1h: 1 });
  assert.throws(() => parsePrices("m=1"));
});

test("redactor and readings: keys become [key]; console readings parse in $ and ¥", () => {
  const r = C.redactor([KEY, "short"]);
  assert.equal(r(`a ${KEY} b`), "a [key] b");
  assert.equal(r("short"), "short");
  assert.deepEqual(M.parseReading("$12.34"), { amount: 12.34, currency: "USD", decimals: 2 });
  assert.equal(M.parseReading("¥5").currency, "CNY");
  assert.equal(M.parseReading("12.3 cny").currency, "CNY");
  assert.equal(M.parseReading("abc"), null);
  const b = M.billedFromReadings({ amount: 10, currency: "CNY" }, { amount: 7.2, currency: "CNY" }, { precision: 0.01, cnyPerUsd: 7.2 });
  assert.ok(Math.abs(b.totalUsd - 2.8 / 7.2) < 1e-12 && Math.abs(b.roundingUsd - 0.02 / 7.2) < 1e-12);
  assert.equal(M.billedFromReadings({ amount: 1, currency: "USD" }, { amount: 1, currency: "USD" }, { precision: 0.01 }).pending, true);
});

test("usage parsing: OpenAI-style cached inside prompt tokens, reasoning inside completion; Anthropic writes split by lifetime", () => {
  const o = callFromBody("openai", { usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 } } }, { model: "m" });
  assert.deepEqual([o.uncached, o.cachedRead, o.output, o.reasoning], [200, 800, 20, 30]);
  const d = callFromBody("openai", { usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 900, completion_tokens: 5 } }, { model: "m" });
  assert.equal(d.cachedRead, 900);
  const a = callFromBody("anthropic", { usage: { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 70, cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 20 }, output_tokens: 9 } }, { model: "m" });
  assert.deepEqual(C.tokensOf([a]), { uncached: 5, cacheRead: 100, write5m: 20, write1h: 50, output: 9, reasoning: 0, out: 9 });
  const x = callFromBody("openai", { usage: { prompt_tokens: 10, completion_tokens: 1, cost_in_usd_ticks: 12345678 } }, { model: "m", responseCost: VENDORS.xai.responseCost });
  assert.equal(x.billedUsd, 0.0012345678);
});

test("every vendor names its method, key, console, price page and rules; programmatic methods have their endpoint", () => {
  for (const v of Object.values(VENDORS)) {
    for (const k of ["id", "name", "keyEnv", "method", "console", "priceUrl", "rules", "delay"]) assert.ok(v[k] != null, `${v.id}: no ${k}`);
    assert.ok(v.methods.includes(v.method) && v.methods.every((m) => ["a", "b", "c", "d"].includes(m)), v.id);
    if (v.methods.includes("a")) assert.ok(v.usage?.read && v.adminKeyEnv, v.id);
    if (v.methods.includes("c")) assert.ok(v.balance?.url && v.balance.precision > 0, v.id);
    if (v.methods.includes("b")) assert.ok(v.responseCost, v.id);
  }
  for (const id of ["openai", "anthropic", "gemini", "moonshot", "glm", "deepseek", "minimax", "qwen", "xai", "mistral", "mimo", "stepfun"]) assert.ok(VENDORS[id], id);
});

test("issue link: billing-check form, vendor, tool, method and the verdict line", () => {
  const r = { vendor: "deepseek", tool: "api", model: "m", method: "c", verdicts: C.verdicts(BATCH, { totalUsd: BATCH.usd.total * 1.2, basis: "usd" }) };
  const { url } = C.issueUrl(r);
  const q = new URL(url).searchParams;
  assert.equal(q.get("template"), "billing-check.yml");
  assert.match(q.get("title"), /^\[billing-check\] deepseek · api · m · billed higher \+20\.0%$/);
  assert.equal(q.get("method"), "c");
  assert.match(q.get("verdict"), /^total billed higher/);
});

// ---------------------------------------------------------------------------------------------
// end to end
// ---------------------------------------------------------------------------------------------

test("(a) Claude Code on ANTHROPIC_API_KEY: temp home and config, cache writes 5m and 1h and reads, costs basis, matches; the real home untouched; keys never printed", async () => {
  const v = await startVendor({ flavor: "anthropic" });
  const home = tmpdir("bc-real-home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), '{"claudeAiOauth":{"accessToken":"subscription"}}');
  fs.writeFileSync(path.join(home, ".claude.json"), "{}");
  const before = hashTree(home);
  const log = path.join(tmpdir("bc-log"), "log.jsonl");
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE, "--wait", "1"], { home, env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, ANTHROPIC_AUTH_TOKEN: "oauth-token-abcdef", BILLING_CHECK_BILLING_BASE: v.url, FAKE_VENDOR_URL: v.url, FAKE_BC_LOG: log } });
    assert.equal(r.code, 0, r.err + r.out);
    noSecrets(r, r.out, r.err);
    const rep = r.report;
    assert.equal(rep.method, "a");
    assert.equal(rep.billed.basis, "usd", "the day's costs hold the batch only: per-kind $");
    assert.equal(rep.verdicts.total.verdict, "matches");
    for (const k of ["uncached", "cacheRead", "write5m", "write1h", "out"]) assert.equal(rep.verdicts.kinds[k].verdict, "matches", k);
    assert.ok(rep.verdicts.kinds.write1h.loggedTokens > 0 && rep.verdicts.kinds.cacheRead.loggedTokens > 0);
    assert.ok(rep.loggedUsd >= rep.targetUsd && rep.loggedUsd <= rep.maxUsd);
    assert.equal(rep.toolVersion, "2.9.0");
    // the tool ran in the temp home and config only, with the key and no other login
    const turns = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(turns.length >= 3);
    for (const t of turns) {
      assert.notEqual(t.home, home);
      assert.ok(t.home.startsWith(path.join(process.env.TMPDIR || "/tmp", "billing-check-")), t.home);
      assert.ok(t.config.startsWith(path.dirname(t.home)));
      assert.equal(t.key, true);
      assert.equal(t.otherAuth, false);
      assert.ok(Number(t.budget) > 0 && Number(t.budget) <= 1);
    }
    assert.ok(turns.some((t) => t.args.includes("--resume")), "later turns resume the session");
    assert.equal(hashTree(home), before, "the real home was read or written");
    assert.deepEqual(leftovers(), [], "temporary folder left behind");
    // counts and $ only
    const text = JSON.stringify(rep);
    assert.ok(!/Read notes\.txt|R-0\d{3}|session/i.test(text), "prompt text or ids in the report");
    assert.match(r.out, /Send the result: open this link/);
  } finally {
    await v.close();
  }
});

test("(a) Anthropic direct API: a 1-hour write billed at 1.6× is billed higher; billed models the tool did not log are listed", async () => {
  const v = await startVendor({ flavor: "anthropic", factor: { write1h: 1.6 } });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "api", "--tasks", "3", "--wait", "1"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.code, 0, r.err);
    noSecrets(r, r.out, r.err);
    assert.equal(r.report.verdicts.kinds.write1h.verdict, "billed_higher");
    assert.ok(Math.abs(r.report.verdicts.kinds.write1h.byPct - 60) < 0.5);
    assert.equal(r.report.verdicts.kinds.uncached.verdict, "matches");
    assert.equal(r.report.calls, 12);
    assert.match(r.out, /cache write 1h .*billed higher \+60/);
  } finally {
    await v.close();
  }
  const u = await startVendor({ flavor: "anthropic" });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE, "--tasks", "1", "--wait", "1"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: u.url, FAKE_VENDOR_URL: u.url, FAKE_CLAUDE_UNLOGGED: "1" } });
    assert.deepEqual(r.report.unloggedBilledModels, ["claude-haiku-5-5"]);
    assert.equal(r.report.billed.basis, "tokens", "the day held calls outside the batch's logs: token basis only");
    assert.match(r.out, /billed models the tool did not log: claude-haiku-5-5/);
  } finally {
    await u.close();
  }
});

test("(a) OpenAI direct API: cache reads missing from the usage and costs show as cache read billed lower by 100%", async () => {
  const v = await startVendor({ flavor: "openai", tokenFactor: { cacheRead: 0 } });
  try {
    const r = await run(["--vendor", "openai", "--tasks", "2", "--wait", "1"], { env: { OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.code, 0, r.err);
    noSecrets(r, r.out, r.err);
    assert.equal(r.report.verdicts.kinds.cacheRead.verdict, "billed_lower");
    assert.equal(r.report.verdicts.kinds.cacheRead.byPct, -100);
    assert.equal(r.report.verdicts.kinds.reasoning.reason, "with_output");
    assert.ok(r.report.verdicts.kinds.out.loggedTokens === 8 * 40);
  } finally {
    await v.close();
  }
});

test("(a) other use in the window: more billed requests than calls is undetermined (other_usage)", async () => {
  const v = await startVendor({ flavor: "openai", extraRequests: 5 });
  try {
    const r = await run(["--vendor", "openai", "--tasks", "1", "--wait", "0"], { env: { OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.report.verdicts.total.reason, "other_usage");
  } finally {
    await v.close();
  }
});

test("(a) pending, then --collect: the usage API had not recorded the batch; collected later it matches", async () => {
  const v = await startVendor({ flavor: "anthropic", holdUsage: true });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "api", "--tasks", "2", "--wait", "0"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.report.verdicts.total.reason, "pending");
    assert.match(r.out, /node kits\/billing-check\.mjs --collect /);
    assert.ok(!/open this link/.test(r.out));
    v.state.holdUsage = false;
    const c = await run(["--collect", r.file], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(c.code, 0, c.err);
    const again = JSON.parse(fs.readFileSync(r.file, "utf8"));
    assert.equal(again.verdicts.total.verdict, "matches");
    assert.ok(again.collectedAt);
    noSecrets(c, c.out, c.err);
  } finally {
    await v.close();
  }
});

test("(b) xAI per-response cost: matches when billed as listed, billed higher at 1.3×", async () => {
  for (const [f, want] of [[1, "matches"], [1.3, "billed_higher"]]) {
    const v = await startVendor({ flavor: "xai", factor: { uncached: f, cacheRead: f, out: f } });
    try {
      const r = await run(["--vendor", "xai", "--tasks", "3"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: v.url } });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.report.method, "b");
      assert.equal(r.report.verdicts.total.verdict, want);
      assert.equal(r.report.verdicts.kinds.uncached.reason, "total_only");
      noSecrets(r, r.out, r.err);
    } finally {
      await v.close();
    }
  }
});

test("(c) balance: DeepSeek matches within the rounding; StepFun billed higher; Moonshot billed lower", async () => {
  for (const [vendor, flavor, f, want, keyEnv] of [["deepseek", "deepseek", 1, "matches", "DEEPSEEK_API_KEY"], ["stepfun", "stepfun", 1.5, "billed_higher", "STEPFUN_API_KEY"], ["moonshot", "moonshot", 0.5, "billed_lower", "MOONSHOT_API_KEY"]]) {
    const v = await startVendor({ flavor, factor: { uncached: f, cacheRead: f, out: f } });
    try {
      const r = await run(["--vendor", vendor, "--wait", "1", "--max-usd", "2", "--target-usd", "0.4"], { env: { [keyEnv]: KEY, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
      assert.equal(r.code, 0, `${vendor}: ${r.err}`);
      assert.equal(r.report.method, "c", vendor);
      assert.equal(r.report.verdicts.total.verdict, want, `${vendor}: ${JSON.stringify(r.report.verdicts.total)}`);
      assert.ok(r.report.billed.roundingUsd > 0);
      assert.equal(r.report.verdicts.kinds.cacheRead.reason, "total_only");
      assert.ok(v.state.chatAuth.every((x) => x === "key"));
      noSecrets(r, r.out, r.err);
    } finally {
      await v.close();
    }
  }
});

test("(d) Gemini CLI on GEMINI_API_KEY with typed console readings: temp home with API-key auth; matches; a later reading collects", async () => {
  const log = path.join(tmpdir("bc-glog"), "log.jsonl");
  // the batch at list prices first, from a run whose after-reading is "later"
  const r = await run(["--vendor", "gemini", "--bin", FAKE_GEMINI, "--tasks", "3"], { input: "10.00\nlater\n", env: { GEMINI_API_KEY: KEY, FAKE_BC_LOG: log } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.report.method, "d");
  assert.equal(r.report.verdicts.total.reason, "pending");
  const turns = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const t of turns) {
    assert.equal(t.key, true);
    assert.equal(t.auth, "gemini-api-key");
    assert.notEqual(t.home, r.home);
  }
  assert.deepEqual(leftovers(), []);
  const spent = r.report.loggedUsd;
  const c = await run(["--collect", r.file], { input: `${(10 + spent).toFixed(2)}\n`, env: { GEMINI_API_KEY: KEY } });
  assert.equal(c.code, 0, c.err);
  const again = JSON.parse(fs.readFileSync(r.file, "utf8"));
  assert.equal(again.verdicts.total.verdict, "matches", JSON.stringify(again.verdicts.total));
  noSecrets(c, c.out, c.err, r.out);
});

test("(d) Qwen Code on DASHSCOPE_API_KEY: needs --base-url; runs with OPENAI_BASE_URL in the temp home; a console reading 2× the logged $ is billed higher", async () => {
  const no = await run(["--vendor", "qwen", "--tool", "qwen", "--bin", FAKE_GEMINI], { input: "1\n", env: { DASHSCOPE_API_KEY: KEY } });
  assert.equal(no.code, 1);
  assert.match(no.err, /--base-url https:\/\/<WorkspaceId>/);
  const log = path.join(tmpdir("bc-qlog"), "log.jsonl");
  const base = "https://ws-test.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
  const probe = await run(["--vendor", "qwen", "--tool", "qwen", "--bin", FAKE_GEMINI, "--base-url", base, "--tasks", "2"], { input: "5.00\nlater\n", env: { DASHSCOPE_API_KEY: KEY, FAKE_BC_LOG: log } });
  assert.equal(probe.code, 0, probe.err);
  const t = JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]);
  assert.equal(t.baseUrl, base);
  assert.equal(t.auth, "openai");
  const c = await run(["--collect", probe.file], { input: `${(5 + 2 * probe.report.loggedUsd).toFixed(2)}\n`, env: { DASHSCOPE_API_KEY: KEY } });
  assert.equal(c.code, 0, c.err);
  assert.equal(JSON.parse(fs.readFileSync(probe.file, "utf8")).verdicts.total.verdict, "billed_higher");
});

test("budget cap: stops before --max-usd; refuses when one task could pass it; a missing key or admin key runs nothing", async () => {
  const v = await startVendor({ flavor: "anthropic" });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE, "--max-usd", "0.6", "--target-usd", "0.6", "--wait", "0"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: v.url, FAKE_VENDOR_URL: v.url } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.report.stopReason, "max_usd");
    assert.ok(r.report.loggedUsd <= 0.6, String(r.report.loggedUsd));
    const calls = v.state.calls;
    const big = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE, "--max-usd", "0.3"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: v.url, FAKE_VENDOR_URL: v.url } });
    assert.equal(big.code, 1);
    assert.match(big.err, /one task may cost up to \$[\d.]+ .* raise --max-usd/);
    const nokey = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_ADMIN_KEY: ADMIN, FAKE_VENDOR_URL: v.url } });
    assert.match(nokey.err, /set ANTHROPIC_API_KEY/);
    const noadmin = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_API_KEY: KEY, FAKE_VENDOR_URL: v.url } });
    assert.match(noadmin.err, /set ANTHROPIC_ADMIN_KEY .* or pass --method d/);
    assert.equal(v.state.calls, calls, "a refused check made calls");
    assert.equal(big.file, null);
  } finally {
    await v.close();
  }
});

test("Claude Code without the API key (apiKeySource none): stops after the first turn and says so", async () => {
  const v = await startVendor({ flavor: "anthropic" });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: v.url, FAKE_VENDOR_URL: v.url, FAKE_CLAUDE_KEY_SOURCE: "none" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /did not use the API key \(apiKeySource none\)/);
    assert.deepEqual(leftovers(), []);
  } finally {
    await v.close();
  }
});

test("kit subcommands reach the shared check: quota-probe, api-plan and harness-quota billing-check", async () => {
  const { spawnSync } = await import("node:child_process");
  const env = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY"]) delete env[k];
  const cc = spawnSync(process.execPath, [path.join(KITS, "claude-code/scripts/quota-probe.mjs"), "billing-check"], { env, encoding: "utf8" });
  assert.match(cc.stderr, /set ANTHROPIC_API_KEY/);
  const ap = spawnSync(process.execPath, [path.join(KITS, "api-plan/scripts/api-plan.mjs"), "billing-check", "--vendor", "deepseek"], { env, encoding: "utf8" });
  assert.match(ap.stderr, /set DEEPSEEK_API_KEY/);
  const hq = spawnSync(process.execPath, [path.join(KITS, "harness/scripts/harness-quota.mjs"), "billing-check", "--harness", "gemini"], { env, encoding: "utf8" });
  assert.match(hq.stderr, /set GEMINI_API_KEY/);
  const bad = spawnSync(process.execPath, [path.join(KITS, "harness/scripts/harness-quota.mjs"), "billing-check", "--harness", "grok"], { env, encoding: "utf8" });
  assert.match(bad.stderr + bad.stdout, /--harness gemini \| qwen/);
});
