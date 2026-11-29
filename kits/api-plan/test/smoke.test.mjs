// node --test kits/api-plan/test/*.test.mjs
// smoke: one request to the fake provider (test/fake-provider.mjs, free random port, own PID);
// pass and fail paths, nothing private in the report, a valid prefilled issue URL.
import { ownChild, tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertIssueUrl, assertReport, readJson } from "../../lib/smoke-assert.mjs";
import { SMOKE_PROMPT } from "../../lib/smoke.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "api-plan.mjs");
const FAKE = path.join(here, "fake-provider.mjs");
const FAKE_CLI = path.join(here, "fake-cli.mjs");
const KEY = "sk-test-0123456789abcdefSMOKESECRET";
const LEAK = "plan.owner@example.net";
const today = new Date().toISOString().slice(0, 10);

async function startFake(config) {
  const child = ownChild(spawn(process.execPath, [FAKE], { env: { ...process.env, FAKE_CONFIG: JSON.stringify({ key: KEY, leak: LEAK, ...config }) }, stdio: ["ignore", "pipe", "inherit"] }));
  const line = await new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl >= 0) resolve(buf.slice(0, nl));
    });
    child.on("exit", (c) => reject(new Error(`fake exited ${c}`)));
  });
  const { port, pid } = JSON.parse(line);
  assert.equal(pid, child.pid);
  const url = `http://127.0.0.1:${port}`;
  return {
    port,
    url,
    get: async (p) => (await fetch(url + p)).json(),
    stop: () =>
      new Promise((r) => {
        child.once("exit", r);
        process.kill(child.pid, "SIGTERM"); // own PID only
      }),
  };
}

/** Run smoke; answer each "used: " prompt with answers[n] (stdin closed after the last). */
function smoke(args, { env = {}, dir, answers = [] }) {
  return new Promise((resolve) => {
    const child = ownChild(spawn(process.execPath, [SCRIPT, "smoke", ...args], { env: { ...process.env, API_PLAN_SCRATCH: dir, KIT_STATUS_PATH: path.join(dir, "no-status.json"), ...env }, stdio: ["pipe", "pipe", "pipe"] }));
    let stdout = "";
    let stderr = "";
    let asked = 0;
    child.stdout.on("data", (d) => {
      stdout += d;
      const n = stdout.split("used: ").length - 1;
      while (asked < n) {
        const a = answers[asked++];
        if (a == null) child.stdin.end();
        else child.stdin.write(`${a}\n`);
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    if (!answers.length) child.stdin.end();
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const scratch = () => tmpdir("api-plan-smoke");
const reportOf = (dir, id) => readJson(path.join(dir, "results", `smoke-${id}-${today}.json`));
const byId = (rep) => Object.fromEntries(rep.steps.map((s) => [s.id, s]));
const allOut = (r) => r.stdout + r.stderr;

test("GLM, automatic meter: two calls (the second with the first as context), no system prompt; report has field names only; URL valid", async () => {
  const fake = await startFake({ kind: "glm", price: { input: 1.4, cachedInput: 0.26, output: 4.4 }, beta: { weekly: 0.06, "5h": 0.03 }, start: { weekly: 20.3, "5h": 4.1 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "glm", "--model", "glm-5.3", "--plan", "GLM Coding Lite ¥118 (mixed)", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", `${fake.url}/api/monitor/usage/quota/limit`], { env: { ZAI_API_KEY: KEY }, dir });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "glm");
    assert.equal(rep.kit, "api-plan");
    assert.equal(rep.plan, "GLM Coding Lite ¥118 (mixed)");
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    const s = byId(rep);
    assert.deepEqual(rep.steps.map((x) => x.id), ["endpoint", "key", "prompt", "usage", "model", "meter-auto", "meter-fields", "meter-manual", "turn-usage", "cached", "meter-moved"]);
    for (const id of ["endpoint", "key", "prompt", "usage", "model", "meter-auto", "meter-fields", "turn-usage"]) assert.equal(s[id].status, "pass", JSON.stringify(s[id]));
    assert.equal(s.cached.status, "skipped");
    assert.match(s.cached.reason, /0 cached tokens/);
    assert.equal(s["meter-moved"].status, "skipped");
    assert.match(s["meter-moved"].reason, /whole-% meter/);
    assert.equal(s["meter-manual"].status, "skipped");
    assert.match(s["meter-auto"].reason, /weekly, 5h|5h, weekly/);
    assert.ok(rep.fields.usage.includes("prompt_tokens") && rep.fields.usage.includes("prompt_tokens_details.cached_tokens"), rep.fields.usage.join(","));
    assert.deepEqual(rep.fields.meter, ["account_email", "code", "data", "msg", "success"]);
    const reqs = (await fake.get("/__requests")).filter((x) => x.method === "POST");
    assert.equal(reqs.length, 2, "exactly two model calls");
    assert.deepEqual(reqs[0].roles, ["user"]);
    assert.deepEqual(reqs[1].roles, ["user", "assistant", "user"]);
    assert.equal(reqs[1].maxTokens, 256);
    assert.equal(reqs[0].maxTokens, 256);
    // the fake's first call: 700 output tokens; meter at 20.3 % weekly, 4.1 % 5h
    assertReport(rep, { secrets: [KEY, LEAK, String(fake.port)], numbers: ["700", "20.3", "4.1"], root: dir });
    assertIssueUrl(r.stdout, rep);
    assert.ok(!allOut(r).includes(KEY) && !allOut(r).includes(LEAK), "key or account printed");
    assert.ok(!JSON.stringify(rep).includes(SMOKE_PROMPT));
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Kimi, manual meter: one typed reading parsed, unit recorded, value not stored", async () => {
  const fake = await startFake({ kind: "kimi", price: { input: 3, cachedInput: 0.3, output: 15 }, beta: { monthly: 0.6 }, start: { monthly: 12.345 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "kimi", "--model", "kimi-k3", "--base-url", `${fake.url}/coding/v1`], { env: { KIMI_API_KEY: KEY }, dir, answers: ["about a third", "37.25%", "37.3%"] });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "kimi");
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    const s = byId(rep);
    assert.equal(s["meter-auto"].status, "skipped");
    assert.equal(s["meter-manual"].status, "pass");
    assert.match(s["meter-manual"].reason, /unit %/);
    assert.equal(s["meter-moved"].status, "pass", s["meter-moved"].reason);
    assert.match(r.stdout, /kimi\.com\/membership/);
    assertReport(rep, { secrets: [KEY, LEAK], numbers: ["37.25", "37.3", "12.345"], root: dir });
    assertIssueUrl(r.stdout, rep);
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenDesign Go, manual meter: two-call exchange, two typed weekly readings, nothing private in the report", async () => {
  const fake = await startFake({ kind: "opendesign", turnCache: true, price: { input: 1, cachedInput: 0.1, output: 4 }, beta: { weekly: 0.15 }, start: { weekly: 4.2 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "opendesign", "--model", "glm-5.3-flash", "--plan", "OpenDesign Go", "--base-url", `${fake.url}/v1`], { env: { COROUTER_API_KEY: KEY }, dir, answers: ["4.20%", "4.31%"] });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "opendesign");
    assert.equal(rep.plan, "OpenDesign Go");
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    const s = byId(rep);
    for (const id of ["key", "prompt", "usage", "model", "turn-usage", "meter-manual", "meter-moved"]) assert.equal(s[id].status, "pass", `${id}: ${s[id].reason}`);
    assert.equal(s["meter-auto"].status, "skipped");
    assert.match(s["meter-manual"].reason, /weekly reading parsed \(unit %\)/);
    assert.match(r.stdout, /open-design\.ai\/cloud\/dashboard/);
    const reqs = (await fake.get("/__requests")).filter((x) => x.method === "POST");
    assert.equal(reqs.length, 2);
    assert.deepEqual(reqs[1].roles, ["user", "assistant", "user"]);
    assertReport(rep, { secrets: [KEY, LEAK, String(fake.port)], numbers: ["4.20", "4.31"], root: dir });
    assertIssueUrl(r.stdout, rep);
    assert.ok(!allOut(r).includes(KEY) && !allOut(r).includes(LEAK));
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode Go, automatic usage meter: two-call exchange with the session header, two meter reads, field names only", async () => {
  const fake = await startFake({ kind: "opencode", turnCache: true, price: { input: 1, cachedInput: 0.1, output: 4 }, beta: { monthly: 0.000001, weekly: 0.000001, "5h": 0.000001 }, start: { monthly: 20, weekly: 30, "5h": 10 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "opencode", "--model", "kimi-k3", "--plan", "OpenCode Go", "--base-url", `${fake.url}/inference/go/openai/v1`, "--meter-url", `${fake.url}/inference/go/v1/usage`], { env: { OPENCODE_API_KEY: KEY }, dir });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "opencode");
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    const s = byId(rep);
    for (const id of ["key", "prompt", "usage", "model", "meter-auto", "meter-fields", "turn-usage"]) assert.equal(s[id].status, "pass", `${id}: ${s[id].reason}`);
    assert.match(s["meter-auto"].reason, /parsed 5h, weekly, monthly \(unit %\)/);
    assert.equal(s["meter-moved"].status, "pass", s["meter-moved"].reason);
    assert.deepEqual(rep.fields.meter, ["account_email", "usage"]);
    const all = await fake.get("/__requests");
    const calls = all.filter((x) => x.method === "POST");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((x) => x.session && x.session === calls[0].session && x.userAgent === "ai-plan-value-api-plan-kit"));
    assert.equal(all.filter((x) => x.path === "/inference/go/v1/usage").length, 2);
    assertReport(rep, { secrets: [KEY, LEAK, String(fake.port), calls[0].session], numbers: ["20", "30"], root: dir });
    assertIssueUrl(r.stdout, rep);
    assert.ok(!allOut(r).includes(KEY) && !allOut(r).includes(LEAK));
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Bailian through the bl CLI: meter fields from the CLI's JSON", async () => {
  const fake = await startFake({ kind: "bailian", price: { input: 1.5, cachedInput: 0.075, output: 4.5 }, beta: { monthly: 0.24, weekly: 0.05, "5h": 0.01 }, start: { monthly: 3, weekly: 5, "5h": 1 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "bailian", "--model", "qwen4-max", "--base-url", `${fake.url}/compatible-mode/v1`, "--bl", FAKE_CLI], { env: { BAILIAN_API_KEY: KEY, FAKE_CLI_KIND: "bailian", FAKE_PORT: String(fake.port) }, dir });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "bailian");
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    assert.deepEqual(rep.fields.meter, ["account_email", "data", "hasQuotaData", "requestId"]);
    assertReport(rep, { secrets: [KEY, LEAK, "00000000-test"], root: dir });
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejected key → fails; the echoed key appears nowhere", async () => {
  const fake = await startFake({ kind: "glm", reject: true, beta: { weekly: 0.06, "5h": 0.03 }, start: { weekly: 1, "5h": 1 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "glm", "--model", "glm-5.3", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", `${fake.url}/api/monitor/usage/quota/limit`], { env: { ZAI_API_KEY: KEY }, dir });
    assert.equal(r.code, 1);
    const rep = reportOf(dir, "glm");
    assert.equal(rep.result, "fails");
    const s = byId(rep);
    assert.equal(s.prompt.status, "fail");
    assert.match(s.prompt.reason, /key rejected \(HTTP 401\)/);
    assert.equal(s.usage.status, "skipped");
    assertReport(rep, { secrets: [KEY, KEY.slice(0, 16), LEAK], root: dir });
    assertIssueUrl(r.stdout, rep);
    assert.ok(!allOut(r).includes(KEY));
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown meter shape and another model → partly; no typed reading asked: the automatic meter has no silent fallback", async () => {
  const fake = await startFake({ kind: "glm", shape: "bad", model: "glm-4.9-air", beta: { weekly: 0.06, "5h": 0.03 }, start: { weekly: 1, "5h": 1 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "glm", "--model", "glm-5.3", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", `${fake.url}/api/monitor/usage/quota/limit`], { env: { ZAI_API_KEY: KEY }, dir, answers: ["12%"] });
    assert.equal(r.code, 0, allOut(r));
    assert.ok(!r.stdout.includes("used: "), "a typed reading was asked");
    const rep = reportOf(dir, "glm");
    assert.equal(rep.result, "partly");
    const s = byId(rep);
    assert.equal(s["meter-auto"].status, "fail");
    assert.match(s["meter-auto"].reason, /unexpected response/);
    assert.equal(s.model.status, "fail");
    assert.match(s.model.reason, /response says glm-4\.9-air/);
    assert.equal(s["meter-manual"].status, "skipped");
    assert.match(s["meter-manual"].reason, /rerun smoke with --manual/);
    assert.equal(s["meter-moved"].status, "skipped");
    assertReport(rep, { secrets: [KEY, LEAK], root: dir });
    // a failure after setup still prints the link
    assertIssueUrl(r.stdout, rep);
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic meter unreachable → meter-auto fails, no typed reading; --manual asks for the two readings", async () => {
  const fake = await startFake({ kind: "glm", beta: { weekly: 0.06, "5h": 0.03 }, start: { weekly: 20, "5h": 4 } });
  const dir = scratch();
  try {
    const args = ["--provider", "glm", "--model", "glm-5.3", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", "http://127.0.0.1:9/unreachable"];
    const r = await smoke(args, { env: { ZAI_API_KEY: KEY }, dir, answers: ["12%", "12%"] });
    assert.ok(!r.stdout.includes("used: "), "a typed reading was asked");
    const s = byId(reportOf(dir, "glm"));
    assert.equal(s["meter-auto"].status, "fail");
    assert.equal(s["meter-manual"].status, "skipped");
    const m = await smoke([...args, "--manual"], { env: { ZAI_API_KEY: KEY }, dir, answers: ["12%", "12%"] });
    assert.equal(m.stdout.split("% used: ").length - 1, 2, "--manual: two typed readings");
    const sm = byId(reportOf(dir, "glm"));
    assert.equal(sm["meter-manual"].status, "pass");
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no key → fails at key; no call made, no typed-reading prompt, no issue link", async () => {
  const fake = await startFake({ kind: "glm", beta: { weekly: 0.06 }, start: { weekly: 1 } });
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "glm", "--model", "glm-5.3", "--plan", "GLM Coding Lite ¥118 (mixed)", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", `${fake.url}/api/monitor/usage/quota/limit`], { env: { ZAI_API_KEY: "" }, dir, answers: ["12%", "12%"] });
    assert.equal(r.code, 1);
    assert.ok(!r.stdout.includes("used: "), "a typed reading was asked");
    assert.ok(!r.stdout.includes("/issues/new?"), "an issue link was printed");
    assert.match(r.stdout, /Setup failed at key: fix it as the line above says and run smoke again; no report to send\./);
    const rep = reportOf(dir, "glm");
    assert.equal(rep.result, "fails");
    const s = byId(rep);
    assert.equal(s.key.status, "fail");
    assert.match(s.key.reason, /set ZAI_API_KEY/);
    assert.equal(s.prompt.status, "skipped");
    for (const id of ["meter-auto", "meter-manual", "meter-moved"]) assert.match(s[id].reason, /setup failed at key/, id);
    assert.equal((await fake.get("/__requests")).length, 0);
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no network → fails at endpoint; no meter read, no typed-reading prompt, no issue link", async () => {
  const dir = scratch();
  try {
    const r = await smoke(["--provider", "glm", "--model", "glm-5.3", "--base-url", "http://127.0.0.1:9/api/coding/paas/v4", "--meter-url", "http://127.0.0.1:9/meter"], { env: { ZAI_API_KEY: KEY }, dir, answers: ["12%"] });
    assert.equal(r.code, 1);
    assert.ok(!r.stdout.includes("used: "), "a typed reading was asked");
    assert.ok(!r.stdout.includes("/issues/new?"), "an issue link was printed");
    assert.match(r.stdout, /Setup failed at endpoint/);
    const s = byId(reportOf(dir, "glm"));
    assert.equal(s.endpoint.status, "fail");
    assert.match(s.endpoint.reason, /no response from .*check the network/);
    assert.equal(s["meter-auto"].status, "skipped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("smoke takes --plan and --model in the site's form (glm-5-3 → glm-5.3); without --model it uses the provider's default", async () => {
  const fake = await startFake({ kind: "glm", beta: { weekly: 0.06, "5h": 0.03 }, start: { weekly: 20, "5h": 4 } });
  const dir = scratch();
  try {
    const base = ["--provider", "glm", "--plan", "GLM Coding Pro ¥538 (peak)", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", `${fake.url}/api/monitor/usage/quota/limit`];
    const r = await smoke([...base, "--model", "glm-5-3"], { env: { ZAI_API_KEY: KEY }, dir });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "glm");
    assert.equal(rep.plan, "GLM Coding Pro ¥538 (peak)");
    assert.equal(rep.model, "glm-5.3");
    assert.equal(byId(rep).model.status, "pass", JSON.stringify(byId(rep).model));
    const d = await smoke(base, { env: { ZAI_API_KEY: KEY }, dir });
    assert.equal(d.code, 0, allOut(d));
    assert.equal(reportOf(dir, "glm").model, "glm-5.3");
    const models = (await fake.get("/__requests")).filter((x) => x.method === "POST").map((x) => x.model);
    assert.ok(models.length === 4 && models.every((m) => m === "glm-5.3"), models.join(","));
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const glmArgs = (fake) => ["--provider", "glm", "--model", "glm-5.3", "--base-url", `${fake.url}/api/coding/paas/v4`, "--meter-url", `${fake.url}/api/monitor/usage/quota/limit`];

test("two-call exchange: call 2 reads call 1 from the cache → cached passes; a fine meter that moved → meter-moved passes", async () => {
  const fake = await startFake({ kind: "glm", turnCache: true, price: { input: 1.4, cachedInput: 0.26, output: 4.4 }, beta: { weekly: 0.000001, "5h": 0.000001 }, resolution: { weekly: 0.001, "5h": 0.001 }, start: { weekly: 20.3, "5h": 4.1 } });
  const dir = scratch();
  try {
    const r = await smoke(glmArgs(fake), { env: { ZAI_API_KEY: KEY }, dir });
    assert.equal(r.code, 0, allOut(r));
    const rep = reportOf(dir, "glm");
    const s = byId(rep);
    assert.equal(s["turn-usage"].status, "pass", s["turn-usage"].reason);
    assert.equal(s.cached.status, "pass", s.cached.reason);
    assert.equal(s["meter-moved"].status, "pass", s["meter-moved"].reason);
    assert.equal(rep.result, "works");
    assertReport(rep, { secrets: [KEY, LEAK], numbers: ["20.3", "4.1"], root: dir });
    assertIssueUrl(r.stdout, rep);
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("meter-moved: the window reset between the readings → skipped; a typed reading below the first → fails", async () => {
  const fake = await startFake({ kind: "glm", resetAtCall: { n: 1, window: "weekly" }, beta: { weekly: 0.06, "5h": 0.03 }, start: { weekly: 20.3, "5h": 4.1 } });
  const dir = scratch();
  try {
    await smoke(glmArgs(fake), { env: { ZAI_API_KEY: KEY }, dir });
    const s = byId(reportOf(dir, "glm"));
    assert.equal(s["meter-moved"].status, "skipped");
    assert.match(s["meter-moved"].reason, /reset between the readings/);
    await smoke([...glmArgs(fake), "--manual"], { env: { ZAI_API_KEY: KEY }, dir, answers: ["37%", "30%"] });
    const m = byId(reportOf(dir, "glm"));
    assert.equal(m["meter-moved"].status, "fail");
    assert.match(m["meter-moved"].reason, /moved backwards without a reset/);
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("second call fails → turn-usage fails; the first call's steps still pass", async () => {
  const fake = await startFake({ kind: "glm", noUsage: true, beta: { weekly: 0.06 }, start: { weekly: 1 } });
  const dir = scratch();
  try {
    await smoke(glmArgs(fake), { env: { ZAI_API_KEY: KEY }, dir });
    const s = byId(reportOf(dir, "glm"));
    assert.equal(s["turn-usage"].status, "fail");
    assert.match(s["turn-usage"].reason, /no usage field/);
    assert.equal(s.cached.status, "skipped");
  } finally {
    await fake.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
