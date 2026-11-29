// node --test kits/claude-code/test/*.test.mjs
// Plans without a 5-hour bar (Claude Ultra reports the 7-day bar only): a 5h run is refused up
// front on Ultra, a 5h run on an account whose meter has no 5h bar stops after a few requests, a
// weekly run on Ultra works, and the dry-run file carries today's date. --dry-run backend only.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NO_5H_PLANS, barRefusal, runProbe } from "../scripts/quota-probe.mjs";

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "quota-probe.mjs");
const tmp = tmpdir("qp-bars-test");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function dry(extra) {
  const opts = { model: "claude-opus-5-5", class: "sdk", plan: "max", effort: "low", drive: "guided", meter: "statusline", points: null, precision: 0.1, claude: "claude", "idle-min": 0, "dry-run": true, out: tmp, "session-n": 0, ...extra };
  const saved = console.log;
  console.log = () => {};
  try {
    return await runProbe(opts);
  } finally {
    console.log = saved;
  }
}

test("Ultra has no 5h bar: barRefusal names --bar 7d; other plans and the weekly bar pass", () => {
  assert.ok(NO_5H_PLANS.has("ultra"));
  assert.match(barRefusal("ultra", "5h"), /^Claude Ultra has no 5h bar: run --bar 7d \(Full is not available on this plan\)$/);
  assert.equal(barRefusal("ultra", "7d"), null);
  for (const p of ["pro", "max", "team"]) assert.equal(barRefusal(p, "5h"), null, p);
});

test("CLI: run --bar 5h --plan ultra is refused before any request; --sim-bars needs --dry-run", () => {
  const r = spawnSync(process.execPath, [PROBE, "run", "--dry-run", "--bar", "5h", "--plan", "ultra", "--out", tmp], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Claude Ultra has no 5h bar: run --bar 7d/);
  assert.ok(!/quota-probe 1\./.test(r.stdout), "the run started");
  const s = spawnSync(process.execPath, [PROBE, "run", "--sim-bars", "7d", "--bar", "7d"], { encoding: "utf8" });
  assert.equal(s.status, 1);
  assert.match(s.stderr, /--sim-bars needs --dry-run/);
});

test("weekly run on Ultra: no 5h readings, no 5h wait, every arm measured on the 7d bar", async () => {
  const r = await dry({ bar: "7d", plan: "ultra", arms: ["input", "read", "write1h"] });
  assert.equal(r.header.stop_reason, "all arms measured");
  assert.ok(!r.rows.some((x) => x.t === "meter" && x.bar === "5h"), "a 5h reading on Ultra");
  assert.ok(r.rows.some((x) => x.t === "meter" && x.bar === "7d"));
  assert.deepEqual(r.header.bars.find((b) => b.id === "5h"), { id: "5h", resets_at: null });
  assert.equal(r.segments.filter((s) => s.bar === "7d").length, 3);
});

test("5h run on an account whose meter has no 5h bar: stops after 3 requests and names --bar 7d", async () => {
  const r = await dry({ bar: "5h", arms: ["input", "output"], "sim-bars": "7d" });
  assert.match(r.header.stop_reason, /^no 5h bar on this account: the meter reports only the 7d bar; run --bar 7d$/);
  assert.equal(r.rows.filter((x) => x.t === "req").length, 3);
});

test("the dry-run file carries today's date and simulated: true", async () => {
  const r = await dry({ bar: "7d", arms: ["input"] });
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(path.basename(r.file).startsWith(`${today}-anonymous-dry-run-`), r.file);
  assert.ok(r.header.session_id.startsWith(today), r.header.session_id);
  assert.equal(r.header.simulated, true);
  const first = r.rows.find((x) => x.t === "req");
  assert.equal(first.ts.slice(0, 10) >= today, true, first.ts);
});
