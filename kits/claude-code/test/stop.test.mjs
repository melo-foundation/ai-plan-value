// node --test kits/claude-code/test/*.test.mjs
// The shared stopping rule (kits/lib/cycles.mjs) applied per arm by quota-probe.mjs, on its
// --dry-run backend (the fitter's simulated meter, QW.simMeter): whole-% and decimal meters, the
// cap split evenly over the arms, and the fitter's anchor rule (scripts/fit-quota-weights.mjs
// sessionSegments: valid anchors, ≥ 1 point per segment) on the files the runs write.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as QW from "../../../scripts/fit-quota-weights.mjs";
import { armCap, runProbe } from "../scripts/quota-probe.mjs";
import { CAP_SLACK_PP } from "../../lib/cycles.mjs";

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "quota-probe.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qp-stop-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ARMS = { "5h": ["input", "output", "read", "write1h", "write5m"], "7d": ["input", "read", "write1h"] };

/** One dry run, quiet. */
async function dry({ bar, cls = "sdk", plan = "max", resolution = 1, extra = {} }) {
  const opts = { model: "claude-opus-5-5", bar, class: cls, plan, effort: "low", drive: "guided", meter: "statusline", points: null, precision: 0.1, arms: ARMS[bar], claude: "claude", "idle-min": 0, "dry-run": true, out: tmp, "session-n": 0, "sim-resolution": resolution, ...extra };
  const saved = console.log;
  console.log = () => {};
  try {
    return await runProbe(opts);
  } finally {
    console.log = saved;
  }
}

/** The fitter's segments of a dry-run file per arm, on the bar under test. */
function segmentsByArm(r) {
  const out = {};
  for (const s of r.segments.filter((x) => x.bar === r.header.bar_under_test)) (out[s.arm] ||= []).push(s);
  return out;
}

test("armCap: 10 pp on whole-% meters, 5 pp on decimal ones, split evenly over the arms", () => {
  assert.deepEqual(armCap(null, [30, 31], 3), { total: 10, share: 3, whole: true });
  assert.deepEqual(armCap(null, [30, 31], 5), { total: 10, share: 2, whole: true });
  assert.deepEqual(armCap(null, [30.2, 31], 3), { total: 5, share: 1.67, whole: false });
  assert.deepEqual(armCap(null, [30.2, 31], 5), { total: 5, share: 1, whole: false });
  // --max-pct overrides; a whole-% share never drops below the warm-up tick + 1 fitter point
  assert.deepEqual(armCap(6, [30, 31], 5), { total: 6, share: 2, whole: true });
  assert.deepEqual(armCap(6, [30.5], 5), { total: 6, share: 1.2, whole: false });
});

test("whole-% 5h meter: every arm stops at its 2 pp share; the fitter gets one anchored segment per arm", async () => {
  const r = await dry({ bar: "5h" });
  const rule = r.header.stop_rule;
  assert.equal(r.header.meter_resolution, 1);
  assert.equal(rule.maxPct, 10);
  assert.equal(rule.armMaxPct, 2);
  const segs = segmentsByArm(r);
  for (const arm of ARMS["5h"]) {
    const a = rule.arms[arm];
    assert.ok(a, `${arm}: no rule record`);
    assert.match(a.reason, /cap reached|precision reached/, `${arm}: ${a.reason}`);
    assert.ok(a.measuredPp >= 1, `${arm}: ${a.measuredPp} points after the first anchor`);
    assert.ok(a.usedPp <= rule.armMaxPct + CAP_SLACK_PP + 1 + 1e-9, `${arm}: used ${a.usedPp}`);
    assert.equal(segs[arm]?.length, 1, `${arm}: ${segs[arm]?.length ?? 0} fitter segments`);
    assert.ok(segs[arm][0].y >= 1 && segs[arm][0].boundary.every((c) => c <= QW.T.anchorMaxPoints), `${arm}: segment ${JSON.stringify(segs[arm][0].boundary)}`);
  }
  // the arms without a corpus write stay inside the even split
  for (const arm of ["input", "output", "write1h", "write5m"]) assert.ok(rule.arms[arm].usedPp <= rule.armMaxPct + 1e-9, `${arm}: used ${rule.arms[arm].usedPp}`);
});

test("whole-% 7d meter: 3 arms × 3 pp; the fitter gets one anchored segment per arm", async () => {
  const r = await dry({ bar: "7d", cls: "interactive" });
  const rule = r.header.stop_rule;
  assert.equal(rule.armMaxPct, 3);
  const segs = segmentsByArm(r);
  const total = ARMS["7d"].reduce((s, arm) => s + rule.arms[arm].usedPp, 0);
  assert.ok(total <= rule.maxPct + 1e-9, `used ${total} pp of ${rule.maxPct}`);
  for (const arm of ARMS["7d"]) assert.equal(segs[arm]?.length, 1, `${arm}: ${segs[arm]?.length ?? 0} fitter segments`);
});

for (const [bar, plan, share] of [["5h", "max", 1], ["7d", "pro", 1.67]]) {
  test(`decimal ${bar} meter (${plan}): arms stop at ±10% at a valid anchor ≥ 1 point after the first; one segment per arm`, async () => {
    const r = await dry({ bar, plan, resolution: 0.01 });
    const rule = r.header.stop_rule;
    assert.equal(r.header.meter_resolution, 0.01);
    assert.equal(rule.maxPct, 5);
    assert.equal(rule.armMaxPct, share);
    const segs = segmentsByArm(r);
    for (const arm of ARMS[bar]) {
      const a = rule.arms[arm];
      assert.equal(a.reached, true, `${arm}: ${a.reason} ±${a.halfWidth}`);
      assert.ok(a.halfWidth <= 0.1, `${arm}: ±${a.halfWidth}`);
      assert.ok(a.cycles >= 2, `${arm}: ${a.cycles} cycles`);
      assert.ok(a.measuredPp >= 1, `${arm}: ${a.measuredPp} points after the first anchor`);
      assert.equal(segs[arm]?.length, 1, `${arm}: ${segs[arm]?.length ?? 0} fitter segments`);
      assert.ok(segs[arm][0].y >= 1, `${arm}: segment of ${segs[arm][0].y} points`);
    }
  });
}

test("--points overrides the rule: a fixed number of anchored points per arm", async () => {
  const r = await dry({ bar: "5h", extra: { points: 2 } });
  assert.equal(r.header.points_per_arm, 2);
  assert.equal(r.header.stop_rule, null);
  const segs = segmentsByArm(r);
  for (const arm of ARMS["5h"]) assert.ok(segs[arm]?.[0]?.y >= 2, `${arm}: ${segs[arm]?.[0]?.y} points`);
});

test("CLI: --dry-run prints the rule; --points with --max-pct is refused", () => {
  const run = (args) => spawnSync(process.execPath, [PROBE, "run", "--dry-run", "--out", tmp, ...args], { encoding: "utf8" });
  const a = run(["--bar", "5h", "--class", "sdk", "--arms", "input,output"]);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /stop: each arm from its first valid anchor tick on the 5h bar, cycles of 1 request; stops at a valid anchor tick after a cycle when its \$\/point is within ±10% \(2\+ cycles\), or at its cap: \+10 pp ÷ 2 arms = \+5 pp each on a whole-% meter, \+5 ÷ 2 = \+2\.5 on a decimal one/);
  const b = run(["--bar", "5h", "--max-pct", "4", "--arms", "input"]);
  assert.match(b.stdout, /\+4 pp ÷ 1 arms = \+4 pp each on a whole-% meter, \+4 on a decimal one/);
  const c = run(["--points", "3", "--max-pct", "4"]);
  assert.equal(c.status, 1);
  assert.match(c.stderr, /--points and --max-pct: pass one/);
});
