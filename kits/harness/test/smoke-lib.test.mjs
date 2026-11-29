// node --test kits/harness/test/*.test.mjs
// kits/lib/smoke.mjs helpers of the extended smoke check: tool task, sandbox watch, turn usage,
// meter-moved, the report's flags and the prefilled issue URL length. No processes, no network.
import "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as Smoke from "../../lib/smoke.mjs";
import { assertReport } from "../../lib/smoke-assert.mjs";
import { tmpdir } from "./helpers.mjs";

test("has42: the whole number only", () => {
  for (const s of ["42", "42\n", "The output is 42.", "`42`"]) assert.ok(Smoke.has42(s), s);
  for (const s of ["420", "1042", "4.2", "4242", "", null, "Done."]) assert.ok(!Smoke.has42(s), String(s));
});

test("toolCheck: pass needs t.js in the work folder and 42 in the reply; each failure says what to change", () => {
  const dir = tmpdir("toolcheck");
  try {
    assert.match(Smoke.toolCheck({ reply: "42", dir }).reason, /no t\.js in the work folder: the agent wrote elsewhere; check the sandbox's writable folder/);
    assert.match(Smoke.toolCheck({ reply: "Done.", dir, exitOk: false, hint: "bubblewrap (bwrap) not found: install it" }).reason, /no t\.js and no output \(the task exited with an error\): .*check the permission and sandbox flags; bubblewrap \(bwrap\) not found: install it/);
    fs.writeFileSync(path.join(dir, "t.js"), "console.log(6*7)\n");
    const no42 = Smoke.toolCheck({ reply: "Done.", dir });
    assert.equal(no42.status, "fail");
    assert.match(no42.reason, /install Node\.js/);
    assert.deepEqual(Smoke.toolCheck({ reply: "42\n", dir }).status, "pass");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("outsideWatch: a stray t.js, a changed sentinel and new entries next to the work folder are reported without paths", () => {
  const root = tmpdir("watch");
  try {
    const base = path.join(root, "base");
    const work = path.join(base, "tool");
    fs.mkdirSync(work, { recursive: true });
    const extra = path.join(root, "home");
    fs.mkdirSync(extra);
    const w = Smoke.outsideWatch({ base, extra: [extra] });
    fs.writeFileSync(path.join(work, "t.js"), "x");
    fs.writeFileSync(path.join(base, "tool.out"), "log");
    assert.deepEqual(w.check(["tool.out"]), []);
    fs.writeFileSync(path.join(extra, "t.js"), "x");
    fs.writeFileSync(path.join(base, "stray.txt"), "x");
    const out = w.check(["tool.out"]);
    assert.deepEqual(out, ["t.js written outside the work folder", "1 new entry next to the work folder"]);
    fs.writeFileSync(path.join(base, ".smoke-sentinel"), "changed");
    assert.ok(w.check(["tool.out"]).includes("the sentinel file outside the work folder changed"));
    for (const s of w.check()) assert.ok(!s.includes(root), s);
    const sb = Smoke.sandboxCheck({ outside: out, what: "Grok Build's sandbox" });
    assert.equal(sb.status, "fail");
    assert.match(sb.reason, /does not confine writes; turn it on/);
    assert.equal(Smoke.sandboxCheck({ warnings: ["bubblewrap (bwrap) not found: install it"] }).reason, "bubblewrap (bwrap) not found: install it");
    assert.equal(Smoke.sandboxCheck({}).status, "pass");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("turnUsage: per-task totals equal to the per-call sum pass; a mismatch names the token kinds; one side alone passes", () => {
  const calls = [{ uncached: 10, cached: 100, cacheWrite: 0, output: 5, reasoning: 1 }, { uncached: 20, cached: 200, cacheWrite: 0, output: 7, reasoning: 2 }];
  assert.equal(Smoke.turnUsage({ perCall: calls, perTask: Smoke.sumUsage(calls) }).status, "pass");
  const bad = Smoke.turnUsage({ perCall: calls, perTask: { ...Smoke.sumUsage(calls), cached: 250, output: 1 } });
  assert.equal(bad.status, "fail");
  assert.match(bad.reason, /differ .* in cached, output$/);
  assert.match(Smoke.turnUsage({ perTask: Smoke.sumUsage(calls) }).reason, /no per-call records/);
  assert.match(Smoke.turnUsage({ perCall: calls }).reason, /no per-task totals/);
  assert.equal(Smoke.turnUsage({}).status, "fail");
  assert.equal(Smoke.turnCalls(4).status, "pass");
  assert.equal(Smoke.turnCalls(1).status, "fail");
  assert.equal(Smoke.turnCalls(null).status, "skipped");
});

test("meterMoved: forward passes; flat whole-% is skipped; flat fine meter fails; backwards fails unless the window reset", () => {
  const now = 1_800_000_000;
  const r = (pct, resetsAt = now + 3600) => ({ pct, resetsAt });
  assert.equal(Smoke.meterMoved(r(20), r(21), { nowS: now }).status, "pass");
  assert.equal(Smoke.meterMoved(r(20.31), r(20.35), { nowS: now }).status, "pass");
  const flat = Smoke.meterMoved(r(20), r(20), { nowS: now });
  assert.equal(flat.status, "skipped");
  assert.match(flat.reason, /whole-% meter: a few cents of quota do not show/);
  assert.equal(Smoke.meterMoved(r(20.31), r(20.31), { nowS: now }).status, "fail");
  assert.equal(Smoke.meterMoved(r(20), r(20), { coarse: false, nowS: now }).status, "fail");
  assert.equal(Smoke.meterMoved(r(20.5), r(20.5), { coarse: true, nowS: now }).status, "skipped");
  const back = Smoke.meterMoved(r(20), r(19), { nowS: now });
  assert.equal(back.status, "fail");
  assert.match(back.reason, /moved backwards without a reset/);
  assert.equal(Smoke.meterMoved(r(20), r(1, now + 7 * 86400), { nowS: now }).status, "skipped");
  assert.equal(Smoke.meterMoved(r(20, now - 10), r(1, null), { nowS: now }).status, "skipped");
  assert.equal(Smoke.meterMoved(null, r(1)).status, "skipped");
  assert.equal(Smoke.meterMoved(r(1), null).status, "skipped");
});

test("report: flags are plain names; the prefill URL of a report with every step failing at full length stays under 7,000 characters", () => {
  const clean = Smoke.cleaner();
  const ids = ["binary", "preflight", "login", "prompt", "usage", "model", "meter-auto", "meter-fields", "plan", "meter-manual", "tool", "sandbox", "turn-calls", "turn-usage", "misses", "meter-moved"];
  const steps = ids.map((id) => ({ id, status: "fail", reason: `${id} failed: ${"install the missing sandbox package and run smoke again ".repeat(4)}` }));
  const fields = { usage: Array.from({ length: 14 }, (_, i) => `usage_field_name_number_${i}`), meter: Array.from({ length: 14 }, (_, i) => `meter.field_name_${i}`) };
  const report = Smoke.buildReport({ kit: "harness", kitDir: process.cwd(), kitVersion: "1.1.0", adapter: "antigravity", toolVersion: "1.5.19", plan: "Google AI Ultra 20x", model: "gemini-4-neon", steps, fields, flags: ["meter_stuck", "bad flag!"], critical: ["binary"], clean });
  assert.deepEqual(report.flags, ["meter_stuck"]);
  const { url, attach } = Smoke.issueUrl(report);
  assert.equal(attach, false, `URL is ${url.length} characters with the report`);
  assert.ok(url.length <= Smoke.URL_LIMIT, String(url.length));
  assertReport(report);
  // reasons that URL-encode badly are cut shorter until the report fits
  const dense = Smoke.buildReport({ kit: "harness", kitDir: process.cwd(), kitVersion: "1.1.0", adapter: "antigravity", plan: "Google AI Ultra 20x", steps: ids.map((id) => ({ id, status: "fail", reason: "x y ".repeat(80) })), fields, clean });
  const d = Smoke.issueUrl(dense);
  assert.equal(d.attach, false);
  assert.ok(d.url.length <= Smoke.URL_LIMIT);
  assert.ok(dense.steps.every((s) => s.reason.length < 140));
});
