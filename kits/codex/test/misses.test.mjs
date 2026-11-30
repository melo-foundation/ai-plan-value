// Within-turn cache misses: parsing turn ids, the miss per call, the misses command, the miss
// weight in the weights fit, and api-check on the fake codex.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { codexArgs } from "../scripts/codex-quota.mjs";
import { fileURLToPath } from "node:url";
import * as RF from "../scripts/rollout-fit.mjs";
import * as WT from "../scripts/weights.mjs";
import * as MS from "../scripts/misses.mjs";
import * as AC from "../scripts/api-check.mjs";
import { URL_LIMIT } from "../../lib/smoke.mjs";
import { planById } from "../scripts/plans.mjs";
import { simulateArms } from "./weights-sim.mjs";
import { PRICES } from "./sim.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const FAKE = path.join(here, "fake-codex.mjs");
const REAL_PRICES = JSON.parse(fs.readFileSync(path.join(here, "..", "prices.json"), "utf8"));
const tmp = () => tmpdir("codex-misses");

const SID = "019a0000-1111-7222-8333-444455556666";
const USER_CWD = "/home/someone/secret-project";

/**
 * A rollout in the codex-cli 0.172.0 line shapes: calls [{ turn, input, cached, output }], each a
 * token_usage_record (turn != null) and a token_count. task: turn ids also on task_started.
 */
function rollout({ sid = SID, cwd = USER_CWD, calls, startMs = Date.now() - 3600000, records = true, task = false, model = "gpt-6.2-sol", effort = "medium" }) {
  let t = startMs;
  const lines = [];
  const push = (type, payload) => lines.push(JSON.stringify({ timestamp: new Date((t += 1000)).toISOString(), type, payload }));
  push("session_meta", { session_id: sid, id: sid, cwd, originator: "codex_exec", cli_version: "0.172.0", source: "exec", account_email: "someone@example.com" });
  push("turn_context", { model, effort, cwd });
  const total = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  let lastTurn = null;
  for (const c of calls) {
    if (task && c.turn !== lastTurn) push("event_msg", { type: "task_started", turn_id: c.turn });
    lastTurn = c.turn;
    if (records && c.turn) push("token_usage_record", { thread_id: sid, turn_id: c.turn, session_id: sid, response_id: "resp_x", usage: {} });
    const last = { input_tokens: c.input, cached_input_tokens: c.cached, cache_write_input_tokens: 0, output_tokens: c.output ?? 100, reasoning_output_tokens: 0, total_tokens: c.input + (c.output ?? 100) };
    for (const k of Object.keys(total)) total[k] += last[k];
    push("event_msg", { type: "token_count", info: { total_token_usage: { ...total }, last_token_usage: last, last_usage_includes_reasoning: true, model_context_window: 475000 }, rate_limits: { limit_id: "codex", primary: { used_percent: 10, window_minutes: 300, resets_at: 1 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: 2 }, plan_type: "plus", account_id: "acct-SECRET" } });
  }
  return lines.join("\n") + "\n";
}

// turn A: a first call with nothing cached (session-first: not a miss), a follow-up missing 6000
// of its resent 10000, a follow-up reporting cached > input; turn B: a first call (no miss), a
// fully cached follow-up
const CALLS = [
  { turn: "turn-A", input: 10000, cached: 0 },
  { turn: "turn-A", input: 12000, cached: 4000 },
  { turn: "turn-A", input: 15000, cached: 15500 },
  { turn: "turn-B", input: 16000, cached: 0 },
  { turn: "turn-B", input: 17000, cached: 16000 },
];
const EXPECT_MISS = [0, 6000, 0, 0, 0];

test("parseRolloutText: token_usage_record turn ids on every call, position in the turn; task_started when no record; none without either", () => {
  const s = RF.parseRolloutText(rollout({ calls: CALLS }));
  const calls = s.events.filter((e) => e.kind === "call");
  assert.equal(s.hasTurns, true);
  assert.deepEqual(calls.map((e) => e.turnId), ["turn-A", "turn-A", "turn-A", "turn-B", "turn-B"]);
  assert.deepEqual(calls.map((e) => e.turnCall), [0, 1, 2, 0, 1]);
  const viaTask = RF.parseRolloutText(rollout({ calls: CALLS, records: false, task: true })).events.filter((e) => e.kind === "call");
  assert.deepEqual(viaTask.map((e) => e.turnId), ["turn-A", "turn-A", "turn-A", "turn-B", "turn-B"]);
  const none = RF.parseRolloutText(rollout({ calls: CALLS, records: false }));
  assert.equal(none.hasTurns, false);
  assert.ok(none.events.filter((e) => e.kind === "call").every((e) => e.turnId === null && e.miss === 0));
});

test("missTokens on real-shaped turns: follow-ups only; the session's first call never counts; cached > input misses nothing", () => {
  const calls = RF.parseRolloutText(rollout({ calls: CALLS })).events.filter((e) => e.kind === "call");
  assert.deepEqual(calls.map((e) => e.miss), EXPECT_MISS);
  assert.equal(RF.missTokens(10000, 0, null), 0, "first call of a turn");
  assert.equal(RF.missTokens(12000, 4000, 10000), 6000, "resent prefix is the smaller of the two inputs");
  assert.equal(RF.missTokens(9000, 1000, 10000), 8000, "a shorter follow-up resends at most its own input");
  assert.equal(RF.missTokens(15000, 15500, 12000), 0, "cached > input");
  assert.equal(RF.missTokens(12000, 11000, 10000), 0, "prefix fully cached");
  // analyse reports the run's misses
  const r = RF.analyse({ sessions: [RF.parseRolloutText(rollout({ calls: CALLS }))], prices: REAL_PRICES, expected: { model: "gpt-6.2-sol" } });
  assert.equal(r.misses.tokens, 6000);
  assert.equal(r.misses.turns, 2);
  assert.equal(r.misses.turnsWithFollowUps, 2);
  assert.ok(Math.abs(r.misses.usd - 0.012) < 1e-9 && r.misses.share > 0 && r.misses.share < 1);
});

test("misses: scans a sessions folder without calls; kit runs and sessions without turn ids left out; no ids, paths or emails in the output", () => {
  const dir = tmp();
  try {
    const scratch = path.join(dir, "scratch");
    const sessions = path.join(dir, "sessions", "2026", "11", "29");
    fs.mkdirSync(sessions, { recursive: true });
    const kitCwd = path.join(scratch, "work", "plus-A1", "r1-lru");
    fs.writeFileSync(path.join(sessions, `rollout-2026-11-29T10-00-00-${SID}.jsonl`), rollout({ calls: CALLS }));
    fs.writeFileSync(path.join(sessions, "rollout-2026-11-29T10-10-00-019a0000-aaaa-7222-8333-444455556666.jsonl"), rollout({ sid: "019a0000-aaaa-7222-8333-444455556666", cwd: kitCwd, calls: CALLS.map((c) => ({ ...c, cached: 0 })) }));
    fs.writeFileSync(path.join(sessions, "rollout-2026-11-29T10-20-00-019a0000-bbbb-7222-8333-444455556666.jsonl"), rollout({ sid: "019a0000-bbbb-7222-8333-444455556666", calls: CALLS, records: false }));
    const r = spawnSync(process.execPath, [SCRIPT, "misses", "--sessions-dir", path.join(dir, "sessions")], { encoding: "utf8", env: { ...process.env, CODEX_QUOTA_SCRATCH: scratch, CODEX_HOME: path.join(dir, "nohome") }, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const files = fs.readdirSync(path.join(scratch, "results")).filter((f) => /^misses-\d{4}-\d{2}-\d{2}\.json$/.test(f));
    assert.equal(files.length, 1);
    const text = fs.readFileSync(path.join(scratch, "results", files[0]), "utf8");
    const rep = JSON.parse(text);
    assert.equal(rep.schema, MS.MISSES_SCHEMA);
    assert.deepEqual(rep.scanned, { files: 3, sessionsInPeriod: 3, kitSessionsExcluded: 1, sessionsWithoutTurnIds: 1, sessionsCounted: 1 });
    assert.equal(rep.overall.calls, 5);
    assert.equal(rep.overall.turns, 2);
    assert.equal(rep.overall.turnsWithFollowUps, 2);
    assert.equal(rep.overall.misses.tokens, 6000);
    assert.ok(Math.abs(rep.overall.misses.usd - 0.012) < 1e-9);
    assert.ok(rep.byModel["gpt-6.2-sol"] && rep.byEffort.medium && Object.keys(rep.byWeek).length === 1);
    for (const bad of [SID, "019a0000", "turn-A", "someone", "secret-project", "acct-SECRET", "example.com", dir, os.homedir(), "resp_x"]) {
      assert.ok(!text.includes(bad), `report contains ${bad}`);
      if (![dir, os.homedir()].includes(bad)) assert.ok(!r.stdout.includes(bad), `output contains ${bad}`);
    }
    // low sample: what to do, no link
    assert.match(r.stdout, /low sample: 2 turns with follow-up calls, 100 needed; use Codex for more agentic work, or pass a larger --days/);
    assert.doesNotMatch(r.stdout, /issues\/new|Open this link|press Create/);
    assert.deepEqual(rep.flags, ["low_sample"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("misses: 100 turns with follow-up calls → the send link, no low-sample line", () => {
  const dir = tmp();
  try {
    const scratch = path.join(dir, "scratch");
    const sessions = path.join(dir, "sessions", "2026", "11", "29");
    fs.mkdirSync(sessions, { recursive: true });
    const calls = Array.from({ length: 100 }, (_, i) => [
      { turn: `turn-${i}`, input: 10000, cached: 0 },
      { turn: `turn-${i}`, input: 12000, cached: 9000 },
    ]).flat();
    fs.writeFileSync(path.join(sessions, `rollout-2026-11-29T10-00-00-${SID}.jsonl`), rollout({ calls }));
    const r = spawnSync(process.execPath, [SCRIPT, "misses", "--sessions-dir", path.join(dir, "sessions")], { encoding: "utf8", env: { ...process.env, CODEX_QUOTA_SCRATCH: scratch, CODEX_HOME: path.join(dir, "nohome") }, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /template=cache-miss-share\.yml/);
    assert.doesNotMatch(r.stdout, /low sample/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("misses low sample: below 100 turns with follow-up calls → low_sample flag and a warning line; at 100 → neither", () => {
  assert.equal(MS.MIN_FOLLOW_UP_TURNS, 100);
  // n turns of two calls each (a first call and one follow-up) in one session
  const sessionOf = (n) => RF.parseRolloutText(rollout({ calls: Array.from({ length: n }, (_, i) => [{ turn: `t${i}`, input: 10000, cached: 0 }, { turn: `t${i}`, input: 12000, cached: 9000 }]).flat() }), "x.jsonl");
  const low = MS.scanMisses({ sessions: [sessionOf(99)], prices: PRICES });
  assert.equal(low.overall.turnsWithFollowUps, 99);
  assert.deepEqual(low.sample, { turnsWithFollowUps: 99, minimum: 100, enough: false });
  assert.deepEqual(low.flags, ["low_sample"]);
  assert.match(MS.lowSampleLine(low), /^low sample: 99 turns with follow-up calls, 100 needed/);
  const ok = MS.scanMisses({ sessions: [sessionOf(100)], prices: PRICES });
  assert.equal(ok.sample.enough, true);
  assert.deepEqual(ok.flags, []);
  assert.equal(MS.lowSampleLine(ok), null);
});

test("misses leaves out the smoke check's own sessions (ping and tool task)", () => {
  const dir = tmp();
  try {
    const home = path.join(dir, "codex-home");
    const scratch = path.join(dir, "scratch");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "auth.json"), "{}");
    const env = { ...process.env, CODEX_HOME: home, CODEX_QUOTA_SCRATCH: scratch, FAKE_CODEX_TURNS: "1" };
    const s = spawnSync(process.execPath, [SCRIPT, "smoke", "--force", "--codex", FAKE, "--plan", "plus"], { encoding: "utf8", env, timeout: 60000 });
    assert.equal(s.status, 0, s.stderr + s.stdout);
    const r = spawnSync(process.execPath, [SCRIPT, "misses", "--sessions-dir", path.join(home, "sessions")], { encoding: "utf8", env, timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const rep = JSON.parse(fs.readFileSync(path.join(scratch, "results", fs.readdirSync(path.join(scratch, "results")).find((f) => f.startsWith("misses-"))), "utf8"));
    assert.ok(rep.scanned.sessionsInPeriod >= 2, JSON.stringify(rep.scanned));
    assert.equal(rep.scanned.kitSessionsExcluded, rep.scanned.sessionsInPeriod, JSON.stringify(rep.scanned));
    assert.equal(rep.scanned.sessionsCounted, 0);
    assert.equal(rep.overall.calls, 0);
    assert.match(r.stdout, /nothing to send/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("misses issue link: under 7,000 characters with a year of weeks and many models; weeks dropped first", () => {
  const b = () => ({ calls: 123456, turns: 12345, turnsWithFollowUps: 6789, followUpShare: 0.549951, apiUsd: 1234.56789, misses: { tokens: 123456789, usd: 123.456789, share: 0.123456 }, unpricedCalls: 0 });
  const rep = { schema: MS.MISSES_SCHEMA, kit: "codex", planTypes: ["plus"], overall: b(), byModel: Object.fromEntries(["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6-astra", "other"].map((m) => [m, b()])), byEffort: Object.fromEntries(["low", "medium", "high", "xhigh", "max", "unrecorded"].map((m) => [m, b()])), byWeek: Object.fromEntries(Array.from({ length: 52 }, (_, i) => [new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10), b()])) };
  const u = MS.missesIssueUrl(rep);
  assert.ok(u.url.length <= URL_LIMIT, `${u.url.length}`);
  assert.equal(u.attach, false);
  assert.equal(u.trimmed, "byWeek");
  const small = MS.missesIssueUrl({ ...rep, byWeek: { "2026-11-23": b() } });
  assert.equal(small.trimmed, null);
  assert.ok(new URL(small.url).searchParams.get("report").includes("byWeek"));
  const api = AC.apiCheckIssueUrl({ schema: AC.API_CHECK_SCHEMA, missShare: 0.2, missesReportedUncached: true, tokens: {}, tasks: [] });
  assert.ok(api.url.length <= URL_LIMIT && !api.attach);
});

test("weights: a zero miss weight recovered when an agentic run is fitted; held at 0 and flagged when A is a holdout; every run reports its misses", () => {
  const arms = [
    { arm: "A", tag: "sim-A1", targetPp: 12, turnCalls: 6, missProb: 0.4, missFrac: [0.05, 0.3] },
    { arm: "cache", tag: "sim-cache1", targetPp: 3 },
    { arm: "input", tag: "sim-input1", targetPp: 3 },
    { arm: "output", tag: "sim-output1", targetPp: 3 },
    { arm: "reasoning", tag: "sim-reasoning1", targetPp: 3 },
  ];
  for (const seed of [1, 3]) {
    const sim = simulateArms({ seed, arms, weight: { input: 1, cached: 3, output: 1, reasoning: 1.5, miss: 0 } });
    const runsOf = (aRole) => sim.map((r) => WT.runFromSessions({ tag: r.tag, arm: r.arm, role: r.arm === "A" ? aRole : null, sessions: r.sessions, prices: PRICES, model: "gpt-6.2-sol", root: r.root }));
    const fit = WT.fitRuns({ runs: runsOf("fit"), model: "gpt-6.2-sol", plan: planById("plus"), prices: PRICES, boot: 150, seed });
    const a = fit.runs.find((r) => r.tag === "sim-A1");
    assert.ok(a.misses.share > 0.05 && a.misses.tokens > 0, `A miss share ${a.misses.share}`);
    for (const r of fit.runs.filter((x) => x.arm !== "A")) assert.deepEqual(r.misses, { tokens: 0, usd: 0, share: 0 });
    for (const w of ["5h", "weekly"]) {
      const m = fit.windows[w].weights.miss;
      assert.ok(m.identified, `${seed} ${w}: ${m.reason}`);
      assert.ok(m.est < 0.05 && m.ci95[0] === 0 && m.ci95[1] < 0.2, `${seed} ${w} miss ${m.est} ${m.ci95}`);
      assert.ok(Math.abs(fit.windows[w].weights.cached.est / 3 - 1) < 0.12);
    }
    assert.ok(!fit.flags.some((f) => f.code === "miss_weight_held"));
    const held = WT.fitRuns({ runs: runsOf(null), model: "gpt-6.2-sol", plan: planById("plus"), prices: PRICES, boot: 60, seed });
    assert.equal(held.windows["5h"].weights.miss.est, null);
    assert.equal(held.windows["5h"].weights.miss.held, 0);
    assert.ok(held.flags.some((f) => f.code === "miss_weight_held"));
    const h = held.windows["5h"].holdout.find((x) => x.tag === "sim-A1");
    assert.ok(h.usable && h.inside, `A predicted ÷ measured ${h.ratio?.est}`);
    assert.ok(held.runs.find((r) => r.tag === "sim-A1").misses.share > 0.05);
  }
});

// ---------------------------------------------------------------------------------------------
// api-check
// ---------------------------------------------------------------------------------------------

const KEY = "sk-test-NOT-A-REAL-KEY-7f3a9c";
const ADMIN = "sk-admin-NOT-A-REAL-KEY-2b8d";
const hashOf = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

/** A fake user Codex home (ChatGPT login, one session) and a scratch dir; snapshot of the home. */
function setup() {
  const dir = tmp();
  const home = path.join(dir, "user-codex-home");
  fs.mkdirSync(path.join(home, "sessions", "2026", "11", "29"), { recursive: true });
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-SECRET" } }));
  fs.writeFileSync(path.join(home, "sessions", "2026", "11", "29", `rollout-2026-11-29T09-00-00-${SID}.jsonl`), rollout({ calls: CALLS }));
  const snap = () => {
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(`${path.relative(home, p)} ${fs.statSync(p).mtimeMs} ${hashOf(p)}`);
      }
    };
    walk(home);
    return files.sort();
  };
  return { dir, home, scratch: path.join(dir, "scratch"), snap };
}
const apiCheck = (s, args = [], env = {}) => spawnSync(process.execPath, [SCRIPT, "api-check", "--codex", FAKE, "--force", ...args], { encoding: "utf8", timeout: 120000, env: { ...process.env, CODEX_HOME: s.home, CODEX_QUOTA_SCRATCH: s.scratch, OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: "", ...env } });
const reportOf = (s) => {
  const f = fs.readdirSync(path.join(s.scratch, "results")).find((x) => /^api-check-\d{4}-\d{2}-\d{2}\.json$/.test(x));
  return { text: fs.readFileSync(path.join(s.scratch, "results", f), "utf8"), json: JSON.parse(fs.readFileSync(path.join(s.scratch, "results", f), "utf8")) };
};
const noSecrets = (s, r, text) => {
  for (const bad of [KEY, ADMIN, KEY.slice(0, 8), "acct-SECRET", s.home]) {
    assert.ok(!text.includes(bad), `report contains ${bad}`);
    assert.ok(!r.stdout.includes(bad) && !r.stderr.includes(bad), `output contains ${bad}`);
  }
};

test("api-check, misses reported uncached: true, share and counts; temp home removed; the user's Codex home untouched (auth.json mtime and hash)", () => {
  const s = setup();
  try {
    const before = s.snap();
    const authBefore = { mtime: fs.statSync(path.join(s.home, "auth.json")).mtimeMs, hash: hashOf(path.join(s.home, "auth.json")) };
    const argsLog = path.join(s.dir, "codex-args.jsonl");
    const r = apiCheck(s, ["--max-usd", "5", "--no-org"], { FAKE_CODEX_API_MISS: "uncached", FAKE_CODEX_ARGS_LOG: argsLog });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const { json, text } = reportOf(s);
    assert.equal(json.missesReportedUncached, true);
    assert.equal(json.stopReason, "done");
    assert.equal(json.rounds, AC.API_ROUNDS);
    assert.equal(json.calls, 4 * 5 * AC.API_ROUNDS);
    assert.equal(json.turns, 5 * AC.API_ROUNDS);
    assert.deepEqual(json.tasks.slice(0, 6).map((t) => `${t.id}-${t.round}`), ["bucket-1", "calc-1", "dates-1", "intervals-1", "lru-1", "bucket-2"]);
    assert.ok(json.tasks.every((t) => t.exit === 0), "a key reached the agent's environment (fake exits 7)");
    // every task exec of api-check disables web search
    const execs = fs.readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((a) => a[0] === "exec");
    assert.equal(execs.length, 5 * AC.API_ROUNDS);
    assert.ok(execs.every((a) => a.some((x, i) => x === `web_search="disabled"` && a[i - 1] === "-c")), JSON.stringify(execs[0]));
    assert.equal(json.webSearch, "disabled");
    assert.equal(json.billing.verdict, "undetermined");
    assert.equal(json.billing.reason, "no_admin_key");
    // kits/status.json lists OpenAI on Codex untested: the output ends with the link and the not-run-before line
    assert.equal(r.stdout.trim().split("\n").at(-1), "This check has not run against OpenAI before: send the report.");
    assert.match(r.stdout.trim().split("\n").at(-2), /^https:\/\/github\.com\/.*\/issues\/new\?/);
    assert.match(r.stdout, /zero-cached calls undetermined \(no_admin_key\)/);
    assert.ok(json.missShare > 0.3 && json.missShare < 0.6, `${json.missShare}`);
    assert.ok(json.apiUsd > 0);
    noSecrets(s, r, text);
    assert.deepEqual(fs.readdirSync(path.join(s.scratch, "work")), [], "temporary home and task folders removed");
    assert.deepEqual(s.snap(), before);
    assert.deepEqual({ mtime: fs.statSync(path.join(s.home, "auth.json")).mtimeMs, hash: hashOf(path.join(s.home, "auth.json")) }, authBefore);
    assert.match(r.stdout, /template=cache-miss-share\.yml/);
  } finally {
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test("api-check, misses reported cached: false, share 0", () => {
  const s = setup();
  try {
    const r = apiCheck(s, ["--max-usd", "5", "--rounds", "1", "--no-org"], { FAKE_CODEX_API_MISS: "cached" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const { json, text } = reportOf(s);
    assert.equal(json.missesReportedUncached, false);
    assert.equal(json.missShare, 0);
    assert.equal(json.followUpCalls, 15);
    assert.equal(json.zeroCached.calls, 0);
    noSecrets(s, r, text);
  } finally {
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test("api-check refuses a ChatGPT login and a missing key: no task runs, nothing written, the user's home untouched", () => {
  const s = setup();
  try {
    const before = s.snap();
    const r = apiCheck(s, [], { FAKE_CODEX_LOGIN: "chatgpt", OPENAI_ADMIN_KEY: ADMIN });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not logged in with an API key/);
    assert.ok(!fs.existsSync(path.join(s.scratch, "results")));
    assert.deepEqual(fs.readdirSync(path.join(s.scratch, "work")), []);
    noSecrets(s, r, "");
    const k = apiCheck(s, [], { OPENAI_API_KEY: "" });
    assert.notEqual(k.status, 0);
    assert.match(k.stderr, /set OPENAI_API_KEY/);
    const argsLog = path.join(s.dir, "codex-args.jsonl");
    const n = apiCheck(s, [], { FAKE_CODEX_ARGS_LOG: argsLog });
    assert.notEqual(n.status, 0);
    assert.match(n.stderr, /set OPENAI_ADMIN_KEY/);
    assert.ok(!fs.existsSync(argsLog), "codex ran without an admin key");
    assert.ok(!fs.existsSync(path.join(s.scratch, "results")));
    assert.deepEqual(s.snap(), before);
  } finally {
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test("api-check stops past --max-usd", () => {
  const s = setup();
  try {
    const r = apiCheck(s, ["--max-usd", "0.3"], { FAKE_CODEX_API_MISS: "uncached", OPENAI_ADMIN_KEY: ADMIN, CODEX_QUOTA_OPENAI_BASE: "http://127.0.0.1:9/v1" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const { json, text } = reportOf(s);
    assert.equal(json.stopReason, "max_usd");
    assert.ok(json.tasks.length < 5, `${json.tasks.length} tasks`);
    assert.ok(json.apiUsd > 0.3);
    assert.ok(json.org && (json.org.usageError || json.org.costsError), "organization lookup tried and failed on a closed port");
    assert.equal(json.billing.verdict, "undetermined");
    assert.equal(json.billing.reason, "usage_error");
    noSecrets(s, r, text);
  } finally {
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test("orgUsage: completions usage (1m, by model) and costs (1d), pages followed, admin key only in the header", async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, auth: opts.headers.Authorization });
    const u = new URL(url);
    if (u.pathname.endsWith("/organization/usage/completions")) {
      const page2 = u.searchParams.get("page") === "p2";
      return { ok: true, json: async () => ({ object: "page", data: [{ object: "bucket", results: [{ model: "gpt-6.2-sol-2026-11-01", input_tokens: page2 ? 1000 : 9000, input_cached_tokens: page2 ? 0 : 5000, output_tokens: 100, num_model_requests: 2 }] }], has_more: !page2, next_page: page2 ? null : "p2" }) };
    }
    return { ok: true, json: async () => ({ object: "page", data: [{ object: "bucket", results: [{ amount: { value: 0.25, currency: "usd" } }] }], has_more: false, next_page: null }) };
  };
  const o = await AC.orgUsage({ adminKey: ADMIN, startS: 1795000000, endS: 1795000900, model: "gpt-6.2-sol", price: { input: 2, cachedInput: 0.1, output: 10 }, reported: { apiUsd: 0.02, calls: 4, tokens: { uncached: 5000 } }, fetchImpl });
  assert.deepEqual(o.usage, { input: 10000, cached: 5000, output: 200, requests: 4, uncached: 5000 });
  assert.equal(o.uncachedBilledOverReported, 1);
  assert.equal(o.costsUsd, 0.25);
  assert.ok(seen.every((x) => x.auth === `Bearer ${ADMIN}` && !x.url.includes(ADMIN)));
  assert.ok(seen.some((x) => /bucket_width=1m/.test(x.url) && /group_by=model/.test(x.url)));
  assert.ok(seen.some((x) => /organization\/costs/.test(x.url) && /bucket_width=1d/.test(x.url)));
  assert.ok(!JSON.stringify(o).includes(ADMIN));
  assert.equal(AC.isApiKeyLogin("API key configured - sk-abc***1234"), true);
  assert.equal(AC.isApiKeyLogin("Logged in using ChatGPT"), false);
  assert.equal(AC.isApiKeyLogin("Not logged in"), false);
});

test("codexArgs: web search stays at the default unless disableWebSearch (api-check only)", () => {
  const base = { dir: "/w", sandbox: "workspace-write", model: "gpt-6.2-sol", effort: "medium", lastFile: null };
  assert.ok(!codexArgs(base).some((x) => /web_search/.test(x)));
  const off = codexArgs({ ...base, disableWebSearch: true });
  const i = off.indexOf(`web_search="disabled"`);
  assert.ok(i > 0 && off[i - 1] === "-c", JSON.stringify(off));
  assert.equal(off.at(-1), "-");
});

/** Turns of `perTurn` calls, each follow-up cached up to the previous call's input; the first `zero` follow-ups report 0 cached. */
function healthCalls({ turns, perTurn = 5, zero = 0 }) {
  const calls = [];
  let z = zero;
  for (let t = 0; t < turns; t++) {
    let input = 20000;
    calls.push({ turn: `turn-${t}`, input, cached: 0 });
    for (let k = 1; k < perTurn; k++) {
      const prev = input;
      input += 2500;
      calls.push({ turn: `turn-${t}`, input, cached: z-- > 0 ? 0 : prev });
    }
  }
  return calls;
}

test("analyse: cache health of the run's own follow-up calls; cache_loss on zero-cached follow-ups only", () => {
  const an = (calls) => RF.analyse({ sessions: [RF.parseRolloutText(rollout({ calls }))], prices: REAL_PRICES, expected: { model: "gpt-6.2-sol" } });
  const bad = an(healthCalls({ turns: 10, zero: 3 }));
  assert.equal(bad.cacheHealth.followUpCalls, 40);
  assert.equal(bad.cacheHealth.zeroCachedFollowUpCalls, 3);
  assert.ok(bad.cacheHealth.missPerResent > 0);
  const f = bad.flags.find((x) => x.code === "cache_loss");
  assert.deepEqual(f, { code: "cache_loss", severity: "warning", detail: "3 of 40 follow-up calls had no cached tokens; see docs/CODEX-CACHE-MISSES.md" });
  const ok = an(healthCalls({ turns: 10 }));
  assert.equal(ok.cacheHealth.zeroCachedFollowUpCalls, 0);
  assert.equal(ok.cacheHealth.missPerResent, 0);
  assert.ok(!ok.flags.some((x) => x.code === "cache_loss"));
  const few = an(healthCalls({ turns: 5, zero: 3 }));
  assert.equal(few.cacheHealth.followUpCalls, 20);
  assert.ok(!few.flags.some((x) => x.code === "cache_loss"), "under 30 follow-up calls");
});

test("apiRunOrder: rounds over the five tasks, every task once per round", () => {
  const o = AC.apiRunOrder(2);
  assert.equal(o.length, 10);
  assert.deepEqual(o.map((x) => x.name), ["bucket-1", "calc-1", "dates-1", "intervals-1", "lru-1", "bucket-2", "calc-2", "dates-2", "intervals-2", "lru-2"]);
  assert.deepEqual(AC.apiRunOrder(1).map((x) => x.name), AC.API_TASK_IDS);
  assert.equal(AC.apiRunOrder().length, 5 * AC.API_ROUNDS);
});

// billingVerdict on a summary with 2 zero-cached calls of 23000 resent tokens each
const SUMMARY = { tokens: { input: 490000, cached: 230000, uncached: 260000 }, misses: { tokens: 46000 }, zeroCached: { calls: 2, resentTokens: 46000 } };
const PRICE = { input: 2, cachedInput: 0.1, output: 10 };
const orgOf = (uncached, input = 490000) => ({ usage: { input, cached: input - uncached, uncached, output: 0, requests: 20 } });

test("billingVerdict: billed as uncached, as cached, and each undetermined case", () => {
  const unc = AC.billingVerdict(SUMMARY, orgOf(260000), PRICE);
  assert.equal(unc.verdict, "uncached");
  assert.equal(unc.zeroCachedCalls, 2);
  assert.equal(unc.billedUncachedTokens, 46000);
  assert.ok(Math.abs(unc.billedUsd - 0.092) < 1e-9, String(unc.billedUsd));
  const cac = AC.billingVerdict(SUMMARY, orgOf(260000 - 46000), PRICE);
  assert.equal(cac.verdict, "cached");
  assert.equal(cac.billedUncachedTokens, 0);
  assert.ok(Math.abs(cac.billedUsd - 0.0046) < 1e-9, String(cac.billedUsd));
  // small noise within the tolerance (25% of 46000)
  assert.equal(AC.billingVerdict(SUMMARY, orgOf(260000 - 5000), PRICE).verdict, "uncached");
  assert.equal(AC.billingVerdict(SUMMARY, orgOf(260000 - 40000), PRICE).verdict, "cached");
  const und = (org, summary = SUMMARY, opts) => AC.billingVerdict(summary, org, PRICE, opts);
  assert.equal(und(orgOf(260000 - 23000)).reason, "mismatch");
  assert.equal(und(orgOf(260000 - 23000)).verdict, "undetermined");
  assert.equal(und(orgOf(260000 + 30000)).reason, "mismatch");
  assert.equal(und(orgOf(260000, 600000)).reason, "other_usage_in_window");
  assert.equal(und(null).reason, "no_admin_key");
  assert.equal(und({ usageError: "HTTP 401" }).reason, "usage_error");
  assert.equal(und(orgOf(260000), { ...SUMMARY, zeroCached: { calls: 0, resentTokens: 0 } }).reason, "no_zero_cached_calls");
  assert.equal(und(orgOf(260000), SUMMARY, { chatgptLogin: true }).reason, "chatgpt_login");
  for (const b of [und(null), und(orgOf(260000 - 23000))]) assert.equal(b.verdict, "undetermined");
  assert.match(AC.billingLine(cac), /^zero-cached calls billed as cached · 2 calls · 46000 resent tokens · billed \$0\.005$/);
  assert.match(AC.billingLine(und(null)), /undetermined \(no_admin_key\) · 2 calls · .* · billed —$/);
});

test("apiCheckIssueUrl: the title and the billing field state the verdict, the zero-cached calls and their billed $", () => {
  const billing = AC.billingVerdict(SUMMARY, orgOf(260000), PRICE);
  const { url, attach } = AC.apiCheckIssueUrl({ schema: AC.API_CHECK_SCHEMA, missShare: 0.05, billing, tokens: {}, tasks: [] });
  assert.ok(!attach);
  const u = new URL(url);
  assert.equal(u.searchParams.get("title"), "[cache-miss-share] codex · api-key · zero-cached billed uncached · 2 calls · $0.092");
  assert.equal(u.searchParams.get("billing"), AC.billingLine(billing));
  const issueForm = fs.readFileSync(path.join(here, "..", "..", "..", ".github", "ISSUE_TEMPLATE", "cache-miss-share.yml"), "utf8");
  assert.match(issueForm, /id: billing/);
});

/** api-check on the fake codex (FAKE_CODEX_API_MISS=zero, one round) with a fake organization usage API on a free port. */
async function apiCheckWithOrg(s, billedAs) {
  // per fake task: inputs 20000, 23000, 26000, 29000; cached 0, 20000, 0, 26000; the third call is zero-cached (23000 resent)
  const perTask = { input: 98000, cached: billedAs === "cached" ? 46000 + 23000 : 46000 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== `Bearer ${ADMIN}`) {
      res.statusCode = 401;
      return res.end("{}");
    }
    if (u.pathname.endsWith("/organization/usage/completions"))
      return res.end(JSON.stringify({ data: [{ results: [{ model: "gpt-6.2-sol", input_tokens: 5 * perTask.input, input_cached_tokens: 5 * perTask.cached, output_tokens: 1000, num_model_requests: 20 }] }], has_more: false }));
    return res.end(JSON.stringify({ data: [{ results: [{ amount: { value: 0.5, currency: "usd" } }] }], has_more: false }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { ...process.env, CODEX_HOME: s.home, CODEX_QUOTA_SCRATCH: s.scratch, OPENAI_API_KEY: KEY, OPENAI_ADMIN_KEY: ADMIN, FAKE_CODEX_API_MISS: "zero", CODEX_QUOTA_OPENAI_BASE: `http://127.0.0.1:${server.address().port}/v1` };
  const child = spawn(process.execPath, [SCRIPT, "api-check", "--codex", FAKE, "--force", "--rounds", "1", "--max-usd", "5"], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const status = await new Promise((r) => child.on("close", r));
  server.close();
  return { status, stdout, stderr };
}

for (const billedAs of ["uncached", "cached"]) {
  test(`api-check end to end, zero-cached calls billed as ${billedAs}: verdict, counts and billed $ in the report, the console and the issue link`, async () => {
    const s = setup();
    try {
      const r = await apiCheckWithOrg(s, billedAs);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const { json, text } = reportOf(s);
      assert.equal(json.schema, AC.API_CHECK_SCHEMA);
      assert.equal(json.zeroCached.calls, 5);
      assert.equal(json.zeroCached.resentTokens, 5 * 23000);
      assert.equal(json.billing.verdict, billedAs);
      assert.equal(json.billing.zeroCachedCalls, 5);
      const usd = billedAs === "uncached" ? (5 * 23000 * 2) / 1e6 : (5 * 23000 * 0.1) / 1e6;
      assert.ok(Math.abs(json.billing.billedUsd - usd) < 1e-4, `${json.billing.billedUsd}`);
      assert.match(r.stdout, new RegExp(`zero-cached calls billed as ${billedAs} · 5 calls · 115000 resent tokens · billed \\$${usd.toFixed(3)}`));
      const link = r.stdout.split("\n").find((l) => l.includes("/issues/new?"));
      assert.equal(new URL(link).searchParams.get("title"), `[cache-miss-share] codex · api-key · zero-cached billed ${billedAs} · 5 calls · $${usd.toFixed(3)}`);
      noSecrets(s, { stdout: r.stdout, stderr: r.stderr }, text);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });
}
