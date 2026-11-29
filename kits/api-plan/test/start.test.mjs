// node --test kits/api-plan/test/*.test.mjs
// start and status (kits/lib/detach.mjs) in the API plan kit: the mixed run, or the mixed run, the
// token-weight arms (write on the Anthropic API) and weights with the mixed run as holdout; a
// typed-in meter and a missing key refused. Dry runs only: no calls.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "api-plan.mjs");
const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, API_PLAN_SCRATCH: tmpdir("scratch"), AIPV_DETACH: "spawn", ZAI_API_KEY: "", MINIMAX_API_KEY: "", KIMI_API_KEY: "", ...env } });
const GLM = ["--provider", "glm", "--model", "glm-5.3", "--plan", "GLM Coding Lite ¥118 (mixed)"];

test("api-plan start --dry-run: standard is the mixed run; --full adds cache, input, output, reasoning and weights", () => {
  const std = run(["start", ...GLM, "--dry-run"], { ZAI_API_KEY: "test-key" });
  assert.equal(std.status, 0, std.stderr);
  assert.match(std.stdout, /^step 1  run: node kits\/api-plan\/scripts\/api-plan\.mjs run --tag glm-coding-lite-118-mixed-run1 /m);
  assert.ok(!/^step 2/m.test(std.stdout));
  assert.match(std.stdout, /^Do not use the ZAI_API_KEY key or the GLM Coding Lite ¥118 \(mixed\) plan until it finishes\.$/m);
  assert.match(std.stdout, /^status   node kits\/api-plan\/scripts\/api-plan\.mjs status glm-coding-lite-118-mixed-run1$/m);
  assert.ok(!std.stdout.includes("test-key"), "the key is never printed");
  const full = run(["start", ...GLM, "--full", "--dry-run"], { ZAI_API_KEY: "test-key" });
  assert.equal(full.status, 0, full.stderr);
  const steps = full.stdout.split("\n").filter((l) => l.startsWith("step ")).map((l) => l.split(":")[0]);
  assert.deepEqual(steps, ["step 1  run", "step 2  run --arm cache", "step 3  run --arm input", "step 4  run --arm output", "step 5  run --arm reasoning", "step 6  weights"]);
  assert.match(full.stdout, /weights --runs glm-coding-lite-118-mixed-cache1,glm-coding-lite-118-mixed-input1,glm-coding-lite-118-mixed-output1,glm-coding-lite-118-mixed-reasoning1,glm-coding-lite-118-mixed-run1$/m);
});

test("api-plan start --full on the Anthropic API adds the write arm", () => {
  const r = run(["start", "--provider", "minimax", "--model", "minimax-m3", "--plan", "MiniMax Token Plan Max (Global)", "--full", "--dry-run"], { MINIMAX_API_KEY: "test-key" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^step 6  run --arm write: /m);
  assert.match(r.stdout, /^step 7  weights: /m);
});

test("api-plan start: a typed-in meter and a missing key are refused", () => {
  const kimi = run(["start", "--provider", "kimi", "--model", "kimi-k3", "--plan", "Kimi Allegretto"], { KIMI_API_KEY: "test-key" });
  assert.equal(kimi.status, 1);
  assert.match(kimi.stderr, /the meter is typed in: run `node kits\/api-plan\/scripts\/api-plan\.mjs run` in a terminal and type each reading/);
  const nokey = run(["start", ...GLM]);
  assert.equal(nokey.status, 1);
  assert.match(nokey.stderr, /set ZAI_API_KEY to the plan's API key/);
  const st = run(["status", "--latest"]);
  assert.match(st.stdout, /^no job in /);
});
