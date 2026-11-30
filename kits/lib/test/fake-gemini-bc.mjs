#!/usr/bin/env node
/**
 * Fake `gemini` (and `qwen`) for the billing-check tests: `--version` prints a version; a `-p`
 * turn appends one api_response telemetry record per call (two calls) to
 * $GEMINI_TELEMETRY_OUTFILE or $QWEN_TELEMETRY_OUTFILE and prints a JSON result.
 * FAKE_BC_LOG: one JSON line per turn with HOME, whether the key was set, the selected auth.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  console.log("0.73.0");
  process.exit(0);
}
const opt = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : null;
};
const qwen = !!process.env.QWEN_TELEMETRY_OUTFILE;
const out = qwen ? process.env.QWEN_TELEMETRY_OUTFILE : process.env.GEMINI_TELEMETRY_OUTFILE;
const model = opt("-m");
const settings = path.join(process.env.HOME, qwen ? ".qwen" : ".gemini", "settings.json");
if (process.env.FAKE_BC_LOG) fs.appendFileSync(process.env.FAKE_BC_LOG, JSON.stringify({ home: process.env.HOME, key: !!(qwen ? process.env.OPENAI_API_KEY : process.env.GEMINI_API_KEY), baseUrl: process.env.OPENAI_BASE_URL ?? null, auth: fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, "utf8")).security?.auth?.selectedType : null }) + "\n");
// FAKE_GEMINI_ERROR=model: the turn fails with Gemini's 404 NOT_FOUND on the model, as the CLI prints it
if (process.env.FAKE_GEMINI_ERROR === "model") {
  console.error(`[API Error: {"error":{"code":404,"message":"models/${model} is not found for API version v1beta, or is not supported for generateContent.","status":"NOT_FOUND"}}]`);
  process.exit(1);
}
const sid = randomUUID();
const pid = randomUUID();
const ev = qwen ? "qwen-code.api_response" : "gemini_cli.api_response";
for (let i = 0; i < 2; i++) {
  const rec = { attributes: { "event.name": ev, "event.timestamp": new Date().toISOString(), "session.id": sid, prompt_id: pid, model, input_token_count: 12000, cached_content_token_count: i === 0 ? 0 : 11000, output_token_count: 40, thoughts_token_count: 20 } };
  fs.appendFileSync(out, JSON.stringify(rec, null, 2) + "\n");
}
console.log(JSON.stringify({ response: "42", stats: {} }));
