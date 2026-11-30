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
import * as E from "../billing/errors.mjs";
import * as S from "../billing/status.mjs";
import http from "node:http";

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
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_ADMIN_KEY", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY", "DEEPSEEK_API_KEY", "MOONSHOT_API_KEY", "STEPFUN_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "DASHSCOPE_API_KEY", "MIMO_API_KEY"]) if (!(k in env)) delete full[k];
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

// ---------------------------------------------------------------------------------------------
// vendor errors, report links, tested and untested endings
// ---------------------------------------------------------------------------------------------


const lastLine = (s) => s.trim().split("\n").pop();
const linkOf = (s) => (s.match(/https:\/\/github\.com\/\S+\/issues\/new\?\S+/) || [null])[0];
const noLink = (r) => assert.ok(!/issues\/new/.test(r.out + r.err), `a setup failure printed a link:\n${r.out}${r.err}`);
/** The failure link: billing-check form, result fails, the reason; its report holds counts and reasons only. */
const failLink = (r, vendor, reasonRe) => {
  const url = linkOf(r.out);
  assert.ok(url, `no report link:\n${r.out}\n${r.err}`);
  const q = new URL(url).searchParams;
  assert.equal(q.get("template"), "billing-check.yml");
  assert.equal(q.get("result"), "fails");
  assert.equal(q.get("vendor"), vendor);
  assert.match(q.get("reason"), reasonRe);
  const rep = JSON.parse(q.get("report"));
  assert.equal(rep.schema, "kit-billing-check-failure/1");
  assert.equal(rep.result, "fails");
  assert.deepEqual(Object.keys(rep).sort(), ["calls", "date", "failure", "http", "kit", "kitCommit", "method", "model", "os", "reason", "region", "result", "schema", "stage", "tasks", "tool", "toolVersion", "vendor"]);
  assert.ok(!/closest ids/.test(JSON.stringify(rep)), "model ids beyond the model id in the report");
  return rep;
};
const statusFile = (billing) => {
  const f = path.join(tmpdir("bc-status"), "status.json");
  fs.writeFileSync(f, JSON.stringify({ schema: "kit-status/1", kits: {}, billing }));
  return f;
};
const TESTED_XAI = { xai: { name: "xAI", tools: { api: { status: "tested", date: "2026-12-01", verdict: "matches", evidence: "x" } } } };
const closedPort = async () => {

  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
};

test("errors: each vendor's documented error shape maps to its kind (docs checked 2026-11-30)", () => {
  // status and body as the vendor's error page states them; where it states no body, the documented status and title
  const cases = [
    // https://developers.openai.com/api/docs/guides/error-codes
    ["openai", 401, { error: { message: "Incorrect API key provided", type: "invalid_request_error", code: null, param: null } }, "auth"],
    ["openai", 429, { error: { message: "Your organization has no prepaid credits remaining.", type: "insufficient_quota", code: "credit_balance_exhausted", param: null } }, "credit"],
    ["openai", 429, { error: { message: "Project spend limit exceeded", type: "insufficient_quota", code: "project_spend_limit_exceeded", param: null } }, "credit"],
    ["openai", 429, { error: { message: "You are sending requests too quickly.", type: "rate_limit_error", code: "slow_down", param: null } }, "rate"],
    // https://platform.claude.com/docs/en/api/errors
    ["anthropic", 401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" }, request_id: "req_1" }, "auth"],
    ["anthropic", 402, { type: "error", error: { type: "billing_error", message: "There's an issue with your billing or payment information." }, request_id: "req_1" }, "credit"],
    ["anthropic", 429, { type: "error", error: { type: "rate_limit_error", message: "You have reached your API usage limits", details: { error_code: "enforced_spend_limit_reached" } }, request_id: "req_1" }, "credit"],
    ["anthropic", 429, { type: "error", error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit" }, request_id: "req_1" }, "rate"],
    ["anthropic", 403, { type: "error", error: { type: "permission_error", message: "Your API key does not have permission to use the specified resource." }, request_id: "req_1" }, "auth"],
    ["anthropic", 529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" }, request_id: "req_1" }, "server"],
    // https://api-docs.deepseek.com/quick_start/error_codes (no body documented)
    ["deepseek", 402, { error: { message: "Insufficient Balance" } }, "credit"],
    ["deepseek", 401, { error: { message: "Authentication Fails" } }, "auth"],
    ["deepseek", 429, { error: { message: "Rate Limit Reached" } }, "rate"],
    ["deepseek", 422, { error: { message: "Invalid Parameters" } }, "http"],
    // https://platform.kimi.ai/docs/api/errors.md
    ["moonshot", 404, { error: { type: "resource_not_found_error", message: "Model not found, or this account does not have permission to access the model" } }, "model"],
    ["moonshot", 429, { error: { type: "exceeded_current_quota_error", message: "Account balance is insufficient or the account has been disabled" } }, "credit"],
    ["moonshot", 429, { error: { type: "rate_limit_reached_error", message: "rate limit reached" } }, "rate"],
    ["moonshot", 401, { error: { type: "invalid_authentication_error", message: "Invalid Authentication" } }, "auth"],
    ["moonshot", 401, { error: { type: "incorrect_api_key_error", message: "Incorrect API key provided" } }, "auth"],
    // https://platform.stepfun.ai/docs/en/api-reference/error-codes.md (no body documented)
    ["stepfun", 402, { error: { message: "Insufficient balance" } }, "credit"],
    ["stepfun", 401, { error: { message: "Invalid authentication" } }, "auth"],
    ["stepfun", 404, { error: { message: "path not found for this model endpoint" } }, "http"],
    // https://docs.x.ai/docs/key-information/debugging (no body documented)
    ["xai", 404, { error: "A model specified in a POST request body was not found" }, "model"],
    ["xai", 401, { error: "an invalid authorization token was provided" }, "auth"],
    ["xai", 403, { error: "Your API key or team doesn't have permission to perform the action" }, "auth"],
    // https://aistudio.google.com/docs/api-errors.md?generate-content=true
    ["gemini", 400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com" }] } }, "auth"],
    ["gemini", 402, { error: { code: 402, message: "Your Prepay credit balance is depleted.", status: "RESOURCE_EXHAUSTED" } }, "credit"],
    ["gemini", 400, { error: { code: 400, message: "Gemini API free tier is not available in your country. Please enable billing on your project in Google AI Studio.", status: "FAILED_PRECONDITION" } }, "credit"],
    ["gemini", 429, { error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } }, "rate"],
    // https://www.alibabacloud.com/help/en/model-studio/error-code
    ["qwen", 404, { error: { code: "model_not_found", message: "The model xxx does not exist or you do not have access to it.", type: "invalid_request_error", param: null } }, "model"],
    ["qwen", 400, { error: { code: "InvalidParameter", message: "Model not exist.", type: "invalid_request_error", param: null } }, "model"],
    ["qwen", 400, { error: { code: "Arrearage", message: "Access denied, please make sure your account is in good standing.", type: "invalid_request_error", param: null } }, "credit"],
    ["qwen", 401, { error: { message: "Incorrect API key provided. ", type: "invalid_request_error", param: null, code: "invalid_api_key" } }, "auth"],
    ["qwen", 429, { error: { code: "Throttling.RateQuota", message: "Requests rate limit exceeded, please try again later.", type: "invalid_request_error", param: null } }, "rate"],
    // https://docs.z.ai/api-reference/api-code
    ["glm", 400, { error: { code: "1211", message: "Unknown Model, please check the model code." } }, "model"],
    ["glm", 429, { error: { code: "1113", message: "Insufficient balance or no resource package. Please recharge." } }, "credit"],
    ["glm", 401, { error: { code: "1001", message: "Authentication parameter not received in Header, unable to authenticate" } }, "auth"],
    ["glm", 429, { error: { code: 1302, message: "Rate limit reached for requests" } }, "rate"],
    ["glm", 429, { error: { code: "1305", message: "The service may be temporarily overloaded, please try again later" } }, "rate"],
    // https://platform.minimax.io/docs/api-reference/errorcode (HTTP status not documented)
    ["minimax", 200, { base_resp: { status_code: 1008, status_msg: "insufficient balance" } }, "credit"],
    ["minimax", 200, { base_resp: { status_code: 1004, status_msg: "not authorized" } }, "auth"],
    ["minimax", 200, { base_resp: { status_code: 2049, status_msg: "invalid API Key" } }, "auth"],
    ["minimax", 200, { base_resp: { status_code: 2022, status_msg: "model is not exist" } }, "model"],
    ["minimax", 200, { base_resp: { status_code: 1002, status_msg: "rate limit" } }, "rate"],
    // https://mimo.mi.com/static/docs/api/guidance/error-codes.md (no body documented)
    ["mimo", 401, { error: { message: "Authentication Fails" } }, "auth"],
    ["mimo", 402, { error: { message: "Insufficient Balance" } }, "credit"],
    ["mimo", 404, { error: { message: "This model does not support image input" } }, "http"],
    // https://docs.mistral.ai/resources/error-glossary
    ["mistral", 400, { object: "error", message: "Invalid model: mistral-x", type: "invalid_model", param: null, code: "1500", raw_status_code: 400 }, "model"],
    ["mistral", 401, { detail: "Invalid API Key" }, "auth"],
    ["mistral", 402, { object: "error", message: "Out of credits. Top up your balance to restore access.", type: "billing_wallet_depleted", param: null, code: "2308", raw_status_code: 402 }, "credit"],
    ["mistral", 429, { object: "error", message: "Rate limit exceeded", type: "rate_limited", param: null, code: "1300", raw_status_code: 429 }, "rate"],
    ["mistral", 502, null, "server"],
    ["openai", 400, { error: { message: "Unrecognized request argument supplied: max_completion_tokens" } }, "http"],
  ];
  for (const [vendor, status, json, want] of cases) assert.equal(E.classify(vendor, { status, json }).kind, want, `${vendor} ${status} ${JSON.stringify(json)}`);
  assert.deepEqual(E.classify("deepseek", { status: null, error: "ECONNREFUSED" }), { kind: "network", status: null, code: "ECONNREFUSED" });
  const g404 = { error: { code: 404, message: "models/gemini-x is not found for API version v1beta", status: "NOT_FOUND" } };
  assert.equal(E.classify("gemini", { status: 404, json: g404 }).code, "NOT_FOUND", "a numeric code equal to the status gives way to the named status");
  assert.equal(E.classify("anthropic", { status: 429, json: cases[6][2] }).code, "rate_limit_error");
  assert.equal(E.safeCode("sk-abc def"), null);
});

test("errors: the broad fallback where the docs state no shape: the status plus a model, key or credit keyword", () => {
  const cases = [
    // unknown model: not documented for OpenAI, Anthropic, DeepSeek, Gemini, StepFun, MiMo
    ["openai", 404, { error: { message: "The model `gpt-x` does not exist or you do not have access to it.", type: "invalid_request_error", code: "model_not_found" } }, "model"],
    ["anthropic", 404, { type: "error", error: { type: "not_found_error", message: "model: claude-x" } }, "model"],
    ["deepseek", 400, { error: { message: "Model Not Exist", type: "invalid_request_error" } }, "model"],
    ["gemini", 404, { error: { code: 404, message: "models/gemini-x is not found for API version v1beta, or is not supported for generateContent.", status: "NOT_FOUND" } }, "model"],
    ["gemini", 400, { error: { code: 400, message: "* GenerateContentRequest.model: unexpected model name format", status: "INVALID_ARGUMENT" } }, "model"],
    ["stepfun", 400, { error: { message: "model step-x not found" } }, "model"],
    ["stepfun", 400, { error: { message: "Request parameters are invalid." } }, "http"],
    ["mimo", 400, { error: { message: "model mimo-x does not exist" } }, "model"],
    ["xai", 400, { code: "Client specified an invalid argument", error: "Incorrect API key provided: xa***cd." }, "auth"],
    ["xai", 403, { error: "Your newly created team doesn't have any credits yet." }, "credit"],
    ["anthropic", 400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, "credit"],
    ["openai", 429, { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } }, "credit"],
    ["glm", 401, { error: { code: "1002", message: "Authorization Token非法" } }, "auth"],
    ["minimax", 401, { error: { message: "invalid api key" } }, "auth"],
    ["mistral", 401, { message: "Unauthorized", request_id: "r" }, "auth"],
  ];
  for (const [vendor, status, json, want] of cases) assert.equal(E.classify(vendor, { status, json }).kind, want, `${vendor} ${status} ${JSON.stringify(json)}`);
});

test("models lists: OpenAI data[].id, Gemini models[].name, DashScope /api/v1/models output.models[].model; Qwen without a compatible-mode base lists none", async () => {
  const seen = [];
  const fake = (body) => async (url, opts) => {
    seen.push({ url, headers: opts.headers });
    return { ok: true, json: async () => body };
  };
  assert.deepEqual(await E.listModels(VENDORS.mimo, { baseUrl: "https://api.xiaomimimo.com/v1", key: "k", fetchImpl: fake({ object: "list", data: [{ id: "mimo-a", object: "model" }] }) }), ["mimo-a"]);
  assert.equal(seen.at(-1).url, "https://api.xiaomimimo.com/v1/models");
  assert.deepEqual(seen.at(-1).headers, { "api-key": "k" });
  assert.deepEqual(await E.listModels(VENDORS.gemini, { baseUrl: "https://generativelanguage.googleapis.com/v1beta", key: "k", fetchImpl: fake({ models: [{ name: "models/gemini-a" }], nextPageToken: "t" }) }), ["gemini-a"]);
  assert.equal(seen.at(-1).url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
  const q = await E.listModels(VENDORS.qwen, { baseUrl: "https://ws.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", key: "k", fetchImpl: fake({ code: null, success: true, output: { total: 1, page_no: 1, page_size: 20, models: [{ model: "qwen4-max", name: "Qwen4-Max" }] } }) });
  assert.deepEqual(q, ["qwen4-max"]);
  assert.equal(seen.at(-1).url, "https://ws.ap-southeast-1.maas.aliyuncs.com/api/v1/models");
  const n = seen.length;
  assert.equal(await E.listModels(VENDORS.qwen, { baseUrl: "https://example.com/v1", key: "k", fetchImpl: fake({}) }), null);
  assert.equal(seen.length, n);
  assert.deepEqual(await E.listModels(VENDORS.minimax, { baseUrl: "https://api.minimax.io/v1", key: "k", fetchImpl: fake({ object: "list", data: [{ id: "MiniMax-M3" }] }) }), ["MiniMax-M3"]);
  assert.equal(VENDORS.glm.models, undefined, "Z.ai documents no models list");
});

test("errors: tool output (Claude Code, Gemini CLI) → the vendor's error; closest model ids", () => {
  const cc = JSON.stringify({ type: "result", is_error: true, result: 'API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-x"}}' });
  const a = E.errorFromText(`${JSON.stringify({ type: "system", subtype: "init" })}\n${cc}\n`);
  assert.equal(a.status, 404);
  assert.equal(E.classify("anthropic", a).kind, "model");
  assert.equal(E.classify("anthropic", E.errorFromText("Invalid API key · Fix external API key")).kind, "auth");
  const g = E.errorFromText('[API Error: {"error":{"code":404,"message":"models/gemini-x is not found for API version v1beta","status":"NOT_FOUND"}}]');
  assert.equal(g.status, 404);
  assert.equal(E.classify("gemini", g).kind, "model");
  assert.equal(E.errorFromText("Something went wrong"), null);
  assert.deepEqual(E.closestIds("gpt-6.2-sol", ["text-embedding-3", "gpt-4o", "gpt-6.2-sol-2026-11-01", "gpt-6.1-terra"], 2), ["gpt-6.2-sol-2026-11-01", "gpt-6.1-terra"]);
});

test("model rejected, with a models list: one line naming --model and --price-as, the closest ids, the failure link and the untested ending", async () => {
  const v = await startVendor({ flavor: "openai", models: ["text-embedding-3", "gpt-4o", "gpt-6.2-sol-2026-11-01", "gpt-6.1-terra"], chatErrors: [{ status: 404, body: { error: { message: `The model \`gpt-6.2-sol\` does not exist or you do not have access to it. Key ${KEY}`, type: "invalid_request_error", code: "model_not_found" } } }] });
  try {
    const r = await run(["--vendor", "openai", "--wait", "0"], { env: { OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: OpenAI rejected model gpt-6\.2-sol \(HTTP 404 model_not_found\): pass --model <its API id> --price-as gpt-6\.2-sol$/m);
    assert.match(r.err, /^closest ids: gpt-6\.2-sol-2026-11-01, gpt-6\.1-terra, gpt-4o$/m);
    const rep = failLink(r, "openai", /rejected model gpt-6\.2-sol/);
    assert.deepEqual([rep.failure, rep.http.status, rep.http.code, rep.calls, rep.model], ["model", 404, "model_not_found", 0, "gpt-6.2-sol"]);
    assert.equal(lastLine(r.out), S.NOT_RUN_BEFORE("OpenAI"));
    assert.equal(v.state.chatRequests, 1, "a rejected model is not retried");
    assert.equal(v.state.modelsRequests, 1);
    assert.equal(r.file, null, "no result file for a failure");
    noSecrets(r, r.out, r.err);
  } finally {
    await v.close();
  }
});

test("model rejected on every vendor's shape: Anthropic, DeepSeek, Moonshot, StepFun, xAI, Mistral, GLM (no models list), Gemini CLI, Claude Code", async () => {
  const cases = [
    ["anthropic", "ANTHROPIC_API_KEY", ["--tool", "api"], "anthropic", { status: 404, body: { type: "error", error: { type: "not_found_error", message: "model: claude-sonnet-5-5" } } }, "Anthropic", true],
    ["deepseek", "DEEPSEEK_API_KEY", [], "deepseek", { status: 400, body: { error: { message: "Model Not Exist", type: "invalid_request_error" } } }, "DeepSeek", true],
    ["moonshot", "MOONSHOT_API_KEY", [], "moonshot", { status: 404, body: { error: { message: "Not found the model kimi-k3 or Permission denied", type: "resource_not_found_error" } } }, "Moonshot \\(Kimi API\\)", true],
    ["stepfun", "STEPFUN_API_KEY", [], "stepfun", { status: 404, body: { error: { message: "model not found", type: "invalid_request_error" } } }, "StepFun", true],
    ["xai", "XAI_API_KEY", [], "xai", { status: 404, body: { code: "Some requested entity was not found", error: "The model grok-4.7 does not exist or your team does not have access to it." } }, "xAI", true],
    ["mistral", "MISTRAL_API_KEY", [], "openai", { status: 400, body: { object: "error", message: "Invalid model: mistral-medium-3.5", type: "invalid_model", code: "1500" } }, "Mistral", true],
    ["glm", "ZAI_API_KEY", [], "openai", { status: 400, body: { error: { code: "1211", message: "模型不存在，请检查模型代码。" } } }, "Z\\.ai \\(GLM\\)", false],
  ];
  for (const [vendor, keyEnv, args, flavor, err, name, list] of cases) {
    const v = await startVendor({ flavor, models: ["some-model-1", "some-model-2"], chatErrors: [err] });
    try {
      const r = await run(["--vendor", vendor, ...args, "--wait", "0"], { input: "10.00\n", env: { [keyEnv]: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
      assert.equal(r.code, 1, `${vendor}: ${r.out}${r.err}`);
      assert.match(r.err, new RegExp(`^error: ${name} rejected model \\S+ \\(HTTP ${err.status}[^)]*\\): pass --model <its API id> --price-as \\S+$`, "m"), vendor);
      assert.equal(/closest ids: some-model-1/.test(r.err), list, `${vendor}: closest ids`);
      failLink(r, vendor, /rejected model/);
      assert.match(lastLine(r.out), /^This check has not run against .* before: send the report\.$/);
      noSecrets(r, r.out, r.err);
    } finally {
      await v.close();
    }
  }
  // tools: Gemini CLI prints Gemini's 404 NOT_FOUND; Claude Code prints the API's not_found_error
  const g = await startVendor({ flavor: "gemini", models: ["gemini-4-carbon-001", "gemini-3-flash"] });
  try {
    const r = await run(["--vendor", "gemini", "--bin", FAKE_GEMINI, "--model", "gemini-4-carbon"], { input: "10.00\n", env: { GEMINI_API_KEY: KEY, FAKE_GEMINI_ERROR: "model", BILLING_CHECK_API_BASE: g.url } });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /^error: Google Gemini API rejected model gemini-4-carbon \(HTTP 404 NOT_FOUND\): pass --model <its API id> --price-as gemini-4-carbon$/m);
    assert.match(r.err, /closest ids: gemini-4-carbon-001/);
    failLink(r, "gemini", /rejected model/);
    assert.deepEqual(leftovers(), []);
  } finally {
    await g.close();
  }
  const a = await startVendor({ flavor: "anthropic", models: ["claude-sonnet-5-5-20261101"] });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE, "--wait", "0"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: a.url, BILLING_CHECK_BILLING_BASE: a.url, FAKE_VENDOR_URL: a.url, FAKE_CLAUDE_ERROR: "model" } });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /^error: Anthropic rejected model claude-sonnet-5-5 \(HTTP 404 not_found_error\)/m);
    assert.match(r.err, /closest ids: claude-sonnet-5-5-20261101/);
    const rep = failLink(r, "anthropic", /rejected model/);
    assert.equal(rep.toolVersion, "2.9.0");
  } finally {
    await a.close();
  }
});

test("setup failures print the action and no link: key rejected (the key never printed), admin endpoint refused, no credit, network", async () => {
  // auth: the vendor echoes the key in its error body
  const d = await startVendor({ flavor: "deepseek", chatErrors: [{ status: 401, body: { error: { message: `Authentication Fails, Your api key: ${KEY} is invalid`, type: "authentication_error" } } }] });
  try {
    const r = await run(["--vendor", "deepseek"], { env: { DEEPSEEK_API_KEY: KEY, BILLING_CHECK_API_BASE: d.url, BILLING_CHECK_BILLING_BASE: d.url } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: DeepSeek rejected the key in DEEPSEEK_API_KEY \(HTTP 401 authentication_error\)$/m);
    noLink(r);
    noSecrets(r, r.out, r.err);
  } finally {
    await d.close();
  }
  // Claude Code prints "Invalid API key"
  const cc = await startVendor({ flavor: "anthropic" });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: cc.url, FAKE_VENDOR_URL: cc.url, FAKE_CLAUDE_ERROR: "auth" } });
    assert.match(r.err, /^error: Anthropic rejected the key in ANTHROPIC_API_KEY \(HTTP 401\)$/m);
    noLink(r);
  } finally {
    await cc.close();
  }
  // admin endpoint refused (an individual or Team account): before the batch, nothing spent
  const a = await startVendor({ flavor: "anthropic", adminError: { status: 403, body: { type: "error", error: { type: "permission_error", message: `This key ${ADMIN} cannot use the Admin API` } } } });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "api"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: a.url, BILLING_CHECK_BILLING_BASE: a.url } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: Anthropic refused the Admin API usage report with the key in ANTHROPIC_ADMIN_KEY \(HTTP 403 permission_error\); admin keys need an organization account, not an individual or Team account: pass --method d to type console readings$/m);
    assert.equal(a.state.chatRequests, 0, "calls made after the admin endpoint refused");
    noLink(r);
    noSecrets(r, r.out, r.err);
  } finally {
    await a.close();
  }
  const o = await startVendor({ flavor: "openai", adminError: { status: 401, body: { error: { message: "Incorrect API key provided", code: "invalid_api_key" } } } });
  try {
    const r = await run(["--vendor", "openai"], { env: { OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: o.url, BILLING_CHECK_BILLING_BASE: o.url } });
    assert.match(r.err, /^error: OpenAI refused the organization usage API with the key in OPENAI_ADMIN_KEY \(HTTP 401 invalid_api_key\); admin keys are for organization owners: pass --method d/m);
    noLink(r);
  } finally {
    await o.close();
  }
  // no credit: DeepSeek 402, OpenAI 429 insufficient_quota (not retried), Claude Code's credit balance message
  for (const [vendor, flavor, keyEnv, err, want] of [
    ["deepseek", "deepseek", "DEEPSEEK_API_KEY", { status: 402, body: { error: { message: "Insufficient Balance", type: "unknown_error" } } }, /^error: DeepSeek: no credit on the key in DEEPSEEK_API_KEY \(HTTP 402 unknown_error\): add credit$/m],
    ["openai", "openai", "OPENAI_API_KEY", { status: 429, body: { error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } } }, /^error: OpenAI: no credit on the key in OPENAI_API_KEY \(HTTP 429 insufficient_quota\): add credit$/m],
  ]) {
    const v = await startVendor({ flavor, chatErrors: [err, err] });
    try {
      const r = await run(["--vendor", vendor, "--wait", "0"], { env: { [keyEnv]: KEY, OPENAI_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
      assert.equal(r.code, 1);
      assert.match(r.err, want);
      assert.equal(v.state.chatRequests, 1, `${vendor}: no credit is not retried`);
      noLink(r);
    } finally {
      await v.close();
    }
  }
  const c = await startVendor({ flavor: "anthropic" });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: c.url, FAKE_VENDOR_URL: c.url, FAKE_CLAUDE_ERROR: "credit" } });
    assert.match(r.err, /^error: Anthropic: no credit on the key in ANTHROPIC_API_KEY \(HTTP 400 invalid_request_error\): add credit$/m);
    noLink(r);
  } finally {
    await c.close();
  }
  // network: nothing listens on the base URL
  const port = await closedPort();
  const n = await run(["--vendor", "xai"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: `http://127.0.0.1:${port}` } });
  assert.equal(n.code, 1);
  assert.match(n.err, new RegExp(`^error: could not reach 127\\.0\\.0\\.1:${port} \\(ECONNREFUSED\\): check the network or --base-url$`, "m"));
  noLink(n);
  const nb = await run(["--vendor", "deepseek"], { env: { DEEPSEEK_API_KEY: KEY, BILLING_CHECK_API_BASE: `http://127.0.0.1:${port}`, BILLING_CHECK_BILLING_BASE: `http://127.0.0.1:${port}` } });
  assert.match(nb.err, /^error: could not reach 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/m);
  noLink(nb);
});

test("rate limits: a 429 is retried once and the check goes on; two 429s are a finding with a link", async () => {
  const once = await startVendor({ flavor: "xai", chatErrors: [{ status: 429, headers: { "retry-after": "1" }, body: { code: "Too many requests", error: "Rate limit exceeded" } }] });
  try {
    const r = await run(["--vendor", "xai", "--tasks", "2"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: once.url } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /xAI rate-limited the key \(HTTP 429\): retrying once/);
    assert.equal(r.report.verdicts.total.verdict, "matches");
    assert.equal(r.report.failure, null);
    assert.equal(once.state.chatRequests, 9);
  } finally {
    await once.close();
  }
  const twice = await startVendor({ flavor: "xai", chatErrors: [{ status: 429, body: { error: "Rate limit exceeded" } }, { status: 429, body: { error: "Rate limit exceeded" } }] });
  try {
    const r = await run(["--vendor", "xai"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: twice.url } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: xAI rate-limited the key in XAI_API_KEY twice \(HTTP 429\): run again later and send the report$/m);
    const rep = failLink(r, "xai", /rate-limited/);
    assert.equal(rep.failure, "rate");
    assert.equal(twice.state.chatRequests, 2);
    assert.equal(lastLine(r.out), S.NOT_RUN_BEFORE("xAI"));
  } finally {
    await twice.close();
  }
});

test("findings once the vendor answered: no usage field, a balance without its field, a tool log without per-call usage, a budget guard misfire", async () => {
  const nu = await startVendor({ flavor: "xai", noUsage: true });
  try {
    const r = await run(["--vendor", "xai"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: nu.url } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: xAI answered the chat request without a usage field: send the report$/m);
    assert.equal(failLink(r, "xai", /usage field/).failure, "no_usage");
  } finally {
    await nu.close();
  }
  const bal = await startVendor({ flavor: "deepseek", balanceBody: { is_available: true, balances: [] } });
  try {
    const r = await run(["--vendor", "deepseek"], { env: { DEEPSEEK_API_KEY: KEY, BILLING_CHECK_API_BASE: bal.url, BILLING_CHECK_BILLING_BASE: bal.url } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: DeepSeek answered the balance endpoint without the fields the check reads: send the report$/m);
    const rep = failLink(r, "deepseek", /balance endpoint/);
    assert.deepEqual([rep.failure, rep.stage], ["shape", "before"]);
    assert.equal(bal.state.chatRequests, 0);
  } finally {
    await bal.close();
  }
  const nl = await startVendor({ flavor: "anthropic" });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: nl.url, FAKE_VENDOR_URL: nl.url, FAKE_CLAUDE_NOLOG: "1" } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: Claude Code ran but its transcripts held no per-call usage: send the report$/m);
    failLink(r, "anthropic", /no per-call usage/);
    const op = await run(["--vendor", "anthropic", "--tool", "claude-code", "--bin", FAKE_CLAUDE], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: nl.url, FAKE_VENDOR_URL: nl.url, FAKE_CLAUDE_ERROR: "opaque" } });
    assert.match(op.err, /^error: Claude Code exited 1 and printed no vendor error: send the report$/m);
    failLink(op, "anthropic", /printed no vendor error/);
  } finally {
    await nl.close();
  }
  // the 5th call reports 5M prompt tokens: logged $ passes --max-usd; the result is written and is a finding even on a tested vendor
  const big = await startVendor({ flavor: "xai", hugeUsageAt: 5 });
  try {
    const r = await run(["--vendor", "xai"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: big.url, KIT_STATUS_PATH: statusFile(TESTED_XAI) } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.report.budgetExceeded, true);
    assert.match(r.out, /^the budget guard let logged \$[\d.]+ pass --max-usd 1: send the report$/m);
    assert.match(r.out, /Send the result: open this link and press Create\./);
    assert.ok(!r.out.includes("no report needed"));
    assert.ok(linkOf(r.out));
  } finally {
    await big.close();
  }
});

test("endings: untested vendor ends with the link and the not-run-before line; tested and matching says no report needed and still offers the link; tested and not matching asks for the report", async () => {
  const tested = statusFile(TESTED_XAI);
  for (const [f, status, check] of [
    [1, null, (r) => {
      const lines = r.out.trim().split("\n");
      assert.equal(lines.at(-1), S.NOT_RUN_BEFORE("xAI"));
      assert.match(lines.at(-2), /^https:\/\/github\.com\/.*\/issues\/new\?/);
      assert.equal(lines.at(-3), "Send the result: open this link and press Create.");
      assert.equal(new URL(lines.at(-2)).searchParams.get("result"), "ran");
    }],
    [1, tested, (r) => {
      assert.match(r.out, new RegExp(S.NO_REPORT_NEEDED("xAI").replace(/[.]/g, "\\.")));
      assert.match(r.out, /To add your verdict to the Billing assumptions table, open this link and press Create:/);
      assert.match(lastLine(r.out), /^https:\/\/github\.com\/.*\/issues\/new\?/);
      assert.ok(!r.out.includes("has not run against"));
    }],
    [1.3, tested, (r) => {
      assert.equal(r.report.verdicts.total.verdict, "billed_higher");
      assert.ok(!r.out.includes("no report needed"));
      assert.match(r.out, /Send the result: open this link and press Create\.\nhttps:/);
      assert.ok(!r.out.includes("has not run against"));
    }],
  ]) {
    const v = await startVendor({ flavor: "xai", factor: { uncached: f, cacheRead: f, out: f } });
    try {
      const r = await run(["--vendor", "xai", "--tasks", "2"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: v.url, ...(status ? { KIT_STATUS_PATH: status } : {}) } });
      assert.equal(r.code, 0, r.err);
      check(r);
      noSecrets(r, r.out, r.err);
    } finally {
      await v.close();
    }
  }
  // a failure on a tested vendor: the link, no not-run-before line
  const v = await startVendor({ flavor: "xai", chatErrors: [{ status: 429, body: { error: "Rate limit exceeded" } }, { status: 429, body: { error: "Rate limit exceeded" } }] });
  try {
    const r = await run(["--vendor", "xai"], { env: { XAI_API_KEY: KEY, BILLING_CHECK_API_BASE: v.url, KIT_STATUS_PATH: tested } });
    failLink(r, "xai", /rate-limited/);
    assert.match(lastLine(r.out), /^https:/);
    assert.equal(S.endingLines({ vendor: "xai", name: "xAI", tool: "api", url: "u", finding: true }).at(-1), S.NOT_RUN_BEFORE("xAI"), "the repo's kits/status.json lists xai untested");
  } finally {
    await v.close();
  }
});

// ---------------------------------------------------------------------------------------------
// MiMo balance (c), Anthropic analytics with the legacy fallback, OpenAI 30 m / 12 h cache writes
// ---------------------------------------------------------------------------------------------

test("(c) MiMo balance: total_available with the api-key header; the balance drop is the billed $", async () => {
  assert.equal(VENDORS.mimo.method, "c");
  assert.deepEqual(VENDORS.mimo.balance.parse({ object: "balance", is_available: true, balance_infos: [{ currency: "USD", cash_balance: "9.00", gift_balance: "1.00", frozen_balance: "0.00", credit_limit: "0.00", credit_available: "0.00", total_available: "10.00" }] }), { amount: 10, currency: "USD" });
  assert.deepEqual(VENDORS.mimo.balance.parse({ balance_infos: [{ currency: "CNY", total_available: "72.50" }] }), { amount: 72.5, currency: "CNY" });
  for (const j of [null, {}, { balance_infos: [] }, { balance_infos: [{ cash_balance: "1.00" }] }, { balance_infos: [{ total_available: "n/a" }] }, { balance_infos: "x" }]) assert.equal(VENDORS.mimo.balance.parse(j), null, JSON.stringify(j));
  // the batch is cents on MiMo: the verdict is below the balance's 2-decimal precision, the drop is still read
  for (const f of [1, 1.5]) {
    const v = await startVendor({ flavor: "mimo", factor: { uncached: f, cacheRead: f, out: f } });
    try {
      const r = await run(["--vendor", "mimo", "--wait", "1", "--max-usd", "2", "--target-usd", "0.4"], { env: { MIMO_API_KEY: KEY, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.report.method, "c");
      assert.deepEqual([r.report.before.amount, r.report.before.currency], [10, "USD"]);
      assert.ok(Math.abs(r.report.billed.totalUsd - f * r.report.loggedUsd) <= 0.02, `${f}: ${r.report.billed.totalUsd} vs ${r.report.loggedUsd}`);
      assert.ok(v.state.balanceAuth.length >= 2 && v.state.balanceAuth.every((x) => x === "api-key"));
      noSecrets(r, r.out, r.err);
    } finally {
      await v.close();
    }
  }
});

test("(c) MiMo balance without total_available: a finding with its link, then console readings (d)", async () => {
  const v = await startVendor({ flavor: "mimo", balanceBody: { object: "balance", is_available: true, balance_infos: [{ currency: "USD", cash_balance: "10.00" }] } });
  try {
    const r = await run(["--vendor", "mimo", "--tasks", "2"], { input: "10.00\nlater\n", env: { MIMO_API_KEY: KEY, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^error: Xiaomi MiMo answered the balance endpoint without the fields the check reads: send the report$/m);
    const rep = failLink(r, "mimo", /balance endpoint/);
    assert.deepEqual([rep.failure, rep.stage, rep.method, rep.calls], ["shape", "before", "c", 0]);
    assert.match(r.out, /^Xiaomi MiMo: --method d$/m);
    assert.equal(r.report.method, "d");
    assert.equal(r.report.verdicts.total.reason, "pending");
    assert.ok(v.state.chatRequests > 0);
    noSecrets(r, r.out, r.err);
  } finally {
    await v.close();
  }
});

test("(a) Anthropic: the analytics endpoints with the beta header; legacy reports on a 404 or when analytics has not refreshed past the window", async () => {
  for (const [api, stale, want, reads] of [["both", false, "analytics", /analytics\/(usage|cost)/], ["legacy", false, "legacy", /usage_report|cost_report/], ["both", true, "legacy", /usage_report|cost_report/]]) {
    const v = await startVendor({ flavor: "anthropic", anthropicApi: api, analyticsStale: stale });
    try {
      const r = await run(["--vendor", "anthropic", "--tool", "api", "--tasks", "2", "--wait", "1"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.report.billed.source, want, `${api} stale ${stale}`);
      assert.equal(r.report.billed.basis, "usd", "the day's costs hold the batch only");
      assert.equal(r.report.verdicts.total.verdict, "matches");
      for (const k of ["uncached", "cacheRead", "write5m", "write1h", "out"]) assert.equal(r.report.verdicts.kinds[k].verdict, "matches", `${want} ${k}`);
      // the last reading: the window's usage, the day's costs, the day's usage
      const last = v.state.adminPaths.slice(-3);
      assert.ok(last.every((p) => reads.test(p)), `${want}: ${last.join(" ")}`);
      noSecrets(r, r.out, r.err);
    } finally {
      await v.close();
    }
  }
  // analytics only (the legacy reports gone) and not yet refreshed: pending, then --collect reads it
  const v = await startVendor({ flavor: "anthropic", anthropicApi: "analytics", holdUsage: true });
  try {
    const r = await run(["--vendor", "anthropic", "--tool", "api", "--tasks", "2", "--wait", "0"], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.report.verdicts.total.reason, "pending");
    v.state.holdUsage = false;
    const c = await run(["--collect", r.file], { env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_ADMIN_KEY: ADMIN, BILLING_CHECK_BILLING_BASE: v.url } });
    assert.equal(c.code, 0, c.err);
    const again = JSON.parse(fs.readFileSync(r.file, "utf8"));
    assert.equal(again.billed.source, "analytics");
    assert.equal(again.verdicts.total.verdict, "matches");
  } finally {
    await v.close();
  }
});

test("(a) Anthropic analytics rows: group.model and usage.*, cost.amount in cents by group.token_type", async () => {
  const now = Math.floor(Date.now() / 1000);
  const fresh = new Date((now + 60) * 1000).toISOString();
  const body = (p) =>
    p.endsWith("/analytics/cost")
      ? { data: [{ group: { cost_type: "tokens", token_type: "cache_creation.ephemeral_1h_input_tokens" }, cost: { currency: "USD", amount: "250.000000", list_amount: "250.000000", requests: null } }, { group: { cost_type: "web_search", token_type: null }, cost: { currency: "USD", amount: "100.000000" } }], has_more: false, next_page: null, data_refreshed_at: fresh }
      : { data: [{ group: { model: "claude-x" }, usage: { uncached_input_tokens: 7, cache_read_input_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 1 }, output_tokens: 5, total_tokens: 18, requests: 1 } }], has_more: false, next_page: null, data_refreshed_at: fresh };
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url: new URL(url), beta: opts.headers["anthropic-beta"] });
    return { ok: true, status: 200, json: async () => body(new URL(url).pathname) };
  };
  const u = await M.anthropicUsage({ adminKey: "a", base: "https://x.test", startS: now - 300, endS: now, models: ["claude-x"], fetchImpl });
  assert.equal(u.source, "analytics");
  assert.deepEqual(u.byModel["claude-x"], { uncached: 7, cacheRead: 3, write5m: 2, write1h: 1, out: 5 });
  assert.deepEqual(u.dayCosts.kinds, { write1h: 2.5 });
  assert.equal(u.dayCosts.totalUsd, 3.5);
  assert.ok(seen.every((s) => s.beta === "analytics-usage-cost-2026-08-24"));
  const first = seen[0].url;
  assert.equal(first.pathname, "/v1/organizations/analytics/usage");
  assert.deepEqual([first.searchParams.get("time_bucket_width"), first.searchParams.get("limit"), first.searchParams.getAll("group_by[]").join()], ["1m", "1000", "model"]);
  assert.deepEqual(seen.find((s) => s.url.pathname.endsWith("/cost")).url.searchParams.getAll("group_by[]"), ["cost_type", "token_type"]);
});

test("OpenAI cache writes: priced at 1.25× (30 m) and 2.5× (12 h) input on GPT-5.6 and later; Chat Completions cache_write_tokens logged as 30 m", () => {
  const p = { input: 2, cached: 0.2, output: 8, write5m: 2, write1h: 2 };
  assert.deepEqual(VENDORS.openai.writePrices("gpt-6.2-sol", p), { ...p, write5m: 2.5, write1h: 5 });
  assert.deepEqual(VENDORS.openai.writePrices("gpt-5.6", p), { ...p, write5m: 2.5, write1h: 5 });
  assert.deepEqual(VENDORS.openai.writePrices("gpt-5.5-mini", { ...p, write5m: 3 }), { ...p, write5m: 2, write1h: 2 });
  const c = callFromBody("openai", { usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 600 }, completion_tokens: 10 } }, { model: "m" });
  assert.deepEqual(C.tokensOf([c]), { uncached: 100, cacheRead: 300, write5m: 600, write1h: 0, output: 10, reasoning: 0, out: 10 });
});

test("(a) OpenAI usage rows: input_cache_write_30m_tokens → write5m, _12h_ → write1h; without the split, the whole write count is 30 m", async () => {
  const rows = [
    { model: "gpt-x", input_tokens: 1000, input_cached_tokens: 100, input_uncached_tokens: 500, input_cache_write_tokens: 400, input_cache_write_30m_tokens: 300, input_cache_write_12h_tokens: 100, output_tokens: 20, num_model_requests: 2 },
    { model: "gpt-y", input_tokens: 600, input_cached_tokens: 100, input_cache_write_tokens: 200, input_cache_write_30m_tokens: null, output_tokens: 5, num_model_requests: 1 },
  ];
  const fetchImpl = async (url) => ({ ok: true, status: 200, json: async () => (new URL(url).pathname.endsWith("/costs") ? { data: [], has_more: false } : { data: [{ results: rows }], has_more: false }) });
  const u = await M.openaiUsage({ adminKey: "a", base: "https://x.test/v1", startS: 0, endS: 60, models: ["gpt-x", "gpt-y"], fetchImpl });
  assert.deepEqual(u.byModel["gpt-x"], { uncached: 500, cacheRead: 100, write5m: 300, write1h: 100, out: 20, requests: 2 });
  assert.deepEqual(u.byModel["gpt-y"], { uncached: 300, cacheRead: 100, write5m: 200, write1h: 0, out: 5, requests: 1 });
  const price = { input: 2, cached: 0.2, output: 8, write5m: 2.5, write1h: 5 };
  const b = M.billedFromUsage(u, { batch: {}, priceOfModel: () => price, expectCalls: 3 });
  assert.ok(Math.abs(b.kinds.write5m.usd - (500 * 2.5) / 1e6) < 1e-12, JSON.stringify(b.kinds.write5m));
  assert.ok(Math.abs(b.kinds.write1h.usd - (100 * 5) / 1e6) < 1e-12, JSON.stringify(b.kinds.write1h));
});

test("(a) OpenAI direct API: cache writes logged and billed per kind; a 30 m write billed at 1.5× is billed higher", async () => {
  for (const [f, want] of [[1, "matches"], [1.5, "billed_higher"]]) {
    const v = await startVendor({ flavor: "openai", factor: { write5m: f } });
    try {
      const r = await run(["--vendor", "openai", "--tasks", "2", "--wait", "1"], { env: { OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: ADMIN, BILLING_CHECK_API_BASE: v.url, BILLING_CHECK_BILLING_BASE: v.url } });
      assert.equal(r.code, 0, r.err);
      const w = r.report.verdicts.kinds.write5m;
      assert.ok(w.loggedTokens > 0, JSON.stringify(w));
      assert.equal(w.verdict, want, JSON.stringify(w));
      assert.equal(r.report.verdicts.kinds.uncached.verdict, "matches");
      const pr = r.report.prices.byModel["gpt-6.2-sol"];
      assert.ok(Math.abs(pr.write5m - 1.25 * pr.input) < 1e-12 && Math.abs(pr.write1h - 2.5 * pr.input) < 1e-12, JSON.stringify(pr));
      if (f !== 1) assert.ok(Math.abs(w.byPct - 50) < 0.5, String(w.byPct));
    } finally {
      await v.close();
    }
  }
});
