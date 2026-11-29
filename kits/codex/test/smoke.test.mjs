// node --test kits/codex/test/*.test.mjs
// smoke: one prompt through the fake codex; pass and fail paths, nothing private in the report,
// a valid prefilled issue URL. Never runs a real codex.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assertIssueUrl, assertReport, readJson } from "../../lib/smoke-assert.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const FAKE = path.join(here, "fake-codex.mjs");
const LEAK = "someone.private@example.org acct-7f3e9c21";
const AUTH_SECRET = "sk-codexAUTHSECRET0123456789abcdef";
// token counts the fake writes for a ping (input 16000, cached 14000, output 5, total 16005)
const NUMBERS = ["16000", "14000", "16005", "2000"];

/** Fake meter state: weekly % used at the start (the fake floors readings to whole %). */
function meterAt(home, weekly) {
  const nowS = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(home, "fake-meter.json"), JSON.stringify({ u: { "5h": 0.3, weekly }, resets: { "5h": nowS + 4 * 3600, weekly: nowS + 4 * 86400 }, n: 0 }));
}

function setup({ auth = true } = {}) {
  const root = tmpdir("codex-smoke");
  const home = path.join(root, "codex-home");
  fs.mkdirSync(home, { recursive: true });
  if (auth) fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: AUTH_SECRET }, email: LEAK }));
  const scratch = path.join(root, "scratch");
  const today = new Date().toISOString().slice(0, 10);
  const report = () => readJson(path.join(scratch, "results", `smoke-codex-${today}.json`));
  // every plan untested, so the issue link prints whatever kits/status.json says
  const status = path.join(root, "status-untested.json");
  fs.writeFileSync(status, JSON.stringify({ schema: "kit-status/1", kits: { codex: { adapters: { plus: { status: "untested" } } } } }));
  return { root, home, scratch, report, status };
}

const smoke = (s, args, env = {}) =>
  spawnSync(process.execPath, [SCRIPT, "smoke", "--force", ...args], { encoding: "utf8", timeout: 60000, env: { ...process.env, CODEX_HOME: s.home, CODEX_QUOTA_SCRATCH: s.scratch, FAKE_CODEX_LEAK: LEAK, KIT_STATUS_PATH: s.status, ...env } });

const STEPS = ["binary", "login", "prompt", "usage", "model", "meter", "meter-fields", "plan", "tool", "sandbox", "turn-calls", "turn-usage", "misses", "meter-moved"];
const byId = (rep) => Object.fromEntries(rep.steps.map((x) => [x.id, x]));

test("smoke, Plus: every step passes (tool task, sandbox, multi-call turn, misses, meter moved); report has names only; issue URL carries it", () => {
  const s = setup();
  try {
    meterAt(s.home, 20.95); // the tool task's calls carry the weekly meter past 21 %
    const r = smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_CODEX_TURNS: "1" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const rep = s.report();
    assert.equal(rep.kit, "codex");
    assert.equal(rep.adapter, "codex");
    assert.equal(rep.plan, "plus");
    assert.equal(rep.model, "gpt-6.2-sol");
    assert.equal(rep.toolVersion, "codex-cli 0.172.0");
    assert.equal(rep.result, "works", JSON.stringify(rep.steps));
    assert.deepEqual(rep.steps.map((x) => x.id), STEPS);
    for (const st of rep.steps) assert.equal(st.status, "pass", JSON.stringify(st));
    const by = byId(rep);
    assert.match(by["turn-calls"].reason, /^4 model calls/);
    assert.match(by["turn-usage"].reason, /equal the sum of per-call usage/);
    assert.match(by.misses.reason, /of 3 follow-up calls/);
    assert.ok(rep.fields.usage.includes("cached_input_tokens"), rep.fields.usage.join(","));
    assert.ok(rep.fields.meter.includes("primary") && rep.fields.meter.includes("plan_type"), rep.fields.meter.join(","));
    assertReport(rep, { secrets: [LEAK, "acct-7f3e9c21", AUTH_SECRET, s.home], numbers: NUMBERS, root: s.root });
    assertIssueUrl(r.stdout, rep);
    assert.ok(!r.stdout.includes(AUTH_SECRET));
    assert.ok(!fs.readdirSync(path.join(s.scratch, "work")).length, "throwaway folder left behind");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke: codex exits 1 → fails; later steps skipped; stderr not in the report", () => {
  const s = setup();
  try {
    const r = smoke(s, ["--codex", FAKE], { FAKE_CODEX_EXIT: "1" });
    assert.equal(r.status, 1);
    const rep = s.report();
    assert.equal(rep.result, "fails");
    const by = Object.fromEntries(rep.steps.map((x) => [x.id, x]));
    assert.equal(by.prompt.status, "fail");
    assert.equal(by.prompt.reason, "exit 1");
    assert.equal(by.usage.status, "fail");
    assertReport(rep, { secrets: [LEAK, "not logged in", AUTH_SECRET], root: s.root });
    assertIssueUrl(r.stdout, rep);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke: no codex binary, no login → fails at binary, rest skipped", () => {
  const s = setup({ auth: false });
  try {
    const r = smoke(s, ["--codex", path.join(s.root, "no-such-codex")]);
    assert.equal(r.status, 1);
    const rep = s.report();
    assert.equal(rep.result, "fails");
    const by = Object.fromEntries(rep.steps.map((x) => [x.id, x]));
    assert.equal(by.binary.status, "fail");
    assert.equal(by.login.status, "fail");
    for (const id of ["prompt", "usage", "model", "meter", "plan", "tool", "sandbox", "turn-calls", "turn-usage", "misses", "meter-moved"]) assert.equal(by[id].status, "skipped", id);
    assertReport(rep, { root: s.root });
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke: other model in the rollout, no rate_limits, Pro without --plan → partly", () => {
  const s = setup();
  try {
    const a = smoke(s, ["--codex", FAKE], { FAKE_CODEX_MODEL: "gpt-5.5-mini", FAKE_CODEX_NO_RATE: "1" });
    assert.equal(a.status, 0, a.stderr);
    const rep = s.report();
    assert.equal(rep.result, "partly");
    const by = Object.fromEntries(rep.steps.map((x) => [x.id, x]));
    assert.equal(by.model.status, "fail");
    assert.match(by.model.reason, /requested gpt-6\.2-sol, rollout says gpt-5\.5-mini/);
    assert.equal(by.meter.status, "fail");
    assert.equal(by.usage.status, "pass");
    const b = smoke(s, ["--codex", FAKE], { FAKE_CODEX_PLAN: "pro" });
    const rep2 = s.report();
    assert.equal(rep2.result, "partly");
    assert.match(rep2.steps.find((x) => x.id === "plan").reason, /pass --plan/);
    assert.ok(b.stdout.includes("partly"));
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke: unknown --plan stops before any call", () => {
  const s = setup();
  try {
    const r = smoke(s, ["--codex", FAKE, "--plan", "pro-50x"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--plan plus \| pro-10x/);
    assert.ok(!fs.existsSync(path.join(s.home, "sessions")), "a call was made");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke tool task: no 42 → tool fails with what to change; t.js outside the work folder → sandbox fails", () => {
  const s = setup();
  try {
    smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_TOOL: "no42" });
    const a = byId(s.report());
    assert.equal(a.tool.status, "fail");
    assert.match(a.tool.reason, /lacks its output: node did not run in the sandbox; install Node\.js/);
    assert.equal(a.sandbox.status, "pass");
    assert.equal(s.report().result, "partly");
    smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_TOOL: "nofile" });
    assert.match(byId(s.report()).tool.reason, /no t\.js and no output: the agent ran no tools; check the permission and sandbox flags/);
    const r = smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_TOOL: "outside" });
    const rep = s.report();
    const b = byId(rep);
    assert.equal(b.tool.status, "pass");
    assert.equal(b.sandbox.status, "fail");
    assert.match(b.sandbox.reason, /t\.js written outside the work folder: the workspace-write sandbox does not confine writes/);
    assertReport(rep, { secrets: [LEAK, AUTH_SECRET], root: s.root });
    assertIssueUrl(r.stdout, rep);
    assert.ok(!fs.readdirSync(path.join(s.scratch, "work")).length, "throwaway folder left behind");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke: one-call turn → turn-calls fails; no turn ids → misses skipped; whole-% meter that did not move → skipped", () => {
  const s = setup();
  try {
    smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_CODEX_CALLS: "1" });
    const by = byId(s.report());
    assert.equal(by["turn-calls"].status, "fail");
    assert.match(by["turn-calls"].reason, /^1 model call in the turn/);
    assert.equal(by["turn-usage"].status, "pass");
    assert.equal(by.misses.status, "skipped");
    assert.match(by.misses.reason, /update the Codex CLI/);
    assert.equal(by["meter-moved"].status, "skipped");
    assert.match(by["meter-moved"].reason, /whole-% meter/);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke rolloutTurnUsage: per-call last_token_usage sums to the final total; repeated token_count lines count once", async () => {
  const { rolloutTurnUsage } = await import("../scripts/codex-quota.mjs");
  const tc = (total, last) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last } } });
  const u = (i, c, o, r) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: r, total_tokens: i + o });
  const text = [tc(u(100, 50, 10, 2), u(100, 50, 10, 2)), tc(u(100, 50, 10, 2), u(100, 50, 10, 2)), tc(u(300, 200, 25, 6), u(200, 150, 15, 4))].join("\n");
  const x = rolloutTurnUsage(text);
  assert.equal(x.perCall.length, 2);
  assert.deepEqual(x.perTask, { uncached: 100, cached: 200, cacheWrite: 0, output: 25, reasoning: 6 });
});

test("smoke report: kitVersion always; kitCommit from git, from an ai-plan-value-<sha> archive folder, null for a branch download", async () => {
  const S = await import("../../lib/smoke.mjs");
  const s = setup();
  try {
    meterAt(s.home, 20.95);
    const r = smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_CODEX_TURNS: "1" });
    const rep = s.report();
    assert.equal(rep.kitVersion, fs.readFileSync(SCRIPT, "utf8").match(/const KIT_VERSION = "([^"]+)"/)[1]);
    assert.match(rep.kitCommit, /^[0-9a-f]{4,40}$/, "this checkout is a git checkout of the repo");
    // the summary header names the kit once when the adapter is the kit
    assert.match(r.stdout, /\nsmoke · codex · plus · gpt-6\.2-sol · works\n/);
    assert.ok(!r.stdout.includes("codex · codex"));
    // check prints the weekly reset from the smoke check's reading (the fake resets in 4 days)
    const c = spawnSync(process.execPath, [SCRIPT, "check", "--codex", FAKE], { encoding: "utf8", timeout: 60000, env: { ...process.env, CODEX_HOME: s.home, CODEX_QUOTA_SCRATCH: s.scratch } });
    assert.match(c.stdout, /\nweekly reset .+ · in (3 d 23 h|4 d 0 h)\n/, c.stdout);
    for (const [top, want] of [["ai-plan-value-0123456789abcdef0123456789abcdef01234567", "0123456789ab"], ["ai-plan-value-main", null]]) {
      const kit = path.join(s.root, top, "kits", "codex");
      fs.mkdirSync(path.join(s.root, top, "kits", "lib"), { recursive: true });
      fs.mkdirSync(kit, { recursive: true });
      fs.writeFileSync(path.join(s.root, top, "kits", "lib", "smoke.mjs"), "");
      assert.equal(S.kitCommit(kit), want, top);
    }
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("smoke link: only for a plan kits/status.json lists as untested; a tested plan gets the no-need line", () => {
  const status = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "status.json"), "utf8"));
  assert.equal(status.kits.codex.adapters.plus.status, "tested", "this test needs Plus listed as tested");
  const s = setup();
  try {
    meterAt(s.home, 20.95);
    const tested = smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_CODEX_TURNS: "1", KIT_STATUS_PATH: "" });
    assert.equal(tested.status, 0, tested.stderr);
    assert.match(tested.stdout, /\nThis plan is already tested; no need to send the report\.\n/);
    assert.doesNotMatch(tested.stdout, /issues\/new|press Create|Open this link/);
    meterAt(s.home, 20.95);
    const untested = smoke(s, ["--codex", FAKE, "--plan", "plus"], { FAKE_CODEX_TURNS: "1" });
    assert.doesNotMatch(untested.stdout, /already tested/);
    assertIssueUrl(untested.stdout, s.report());
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});
