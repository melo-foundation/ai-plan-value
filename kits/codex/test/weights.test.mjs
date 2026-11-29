// node --test kits/codex/test/*.test.mjs
// Token weights: joint fit of the cache / input / output / reasoning arms, holdout check on A and
// B, 5h vs weekly; fake codex runs of every arm and the weights command.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as RF from "../scripts/rollout-fit.mjs";
import * as WT from "../scripts/weights.mjs";
import * as TW from "../../lib/token-weights.mjs";
import { armKey, pacing, resumeArgs, WEEKLY_CAP } from "../scripts/codex-quota.mjs";
import { planById } from "../scripts/plans.mjs";
import { cacheFirst, cacheTurn, inputPrompt, outputPrompt, reasoningPrompt, armWorkloadHash } from "../workload/arms.mjs";
import { simulateArms } from "./weights-sim.mjs";
import { PRICES } from "./sim.mjs";
import { ARM_POINTS_5H, ARM_POINTS_WEEKLY } from "../../lib/stop.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const FAKE = path.join(here, "fake-codex.mjs");
const REAL_PRICES = JSON.parse(fs.readFileSync(path.join(here, "..", "prices.json"), "utf8"));
const cli = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 300000 });
const TRUE_W = { input: 1, cached: 3, output: 1, reasoning: 1.5 };

function fitSim(opts) {
  const sim = simulateArms(opts);
  const runs = sim.map((r) => WT.runFromSessions({ tag: r.tag, arm: r.arm, sessions: r.sessions, prices: PRICES, model: "gpt-6.2-sol", root: r.root }));
  return WT.fitRuns({ runs, model: "gpt-6.2-sol", plan: planById("plus"), prices: PRICES, boot: 300, seed: opts.seed ?? 1 });
}

test("simulated meter, cached 3× and reasoning 1.5×: weights recovered inside their intervals over seeds; holdouts A and B inside", () => {
  let covered = 0;
  let intervals = 0;
  let holdInside = 0;
  let holdouts = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const r = fitSim({ seed });
    for (const w of ["5h", "weekly"]) {
      const x = r.windows[w];
      assert.ok(x.usable, `${seed} ${w}: ${x.reason}`);
      assert.deepEqual(x.weights.input, { est: 1, fixed: true, identified: true, role: "reference" });
      for (const k of ["cached", "output", "reasoning"]) {
        const v = x.weights[k];
        assert.ok(v.identified, `${seed} ${w} ${k} not identified`);
        const tol = w === "5h" ? 0.06 : 0.12;
        assert.ok(Math.abs(v.est / TRUE_W[k] - 1) <= tol, `${seed} ${w} ${k}: ${v.est} vs ${TRUE_W[k]}`);
        assert.ok(v.ci95[0] < v.est && v.est < v.ci95[1]);
        intervals++;
        if (v.ci95[0] <= TRUE_W[k] && v.ci95[1] >= TRUE_W[k]) covered++;
      }
      // scale: $/pp at weight 1
      const beta = w === "5h" ? 0.11 : 0.66;
      assert.ok(Math.abs(x.scale.usdPerUnit / beta - 1) < 0.08, `${seed} ${w} scale ${x.scale.usdPerUnit}`);
      for (const h of x.holdout) {
        assert.ok(h.usable, h.reason);
        holdouts++;
        if (h.inside) holdInside++;
        assert.ok(Math.abs(Math.log(h.ratio.est)) < 0.06, `${seed} ${w} ${h.tag} ratio ${h.ratio.est}`);
        // where API prices miss by > 10% (run A: 80% cached tokens), the weights predict better
        if (Math.abs(Math.log(h.apiPriceRatio.est)) > 0.1) assert.ok(Math.abs(Math.log(h.ratio.est)) < Math.abs(Math.log(h.apiPriceRatio.est)), `${h.tag}: ${h.ratio.est} vs API ${h.apiPriceRatio.est}`);
      }
    }
    assert.equal(r.windowsCompared.comparable, true);
    assert.deepEqual(Object.keys(r.windowsCompared.kinds).sort(), ["cached", "output", "reasoning"]);
  }
  assert.ok(covered / intervals >= 0.9, `coverage ${covered}/${intervals}`);
  assert.ok(holdInside / holdouts >= 0.9, `holdouts inside ${holdInside}/${holdouts}`);
});

test("two sets pooled, 3% arm-level noise, 8 points of the 5h meter per arm: pooled 95% intervals cover the weights in ≥ 90%; a single set is widened and flagged", () => {
  const ARMS4 = (s) => ["cache", "input", "output", "reasoning"].map((arm) => ({ arm, tag: `${arm}-${s}`, targetPp: 1.35 }));
  const fitOne = (seed) => {
    const sim = simulateArms({ seed, arms: ARMS4(seed), armNoise: 0.03 });
    const runs = sim.map((r) => WT.runFromSessions({ tag: r.tag, arm: r.arm, sessions: r.sessions, prices: PRICES, model: "gpt-6.2-sol", root: r.root }));
    return { set: `s${seed}`, windows: TW.setSummary({ "5h": TW.fitWindow({ runs, kinds: WT.KINDS, ref: WT.REF, window: "5h", boot: 60, seed }) }) };
  };
  let hit = 0;
  let n = 0;
  let hitSingle = 0;
  let nSingle = 0;
  for (let pair = 0; pair < 12; pair++) {
    const a = fitOne(100 + 2 * pair);
    const b = fitOne(101 + 2 * pair);
    const p = TW.poolSets([a, b], { kinds: WT.KINDS }).windows["5h"];
    assert.deepEqual([p.sets, p.singleSet, p.df], [2, false, 3]);
    const one = TW.poolSets([a], { kinds: WT.KINDS }).windows["5h"];
    assert.deepEqual([one.sets, one.singleSet, one.assumedArmSd], [1, true, 0.03]);
    for (const k of ["cached", "output", "reasoning"]) {
      const v = p.weights[k];
      n++;
      if (v.ci95[0] <= TRUE_W[k] && TRUE_W[k] <= v.ci95[1]) hit++;
      // never narrower than the fits' own intervals
      const own = [a, b].map((s) => Math.log(s.windows["5h"].weights[k].ci95[1] / s.windows["5h"].weights[k].est));
      assert.ok(v.lnHalf >= Math.sqrt((own[0] ** 2 + own[1] ** 2) / 2 / 2) * 0.999, k);
      const o = one.weights[k];
      const fitH = Math.max(Math.log(a.windows["5h"].weights[k].est / a.windows["5h"].weights[k].ci95[0]), Math.log(a.windows["5h"].weights[k].ci95[1] / a.windows["5h"].weights[k].est));
      assert.ok(Math.abs(o.lnHalf - Math.hypot(fitH, 1.96 * Math.SQRT2 * 0.03)) < 1e-4, `single set widened by the assumed term: ${k}`);
      nSingle++;
      if (o.ci95[0] <= TRUE_W[k] && TRUE_W[k] <= o.ci95[1]) hitSingle++;
    }
  }
  assert.ok(hit / n >= 0.9, `pooled coverage ${hit}/${n}`);
  assert.ok(hitSingle / nSingle >= 0.85, `single-set coverage ${hitSingle}/${nSingle}`);
});

test("poolSets, poolResults: set ids kept across files (#2 on a repeat), plans and models never mixed; subsidyByMix anchors a mix on a run", () => {
  const set = (id, c) => ({ set: id, windows: { "5h": { usable: true, weights: { input: { est: 1, fixed: true }, cached: { est: c, ci95: [c * 0.95, c * 1.05], identified: true }, output: { est: 1, ci95: [0.95, 1.05], identified: true }, reasoning: { est: 1.5, ci95: [1.4, 1.6], identified: true } }, scale: { usdPerUnit: 0.1, ci95: [0.095, 0.105] } }, weekly: { usable: false } } });
  const r = TW.poolResults([{ plan: "plus", model: "m", sets: [set("2026-11-28", 2.8)], file: "a.json" }, { plan: "plus", model: "m", sets: [set("2026-11-28", 3.2)], file: "b.json" }], { kinds: WT.KINDS });
  assert.deepEqual(r.setsIn.map((s) => s.set), ["2026-11-28", "2026-11-28#2"]);
  const w = r.pooled.windows["5h"];
  assert.ok(Math.abs(w.weights.cached.est - Math.sqrt(2.8 * 3.2)) < 1e-9, "geometric mean over sets");
  assert.equal(w.sets, 2);
  assert.equal(r.pooled.windows.weekly.usable, false);
  assert.throws(() => TW.poolResults([{ plan: "plus", model: "m", sets: [set("a", 3)] }, { plan: "pro-20x", model: "m", sets: [set("b", 3)] }]), /different plans/);
  assert.throws(() => TW.poolResults([{ plan: "plus", model: "m" }]), /no sets/);
  const mix = { shares: [0.5, 0, 0.5, 0] };
  const s = TW.subsidyByMix({ window: w, kinds: WT.KINDS, anchors: [{ tag: "A", arm: "A", mix: [0, 1, 0, 0], subsidy: { est: 10, ci95: [9, 11] } }], mixes: { half: mix } });
  const use = 0.5 * 1 + 0.5 * 1;
  assert.ok(Math.abs(s.mixes.half.byAnchor[0].est - (10 * w.weights.cached.est) / use) < 1e-9);
  assert.ok(s.mixes.half.byAnchor[0].ci95[0] < 9 * w.weights.cached.est && s.mixes.half.byAnchor[0].ci95[1] > 11 * w.weights.cached.est, "the anchor's interval and the weights' both carried");
  const m = WT.mixesFor({ input: 2, output: 10 }, [{ tag: "B", arm: "B", mix: [0.5, 0, 0.25, 0.25] }]);
  assert.deepEqual(m["3:1"].shares.map((x) => Math.round(x * 1000) / 1000), [0.375, 0, 0.313, 0.313, 0]);
  assert.deepEqual(m.aa.shares, [0.5, 0, 0.25, 0.25]);
});

test("simulated meter at API prices: every weight 1; 5h and weekly agree", () => {
  const r = fitSim({ seed: 11, weight: { input: 1, cached: 1, output: 1, reasoning: 1 } });
  for (const w of ["5h", "weekly"]) for (const k of ["cached", "output", "reasoning"]) {
    const v = r.windows[w].weights[k];
    assert.ok(v.ci95[0] <= 1 && v.ci95[1] >= 1, `${w} ${k} ${v.est} ${v.ci95}`);
  }
  assert.equal(r.windowsCompared.same, true);
  for (const h of r.windows["5h"].holdout) assert.ok(h.inside, `${h.tag} ${h.ratio.est}`);
});

test("5h and weekly weighting cached input differently: the comparison says so", () => {
  const r = fitSim({ seed: 3, weight: { "5h": { cached: 1 }, weekly: { cached: 3 } } });
  assert.ok(Math.abs(r.windows["5h"].weights.cached.est - 1) < 0.1);
  assert.ok(Math.abs(r.windows.weekly.weights.cached.est - 3) < 0.4);
  assert.equal(r.windowsCompared.kinds.cached.same, false);
  assert.equal(r.windowsCompared.same, false);
  assert.ok(r.flags.some((f) => f.code === "windows_differ"));
});

test("an arm missing, or a kind below 5% of every fit run: held at 1, not identified", () => {
  const sim = simulateArms({ seed: 2, arms: [{ arm: "A", tag: "A1", targetPp: 12 }, { arm: "cache", tag: "c1", targetPp: 3 }, { arm: "input", tag: "i1", targetPp: 3 }, { arm: "output", tag: "o1", targetPp: 3 }] });
  const runs = sim.map((r) => WT.runFromSessions({ tag: r.tag, arm: r.arm, sessions: r.sessions, prices: PRICES, model: "gpt-6.2-sol" }));
  const r = WT.fitRuns({ runs, model: "gpt-6.2-sol", prices: PRICES, boot: 50 });
  assert.equal(r.windows["5h"].weights.reasoning.est, null);
  assert.equal(r.windows["5h"].weights.reasoning.held, 1);
  assert.ok(r.flags.some((f) => f.code === "arm_missing" && /reasoning/.test(f.detail)));
});

test("kindUsd splits a call into uncached, cached, visible output, reasoning and within-turn miss at API prices", () => {
  const p = { input: 2, cachedInput: 0.1, output: 10 };
  const k = WT.kindUsd({ input: 10000, cached: 8000, output: 3000, reasoning: 1000 }, true, p);
  assert.deepEqual(k.tokens, [2000, 8000, 2000, 1000, 0]);
  assert.deepEqual(k.usd.map((x) => Math.round(x * 1e6) / 1e6), [0.004, 0.0008, 0.02, 0.01, 0]);
  // output_tokens without reasoning
  assert.deepEqual(WT.kindUsd({ input: 100, cached: 0, output: 50, reasoning: 30 }, false, p).tokens, [100, 0, 50, 30, 0]);
  // misses come out of uncached input, priced at the input rate, never above it
  const m = WT.kindUsd({ input: 10000, cached: 8000, output: 3000, reasoning: 1000 }, true, p, 1500);
  assert.deepEqual(m.tokens, [500, 8000, 2000, 1000, 1500]);
  assert.equal(Math.round(m.usd[4] * 1e6) / 1e6, 0.003);
  assert.deepEqual(WT.kindUsd({ input: 100, cached: 50, output: 1, reasoning: 0 }, true, p, 900).tokens, [0, 50, 1, 0, 50]);
});

test("runFromSessions: readings carry the $ vector through the call (lag 0) and before it (lag 1); repeated calls dropped", () => {
  const sim = simulateArms({ seed: 1, arms: [{ arm: "input", tag: "i", targetPp: 1 }] });
  const s = sim[0].sessions;
  const once = WT.runFromSessions({ tag: "i", arm: "input", sessions: s, prices: PRICES, model: "gpt-6.2-sol" });
  const twice = WT.runFromSessions({ tag: "i", arm: "input", sessions: [...s, ...s.map((x) => ({ ...x, file: `${x.file}.copy` }))], prices: PRICES, model: "gpt-6.2-sol" });
  assert.equal(once.role, "fit");
  assert.equal(twice.calls, once.calls);
  assert.deepEqual(twice.usd, once.usd);
  const r0 = once.windows.weekly[0];
  assert.ok(r0.ref[0][0] > 0 && r0.ref[1].every((x) => x === 0));
  assert.equal(WT.runFromSessions({ tag: "a", arm: "A", sessions: s, prices: PRICES, model: "gpt-6.2-sol" }).role, "holdout");
});

test("arm prompts: generated from the tag, cache turns short, input unique from the first line", () => {
  assert.equal(cacheFirst("t"), cacheFirst("t"));
  assert.notEqual(cacheFirst("t"), cacheFirst("u"));
  assert.ok(cacheFirst("t").length > 100000);
  assert.ok(cacheTurn("t", 5).length < 200);
  assert.notEqual(inputPrompt("t", 0).split("\n")[0], inputPrompt("t", 1).split("\n")[0]);
  assert.ok(inputPrompt("t", 0).length > 80000);
  assert.match(outputPrompt("t", 0), /Write exactly 400 numbered lines/);
  assert.ok(reasoningPrompt("t", 0).length < 400);
  assert.match(armWorkloadHash(), /^[0-9a-f]{16}$/);
  assert.equal(armKey("a"), "A");
  assert.equal(armKey("Cache"), "cache");
  assert.equal(armKey("x"), null);
  const ra = resumeArgs({ sessionId: "sid-1", model: "gpt-6.2-sol", effort: "low", lastFile: null });
  assert.ok(!ra.some((x) => /web_search/.test(x)), "web search stays at the Codex default");
  assert.deepEqual(ra.slice(0, 2), ["exec", "resume"]);
  assert.deepEqual(ra.slice(-2), ["sid-1", "-"]);
  assert.ok(ra.includes('sandbox_mode="read-only"'));
});

test("pacing: weight arms spend a fixed budget: 8 points of the 5h meter on Plus (≈ 1.25 weekly), 3 weekly points on Pro", () => {
  const plus = planById("plus");
  for (const arm of ["cache", "input", "output", "reasoning"]) {
    const p = pacing({ arm, plan: plus, model: "gpt-6.2-sol", prices: REAL_PRICES });
    assert.deepEqual([p.stopWindow, p.armPoints, p.est.pp5h], ["5h", ARM_POINTS_5H, ARM_POINTS_5H], arm);
    assert.ok(Math.abs(p.est.pp - ARM_POINTS_5H / 6.4) < 0.01, `${arm} ${p.est.pp}`);
    const pro = pacing({ arm, plan: planById("pro-20x"), model: "gpt-6.2-sol", prices: REAL_PRICES });
    assert.deepEqual([pro.stopWindow, pro.armPoints, pro.est.pp], ["weekly", ARM_POINTS_WEEKLY, ARM_POINTS_WEEKLY], arm);
    assert.equal(pacing({ arm, plan: plus, model: "gpt-6.2-sol", prices: REAL_PRICES, armPoints: 4 }).est.pp5h, 4);
  }
  // a set of four arms on Plus: 4 × 8 / 6.4 = 5 weekly points before idle checks
  const set = ["cache", "input", "output", "reasoning"].reduce((a, arm) => a + pacing({ arm, plan: plus, model: "gpt-6.2-sol", prices: REAL_PRICES }).est.pp, 0);
  assert.ok(Math.abs(set - 5) < 0.05, String(set));
});

// ---------------------------------------------------------------------------------------------
// fake codex runs of every arm, then the weights command
// ---------------------------------------------------------------------------------------------

test("fake codex: every arm runs; the cache arm is mostly cache hits; weights recovers the fake's weights and predicts A and B", () => {
  const tmp = tmpdir("codex-weights");
  const scratch = path.join(tmp, "scratch");
  // each run on its own fake account state (5h stays below its pause), one meter scale
  const env = (name) => {
    const home = path.join(tmp, `home-${name}`);
    fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
    return { CODEX_HOME: home, CODEX_QUOTA_SCRATCH: scratch, FAKE_CODEX_WEIGHTS: JSON.stringify({ cached: 3, reasoning: 1.5 }), FAKE_CODEX_BETA: JSON.stringify({ "5h": 0.05, weekly: 0.15 }), FAKE_CODEX_TAIL_MS: "20" };
  };
  try {
    // A and B on the shared rule (±10% of weekly $/pp, or the weekly pp cap); the weight arms on
    // the fixed 8-point budget of the 5h meter, cap only
    // the fake's cache weight 3 at its scale leaves the two streams' first calls half the cache
    // arm's API $ at 8 points: 16 keeps the arm cache-dominated (and exercises --arm-points)
    const plan = [["cache", ["--arm-points", "16"]], ["input", []], ["output", []], ["reasoning", []], ["A", []], ["B", []]];
    const WEIGHT = ["cache", "input", "output", "reasoning"];
    for (const [arm, extra] of plan) {
      const r = cli(["run", "--arm", arm, "--tag", `f-${arm}`, "--codex", FAKE, "--idle-min", "0", "--settle-min", "0", "--force", ...(WEIGHT.includes(arm) ? ["--set", "s1"] : []), ...extra], env(arm));
      assert.equal(r.status, 0, `${arm}\n${r.stderr}\n${r.stdout.slice(-2000)}`);
      const m = JSON.parse(fs.readFileSync(path.join(scratch, "runs", `f-${arm}`, "manifest.json"), "utf8"));
      assert.equal(m.stopRule.cycleLength, { A: 20, B: 1, reasoning: 3 }[arm] ?? 1, arm);
      if (WEIGHT.includes(arm)) {
        const pts = arm === "cache" ? 16 : ARM_POINTS_5H;
        assert.equal(m.stopReason, `+${pts} pp cap reached`, `${arm} ${JSON.stringify(m.stopRule)}`);
        assert.deepEqual([m.set, m.stopRule.capOnly, m.stopRule.stopWindow, m.stopRule.fineWindow, m.stopRule.reached], ["s1", true, "5h", "weekly", false], arm);
        assert.ok(m.stopRule.usedPp >= pts && m.stopRule.usedPp <= pts + 1 + m.parallel, `${arm} ${JSON.stringify(m.stopRule)}`);
        assert.doesNotMatch(r.stdout, /low precision/);
        assert.doesNotMatch(r.stdout, / h cap reached/);
      } else {
        // the weekly meter decides: ±10% or the weekly pp cap
        assert.ok(["precision reached", `+${WEEKLY_CAP} pp cap reached`].includes(m.stopReason), `${arm} ${m.stopReason} ${JSON.stringify(m.stopRule)}`);
        // a precision stop: ±10% over 2+ whole cycles of the arm (A: 20 tasks, B: 1)
        if (m.stopRule.reached) assert.ok(m.stopRule.halfWidth <= 0.1 && m.stopRule.estimate.cycles >= 2, `${arm} ${JSON.stringify(m.stopRule)}`);
        assert.ok(m.stopRule.usedPp <= WEEKLY_CAP + 1 + m.parallel, `${arm} ${JSON.stringify(m.stopRule)}`);
        assert.equal(m.stopRule.fineWindow, "5h");
        assert.equal(m.stopRule.stopWindow, "weekly");
        assert.equal(m.set, undefined);
      }
      assert.equal(m.arm, arm);
      if (arm === "cache") {
        assert.equal(m.cacheMode, "resume");
        assert.ok(m.tasks.filter((t) => t.resumed).length >= m.tasks.length - m.parallel, "every call after a stream's first resumes its session");
        assert.ok(m.tasks.filter((t) => t.resumed).every((t) => t.cachedShare > 0.95), "resumed calls are cache hits");
      }
      if (["cache", "input", "output", "reasoning"].includes(arm)) assert.equal(m.workload.version, "arms-1");
    }
    const w = cli(["weights", "--runs", plan.map(([a]) => `f-${a}`).join(","), "--boot", "200"], { CODEX_HOME: path.join(tmp, "home-cache"), CODEX_QUOTA_SCRATCH: scratch });
    assert.equal(w.status, 0, w.stderr + w.stdout);
    const out = JSON.parse(fs.readFileSync(path.join(scratch, "results", "weights-plus-gpt-6.2-sol.json"), "utf8"));
    assert.equal(out.schema, "codex-quota.weights/1");
    const byTag = Object.fromEntries(out.runs.map((r) => [r.tag, r]));
    assert.ok(byTag["f-cache"].cachedShareOfInput > 0.9, `cache arm cached share ${byTag["f-cache"].cachedShareOfInput}`);
    assert.ok(byTag["f-cache"].apiShare.cached > 0.5, `cached $ share ${byTag["f-cache"].apiShare.cached}`);
    assert.ok(byTag["f-input"].apiShare.input > 0.8);
    assert.ok(byTag["f-output"].apiShare.output > 0.7);
    assert.ok(byTag["f-reasoning"].apiShare.reasoning > 0.7);
    assert.equal(byTag["f-A"].role, "holdout");
    assert.equal(byTag["f-B"].role, "holdout");
    assert.ok(!out.flags.some((f) => f.code === "cache_low"));
    const x = out.windows["5h"];
    assert.ok(x.usable, x.reason);
    assert.ok(Math.abs(x.weights.cached.est / 3 - 1) < 0.15, `cached ${x.weights.cached.est}`);
    assert.ok(Math.abs(x.weights.reasoning.est / 1.5 - 1) < 0.15, `reasoning ${x.weights.reasoning.est}`);
    assert.ok(Math.abs(x.weights.output.est - 1) < 0.15, `output ${x.weights.output.est}`);
    for (const h of x.holdout) assert.ok(h.usable && Math.abs(Math.log(h.ratio.est)) < 0.1, `${h.tag} ${JSON.stringify(h.ratio)}`);
    // the arms stopped on the 5h meter: a weekly window short of steps is info, not an error
    if (!out.windows.weekly.usable) assert.ok(out.flags.some((f) => f.code === "window_unusable" && f.severity === "info" && /^weekly/.test(f.detail)));
    assert.ok(!out.flags.some((f) => f.severity === "error"), JSON.stringify(out.flags));
    assert.match(w.stdout, /weights · ChatGPT Plus · gpt-6\.2-sol/);
    assert.match(w.stdout, /holdout f-A/);
    // one set: pooled with the assumed 3% arm-level term, flagged single_set, never "reached"
    assert.deepEqual(out.sets.map((s) => [s.set, s.runs.length]), [["s1", 4]]);
    assert.deepEqual(byTag["f-cache"].set, "s1");
    const p5 = out.pooled.windows["5h"];
    assert.deepEqual([p5.sets, p5.singleSet, p5.assumedArmSd], [1, true, 0.03]);
    for (const k of ["cached", "output", "reasoning"]) {
      const lnJ = Math.log(x.weights[k].ci95[1] / x.weights[k].est);
      assert.ok(p5.weights[k].lnHalf >= Math.hypot(lnJ, 1.96 * Math.SQRT2 * 0.03) - 1e-3, `${k} ${p5.weights[k].lnHalf} vs ${lnJ}`);
    }
    assert.ok(out.flags.some((f) => f.code === "single_set" && f.severity === "info"));
    assert.ok(!out.flags.some((f) => f.code === "arm_low_precision"), "cap-only arms report no precision of their own");
    assert.equal(out.precision.reached, false);
    assert.equal(out.precision.sets, 1);
    assert.match(w.stdout, /pooled 5h · 1 set \(single_set\)/);
    assert.match(w.stdout, /precision target ±10% · 1 set · not reached · 5h worst ±[\d.]+%/);
    // subsidies of the 3:1, AA Intelligence (run B) and agentic (run A) mixes, anchored on A and B
    assert.deepEqual(Object.keys(out.subsidyByMix.mixes).sort(), ["3:1", "aa", "agentic"]);
    assert.deepEqual(out.subsidyByMix.anchors.sort(), ["f-A", "f-B"]);
    const aaFromB = out.subsidyByMix.mixes.aa.byAnchor.find((b) => b.tag === "f-B");
    assert.ok(Math.abs(aaFromB.ratio - 1) < 1e-9, "a mix anchored on its own run is that run's subsidy");
    assert.match(w.stdout, /subsidy by mix · 5h weights · anchored on/);

    // the same runs found through --runs-dir from another results folder; A and B as explicit holdouts
    const other = path.join(tmp, "other");
    const w2 = cli(["weights", "--runs", "f-cache,f-input,f-output,f-reasoning", "--holdout", "f-A,f-B", "--runs-dir", path.join(scratch, "runs"), "--boot", "50", "--out", path.join(tmp, "w2.json")], { CODEX_HOME: path.join(tmp, "home-cache"), CODEX_QUOTA_SCRATCH: other });
    assert.equal(w2.status, 0, w2.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "w2.json"), "utf8")).runs.length, 6);

    // two result files pooled (as from two contributors): a repeated set id gets #2
    const wp = cli(["weights", "--pool", `${path.join(scratch, "results", "weights-plus-gpt-6.2-sol.json")},${path.join(tmp, "w2.json")}`], { CODEX_QUOTA_SCRATCH: scratch });
    assert.equal(wp.status, 0, wp.stderr);
    const pooled = JSON.parse(fs.readFileSync(path.join(scratch, "results", "weights-plus-gpt-6.2-sol-pooled.json"), "utf8"));
    assert.equal(pooled.schema, "codex-quota.weights-pooled/1");
    assert.deepEqual(pooled.setsIn.map((s) => s.set), ["s1", "s1#2"]);
    assert.deepEqual([pooled.pooled.windows["5h"].sets, pooled.pooled.windows["5h"].singleSet], [2, false]);
    assert.ok(!pooled.flags.some((f) => f.code === "single_set"));
    assert.equal(pooled.precision.sets, 2);
    assert.match(wp.stdout, /pooled 5h · 2 sets/);

    // no cache hits: flagged
    const nc = { ...env("nocache"), FAKE_CODEX_NO_CACHE: "1" };
    const r = cli(["run", "--arm", "cache", "--tag", "f-nocache", "--codex", FAKE, "--idle-min", "0", "--settle-min", "0", "--force", "--arm-points", "2"], nc);
    assert.equal(r.status, 0, r.stderr);
    const w3 = cli(["weights", "--runs", "f-nocache,f-input", "--boot", "20", "--out", path.join(tmp, "w3.json")], { CODEX_HOME: nc.CODEX_HOME, CODEX_QUOTA_SCRATCH: scratch });
    assert.equal(w3.status, 0, w3.stderr);
    assert.ok(JSON.parse(fs.readFileSync(path.join(tmp, "w3.json"), "utf8")).flags.some((f) => f.code === "cache_low"));

    // analyse --dir reads a sessions folder recursively and keeps --root
    const a = cli(["analyse", "--dir", path.join(tmp, "home-input", "sessions"), "--root", path.join(scratch, "work", "f-input"), "--plan", "plus", "--out", path.join(tmp, "dir.json")], { CODEX_QUOTA_SCRATCH: scratch });
    assert.equal(a.status, 0, a.stderr);
    const ad = JSON.parse(fs.readFileSync(path.join(tmp, "dir.json"), "utf8"));
    assert.equal(ad.run.calls, byTag["f-input"].calls);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("weights: a run tag that exists nowhere, or no fit run, fails with what to pass", () => {
  const tmp = tmpdir("codex-weights");
  try {
    const r = cli(["weights", "--runs", "nope-1"], { CODEX_HOME: path.join(tmp, "h"), CODEX_QUOTA_SCRATCH: tmp });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /run nope-1 not found .* pass --runs-dir/);
    const r2 = cli(["weights"], { CODEX_QUOTA_SCRATCH: tmp });
    assert.equal(r2.status, 1);
    assert.match(r2.stderr, /weights --runs/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("compareWindows: windows without data are not comparable", () => {
  assert.equal(TW.compareWindows({ usable: false, window: "5h" }, { usable: true, window: "weekly" }, WT.KINDS).comparable, false);
  assert.equal(RF.MIN_STEPS, TW.MIN_STEPS);
});
