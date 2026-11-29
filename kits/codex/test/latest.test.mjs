// node --test kits/codex/test/*.test.mjs
// Default tags and the follow-on commands: the dry run shows the tag `run` would use and a used
// one the way `run` refuses it; `run` without --tag takes the plan and arm's first free tag and
// prints it with the result file at the start and the end; `compare --latest` takes the newest A
// and B results of the plan and model; the dry run's cap wording is the README's.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { latestPair } from "../scripts/codex-quota.mjs";
import * as RF from "../scripts/rollout-fit.mjs";
import { CAP_SLACK_PP, CAP_SLACK_TEXT } from "../../lib/stop.mjs";
import { freeTag, tagBase, tagLine } from "../../lib/tags.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const FAKE = path.join(here, "fake-codex.mjs");
const README = fs.readFileSync(path.join(here, "..", "README.md"), "utf8");
const cli = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 180000 });
const home = () => {
  const d = tmpdir("latest");
  fs.mkdirSync(path.join(d, "codex-home", "sessions"), { recursive: true });
  return { d, env: { CODEX_HOME: path.join(d, "codex-home"), CODEX_QUOTA_SCRATCH: path.join(d, "scratch") } };
};
const put = (p, body = "{}") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};

test("tags lib: freeTag counts from 1 past used tags; tagBase drops a plan's repeat of the tool id; tagLine says free, used or overwritten", () => {
  const dir = tmpdir("tags-lib");
  try {
    const pathsOf = (t) => [path.join(dir, t)];
    assert.equal(freeTag("plus-A", pathsOf), "plus-A1");
    fs.mkdirSync(path.join(dir, "plus-A1"));
    fs.mkdirSync(path.join(dir, "plus-A2"));
    assert.equal(freeTag("plus-A", pathsOf), "plus-A3");
    assert.equal(tagBase("grok", "SuperGrok", "A"), "grok-supergrok-A");
    assert.equal(tagBase("glm", "GLM Coding Lite ¥118 (mixed)", "run"), "glm-coding-lite-118-mixed-run");
    assert.equal(tagBase("devin", null, "B"), "devin-B");
    assert.equal(tagLine("plus-A3", pathsOf), "plus-A3 (free)");
    assert.equal(tagLine("plus-A1", pathsOf), "plus-A1 (used) · run plus-A1 exists: pass --tag plus-A3, or --overwrite to delete run plus-A1 and start it again");
    assert.match(tagLine("plus-A1", pathsOf, true), /^plus-A1 \(used: --overwrite deletes .*plus-A1\)$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dry run: a used --tag is reported as `run` refuses it, with the free tag; no --tag shows the next free tag; check prints the next tags", () => {
  const { d, env } = home();
  try {
    put(path.join(d, "scratch", "results", "plus-A1.json"));
    const used = cli(["run", "--arm", "A", "--tag", "plus-A1", "--dry-run"], env);
    assert.equal(used.status, 0, used.stderr);
    assert.match(used.stdout, /^tag +plus-A1 \(used\) · run plus-A1 exists: pass --tag plus-A2, or --overwrite to delete run plus-A1 and start it again$/m);
    const real = cli(["run", "--arm", "A", "--tag", "plus-A1", "--codex", path.join(d, "no-codex")], env);
    assert.equal(real.status, 1);
    assert.ok(real.stderr.includes("run plus-A1 exists: pass --tag plus-A2, or --overwrite to delete run plus-A1 and start it again"), real.stderr);
    const def = cli(["run", "--arm", "A", "--dry-run"], env);
    assert.match(def.stdout, /^dry run · arm A .* · tag plus-A2 · /m);
    assert.match(def.stdout, /^tag +plus-A2 \(free\)$/m);
    assert.match(def.stdout, new RegExp(`^result +${path.join(d, "scratch", "results", "plus-A2.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.match(cli(["run", "--arm", "B", "--dry-run"], env).stdout, /^tag +plus-B1 \(free\)$/m);
    assert.match(cli(["run", "--arm", "A", "--plan", "pro-20x", "--dry-run"], env).stdout, /^tag +pro-20x-A1 \(free\)$/m);
    assert.match(cli(["run", "--arm", "cache", "--dry-run"], env).stdout, /^tag +plus-cache1 \(free\)$/m);
    assert.match(cli(["check", "--codex", path.join(d, "no-codex")], env).stdout, /^next tags plus-A2 · plus-B1$/m);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("run without --tag takes the plan and arm's next free tag and prints it with the result file at the start and the end", () => {
  const { d, env } = home();
  try {
    put(path.join(d, "scratch", "results", "pro-20x-A1.json"));
    const r = cli(["run", "--arm", "A", "--plan", "pro-20x", "--parallel", "3", "--codex", FAKE, "--idle-min", "0", "--settle-min", "0", "--force"], {
      ...env,
      FAKE_CODEX_PLAN: "pro",
      FAKE_CODEX_WINDOWS: "weekly",
      FAKE_CODEX_BETA: JSON.stringify({ "5h": 5, weekly: 1 }),
      FAKE_CODEX_SLEEP_MS: "150",
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const file = path.join(d, "scratch", "results", "pro-20x-A2.json");
    assert.ok(r.stdout.startsWith("run pro-20x-A2 · arm A"), r.stdout.slice(0, 200));
    assert.ok(r.stdout.includes(`\nresult   ${file}\n`), "result file at the start");
    assert.ok(r.stdout.trimEnd().endsWith(`run pro-20x-A2 · result ${file}`), r.stdout.slice(-300));
    const res = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(res.tag, "pro-20x-A2");
    // run A alone gives the plan's subsidy and the within-turn miss share
    assert.ok(res.subsidy?.multiple?.est > 0, JSON.stringify(res.subsidy));
    assert.ok(res.misses && typeof res.misses === "object");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("compare --latest: the newest A and B results of the plan and model; prints the files it used and the compare file", () => {
  const { d, env } = home();
  try {
    const dir = path.join(d, "scratch", "results");
    const weekly = { usable: true, usdPerPp: { est: 1, relSe: 0.05 } };
    const result = (tag, arm, start, extra = {}) => put(path.join(dir, `${tag}.json`), JSON.stringify({ schema: RF.RESULT_SCHEMA, tag, arm, plan: "plus", model: "gpt-6.2-sol", run: { start }, windows: { weekly: { ...weekly, usdPerPp: { est: arm === "A" ? 1.2 : 1, relSe: 0.05 } } }, usdShare: { uncachedInput: arm === "A" ? 0.1 : 0.6, cachedInput: 0.5, output: 0.3 }, ...extra }));
    result("plus-A1", "A", "2026-11-20T10:00:00Z");
    result("plus-A2", "A", "2026-11-27T10:00:00Z");
    result("plus-B1", "B", "2026-11-21T10:00:00Z");
    result("plus-B2", "B", "2026-11-27T14:00:00Z");
    // newer, but another model or plan, or not a result
    result("astra-A1", "A", "2026-11-28T10:00:00Z", { model: "gpt-6.2-astra" });
    result("pro-20x-B1", "B", "2026-11-28T10:00:00Z", { plan: "pro-20x" });
    put(path.join(dir, "compare-old.json"), JSON.stringify({ schema: "codex-quota.compare/1", generatedAt: "2026-11-29T00:00:00Z" }));
    put(path.join(dir, "smoke-codex-2026-11-29.json"), "not json");
    assert.deepEqual(latestPair(dir, { plan: "plus" }), { plan: "plus", model: "gpt-6.2-sol", a: path.join(dir, "plus-A2.json"), b: path.join(dir, "plus-B2.json") });
    // no --plan: the plan of the newest A or B result of the model
    assert.equal(latestPair(dir).plan, "pro-20x");
    const r = cli(["compare", "--latest", "--plan", "plus"], env);
    assert.equal(r.status, 0, r.stderr);
    const out = path.join(dir, "compare-plus-A2-vs-plus-B2.json");
    assert.ok(r.stdout.startsWith(`A  ${path.join(dir, "plus-A2.json")}\nB  ${path.join(dir, "plus-B2.json")}\n`), r.stdout);
    assert.ok(r.stdout.includes(`wrote ${out}`), r.stdout);
    assert.ok(fs.existsSync(out));
    const none = cli(["compare", "--latest"], env);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /compare --latest: no arm A result for pro-20x · gpt-6\.2-sol in /);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("the cap's finishing slack is worded the same in the dry run and the README, from CAP_SLACK_PP", () => {
  assert.equal(CAP_SLACK_TEXT, `plus up to ${CAP_SLACK_PP} pp to finish a cycle`);
  const { d, env } = home();
  try {
    for (const arm of ["A", "B", "cache"]) assert.ok(cli(["run", "--arm", arm, "--dry-run"], env).stdout.includes(CAP_SLACK_TEXT), arm);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
  assert.ok(README.includes(CAP_SLACK_TEXT), "README states the cap's slack in other words");
  assert.ok(!/\+11%|\+1% to finish|within \+1%/.test(README), "README keeps an old cap wording");
});

test("README: run commands without --tag, compare --latest, and the result files as the runs print them", () => {
  const run = README.split("## 2. Run")[1].split("## 3. Watch")[0];
  assert.ok(/codex-quota\.mjs run --arm A\n/.test(run) && /codex-quota\.mjs run --arm B\n/.test(run), "plain run commands");
  assert.ok(!/--tag plus-|--tag pro/.test(run), "run commands still pass --tag");
  assert.match(README, /codex-quota\.mjs compare --latest/);
  assert.ok(!/compare kits\/codex\/results\/plus-A1\.json/.test(README), "compare still names fixed tags");
  const send = README.split("## Send your result")[1];
  assert.match(send, /`result` line/);
  assert.ok(!/plus-A1|plus-B1/.test(send), "Send your result names fixed tags");
});
