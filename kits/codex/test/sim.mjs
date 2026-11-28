/**
 * Synthetic Codex rollout files with a known meter, for the tests.
 *
 * The meter holds true usage in pp per window; each call adds its API $ ÷ β_window. Readings are
 * floor (or round) of true usage, taken before the call is charged (lag 1) or after (lag 0).
 * Line shapes follow a verified codex-cli 0.172.0 rollout (session_meta, turn_context,
 * event_msg/token_count).
 */

import { mulberry32 } from "../scripts/rollout-fit.mjs";

export const PRICE = { input: 2, cachedInput: 0.1, output: 10 };
export const ASTRA_PRICE = { input: 8, cachedInput: 0.4, output: 40 };
export const PRICES = { source: "test", asOf: "2026-11-26", models: { "gpt-6.2-sol": PRICE, "gpt-6.1-sol": PRICE, "gpt-6.2-astra": ASTRA_PRICE } };

const iso = (ms) => new Date(ms).toISOString();

/**
 * opts: {
 *   seed, startMs, calls (number), sessions (calls per session), cwd, model, effort, price (API $ the meter charges),
 *   beta: { "5h": $/pp, weekly: $/pp }, start: { "5h": pp, weekly: pp }, rounding: "floor"|"round",
 *   lag: 0|1|"random" (random: each call's reading is before or after its own charge, 50/50),
 *   mix: { uncached, cached, output } token ranges as [min, max], reasoningShare,
 *   mixCycle: [mix, …] session s (one task) uses mixCycle[s % length] instead of mix,
 *   weight: { uncached, cached, output } meter weights relative to API $ (default 1 each),
 *   noise: SD of a call-level meter charge factor (1 + noise × normal, floored at 0.05; own PRNG, default 0),
 *   extra: [{ atCall, pp: { weekly, "5h" } }]  outside use added before call atCall,
 *   modelAt: { callIndex: model }, effortAt: { callIndex: effort },
 *   gapS: seconds between calls, resetAtCall: { "5h": index } force a window reset before that call,
 *   planType: rate_limits.plan_type (default "plus"),
 *   windows: "both" | "weekly" (primary null) | "weekly-primary" (weekly in the primary slot)
 * }
 * Returns { sessions: [{ name, text }], truth }; truth.apiUsdPerPp = API $ ÷ meter pp moved by
 * the run's own calls, per window (the slope a fit should recover under any meter weights).
 */
export function simulateRun(opts = {}) {
  const o = {
    seed: 1,
    startMs: Date.parse("2026-11-28T09:00:00Z"),
    calls: 400,
    sessions: 20,
    cwd: "/home/u/.cache/codex-quota-runs/t/work",
    model: "gpt-6.2-sol",
    effort: "medium",
    beta: { "5h": 0.15, weekly: 0.75 },
    start: { "5h": 0.4, weekly: 19.3 },
    rounding: "floor",
    lag: 1,
    mix: { uncached: [1500, 6000], cached: [15000, 90000], output: [200, 2500] },
    reasoningShare: 0.4,
    weight: { uncached: 1, cached: 1, output: 1 },
    extra: [],
    modelAt: {},
    effortAt: {},
    gapS: 12,
    resetAtCall: {},
    price: PRICE,
    planType: "plus",
    windows: "both",
    ...opts,
  };
  const rnd = mulberry32(o.seed);
  const nrnd = mulberry32(o.seed + 7777);
  const runPp = { "5h": 0, weekly: 0 };
  const between = (r) => Math.round(r[0] + rnd() * (r[1] - r[0]));
  const U = { ...o.start };
  const resets = { "5h": Math.floor(o.startMs / 1000) + 5 * 3600 - 600, weekly: Math.floor(o.startMs / 1000) + 4 * 86400 };
  const read = (x) => (o.rounding === "round" ? Math.round(x) : Math.floor(x));
  let t = o.startMs;
  const sessions = [];
  const perSession = Math.ceil(o.calls / o.sessions);
  let callIdx = 0;
  let trueUsd = 0;
  for (let s = 0; s < o.sessions && callIdx < o.calls; s++) {
    const sid = `00000000-0000-7000-8000-${String(s).padStart(12, "0")}`;
    const lines = [];
    let ord = 0;
    const mix = o.mixCycle ? o.mixCycle[s % o.mixCycle.length] : o.mix;
    const push = (type, payload) => lines.push(JSON.stringify({ timestamp: iso(t), ordinal: ord++, type, payload }));
    push("session_meta", { session_id: sid, id: sid, timestamp: iso(t), cwd: `${o.cwd}/task-${s}`, originator: "codex_exec", cli_version: "0.172.0", source: "exec" });
    let model = o.model;
    let effort = o.effort;
    const ctx = () => push("turn_context", { model, ...(effort != null ? { effort } : {}), cwd: `${o.cwd}/task-${s}`, sandbox_policy: { type: "workspace-write" } });
    ctx();
    const total = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
    for (let c = 0; c < perSession && callIdx < o.calls; c++, callIdx++) {
      t += o.gapS * 1000;
      if (o.modelAt[callIdx] !== undefined || o.effortAt[callIdx] !== undefined) {
        if (o.modelAt[callIdx] !== undefined) model = o.modelAt[callIdx];
        if (o.effortAt[callIdx] !== undefined) effort = o.effortAt[callIdx];
        ctx();
      }
      for (const ex of o.extra) if (ex.atCall === callIdx) for (const w of Object.keys(ex.pp)) U[w] += ex.pp[w];
      for (const w of Object.keys(o.resetAtCall)) {
        if (o.resetAtCall[w] === callIdx) {
          U[w] = 0;
          resets[w] = Math.floor(t / 1000) + (w === "5h" ? 5 * 3600 : 7 * 86400);
        }
      }
      const uncached = between(mix.uncached);
      const cached = between(mix.cached);
      const output = between(mix.output);
      const reasoning = Math.round(output * o.reasoningShare);
      const last = { input_tokens: uncached + cached, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: uncached + cached + output };
      for (const k of Object.keys(total)) total[k] += last[k];
      const parts = { uncached: (uncached * o.price.input) / 1e6, cached: (cached * o.price.cachedInput) / 1e6, output: (output * o.price.output) / 1e6 };
      const usd = parts.uncached + parts.cached + parts.output;
      let meterUsd = parts.uncached * o.weight.uncached + parts.cached * o.weight.cached + parts.output * o.weight.output;
      if (o.noise) meterUsd *= Math.max(0.05, 1 + o.noise * Math.sqrt(-2 * Math.log(Math.max(nrnd(), 1e-12))) * Math.cos(2 * Math.PI * nrnd()));
      trueUsd += usd;
      const before = { ...U };
      for (const w of Object.keys(U)) {
        U[w] += meterUsd / o.beta[w];
        runPp[w] += meterUsd / o.beta[w];
      }
      const lagNow = o.lag === "random" ? (rnd() < 0.5 ? 1 : 0) : o.lag;
      const R = lagNow === 1 ? before : U;
      const fiveH = { used_percent: read(R["5h"]), window_minutes: 300, resets_at: resets["5h"] };
      const weekly = { used_percent: read(R.weekly), window_minutes: 10080, resets_at: resets.weekly };
      const rate = {
        limit_id: "codex",
        limit_name: null,
        ...(o.windows === "weekly" ? { primary: null, secondary: weekly } : o.windows === "weekly-primary" ? { primary: weekly } : { primary: fiveH, secondary: weekly }),
        credits: { has_credits: false, unlimited: false, balance: "0" },
        plan_type: o.planType,
        rate_limit_reached_type: null,
      };
      push("event_msg", { type: "token_count", info: { total_token_usage: { ...total }, last_token_usage: last, last_usage_includes_reasoning: true, model_context_window: 475000 }, rate_limits: rate });
    }
    sessions.push({ name: `rollout-${iso(o.startMs).slice(0, 19).replace(/:/g, "-")}-${sid}.jsonl`, text: lines.join("\n") + "\n", cwd: `${o.cwd}/task-${s}` });
  }
  const apiUsdPerPp = Object.fromEntries(Object.keys(runPp).map((w) => [w, trueUsd / runPp[w]]));
  return { sessions, truth: { beta: o.beta, usd: trueUsd, end: { ...U }, endMs: t, apiUsdPerPp } };
}

/**
 * k task streams in parallel (the kit runs up to 6; the token-weight arms 2–3): calls are made in
 * one time order and charged to one meter, stream j making calls j, j + k, j + 2k, … ; each
 * stream keeps one session per `perSession` of its calls. A call's reading shows the meter as it
 * was when the stream's call started, up to k − 1 calls of the other streams earlier (lag 1 on top),
 * so readings merged in time order fall now and then inside one window. Exact meter (weights 1).
 * opts: { seed, calls, streams, perSession, beta, start, mix, gapS, startMs, cwd }
 */
export function simulateStreams(opts = {}) {
  const o = { seed: 1, calls: 300, streams: 6, perSession: 10, beta: { "5h": 0.15, weekly: 0.75 }, start: { "5h": 0.4, weekly: 19.3 }, mix: { uncached: [1500, 6000], cached: [15000, 90000], output: [200, 2500] }, gapS: 3, startMs: Date.parse("2026-11-28T09:00:00Z"), cwd: "/home/u/.cache/codex-quota-runs/t/work", ...opts };
  const rnd = mulberry32(o.seed);
  const between = (r) => Math.round(r[0] + rnd() * (r[1] - r[0]));
  const U = { ...o.start };
  const resets = { "5h": Math.floor(o.startMs / 1000) + 5 * 3600 - 600, weekly: Math.floor(o.startMs / 1000) + 4 * 86400 };
  const hist = [];
  const files = new Map(); // session key → { lines, total, ord }
  let trueUsd = 0;
  for (let c = 0; c < o.calls; c++) {
    const t = o.startMs + c * o.gapS * 1000;
    const stream = c % o.streams;
    const nInStream = Math.floor(c / o.streams);
    const key = `${stream}-${Math.floor(nInStream / o.perSession)}`;
    if (!files.has(key)) {
      const sid = `00000000-0000-7000-8${String(stream).padStart(3, "0")}-${String(files.size).padStart(12, "0")}`;
      const f = { sid, lines: [], ord: 0, total: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 }, name: `rollout-${iso(t).slice(0, 19).replace(/:/g, "-")}-${sid}.jsonl` };
      const dir = `${o.cwd}/stream-${stream + 1}`;
      f.lines.push(JSON.stringify({ timestamp: iso(t), ordinal: f.ord++, type: "session_meta", payload: { session_id: sid, id: sid, timestamp: iso(t), cwd: dir, originator: "codex_exec", cli_version: "0.172.0", source: "exec" } }));
      f.lines.push(JSON.stringify({ timestamp: iso(t), ordinal: f.ord++, type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "medium", cwd: dir } }));
      files.set(key, f);
    }
    const f = files.get(key);
    const uncached = between(o.mix.uncached);
    const cached = between(o.mix.cached);
    const output = between(o.mix.output);
    const last = { input_tokens: uncached + cached, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: Math.round(output * 0.4), total_tokens: uncached + cached + output };
    for (const k of Object.keys(f.total)) f.total[k] += last[k];
    const usd = (uncached * PRICE.input + cached * PRICE.cachedInput + output * PRICE.output) / 1e6;
    trueUsd += usd;
    hist.push({ ...U });
    for (const w of Object.keys(U)) U[w] += usd / o.beta[w];
    // the meter as of this stream's call start: before its own charge and up to k − 1 calls back
    const R = hist[Math.max(0, hist.length - 1 - Math.floor(rnd() * o.streams))];
    const rate = { limit_id: "codex", primary: { used_percent: Math.floor(R["5h"]), window_minutes: 300, resets_at: resets["5h"] }, secondary: { used_percent: Math.floor(R.weekly), window_minutes: 10080, resets_at: resets.weekly }, credits: { has_credits: false, unlimited: false, balance: "0" }, plan_type: "plus", rate_limit_reached_type: null };
    f.lines.push(JSON.stringify({ timestamp: iso(t), ordinal: f.ord++, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { ...f.total }, last_token_usage: last, last_usage_includes_reasoning: true, model_context_window: 475000 }, rate_limits: rate } }));
  }
  const sessions = [...files.values()].map((f) => ({ name: f.name, text: f.lines.join("\n") + "\n" }));
  return { sessions, truth: { beta: o.beta, usd: trueUsd, end: { ...U } } };
}
