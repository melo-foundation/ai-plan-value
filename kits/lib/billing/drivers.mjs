/**
 * Billing check drivers: run one task and return its calls in the misses parsers' shape.
 *
 *   api          direct HTTP calls to the vendor's OpenAI- or Anthropic-style endpoint
 *                (usage read from each response, as the api-plan kit reads it)
 *   claude-code  `claude -p` turns, resumed, with ANTHROPIC_API_KEY in a temporary
 *                CLAUDE_CONFIG_DIR and HOME; calls from its transcripts (misses claude-code parser);
 *                the init event's apiKeySource must be ANTHROPIC_API_KEY
 *   gemini       `gemini -p` turns with GEMINI_API_KEY in a temporary HOME; calls from its
 *                telemetry outfile (misses telemetry parser)
 *   qwen         `qwen -p` turns with OPENAI_API_KEY / OPENAI_BASE_URL in a temporary HOME;
 *                calls from its telemetry outfile
 *
 * The user's own tool config is never read or written: every tool child gets HOME (and
 * USERPROFILE) and the tool's config folder inside the check's temporary folder, and an
 * environment without the other auth variables. Keys go to the child in its environment only.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { callOf, markTurns } from "../misses/core.mjs";
import * as CC from "../misses/sources/claude-code.mjs";
import { parseTelemetry } from "../misses/sources/telemetry.mjs";
import { TELEMETRY as GEMINI_TEL } from "../misses/sources/gemini.mjs";
import { TELEMETRY as QWEN_TEL } from "../misses/sources/qwen.mjs";
import { MAX_TOKENS, directTask, toolTask } from "./tasks.mjs";
import { classify, errorFromText } from "./errors.mjs";

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Environment variables that pick another login or endpoint; dropped from every tool child. */
export const AUTH_VARS = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_ADMIN_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY", "OPENAI_ADMIN_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "CODEX_API_KEY", "CODEX_HOME",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA", "GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_CLI_HOME",
  "DASHSCOPE_API_KEY", "BAILIAN_API_KEY", "BAILIAN_TOKEN_PLAN_API_KEY", "QWEN_HOME",
];

/** A child environment: the parent's minus AUTH_VARS and every key env var of the registry, plus `add`. */
export function childEnv(home, add = {}, drop = []) {
  const env = { ...process.env };
  for (const k of [...AUTH_VARS, ...drop]) delete env[k];
  return { ...env, HOME: home, USERPROFILE: home, ...add };
}

// ---------------------------------------------------------------------------------------------
// api driver
// ---------------------------------------------------------------------------------------------

/** Normalized call from a response body, the misses core shape; billedUsd from the vendor's per-response cost field, if any. */
export function callFromBody(style, body, { model, turnId, ord, responseCost = null }) {
  const u = body?.usage;
  if (!u || typeof u !== "object") return null;
  let c;
  if (style === "anthropic") {
    const write = n(u.cache_creation_input_tokens);
    const w1h = u.cache_creation ? n(u.cache_creation.ephemeral_1h_input_tokens) : 0;
    c = { uncached: n(u.input_tokens), cachedRead: n(u.cache_read_input_tokens), cacheWrite: write, write1h: w1h, output: n(u.output_tokens), reasoning: 0 };
  } else {
    const prompt = n(u.prompt_tokens);
    const cached = Math.min(prompt, n(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens));
    // OpenAI prompt_tokens_details.cache_write_tokens: Chat Completions writes are 30 m only (ttl "30m";
    // https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
    const write = Math.min(prompt - cached, n(u.prompt_tokens_details?.cache_write_tokens));
    const completion = n(u.completion_tokens);
    const reasoning = Math.min(completion, n(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens));
    c = { uncached: prompt - cached - write, cachedRead: cached, cacheWrite: write, write1h: 0, output: completion - reasoning, reasoning };
  }
  const call = callOf({ tool: "api", provider: null, model: body.model || model, turnId, ts: Date.now(), ord, ...c });
  call.model = model; // the requested id: the price key (responses may name a dated snapshot)
  if (responseCost) {
    const usd = responseCost(body);
    if (Number.isFinite(usd)) call.billedUsd = usd;
  }
  return call;
}

/** The request of one direct call. */
export function directRequest(v, { baseUrl, key, model, system, messages, maxTokens = MAX_TOKENS }) {
  if (v.style === "anthropic") {
    const sys = [{ type: "text", text: system, cache_control: { type: "ephemeral", ttl: "1h" } }];
    const msgs = messages.map((m, i) => (i === messages.length - 1 && m.role === "user" ? { role: "user", content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral", ttl: "5m" } }] } : m));
    return { url: `${baseUrl}/v1/messages`, headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }, body: { model, max_tokens: maxTokens, system: sys, messages: msgs } };
  }
  const tokField = v.maxTokensField || "max_tokens";
  return {
    url: `${baseUrl}/chat/completions`,
    headers: { "content-type": "application/json", ...(v.authHeaders ? v.authHeaders(key) : { authorization: `Bearer ${key}` }), ...(v.requestHeaders || {}) },
    body: { model, [tokField]: maxTokens, stream: false, messages: [{ role: "system", content: system }, ...messages], ...(v.requestExtra || {}) },
  };
}

async function postJson(url, headers, body, { fetchImpl = fetch, timeoutMs = 300000 } = {}) {
  try {
    const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const ra = Number(res.headers.get("retry-after"));
    return { status: res.status, json, retryAfterS: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) : null };
  } catch (err) {
    return { status: null, json: null, error: err?.cause?.code || err?.name || "network" };
  }
}

/** An HTTP 200 body that still carries an error (MiniMax base_resp, an error object): true. */
const bodyError = (j) => !!(j && ((j.base_resp && Number(j.base_resp.status_code)) || (j.error && !j.choices && !j.content)));

const replyText = (style, body) => (style === "anthropic" ? (body?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("") : body?.choices?.[0]?.message?.content ?? "");

/**
 * One direct task: TURNS calls in one conversation. Returns { calls, errors, stop?, fail? }:
 * stop "http_error" with fail { status, json, error } when a call failed (errors.mjs classify
 * reads it), "no_usage" when a 200 response carried no usage field. Retries: a 429 once after
 * Retry-After or rateMs; 5xx and network errors after each of retryMs.
 */
export async function runApiTask(v, { baseUrl, key, model, seed, ord0 = 0, fetchImpl = fetch, retryMs = [5000, 20000, 60000], rateMs = 10000, onRetry = () => {} }) {
  const t = directTask(seed);
  const messages = [];
  const calls = [];
  let errors = 0;
  for (let i = 0; i < t.turns.length; i++) {
    messages.push({ role: "user", content: t.turns[i] });
    const req = directRequest(v, { baseUrl, key, model, system: t.system, messages });
    let r;
    let rated = 0;
    let other = 0;
    for (;;) {
      r = await postJson(req.url, req.headers, req.body, { fetchImpl });
      if (r.status === 200 && r.json && !bodyError(r.json)) break;
      if (r.status === 429 && rated < 1 && classify(v.id, r).kind === "rate") {
        rated++;
        const wait = r.retryAfterS != null && rateMs >= 1000 ? r.retryAfterS * 1000 : rateMs;
        onRetry({ status: 429, waitMs: wait });
        await sleep(wait);
        continue;
      }
      if ((r.status == null || r.status >= 500) && other < retryMs.length) {
        await sleep(retryMs[other++]);
        continue;
      }
      break;
    }
    if (!(r.status === 200 && r.json && !bodyError(r.json))) {
      markTurns(calls);
      return { calls, errors: errors + 1, stop: "http_error", fail: { status: r.status, json: r.json, error: r.error ?? null } };
    }
    const c = callFromBody(v.style, r.json, { model, turnId: `t${seed}`, ord: ord0 + i, responseCost: v.responseCost });
    if (!c) {
      markTurns(calls);
      return { calls, errors: errors + 1, stop: "no_usage" };
    }
    calls.push(c);
    messages.push({ role: "assistant", content: replyText(v.style, r.json) || "ok" });
  }
  markTurns(calls);
  return { calls, errors };
}

// ---------------------------------------------------------------------------------------------
// tool drivers
// ---------------------------------------------------------------------------------------------

/** Runs a tool child to its end: { code, signal, stdout, stderr }; the child is the check's own. */
export function runChild(bin, args, { cwd, env, timeoutMs = 10 * 60000, input = null }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs); // own child only
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr, error: err.code || "spawn" });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Events of a stream-json stdout (one JSON object a line); other lines are skipped. */
export function jsonLines(text) {
  const out = [];
  for (const l of String(text).split("\n")) {
    const s = l.trim();
    if (!s.startsWith("{")) continue;
    try {
      out.push(JSON.parse(s));
    } catch {}
  }
  return out;
}

function writeFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
}

export const TOOL_DRIVERS = {
  "claude-code": {
    id: "claude-code",
    name: "Claude Code",
    logName: "its transcripts",
    bin: "claude",
    keyEnv: "ANTHROPIC_API_KEY",
    /** Temp config: HOME/.claude.json lives under the temp home; transcripts under CLAUDE_CONFIG_DIR/projects. */
    setup(base) {
      const home = path.join(base, "home");
      const config = path.join(base, "claude");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(config, { recursive: true });
      return { home, config };
    },
    env(ctx, key) {
      return childEnv(ctx.home, { CLAUDE_CONFIG_DIR: ctx.config, ANTHROPIC_API_KEY: key, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" }, ctx.dropVars);
    },
    args({ prompt, model, session, budgetUsd }) {
      const a = ["-p", prompt, "--model", model, "--output-format", "stream-json", "--verbose", "--allowedTools", "Read", "--max-budget-usd", budgetUsd.toFixed(2)];
      return session ? [...a, "--resume", session] : a;
    },
    /** { session, apiKeySource, toolUsd } from the turn's stdout. */
    readTurn(stdout) {
      const ev = jsonLines(stdout);
      const init = ev.find((e) => e.type === "system" && e.subtype === "init");
      const res = ev.filter((e) => e.type === "result").pop();
      return { session: res?.session_id ?? init?.session_id ?? null, apiKeySource: init?.apiKeySource ?? null, toolUsd: Number.isFinite(res?.total_cost_usd) ? res.total_cost_usd : null, isError: res?.is_error === true };
    },
    authOk: (t) => t.apiKeySource === "ANTHROPIC_API_KEY",
    calls(ctx) {
      return CC.listTranscripts(path.join(ctx.config, "projects")).flatMap((f) => CC.parseTranscript(f)).flatMap((s) => s.calls);
    },
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    logName: "its telemetry log",
    bin: "gemini",
    keyEnv: "GEMINI_API_KEY",
    setup(base) {
      const home = path.join(base, "home");
      fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
      // API key login in the temp home only (settings.json security.auth.selectedType)
      fs.writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }, null, 2));
      return { home, telemetry: path.join(base, "gemini-telemetry.log") };
    },
    env(ctx, key) {
      return childEnv(ctx.home, { GEMINI_API_KEY: key, GEMINI_TELEMETRY_ENABLED: "true", GEMINI_TELEMETRY_TARGET: "local", GEMINI_TELEMETRY_OUTFILE: ctx.telemetry, GEMINI_TELEMETRY_LOG_PROMPTS: "false", NO_BROWSER: "true" }, ctx.dropVars);
    },
    args: ({ prompt, model }) => ["-p", prompt, "-m", model, "--output-format", "json"],
    readTurn: (stdout) => {
      const j = jsonLines(stdout).pop() || {};
      return { session: null, authType: j.authType ?? null, toolUsd: null, isError: !!j.error };
    },
    authOk: () => true,
    calls(ctx) {
      if (!fs.existsSync(ctx.telemetry)) return [];
      return parseTelemetry(fs.readFileSync(ctx.telemetry, "utf8"), { ...GEMINI_TEL, file: ctx.telemetry }).flatMap((s) => s.calls);
    },
  },
  qwen: {
    id: "qwen",
    name: "Qwen Code",
    logName: "its telemetry log",
    bin: "qwen",
    keyEnv: "DASHSCOPE_API_KEY",
    setup(base) {
      const home = path.join(base, "home");
      fs.mkdirSync(path.join(home, ".qwen"), { recursive: true });
      fs.writeFileSync(path.join(home, ".qwen", "settings.json"), JSON.stringify({ security: { auth: { selectedType: "openai" } } }, null, 2));
      return { home, telemetry: path.join(base, "qwen-telemetry.log") };
    },
    env(ctx, key) {
      return childEnv(ctx.home, { OPENAI_API_KEY: key, OPENAI_BASE_URL: ctx.baseUrl, OPENAI_MODEL: ctx.model, QWEN_TELEMETRY_ENABLED: "true", QWEN_TELEMETRY_OUTFILE: ctx.telemetry, QWEN_TELEMETRY_LOG_PROMPTS: "false" }, ctx.dropVars);
    },
    args: ({ prompt, model }) => ["-p", prompt, "-m", model, "-o", "json"],
    readTurn: () => ({ session: null, toolUsd: null }),
    authOk: () => true,
    calls(ctx) {
      if (!fs.existsSync(ctx.telemetry)) return [];
      return parseTelemetry(fs.readFileSync(ctx.telemetry, "utf8"), { ...QWEN_TEL, file: ctx.telemetry }).flatMap((s) => s.calls);
    },
  },
};

/**
 * One tool task: its TOOL_TURNS prompts, each a child run (Claude Code: resumed). Returns
 * { turns: [{ code, toolUsd }], stop? }: stop "not_api_key" when the tool did not use the key,
 * "tool_missing" when the binary is not found, "budget" when the budget ran out before a turn,
 * "tool_error" with exit and fail { status, json } (or null) when a turn failed.
 * calls are read by the caller from the tool's logs (driver.calls).
 */
export async function runToolTask(d, ctx, { bin, key, model, seed, budgetLeft, log = () => {} }) {
  const t = toolTask(seed);
  const dir = path.join(ctx.base, `task-${seed}`);
  writeFiles(dir, t.files);
  let session = null;
  const turns = [];
  for (const prompt of t.turns) {
    const left = budgetLeft();
    if (!(left > 0.01)) return { turns, stop: "budget" };
    const r = await runChild(bin, d.args({ prompt, model, session, budgetUsd: left }), { cwd: dir, env: d.env(ctx, key), timeoutMs: ctx.timeoutMs });
    if (r.error === "ENOENT") return { turns, stop: "tool_missing" };
    const tr = d.readTurn(r.stdout);
    turns.push({ code: r.code, toolUsd: tr.toolUsd });
    if (!d.authOk(tr)) return { turns, stop: "not_api_key", apiKeySource: tr.apiKeySource ?? null };
    if (r.code !== 0 || tr.isError) {
      log(`  turn exit ${r.code ?? r.signal}`);
      // the vendor's error as the tool printed it: classified, never printed
      const e = errorFromText(`${r.stdout}\n${r.stderr}`);
      return { turns, stop: "tool_error", exit: r.code ?? r.signal ?? null, fail: e ? { status: e.status, json: e.json, error: null } : null };
    }
    session = tr.session || session;
  }
  return { turns };
}
