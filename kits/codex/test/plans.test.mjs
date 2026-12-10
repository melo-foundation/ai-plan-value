// node --test kits/codex/test/*.test.mjs
// Plans: plan_type detection, --plan, fees from scripts/billing-periods.mjs, weekly-only Pro meters, pacing.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as RF from "../scripts/rollout-fit.mjs";
import { PLANS, planById, planFee, resolvePlan } from "../scripts/plans.mjs";
import { pacing, siteRefFor, ARMS, MAX_PARALLEL, DEFAULT_MODEL, longestMin, hm, idleCheckMin, WEEKLY_CAP } from "../scripts/codex-quota.mjs";
import { BILLING_PERIODS } from "../../../scripts/billing-periods.mjs";
import { simulateRun, PRICES } from "./sim.mjs";
import { CAP_SLACK_PP, MIN_PRECISION_CYCLES } from "../../lib/cycles.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const FAKE = path.join(here, "fake-codex.mjs");
const REAL_PRICES = JSON.parse(fs.readFileSync(path.join(here, "..", "prices.json"), "utf8"));
// What the CLI reads under test (CODEX_QUOTA_SCRATCH set): the fixed fixture, not the live repo copy.
const FIXTURE_PRICES = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "prices.json"), "utf8"));
const parseSim = (sim) => sim.sessions.map((s) => RF.parseRolloutText(s.text, s.name));
const codes = (r) => r.flags.map((f) => f.code);
const within = (x, truth, rel) => Math.abs(x - truth) / truth <= rel;
const billed = (name) => BILLING_PERIODS.find((r) => r.plan === name).monthly;
const tmpHome = () => {
  const d = tmpdir("codex-quota-plans");
  fs.mkdirSync(path.join(d, "codex-home", "sessions"), { recursive: true });
  return d;
};
const cli = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 120000 });

test("fees come from scripts/billing-periods.mjs", () => {
  assert.equal(planFee(planById("plus")), 20);
  for (const id of ["pro-10x", "pro-20x", "pro-500"]) {
    const p = planById(id);
    assert.equal(planFee(p), billed(p.name), id);
    assert.equal(RF.PLAN_PRICE_USD[id], billed(p.name), id);
  }
  assert.equal(planFee(planById("business")), null, "no billing record for ChatGPT Business");
  assert.equal(RF.PLAN_PRICE_USD.plus, 20);
});

test("--plan accepts ids and site names", () => {
  assert.equal(planById("Pro 20x").id, "pro-20x");
  assert.equal(planById("ChatGPT Pro 500").id, "pro-500");
  assert.equal(planById("PRO_10X").id, "pro-10x");
  assert.equal(planById("team").id, "business");
  assert.equal(planById("pro"), null);
  assert.equal(planById("pro-50x"), null);
  for (const p of PLANS) assert.equal(planById(p.name), p);
});

test("plan detection from plan_type and the --plan check", () => {
  assert.equal(resolvePlan({ planTypes: ["plus"] }).id, "plus");
  assert.equal(resolvePlan({ planTypes: [] }), null);
  assert.equal(resolvePlan({ planTypes: ["team"] }).id, "business");
  for (const t of ["pro", "prolite", "promax"]) {
    assert.throws(() => resolvePlan({ planTypes: [t] }), /pass --plan pro-10x \| pro-20x \| pro-500/, t);
    assert.equal(resolvePlan({ planTypes: [t], requested: "pro-20x" }).id, "pro-20x", t);
  }
  assert.throws(() => resolvePlan({ planTypes: ["plus"], requested: "pro-20x" }), /--plan pro-20x does not match plan_type plus/);
  assert.throws(() => resolvePlan({ planTypes: ["pro"], requested: "plus" }), /--plan plus does not match plan_type pro/);
  assert.throws(() => resolvePlan({ planTypes: ["enterprise"] }), /plan_type enterprise is not a plan this kit measures/);
  assert.throws(() => resolvePlan({ planTypes: ["free"], requested: "plus" }), /plan_type free is not a plan/);
  assert.throws(() => resolvePlan({ planTypes: ["plus", "pro"] }), /plan_type changes: plus, pro/);
  assert.throws(() => resolvePlan({ requested: "pro-50x" }), /--plan pro-50x: use plus, pro-10x, pro-20x, pro-500, business/);
  assert.equal(resolvePlan({ requested: "pro-500" }).id, "pro-500");
});

const PRO20_SOL = siteRefFor(REAL_PRICES, "gpt-6.2-sol", "ChatGPT Pro 20x");
const proRun = (extra = {}, simOpts = {}) => {
  const beta = (PRO20_SOL.subsidy * billed("ChatGPT Pro 20x")) / 400;
  const sim = simulateRun({ seed: 31, calls: 3000, sessions: 30, planType: "pro", windows: "weekly", beta: { "5h": 1, weekly: beta }, ...simOpts });
  return { beta, sim, r: RF.analyse({ sessions: parseSim(sim), prices: PRICES, expected: { model: "gpt-6.2-sol", effort: "medium" }, site: PRO20_SOL, plan: "pro-20x", ...extra }) };
};

test("Pro, weekly window only (primary null): fit, subsidy on the Pro 20x fee, site ratio on the Pro 20x multiple", () => {
  const { beta, r } = proRun();
  assert.deepEqual(Object.keys(r.windows), ["weekly"]);
  assert.equal(r.windows.weekly.usable, true);
  assert.ok(r.windows.weekly.crossings >= RF.MIN_STEPS, String(r.windows.weekly.crossings));
  assert.ok(within(r.windows.weekly.usdPerPp.est, beta, 0.03), `${r.windows.weekly.usdPerPp.est} vs ${beta}`);
  assert.equal(r.plan, "pro-20x");
  assert.equal(r.planName, "ChatGPT Pro 20x");
  assert.deepEqual(r.planTypes, ["pro"]);
  assert.equal(r.planPriceUsd, billed("ChatGPT Pro 20x"));
  assert.match(r.subsidy.definition, new RegExp(`monthly ÷ \\$${billed("ChatGPT Pro 20x")}$`));
  assert.ok(within(r.subsidy.multiple.est, PRO20_SOL.subsidy, 0.03), String(r.subsidy.multiple.est));
  assert.ok(within(r.subsidy.site.ratio, 1, 0.03), String(r.subsidy.site.ratio));
  assert.equal(r.fiveHourWindowsPerWeek, null);
  assert.equal(r.verdict, "clean", JSON.stringify(r.flags));
});

test("Pro, weekly window in the primary slot", () => {
  const { beta, r } = proRun({}, { windows: "weekly-primary", seed: 32 });
  assert.deepEqual(Object.keys(r.windows), ["weekly"]);
  assert.ok(within(r.windows.weekly.usdPerPp.est, beta, 0.03));
  assert.equal(r.verdict, "clean", JSON.stringify(r.flags));
});

test("Pro rollouts with no plan given: plan_ambiguous, no subsidy", () => {
  const { r } = proRun({ plan: null, site: null });
  assert.ok(codes(r).includes("plan_ambiguous"));
  assert.equal(r.subsidy, null);
  assert.equal(r.verdict, "contaminated");
});

test("plan_mismatch, plan_unknown, plan_fee_unknown, window_missing", () => {
  const plus = simulateRun({ seed: 2, calls: 120, sessions: 6 });
  const r1 = RF.analyse({ sessions: parseSim(plus), prices: PRICES, expected: { model: "gpt-6.2-sol" }, plan: "pro-20x" });
  assert.ok(codes(r1).includes("plan_mismatch"));
  const ent = simulateRun({ seed: 2, calls: 120, sessions: 6, planType: "enterprise" });
  const r2 = RF.analyse({ sessions: parseSim(ent), prices: PRICES, expected: { model: "gpt-6.2-sol" } });
  assert.ok(codes(r2).includes("plan_unknown"));
  const team = simulateRun({ seed: 2, calls: 120, sessions: 6, planType: "team" });
  const r3 = RF.analyse({ sessions: parseSim(team), prices: PRICES, expected: { model: "gpt-6.2-sol" } });
  assert.equal(r3.plan, "business");
  assert.ok(codes(r3).includes("plan_fee_unknown"));
  assert.equal(r3.subsidy, null);
  assert.ok(r3.windows.weekly.usable);
  const s = parseSim(plus);
  for (const x of s) for (const e of x.events) if (e.rate) delete e.rate.windows.weekly;
  const r4 = RF.analyse({ sessions: s, prices: PRICES, expected: { model: "gpt-6.2-sol" } });
  assert.ok(codes(r4).includes("window_missing"));
});

test("Plus results keep plan plus and the $20 fee", () => {
  const sim = simulateRun({ seed: 6 });
  const r = RF.analyse({ sessions: parseSim(sim), prices: PRICES, expected: { model: "gpt-6.2-sol", effort: "medium" } });
  assert.equal(r.plan, "plus");
  assert.equal(r.planPriceUsd, 20);
  assert.match(r.subsidy.definition, /monthly ÷ \$20$/);
});

test("a window with fewer than 3 steps is unusable", () => {
  const sim = simulateRun({ seed: 4, calls: 30, sessions: 3, beta: { "5h": 0.15, weekly: 0.75 }, start: { "5h": 0.4, weekly: 19.9 } });
  const r = RF.analyse({ sessions: parseSim(sim), prices: PRICES, expected: { model: "gpt-6.2-sol" } });
  const w = r.windows.weekly;
  assert.ok(w.observedPp < RF.MIN_STEPS, String(w.observedPp));
  assert.equal(w.usable, false);
  assert.match(w.reason, /fewer than 3 steps/);
});

test("pacing: no fixed targets; Plus 1–2 tasks at a time inside the cap; Pro adds parallel tasks to reach the cap within --max-hours", () => {
  for (const cfg of Object.values(ARMS)) assert.ok(!("targetPp" in cfg) && !("targetPp5h" in cfg));
  const plus = planById("plus");
  for (const arm of ["A", "B"]) {
    const p = pacing({ arm, plan: plus, model: "gpt-6.2-sol", prices: REAL_PRICES });
    assert.ok(p.parallel >= 1 && p.parallel <= 2, `${arm} ${p.parallel}`);
    assert.equal(p.maxPct, WEEKLY_CAP);
    assert.equal(p.est.pp, WEEKLY_CAP, `${arm}: the cap fits in ${ARMS[arm].maxHours} h`);
    assert.ok(p.est.hours <= ARMS[arm].maxHours, `${arm} ${p.est.hours} h`);
  }
  // pacing sizes on the site's own value (our measurement), not the upstream reference
  const raw = REAL_PRICES.sites["ChatGPT Plus"]["gpt-6.2-sol"];
  const paced = raw.siteValue?.subsidy ?? raw.subsidy;
  assert.ok(within(pacing({ arm: "A", plan: plus, model: "gpt-6.2-sol", prices: REAL_PRICES }).usdPerPp, (paced * 20) / 400, 1e-9));
  for (const id of ["pro-10x", "pro-20x", "pro-500"]) {
    const plan = planById(id);
    for (const arm of ["A", "B"]) {
      const p = pacing({ arm, plan, model: "gpt-6.2-sol", prices: REAL_PRICES });
      assert.ok(p.parallel >= 1 && p.parallel <= MAX_PARALLEL);
      assert.ok(p.est.pp <= WEEKLY_CAP && p.est.pp >= RF.MIN_STEPS, `${id} ${arm} ${p.est.pp} pp`);
      assert.ok(p.est.hours <= ARMS[arm].maxHours + 1e-9 || p.est.pp === RF.MIN_STEPS, `${id} ${arm} ${p.est.hours} h`);
      const raw = REAL_PRICES.sites[plan.name]["gpt-6.2-sol"];
      assert.ok(within(p.usdPerPp, ((raw.siteValue?.subsidy ?? siteRefFor(REAL_PRICES, "gpt-6.2-sol", plan.name).subsidy) * planFee(plan)) / 400, 1e-9));
    }
  }
  assert.ok(pacing({ arm: "A", plan: planById("pro-20x"), model: "gpt-6.2-sol", prices: REAL_PRICES }).parallel > pacing({ arm: "A", plan: planById("pro-20x"), model: "gpt-6.2-sol", prices: REAL_PRICES, maxPct: 2 }).parallel, "a smaller cap needs fewer streams");
  const fixed = pacing({ arm: "A", plan: planById("pro-500"), model: "gpt-6.2-sol", prices: REAL_PRICES, parallel: 2, maxHours: 1 });
  assert.deepEqual([fixed.parallel, fixed.maxHours], [2, 1]);
});

test("dry run: Pro reading with no --plan fails; --plan picks the tier; unknown --plan fails", () => {
  const tmp = tmpHome();
  try {
    const home = path.join(tmp, "codex-home");
    const sim = simulateRun({ seed: 1, calls: 4, sessions: 1, planType: "pro", windows: "weekly", startMs: Date.now() - 60000 });
    const day = path.join(home, "sessions", "2026", "11", "28");
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, sim.sessions[0].name), sim.sessions[0].text);
    const env = { CODEX_HOME: home };
    const a = cli(["run", "--arm", "A", "--dry-run"], env);
    assert.equal(a.status, 1);
    assert.match(a.stderr, /plan_type pro is one of ChatGPT Pro 10x, ChatGPT Pro 20x, ChatGPT Pro 500: pass --plan/);
    const b = cli(["run", "--arm", "A", "--plan", "pro-20x", "--dry-run"], env);
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, new RegExp(`plan +ChatGPT Pro 20x · \\$${billed("ChatGPT Pro 20x")}/month`));
    assert.match(b.stdout, new RegExp(`stop +±10% over whole 20-task cycles \\(2\\+\\), at a weekly meter tick, or \\+${WEEKLY_CAP} pp of the weekly meter, plus up to 1 pp to finish a cycle, or 3 h · ceiling 85%$`, "m"));
    assert.match(b.stdout, /pacing +\d parallel · at most \+[\d.]+ pp weekly \(\+[\d.]+ with the cycle slack\), API \$[\d.]+/);
    assert.match(b.stdout, /^longest +\d+ h( \d+ min)?, 14 min of idle checks included$/m);
    const plus = cli(["run", "--arm", "B", "--plan", "plus", "--dry-run"], env);
    assert.match(plus.stdout, new RegExp(`stop +±10% over whole cycles \\(2\\+\\), at a weekly meter tick, or \\+${WEEKLY_CAP} pp of the weekly meter, plus up to 1 pp to finish a cycle, or 2 h · ceiling 85% · 5h meter reported`));
    // Plus: the dry run states the 5h points the run uses (weekly points × 6.4); Pro has no 5h meter
    const plusA = cli(["run", "--arm", "A", "--plan", "plus", "--dry-run"], env);
    const m5 = /pacing +\d parallel · at most \+([\d.]+) pp 5h ≈ \+([\d.]+) pp weekly/.exec(plusA.stdout);
    assert.ok(m5, plusA.stdout);
    assert.ok(Math.abs(Number(m5[1]) - 6.4 * Number(m5[2])) < 0.02, m5[0]);
    assert.doesNotMatch(b.stdout, /pp 5h/);
    assert.match(cli(["run", "--arm", "A", "--plan", "pro-20x", "--dry-run", "--max-pct", "3", "--precision", "0.2"], env).stdout, /stop +±20% .* \+3 pp of the weekly meter/);
    const old = cli(["run", "--arm", "A", "--plan", "pro-20x", "--dry-run", "--target-pp", "5"], env);
    assert.equal(old.status, 1);
    assert.match(old.stderr, /--target-pp is gone: the run stops at --precision \(default 0\.1\) or --max-pct points of the weekly meter \(default 10\)/);
    const win = cli(["run", "--arm", "cache", "--plan", "plus", "--dry-run", "--window", "5h"], env);
    assert.equal(win.status, 1);
    assert.match(win.stderr, /--window is gone/);
    assert.match(cli(["run", "--arm", "A", "--dry-run", "--precision", "5"], env).stderr, /--precision: a fraction/);
    const c = cli(["run", "--arm", "A", "--plan", "pro-50x", "--dry-run"], env);
    assert.equal(c.status, 1);
    assert.match(c.stderr, /--plan pro-50x: use /);
    const d = cli(["run", "--arm", "A", "--plan", "business", "--dry-run"], env);
    assert.equal(d.status, 1);
    assert.match(d.stderr, /ChatGPT Business: no monthly fee in scripts\/billing-periods\.mjs/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function fakeRun(args, env) {
  const tmp = tmpHome();
  const tag = "pro-e2e";
  const r = cli(["run", "--arm", "A", "--tag", tag, "--codex", FAKE, "--idle-min", "0", "--settle-min", "0", "--force", ...args], {
    CODEX_HOME: path.join(tmp, "codex-home"),
    CODEX_QUOTA_SCRATCH: path.join(tmp, "scratch"),
    ...env,
  });
  const read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null);
  return { r, tmp, tag, manifest: read(path.join(tmp, "scratch", "runs", tag, "manifest.json")), result: read(path.join(tmp, "scratch", "results", `${tag}.json`)) };
}

test("run on Pro 20x, weekly only, 3 tasks at a time: the rule runs on weekly readings over whole 20-task cycles inside the 10 pp cap; analyse without --plan asks for it", () => {
  // ≈ 0.09 weekly pp per task: a 20-task cycle ≈ 1.8 pp, so 2 whole cycles fit inside the cap
  const { r, tmp, tag, manifest, result } = fakeRun(["--plan", "pro-20x", "--parallel", "3"], {
    FAKE_CODEX_PLAN: "pro",
    FAKE_CODEX_WINDOWS: "weekly",
    FAKE_CODEX_BETA: JSON.stringify({ "5h": 5, weekly: 1 }),
    FAKE_CODEX_SLEEP_MS: "150",
  });
  try {
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(manifest.plan, { id: "pro-20x", name: "ChatGPT Pro 20x", feeUsd: billed("ChatGPT Pro 20x"), planType: "pro" });
    assert.equal(manifest.parallel, 3);
    // the rule's estimate at the stop: whole cycles from the first weekly tick, ±10% or better
    assert.equal(manifest.stopReason, "precision reached", JSON.stringify(manifest.stopRule));
    assert.equal(manifest.stopRule.fineWindow, null);
    assert.equal(manifest.stopRule.stopWindow, "weekly");
    assert.equal(manifest.stopRule.cycleLength, 20);
    assert.ok(manifest.stopRule.usedPp <= WEEKLY_CAP + CAP_SLACK_PP, JSON.stringify(manifest.stopRule));
    const est = manifest.stopRule.estimate;
    assert.ok(est && est.cycles >= MIN_PRECISION_CYCLES && manifest.stopRule.halfWidth <= 0.1, JSON.stringify(manifest.stopRule));
    assert.ok(est.to.done - est.from.done >= est.cycles * 20, "the window holds whole 20-task cycles");
    assert.ok(within(est.usdPerPp, 1, 0.05), String(est.usdPerPp));
    assert.match(r.stdout, /stop +±10% over whole 20-task cycles \(2\+\), at a weekly meter tick/);
    // analyse reports the same whole-cycle estimate, with the multiple on the plan's fee
    assert.equal(result.cycles.usable, true, JSON.stringify(result.cycles));
    assert.equal(result.cycles.cycleLength, 20);
    assert.ok(Math.abs(result.cycles.usdPerPp.est - est.usdPerPp) < 1e-6);
    assert.ok(within(result.cycles.multiple.est, (100 * result.cycles.usdPerPp.est * 4) / billed("ChatGPT Pro 20x"), 1e-9));
    assert.match(r.stdout, /whole cycles \d+ × 20 tasks · weekly/);
    assert.deepEqual(manifest.stopRule.fine, []);
    // idle checks with real-like timing (the fake writes its last token_count before it exits):
    // both phases read the closing ping, nothing moved
    assert.deepEqual(result.idle.map((x) => [x.phase, x.checked, x.moved]), [["before", true, false], ["after", true, false]], JSON.stringify(result.idle));
    assert.ok(!codes(result).includes("idle_unchecked") && !codes(result).includes("meter_moved_idle"), JSON.stringify(result.flags));
    assert.equal(result.precision.reached, manifest.stopReason === "precision reached");
    assert.equal(codes(result).includes("low_precision"), manifest.stopReason !== "precision reached");
    assert.ok(!/ 5h /.test(r.stdout.split("\n").find((l) => /exit 0/.test(l)) || ""), "no 5h column without a 5h window");
    assert.deepEqual(Object.keys(result.windows), ["weekly"]);
    assert.equal(result.plan, "pro-20x");
    assert.equal(result.planPriceUsd, billed("ChatGPT Pro 20x"));
    assert.ok(within(result.windows.weekly.usdPerPp.est, 1, 0.1), String(result.windows.weekly.usdPerPp.est));
    assert.ok(result.subsidy.site, "site reference on Pro 20x");
    assert.equal(result.subsidy.site.value, siteRefFor(FIXTURE_PRICES, "gpt-6.2-sol", "ChatGPT Pro 20x").subsidy);
    assert.ok(r.stdout.includes("site gpt-6.2-sol Pro 20x"), r.stdout);
    assert.ok(!codes(result).includes("plan_mismatch"));
    const a = cli(["analyse", "--dir", path.join(tmp, "scratch", "runs", tag, "rollouts"), "--out", path.join(tmp, "x.json")], { CODEX_QUOTA_SCRATCH: path.join(tmp, "scratch") });
    assert.equal(a.status, 1);
    assert.match(a.stderr, /pass --plan pro-10x \| pro-20x \| pro-500/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("run stops at --max-hours once weekly made 3 steps; the hours cap is a low-precision stop", () => {
  const { r, tmp, manifest, result } = fakeRun(["--plan", "pro-500", "--precision", "0.001", "--max-pct", "40", "--max-hours", "0.00001", "--parallel", "1"], {
    FAKE_CODEX_PLAN: "promax",
    FAKE_CODEX_WINDOWS: "weekly-primary",
    FAKE_CODEX_BETA: JSON.stringify({ "5h": 1, weekly: 0.1 }),
  });
  try {
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(manifest.stopReason, /^(1e-05|0\.00001) h cap reached with [3-5] weekly steps$/);
    assert.equal(manifest.stopRule.reached, false);
    assert.ok(codes(result).includes("low_precision"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("run stops at the +--max-pct weekly cap when ±precision is out of reach: finishes normally, low_precision; outside use between idle pings is flagged", () => {
  // another client adds 2 weekly pp whenever a ping starts: each idle check's closing ping sees it
  const { r, tmp, manifest, result } = fakeRun(["--plan", "pro-20x", "--precision", "0.001", "--max-pct", "3", "--parallel", "1"], {
    FAKE_CODEX_PLAN: "pro",
    FAKE_CODEX_WINDOWS: "weekly",
    FAKE_CODEX_BETA: JSON.stringify({ "5h": 1, weekly: 0.1 }),
    FAKE_CODEX_IDLE_PP: JSON.stringify({ weekly: 2 }),
  });
  try {
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(manifest.stopReason, "+3 pp cap reached");
    assert.ok(manifest.stopRule.usedPp >= 3 && manifest.stopRule.usedPp < 4, String(manifest.stopRule.usedPp));
    assert.equal(manifest.stopRule.reached, false);
    // 0.9 weekly pp a task: no whole 20-task cycle fits in +3 pp, so there is no interval at the stop
    assert.match(r.stdout, /low precision: (±[\d.]+%|no 95% interval) at the stop; target ±0\.1%/);
    const f = result.flags.find((x) => x.code === "low_precision");
    assert.ok(f && f.severity === "warning", JSON.stringify(result.flags));
    assert.match(f.detail, /on the weekly meter at the stop/);
    assert.equal(result.precision.reached, false);
    assert.ok(result.windows.weekly.usable, "the cap run still has a weekly fit");
    assert.deepEqual(result.idle.filter((x) => x.moved).map((x) => x.phase), ["before", "after"], JSON.stringify(result.idle));
    assert.ok(result.idle.every((x) => x.after - x.before >= 2 && x.allowedPp < 2), JSON.stringify(result.idle));
    assert.equal(result.flags.find((x) => x.code === "meter_moved_idle")?.severity, "error");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("run fails after the first ping when --plan does not match plan_type", () => {
  const { r, tmp } = fakeRun(["--plan", "plus"], { FAKE_CODEX_PLAN: "pro" });
  try {
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--plan plus does not match plan_type pro/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("README Values table: weekly limit used equals the cap (10 pp, whole-% or decimal) and its slack; no decimal-meter column", () => {
  const md = fs.readFileSync(path.join(here, "..", "README.md"), "utf8");
  const lines = md.split("\n");
  const at = lines.indexOf("| Measurement | Weekly limit used |");
  assert.ok(at >= 0, "no Values table of weekly limit used");
  const rows = [];
  for (let i = at + 2; lines[i]?.startsWith("|"); i++) rows.push(lines[i].split("|").slice(1, -1).map((c) => c.trim()));
  assert.deepEqual(rows, [
    ["Standard (run A)", `about ${WEEKLY_CAP} pp, at most ${WEEKLY_CAP + CAP_SLACK_PP} pp`],
    ["Full (runs A and B)", `about ${2 * WEEKLY_CAP} pp, at most ${2 * (WEEKLY_CAP + CAP_SLACK_PP)} pp`],
  ]);
  assert.equal(WEEKLY_CAP, 10);
  assert.ok(!/Decimal meter/.test(md), "the decimal-meter column is back");
  assert.match(md, /^Standard: run A .*at most 10% of the weekly limit \(11% to finish a cycle\) and about 65% of one 5-hour limit\.$/m);
  assert.match(md, /^Full: run A, then run B, .*at most 20% of the weekly limit\.$/m);
});

test("README Values table: tasks at a time and longest times equal pacing() and the dry run for the default model", () => {
  const md = fs.readFileSync(path.join(here, "..", "README.md"), "utf8");
  const head = "| Plan | Tasks at a time, A | Longest time, A | Tasks at a time, B | Longest time, B | Longest time, A and B back to back |";
  const lines = md.split("\n");
  const at = lines.indexOf(head);
  assert.ok(at >= 0, "no Values table with longest times");
  const rows = [];
  for (let i = at + 2; lines[i]?.startsWith("|"); i++) rows.push(lines[i].split("|").slice(1, -1).map((c) => c.trim()));
  const ids = ["plus", "pro-10x", "pro-20x", "pro-500"];
  assert.deepEqual(rows.map((r) => r[0]), ids.map((id) => planById(id).short));
  assert.equal(idleCheckMin(), 14);
  assert.match(md, /Longest times include the 14 min of idle checks of each run\./);
  const home = tmpHome();
  try {
    for (const [i, id] of ids.entries()) {
      const plan = planById(id);
      const [a, b] = ["A", "B"].map((arm) => pacing({ arm, plan, model: DEFAULT_MODEL, prices: REAL_PRICES }));
      const want = [plan.short, String(a.parallel), hm(longestMin(a)), String(b.parallel), hm(longestMin(b)), hm(longestMin(a) + longestMin(b))];
      assert.deepEqual(rows[i], want, `${id}: README row differs from pacing(); update the Values table`);
      for (const [arm, pace] of [["A", a], ["B", b]]) {
        const r = cli(["run", "--arm", arm, "--plan", id, "--dry-run"], { CODEX_HOME: path.join(home, "codex-home") });
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, new RegExp(`^pacing +${pace.parallel} parallel · `, "m"), `${id} ${arm}`);
        assert.match(r.stdout, new RegExp(`^longest +${hm(longestMin(pace))}, 14 min of idle checks included${id === "plus" ? " · a 5-hour pause adds up to 5 h" : ""}$`, "m"), `${id} ${arm}`);
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.equal(hm(125), "2 h 5 min");
  assert.equal(hm(120), "2 h");
  assert.equal(hm(45), "45 min");
});
