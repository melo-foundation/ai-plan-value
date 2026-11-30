// node --test kits/harness/test/*.test.mjs
// Cache health of a run (kits/lib/misses/health.mjs) and the tool settings each adapter passes:
// agentic tasks keep the harness's default tool list and system prompt (kits/METHODS.md, Tool settings).
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { analyse, harnessCacheHealth } from "../scripts/lib/analyse.mjs";
import { ADAPTERS } from "../scripts/adapters/index.mjs";
import { SETTINGS as AGY_SETTINGS } from "../scripts/adapters/antigravity.mjs";
import { SETTINGS as DROID_SETTINGS } from "../scripts/adapters/factory.mjs";
import { simulateManifest, PRICE, FEE } from "./sim.mjs";

const codes = (r) => r.flags.map((f) => f.code);
const result = (manifest) => analyse({ manifest, price: PRICE, fee: FEE, sameModel: (a, b) => a === b });

/** Give the first `n` tasks' second call 0 cached tokens (the whole prompt uncached). */
function zeroCached(manifest, n) {
  for (const t of manifest.tasks.slice(0, n)) {
    const u = t.usage[1];
    u.uncached += u.cached;
    u.cached = 0;
  }
  return manifest;
}

test("cache health: zero-cached follow-ups in per-call usage → cache_loss warning, verdict check", () => {
  const { manifest } = simulateManifest({ mode: "auto", tasks: 30 });
  const r = result(zeroCached(manifest, 6));
  assert.equal(r.cacheHealth.available, true);
  assert.equal(r.cacheHealth.zeroCachedFollowUpCalls, 6);
  assert.ok(r.cacheHealth.followUpCalls >= 60, String(r.cacheHealth.followUpCalls));
  assert.ok(r.cacheHealth.missPerResent > 0);
  const f = r.flags.find((x) => x.code === "cache_loss");
  assert.ok(f, codes(r).join(", "));
  assert.equal(f.severity, "warning");
  assert.equal(f.detail, `6 of ${r.cacheHealth.followUpCalls} follow-up calls had no cached tokens; see docs/CODEX-CACHE-MISSES.md`);
  assert.notEqual(r.verdict, "clean");
});

test("cache health: normal per-call usage → no cache_loss", () => {
  const { manifest } = simulateManifest({ mode: "auto", tasks: 30 });
  const r = result(manifest);
  assert.equal(r.cacheHealth.available, true);
  assert.equal(r.cacheHealth.zeroCachedFollowUpCalls, 0);
  assert.ok(!codes(r).includes("cache_loss"));
});

test("cache health: per-call parsers (Gemini, Qwen telemetry; Kimi wire.jsonl threads) feed it", async () => {
  const tel = (name, calls) => calls.map(([input, cached]) => JSON.stringify({ attributes: { "event.name": name, model: "m", input_token_count: input, cached_content_token_count: cached, output_token_count: 50, thoughts_token_count: 0 } }, null, 2)).join("\n");
  const dir = tmpdir("cache-health-tel");
  for (const [id, name] of [["gemini", "gemini_cli.api_response"], ["qwen", "qwen-code.api_response"]]) {
    fs.writeFileSync(path.join(dir, `${id}.telemetry.log`), tel(name, [[20000, 0], [23000, 0], [26000, 23000]]));
    const u = ADAPTERS[id].parseUsage({ stdout: "", logDir: dir, taskId: id, model: "m" });
    assert.equal(u.tokenSource, "per-call", id);
    const h = harnessCacheHealth({ tasks: [{ usage: u.usage, tokenSource: u.tokenSource }] });
    assert.deepEqual([h.followUpCalls, h.zeroCachedFollowUpCalls], [2, 1], id);
  }
  const { usageFromWire } = await import("../scripts/adapters/kimi.mjs");
  const step = (other, read) => JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", usage: { inputOther: other, output: 10, inputCacheRead: read, inputCacheCreation: 0 } } });
  const main = usageFromWire([step(20000, 0), step(3000, 20000)].join("\n")).usage.map((u) => ({ ...u, thread: 0 }));
  const sub = usageFromWire([step(9000, 0)].join("\n")).usage.map((u) => ({ ...u, thread: 1 }));
  const h = harnessCacheHealth({ tasks: [{ usage: [...main, ...sub], tokenSource: "per-call" }] });
  assert.deepEqual([h.followUpCalls, h.zeroCachedFollowUpCalls], [1, 0], "a subagent's first call is not a follow-up");
});

test("cache health: adapters without per-call usage → not available, no flag", () => {
  const dir = tmpdir("cache-health");
  const out = {
    grok: JSON.stringify({ usage: { input_tokens: 900, cache_read_input_tokens: 40000, output_tokens: 700 }, modelUsage: { "grok-4.7": { inputTokens: 900, cacheReadInputTokens: 40000, outputTokens: 700, modelCalls: 9 } } }),
    factory: JSON.stringify({ type: "result", num_turns: 8, usage: { input_tokens: 4, output_tokens: 600, cache_read_input_tokens: 13528, cache_creation_input_tokens: 900 } }),
    cursor: JSON.stringify({ type: "result", usage: { inputTokens: 800, outputTokens: 500, cacheReadTokens: 30000, cacheWriteTokens: 0 } }),
  };
  fs.mkdirSync(path.join(dir, "t1.vibe"), { recursive: true });
  fs.writeFileSync(path.join(dir, "t1.vibe", "export.json"), JSON.stringify({ outcome: "ok", steps: 7, usage: { input_tokens: 40000, cached_input_tokens: 30000, output_tokens: 800, total_tokens: 40800 } }));
  for (const id of ["grok", "factory", "cursor", "mistral"]) {
    const u = ADAPTERS[id].parseUsage({ stdout: out[id] ?? "", logDir: dir, taskId: "t1", model: "m" });
    assert.equal(u.tokenSource, "per-task", id);
    const { manifest } = simulateManifest({ mode: "auto", tasks: 30 });
    for (const t of manifest.tasks) Object.assign(t, { usage: u.usage, tokenSource: u.tokenSource });
    const r = result(manifest);
    assert.deepEqual(r.cacheHealth, { available: false, reason: "not available: the harness logs token counts per task, not per call" }, id);
    assert.ok(!codes(r).includes("cache_loss"), id);
  }
  const { manifest } = simulateManifest({ mode: "auto", tasks: 5 });
  for (const t of manifest.tasks) Object.assign(t, { usage: [], tokenSource: "none", acus: 1 });
  assert.equal(harnessCacheHealth({ ...manifest, costUnit: "acu" }).reason, "not available: no token counts (ACUs per session)");
});

// flags and settings that would change the tools, MCP servers or system prompt a default session gets
const CONTEXT_ARG = /^--?(?:no-)?(?:tools?|allowed-?tools|disallowed-?tools|exclude-?tools|enabled-?tools|disabled-?tools|mcp|strict-mcp-config|mcp-config|allowed-mcp-server-names|web|web-?search|search|extensions?|e|system-?prompt|append-system-prompt|bare|safe-mode|no-tools|disable-tools)$/i;
const CONTEXT_ENV = /TOOL|MCP|WEB|SEARCH|SYSTEM_?PROMPT|SAFE_MODE|EXTENSION/i;
const CONTEXT_KEY = /tool(?!Permission)|mcp|web|search|systemPrompt|extension/i;

test("adapter commands: sandbox, approval, update, model and output flags only; default tool list and system prompt", () => {
  const dir = tmpdir("cache-health-args");
  const logDir = path.join(dir, "logs");
  const expect = {
    antigravity: ["-p", "--output-format", "--model", "--mode", "--sandbox", "--settings", "--effort"],
    gemini: ["-p", "-m", "--approval-mode", "--sandbox", "--skip-trust", "--output-format"],
    qwen: ["-p", "-m", "--approval-mode", "--sandbox", "--output-format"],
    grok: ["-p", "--cwd", "-m", "--sandbox", "--permission-mode", "--output-format", "--no-auto-update", "--reasoning-effort"],
    factory: ["--cwd", "-m", "--auto", "--settings", "-o", "-r"],
    kimi: ["-p", "--output-format", "-m"],
    mistral: ["-p", "--workdir", "--model", "--approval-policy", "--output-dir", "--thinking"],
    muse: ["--json", "--disable-approval", "--trust-workspace", "--model", "--reasoning-effort", "--contributor-mode"],
    cursor: ["-p", "--output-format", "--model", "--force", "--sandbox", "--trust", "--workspace"],
  };
  for (const [id, ad] of Object.entries(ADAPTERS)) {
    if (!ad.command) {
      assert.equal(id, "devin", "only the cloud harness has no command");
      continue;
    }
    const effort = ad.efforts ? ad.efforts.values.find((v) => v !== "default") : null;
    const c = ad.command({ dir, prompt: "PROMPT", model: ad.models.default, effort, logDir, taskId: "t1", a: { "gemini-sandbox": "docker", "qwen-sandbox": "docker" }, inputs: { contributor: "on" } });
    const flags = c.args.filter((x) => /^-/.test(x));
    assert.deepEqual(flags, expect[id], id);
    for (const f of flags) assert.ok(!CONTEXT_ARG.test(f), `${id}: ${f}`);
    for (const k of Object.keys(c.env || {})) assert.ok(!CONTEXT_ENV.test(k), `${id}: ${k}`);
    assert.ok(c.args.includes("PROMPT"), `${id}: the task prompt is passed as given`);
  }
  for (const [name, s] of Object.entries({ antigravity: AGY_SETTINGS, factory: DROID_SETTINGS })) for (const k of Object.keys(s)) assert.ok(!CONTEXT_KEY.test(k), `${name} settings: ${k}`);
  assert.deepEqual(AGY_SETTINGS, { toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true, allowNonWorkspaceAccess: false });
  assert.deepEqual(DROID_SETTINGS, { sandbox: { enabled: true, mode: "whole-process" }, hooksDisabled: true });
});
