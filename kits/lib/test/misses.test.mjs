// The shared misses scan (kits/lib/misses): one parser per source on fixtures shaped like the real
// logs, turn grouping, the Anthropic re-write metric, kit-run exclusion, the low-sample rule, no
// prompts / paths / ids / emails in the output, the issue-link length limit, and the three
// commands (kits/misses.mjs, quota-probe.mjs misses, harness-quota.mjs misses).
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as Core from "../misses/core.mjs";
import * as Rep from "../misses/report.mjs";
import * as Prices from "../misses/prices.mjs";
import * as CC from "../misses/sources/claude-code.mjs";
import * as PI from "../misses/sources/pi.mjs";
import * as KM from "../misses/sources/kimi.mjs";
import * as QW from "../misses/sources/qwen.mjs";
import * as GM from "../misses/sources/gemini.mjs";
import { parseTelemetry } from "../misses/sources/telemetry.mjs";
import { isKitTempPath } from "../misses/exclude.mjs";
import { toolReport } from "../misses/index.mjs";
import { URL_LIMIT } from "../smoke.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const KITS = path.join(here, "..", "..");
const ENTRY = path.join(KITS, "misses.mjs");
const PROBE = path.join(KITS, "claude-code", "scripts", "quota-probe.mjs");
const HARNESS = path.join(KITS, "harness", "scripts", "harness-quota.mjs");

const USER_CWD = "/home/someone/secret-project";
const SECRET_PROMPT = "deploy with sk-ant-api03-PLANTEDSECRETPLANTEDSECRET00 for someone@example.com";
const SECRET_FILE = "PLANTED-FILE-CONTENT ghp_PLANTEDTOKENPLANTEDTOKEN0000000000";
const SECRET_REPLY = "PLANTED-REPLY-TEXT";
const SID = "5f0c0000-1111-4222-8333-444455556666";
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

/** Test prices (combined.json shape): fixed, so live price updates never change outcomes. */
const SITE = {
  generatedAt: "2026-11-29T00:00:00Z",
  entries: [
    { baseModelId: "claude-opus-5-5", aaPricing: { inputPer1M: 4, cacheHitPer1M: 0.2, outputPer1M: 20, cacheWritePer1M: 5 } },
    { baseModelId: "gpt-6-2-sol", aaPricing: { inputPer1M: 2, cacheHitPer1M: 0.1, outputPer1M: 10, cacheWritePer1M: 2.5 } },
    { baseModelId: "kimi-k3", aaPricing: { inputPer1M: 3, cacheHitPer1M: 0.3, outputPer1M: 15 } },
    { baseModelId: "qwen4-max", aaPricing: { inputPer1M: 1.5, cacheHitPer1M: 0.075, outputPer1M: 4.5 } },
  ],
};
const PRICER = Prices.sitePricer(SITE).priceOf;

// ---------------------------------------------------------------------------------------------
// Claude Code transcript fixture (field names as in real 2.x transcripts)
// ---------------------------------------------------------------------------------------------

/**
 * Transcript lines. turns: [{ promptId, calls: [{ input, read, write, w1h = 0, output = 100 }] }].
 * Each call is written as two lines (two content blocks, one message.id), every call after a
 * turn's first follows a tool_result line; a meta line and a <synthetic> line sit in turn 1.
 */
function ccTranscript({ sid = SID, cwd = USER_CWD, turns, agentId = null, start = NOW - 3600000, model = "claude-opus-5-5" }) {
  let t = start;
  let k = 0;
  const lines = [];
  const base = () => ({ sessionId: sid, cwd, timestamp: iso((t += 1000)), isSidechain: !!agentId, ...(agentId ? { agentId } : {}), version: "2.1.0", gitBranch: "main", userType: "external" });
  for (const [ti, turn] of turns.entries()) {
    lines.push({ type: "user", promptId: turn.promptId, uuid: `u-${ti}`, ...base(), message: { role: "user", content: SECRET_PROMPT } });
    for (const [ci, c] of turn.calls.entries()) {
      if (ci > 0) lines.push({ type: "user", promptId: turn.promptId, ...base(), toolUseResult: { stdout: SECRET_FILE }, sourceToolAssistantUUID: "a-x", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_PLANTED", content: `cat ${USER_CWD}/.env\n${SECRET_FILE}` }] } });
      if (ti === 0 && ci === 1) {
        lines.push({ type: "user", promptId: turn.promptId, isMeta: true, ...base(), message: { role: "user", content: "<system-reminder>meta</system-reminder>" } });
        lines.push({ type: "assistant", ...base(), message: { id: "msg_synthetic", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "No response requested." }], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
      }
      const id = `msg_PLANTED${++k}`;
      const usage = { input_tokens: c.input, cache_creation_input_tokens: c.write, cache_read_input_tokens: c.read, output_tokens: c.output ?? 100, service_tier: "standard", cache_creation: { ephemeral_1h_input_tokens: c.w1h ?? 0, ephemeral_5m_input_tokens: c.write - (c.w1h ?? 0) } };
      for (const block of [{ type: "thinking", thinking: SECRET_REPLY }, { type: "tool_use", id: "toolu_PLANTED", name: "Bash", input: { command: `cat ${USER_CWD}/.env` } }]) lines.push({ type: "assistant", requestId: `req_PLANTED${k}`, ...base(), message: { id, model, role: "assistant", type: "message", content: [block], stop_reason: "tool_use", usage } });
    }
  }
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

// The re-write example. Turn P1: a (first), b (resends a: 3 tokens re-written), c (resends b:
// 16,502 re-written, a miss on the 1-hour cache); turn P2: d (first), e (resends d: 21,604
// re-written on the 5-minute cache).
const CC_TURNS = [
  {
    promptId: "prompt-PLANTED-1",
    calls: [
      { input: 3, read: 0, write: 20000, w1h: 20000 },
      { input: 2, read: 20000, write: 1500, w1h: 1500 },
      { input: 1, read: 5000, write: 17000, w1h: 17000 },
    ],
  },
  {
    promptId: "prompt-PLANTED-2",
    calls: [
      { input: 4, read: 21000, write: 600, w1h: 0 },
      { input: 2, read: 0, write: 22000, w1h: 0 },
    ],
  },
];

function writeProjects(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

test("Claude Code: a call per message.id, turns by promptId, tool results and meta lines stay in the turn, <synthetic> dropped, subagents their own sessions", () => {
  const dir = tmpdir("cc-parse");
  writeProjects(dir, {
    [`-home-someone-secret-project/${SID}.jsonl`]: ccTranscript({ turns: CC_TURNS }),
    [`-home-someone-secret-project/${SID}/subagents/agent-a1.jsonl`]: ccTranscript({ agentId: "a1", turns: [{ promptId: "prompt-PLANTED-1", calls: [{ input: 5, read: 0, write: 3000 }, { input: 1, read: 3000, write: 200 }] }] }),
  });
  const files = CC.listTranscripts(dir);
  assert.equal(files.length, 2);
  const [main] = CC.parseTranscript(files.find((f) => !f.includes("subagents")));
  assert.equal(main.calls.length, 5, "two lines per call, one call each; <synthetic> dropped");
  assert.deepEqual(main.calls.map((c) => c.turnId), ["prompt-PLANTED-1", "prompt-PLANTED-1", "prompt-PLANTED-1", "prompt-PLANTED-2", "prompt-PLANTED-2"]);
  assert.deepEqual(main.calls.map((c) => c.isFirstInTurn), [true, false, false, true, false]);
  assert.deepEqual(main.calls.map((c) => c.write1h), [20000, 1500, 17000, 0, 0]);
  assert.equal(main.cwd, USER_CWD);
  const [sub] = CC.parseTranscript(files.find((f) => f.includes("subagents")));
  assert.notEqual(sub.sessionId, main.sessionId, "a subagent is a session of its own");
  assert.deepEqual(sub.calls.map((c) => c.isFirstInTurn), [true, false]);
  // a prompt without a promptId still starts a turn
  const noPid = ccTranscript({ turns: CC_TURNS }).replace(/"promptId":"prompt-PLANTED-\d"/g, '"x":1');
  const f2 = path.join(dir, "nopid.jsonl");
  fs.writeFileSync(f2, noPid);
  const [s2] = CC.parseTranscript(f2);
  assert.deepEqual(s2.calls.map((c) => c.isFirstInTurn), [true, false, false, true, false]);
});

test("Anthropic re-write metric: re-written share of resent context, follow-up write $, at 1-hour and 5-minute write prices; no uncached miss", () => {
  const dir = tmpdir("cc-metric");
  writeProjects(dir, { [`p/${SID}.jsonl`]: ccTranscript({ turns: CC_TURNS }) });
  const sessions = CC.parseTranscript(path.join(dir, `p/${SID}.jsonl`));
  const r = Core.scan({ tool: "claude-code", sessions, priceOf: PRICER });
  const o = r.overall;
  assert.equal(r.style, "anthropic");
  assert.equal(o.calls, 5);
  assert.equal(o.turns, 2);
  assert.equal(o.turnsWithFollowUps, 2);
  assert.equal(o.callsPerTurn, 2.5);
  assert.equal(o.rewrites.tokens, 3 + 16502 + 21604);
  assert.equal(o.rewrites.resentTokens, 20003 + 21502 + 21604);
  assert.ok(Math.abs(o.rewrites.shareOfResent - 38109 / 63109) < 1e-5);
  assert.equal(o.misses.tokens, 0, "the resent prefix was written, not sent uncached");
  assert.equal(o.followUpWrites.tokens, 1500 + 17000 + 22000);
  // claude-opus-5-5: input 4, read 0.2, output 20, 5-minute write 5 (aaPricing), 1-hour write 8 (2× input)
  const fuw = (1500 * 8 + 17000 * 8 + 22000 * 5) / 1e6;
  assert.ok(Math.abs(o.followUpWrites.usd - fuw) < 1e-9, `${o.followUpWrites.usd}`);
  assert.ok(Math.abs(o.rewrites.usd - (3 * 8 + 16502 * 8 + 21604 * 5) / 1e6) < 1e-9);
  const api = (3 + 2 + 1 + 4 + 2) * 4e-6 + (20000 + 5000 + 21000) * 0.2e-6 + (20000 + 1500 + 17000) * 8e-6 + (600 + 22000) * 5e-6 + 500 * 20e-6;
  assert.ok(Math.abs(o.apiUsd - api) < 1e-6, `${o.apiUsd} vs ${api}`);
  assert.ok(Math.abs(o.followUpWrites.share - fuw / api) < 1e-5);
  assert.ok(Math.abs(o.cache.cachedShare - 46000 / (12 + 46000 + 61100)) < 1e-5);
  const s = o.cache.shares;
  assert.ok(Math.abs(s.uncached + s.read + s.write + s.output - 1) < 1e-5);
  // the write rates: aaPricing 5-minute rate, else 1.25× input; 1-hour always 2× input (Anthropic)
  assert.deepEqual(Prices.fromAa({ inputPer1M: 4, cacheHitPer1M: 0.2, outputPer1M: 20 }, { anthropic: true }), { input: 4, cached: 0.2, output: 20, write5m: 5, write1h: 8 });
  assert.deepEqual(Prices.fromAa({ inputPer1M: 2, cacheHitPer1M: 0.1, outputPer1M: 10 }), { input: 2, cached: 0.1, output: 10, write5m: 2, write1h: 2 });
});

test("OpenAI-style miss in the shared core equals the Codex kit's: min(input, previous input) − cached", () => {
  const mk = (turnId, input, cached) => Core.callOf({ turnId, inputTotal: input, uncached: input - cached, cachedRead: cached, ts: NOW, ord: 0, model: "gpt-6.2-sol" });
  const calls = Core.markTurns([mk("A", 10000, 0), mk("A", 12000, 4000), mk("A", 9000, 1000), mk("B", 16000, 0), mk("B", 17000, 16000)]);
  assert.deepEqual(calls.map((c) => Core.resendOf(c).miss), [0, 6000, 8000, 0, 0]);
});

test("model names map to site prices: dates, [1m], provider prefixes, dots; unknown models counted and listed", () => {
  assert.deepEqual(Prices.modelKeys("claude-opus-5-5-20261101[1m]").slice(0, 1), ["claude-opus-5-5"]);
  assert.equal(Prices.modelKeys("kimi-code/kimi-k3")[0], "kimi-k3");
  assert.equal(Prices.modelKeys("gpt-6.2-sol")[0], "gpt-6-2-sol");
  assert.ok(PRICER({ model: "anthropic/claude-opus-5-5" }));
  assert.equal(PRICER({ model: "glm-5.2" }), null);
  const calls = Core.markTurns([Core.callOf({ turnId: "t", uncached: 10, model: "glm-5.2", ts: NOW, ord: 1 }), Core.callOf({ turnId: "t", uncached: 10, model: "gpt-6.2-sol", ts: NOW, ord: 2 })]);
  const r = Core.scan({ tool: "pi", sessions: [{ file: "f", sessionId: "s", cwd: USER_CWD, hasTurns: true, calls }], priceOf: PRICER });
  assert.equal(r.overall.calls, 2);
  assert.equal(r.overall.unpricedCalls, 1);
  assert.deepEqual(r.unpricedModels, ["glm-5.2"]);
});

// ---------------------------------------------------------------------------------------------
// pi, Kimi, Qwen, Gemini fixtures
// ---------------------------------------------------------------------------------------------

/** pi session lines: two turns on openai-codex, one on anthropic, a cache-warming call, an aborted call. */
function piSession({ sid = "pi-session-PLANTED", cwd = USER_CWD, start = NOW - 7200000 } = {}) {
  let t = start;
  let k = 0;
  const lines = [{ type: "session", version: 3, id: sid, timestamp: iso(t), cwd }];
  const line = (o) => lines.push({ id: `e${++k}PLANTED`, parentId: k > 1 ? `e${k - 1}PLANTED` : null, timestamp: iso((t += 1000)), ...o });
  const user = () => line({ type: "message", message: { role: "user", content: [{ type: "text", text: SECRET_PROMPT }], timestamp: t } });
  const call = (provider, model, u) => {
    line({ type: "message", message: { role: "assistant", content: [{ type: "text", text: SECRET_REPLY }], api: "x", provider, model, usage: { reasoning: 0, totalTokens: u.input + u.output + u.cacheRead + u.cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...u }, stopReason: "toolUse", responseId: `resp_PLANTED${k}` } });
    line({ type: "message", message: { role: "toolResult", toolCallId: "call_PLANTED", toolName: "bash", content: [{ type: "text", text: SECRET_FILE }], isError: false } });
  };
  line({ type: "model_change", provider: "openai-codex", modelId: "gpt-6.2-sol" });
  user();
  call("openai-codex", "gpt-6.2-sol", { input: 1000, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 20 });
  call("openai-codex", "gpt-6.2-sol", { input: 300, cacheRead: 900, cacheWrite: 0, output: 50 }); // resent 1000, 100 missed
  call("openai-codex", "gpt-6.2-sol", { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }); // aborted: dropped
  user();
  call("anthropic", "claude-opus-5-5", { input: 5, cacheRead: 0, cacheWrite: 2000, cacheWrite1h: 2000, output: 10 });
  call("anthropic", "claude-opus-5-5", { input: 5, cacheRead: 1000, cacheWrite: 1100, cacheWrite1h: 1100, output: 10 }); // resent 2005, 1005 re-written
  line({ type: "usage", kind: "cache_warm", provider: "anthropic", model: "claude-opus-5-5", usage: { input: 1, output: 1, cacheRead: 2000, cacheWrite: 0, totalTokens: 2002, cost: {} } });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

test("pi: turns from user messages, per-provider buckets, OpenAI-style miss and Anthropic re-write, cache-warming call outside turns, empty calls dropped", () => {
  const dir = tmpdir("pi");
  fs.mkdirSync(path.join(dir, "--home-someone-secret-project--"), { recursive: true });
  const f = path.join(dir, "--home-someone-secret-project--", "2026-11-29T10-00-00-000Z_PLANTED.jsonl");
  fs.writeFileSync(f, piSession());
  const s = PI.parseSession(f);
  assert.equal(s.cwd, USER_CWD);
  assert.equal(s.calls.length, 5);
  assert.deepEqual(s.calls.map((c) => c.isFirstInTurn), [true, false, true, false, true]);
  assert.equal(s.calls[4].nonTurn, true);
  assert.equal(s.calls[0].reasoning, 20);
  assert.equal(s.calls[0].output, 30, "reasoning is inside pi's output");
  const r = Core.scan({ tool: "pi", sessions: [s], priceOf: PRICER, groups: [["byProvider", (c) => Core.safeName(c.provider)], ["byModel", (c) => Core.safeName(c.model)]] });
  assert.deepEqual(Object.keys(r.byProvider), ["anthropic", "openai-codex"]);
  assert.equal(r.overall.turns, 2, "the cache-warming call is no turn");
  assert.equal(r.overall.calls, 5);
  assert.equal(r.byProvider["openai-codex"].misses.tokens, 100);
  assert.ok(Math.abs(r.byProvider["openai-codex"].misses.usd - 100 * 2e-6) < 1e-12);
  assert.equal(r.byProvider.anthropic.rewrites.tokens, 1005);
  assert.equal(r.byProvider.anthropic.rewrites.resentTokens, 2005);
  assert.equal(r.byProvider.anthropic.misses.tokens, 0);
  assert.equal(r.byProvider.anthropic.followUpWrites.tokens, 1100);
});

function kimiWire({ start = NOW - 3600000 } = {}) {
  let t = start;
  const step = (turnId, u) => ({ type: "context.append_loop_event", event: { type: "step.end", uuid: "s-PLANTED", ...(turnId ? { turnId } : {}), step: 1, usage: u, finishReason: "tool_use" }, time: (t += 1000) });
  const rec = (u) => ({ type: "usage.record", model: "kimi-code/kimi-k3", usage: u, usageScope: "turn", time: (t += 1000) });
  const lines = [
    { type: "metadata", protocol_version: "1.1" },
    { type: "context.append_message", message: { role: "user", content: SECRET_PROMPT } },
    step("t1", { inputOther: 2000, output: 50, inputCacheRead: 0, inputCacheCreation: 0 }),
    step("t1", { inputOther: 500, output: 50, inputCacheRead: 1800, inputCacheCreation: 0 }), // resent 2000, 200 missed
    rec({ inputOther: 2500, output: 100, inputCacheRead: 1800, inputCacheCreation: 0 }),
    step(null, { inputOther: 100, output: 10, inputCacheRead: 2300, inputCacheCreation: 0 }),
    step(null, { inputOther: 100, output: 10, inputCacheRead: 2400, inputCacheCreation: 0 }),
    rec({ inputOther: 200, output: 20, inputCacheRead: 4700, inputCacheCreation: 0 }),
  ];
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

test("Kimi wire: step.end calls, turns by turnId or by the usage.record that closes them; the harness kit's own sessions left out by session id", () => {
  const home = tmpdir("kimi");
  for (const sid of ["sess-user-PLANTED", "sess-kit-PLANTED"]) {
    fs.mkdirSync(path.join(home, "sessions", "ws-PLANTED", sid, "agents", "main"), { recursive: true });
    fs.writeFileSync(path.join(home, "sessions", "ws-PLANTED", sid, "agents", "main", "wire.jsonl"), kimiWire());
  }
  const s = KM.parseWire(path.join(home, "sessions", "ws-PLANTED", "sess-user-PLANTED", "agents", "main", "wire.jsonl"));
  assert.deepEqual(s.calls.map((c) => c.turnId), ["t1", "t1", "turn-2", "turn-2"]);
  assert.deepEqual(s.calls.map((c) => c.isFirstInTurn), [true, false, true, false]);
  assert.equal(s.calls[2].model, "kimi-k3", "model from the turn record, without the CLI's alias prefix");
  assert.equal(Core.resendOf(s.calls[1]).miss, 200);
  // a harness task log naming one session id
  const logs = tmpdir("kimi-kit-logs");
  fs.mkdirSync(path.join(logs, "run-1", "logs"), { recursive: true });
  fs.writeFileSync(path.join(logs, "run-1", "logs", "A01.out"), `${JSON.stringify({ role: "meta", type: "session.resume_hint", session_id: "sess-kit-PLANTED" })}\n`);
  const r = toolReport("kimi", { site: SITE, dirs: { kimi: home }, extraRoots: [logs] });
  assert.equal(r.body.scanned.kitSessionsExcluded, 1);
  assert.equal(r.body.scanned.sessionsCounted, 1);
  assert.equal(r.body.overall.misses.tokens, 200);
  assert.equal(r.body.byModel["kimi-k3"].calls, 4);
  assert.equal(r.body.unpricedModels.length, 0);
});

function qwenTelemetry() {
  const rec = (prompt, input, cached, out, thoughts, t) => ({ attributes: { "session.id": "qwen-session-PLANTED", "event.name": "qwen-code.api_response", "event.timestamp": iso(t), model: "qwen4-max", prompt_id: prompt, input_token_count: input, output_token_count: out, cached_content_token_count: cached, thoughts_token_count: thoughts, total_token_count: input + out, auth_type: "openai" } });
  return [rec("qwen-session-PLANTED########1", 8000, 0, 100, 40, NOW - 5000), rec("qwen-session-PLANTED########1", 9000, 7000, 100, 0, NOW - 4000), rec("qwen-session-PLANTED########2", 9500, 9000, 100, 0, NOW - 3000)].map((r) => JSON.stringify(r, null, 2)).join("\n");
}

test("Qwen telemetry: one call per api_response, turns by prompt_id, thoughts inside output; Gemini chats: user messages start turns", () => {
  const [s] = parseTelemetry(qwenTelemetry(), QW.TELEMETRY);
  assert.deepEqual(s.calls.map((c) => c.isFirstInTurn), [true, false, true]);
  assert.equal(s.calls[0].reasoning, 40);
  assert.equal(s.calls[0].output, 60);
  assert.equal(Core.resendOf(s.calls[1]).miss, 1000);
  const dir = tmpdir("qwen");
  const f = path.join(dir, "telemetry.log");
  fs.writeFileSync(f, qwenTelemetry());
  const r = toolReport("qwen", { site: SITE, dirs: { qwen: path.join(dir, "nohome") }, telemetry: { qwen: f } });
  assert.equal(r.body.overall.turns, 2);
  assert.equal(r.body.overall.misses.tokens, 1000);
  const g = GM.parseChat({ sessionId: "g-PLANTED", projectHash: "h", messages: [{ id: "m1", type: "user", content: SECRET_PROMPT, timestamp: iso(NOW - 3000) }, { id: "m2", type: "gemini", model: "gemini-4-neon", content: SECRET_REPLY, timestamp: iso(NOW - 2000), tokens: { input: 5000, output: 10, cached: 0, thoughts: 5, tool: 0, total: 5015 } }, { id: "m3", type: "gemini", model: "gemini-4-neon", content: "", timestamp: iso(NOW - 1000), tokens: { input: 6000, output: 10, cached: 4000, thoughts: 0, tool: 0, total: 6010 } }] });
  assert.deepEqual(g.calls.map((c) => c.isFirstInTurn), [true, false]);
  assert.equal(Core.resendOf(g.calls[1]).miss, 1000);
  assert.equal(GM.projectHash("/x").length, 64);
});

// ---------------------------------------------------------------------------------------------
// exclusion, low sample, link length
// ---------------------------------------------------------------------------------------------

test("kit runs left out: Claude Code arm folders in the temp folder, kit test temp roots, run roots passed in", () => {
  const arm = path.join(os.tmpdir(), "quota-probe-AbC123", "read");
  assert.equal(isKitTempPath(arm), true);
  assert.equal(isKitTempPath(path.join(os.tmpdir(), "harness-test-12345-xYz", "w")), true);
  assert.equal(isKitTempPath(USER_CWD), false);
  const dir = tmpdir("cc-excl");
  const runRoot = "/home/someone/.cache/other-quota-runs/plus-A1";
  writeProjects(dir, {
    [`a/${SID}.jsonl`]: ccTranscript({ turns: CC_TURNS }),
    "b/11111111-1111-4111-8111-111111111111.jsonl": ccTranscript({ sid: "11111111-1111-4111-8111-111111111111", cwd: arm, turns: CC_TURNS }),
    "c/22222222-2222-4222-8222-222222222222.jsonl": ccTranscript({ sid: "22222222-2222-4222-8222-222222222222", cwd: path.join(runRoot, "r1"), turns: CC_TURNS }),
  });
  const r = toolReport("claude-code", { site: SITE, dirs: { claudeCode: dir }, extraRoots: [runRoot] });
  assert.deepEqual(r.body.scanned, { files: 3, sessionsInPeriod: 3, kitSessionsExcluded: 2, sessionsWithoutTurnIds: 0, sessionsCounted: 1 });
  assert.equal(r.body.overall.calls, 5);
});

test("low sample: below 100 turns with follow-up calls → low_sample flag and the line, no link; at 100 → the link", () => {
  assert.equal(Core.MIN_FOLLOW_UP_TURNS, 100);
  const sessionOf = (n) => ({
    file: "f",
    sessionId: "s",
    cwd: USER_CWD,
    hasTurns: true,
    calls: Core.markTurns(Array.from({ length: n }, (_, i) => [Core.callOf({ turnId: `t${i}`, uncached: 5, cachedRead: 0, cacheWrite: 10000, model: "claude-opus-5-5", ts: NOW, ord: 2 * i }), Core.callOf({ turnId: `t${i}`, uncached: 5, cachedRead: 9000, cacheWrite: 2000, model: "claude-opus-5-5", ts: NOW, ord: 2 * i + 1 })]).flat()),
  });
  const low = Core.scan({ tool: "claude-code", sessions: [sessionOf(99)], priceOf: PRICER });
  assert.deepEqual(low.sample, { turnsWithFollowUps: 99, minimum: 100, enough: false });
  assert.deepEqual(low.flags, ["low_sample"]);
  assert.match(Rep.lowSampleLine(low), /^low sample: 99 turns with follow-up calls, 100 needed; use Claude Code for more agentic work, or pass a larger --days/);
  const out = [];
  assert.equal(Rep.printSend(low, { log: (l) => out.push(l) }), null);
  assert.ok(!out.join("\n").includes("issues/new"));
  const ok = Core.scan({ tool: "claude-code", sessions: [sessionOf(100)], priceOf: PRICER });
  assert.deepEqual(ok.flags, []);
  const url = Rep.printSend(ok, { log: () => {} });
  assert.match(url, /template=cache-miss-share\.yml/);
  assert.equal(new URL(url).searchParams.get("tool"), "claude-code");
});

test("issue link: under 7,000 characters; weeks dropped first, then other groups, then detail; attach when nothing fits", () => {
  const sessions = [];
  for (let m = 0; m < 12; m++)
    for (let w = 0; w < 52; w++) {
      const ts = Date.UTC(2026, 0, 5 + 7 * w);
      sessions.push({ file: `f${m}-${w}`, sessionId: `s${m}-${w}`, cwd: USER_CWD, hasTurns: true, calls: Core.markTurns([Core.callOf({ turnId: "t", uncached: 5, cacheWrite: 100, model: `claude-model-${m}`, provider: `p${m % 3}`, ts, ord: 1 }), Core.callOf({ turnId: "t", uncached: 5, cachedRead: 100, cacheWrite: 10, model: `claude-model-${m}`, provider: `p${m % 3}`, ts, ord: 2 })]) });
    }
  const body = Core.scan({ tool: "pi", sessions, priceOf: () => ({ input: 1, cached: 0.1, output: 5, write5m: 1.25, write1h: 2 }), groups: [["byProvider", (c) => c.provider], ["byModel", (c) => c.model]] });
  const u = Rep.missesIssueUrl(body);
  assert.ok(u.url.length <= URL_LIMIT, `${u.url.length}`);
  assert.equal(u.attach, false);
  assert.ok(u.trimmed && u.trimmed.startsWith("byWeek"), u.trimmed);
  const huge = { ...body, byModel: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`m${i}`, body.overall])) };
  const h = Rep.missesIssueUrl(huge);
  assert.equal(h.attach, true);
  assert.ok(h.url.length <= URL_LIMIT && !h.url.includes("report="));
});

// ---------------------------------------------------------------------------------------------
// the commands: no prompts, paths, ids or emails in the output
// ---------------------------------------------------------------------------------------------

const PLANTED = [SECRET_PROMPT, "sk-ant-api03", "PLANTEDSECRET", "PLANTED", "someone@example.com", "example.com", SID, "5f0c0000", "prompt-PLANTED", "msg_", "req_", "toolu_", USER_CWD, "secret-project", "ghp_", "resp_", "pi-session", "sess-user", "qwen-session"];

function fixtureHome() {
  const dir = tmpdir("cli");
  const claude = path.join(dir, "claude-projects");
  const turns = Array.from({ length: 60 }, (_, i) => ({ promptId: `prompt-PLANTED-${i}`, calls: [{ input: 3, read: 0, write: 20000, w1h: 20000 }, { input: 2, read: 15000, write: 5500, w1h: 5500 }] }));
  writeProjects(claude, { [`-home-someone-secret-project/${SID}.jsonl`]: ccTranscript({ turns }) });
  const pi = path.join(dir, "pi-sessions");
  fs.mkdirSync(path.join(pi, "--home-someone-secret-project--"), { recursive: true });
  fs.writeFileSync(path.join(pi, "--home-someone-secret-project--", "s.jsonl"), piSession());
  const kimi = path.join(dir, "kimi-home");
  fs.mkdirSync(path.join(kimi, "sessions", "ws-PLANTED", "sess-user-PLANTED", "agents", "main"), { recursive: true });
  fs.writeFileSync(path.join(kimi, "sessions", "ws-PLANTED", "sess-user-PLANTED", "agents", "main", "wire.jsonl"), kimiWire());
  const qwenTele = path.join(dir, "qwen-telemetry.log");
  fs.writeFileSync(qwenTele, qwenTelemetry());
  return { dir, claude, pi, kimi, qwenTele };
}

const childEnv = (extra = {}) => {
  const env = { ...process.env, ...extra };
  for (const k of ["QWEN_TELEMETRY_OUTFILE", "GEMINI_TELEMETRY_OUTFILE", "KIMI_CODE_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) if (!(k in extra)) delete env[k];
  return env;
};

test("node kits/misses.mjs --tool all: a report per available tool, the rest skipped with the reason; no prompts, paths, ids or emails in the file or the output", () => {
  const h = fixtureHome();
  const out = path.join(h.dir, "out", "misses-all.json");
  const r = spawnSync(process.execPath, [ENTRY, "--tool", "all", "--days", "30", "--out", out, "--codex-sessions", path.join(h.dir, "no-codex"), "--claude-projects", h.claude, "--pi-sessions", h.pi, "--kimi-home", h.kimi, "--qwen-home", path.join(h.dir, "no-qwen"), "--qwen-telemetry", h.qwenTele, "--gemini-home", path.join(h.dir, "no-gemini")], { encoding: "utf8", env: childEnv(), timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(out, "utf8");
  const all = JSON.parse(text);
  assert.equal(all.schema, "kit-misses.all/1");
  // offline under test: priced at the repo copy, recorded in the file and the reports, named on stderr
  const repo = JSON.parse(fs.readFileSync(path.join(KITS, "..", "public", "data", "combined.json"), "utf8"));
  assert.deepEqual(all.siteData, { source: "repo", generatedAt: repo.generatedAt });
  assert.deepEqual(all.tools["claude-code"].siteData, all.siteData);
  assert.match(r.stderr, /^site data: offline \(AIPV_SITE_OFFLINE\), using .*combined\.json from \d{4}-\d\d-\d\d \d\d:\d\d UTC$/m);
  assert.deepEqual(Object.keys(all.tools).sort(), ["claude-code", "kimi", "pi", "qwen"]);
  assert.deepEqual(Object.keys(all.skipped).sort(), ["antigravity", "codex", "gemini"]);
  const cc = all.tools["claude-code"];
  assert.equal(cc.schema, "kit-misses/1");
  assert.equal(cc.overall.turns, 60);
  assert.equal(cc.overall.rewrites.tokens, 60 * 5003);
  assert.deepEqual(cc.flags, ["low_sample"]);
  assert.match(r.stdout, /low sample: 60 turns with follow-up calls, 100 needed; use Claude Code for more agentic work/);
  assert.match(r.stdout, /misses · antigravity · skipped: Antigravity CLI keeps no per-call token usage on disk/);
  assert.doesNotMatch(r.stdout, /issues\/new/);
  for (const bad of [...PLANTED, h.dir, os.homedir()]) {
    assert.ok(!text.includes(bad), `report contains ${bad}`);
    if (bad !== h.dir && bad !== os.homedir()) assert.ok(!r.stdout.includes(bad), `output contains ${bad}`);
  }
});

test("quota-probe.mjs misses and harness-quota.mjs misses: the kit's results folder, the link at 100+ turns, unsupported harnesses skipped", () => {
  const h = fixtureHome();
  const many = Array.from({ length: 120 }, (_, i) => ({ promptId: `prompt-PLANTED-${i}`, calls: [{ input: 3, read: 0, write: 20000 }, { input: 2, read: 20000, write: 300 }] }));
  writeProjects(h.claude, { [`-home-someone-secret-project/${SID}.jsonl`]: ccTranscript({ turns: many }) });
  const scratch = path.join(h.dir, "cc-scratch");
  const r = spawnSync(process.execPath, [PROBE, "misses", "--projects-dir", h.claude], { encoding: "utf8", env: childEnv({ CLAUDE_CODE_KIT_SCRATCH: scratch }), timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(path.join(scratch, "results")).filter((f) => /^misses-claude-code-\d{4}-\d{2}-\d{2}\.json$/.test(f));
  assert.equal(files.length, 1);
  const text = fs.readFileSync(path.join(scratch, "results", files[0]), "utf8");
  assert.equal(JSON.parse(text).kit, "claude-code");
  assert.match(r.stdout, /Send the report: open this link and press Create\.\nhttps:\/\/github\.com\/melo-foundation\/ai-plan-value\/issues\/new\?template=cache-miss-share\.yml/);
  const link = r.stdout.split("\n").find((l) => l.startsWith("https://"));
  assert.ok(link.length <= URL_LIMIT);
  for (const bad of PLANTED) assert.ok(!text.includes(bad) && !link.includes(encodeURIComponent(bad)) && !link.includes(bad), `contains ${bad}`);
  const hs = path.join(h.dir, "harness-scratch");
  const k = spawnSync(process.execPath, [HARNESS, "misses", "--harness", "kimi", "--kimi-home", h.kimi], { encoding: "utf8", env: childEnv({ HARNESS_QUOTA_SCRATCH: hs }), timeout: 60000 });
  assert.equal(k.status, 0, k.stderr);
  assert.ok(fs.readdirSync(path.join(hs, "results")).some((f) => /^misses-kimi-\d{4}-\d{2}-\d{2}\.json$/.test(f)));
  assert.match(k.stdout, /low sample: 2 turns with follow-up calls, 100 needed; use Kimi Code/);
  const a = spawnSync(process.execPath, [HARNESS, "misses", "--harness", "antigravity"], { encoding: "utf8", env: childEnv({ HARNESS_QUOTA_SCRATCH: hs }), timeout: 60000 });
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /misses · antigravity · skipped: Antigravity CLI keeps no per-call token usage on disk/);
});
