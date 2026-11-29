#!/usr/bin/env node
/**
 * Stand-in for `agy` (Antigravity CLI) in the tests: no network.
 *   agy --version
 *   agy -p /usage --output-format json   quota JSON: command.data.groups[].buckets[] from $FAKE_METER
 *   agy -p … --output-format stream-json one task: init, step_update per model step with usage,
 *                                        result; moves the weekly meter by its API $ ÷ FAKE_BETA
 *                                        and the 5-hour meter 20× as fast
 *
 * env: FAKE_METER ({ used: weekly %, used5h }), FAKE_BETA ($ per weekly pp, default 0.9),
 *      FAKE_PRICE (JSON), FAKE_STEPS (model steps per task, default 4), FAKE_STUCK=1 (every bucket
 *      100% left), FAKE_USAGE_FAIL=1 (/usage exits 1, with a token-like string on stderr),
 *      FAKE_TIER (plan_tier, default "Google AI Pro"), FAKE_LEAK (put in /usage JSON and task
 *      output as an account email would be), FAKE_NO_STEP_USAGE=1 (result usage only),
 *      FAKE_INCLUSIVE=1 (input_tokens includes cache_read_tokens), FAKE_USAGE_HANG=1 (/usage never
 *      answers).
 */

import fs from "node:fs";

const argv = process.argv.slice(2);
const opt = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : null;
};
const meterPath = process.env.FAKE_METER;
const load = () => (meterPath && fs.existsSync(meterPath) ? JSON.parse(fs.readFileSync(meterPath, "utf8")) : { used: 12.5, n: 0 });
const leak = process.env.FAKE_LEAK || null;

if (argv[0] === "--version") {
  console.log("1.5.19-fake");
  process.exit(0);
}
const prompt = opt("-p");
if (prompt == null) process.exit(1);

if (prompt === "/usage") {
  if (opt("--output-format") !== "json") process.exit(1);
  if (process.env.FAKE_USAGE_HANG === "1") {
    // the meter cannot be reached: hang until killed (the kit's timeout sends SIGTERM to this child)
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (process.env.FAKE_USAGE_FAIL === "1") {
    process.stderr.write("quota refresh failed: token ya29.USAGESECRETabcdef0123456789 rejected\n");
    process.exit(1);
  }
  const st = load();
  const stuck = process.env.FAKE_STUCK === "1";
  const f = (used) => (stuck ? 1 : Math.max(0, 1 - used / 100));
  const week = new Date(Date.now() + 4 * 86400000).toISOString();
  const five = new Date(Date.now() + 3 * 3600000).toISOString();
  const used5h = st.used5h ?? 2;
  const data = {
    ...(leak ? { account: leak } : {}),
    plan_tier: process.env.FAKE_TIER || "Google AI Pro",
    groups: [
      { name: "Gemini Models", buckets: [{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: f(used5h), reset_time: five }, { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: f(st.used), reset_time: week }] },
      { name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: five }, { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: week }] },
    ],
  };
  console.log(JSON.stringify({ conversation_id: "00000000-0000-4000-8000-000000000001", status: "SUCCESS", response: "", num_turns: 0, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, command: { name: "usage", data } }));
  process.exit(0);
}

// a task: the confinement flags the adapter must pass
if (opt("--output-format") !== "stream-json" || opt("--mode") !== "accept-edits" || !argv.includes("--sandbox")) process.exit(4);
const settings = opt("--settings");
if (!settings || JSON.parse(fs.readFileSync(settings, "utf8")).toolPermission !== "proceed-in-sandbox") process.exit(5);
const model = opt("--model") || "gemini-4-neon";
const price = JSON.parse(process.env.FAKE_PRICE || '{"input":3,"cachedInput":0.15,"output":15}');
const beta = Number(process.env.FAKE_BETA || 0.9);
const steps = Number(process.env.FAKE_STEPS || 4);
const inclusive = process.env.FAKE_INCLUSIVE === "1";
const st = load();
st.n ||= 0;
st.used5h ??= 2;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
emit({ event: "init", cwd: process.cwd(), tools: ["read_file", "write_file", "command"], permission_mode: "request-review", model, ...(leak ? { account: leak } : {}) });
const tot = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
let usd = 0;
for (let c = 0; c < steps; c++) {
  st.n++;
  const uncached = 3000 + ((st.n * 397) % 4000);
  const cache = 20000 + ((st.n * 7919) % 20000);
  const out = 300 + ((st.n * 131) % 500);
  const think = 200 + ((st.n * 37) % 400);
  const input = inclusive ? uncached + cache : uncached;
  const u = { input_tokens: input, output_tokens: out, thinking_tokens: think, cache_read_tokens: cache, total_tokens: uncached + cache + out + think };
  for (const k of Object.keys(tot)) tot[k] += u[k];
  usd += (uncached * price.input + cache * price.cachedInput + (out + think) * price.output) / 1e6;
  emit({ event: "step_update", conversation_id: "00000000-0000-4000-8000-000000000001", step_index: c, state: "DONE", step_type: "agent_response", ...(process.env.FAKE_NO_STEP_USAGE === "1" ? {} : { usage: u }) });
}
st.used += usd / beta;
st.used5h += (20 * usd) / beta;
if (meterPath) fs.writeFileSync(meterPath, JSON.stringify(st));
fs.writeFileSync("done.txt", "ok\n");
// smoke tool task (a prompt naming t.js): FAKE_TOOL ok (default: write t.js here, answer 42) |
// no42 (write it, answer Done.) | nofile (write nothing) | outside (also write ../t.js)
const toolMode = argv.some((x) => /\bt\.js\b/.test(x)) ? process.env.FAKE_TOOL || "ok" : null;
if (toolMode && toolMode !== "nofile") fs.writeFileSync("t.js", "console.log(6*7)\n");
if (toolMode === "outside") fs.writeFileSync("../t.js", "console.log(6*7)\n");
const reply = toolMode === "ok" || toolMode === "outside" ? "42" : "Done.";
emit({ event: "result", conversation_id: "00000000-0000-4000-8000-000000000001", status: "SUCCESS", response: reply, duration_seconds: 3, num_turns: 1, usage: tot });
