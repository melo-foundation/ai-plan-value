// node --test kits/harness/test/*.test.mjs
// Antigravity CLI: stream-json token parsing, quota buckets (agy -p /usage and the local language
// server), the automatic meter by default, the stuck-meter fallback, and no secrets in output.
// The fake language server listens on a free port the OS picks and is stopped by its own PID.
import { ownChild } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TASKS_A } from "../../codex/workload/tasks.mjs";
import { assertReport, readJson } from "../../lib/smoke-assert.mjs";
import { ADAPTERS } from "../scripts/adapters/index.mjs";
import { bucketsOf, findLanguageServers, planFromMeter, readingFromBuckets, siteModelId, tierOf, usageFromOutput, usageRecord } from "../scripts/adapters/antigravity.mjs";
import { siteUsdPerPp, stuckLimitUsd, stuckMeter } from "../scripts/lib/stuck.mjs";
import { drive, fakeBinInstall, tmpdir } from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const codes = (r) => r.flags.map((f) => f.code);
const within = (x, truth, rel) => Math.abs(x - truth) / truth <= rel;
const common = ["--idle-min", "0", "--force"];
const CSRF = "csrfTESTSECRET0123456789";
const LEAK = "agy.owner@example.com";
const LOGIN_SECRET = "ya29.LOGINSECRETabcdef0123456789";
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

function setup(name, meterStart = 12.5) {
  const root = tmpdir(name);
  const bin = fakeBinInstall(root, "agy", "agy");
  fs.mkdirSync(path.join(root, ".gemini", "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(root, ".gemini", "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ access_token: LOGIN_SECRET, email: LEAK }));
  const meter = path.join(root, "meter.json");
  fs.writeFileSync(meter, JSON.stringify({ used: meterStart, used5h: 2, n: 0 }));
  const proc = path.join(root, "proc");
  fs.mkdirSync(proc);
  const scratch = path.join(root, "scratch");
  const env = { HOME: root, HARNESS_QUOTA_SCRATCH: scratch, HARNESS_QUOTA_PROC: proc, FAKE_METER: meter };
  const resultText = (tag) => fs.readFileSync(path.join(scratch, "results", `${tag}.json`), "utf8");
  const manifestText = (tag) => fs.readFileSync(path.join(scratch, "results", "runs", tag, "manifest.json"), "utf8");
  return { root, bin, meter, proc, env, scratch, result: (tag) => JSON.parse(resultText(tag)), resultText, manifestText };
}

/** No secrets in `text`; result files also hold no prompts or paths (root = the temp root; null for console output and manifests). */
function assertClean(text, root = null) {
  if (root) for (const t of TASKS_A) assert.ok(!text.includes(t.prompt.slice(0, 40)), `prompt of ${t.id} in result`);
  if (root) assert.ok(!text.includes(root), "temp root path in result");
  for (const s of [CSRF, LEAK, LOGIN_SECRET, SESSION_ID, "ya29.", "@example.com"]) assert.ok(!text.includes(s), `${s} in output`);
}

/** Fake language server on a port the OS picks; resolves { port, pid, stop }. */
function startLanguageServer(env) {
  return new Promise((resolve, reject) => {
    const child = ownChild(spawn(process.execPath, [path.join(here, "fake-language_server.mjs"), "--extension_server_port", "0", "--csrf_token", CSRF], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] }));
    let out = "";
    child.on("error", reject);
    child.stdout.on("data", (d) => {
      out += d;
      const m = /ready (\d+)/.exec(out);
      if (m) resolve({ port: Number(m[1]), pid: child.pid, stop: () => new Promise((r) => (child.exitCode != null ? r() : (child.once("exit", r), process.kill(child.pid, "SIGTERM")))) });
    });
  });
}

/** A stand-in /proc entry for the server, as the desktop app's language server shows its args. */
function procEntry(proc, port) {
  fs.mkdirSync(path.join(proc, "4242"), { recursive: true });
  fs.writeFileSync(path.join(proc, "4242", "cmdline"), ["/opt/antigravity/language_server_linux_x64", "--enable_lsp", "--extension_server_port", String(port), "--csrf_token", CSRF, ""].join("\0"));
}

// ---------------------------------------------------------------------------------------------
// parsers
// ---------------------------------------------------------------------------------------------

test("usage record: total_tokens decides whether input includes cache reads; thinking priced as output", () => {
  const excl = usageRecord({ input_tokens: 100, cache_read_tokens: 900, output_tokens: 40, thinking_tokens: 10, total_tokens: 1050 }, "gemini-4-neon");
  assert.deepEqual(excl, { model: "gemini-4-neon", uncached: 100, cached: 900, cacheWrite: 0, output: 50, reasoning: 10, calls: 1 });
  const incl = usageRecord({ input_tokens: 1000, cache_read_tokens: 900, output_tokens: 40, thinking_tokens: 10, total_tokens: 1050 });
  assert.equal(incl.uncached, 100);
  assert.equal(incl.cached, 900);
});

test("stream-json: per call when the steps add up to the result; per task otherwise; model from init", () => {
  const step = (u) => JSON.stringify({ event: "step_update", state: "DONE", step_type: "agent_response", usage: u });
  const a = { input_tokens: 10, cache_read_tokens: 90, output_tokens: 5, thinking_tokens: 1, total_tokens: 106 };
  const b = { input_tokens: 20, cache_read_tokens: 80, output_tokens: 6, thinking_tokens: 2, total_tokens: 108 };
  const res = (u) => JSON.stringify({ event: "result", status: "SUCCESS", conversation_id: SESSION_ID, usage: u });
  const sum = { input_tokens: 30, cache_read_tokens: 170, output_tokens: 11, thinking_tokens: 3, total_tokens: 214 };
  const out = [JSON.stringify({ event: "init", model: "gemini-4-neon" }), step(a), step(b), res(sum)].join("\n");
  const r = usageFromOutput(out);
  assert.equal(r.tokenSource, "per-call");
  assert.deepEqual(r.usage.map((x) => [x.model, x.uncached, x.cached, x.output]), [["gemini-4-neon", 10, 90, 6], ["gemini-4-neon", 20, 80, 8]]);
  const off = usageFromOutput([step(a), res({ ...sum, total_tokens: 400, input_tokens: 216 })].join("\n"));
  assert.equal(off.tokenSource, "per-task");
  assert.equal(off.usage.length, 1);
  const json = usageFromOutput(JSON.stringify({ conversation_id: SESSION_ID, status: "SUCCESS", usage: sum }, null, 2));
  assert.equal(json.tokenSource, "per-task");
  assert.equal(json.usage[0].model, null);
  assert.equal(usageFromOutput("not json").tokenSource, "none");
});

test("quota buckets: /usage JSON, language server summary (2.16+ and older), disabled 5h, tier, stuck warning", () => {
  const usage = { command: { data: { plan_tier: "Google AI Pro", groups: [{ buckets: [{ id: "gemini-5h", remaining_fraction: 0.9, reset_time: "2026-11-29T15:00:00Z" }, { id: "gemini-weekly", remaining_fraction: 0.624, reset_time: "2026-12-02T00:00:00Z" }] }, { buckets: [{ id: "3p-weekly", remaining_fraction: 0.5 }] }] } } };
  const w = readingFromBuckets(bucketsOf(usage), { model: "gemini-4-neon", window: "weekly", tier: tierOf(usage) });
  assert.deepEqual(w, { pct: 37.6, resetsAt: Date.parse("2026-12-02T00:00:00Z") / 1000, periodType: "weekly", plan: "Google AI Pro" });
  assert.equal(readingFromBuckets(bucketsOf(usage), { model: "gemini-4-neon", window: "5h" }).pct, 10);
  assert.equal(readingFromBuckets(bucketsOf(usage), { model: "claude-opus-5-5", window: "weekly" }).pct, 50);
  const ls = { response: { groups: [{ buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.75, resetTime: "2026-12-02T00:00:00Z" }, { bucketId: "gemini-5h", disabled: true, resetTime: "1970-01-01T00:00:00Z" }] }] } };
  assert.equal(readingFromBuckets(bucketsOf(ls), { model: "gemini-4-neon", window: "weekly" }).pct, 25);
  assert.throws(() => readingFromBuckets(bucketsOf(ls), { model: "gemini-4-neon", window: "5h" }), /disabled/);
  const old = { groups: [{ buckets: [{ bucketId: "gemini-weekly", remaining: { case: "remainingFraction", value: 0.5 } }] }] };
  assert.equal(readingFromBuckets(bucketsOf(old), { model: "gemini-4-neon", window: "weekly" }).pct, 50);
  assert.throws(() => readingFromBuckets([], { model: "gemini-4-neon", window: "weekly" }), /no gemini-weekly bucket/);
  const ones = bucketsOf({ groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: 1 }, { id: "gemini-5h", remaining_fraction: 1 }] }] });
  assert.match(readingFromBuckets(ones, { model: "gemini-4-neon", window: "weekly" }).warning, /issue 387/);
  assert.equal(tierOf({ userStatus: { userTier: { name: "Google AI Ultra 20x" } } }), "Google AI Ultra 20x");
  assert.equal(planFromMeter("Google AI Ultra 5x"), "Google AI Ultra 5x");
  assert.equal(planFromMeter("Google AI Ultra"), null);
});

test("model ids: effort suffix dropped for the site; command confines writes to the task folder", () => {
  assert.equal(siteModelId("gemini-4-neon-xhigh"), "gemini-4-neon");
  assert.equal(siteModelId("gemini-3.8-flash"), "gemini-3-8-flash");
  assert.ok(ADAPTERS.antigravity.sameModel("gemini-4-neon-high", "gemini-4-neon"));
  const logDir = tmpdir("agy-cmd");
  const c = ADAPTERS.antigravity.command({ dir: "/w/t1", prompt: "P", model: "gemini-4-neon", effort: "high", logDir, taskId: "t1" });
  assert.deepEqual(c.args.slice(0, 2), ["-p", "P"]);
  assert.equal(c.args[c.args.indexOf("--mode") + 1], "accept-edits");
  assert.equal(c.args[c.args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(c.args[c.args.indexOf("--effort") + 1], "high");
  assert.ok(c.args.includes("--sandbox"));
  assert.ok(!c.args.includes("--dangerously-skip-permissions"));
  const settings = JSON.parse(fs.readFileSync(c.args[c.args.indexOf("--settings") + 1], "utf8"));
  assert.deepEqual(settings, { toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true, allowNonWorkspaceAccess: false });
  assert.equal(c.cwd, "/w/t1");
  assert.equal(ADAPTERS.antigravity.meter.autoDefault, true);
  assert.equal(ADAPTERS.antigravity.meter.windows.weekly.perMonth, 4);
});

test("language server discovery reads port and CSRF token from the server's command line", () => {
  const proc = tmpdir("agy-proc");
  procEntry(proc, 51234);
  fs.mkdirSync(path.join(proc, "7"));
  fs.writeFileSync(path.join(proc, "7", "cmdline"), ["bash", "-c", "sleep 1", ""].join("\0"));
  fs.mkdirSync(path.join(proc, "self"));
  assert.deepEqual(findLanguageServers(proc), [{ port: 51234, csrf: CSRF }]);
  assert.deepEqual(findLanguageServers(path.join(proc, "none")), []);
});

test("stuck meter: flat readings past the $ limit; a move, a fine-window move or too few readings is not stuck", () => {
  const usdPerPp = siteUsdPerPp({ siteMultiple: 18, feeUsd: 20, windowsPerMonth: 4 });
  assert.equal(usdPerPp, 0.9);
  assert.equal(stuckLimitUsd(usdPerPp), 1);
  assert.equal(stuckLimitUsd(30), 12);
  assert.equal(stuckLimitUsd(null), 5);
  const cum = [0, 0.4, 0.8, 1.2, 1.6];
  const rd = (pct, tasksDone, fine) => ({ pct, tasksDone, mode: "auto", ...(fine != null ? { fine: { pct: fine } } : {}) });
  assert.deepEqual(stuckMeter({ readings: [rd(0, 0), rd(0, 2), rd(0, 4)], cum, usdPerPp }), { pct: 0, usd: 1.6, limitUsd: 1, readings: 3 });
  assert.equal(stuckMeter({ readings: [rd(0, 0), rd(0, 1), rd(0, 2)], cum, usdPerPp }), null, "under the $ limit");
  assert.equal(stuckMeter({ readings: [rd(0, 0), rd(0, 2), rd(0.2, 4)], cum, usdPerPp }), null, "moved");
  assert.equal(stuckMeter({ readings: [rd(0, 0, 1), rd(0, 2, 1), rd(0, 4, 3)], cum, usdPerPp }), null, "5h moved");
  assert.equal(stuckMeter({ readings: [rd(0, 0), rd(0, 4)], cum, usdPerPp }), null, "two readings");
  assert.equal(stuckMeter({ readings: [{ ...rd(0, 0), mode: "manual" }, rd(0, 2), rd(0, 4)], cum, usdPerPp }), null, "manual readings");
});

// ---------------------------------------------------------------------------------------------
// runs against the fake agy
// ---------------------------------------------------------------------------------------------

test("antigravity, no meter flag: automatic through agy -p /usage, weekly fit, 5h reported, plan from the meter", async () => {
  const s = setup("agy-auto");
  const r = await drive(["run", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin, "--tag", "aa", ...common], { env: { ...s.env, FAKE_BETA: "3", FAKE_LEAK: LEAK } });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(r.prompts.length, 0, r.stdout);
  assert.match(r.stdout, /· 5h meter reported/);
  const res = s.result("aa");
  assert.equal(res.meter.mode, "auto");
  assert.equal(res.meter.window, "weekly");
  assert.equal(res.meter.windowsPerMonth, 4);
  // β 3 $/pp: two whole 20-task cycles fit under the cap, so the run stops on precision
  assert.ok(within(res.fit.usdPerPp.est, 3, 0.1) && res.fit.usdPerPp.ci95[0] <= 3 && 3 <= res.fit.usdPerPp.ci95[1], JSON.stringify(res.fit.usdPerPp));
  assert.equal(res.run.stopReason, "precision reached", JSON.stringify(res.precision));
  assert.ok(res.cycles?.usable && res.cycles.cycles >= 2, JSON.stringify(res.cycles));
  assert.deepEqual(res.precision.fine.map((x) => x.window), ["5h"]);
  // concurrent_process: a fake agy from another test file running in parallel
  assert.deepEqual(res.flags.filter((f) => f.code !== "concurrent_process"), [], JSON.stringify(res.flags));
  assert.ok(!codes(res).includes("tokens_per_task"), "per-call tokens expected");
  assert.equal(res.planFeeUsd, 19.99);
  const manifest = JSON.parse(s.manifestText("aa"));
  assert.equal(manifest.detectedPlan, "Google AI Pro");
  const work = path.join(s.scratch, "work", "aa");
  assert.ok(fs.readdirSync(work).every((d) => fs.existsSync(path.join(work, d, "done.txt"))));
  for (const t of [r.stdout, r.stderr, s.manifestText("aa")]) assertClean(t);
  assertClean(s.resultText("aa"), s.root);
});

test("antigravity, meter stuck at 100% left: switches to manual, re-bases, flags meter_stuck, fit from manual readings", async () => {
  const s = setup("agy-stuck", 20.2);
  const r = await drive(["run", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin, "--tag", "as", "--max-pct", "4", ...common], { env: { ...s.env, FAKE_STUCK: "1", FAKE_BETA: "0.1" }, meter: s.meter });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /auto meter failed: the weekly meter stayed at 0% over \d+ readings while \$[\d.]+ of API usage ran \(a move was due by \$1\); the quota answer may be stuck at 100% left \(google-antigravity\/antigravity-cli issue 387\); switching to manual/);
  assert.match(r.prompts[0], /restart reading after task \d+/);
  const res = s.result("as");
  assert.equal(res.meter.requested, "auto");
  assert.equal(res.meter.mode, "manual");
  assert.ok(codes(res).includes("meter_stuck"), JSON.stringify(res.flags));
  assert.ok(!codes(res).includes("meter_jump"), JSON.stringify(res.flags));
  assert.ok(res.readings.filter((x) => x.stale).every((x) => x.mode === "auto" && x.pct === 0));
  assert.ok(res.readings.some((x) => x.stale) && res.readings.filter((x) => !x.stale).every((x) => x.mode === "manual"));
  assert.ok(res.run.staleReadings >= 3);
  assert.equal(res.fit.usable, true, JSON.stringify(res.fit));
  assert.ok(within(res.fit.usdPerPp.est, 0.1, 0.35), String(res.fit.usdPerPp.est));
  assertClean(s.resultText("as"), s.root);
});

test("antigravity, /usage fails: language server fallback found from its command line, CSRF sent, tier read, nothing leaked", async () => {
  const s = setup("agy-ls", 30.1);
  const ls = await startLanguageServer({ FAKE_METER: s.meter, FAKE_LEAK: LEAK });
  try {
    procEntry(s.proc, ls.port);
    const r = await drive(["run", "--harness", "antigravity", "--plan", "Google AI Ultra 5x", "--bin", s.bin, "--tag", "al", "--max-pct", "3", ...common], { env: { ...s.env, FAKE_USAGE_FAIL: "1", FAKE_BETA: "0.9" } });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.prompts.length, 0, r.stdout);
    const res = s.result("al");
    assert.equal(res.meter.mode, "auto");
    assert.ok(!codes(res).includes("plan_mismatch"), JSON.stringify(res.flags));
    assert.equal(JSON.parse(s.manifestText("al")).detectedPlan, "Google AI Ultra 5x");
    for (const t of [r.stdout, r.stderr, s.manifestText("al")]) assertClean(t);
    assertClean(s.resultText("al"), s.root);
  } finally {
    await ls.stop();
  }
});

test("antigravity, /usage fails and no language server: manual from then on; the token on stderr is redacted", async () => {
  const s = setup("agy-nols", 20.2);
  const r = await drive(["run", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin, "--tag", "an", "--max-pct", "3", ...common], { env: { ...s.env, FAKE_USAGE_FAIL: "1", FAKE_BETA: "0.1" }, meter: s.meter });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /auto meter failed: agy -p \/usage exit 1: quota refresh failed: token \[redacted\] rejected; switching to manual/);
  assert.ok(r.prompts.length >= 3);
  assertClean(r.stdout + s.manifestText("an"));
  assertClean(s.resultText("an"), s.root);
  assert.ok(codes(s.result("an")).includes("meter_mode_switched"));
});

test("antigravity, --manual: every reading typed; '% left' accepted", async () => {
  const s = setup("agy-manual", 20.2);
  const r = await drive(["run", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin, "--tag", "am", "--manual", "--max-pct", "3", ...common], { env: { ...s.env, FAKE_BETA: "0.1" }, meter: s.meter, answer: (used) => `${100 - Math.floor(used)}% left` });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.prompts[0], /\/usage. in an interactive .agy. session/);
  const res = s.result("am");
  assert.equal(res.meter.requested, "manual");
  assert.equal(res.readings[0].pct, 20);
});

test("antigravity check: automatic meter by default, no model call; --manual skips it", async () => {
  const s = setup("agy-check");
  const r = await drive(["check", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin], { env: s.env });
  assert.match(r.stdout, /meter auto \(agy -p \/usage/);
  assert.match(r.stdout, /meter reading 12\.5% · resets .* · plan Google AI Pro/);
  assert.match(r.stdout, /^reading the meter via agy -p \/usage \(up to 30 s\)…$/m);
  const m = await drive(["check", "--harness", "antigravity", "--bin", s.bin, "--manual"], { env: s.env });
  assert.match(m.stdout, /meter manual/);
  assert.ok(!/reading the meter/.test(m.stdout), "--manual read the meter");
  assert.ok(!fs.existsSync(path.join(s.scratch, "work")), "check ran a task");
});

test("antigravity check: agy -p /usage never answers → the wait is announced, then meter unreachable with --manual", async () => {
  const s = setup("agy-check-hang");
  const t0 = Date.now();
  const r = await drive(["check", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin, "--meter-timeout-s", "1"], { env: { ...s.env, FAKE_USAGE_HANG: "1" } });
  assert.ok(Date.now() - t0 < 20000, "check did not stop at its meter timeout");
  assert.equal(r.code, 1);
  const at = r.stdout.indexOf("reading the meter via agy -p /usage (up to 1 s)…");
  assert.ok(at >= 0, r.stdout);
  assert.match(r.stdout.slice(at), /meter unreachable: agy -p \/usage timed out after 1 s; run with --manual/);
});

test("antigravity preflight: the sysctl setting that turns user namespaces on, per kernel", async () => {
  const { usernsFix } = await import("../scripts/adapters/antigravity.mjs");
  const rd = (files) => (f) => files[f] ?? null;
  assert.equal(usernsFix(rd({ "sys/kernel/apparmor_restrict_unprivileged_userns": "1" })), "kernel.apparmor_restrict_unprivileged_userns=0");
  assert.equal(usernsFix(rd({ "sys/kernel/unprivileged_userns_clone": "0" })), "kernel.unprivileged_userns_clone=1");
  assert.equal(usernsFix(rd({ "sys/user/max_user_namespaces": "0" })), "user.max_user_namespaces=10000");
  assert.equal(usernsFix(rd({ "sys/kernel/apparmor_restrict_unprivileged_userns": "0", "sys/kernel/unprivileged_userns_clone": "1" })), null);
  if (process.platform === "linux") {
    const proc = tmpdir("agy-userns");
    fs.mkdirSync(path.join(proc, "sys", "kernel"), { recursive: true });
    fs.writeFileSync(path.join(proc, "sys", "kernel", "apparmor_restrict_unprivileged_userns"), "1\n");
    const saved = process.env.HARNESS_QUOTA_PROC;
    process.env.HARNESS_QUOTA_PROC = proc;
    try {
      const [w] = ADAPTERS.antigravity.preflight({});
      assert.equal(w, "unprivileged user namespaces are off: the Antigravity terminal sandbox cannot run; run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0; to keep it after a reboot: echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-userns.conf");
    } finally {
      if (saved == null) delete process.env.HARNESS_QUOTA_PROC;
      else process.env.HARNESS_QUOTA_PROC = saved;
      fs.rmSync(proc, { recursive: true, force: true });
    }
  }
});

test("smoke antigravity, automatic meter: /usage field names, plan from the meter, nothing private in the report", async () => {
  const s = setup("agy-smoke", 41.37);
  try {
    const r = await drive(["smoke", "--harness", "antigravity", "--plan", "Google AI Pro", "--bin", s.bin, "--force"], { env: { ...s.env, FAKE_LEAK: LEAK } });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.prompts.length, 0);
    const today = new Date().toISOString().slice(0, 10);
    const rep = readJson(path.join(s.scratch, "results", `smoke-antigravity-${today}.json`));
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    const st = Object.fromEntries(rep.steps.map((x) => [x.id, x]));
    for (const k of ["binary", "preflight", "login", "prompt", "usage", "model", "meter-auto", "meter-fields", "plan"]) assert.equal(st[k].status, "pass", `${k}: ${st[k].reason}`);
    assert.deepEqual(rep.fields.usage, ["cache_read_tokens", "input_tokens", "output_tokens", "thinking_tokens", "total_tokens"]);
    assert.deepEqual(rep.fields.meter, ["command", "conversation_id", "num_turns", "response", "status", "usage"]);
    assertReport(rep, { secrets: [LEAK, LOGIN_SECRET, SESSION_ID, CSRF], numbers: ["41.37"], root: s.root });
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke antigravity: every bucket at 100% left → the meter step says so", async () => {
  const s = setup("agy-smoke-stuck");
  try {
    const r = await drive(["smoke", "--harness", "antigravity", "--bin", s.bin, "--force"], { env: { ...s.env, FAKE_STUCK: "1" } });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const today = new Date().toISOString().slice(0, 10);
    const rep = readJson(path.join(s.scratch, "results", `smoke-antigravity-${today}.json`));
    assert.match(rep.steps.find((x) => x.id === "meter-auto").reason, /100% left: stuck\? \(issue 387\)/);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});
