#!/usr/bin/env node
/**
 * Fake `claude` for the billing-check tests. `--version` prints a version. A `-p` turn appends a
 * transcript under $CLAUDE_CONFIG_DIR/projects (two calls: the first writes the cache on a
 * session's first turn, later calls read it), POSTs the same usage to $FAKE_VENDOR_URL/record,
 * and prints stream-json (init with apiKeySource, result with session_id and total_cost_usd).
 * FAKE_BC_LOG: one JSON line per turn with HOME, CLAUDE_CONFIG_DIR, whether a key was set, args.
 * FAKE_CLAUDE_KEY_SOURCE: the apiKeySource to print (default ANTHROPIC_API_KEY).
 * FAKE_CLAUDE_UNLOGGED=1: also bills a claude-haiku-5-5 call that no transcript holds.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  console.log("2.9.0 (Claude Code)");
  process.exit(0);
}
const opt = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : null;
};
const prompt = opt("-p");
const model = opt("--model");
const resume = opt("--resume");
const session = resume || randomUUID();
if (process.env.FAKE_BC_LOG) fs.appendFileSync(process.env.FAKE_BC_LOG, JSON.stringify({ home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR, key: !!process.env.ANTHROPIC_API_KEY, otherAuth: !!(process.env.ANTHROPIC_AUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_ADMIN_KEY), budget: opt("--max-budget-usd"), args: argv.filter((a) => a !== prompt) }) + "\n");
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "-work");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${session}.jsonl`);
const firstTurn = !fs.existsSync(file);
const promptId = randomUUID();
const lines = [JSON.stringify({ type: "user", sessionId: session, promptId, message: { role: "user", content: prompt }, timestamp: new Date().toISOString() })];
const calls = [];
for (let i = 0; i < 2; i++) {
  const write = firstTurn && i === 0;
  const t = write ? { uncached: 50, cacheRead: 0, write5m: 15000, write1h: 5000, out: 30 } : { uncached: 20, cacheRead: 20000, write5m: 500, write1h: 0, out: 30 };
  calls.push(t);
  const usage = { input_tokens: t.uncached, cache_read_input_tokens: t.cacheRead, cache_creation_input_tokens: t.write5m + t.write1h, cache_creation: { ephemeral_5m_input_tokens: t.write5m, ephemeral_1h_input_tokens: t.write1h }, output_tokens: t.out };
  lines.push(JSON.stringify({ type: "assistant", sessionId: session, timestamp: new Date().toISOString(), message: { id: randomUUID(), model, usage, content: [{ type: "text", text: "42" }] } }));
  if (i === 0) lines.push(JSON.stringify({ type: "user", sessionId: session, promptId, message: { role: "user", content: [{ type: "tool_result", content: "x" }] }, toolUseResult: {} }));
}
fs.appendFileSync(file, lines.join("\n") + "\n");
const rec = (m, t) => fetch(`${process.env.FAKE_VENDOR_URL}/record`, { method: "POST", body: JSON.stringify({ model: m, t }) });
for (const t of calls) await rec(model, t);
if (process.env.FAKE_CLAUDE_UNLOGGED === "1") await rec("claude-haiku-5-5", { uncached: 300, out: 20 });
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: session, apiKeySource: process.env.FAKE_CLAUDE_KEY_SOURCE || "ANTHROPIC_API_KEY", model }));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: session, total_cost_usd: 0.05, result: "42" }));
