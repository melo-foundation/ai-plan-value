// node --test kits/harness/test/*.test.mjs
// start and status (kits/lib/detach.mjs) in the harness kit: arm A, or arm A then arm B, on the
// next free tags; a typed-in meter refused; the launching harness session set aside
// (launched_from_tool) while a non-ancestor session still refuses. Fakes only, no calls.
import { ownChild } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { SCRIPT, fakeGrokInstall, tmpdir } from "./helpers.mjs";
import { analyse } from "../scripts/lib/analyse.mjs";
import { FEE, PRICE, simulateManifest } from "./sim.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envOf = () => ({ ...process.env, HARNESS_QUOTA_SCRATCH: tmpdir("scratch"), AIPV_DETACH: "spawn" });

test("harness start --dry-run: arm A, --full adds arm B; tag, worst-case end, do-not-use line and status command", () => {
  const env = envOf();
  const r = spawnSync(process.execPath, [SCRIPT, "start", "--harness", "antigravity", "--plan", "Google AI Pro", "--full", "--dry-run"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^step 1  run A: node kits\/harness\/scripts\/harness-quota\.mjs run --arm A --tag antigravity-google-ai-pro-A1 .* · stopped after 240 min$/m);
  assert.match(r.stdout, /^step 2  run B: .*--arm B --tag antigravity-google-ai-pro-B1 /m);
  assert.match(r.stdout, /^tag      antigravity-google-ai-pro-A1$/m);
  assert.match(r.stdout, /^ends by  .* \(worst case\)$/m);
  assert.match(r.stdout, /^Do not use Antigravity CLI or the Google AI Pro plan until it finishes\.$/m);
  assert.match(r.stdout, /^status   node kits\/harness\/scripts\/harness-quota\.mjs status antigravity-google-ai-pro-A1$/m);
});

test("harness start: a typed-in meter is refused with the run-in-a-terminal fallback; --manual is not taken", () => {
  const env = envOf();
  const r = spawnSync(process.execPath, [SCRIPT, "start", "--harness", "grok", "--plan", "SuperGrok"], { encoding: "utf8", env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Grok Build: the meter is typed in: run `node kits\/harness\/scripts\/harness-quota\.mjs run` in a terminal and type each reading/);
  const m = spawnSync(process.execPath, [SCRIPT, "start", "--harness", "antigravity", "--plan", "Google AI Pro", "--manual"], { encoding: "utf8", env });
  assert.match(m.stderr, /start takes no --manual/);
  const s = spawnSync(process.execPath, [SCRIPT, "status"], { encoding: "utf8", env });
  assert.match(s.stdout, /^no job in /);
});

test("harness result: launched_from_tool (info) when the launching session stayed open", () => {
  const { manifest } = simulateManifest({ mode: "manual", every: 5, tasks: 30 });
  const r = analyse({ manifest: { ...manifest, launcher: 1, harness: { name: "Grok Build" } }, price: PRICE, fee: FEE });
  assert.deepEqual(r.flags.find((f) => f.code === "launched_from_tool"), { code: "launched_from_tool", severity: "info", detail: "launched from Grok Build; keep it idle until the run ends" });
  assert.ok(!analyse({ manifest: { ...manifest, launcher: 0 }, price: PRICE, fee: FEE }).flags.some((f) => f.code === "launched_from_tool"));
});

/** Runs the kit from inside a stand-in Grok session (a node script named grok); the kit's argv is off the session's command line. */
function viaGrok(args, env) {
  const f = path.join(tmpdir("wrap"), "grok");
  fs.writeFileSync(f, `#!${process.execPath}\nconst r = require("child_process").spawnSync(process.execPath, JSON.parse(process.env.KIT_ARGS), { stdio: "inherit" });\nprocess.exit(r.status ?? 1);\n`);
  fs.chmodSync(f, 0o755);
  return spawnSync(f, [], { encoding: "utf8", env: { ...env, KIT_ARGS: JSON.stringify(args) } });
}

test("harness: the launching Grok session is not another session; a non-ancestor one still refuses", { skip: !fs.existsSync("/proc") && "process listing reads /proc" }, async () => {
  const env = envOf();
  const bin = fakeGrokInstall(tmpdir("grok"));
  // other test runs on the machine may have fake grok processes open: assert on this test's PIDs only
  const alone = viaGrok([SCRIPT, "check", "--harness", "grok", "--plan", "SuperGrok", "--bin", bin], env);
  const launcherPid = /^launched from Grok Build; keep it idle until the run ends \(pid (\d+)\)$/m.exec(alone.stdout)?.[1];
  assert.ok(launcherPid, alone.stdout);
  assert.ok(!new RegExp(`^other Grok Build processes .*pid ${launcherPid} `, "m").test(alone.stdout), alone.stdout);
  const script = path.join(tmpdir("other"), "grok");
  fs.writeFileSync(script, "setTimeout(() => {}, 60000);\n");
  const other = ownChild(spawn(process.execPath, [script], { stdio: "ignore" }));
  await sleep(300);
  try {
    const chk = viaGrok([SCRIPT, "check", "--harness", "grok", "--plan", "SuperGrok", "--bin", bin], env);
    assert.match(chk.stdout, new RegExp(`^other Grok Build processes .*pid ${other.pid} `, "m"));
    const run = viaGrok([SCRIPT, "run", "--harness", "grok", "--plan", "SuperGrok", "--bin", bin, "--manual"], env);
    assert.equal(run.status, 1);
    assert.match(run.stderr, new RegExp(`close these first \\(or pass --force\\): .*pid ${other.pid} `));
  } finally {
    other.kill("SIGKILL"); // own child
  }
});
