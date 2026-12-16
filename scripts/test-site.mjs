#!/usr/bin/env node
/**
 * Automated verification suite for AI Plan Value.
 * Tests dataset integrity, all upstream sources (including OpenRouter, Kilo Pass, CursorBench,
 * and ARC Prize), harness/quota-window classification, HTML/JS DOM wiring,
 * reasoning effort bounds & monotonicity, shareable URL params, and cache-busting.
 *
 * Zero external dependencies (Node.js >= 20). Exits non-zero on any failure.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as REL from "./reliability.mjs";
import { BILLING_PERIODS, UNKNOWN_REASONS, isAnnualVariant } from "./billing-periods.mjs";
import * as PP from "./check-pricing-pages.mjs";
import { INCLUDED_CREDITS, applyIncludedCredits } from "./included-credits.mjs";
import * as QW from "./fit-quota-weights.mjs";
import * as SEMIM from "./semianalysis.mjs";
import * as CF from "./copilot-fusion.mjs";
import * as ARENA from "./arena.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SEMI_FILE = SEMIM.loadSemiAnalysis();
const SEMI = SEMIM.parseSemiAnalysis(SEMI_FILE.json);
const DATA_PATH = path.join(ROOT, "public", "data", "combined.json");
const HTML_PATH = path.join(ROOT, "public", "index.html");
const APP_PATH = path.join(ROOT, "public", "app.js");
const WORKFLOW_PATH = path.join(ROOT, ".github", "workflows", "deploy.yml");

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    const msg = err?.message || String(err);
    failures.push({ name, msg });
    console.error(`FAIL  ${name}\n      ${msg}`);
  }
}

let skipped = 0;
function skip(name, reason) {
  skipped++;
  console.log(`SKIP  ${name}\n      ${reason}`);
}

const dataset = JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
const html = fs.readFileSync(HTML_PATH, "utf8");
const appJs = fs.readFileSync(APP_PATH, "utf8");
const workflowYml = fs.readFileSync(WORKFLOW_PATH, "utf8");
const entries = dataset.entries || [];

// 1. Upstream sources health
test("All 10 upstream sources succeeded with non-zero records", () => {
  const expected = [
    ["fei2411", "rowCount"],
    ["priorsRepo", "itemCount"],
    ["artificialAnalysis", "modelCount"],
    ["openRouter", "modelCount"],
    ["githubCopilot", "tierCount"],
    ["ollamaCloud", "tierCount"],
    ["kiloPass", "tierCount"],
    ["arcPrize", "multiEffortModelCount"],
    ["aaCodingAgents", "configCount"],
    ["cursorBench", "rowCount"],
  ];
  for (const [key, countField] of expected) {
    const src = dataset.sources?.[key];
    assert.ok(src, `Missing source entry: ${key}`);
    assert.equal(src.ok, true, `Source ${key} failed: ${src.error}`);
    assert.ok((src[countField] || 0) > 0, `Source ${key}.${countField} must be > 0`);
  }
});

// 1a. CursorBench comes from cursor.com, not the Priors copy
test("CursorBench is read from cursor.com and attached to entries", () => {
  const src = dataset.sources?.cursorBench;
  assert.equal(src?.url, "https://cursor.com/cursorbench");
  assert.equal(src?.usedFallback, false, "CursorBench fell back to the Priors copy");
  assert.ok(src.rowCount >= 20, `CursorBench rowCount ${src.rowCount} < 20`);
  const withCb = entries.filter((e) => e.cursorBench);
  assert.ok(withCb.length > 0, "No entry has CursorBench data");
  for (const e of withCb) {
    assert.ok(e.cursorBench.score > 0 && e.cursorBench.score <= 100, `${e.id}: CursorBench score ${e.cursorBench.score}`);
    assert.ok(e.cursorBench.costPerTaskUsd > 0, `${e.id}: CursorBench cost ${e.cursorBench.costPerTaskUsd}`);
  }
});

// 1b. Coding Agent Index join
test("Coding Agent Index joins only exact agent/model/effort matches with sane values", () => {
  const PINNED = {
    "Claude Code / Web": "claude-code",
    "Codex / Web": "codex",
    "Antigravity CLI / Web": "antigravity-cli",
    "Le Chat / Vibe": "mistral-vibe",
    "Grok Web / App": "grok-build",
    "OpenCode / API": "opencode",
    "Devin Agent": "devin-cli",
    "Copilot IDE / CLI": "copilot-cli",
  };
  const UNMEASURED = new Set(["Cursor IDE", "Command Code CLI", "Factory Droid CLI", "First-party app"]);
  const matched = entries.filter((e) => e.codingAgent);
  const measured = matched.filter((e) => !e.codingAgent.estimate);
  assert.ok(measured.length >= 100, `Expected >= 100 entries with measured Coding Agent Index, got ${measured.length}`);
  const estimated = matched.filter((e) => e.codingAgent.estimate);
  assert.ok(estimated.length >= measured.length, `Expected agent estimates to fill unmeasured rows, got ${estimated.length}`);
  for (const e of estimated) {
    assert.ok(["same-model", "terminal-bench"].includes(e.codingAgent.estimate), `Unknown agent estimate on ${e.id}`);
    if (e.codingAgent.estimate === "same-model") assert.ok(e.codingAgent.fromAgent && e.codingAgent.fromEffort, `Missing estimate source on ${e.id}`);
  }
  const acc = dataset.stats?.codingAgentEstimates?.accuracy;
  assert.ok(acc?.sameModel?.pts > 0 && acc.sameModel.pts < 4, `Agent same-model LOOCV out of range: ${acc?.sameModel?.pts}`);
  assert.ok(acc?.model?.pts > 0 && acc.model.pts < 6, `Agent Terminal-Bench LOOCV out of range: ${acc?.model?.pts}`);
  for (const e of matched) {
    const a = e.codingAgent;
    assert.ok(Number.isFinite(a.index) && a.index > 0 && a.index <= 100, `Bad codingAgent.index on ${e.id}: ${a.index}`);
    assert.ok(Number.isFinite(a.costPerTaskUsd) && a.costPerTaskUsd > 0, `Bad codingAgent.costPerTaskUsd on ${e.id}`);
    assert.ok(!UNMEASURED.has(e.harness), `${e.id} (${e.harness}) has an unmeasured harness but got agent ${a.agent}`);
    const pinned = PINNED[e.harness];
    if (pinned) assert.equal(a.agentSlug, pinned, `${e.id} (${e.harness}) must use ${pinned}, got ${a.agentSlug}`);
  }
  const names = new Map();
  for (const e of matched) {
    const prev = names.get(e.codingAgent.agentSlug);
    assert.ok(!prev || prev === e.codingAgent.agent, `Inconsistent agent names for ${e.codingAgent.agentSlug}: ${prev} / ${e.codingAgent.agent}`);
    names.set(e.codingAgent.agentSlug, e.codingAgent.agent);
  }
});

// 1c. T3 Code real-usage turn costs (via Priors)
test("T3 Code $/turn joins exact model+effort with sane telemetry", () => {
  const withT3 = entries.filter((e) => e.t3Turn);
  const variants = new Set(withT3.map((e) => `${e.baseModelId}|${e.effort}`));
  assert.ok(variants.size >= 60, `Expected >= 60 model+effort variants with T3 turn cost, got ${variants.size}`);
  assert.equal(dataset.stats?.t3CodeTurns?.entries, withT3.length, "stats.t3CodeTurns.entries out of sync");
  const byVariant = new Map();
  for (const e of withT3) {
    const t = e.t3Turn;
    assert.ok(Number.isFinite(t.costPerTurnUsd) && t.costPerTurnUsd > 0 && t.costPerTurnUsd < 50, `Bad t3Turn.costPerTurnUsd on ${e.id}: ${t.costPerTurnUsd}`);
    assert.ok(Number.isInteger(t.turns) && t.turns > 0, `Bad t3Turn.turns on ${e.id}`);
    assert.ok(Number.isInteger(t.users) && t.users > 0 && t.users <= t.turns, `Bad t3Turn.users on ${e.id}`);
    assert.ok(t.minutesPerTurn == null || (t.minutesPerTurn > 0 && t.minutesPerTurn < 240), `Bad t3Turn.minutesPerTurn on ${e.id}`);
    assert.match(String(t.window || ""), /^\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}$/, `Bad t3Turn.window on ${e.id}`);
    // Same model+effort must carry identical telemetry across every plan
    const k = `${e.baseModelId}|${e.effort}`;
    const prev = byVariant.get(k);
    if (prev) assert.equal(prev, t.costPerTurnUsd, `Inconsistent T3 cost across plans for ${k}`);
    byVariant.set(k, t.costPerTurnUsd);
  }
  // Higher effort of the same model costs more per turn in nearly all cases
  const ORDER = ["low", "medium", "high", "xhigh", "max"];
  let pairs = 0, inverted = 0;
  for (const [k, cost] of byVariant) {
    const [base, eff] = k.split("|");
    const nextEff = ORDER[ORDER.indexOf(eff) + 1];
    const next = nextEff ? byVariant.get(`${base}|${nextEff}`) : undefined;
    if (next != null) { pairs++; if (next < cost) inverted++; }
  }
  assert.ok(pairs >= 20 && inverted / pairs <= 0.2, `T3 cost not increasing with effort: ${inverted}/${pairs} inverted`);
});

// 1d. CursorBench score and $/task (via Priors)
test("CursorBench joins exact model+effort with sane score and $/task", () => {
  const withCb = entries.filter((e) => e.cursorBench);
  const variants = new Set(withCb.map((e) => `${e.baseModelId}|${e.effort}`));
  assert.ok(variants.size >= 25, `Expected >= 25 model+effort variants with CursorBench, got ${variants.size}`);
  assert.equal(dataset.stats?.cursorBench?.entries, withCb.length, "stats.cursorBench.entries out of sync");
  const byVariant = new Map();
  for (const e of withCb) {
    const c = e.cursorBench;
    assert.ok(Number.isFinite(c.score) && c.score > 0 && c.score <= 100, `Bad cursorBench.score on ${e.id}: ${c.score}`);
    assert.ok(Number.isFinite(c.costPerTaskUsd) && c.costPerTaskUsd > 0 && c.costPerTaskUsd < 200, `Bad cursorBench.costPerTaskUsd on ${e.id}`);
    const k = `${e.baseModelId}|${e.effort}`;
    const prev = byVariant.get(k);
    if (prev) assert.deepEqual(prev, c, `Inconsistent CursorBench data across plans for ${k}`);
    byVariant.set(k, c);
  }
});

// 1e. Arena (arena.ai): agent cost per task and vote-based scores from Arena's own dataset
test("Arena: names map to the site's model and reasoning level; other setups and unknown models are listed with a reason", () => {
  const P = ARENA.parseArenaName;
  assert.deepEqual(P("Claude Opus 5.5 (Max)"), { base: "Claude Opus 5.5", effort: "max", date: null, other: [], alt: null });
  assert.deepEqual(P("DeepSeek-V4-Pro (High, 20260813)"), { base: "DeepSeek-V4-Pro", effort: "high", date: "20260813", other: [], alt: null });
  assert.equal(P("Qwen3.8-Max (0902)").date, "0902");
  assert.equal(P("Qwen3.8-Max").effort, null, "Max in a model name is not a reasoning level");
  assert.equal(P("Qwen3.8-Max").alt, null);
  assert.deepEqual(P("claude-opus-5.5-high").alt, { base: "claude-opus-5.5", effort: "high", date: null, other: [] });
  assert.deepEqual(P("GPT-5.6 Sol (xHigh, Codex Harness)").other, ["Codex Harness"]);
  const snap = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "fixtures", "arena-sample.json"), "utf8"));
  const E = (b, ...ef) => ef.map((effort) => ({ baseModelId: b, effort }));
  const site = [
    ...E("claude-fable-5-2", "max", "high"),
    ...E("claude-opus-5-5", "max", "high", "medium"),
    ...E("gemini-4-neon", "xhigh", "high"),
    ...E("gpt-6-1-sol", "medium", "high"),
    ...E("minimax-m4", "low", "high"),
    { baseModelId: "qwen3-8-max", effort: null },
    ...E("deepseek-v4-1-flash-1017", "max"),
    ...E("deepseek-v4-pro", "high"),
    ...E("nemotron-3-ultra", "high"),
  ];
  const b = ARENA.buildArenaIndex(snap, site, (x) => x);
  const at = (k) => b.index.get(k) || {};
  assert.equal(at("claude-fable-5-2|max").costPerTaskUsd, 11.5799);
  assert.equal(at("claude-fable-5-2|max").agentSessions, 9175);
  assert.equal(at("claude-fable-5-2|max").agentIndex, 1447.8);
  assert.equal(at("claude-fable-5-2|max").agentCodeIndex, 1488.8);
  assert.equal(at("claude-fable-5-2|high").costPerTaskUsd, undefined, "a level Arena did not test gets nothing");
  assert.equal(at("claude-opus-5-5|high").text, 1508.1, "slug-style text-board name maps by its trailing level");
  assert.equal(at("claude-opus-5-5|high").textCoding, 1538.5);
  assert.equal(at("deepseek-v4-1-flash-1017|max").costPerTaskUsd, 0.1982, "dated release maps through the alias");
  assert.equal(at("deepseek-v4-pro|high").costPerTaskUsd, 0.5, "a release date after the level is not a different setup");
  assert.equal(at("nemotron-3-ultra|high").costPerTaskUsd, 0.1449, "no level, one level on the site: that level");
  assert.equal(at("qwen3-8-max|default").webdev, 1670, "undated and dated rows of one model: the one with more votes");
  assert.equal(b.costCategory, "overall", "no Code costs published: all categories");
  assert.equal(b.index.size, 9);
  const why = Object.fromEntries(b.unmapped.map((u) => [`${u.board}|${u.name}`, u.reason]));
  assert.match(why["agent|MiniMax-M4"], /no reasoning level given; the site lists low, high/);
  assert.equal(why["agent|Hy4"], "model not on the site");
  assert.match(why["agent|NVIDIA-Nemotron-3.5-Super-VL-120B-A12B (NVFP4)"], /NVFP4/);
  assert.match(why["webdev|GPT-5.6 Sol (xHigh, Codex Harness)"], /Codex Harness/);
  assert.match(why["webdev|Qwen3.8-Max"], /more votes/);
  assert.equal(b.unmapped.length, 7);
  assert.equal(ARENA.arenaOldestDate(b.dates), "2026-11-18");
  // Site ids with an AA prefix take Arena's plain name; Muse Wonder Full is not the site's Muse Wonder.
  const muse = [...E("aa-muse-spark-open", "max"), ...E("aa-muse-glimmer", null), ...E("muse-wonder", "max")];
  assert.equal(ARENA.arenaVariant("Muse Spark Open (Max)", (x) => x, new Map(muse.map((m) => [m.baseModelId, new Set([m.effort || "default"])]))).key, "aa-muse-spark-open|max");
  assert.equal(ARENA.arenaVariant("Muse Glimmer", (x) => x, new Map(muse.map((m) => [m.baseModelId, new Set([m.effort || "default"])]))).key, "aa-muse-glimmer|default");
  assert.equal(ARENA.arenaVariant("Muse Wonder Full (Max)", (x) => x, new Map(muse.map((m) => [m.baseModelId, new Set([m.effort || "default"])]))).reason, "model not on the site");
  // Code costs, when published, win over all categories.
  const withCode = structuredClone(snap);
  withCode.boards.agent.categories.code = { date: "2026-12-08", rows: [{ model: "Claude Opus 5.5 (Max)", session_count: 900, cost_per_task_p50: 9.5 }] };
  const bc = ARENA.buildArenaIndex(withCode, site, (x) => x);
  assert.equal(bc.costCategory, "code");
  assert.equal(bc.index.get("claude-opus-5-5|max").costPerTaskUsd, 9.5);
  assert.equal(bc.index.get("claude-fable-5-2|max").costPerTaskUsd, undefined);
});

test("Arena: read from Arena's dataset (or its last good copy) and attached per model and level", () => {
  const src = dataset.sources?.arena;
  assert.ok(src, "Missing source entry: arena");
  assert.equal(src.datasetUrl, ARENA.ARENA_DATASET_URL);
  assert.ok(src.ok || src.usedSnapshot, `Arena unread and no saved copy: ${src.error}`);
  assert.ok(src.matchedVariants >= 20, `Arena matched only ${src.matchedVariants} site model+level variants`);
  assert.ok(src.counts?.costPerTaskUsd >= 15, `Arena cost per task on only ${src.counts?.costPerTaskUsd} variants`);
  assert.ok(["overall", "code"].includes(src.costCategory));
  assert.ok(Array.isArray(src.unmapped) && src.unmapped.every((u) => u.board && u.name && u.reason), "unmapped list");
  for (const k of ["agent.overall", "agentIndex.overall", "webdev.overall", "text.overall"]) assert.match(String(src.boardDates?.[k]), /^\d{4}-\d{2}-\d{2}$/, `board date ${k}`);
  const withArena = entries.filter((e) => e.arena);
  const variants = new Set(withArena.map((e) => `${e.baseModelId}|${e.effort || "default"}`));
  assert.equal(variants.size, src.matchedVariants, "every matched variant is on a row");
  assert.equal(dataset.stats?.arena?.entries, withArena.length, "stats.arena.entries out of sync");
  const byVariant = new Map();
  for (const e of withArena) {
    const a = e.arena;
    if (a.costPerTaskUsd != null) {
      assert.ok(a.costPerTaskUsd > 0 && a.costPerTaskUsd < 200, `${e.id}: Arena cost ${a.costPerTaskUsd}`);
      assert.ok(a.agentSessions > 0, `${e.id}: Arena cost without sessions`);
    }
    for (const f of ["agentIndex", "agentCodeIndex", "webdev", "text", "textCoding"]) {
      if (a[f] != null) assert.ok(a[f] > 500 && a[f] < 2500, `${e.id}: Arena ${f} ${a[f]}`);
    }
    const k = `${e.baseModelId}|${e.effort || "default"}`;
    if (byVariant.has(k)) assert.deepEqual(byVariant.get(k), a, `Inconsistent Arena data across plans for ${k}`);
    byVariant.set(k, a);
    if (a.costPerTaskUsd > 0 && e.rel?.c) assert.equal(e.rel.c.arena, REL.r4(REL.costSteps().arena(a.agentSessions)), `${e.id}: Arena cost step`);
  }
});

// 1e. Newer AA Intelligence Index scores win: the AA API (fetched this run) over Fei2411 / Priors,
// and for levels the API lacks, Priors over lagging Fei2411 configs
test("Intelligence Index uses the newest AA observation per model+effort", () => {
  const fresh = dataset.stats?.aaIndexFreshness;
  assert.ok(fresh && Array.isArray(fresh.variants) && Array.isArray(fresh.apiVariants), "Missing stats.aaIndexFreshness");
  assert.equal(fresh.keptNewerPriors, fresh.variants.length);
  assert.equal(fresh.apiOverrides, fresh.apiVariants.length);
  const apiKeys = new Set(fresh.apiVariants.map((v) => v.key));
  for (const v of fresh.variants) assert.ok(!apiKeys.has(v.key), `${v.key} is listed as both Priors-kept and API-sourced`);
  if (dataset.sources?.aaApi?.ok) {
    assert.ok(fresh.apiVariants.length > 0, "AA API ok but no API values replaced older ones");
    const fetched = dataset.sources.aaApi.fetchedAt.slice(0, 10);
    for (const v of fresh.apiVariants) {
      assert.equal(v.keptDate, fetched, `${v.key}: API value date ${v.keptDate} is not the fetch date ${fetched}`);
      // A cached snapshot (≤ 48 h, see check-alerts) may predate Priors' snapshot stamp; Priors mirrors AA, so the API still wins.
      if (v.droppedDate && !dataset.sources.aaApi.cached) assert.ok(v.keptDate >= v.droppedDate, `${v.key}: API value older than the ${v.droppedSource} one it replaced`);
    }
  } else {
    assert.equal(fresh.apiVariants.length, 0, "AA API failed but API values are listed");
  }
  let checked = 0;
  for (const v of fresh.apiVariants) {
    const [base, eff] = v.key.split("|");
    for (const e of entries.filter((x) => x.baseModelId === base && (x.effort || "default") === eff && !x.effortEstimate)) {
      checked++;
      assert.equal(e.aaSource, "api", `${e.id} should be API-sourced`);
      assert.ok(Math.abs(e.intelligenceIndex - v.kept) < 0.01, `${e.id} shows ${e.intelligenceIndex}, expected API ${v.kept}`);
      assert.ok(Math.abs(e.aaCostPerTaskUsd - v.keptCost) < 1e-4, `${e.id} cost/task ${e.aaCostPerTaskUsd}, expected API ${v.keptCost}`);
    }
  }
  if (fresh.apiVariants.length) assert.ok(checked > 0, "No entries matched the API variants");
  for (const v of fresh.variants) {
    assert.ok(v.keptDate > v.droppedDate, `Kept score for ${v.key} is not newer (${v.keptDate} vs ${v.droppedDate})`);
    const [base, eff] = v.key.split("|");
    const rows = entries.filter((e) => e.baseModelId === base && (e.effort || "default") === eff && !e.effortEstimate);
    for (const e of rows) {
      checked++;
      assert.ok(Math.abs(e.intelligenceIndex - v.kept) < 0.01, `${e.id} shows ${e.intelligenceIndex}, expected newer ${v.kept} (stale ${v.dropped})`);
    }
  }
  if (fresh.variants.length) assert.ok(checked > 0, "No entries matched the refreshed variants");
  // Meaningful only if some kept score differs from the stale one: those rows must not show the stale value.
  const moved = [...fresh.variants, ...fresh.apiVariants].filter((v) => Math.abs(v.kept - v.dropped) >= 0.05);
  assert.ok(moved.length >= 5, `Only ${moved.length} refreshed variants change the score; the freshness check has nothing to bite on`);
  for (const v of moved) {
    const [base, eff] = v.key.split("|");
    for (const e of entries.filter((x) => x.baseModelId === base && (x.effort || "default") === eff && !x.effortEstimate)) {
      assert.ok(Math.abs(e.intelligenceIndex - v.dropped) >= 0.04, `${e.id} shows the stale ${v.droppedSource || "Fei"} score ${v.dropped}`);
    }
  }
  for (const e of entries) {
    if (e.intelligenceIndex == null || e.benchmarks?.intelligenceIndex == null) continue;
    assert.ok(Math.abs(e.intelligenceIndex - e.benchmarks.intelligenceIndex) <= 0.051, `${e.id}: intelligenceIndex ${e.intelligenceIndex} vs benchmarks ${e.benchmarks.intelligenceIndex}`);
  }
});

// 1e2. Artificial Analysis free API: source status, coverage, parser and merge on a recorded fixture (no network)
const RD = await import("./refresh-data.mjs");

test("Ollama Cloud: Team fee and credit pool parse from the old and the current pricing card", () => {
  const credits = "<li>$1,000 of usage credits per month, shared across the team</li>";
  const old = RD.parseOllamaPricingHtml(`<h3>Team</h3><span>Early access</span><p>$500 / mo</p>${credits}`);
  const now = RD.parseOllamaPricingHtml(`<p>One account for your team with shared billing, usage and spend tracked by user and API key.</p><p>$500/month</p><a href="/teams/new">Get Team</a>${credits}`);
  for (const r of [old, now]) assert.deepEqual(r, [{ plan: "Ollama Team", feeUsd: 500, creditsUsd: 1000, multiple: 2 }]);
  assert.throws(() => RD.parseOllamaPricingHtml(`<p>Max</p><p>$100/month</p>${credits}`), /Could not verify Ollama Team/);
});
const AA_FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "aa-api-free.json"), "utf8"));
const AA_FREE_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
const approx = (a, b, tol = 1e-6) => a === b || Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
const aaFixtureItems = () => structuredClone(AA_FIXTURE.pages.flatMap((p) => p.data));

test("sources.aaApi: shape and status", () => {
  const s = dataset.sources?.aaApi;
  assert.ok(s, "Missing sources.aaApi");
  for (const k of ["name", "url", "ok", "fetchedAt", "modelCount", "pages", "tier", "intelligenceIndexVersion", "error"]) {
    assert.ok(k in s, `sources.aaApi.${k} missing`);
  }
  assert.equal(s.url, AA_FREE_URL);
  assert.equal(typeof s.ok, "boolean");
  if (s.ok) {
    assert.ok(s.modelCount > 0 && s.pages >= 1, `ok but ${s.modelCount} models over ${s.pages} pages`);
    assert.equal(s.tier, "free");
    assert.ok(s.intelligenceIndexVersion != null, "intelligenceIndexVersion missing");
    assert.ok(!Number.isNaN(Date.parse(s.fetchedAt)), "fetchedAt is not a date");
    assert.equal(typeof s.cached, "boolean");
    if (s.cached) assert.ok(s.ageHours >= 0, `cached without ageHours (${s.ageHours})`);
    else assert.equal(s.error, null);
  } else {
    assert.ok(s.error, "failed without an error");
    assert.equal(s.modelCount, 0);
  }
});

test("AA API is the source of ≥ 90% of measured AA variants", () => {
  const src = new Map();
  for (const e of entries) {
    if (e.intelligenceIndex == null || e.effortEstimate) continue;
    assert.ok(["api", "priors", "fei", "scrape"].includes(e.aaSource), `${e.id}: aaSource ${e.aaSource}`);
    const prev = src.get(e.modelId);
    if (prev) assert.equal(prev, e.aaSource, `${e.modelId}: aaSource differs across plans`);
    src.set(e.modelId, e.aaSource);
  }
  for (const e of entries) if (e.effortEstimate) assert.equal(e.aaSource, "estimate", `${e.id}: estimated level marked ${e.aaSource}`);
  const st = dataset.stats?.aaApi;
  assert.ok(st, "Missing stats.aaApi");
  const count = (s) => [...src.values()].filter((x) => x === s).length;
  assert.equal(st.variantsFromApi, count("api"));
  assert.equal(st.variantsFromPriors, count("priors"));
  assert.equal(st.variantsFromFei, count("fei"));
  assert.equal(st.variantsFromScrape, count("scrape"));
  assert.equal(st.notInApi.length, src.size - count("api"));
  if (!dataset.sources?.aaApi?.ok) {
    assert.equal(count("api"), 0, "API failed but variants are marked api");
    return;
  }
  const share = count("api") / src.size;
  assert.ok(share >= 0.9, `Only ${count("api")}/${src.size} (${(share * 100).toFixed(0)}%) measured variants come from the AA API: ${st.notInApi.join(", ")}`);
  for (const e of entries.filter((x) => x.aaSource === "api")) {
    assert.ok(e.aaModelId, `${e.id}: API-sourced without aaModelId`);
    assert.ok(e.aaPricing?.inputPer1M != null || e.aaPricing?.blended3to1Per1M != null, `${e.id}: API-sourced without prices`);
  }
});

// Step 5 (AA slug step-5, released 2026-11-30) and Step 5 Preview (step-5-preview) are two models on AA; neither inherits the other's values.
test("Step 5 and Step 5 Preview: separate base models; Step 5 carries AA's own Intelligence Index and cost per task", async () => {
  const { gunzipSync } = await import("node:zlib");
  const snap = JSON.parse(gunzipSync(fs.readFileSync(path.join(ROOT, "data", "aa-api", "models-free.json.gz"))).toString("utf8"));
  const aa = (slug) => snap.data.find((m) => m.slug === slug) || null;
  const step5 = entries.filter((e) => e.baseModelId === "step-5" && e.intelligenceIndex != null && !e.effortEstimate);
  const preview = entries.filter((e) => e.baseModelId === "step-5-preview" && e.intelligenceIndex != null && !e.effortEstimate);
  for (const e of [...step5, ...preview]) assert.equal(e.modelCreator, "StepFun", `${e.id}: creator ${e.modelCreator}`);
  assert.ok(!step5.some((e) => /preview/i.test(e.modelDisplay)) && !preview.some((e) => !/preview/i.test(e.modelDisplay)), "a Step 5 row shows the Preview name or the reverse");
  const a5 = aa("step-5");
  const ap = aa("step-5-preview");
  if (a5 && step5.length) {
    const ii = a5.evaluations.artificial_analysis_intelligence_index;
    const cpt = a5.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost;
    for (const e of step5) {
      assert.ok(Math.abs(e.intelligenceIndex - ii) < 0.35, `${e.id}: II ${e.intelligenceIndex}, AA Step 5 ${ii}`);
      if (cpt > 0) assert.ok(Math.abs(e.aaCostPerTaskUsd - cpt) <= 0.02 * cpt, `${e.id}: $/task ${e.aaCostPerTaskUsd}, AA Step 5 ${cpt}`);
      assert.equal(e.aaUrl, "https://artificialanalysis.ai/models/step-5", e.id);
    }
  }
  if (ap && preview.length && a5) {
    const iiP = ap.evaluations.artificial_analysis_intelligence_index;
    for (const e of preview) assert.ok(Math.abs(e.intelligenceIndex - iiP) < 0.35, `${e.id}: II ${e.intelligenceIndex}, AA Step 5 Preview ${iiP}`);
  }
  // Fei2411's step-5 rows (Step 5 正式版) stay on step-5
  for (const e of entries.filter((x) => /^stepfun_.*::step-5(@|$)/.test(x.id))) assert.equal(e.baseModelId, "step-5", e.id);
});

test("AA API fixture: name and slug map to base slug + level", () => {
  const cases = [
    ["Claude Opus 5.5 (High, Default Fallback)", "claude-opus-5-5-high", "claude-opus-5-5", "high", false, "Claude Opus 5.5"],
    ["Claude Opus 5.5 (Max, Default Fallback)", "claude-opus-5-5", "claude-opus-5-5", "max", true, "Claude Opus 5.5"],
    ["GPT-6.2 Sol (Low)", "gpt-6-2-sol-low", "gpt-6-2-sol", "low", false, "GPT-6.2 Sol"],
    ["GLM-4.5V (Non-reasoning)", "glm-4-5v", "glm-4-5v", "none", true, "GLM-4.5V"],
    ["MiMo-V2.5-Pro (Reasoning)", "mimo-v2-5-pro", "mimo-v2-5-pro", "default", true, "MiMo-V2.5-Pro"],
    ["Kimi K3.1 Pro", "kimi-k3-1-pro", "kimi-k3-1-pro", "default", true, "Kimi K3.1 Pro"],
    ["Qwen4 Max", "qwen4-max", "qwen4-max", "default", true, "Qwen4 Max"],
    ["Claude 4.5 Haiku (Reasoning)", "claude-4-5-haiku-reasoning", "claude-4-5-haiku", "default", false, "Claude 4.5 Haiku"],
    ["DeepSeek V4 Pro 0813 (Non-reasoning)", "deepseek-v4-pro-non-reasoning", "deepseek-v4-pro", "none", false, "DeepSeek V4 Pro 0813"],
    ["Claude Sonnet 4.6 (Non-reasoning, High)", "claude-sonnet-4-6", "claude-sonnet-4-6", "none", true, "Claude Sonnet 4.6"],
    ["Qwen3.8 Max (0902)", "qwen3-8-max", "qwen3-8-max", "default", true, "Qwen3.8 Max (0902)"],
    ["Inkling (Xhigh)", "inkling", "inkling", "xhigh", true, "Inkling"],
    ["GPT-6.3 Astra (Persistent)", "gpt-6-3-astra-persistent", "gpt-6-3-astra", "persistent", false, "GPT-6.3 Astra"],
  ];
  for (const [name, slug, base, effort, headline, baseName] of cases) {
    const r = RD.parseAaApiLevel(name, slug);
    assert.deepEqual([r.baseSlug, r.effort, r.isHeadline, r.baseName], [base, effort, headline, baseName], `${name} / ${slug}`);
  }
  assert.ok(!/fallback/i.test(RD.normalizeBaseDisplay(RD.parseAaApiLevel("Claude Opus 5.5 (Max, Default Fallback)", "claude-opus-5-5").baseName)));
});

test("AA API fixture: parsed values match the recorded response", () => {
  const recs = RD.parseAaApiModels({ data: aaFixtureItems() });
  const by = new Map(recs.map((r) => [r.slug, r]));
  const opusHigh = by.get("claude-opus-5-5-high");
  assert.ok(opusHigh, "claude-opus-5-5-high missing from fixture");
  assert.equal(opusHigh.baseSlug, "claude-opus-5-5");
  assert.equal(opusHigh.effort, "high");
  assert.ok(approx(opusHigh.intelligenceIndex, 51.8), `Opus 5.5 high II ${opusHigh.intelligenceIndex}`);
  assert.ok(approx(opusHigh.costPerTaskUsd, 3.4647), `Opus 5.5 high cost/task ${opusHigh.costPerTaskUsd}`);
  assert.ok(opusHigh.id && opusHigh.creatorId, "id / creatorId missing");
  assert.equal(opusHigh.creatorName, "Anthropic");
  assert.ok(approx(opusHigh.pricing.blended3to1Per1M, (3 * opusHigh.pricing.inputPer1M + opusHigh.pricing.outputPer1M) / 4));
  assert.ok(approx(opusHigh.pricing.blended7to2to1Per1M, 0.7 * opusHigh.pricing.cacheHitPer1M + 0.2 * opusHigh.pricing.inputPer1M + 0.1 * opusHigh.pricing.outputPer1M));
  const raw = aaFixtureItems().find((m) => m.slug === "claude-opus-5-5-high");
  assert.equal(opusHigh.speed.outputTokPerSec, raw.performance_v3.mean_output_tokens_per_second, "speed must come from performance_v3");
  for (const k of ["engineering", "financeAndAccounting", "strategyAndOps", "legal", "healthcareAndMedical", "economics"]) {
    assert.ok(opusHigh.benchmarks[k] != null, `Opus 5.5 high ${k} missing`);
  }
  // performance goes null on 2026-12-10: speed still comes from performance_v3
  const noLegacy = RD.parseAaApiModels({ data: [{ ...raw, performance: null }] })[0];
  assert.equal(noLegacy.speed.outputTokPerSec, raw.performance_v3.mean_output_tokens_per_second);
  assert.deepEqual(RD.parseAaApiModels({}), []);
  assert.deepEqual(RD.parseAaApiModels(null), []);
});

test("AA API fixture: merge — API wins, Priors sub-tests kept, levels matched, fallback untouched", () => {
  const recs = RD.parseAaApiModels({ data: aaFixtureItems() });
  const pv = (base, effort, ii, cpt, extra = {}) => ({
    variantKey: effort === "default" ? base : `${base}--${effort}`, baseSlug: base, effort, baseDisplay: extra.baseDisplay || base,
    intelligenceIndex: ii, costPerTaskUsd: cpt, iiDate: "2026-11-20", aaSource: "priors",
    benchmarks: { intelligenceIndex: Math.round(ii * 10) / 10, hle: 55.6, ...(extra.benchmarks || {}) },
    pricing: { inputPer1M: 1, outputPer1M: 1, blended3to1Per1M: 1 }, speed: null, ...extra,
  });
  const map = new Map([
    ["claude-opus-5-5", new Map([["high", pv("claude-opus-5-5", "high", 51.79, 3.46, { baseDisplay: "Claude Opus 5.5" })], ["medium", pv("claude-opus-5-5", "medium", 48.26, 2.45)]])],
    ["qwen4-max", new Map([["xhigh", pv("qwen4-max", "xhigh", 42.79, 3.2681)]])],
    ["claude-haiku-4-5", new Map([["default", pv("claude-haiku-4-5", "default", 7.43, 0.5318)]])],
  ]);
  const { stats, replaced } = RD.mergeAaApiVariants(map, recs, new Map(), "2026-11-27");
  const opus = map.get("claude-opus-5-5");
  const h = opus.get("high");
  assert.equal(h.aaSource, "api");
  assert.ok(approx(h.intelligenceIndex, 51.8) && approx(h.costPerTaskUsd, 3.4647), `Opus high ${h.intelligenceIndex} / ${h.costPerTaskUsd}`);
  assert.equal(h.benchmarks.hle, 55.6, "Priors per-test score dropped");
  assert.ok(h.benchmarks.engineering != null, "API capability index missing");
  assert.equal(h.pricing.inputPer1M, recs.find((r) => r.slug === "claude-opus-5-5-high").pricing.inputPer1M, "API price must win");
  assert.equal(h.displayName, "Claude Opus 5.5 (high)");
  assert.equal(h.iiDate, "2026-11-27");
  assert.equal(opus.get("max").aaSource, "api", "headline Max level missing");
  assert.equal(opus.get("max").variantKey, "claude-opus-5-5--max");
  assert.equal(opus.get("low").aaSource, "api");
  assert.equal(opus.get("medium").aaSource, "priors", "a level the API lacks keeps its Priors value");
  assert.ok(!opus.has("default"), "Opus must not gain a default level");
  // "Qwen4 Max" (no level) matches the existing xhigh level by score; "Claude 4.5 Haiku (Reasoning)" aliases to claude-haiku-4-5
  assert.deepEqual([...map.get("qwen4-max").keys()], ["xhigh"]);
  assert.equal(map.get("qwen4-max").get("xhigh").aaSource, "api");
  assert.equal(map.get("claude-haiku-4-5").get("default").aaSource, "api");
  assert.ok(!map.has("qwen4") && !map.has("claude-4-5-haiku"), "API slug split into a wrong base");
  // DeepSeek V4 Pro 0813 maps to the existing key via MODEL_ALIASES; Mistral Large 4 Preview is a new base
  assert.equal(map.get("deepseek-v4-pro-0813")?.get("none")?.aaSource, "api");
  assert.equal(map.get("mistral-large-4-preview")?.get("default")?.displayName, "Mistral Large 4 Preview");
  // unscored / no cost per task / minimal are skipped
  assert.ok(!map.has("gemini-3-5-flash") && !map.has("muse-wonder-full") && !map.has("glm-4-5v"));
  assert.ok(stats.skipped.noScore + stats.skipped.noCostPerTask >= 3, JSON.stringify(stats.skipped));
  const r = replaced.find((x) => x.key === "claude-opus-5-5|high");
  assert.ok(r && r.droppedSource === "priors" && approx(r.dropped, 51.79) && approx(r.kept, 51.8), JSON.stringify(r));
  // No API data (key missing or request failed): variants keep their Fei2411 / Priors values
  const fb = new Map([["claude-opus-5-5", new Map([["high", pv("claude-opus-5-5", "high", 51.79, 3.46)]])]]);
  const before = structuredClone([...fb.get("claude-opus-5-5").entries()]);
  const none = RD.mergeAaApiVariants(fb, RD.parseAaApiModels({ data: [] }), new Map(), "2026-11-27");
  assert.equal(none.stats.variantsFromApi, 0);
  assert.deepEqual([...fb.get("claude-opus-5-5").entries()], before);
});

// fetchAaApiModels is async and test() is not: run the fake-fetch scripts first, assert below.
const aaClientRun = async (script) => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, key: opts.headers["x-api-key"] });
    const step = script.shift();
    if (step instanceof Error) throw step;
    if (typeof step === "number") return { ok: false, status: step, headers: { get: () => null } };
    return { ok: true, status: 200, json: async () => structuredClone(step) };
  };
  const out = await RD.fetchAaApiModels("test-key", { fetchImpl, sleep: async () => {} }).catch((e) => e);
  return { out, calls };
};
const [aaP1, aaP2] = AA_FIXTURE.pages;
const aaClient = {
  ok: await aaClientRun([429, 503, aaP1, new Error("socket hang up"), aaP2]),
  denied: await aaClientRun([403]),
  exhausted: await aaClientRun([500, 500, 500, 500, 500]),
  noKey: await RD.fetchAaApiModels("").catch((e) => e),
};
test("AA API client: all pages, retries 429/5xx, stops on 403, key only in the header", () => {
  const [p1, p2] = [aaP1, aaP2];
  const { ok, denied, exhausted, noKey } = aaClient;
  assert.ok(!(ok.out instanceof Error), ok.out?.message);
  assert.equal(ok.out.pages, 2);
  assert.equal(ok.out.data.length, p1.data.length + p2.data.length);
  assert.equal(ok.out.tier, "free");
  assert.equal(ok.calls.length, 5);
  assert.ok(ok.calls.every((c) => c.key === "test-key" && !c.url.includes("test-key")), "key must travel only in the x-api-key header");
  assert.ok(ok.calls[0].url.startsWith(`${AA_FREE_URL}?page=1`) && ok.calls[4].url.endsWith("page=2"));
  assert.ok(denied.out instanceof Error && /HTTP 403/.test(denied.out.message) && denied.calls.length === 1, "403 must fail without retry");
  assert.ok(!/test-key/.test(denied.out.message), "error message leaks the key");
  assert.ok(exhausted.out instanceof Error && exhausted.calls.length === 5);
  assert.ok(noKey instanceof Error && /AA_API_KEY not set/.test(noKey.message));
});

// AA API snapshot and fetch policy (scripts/aa-snapshot.mjs): fake fetch, temp files, no network.
const AAS = await import("./aa-snapshot.mjs");
const CA = await import("./check-alerts.mjs");

test("Arena alerts: no rows placed, a failed read kept on the saved copy, a board not republished for weeks", () => {
  // Alerts: no rows placed, a failed read on the saved copy, a board not republished for weeks.
  const ok = { name: "Arena", ok: true, matchedVariants: 30, oldestBoardDate: "2026-12-01" };
  const now = Date.parse("2026-12-16T00:00:00Z");
  assert.deepEqual(CA.sourceFailures({ arena: ok }, now), []);
  assert.equal(CA.sourceFailures({ arena: { ...ok, matchedVariants: 0 } }, now).length, 1);
  const kept = CA.sourceFailures({ arena: { ...ok, ok: false, usedSnapshot: true, fetchedAt: "2026-12-10T06:00:00Z", error: "HTTP 503" } }, now);
  assert.equal(kept.length, 1);
  assert.match(kept[0].error, /HTTP 503; the site shows the last good read from 2026-12-10/);
  const stale = CA.sourceFailures({ arena: { ...ok, oldestBoardDate: "2026-10-01" } }, now);
  assert.equal(stale.length, 1);
  assert.match(stale[0].error, /last published on 2026-10-01, 76 days ago/);
});
const AA_NOW = new Date("2026-11-28T12:00:00Z");
const hoursAgo = (h) => new Date(AA_NOW.getTime() - h * 3600e3).toISOString();
const aaFixtureJson = () => ({ tier: "free", intelligence_index_version: 5, pages: 2, data: aaFixtureItems() });
const aaPolicyRun = async ({ snapAgeH = null, rate = null, eventName = "push", force = false, key = "test-key", script = null } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-snap-"));
  const snapshotPath = path.join(dir, "models-free.json.gz");
  const ratePath = path.join(dir, "rate.json");
  if (snapAgeH != null) AAS.writeSnapshot(aaFixtureJson(), hoursAgo(snapAgeH), snapshotPath);
  if (rate) AAS.writeRate(rate, ratePath);
  const calls = [];
  const logs = [];
  // Default script: both fixture pages with rate headers (90 left after page 1, 89 after page 2).
  const steps = script ? [...script] : [{ body: aaP1, remaining: 90 }, { body: aaP2, remaining: 89 }];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, key: opts.headers["x-api-key"] });
    const st = steps.shift();
    const h = { "x-ratelimit-limit": "100", ...(st.remaining != null ? { "x-ratelimit-remaining": String(st.remaining), "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3 * 3600) } : {}), ...(st.retryAfter ? { "retry-after": String(st.retryAfter) } : {}) };
    const headers = { get: (k) => h[k.toLowerCase()] ?? null };
    if (st.status) return { ok: false, status: st.status, headers };
    return { ok: true, status: 200, headers, json: async () => structuredClone(st.body) };
  };
  const out = await AAS.loadAaApi({
    apiKey: key, fetchModels: RD.fetchAaApiModels, fetchOpts: { fetchImpl, sleep: async () => {} },
    eventName, forceRefresh: force, now: AA_NOW, snapshotPath, ratePath, log: (m) => logs.push(m),
  });
  const res = { out, calls, logs, snap: AAS.readSnapshot(snapshotPath), rate: AAS.readRate(ratePath), rateText: fs.existsSync(ratePath) ? fs.readFileSync(ratePath, "utf8") : "" };
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
};
const aaSourceFrom = (r) => ({ name: "Artificial Analysis API (free tier)", url: AA_FREE_URL, ok: Boolean(r.out.json), modelCount: r.out.json ? RD.parseAaApiModels(r.out.json).length : 0, ...r.out.status });
const aaPolicy = {
  fresh: await aaPolicyRun({ snapAgeH: 2 }),
  scheduled: await aaPolicyRun({ snapAgeH: 2, eventName: "schedule" }),
  forced: await aaPolicyRun({ snapAgeH: 1, force: true }),
  stale: await aaPolicyRun({ snapAgeH: 7 }),
  none: await aaPolicyRun({}),
  limited: await aaPolicyRun({ snapAgeH: 10, script: [{ status: 429, remaining: 0, retryAfter: 3 * 3600 }] }),
  lowSkip: await aaPolicyRun({ snapAgeH: 10, eventName: "schedule", rate: { checkedAt: hoursAgo(1), status: 200, limit: 100, remaining: 5, resetAt: hoursAgo(-3) } }),
  lowExpired: await aaPolicyRun({ snapAgeH: 10, rate: { checkedAt: hoursAgo(30), status: 200, limit: 100, remaining: 2, resetAt: hoursAgo(6) } }),
  enough: await aaPolicyRun({ snapAgeH: 10, rate: { checkedAt: hoursAgo(1), status: 200, limit: 100, remaining: 8, resetAt: hoursAgo(-3) } }),
  down: await aaPolicyRun({ snapAgeH: 30, script: [{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }] }),
  downNoSnap: await aaPolicyRun({ script: [{ status: 403 }] }),
  noKey: await aaPolicyRun({ snapAgeH: 10, key: "" }),
};

test("AA snapshot: fresh snapshot is used without a request", () => {
  const { out, calls } = aaPolicy.fresh;
  assert.equal(calls.length, 0);
  assert.equal(out.status.cached, true);
  assert.equal(out.status.ageHours, 2);
  assert.equal(out.status.error, null);
  assert.equal(out.json.data.length, aaFixtureItems().length);
  assert.ok(RD.parseAaApiModels(out.json).length > 0, "snapshot does not parse as API data");
  assert.deepEqual(CA.sourceFailures({ aaApi: aaSourceFrom(aaPolicy.fresh) }), []);
});

test("AA snapshot: live fetch on schedule, --refresh-aa, stale (> 6 h) or missing snapshot", () => {
  for (const [name, r, reason] of [["scheduled", aaPolicy.scheduled, "scheduled"], ["forced", aaPolicy.forced, "forced"], ["stale", aaPolicy.stale, "stale"], ["none", aaPolicy.none, "no-snapshot"], ["lowExpired", aaPolicy.lowExpired, "stale"], ["enough", aaPolicy.enough, "stale"]]) {
    assert.equal(r.calls.length, 2, `${name}: ${r.calls.length} requests`);
    assert.equal(r.out.status.fetchReason, reason, name);
    assert.equal(r.out.status.cached, false, name);
    assert.equal(r.out.status.fetchedAt, AA_NOW.toISOString(), name);
    assert.equal(r.snap?.fetchedAt, AA_NOW.toISOString(), `${name}: snapshot not rewritten`);
    assert.equal(r.snap.data.length, aaP1.data.length + aaP2.data.length);
    assert.equal(r.snap.pages, 2);
    assert.equal(r.rate?.remaining, 89, `${name}: rate.json not updated`);
    assert.ok(r.calls.every((c) => c.key === "test-key" && !c.url.includes("test-key")));
  }
});

test("AA snapshot: 429 falls back to the snapshot, one request, not a failure", () => {
  const r = aaPolicy.limited;
  assert.equal(r.calls.length, 1, "a 429 with a 3 h Retry-After must not be retried");
  assert.equal(r.out.status.cached, true);
  assert.equal(r.out.status.ageHours, 10);
  assert.match(r.out.status.error, /HTTP 429/);
  assert.equal(r.rate?.remaining, 0);
  assert.equal(r.rate?.status, 429);
  assert.ok(Date.parse(r.rate.resetAt) > Date.now(), "resetAt not in the future");
  assert.equal(r.snap.fetchedAt, hoursAgo(10), "failed fetch must not touch the snapshot");
  assert.deepEqual(CA.sourceFailures({ aaApi: aaSourceFrom(r) }), []);
  // Any other failure: same fallback
  assert.equal(aaPolicy.down.calls.length, 5);
  assert.equal(aaPolicy.down.out.status.cached, true);
  assert.match(aaPolicy.down.out.status.error, /HTTP 503/);
  assert.deepEqual(CA.sourceFailures({ aaApi: aaSourceFrom(aaPolicy.down) }), []);
  assert.equal(aaPolicy.noKey.calls.length, 0);
  assert.equal(aaPolicy.noKey.out.status.cached, true);
  assert.match(aaPolicy.noKey.out.status.error, /AA_API_KEY not set/);
  for (const x of Object.values(aaPolicy)) {
    assert.ok(!JSON.stringify(x.out.status).includes("test-key") && !x.logs.join("\n").includes("test-key") && !x.rateText.includes("test-key"), "key leaked into status, log or rate.json");
  }
});

test("AA snapshot: low X-RateLimit-Remaining before the reset skips the fetch", () => {
  const r = aaPolicy.lowSkip;
  assert.equal(r.calls.length, 0, "5 left < 2 pages + 4 margin: must skip");
  assert.equal(r.out.status.fetchReason, "rate-limit");
  assert.equal(r.out.status.cached, true);
  assert.match(r.out.status.error, /Rate limit: 5 of 100/);
  const d = (rem, resetH) => AAS.decideAaFetch({ snapshot: { fetchedAt: hoursAgo(10), pages: 4 }, rate: { remaining: rem, resetAt: hoursAgo(-resetH) }, hasKey: true, now: AA_NOW });
  assert.equal(d(7, 3).fetch, false, "4 pages + 4 margin = 8 needed");
  assert.equal(d(8, 3).fetch, true);
  assert.equal(d(0, -1).fetch, true, "reset already passed");
});

test("AA snapshot: stale (> 48 h) or missing snapshot alerts; data alert auto-closes when fresh", () => {
  const ok = aaSourceFrom(aaPolicy.fresh);
  assert.equal(AAS.aaApiAlert(ok), null);
  assert.equal(AAS.aaApiAlert({ ...ok, ageHours: 47.9 }), null);
  assert.match(AAS.aaApiAlert({ ...ok, ageHours: 48.1, error: "HTTP 429 for x" }), /48\.1 h old.*HTTP 429/);
  const stale = CA.sourceFailures({ aaApi: { ...ok, ageHours: 60 } });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].url, AA_FREE_URL);
  const missing = aaSourceFrom(aaPolicy.downNoSnap);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /HTTP 403/);
  assert.equal(CA.sourceFailures({ aaApi: missing }).length, 1);
  assert.equal(CA.sourceFailures({ aaApi: aaSourceFrom(aaPolicy.none) }).length, 0, "a live fetch is healthy");
  assert.equal(CA.sourceFailures({ aaApi: { ...ok, cached: false, ageHours: 0 }, fei2411: { ok: true, rowCount: 5 } }).length, 0);
});

test("AA snapshot: committed snapshot exists, parses and is wired into the build and the CI commit", () => {
  assert.ok(fs.existsSync(AAS.SNAPSHOT_PATH), "data/aa-api/models-free.json.gz missing");
  const snap = AAS.readSnapshot();
  assert.ok(snap, "committed snapshot does not parse");
  for (const k of ["fetchedAt", "tier", "intelligenceIndexVersion", "pages", "data"]) assert.ok(k in snap, `snapshot.${k} missing`);
  assert.equal(snap.tier, "free");
  assert.ok(snap.pages >= 1 && snap.data.length >= 100, `${snap.data.length} models over ${snap.pages} pages`);
  assert.ok(!Number.isNaN(Date.parse(snap.fetchedAt)));
  assert.ok(RD.parseAaApiModels(AAS.snapshotAsApiJson(snap)).length > 0);
  if (fs.existsSync(AAS.RATE_PATH)) assert.ok(AAS.readRate(), "data/aa-api/rate.json does not parse");
  assert.ok(workflowYml.includes("data/aa-api/models-free.json.gz") && workflowYml.includes("data/aa-api/rate.json"), "deploy.yml does not commit the AA snapshot");
  const s = dataset.sources?.aaApi;
  // CI commits a newer snapshot after each scheduled fetch; a combined.json built from an older one is fine until the next rebuild.
  if (s?.ok && s.cached) assert.ok(Date.parse(s.fetchedAt) <= Date.parse(snap.fetchedAt), "combined.json was built from a snapshot newer than the committed one");
});

test("Dead AA v2 data URL is gone", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "refresh-data.mjs"), "utf8");
  assert.ok(!src.includes("api/v2/data/llms"), "refresh-data.mjs still references /api/v2/data/llms/models (HTTP 410)");
  assert.ok(!/usedApiV2/.test(src), "usedApiV2 flag still present");
  assert.equal(RD.SOURCES.aaApi, AA_FREE_URL);
  assert.ok(!("usedApiV2" in (dataset.sources?.artificialAnalysis || {})), "combined.json still has artificialAnalysis.usedApiV2");
});

// 1f. Cost metric menu matches the app's cost modes, each mode has data
test("Cost metric options match COST_MODES and every mode has priced entries", () => {
  const sel = html.match(/<select id="costMode"[\s\S]*?<\/select>/)?.[0] || "";
  const opts = [...sel.matchAll(/<option value="(\w+)"/g)].map((m) => m[1]).sort();
  const block = appJs.match(/const COST_MODES = \{([\s\S]*?)\n\};/)?.[1] || "";
  const modes = [...block.matchAll(/^\s+(\w+): \{/gm)].map((m) => m[1]).sort();
  assert.deepEqual(opts, modes, `costMode options ${opts} != COST_MODES ${modes}`);
  const has = {
    task: (e) => e.aaCostPerTaskUsd > 0,
    agent: (e) => e.codingAgent?.costPerTaskUsd > 0,
    cursor: (e) => e.cursorBench?.costPerTaskUsd > 0,
    arena: (e) => e.arena?.costPerTaskUsd > 0,
    turn: (e) => e.t3Turn?.costPerTurnUsd > 0,
    tokens: (e) => (e.aaPricing?.blended3to1Per1M ?? e.listBlendedUsdPerMtok) > 0,
  };
  for (const m of modes) {
    assert.ok(has[m], `No data check for cost mode ${m}`);
    const n = entries.filter(has[m]).length;
    assert.ok(n >= 100, `Cost mode ${m} has only ${n} priced entries`);
  }
});

// 1z. One creator per model, one colour per creator (bars of a vendor share its colour)
test("Each model has one creator and each creator one colour", () => {
  const creatorsByModel = new Map(), colorsByCreator = new Map();
  for (const e of entries) {
    if (!e.baseModelId) continue;
    (creatorsByModel.get(e.baseModelId) || creatorsByModel.set(e.baseModelId, new Set()).get(e.baseModelId)).add(e.modelCreator);
    (colorsByCreator.get(e.modelCreator) || colorsByCreator.set(e.modelCreator, new Set()).get(e.modelCreator)).add(e.color);
  }
  const multiCreator = [...creatorsByModel].filter(([, v]) => v.size > 1).map(([k, v]) => `${k}: ${[...v].join("/")}`);
  assert.deepEqual(multiCreator, [], "models with several creators");
  const multiColor = [...colorsByCreator].filter(([, v]) => v.size > 1).map(([k, v]) => `${k}: ${[...v].join("/")}`);
  assert.deepEqual(multiColor, [], "creators with several colours");
  const argon = entries.filter((e) => e.baseModelId === "gemini-4-argon");
  // Argon left Google AI plans on 2026-11-30 (data/discontinued.json); any rows left elsewhere are still Google's.
  assert.ok(argon.every((e) => e.modelCreator === "Google"), "Gemini 4 Argon is Google's on every plan");
});

// 2. Dataset size & uniqueness
test("Dataset has expected scale and zero duplicate entry IDs", () => {
  assert.ok(entries.length >= 500, `Expected >= 500 entries, got ${entries.length}`);
  assert.ok((dataset.stats?.uniqueModels || 0) >= 50, `Expected >= 50 models, got ${dataset.stats?.uniqueModels}`);
  assert.ok((dataset.stats?.uniqueVariants || 0) >= 100, `Expected >= 100 variants, got ${dataset.stats?.uniqueVariants}`);
  const ids = new Set();
  for (const e of entries) {
    assert.ok(e.id, "Entry missing id");
    assert.ok(!ids.has(e.id), `Duplicate entry id: ${e.id}`);
    ids.add(e.id);
  }
});

// 3. Pricing, subsidy bounds, and benchmark sanity
test("All entries have valid AA cost/task, intelligence, token pricing, and sane subsidies", () => {
  let missingTokenPrice = 0;
  for (const e of entries) {
    if (e.agentOnly) {
      // Copilot rows AA has only on its Coding Agent Index (Copilot Fusion, unscored listed models): the
      // agent run's cost and score stand in; no Intelligence Index or AA task cost (see the Copilot tests).
      assert.ok(e.aaCostPerTaskUsd == null && e.intelligenceIndex == null, `${e.id}: agent-only row with an AA task value`);
      assert.ok(e.codingAgent?.costPerTaskUsd > 0 && Number.isFinite(e.codingAgent?.index), `Invalid codingAgent run on ${e.id}`);
    } else {
      assert.ok(Number.isFinite(e.aaCostPerTaskUsd) && e.aaCostPerTaskUsd > 0, `Invalid aaCostPerTaskUsd on ${e.id}`);
      assert.ok(Number.isFinite(e.intelligenceIndex), `Invalid intelligenceIndex on ${e.id}`);
    }
    if (e.billing === "subscription" && !e.unmetered) {
      assert.ok(
        Number.isFinite(e.subsidyMultiple) && e.subsidyMultiple >= 0.85,
        `Suspicious subsidyMultiple (${e.subsidyMultiple}x) on ${e.id} — possible unit/workload mismatch`
      );
      if (e.subsidyMultiple > 100) console.log(`     Note: ${e.id} subsidyMultiple ${e.subsidyMultiple}x (>100x, upstream value)`);
      // Workload-mix corrections only rescale Fei2411's standard-mix multiple by a blend ratio
      // (~1.0-2.3x today; cheap-cache models can go higher); beyond 4x is a currency/unit error (e.g. CNY list price read as USD).
      // Fei-native value: the "Fable only" reading where Fei measured that one; pooled cells moved by the pool.
      const feiNative = e.subsidyReadings && Math.abs(e.subsidyReadings.own * 2 - e.subsidyMultiple) < 0.01 * e.subsidyMultiple && !/周帽不套/.test(e.decisionNote || "")
        ? e.subsidyReadings.own
        : e.subsidyMultiple;
      if (e.origin === "fei2411" && e.upstreamSubsidyMultiple > 0 && !e.pooled) {
        const ratio = feiNative / e.upstreamSubsidyMultiple;
        assert.ok(
          ratio >= 0.95 && ratio <= 4,
          `${e.id} (${e.feiWorkload}) subsidy ${e.subsidyMultiple}x is ${ratio.toFixed(2)}x Fei2411's standard-mix ${e.upstreamSubsidyMultiple}x — currency/unit mismatch?`
        );
      }
      if (e.origin === "fei2411" && e.monthlyTokens > 0 && e.priceUsd > 0 && e.listBlendedUsdPerMtok > 0) {
        const implied = ((e.monthlyTokens / 1e6) * e.listBlendedUsdPerMtok) / e.priceUsd;
        const relDiff = Math.abs(implied - feiNative) / feiNative;
        assert.ok(
          relDiff <= 0.1,
          `Subsidy mismatch on ${e.id}: ${feiNative}x vs implied ${implied.toFixed(2)}x (monthlyTokens × listBlended / priceUsd)`
        );
      }
    }
    const p = e.aaPricing || {};
    const mtok = p.blended3to1Per1M ?? p.blended7to2to1Per1M ?? e.listBlendedUsdPerMtok;
    if (!e.agentOnly && (mtok == null || !Number.isFinite(mtok) || mtok <= 0)) missingTokenPrice++; // a router (Fusion) or unpriced model has no one token price
  }
  assert.equal(missingTokenPrice, 0, `${missingTokenPrice} entries missing blended token pricing`);
});

// 4. OpenRouter context window & domain backfill
test("OpenRouter backfilled context windows across >= 60% of models", () => {
  assert.ok(
    (dataset.stats?.openRouterBackfilledContext || 0) > 0,
    "Expected openRouterBackfilledContext > 0"
  );
  const byModel = new Map();
  for (const e of entries) {
    if (!byModel.has(e.baseModelId)) byModel.set(e.baseModelId, e.contextWindowTokens);
  }
  const withCtx = [...byModel.values()].filter((v) => v != null && v > 0).length;
  const pct = (withCtx / byModel.size) * 100;
  assert.ok(pct >= 60, `Context window coverage too low: ${withCtx}/${byModel.size} (${pct.toFixed(1)}%)`);
});

// 5. Kilo Pass live tiers & net multiple (50% bonus / 5% fee = 1.4286x)
test("Kilo Pass tiers are present with exact fee-adjusted 1.43x multiple", () => {
  const kilo = entries.filter((e) => e.origin === "kilo-pass");
  assert.ok(kilo.length > 0, "No Kilo Pass entries found");
  const expectedTiers = new Map([
    ["Kilo Pass Starter (Annual)", 19.95],
    ["Kilo Pass Pro (Annual)", 51.45],
    ["Kilo Pass Expert (Annual)", 208.95],
  ]);
  for (const [planName, expectedFee] of expectedTiers.entries()) {
    const matches = kilo.filter((e) => e.plan === planName);
    assert.ok(matches.length > 0, `Missing Kilo Pass tier: ${planName}`);
    const sample = matches[0];
    assert.ok(Math.abs(sample.priceUsd - expectedFee) < 0.02, `${planName} fee ${sample.priceUsd} !== ${expectedFee}`);
    assert.ok(Math.abs(sample.subsidyMultiple - 1.4286) < 0.01, `${planName} multiple ${sample.subsidyMultiple} !== 1.4286`);
    assert.equal(sample.openEndpoint, true, `${planName} should be openEndpoint=true`);
    assert.deepEqual(sample.quotaWindows, [], `${planName} should have no time windows (credit balance)`);
  }
});

// 6. Harness & Quota Reset Window classification
test("All entries have valid harness/quotaWindow metadata and zero unclassified plans", () => {
  const validWindows = new Set(["5h", "daily", "weekly", "7d", "30d", "monthly", "payg", "none"]);
  for (const e of entries) {
    assert.ok(Array.isArray(e.quotaWindows) && e.quotaWindows.every((w) => validWindows.has(w)), `Invalid quotaWindows on ${e.id}`);
    assert.equal(typeof e.openEndpoint, "boolean", `Missing openEndpoint on ${e.id}`);
    assert.ok(e.harness && typeof e.harness === "string", `Missing harness on ${e.id}`);
    assert.ok(validWindows.has(e.quotaWindow), `Invalid quotaWindow "${e.quotaWindow}" on ${e.id}`);
    assert.ok(e.quotaWindowLabel && typeof e.quotaWindowLabel === "string", `Missing quotaWindowLabel on ${e.id}`);
  }
  const unclassified = dataset.stats?.unclassifiedPlans || [];
  if (unclassified.length > 0) {
    console.warn(`WARN  Unclassified plans (will trigger [New Plan] issue in CI): ${unclassified.join(", ")}`);
  }

  // Every row of a plan family carries the same windows; the primary window is one of them.
  const plansOf = (re) => entries.filter((e) => e.billing === "subscription" && re.test(e.plan));
  const expectPlans = (re, windows, openEndpoint, label) => {
    const rows = plansOf(re);
    assert.ok(rows.length > 0, `No ${label} rows`);
    for (const e of rows) {
      assert.equal(e.quotaWindows.join(), windows, `${e.id}: quotaWindows ${e.quotaWindows} (want ${windows})`);
      assert.equal(e.openEndpoint, openEndpoint, `${e.id}: openEndpoint`);
    }
  };
  expectPlans(/^Claude (Pro|Max)$/, "5h,weekly", false, "Claude Pro/Max");
  expectPlans(/^ChatGPT Plus\b/, "5h,weekly", false, "ChatGPT Plus");
  expectPlans(/^ChatGPT Pro\b/, "weekly", false, "ChatGPT Pro");
  expectPlans(/^GitHub Copilot\b/, "monthly", false, "GitHub Copilot");
  expectPlans(/^GLM Coding\b/, "weekly,5h", true, "GLM Coding");
  const byPlan = new Map();
  for (const e of entries) {
    if (!["none", "payg"].includes(e.quotaWindow)) assert.ok(e.quotaWindows.includes(e.quotaWindow), `${e.id}: primary window ${e.quotaWindow} not in ${e.quotaWindows}`);
    const prev = byPlan.get(e.plan);
    assert.ok(prev == null || prev === e.quotaWindows.join(), `${e.plan}: rows disagree on quotaWindows (${prev} vs ${e.quotaWindows})`);
    byPlan.set(e.plan, e.quotaWindows.join());
  }
  const api = entries.find((e) => e.billing === "metered");
  assert.ok(api && api.openEndpoint === true && api.quotaWindow === "payg", "Metered API classification mismatch");
});

// 7. DOM ID wiring between public/app.js and public/index.html
test("Every $('id') selector in public/app.js exists in public/index.html", () => {
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const jsIds = [...new Set([...appJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))];
  assert.ok(jsIds.length >= 25, `Unexpectedly few DOM selectors found: ${jsIds.length}`);
  const missing = jsIds.filter((id) => !htmlIds.has(id));
  assert.equal(missing.length, 0, `DOM IDs referenced in app.js missing from index.html: ${missing.join(", ")}`);
});

// 8. Interpolated & extrapolated reasoning effort invariants
test("Interpolated efforts are strictly bracketed and extrapolated efforts are valid", () => {
  const rank = { none: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
  const measuredByModel = new Map();
  const interpEntries = [];
  const extrapEntries = [];
  for (const e of entries) {
    if (e.effortEstimate === "interpolated") {
      interpEntries.push(e);
    } else if (e.effortEstimate === "extrapolated") {
      extrapEntries.push(e);
    } else if (rank[e.effort] != null) {
      if (!measuredByModel.has(e.baseModelId)) measuredByModel.set(e.baseModelId, []);
      measuredByModel.get(e.baseModelId).push(rank[e.effort]);
    }
  }
  for (const e of interpEntries) {
    const r = rank[e.effort];
    assert.ok(r != null, `Invalid interpolated effort "${e.effort}" on ${e.id}`);
    const mRanks = measuredByModel.get(e.baseModelId) || [];
    assert.ok(mRanks.some((x) => x < r), `Interpolated ${e.id} has no lower measured effort`);
    assert.ok(mRanks.some((x) => x > r), `Interpolated ${e.id} has no higher measured effort`);
  }
  assert.ok(extrapEntries.length > 0, "Expected extrapolated experimental effort variants > 0");
  for (const e of extrapEntries) {
    assert.ok(rank[e.effort] != null, `Invalid extrapolated effort "${e.effort}" on ${e.id}`);
    assert.ok(Number.isFinite(e.intelligenceIndex) && e.intelligenceIndex >= 1 && e.intelligenceIndex <= 95);
    assert.ok(Number.isFinite(e.aaCostPerTaskUsd) && e.aaCostPerTaskUsd > 0);
  }
  // Guard extrapolated monotonicity (catches benchmark clamping bugs like gdpval floor)
  const byModelEff = new Map();
  for (const e of entries) {
    if (rank[e.effort] == null) continue;
    if (!byModelEff.has(e.baseModelId)) byModelEff.set(e.baseModelId, new Map());
    if (!byModelEff.get(e.baseModelId).has(e.effort)) byModelEff.get(e.baseModelId).set(e.effort, e);
  }
  const orderedEffs = ["none", "low", "medium", "high", "xhigh", "max"];
  for (const [slug, m] of byModelEff.entries()) {
    const seq = orderedEffs.filter((ef) => m.has(ef)).map((ef) => m.get(ef));
    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i];
      const b = seq[i + 1];
      if (!a.effortEstimate && !b.effortEstimate) continue;
      assert.ok(
        b.intelligenceIndex >= a.intelligenceIndex - 0.5,
        `Extrapolated intelligence drop on ${slug} (${a.effort} ${a.intelligenceIndex} -> ${b.effort} ${b.intelligenceIndex})`
      );
      if (a.benchmarks?.gdpval != null && b.benchmarks?.gdpval != null) {
        assert.ok(
          b.benchmarks.gdpval >= a.benchmarks.gdpval - 15,
          `Extrapolated gdpval drop on ${slug} (${a.effort} ${a.benchmarks.gdpval} -> ${b.effort} ${b.benchmarks.gdpval})`
        );
      }
    }
  }
  const interpModels = [...new Map(interpEntries.map((e) => [e.modelId, `${e.modelDisplay} (II ${e.intelligenceIndex})`])).values()];
  const extrapModels = new Set(extrapEntries.map((e) => e.modelId));
  const arcModels = [...new Map(extrapEntries.filter((e) => e.effortEstimateSource === "arc-agi-2").map((e) => [e.modelId, e.modelDisplay])).values()];
  const acc = dataset.stats?.effortAccuracy;
  assert.ok(acc?.interp?.intelPts != null && acc.interp.intelPts <= 3.0, `Interp LOOCV error drifted: ${acc?.interp?.intelPts}`);
  assert.ok(acc?.extrap?.intelPts1 != null && acc.extrap.intelPts1 <= 3.5, `Extrap 1-step LOOCV error drifted: ${acc?.extrap?.intelPts1}`);
  assert.ok(acc?.extrap?.intelPtsAll != null && acc.extrap.intelPtsAll <= 5.0, `Extrap all-step LOOCV error drifted: ${acc?.extrap?.intelPtsAll}`);
  console.log(`     Interpolated (${interpModels.length}): ${interpModels.join(", ") || "none"}`);
  console.log(`     Extrapolated (${extrapModels.size} variants across ${extrapEntries.length} rows; ARC-AGI-2 fallback: ${arcModels.length}${arcModels.length ? " — " + arcModels.join(", ") : ""})`);
});

// 10. Shareable URL params, reasoning effort bounds, stale-while-revalidate & CI cache-busting wiring
test("Shareable URL params, effort bounds, stale-while-revalidate cache, and CI cache-busting are wired", () => {
  for (const param of ["bench", "min", "top", "conf", "fable", "billing", "range", "mode", "access", "no5h", "noweekly", "minEffort", "maxEffort", "budget", "cost", "plans", "efforts", "nointerp", "extrap", "est", "extra", "q", "group", "sort"]) {
    assert.ok(appJs.includes(`"${param}"`), `Missing URL param "${param}" in public/app.js`);
  }
  assert.ok(appJs.includes("readCachedDataset") && appJs.includes("writeCachedDataset"), "Missing Cache API stale-while-revalidate in public/app.js");
  assert.ok(appJs.includes("passesEffortBounds") && appJs.includes("passesAccessAndWindow"), "Missing effort/access/window filters in public/app.js");
  assert.ok(html.includes('id="rankMode"') && appJs.includes("pickTopModels"), "Missing Min/Top rank mode (rankMode select + pickTopModels)");
  assert.ok(html.includes('href="./styles.css"') && html.includes('src="./app.js"'), "index.html must reference ./styles.css and ./app.js");
  assert.ok(workflowYml.includes("GITHUB_SHA") && workflowYml.includes("?v="), "deploy.yml missing ?v=${GITHUB_SHA} cache-busting step");
});

// 11. Regression guard: pricing fallbacks recover rows missing upstream listPrice
test("Pricing fallbacks recover Fei2411 and Priors rows with omitted listPrice", () => {
  const has = (planRe, baseModel) =>
    entries.some((e) => e.billing === "subscription" && planRe.test(e.plan) && e.baseModelId === baseModel);
  assert.ok(has(/^Google AI Ultra 20x$/i, "gemini-4-neon"), "Missing gemini-4-neon on Google AI Ultra 20x");
  assert.ok(has(/^Google AI Ultra 20x$/i, "gemini-4-carbon"), "Missing gemini-4-carbon on Google AI Ultra 20x");
  assert.ok(has(/^Google AI Ultra 20x$/i, "gemini-4-hydrogen"), "Missing gemini-4-hydrogen on Google AI Ultra 20x");
  assert.ok(has(/^GitHub Copilot Pro\+$/i, "claude-sonnet-5-5"), "GitHub Copilot Pro+ must inherit Pro models (claude-sonnet-5-5)");
  assert.ok(has(/^Claude Ultra$/i, "claude-fable-5-2"), "Missing claude-fable-5-2 on Claude Ultra");
  assert.ok(has(/^ChatGPT Pro 20x$/i, "gpt-6-sol"), "Missing gpt-6-sol on ChatGPT Pro 20x");
  assert.ok(has(/^ChatGPT Pro 500$/i, "gpt-6-astra"), "Missing gpt-6-astra on ChatGPT Pro 500");
  assert.ok(has(/^ChatGPT Pro 500$/i, "gpt-6-sol"), "Missing gpt-6-sol on ChatGPT Pro 500");
  assert.ok(has(/^ChatGPT Pro 20x$/i, "gpt-6-1-sol"), "Missing gpt-6-1-sol on ChatGPT Pro 20x");

  // Guard against duplicate active subscription rows (e.g. dated model aliases on the same plan)
  const replaced = new Set(entries.map((e) => e.replacesId).filter(Boolean));
  const activeSubKeys = new Set();
  const modelsByPlan = new Map();
  for (const e of entries) {
    if (e.billing !== "subscription" || replaced.has(e.id)) continue;
    const key = `${e.plan}::${e.baseModelId}::${e.effort}::${e.isOffPeak ? "offpeak" : "std"}`;
    assert.ok(!activeSubKeys.has(key), `Duplicate active subscription entry: ${key}`);
    activeSubKeys.add(key);
    if (!modelsByPlan.has(e.plan)) modelsByPlan.set(e.plan, new Set());
    modelsByPlan.get(e.plan).add(e.baseModelId);
  }

  // Guard tier inheritance across multi-tier subscription ladders
  const ladders = [
    ["GitHub Copilot Pro", "GitHub Copilot Pro+", "GitHub Copilot Max"],
    ["Google AI Pro", "Google AI Ultra 5x", "Google AI Ultra 20x"],
    ["Claude Pro", "Claude Max", "Claude Ultra"],
    ["ChatGPT Plus", "ChatGPT Pro 10x", "ChatGPT Pro 20x", "ChatGPT Pro 500"],
    ["Kimi Plus", "Kimi Pro", "Kimi Max", "Kimi Ultra"],
  ];
  for (const ladder of ladders) {
    for (let i = 0; i < ladder.length - 1; i++) {
      const lo = modelsByPlan.get(ladder[i]) || new Set();
      const hi = modelsByPlan.get(ladder[i + 1]) || new Set();
      const missing = [...lo].filter((m) => !hi.has(m));
      assert.equal(
        missing.length,
        0,
        `${ladder[i + 1]} missing lower-tier models from ${ladder[i]}: ${missing.join(", ")}`
      );
    }
  }
});

// 12. Reliability model (docs/RELIABILITY.md)
const relStats = dataset.stats?.reliability || {};
const chains = dataset.stats?.chains || {};
const LEVEL_RANK = { high: 0, medium: 1, low: 2, speculative: 3 };
const genDate = String(dataset.generatedAt || "").slice(0, 10);
const baseOf = (id) => id.split("@")[0];
const byId = new Map(entries.map((e) => [e.id, e]));
const COST_OF = {
  task: (e) => e.aaCostPerTaskUsd > 0,
  agent: (e) => e.codingAgent?.costPerTaskUsd > 0,
  cursor: (e) => e.cursorBench?.costPerTaskUsd > 0,
  turn: (e) => e.t3Turn?.costPerTurnUsd > 0,
  tokens: () => true,
};

test("Every entry has rel with a valid level, finite σ terms, and a chain in stats.chains", () => {
  for (const e of entries) {
    const r = e.rel;
    assert.ok(r, `Missing rel on ${e.id}`);
    assert.ok(REL.LEVELS.includes(r.level), `Bad rel.level on ${e.id}: ${r.level}`);
    assert.ok(Number.isFinite(r.s) && r.s >= 0, `Bad rel.s on ${e.id}`);
    assert.ok(Number.isFinite(r.sigma) && r.sigma >= r.s - 1e-9, `Bad rel.sigma on ${e.id}`);
    assert.ok(chains[r.chain], `rel.chain ${r.chain} of ${e.id} missing from stats.chains`);
    for (const [m, has] of Object.entries(COST_OF)) {
      if (!has(e)) continue;
      assert.ok(Number.isFinite(r.c?.[m]) && r.c[m] > 0, `Missing rel.c.${m} on ${e.id}`);
      assert.ok(Number.isFinite(r.w?.[m]) && r.w[m] >= 0, `Missing rel.w.${m} on ${e.id}`);
    }
    assert.ok(Number.isFinite(r.score?.ii) && r.score.ii >= 0, `Missing rel.score.ii on ${e.id}`);
    if (Number.isFinite(r.lo)) assert.ok(r.lo < r.hi, `rel range inverted on ${e.id}`);
  }
});

test("Chain arithmetic: rel.s² = Σ step σ²; default level and range follow σ", () => {
  for (const e of entries) {
    const c = chains[e.rel.chain];
    const sum = c.steps.reduce((a, x) => a + x.s * x.s, 0);
    assert.ok(Math.abs(Math.sqrt(sum) - e.rel.s) < 2e-3, `${e.id}: rel.s ${e.rel.s} vs √Σσ² ${Math.sqrt(sum).toFixed(4)}`);
    const sigma = REL.qsum(e.rel.s, e.rel.w.task, e.rel.c.task, e.rel.x?.task);
    assert.ok(Math.abs(sigma - e.rel.sigma) < 2e-3, `${e.id}: rel.sigma mismatch`);
    assert.equal(e.rel.kind, REL.chainKind(c), `${e.id}: kind ${e.rel.kind}`);
    assert.equal(e.rel.gate, REL.highGate(c, { dataDate: e.dataDate, today: genDate })?.level ?? null, `${e.id}: gate ${e.rel.gate}`);
    const lvl = REL.worseLevel(REL.levelFromSigma(sigma, e.rel.kind), REL.levelFromScore(e.rel.score.ii), e.rel.cap, e.rel.gate);
    assert.equal(e.rel.level, lvl, `${e.id}: level ${e.rel.level} != ${lvl}`);
    if (c.steps.some((x) => x.k === "M4" || x.k === "M5")) assert.equal(e.rel.level, "speculative", `${e.id}: M4/M5 step must be Speculative`);
    const S = e.billing === "metered" ? 1 : (e.subsidyByMode?.task ?? e.subsidyMultiple) * (e.quotaMix?.task?.f ?? 1);
    if (!e.unmetered && S > 0 && Number.isFinite(e.rel.lo)) {
      const real = e.aaCostPerTaskUsd / S;
      assert.ok(Math.abs(e.rel.lo / (real * Math.exp(-REL.Z80 * sigma)) - 1) < 2e-3, `${e.id}: rel.lo off`);
      assert.ok(Math.abs(e.rel.hi / (real * Math.exp(REL.Z80 * sigma)) - 1) < 2e-3, `${e.id}: rel.hi off`);
    }
  }
});

test("A derived value is never above its source's level; upstream grade is a ceiling", () => {
  let checked = 0;
  for (const e of entries) {
    const c = chains[e.rel.chain];
    const anchorId = c.anchors?.[0];
    if (anchorId && REL.chainDerived(c)) {
      const effId = e.effort && e.id.includes("@") ? `${anchorId}@${e.effort}` : anchorId;
      const a = byId.get(effId) || entries.find((x) => baseOf(x.id) === anchorId);
      if (a) {
        checked++;
        const drop = c.drop || 0;
        assert.ok(e.rel.s * e.rel.s + drop >= a.rel.s * a.rel.s - 1e-6, `${e.id} σ_S ${e.rel.s} below its anchor ${a.id} ${a.rel.s}`);
        const lvl = (x, d = 0) => REL.levelFromSigma(Math.sqrt(x.rel.s * x.rel.s + d));
        assert.ok(LEVEL_RANK[lvl(e, drop)] >= LEVEL_RANK[lvl(a)], `${e.id} subsidy level above anchor ${a.id}`);
      }
    }
    if ((e.origin === "fei2411" || e.origin === "priors-repo") && LEVEL_RANK[e.confidence] != null) {
      assert.ok(LEVEL_RANK[e.rel.level] >= LEVEL_RANK[e.confidence], `${e.id}: level ${e.rel.level} above upstream ${e.confidence}`);
    }
  }
  assert.ok(checked >= 50, `Too few derived rows checked: ${checked}`);
});

test("Placeholder (M4) carryovers are Speculative; no ChatGPT 10x→20x or Fable 5.1→5.2 placeholder remains", () => {
  let m4 = 0;
  for (const e of entries) {
    const c = chains[e.rel.chain];
    if (c.steps.some((x) => x.k === "M4" || x.k === "M5")) {
      m4++;
      assert.equal(e.rel.level, "speculative", `${e.id} has an M4/M5 step but level ${e.rel.level}`);
    }
    assert.ok(!(e.origin === "shared-pool-assumed" && /^ChatGPT Pro 20x$/.test(e.plan)), `ChatGPT 10x→20x carryover still present: ${e.id}`);
    assert.ok(!(e.origin === "shared-pool-assumed" && /claude-fable/.test(e.baseModelId)), `Fable carryover placeholder still present: ${e.id}`);
  }
  console.log(`     M4/M5 rows (Speculative): ${m4}`);
});

test("Expired promotions and stale quota rows are absent", () => {
  for (const p of relStats.promoExpiry || []) {
    if (genDate <= p.until) continue;
    const hit = entries.filter((e) => e.plan === p.plan && e.baseModelId === p.model);
    assert.equal(hit.length, 0, `Expired promo still listed: ${p.plan} × ${p.model}`);
  }
  assert.ok(!entries.some((e) => e.plan === "Claude Pro" && e.baseModelId === "claude-fable-5-2"), "Claude Pro × Fable 5.2 launch-week row must be gone");
  for (const q of relStats.quotaChanges || []) {
    for (const e of entries.filter((x) => x.plan === q.plan && x.baseModelId === q.model && !REL.chainDerived(chains[x.rel.chain]))) {
      const d = REL.lastDate(e.dataDate);
      assert.ok(!(d && d < q.date) || e.rel.level === "speculative", `${e.id} predates quota change ${q.date}`);
    }
  }
  for (const r of relStats.modelRetirements || []) {
    if (genDate > r.after) assert.ok(!entries.some((e) => e.baseModelId === r.model), `Retired model ${r.model} still listed`);
  }
  for (const e of entries) {
    const d = REL.lastDate(e.dataDate);
    const sampled = chains[e.rel.chain].steps.some((x) => ["S3", "S4", "S5", "S6", "T", "prelim"].includes(x.k));
    if (sampled && d && REL.daysBetween(d, genDate) > 90) assert.notEqual(e.rel.level, "high", `${e.id}: data older than 90 days is High`);
    // Every measured-kind row, by its data date, whatever its steps.
    if (d && e.rel.kind === "measured" && REL.daysBetween(d, genDate) > REL.HIGH_MAX_AGE) assert.notEqual(e.rel.level, "high", `${e.id}: measured data older than 45 days is High`);
  }
});

test("High gates: a High measured row has no †, no single-source step and no age step; High cutoff per kind", () => {
  assert.deepEqual({ ...REL.LEVEL_SIGMA_HIGH }, { published: 0.18, measured: 0.26 });
  assert.deepEqual({ ...relStats.levelSigmaHigh }, { ...REL.LEVEL_SIGMA_HIGH }, "stats.reliability.levelSigmaHigh");
  assert.equal(REL.levelFromSigma(0.2), "medium", "default kind keeps the absolute 0.18");
  assert.equal(REL.levelFromSigma(0.2, "measured"), "high");
  assert.equal(REL.levelFromSigma(0.27, "measured"), "medium");
  let measured = 0;
  for (const e of entries) {
    const c = chains[e.rel.chain];
    if (e.rel.kind === "published") assert.ok(["S1", "S2"].includes(c.steps[0]?.k) && !REL.chainDerived(c), `${e.id}: published kind on ${c.steps.map((x) => x.k)}`);
    if (e.rel.level !== "high" || e.rel.kind !== "measured") continue;
    measured++;
    assert.ok(!REL.chainDerived(c) && !e.rel.sd, `${e.id}: High measured row with a transfer step (†)`);
    const single = c.steps.filter((x) => REL.SINGLE_SOURCE_KINDS.has(x.k)).map((x) => x.k);
    assert.deepEqual(single, [], `${e.id}: High measured row with a single-source step`);
    const age = c.steps.filter((x) => x.k === "T45" || x.k === "T90").map((x) => x.k);
    assert.deepEqual(age, [], `${e.id}: High measured row with data older than 45 days`);
    const dd = REL.lastDate(e.dataDate);
    assert.ok(!dd || REL.daysBetween(dd, genDate) <= REL.HIGH_MAX_AGE, `${e.id}: High measured row with data date ${dd}`);
    assert.ok(e.rel.sigma <= REL.LEVEL_SIGMA_HIGH.measured + 1e-9, `${e.id}: High measured σ ${e.rel.sigma}`);
  }
  for (const k of ["S4", "S5", "S6", "S7", "T", "prelim", "unresolved"]) assert.ok(REL.SINGLE_SOURCE_KINDS.has(k), `${k} not single-source`);
  const steps = (...ks) => REL.makeChain({ steps: ks.map((k) => ({ k, s: 0.1, t: k })) });
  assert.equal(REL.highGate(steps("S1", "P1"))?.level, "medium", "published + transfer is measured and gated");
  assert.equal(REL.highGate(steps("S2")), null);
  assert.equal(REL.highGate(steps("S3")), null);
  assert.equal(REL.highGate(steps("pooled")), null);
  assert.deepEqual(REL.highGate(steps("S3", "T45")).why, ["older than 45 days"]);
  assert.deepEqual(REL.highGate(steps("S4")).why, ["single source"]);
  assert.deepEqual(REL.highGate(steps("priors"), { dataDate: "2026-09-01~2026-10-01", today: "2026-11-30" }).why, ["older than 45 days"], "data date gates without a T45 step");
  assert.equal(REL.highGate(steps("priors"), { dataDate: "2026-10-16", today: "2026-11-30" }), null, "45 days is inside");
  assert.equal(REL.highGate(steps("S1"), { dataDate: "2026-01-01", today: "2026-11-30" }), null, "published rows have no age gate");
  console.log(`     High measured rows: ${measured}`);
});

test("Confirmation pooling: Plus GPT-6.2 Sol and Astra are pooled with Priors, Sol also with SemiAnalysis; GPT-6.1 Sol stays S4", () => {
  const cellRows = (m) => entries.filter((e) => e.plan === "ChatGPT Plus" && e.baseModelId === m);
  for (const m of ["gpt-6-2-sol", "gpt-6-2-astra"]) {
    const rows = cellRows(m);
    assert.ok(rows.length, `no ChatGPT Plus × ${m} rows`);
    for (const e of rows) {
      const c = chains[e.rel.chain];
      assert.deepEqual(c.steps.map((x) => x.k), ["pooled"], `${e.id} steps`);
      assert.equal(e.replaced.origin, "priors-repo", `${e.id}: pooled with ${e.replaced.origin}`);
      assert.ok(Math.abs(Math.log(e.replaced.subsidy / e.subsidyMultiple)) <= Math.log(1.1), `${e.id}: upstream not within ×1.1`);
      assert.ok(REL.daysBetween(e.replaced.pooled.date, genDate) <= 45, `${e.id}: upstream older than 45 days`);
      // The upstream row predates the measurement it confirms.
      assert.ok(e.replaced.pooled.date < e.dataDate, `${e.id}: upstream ${e.replaced.pooled.date} not before ${e.dataDate}`);
      // GPT-6.2 Sol: SemiAnalysis 9.3× (2026-12-03) confirms too; σ_S = 1/√(1/0.2² + 1/0.22² + 1/0.2²) = 0.119.
      const semi = m === "gpt-6-2-sol";
      assert.deepEqual((e.confirmedBy || []).map((x) => x.origin), semi ? ["semianalysis"] : [], `${e.id} confirmedBy`);
      assert.ok(Math.abs(e.rel.s - (semi ? 0.119 : 0.148)) < 0.002, `${e.id}: σ_S ${e.rel.s}`);
      const expS = 1 / Math.sqrt(1 / REL.STEP_SIGMA.S4 ** 2 + 1 / e.replaced.pooled.s ** 2 + (e.confirmedBy || []).reduce((a, x) => a + 1 / x.s ** 2, 0));
      assert.ok(Math.abs(e.rel.s - expS) < 1e-3, `${e.id}: σ_S ${e.rel.s} ≠ ${expS}`);
      if (!semi) assert.ok(Math.abs(e.rel.sigma - 0.172) < 0.003, `${e.id}: σ ${e.rel.sigma}`);
      assert.ok(/^Priors measured \d+\.\d+× \(\d{4}-\d{2}-\d{2}\), within \d+% of this measurement\.$/.test(c.lines.at(semi ? -2 : -1)), `${e.id}: ${c.lines.at(-2)}`);
      if (semi) {
        assert.equal(c.lines.at(-1), "SemiAnalysis measured 9.30× (2026-12-03), within 4% of this measurement.");
        const tw = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "quota-measurements", "chatgpt-plus-token-weights.json"), "utf8"));
        const est = tw.cells.find((x) => x.plan === "ChatGPT Plus" && x.siteModelId === m).subsidy.est;
        assert.equal(e.subsidyMultiple, REL.r4(est), `${e.id}: confirmation changed the value`);
      }
      assert.ok(!c.lines.some((l) => /\b(our|we)\b/i.test(l)), `${e.id}: first person in sources`);
    }
  }
  for (const e of cellRows("gpt-6-1-sol")) assert.deepEqual(chains[e.rel.chain].steps.map((x) => x.k), ["S4"], `${e.id} steps`);
  // No SemiAnalysis value for ChatGPT Plus × GPT-6.2 Astra or GPT-6.1 Sol.
  for (const m of ["gpt-6-2-astra", "gpt-6-1-sol"]) assert.ok(cellRows(m).every((e) => !e.confirmedBy), `${m}: SemiAnalysis confirmation`);
  assert.deepEqual(relStats.semianalysis.cells.filter((c) => c.action === "confirmed").map((c) => c.cell), ["ChatGPT Plus|gpt-6-2-sol"]);
  const pooled = relStats.ownMeasurements.pooled || [];
  assert.deepEqual(pooled.map((x) => x.cell).sort(), ["ChatGPT Plus|gpt-6-2-astra", "ChatGPT Plus|gpt-6-2-sol"]);
  assert.ok("pooled" in REL.STEP_SIGMA, "pooled missing from STEP_SIGMA");
});

test("S3 cells name two or more accounts or sources in their source text", () => {
  assert.equal(REL.statedSources("维护者本机Codex实测：…"), null);
  assert.equal(REL.statedSources("issue #54：三个周窗、只计 3.8 Flash"), null);
  assert.equal(REL.statedSources("issue #53（X）：两个 Pro 账号 9/14~9/22 轮询")?.label, "2 accounts");
  assert.equal(REL.statedSources("五源实测加权：Observatory …")?.label, "5 sources");
  assert.equal(REL.statedSources("V2EX受控打满，与 issue #56（轮询）两平常周 按百分点合并")?.label, "2 sources");
  let n = 0;
  for (const [, c] of Object.entries(chains)) {
    const s3 = c.steps.find((x) => x.k === "S3");
    if (!s3) continue;
    n++;
    const m = /^(\d+) (accounts|sources)$/.exec(s3.t);
    assert.ok(m && Number(m[1]) >= 2, `${c.entity}: S3 labelled "${s3.t}"`);
  }
  for (const e of entries.filter((x) => x.origin === "fei2411")) {
    const c = chains[e.rel.chain];
    if (c.steps[0]?.k !== "S3" || REL.chainDerived(c)) continue;
    const stated = REL.statedSources(e.sourceNote);
    assert.ok(stated && stated.label === c.steps[0].t, `${e.id}: S3 "${c.steps[0].t}" but the source states ${stated?.label ?? "no count"}`);
  }
  // A one-account chain never prints a plural account count.
  for (const c of Object.values(chains)) for (const x of c.steps) if (x.k === "S4") assert.ok(!/\b([2-9]|\d{2,}) accounts\b/.test(x.t), `${c.entity}: S4 labelled "${x.t}"`);
  console.log(`     S3 chains: ${n}`);
});

test("Recalibration: per-kind High shares on stats and the deploy line; recalDue after 5 deploys outside 35–65%", () => {
  const rows = entries.map((e) => ({ kind: e.rel.kind, sigma: e.rel.sigma, level: e.rel.level }));
  assert.deepEqual({ ...relStats.highShare }, { ...REL.highShares(rows) }, "stats.reliability.highShare");
  for (const k of ["published", "measured"]) assert.ok(relStats.highShare[k] >= 0 && relStats.highShare[k] <= 1, `share ${k}`);
  assert.equal(typeof relStats.recalDue, "boolean");
  const src = fs.readFileSync(path.join(ROOT, "scripts", "refresh-data.mjs"), "utf8");
  assert.match(src, /const deployLine = \{[^}]*\bhighShare\b[^}]*\}/, "deploy line lacks highShare");
  const histFile = path.join(ROOT, "data", "reliability", "history.jsonl");
  const ledger = fs.existsSync(histFile) ? fs.readFileSync(histFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  for (const l of ledger.filter((x) => x.t === "deploy" && x.highShare)) for (const k of ["published", "measured"]) assert.ok(l.highShare[k] == null || (l.highShare[k] >= 0 && l.highShare[k] <= 1), `bad deploy highShare ${JSON.stringify(l.highShare)}`);
  // Fixture: highShares counts only High + Medium rows, against each kind's own cutoff.
  const fx = [
    { kind: "published", sigma: 0.1, level: "high" },
    { kind: "published", sigma: 0.3, level: "medium" },
    { kind: "published", sigma: 0.05, level: "low" },
    { kind: "measured", sigma: 0.25, level: "medium" },
    { kind: "measured", sigma: 0.27, level: "medium" },
    { kind: "measured", sigma: 0.2, level: "speculative" },
  ];
  assert.deepEqual(REL.highShares(fx), { published: 0.5, measured: 0.5 });
  const dep = (p, m) => ({ t: "deploy", d: "x", highShare: { published: p, measured: m } });
  const cell = { id: "a|b", d: "x", v: 1, s: 0.1, k: [], x: 0 };
  const out5 = [dep(0.5, 0.7), dep(0.5, 0.7), cell, dep(0.5, 0.8), dep(0.5, 0.71), dep(0.5, 0.9)];
  assert.deepEqual(REL.recalDue(out5), { due: true, kinds: ["measured"] });
  assert.equal(REL.recalDue(out5.slice(1)).due, false, "4 deploys are not enough");
  assert.equal(REL.recalDue([...out5, dep(0.5, 0.6)]).due, false, "a deploy inside the band resets the run");
  assert.equal(REL.recalDue([dep(0.3, 0.5), dep(0.2, 0.5), dep(0.66, 0.5), dep(0.1, 0.5), dep(0.9, 0.5)]).kinds.join(), "published", "either side of the band counts");
  assert.equal(REL.recalDue([{ t: "deploy", d: "x" }, dep(0.1, 0.1), dep(0.1, 0.1), dep(0.1, 0.1), dep(0.1, 0.1)]).due, false, "a deploy without shares breaks the run");
  assert.equal(REL.recalDue([dep(0.35, 0.65), dep(0.35, 0.65), dep(0.35, 0.65), dep(0.35, 0.65), dep(0.35, 0.65)]).due, false, "band edges are inside");
});

test("Cross-plan disagreements are recorded with a cell to measure and change no range", () => {
  const cons = relStats.consistency || [];
  assert.ok(cons.filter((x) => x.type === "quad").length >= 5, "expected informative quads");
  for (const q of cons) {
    if (q.verdict !== "fail") continue;
    assert.ok(entries.some((e) => baseOf(e.id) === q.flagged), `Fail without a cell to measure: ${JSON.stringify(q)}`);
  }
  for (const e of entries) {
    const lines = chains[e.rel?.chain]?.lines || [];
    assert.ok(!lines.some((l) => /^inconsistent ×/.test(l)), `${e.id} still carries a cross-plan penalty`);
  }
  const doc = fs.readFileSync(new URL("../docs/RELIABILITY.md", import.meta.url), "utf8");
  assert.match(doc, /### Disagreements worth measuring/);
});

test("Priors records with plans: [] are parsed (ratio, readings, sameAs, paid); free tiers are not plans", () => {
  const fable = entries.filter((e) => e.plan === "Claude Ultra" && e.baseModelId === "claude-fable-5-2");
  assert.ok(fable.length > 0, "Missing Fable 5.2 × Claude Ultra");
  for (const e of fable) {
    // Priors' whole-week reading (≈27.2×) pooled with SemiAnalysis' Fable half 12.3× × 2 = 24.6×.
    assert.equal(e.origin, "priors-repo");
    assert.ok(e.pooled && Math.abs(e.pooled.priors - 27.2) < 0.5 && e.pooled.semianalysis === 24.6, `Fable 5.2 × Ultra pool ${JSON.stringify(e.pooled)}`);
    assert.ok(e.subsidyMultiple > 24.6 && e.subsidyMultiple < e.pooled.priors, `Fable 5.2 × Ultra ${e.subsidyMultiple}× outside its sources`);
    assert.ok(e.subsidyReadings && Math.abs(e.subsidyReadings.own - e.subsidyMultiple * 0.5) < 1e-3, `Fable 5.2 × Ultra "own" reading ${e.subsidyReadings?.own}`);
  }
  const max = entries.filter((e) => e.plan === "Claude Max" && e.baseModelId === "claude-fable-5-2");
  assert.ok(max.length > 0 && max.every((e) => e.origin === "semianalysis" && e.subsidyMultiple === 24.6 && e.subsidyReadings?.own === 12.3), "Fable 5.2 × Claude Max must be SemiAnalysis' 12.3× Fable half (24.6× whole week)");
  assert.ok(entries.some((e) => /^Command Code Max/.test(e.plan) && e.baseModelId === "muse-wonder"), "Missing Priors ratio record Command Code Max 10× × Muse Wonder");
  assert.ok(!entries.some((e) => /free tier/i.test(e.plan)), "A free tier became a paid plan");
  const ALLOWED = new Set(["free tier", "carried by shared-pool rule", "no list price"]);
  for (const sk of relStats.priorsSkipped || []) {
    assert.ok(ALLOWED.has(sk.reason) || /^sameAs .* has no plans$/.test(sk.reason), `Priors record skipped for "${sk.reason}": ${sk.modelId} ${sk.plan}`);
  }
});

test("Neon anchor pools Fei direct, Priors preliminary and SemiAnalysis by 1/σ²", () => {
  for (const plan of ["Google AI Pro", "Google AI Ultra 5x", "Google AI Ultra 20x"]) {
    const rows = entries.filter((e) => e.plan === plan && e.baseModelId === "gemini-4-neon");
    assert.ok(rows.length > 0, `Missing Neon on ${plan}`);
    assert.ok(rows.every((e) => e.origin === "fei2411" && e.pooled), `Neon on ${plan} is not a pooled Fei row`);
    const p = rows[0].pooled;
    const lo = Math.min(p.fei, p.priors, p.semianalysis), hi = Math.max(p.fei, p.priors, p.semianalysis);
    assert.ok(rows[0].subsidyMultiple >= lo - 1e-6 && rows[0].subsidyMultiple <= hi + 1e-6, `Pooled Neon on ${plan} outside its sources`);
    assert.ok(p.weightFei > 0 && p.weightFei < 1, `Bad pooling weight on ${plan}`);
    assert.ok(p.weightSemi > 0 && p.weightSemi < 1, `Bad SemiAnalysis weight on ${plan}`);
    const ch = chains[rows[0].rel.chain];
    assert.ok(ch.flags.includes("pooled"));
    assert.match(ch.lines[0], /^pooled [\d.]+× Fei \+ [\d.]+× Priors \+ [\d.]+× SemiAnalysis$/);
    // Hydrogen and Carbon: SemiAnalysis measured them, so the same-pool rule does not carry Neon there.
    for (const t of ["gemini-4-carbon", "gemini-4-hydrogen"]) {
      const c = entries.filter((e) => e.plan === plan && e.baseModelId === t);
      assert.ok(c.length && c.every((e) => e.origin === "semianalysis" && chains[e.rel.chain].steps.every((x) => x.k === "S4")), `${t} on ${plan} is not SemiAnalysis' value`);
    }
  }
});

test("Kimi K3.1 Pro carries K3's token pool × list-price blend ratio (≈0.667)", () => {
  for (const plan of ["Kimi Plus", "Kimi Pro", "Kimi Max", "Kimi Ultra"]) {
    const k3 = entries.find((e) => e.plan === plan && e.baseModelId === "kimi-k3");
    const k31 = entries.find((e) => e.plan === plan && e.baseModelId === "kimi-k3-1-pro" && e.origin === "shared-pool-assumed");
    if (!k3 || !k31) continue;
    const r = k31.subsidyMultiple / k3.subsidyMultiple;
    assert.ok(Math.abs(r - 2 / 3) < 0.01, `${plan}: K3.1 Pro / K3 = ${r.toFixed(3)}`);
  }
  // SemiAnalysis measured K3.1 Pro on Kimi Plus / Pro / Max / Ultra: no token-pool rows remain there.
  const rows = entries.filter((e) => /^Kimi (Plus|Pro|Max|Ultra)$/.test(e.plan) && e.baseModelId === "kimi-k3-1-pro" && e.origin === "shared-pool-assumed");
  const semiKimi = entries.filter((e) => /^Kimi (Plus|Pro|Max|Ultra)$/.test(e.plan) && e.baseModelId === "kimi-k3-1-pro");
  assert.ok(semiKimi.length >= 4 && semiKimi.every((e) => e.origin === "semianalysis"), "Kimi K3.1 Pro on the v2 plans is not SemiAnalysis' value");
  assert.ok(REL.STEP_SIGMA.token > 0, "token step has no σ");
  for (const e of rows) {
    const steps = chains[e.rel.chain].steps;
    const tok = steps.filter((x) => x.k === "token");
    assert.equal(tok.length, 1, `${e.id}: token steps ${tok.length}`);
    assert.equal(tok[0].s, REL.STEP_SIGMA.token, `${e.id}: token step σ ${tok[0].s}`);
    assert.ok(!steps.some((x) => x.k === "M3proxy"), `${e.id} keeps K3's M3proxy step`);
    assert.ok(e.rel.s >= REL.STEP_SIGMA.token && Math.abs(e.rel.s - REL.qsum(...steps.map((x) => x.s))) < 1e-3, `${e.id}: σ_S ${e.rel.s}`);
  }
});

test("Assumptions to test: every rule adds a σ step; vendor-stated plan rules are listed apart with none", () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs", "RELIABILITY.md"), "utf8");
  const sec = doc.slice(doc.indexOf("\n## Assumptions to test\n")).split(/\n## /)[1];
  assert.ok(sec, "RELIABILITY.md: no Assumptions to test section");
  const [assumptions, vendor] = sec.split("Vendor-stated plan rules");
  assert.ok(vendor, "Assumptions to test: no vendor-stated plan rules table");
  const rows = assumptions.split("\n").map((l) => /^\| ([^|\n]+) \| ([^|\n]+) \| [^|\n]+ \| (\d+) \|/.exec(l)).filter(Boolean);
  assert.ok(rows.length >= 12, `assumption rows: ${rows.length}`);
  const kinds = new Set();
  for (const [, rule, step] of rows) {
    const ks = [...step.matchAll(/\b(P\d|X1|M\d|M3far|M3pool|M3proxy|token)\b/g)].map((m) => m[1]);
    assert.ok(ks.length, `${rule.trim()}: no step kind in "${step.trim()}"`);
    for (const k of ks) {
      assert.ok(REL.STEP_SIGMA[k] > 0, `${rule.trim()}: step ${k} has no σ`);
      kinds.add(k);
    }
    for (const num of step.match(/\d+\.\d+|\b0\b/g) || []) assert.ok(Number(num) > 0, `${rule.trim()}: σ ${num}`);
  }
  assert.ok(kinds.has("token") && kinds.has("M3proxy"), "Kimi rules missing from the assumptions table");
  // Every row built from a rule carries its step with σ > 0.
  for (const e of entries) {
    for (const x of chains[e.rel?.chain]?.steps || []) {
      if (REL.TRANSFER_KINDS.has(x.k)) assert.ok(x.s > 0, `${e.id}: ${x.k} step with σ ${x.s}`);
    }
  }
  // Vendor-stated plan rules: the Fable cap share is one, and it adds no step.
  assert.match(vendor, /^\| Fable cap share \(`FABLE_CAP_SHARE`\) \|.*15424964/m);
  assert.ok(!/FABLE_CAP_SHARE/.test(assumptions), "Fable cap share listed as an assumption");
  const fable = entries.filter((e) => /^Claude (Max|Ultra)$/.test(e.plan) && e.baseModelId === "claude-fable-5-1" && e.capShare === 0.5);
  assert.ok(fable.length > 0, "no Fable 5.1 rows with the cap share");
  for (const e of fable) assert.ok(!(chains[e.rel.chain]?.steps || []).some((x) => /cap/i.test(`${x.k} ${x.t}`)), `${e.id}: cap share added a step`);
});

test("Fable on Claude plans: capShare 0.5, both readings, own = shared × capShare", () => {
  for (const e of entries.filter((x) => /^Claude (Pro|Max|Ultra)$/.test(x.plan) && /^claude-fable-/.test(x.baseModelId))) {
    assert.equal(e.capShare, 0.5, `capShare on ${e.id}`);
    assert.ok(e.subsidyReadings, `readings on ${e.id}`);
    assert.ok(Math.abs(e.subsidyReadings.own / (e.subsidyReadings.shared * 0.5) - 1) < 0.01, `own ≠ shared × 0.5 on ${e.id}`);
    assert.equal(e.subsidyMultiple, e.subsidyReadings.shared, `default reading must be Shared on ${e.id}`);
  }
  assert.ok(/capShare/.test(appJs), "Tasks/mo must use capShare");
});

// ---- Quota weights (docs/QUOTA-WEIGHTS.md) ----
const QW_FIT_PATH = path.join(ROOT, "data", "quota-weights", "fit.json");
const qwFit = fs.existsSync(QW_FIT_PATH) ? JSON.parse(fs.readFileSync(QW_FIT_PATH, "utf8")) : null;
const QW_KINDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"];
const QW_GATES = ["coverage", "loso", "agreement", "holdout", "simulation"];

test("Quota weights: submissions validate; fit.json schema, gate consistency, identifiability", () => {
  assert.ok(qwFit, "data/quota-weights/fit.json missing");
  assert.equal(qwFit.schema, "quota-weights.fit/1");
  assert.ok(Number.isFinite(Date.parse(qwFit.generatedAt)), "generatedAt");
  assert.equal(typeof qwFit.simulation?.pass, "boolean", "simulation result missing");
  const prices = QW.loadPrices();
  const subs = QW.loadSubmissions(QW.SUBMISSIONS_DIR, prices);
  assert.ok(subs.length >= 4, `expected the seed submissions, found ${subs.length}`);
  for (const s of subs) assert.equal(s.error, null, `${s.file} rejected: ${s.error}`);
  assert.deepEqual(qwFit.submissions.map((s) => s.file).sort(), subs.map((s) => s.file).sort(), "fit.json submissions differ from the files on disk");
  const keys = new Set();
  for (const c of qwFit.cells) {
    assert.match(c.key, /^[a-z]+\/[a-z0-9-]+\/(5h|7d)\/(interactive|sdk)$/, `cell key ${c.key}`);
    assert.ok(!keys.has(c.key), `duplicate cell ${c.key}`);
    keys.add(c.key);
    assert.ok(["validated", "provisional", "unmeasured"].includes(c.status), `${c.key}: status ${c.status}`);
    assert.deepEqual(Object.keys(c.gate).sort(), [...QW_GATES].sort(), `${c.key}: gate keys`);
    for (const g of QW_GATES) assert.equal(typeof c.gate[g], "boolean", `${c.key}: gate.${g}`);
    assert.equal(c.status === "validated", QW_GATES.every((g) => c.gate[g]), `${c.key}: validated iff all five gates pass`);
    const anyId = Object.values(c.identified).some(Boolean);
    if (c.status !== "validated") assert.equal(c.status === "provisional", anyId, `${c.key}: provisional iff some kind identified`);
    assert.equal(c.weights.input, 1, `${c.key}: weights.input must be 1`);
    assert.deepEqual(c.drawKinds, QW_KINDS, `${c.key}: drawKinds`);
    assert.ok(c.draws.length <= 200, `${c.key}: too many draws`);
    for (const k of QW_KINDS.slice(1)) {
      if (!c.identified[k]) {
        assert.equal(c.weights[k], null, `${c.key}: unidentified ${k} reported as a number`);
        assert.ok(!c.ci95[k], `${c.key}: interval on unidentified ${k}`);
        for (const d of c.draws) assert.equal(d[QW_KINDS.indexOf(k)], null, `${c.key}: draw value on unidentified ${k}`);
      } else {
        assert.ok(c.weights[k] >= 0, `${c.key}: ${k} weight`);
        assert.ok(Array.isArray(c.ci95[k]), `${c.key}: identified ${k} has no interval`);
        assert.ok(c.ci95[k][0] <= c.weights[k] + 1e-6 && c.weights[k] <= c.ci95[k][1] + 1e-6, `${c.key}: ${k} outside its interval`);
      }
    }
    for (const d of c.draws) assert.equal(d[0], 1, `${c.key}: draw input weight`);
    // φ of a pure-input mix is 1 in every cell
    assert.equal(REL.phiQuota({ input: 5 }, c.weights), 1, `${c.key}: φ(pure input) ≠ 1`);
    assert.ok(Number.isInteger(c.n.sessions) && Number.isInteger(c.n.segments), `${c.key}: n`);
  }
  for (const m of Object.keys(prices.models)) for (const b of ["5h", "7d"]) for (const cl of ["interactive", "sdk"]) assert.ok(keys.has(`anthropic/${m}/${b}/${cl}`), `cell anthropic/${m}/${b}/${cl} missing`);
  // Seeds are public single-account measurements: never validated.
  assert.ok(!qwFit.cells.some((c) => c.status === "validated" && c.n.sessions && subs.every((s) => s.header.seed)), "a cell built only from seed data is validated");
  // fit.json is current: point estimates, identification and counts from the files on disk (bootstrap-independent)
  const segs = QW.buildSegments(subs, prices);
  for (const c of qwFit.cells.filter((x) => x.n.segments)) {
    const r = QW.fitCell(c.key, segs, { boot: 40, perm: 0, simulationPass: qwFit.simulation.pass });
    for (const k of QW_KINDS) assert.ok(r.weights[k] === c.weights[k] || Math.abs(r.weights[k] - c.weights[k]) < 1e-6, `${c.key}: ${k} ${r.weights[k]} ≠ fit.json ${c.weights[k]} (rerun node scripts/fit-quota-weights.mjs)`);
    assert.deepEqual(r.identified, c.identified, `${c.key}: identified differs from fit.json`);
    assert.deepEqual({ ...r.n }, { ...c.n }, `${c.key}: counts differ from fit.json`);
    for (const g of ["coverage", "loso", "holdout", "simulation"]) assert.equal(r.gate[g], c.gate[g], `${c.key}: gate.${g} differs from fit.json`);
  }
  // docs table equals fit.json
  const doc = fs.readFileSync(path.join(ROOT, "docs", "QUOTA-WEIGHTS.md"), "utf8");
  assert.ok(doc.includes(QW.docTableBlock(qwFit)), "docs/QUOTA-WEIGHTS.md table differs from fit.json (rerun node scripts/fit-quota-weights.mjs)");
});

test("Quota weights: simulation recovers known weights (|bias| ≤ 1%, 95% half-width ≤ 7%)", () => {
  const a = QW.simulationAssertion({ runs: 200, seed: 1 });
  for (const k of QW_KINDS.slice(1)) {
    const r = a.recovery[k];
    assert.ok(Math.abs(r.bias) <= 0.01, `${k}: bias ${(100 * r.bias).toFixed(2)}%`);
    assert.ok(r.half95 <= 0.07, `${k}: 95% half-width ${(100 * r.half95).toFixed(2)}%`);
  }
  assert.equal(a.pass, true);
  // the probe's dry-run path: sessions it writes are segmented and fitted back to the truth
  const rand = QW.rng(5);
  const sub = QW.simulateSession({ rand, pointsPerArm: 5, noise: 0 });
  const price = QW.priceFor({ models: { "claude-opus-5-5": Object.fromEntries(QW_KINDS.map((k) => [k, QW.SIM_PRICE[k] * 1e6])) } }, "claude-opus-5-5");
  const segs = QW.sessionSegments(sub, price, "5h").map((s) => ({ ...s, group: "g", session: "s", r: (s.boundary[0] ** 2 + s.boundary[1] ** 2) / 12 + 1e-4 }));
  assert.equal(segs.length, 5, "one anchored segment per arm");
  const f = QW.fitSegments(segs);
  for (const k of QW_KINDS.slice(1)) assert.ok(Math.abs(f.w[k] / QW.SIM_TRUE_W[k] - 1) < 0.03, `no-noise recovery of ${k}: ${f.w[k]}`);
});

test("Quota weights: gate logic (validated / provisional / unmeasured)", () => {
  const all = Object.fromEntries(QW_GATES.map((g) => [g, true]));
  assert.equal(QW.gateStatus({ ...all, anyIdentified: true }).status, "validated");
  for (const g of QW_GATES) {
    assert.equal(QW.gateStatus({ ...all, [g]: false, anyIdentified: true }).status, "provisional", `${g} failing must block validation`);
    assert.equal(QW.gateStatus({ ...all, [g]: false, anyIdentified: false }).status, "unmeasured");
  }
  // End to end on simulated protocol sessions: 3 sessions, 2 accounts, 2 submitters, a holdout.
  const prices = { models: { "claude-opus-5-5": { vendor: "anthropic", input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 } } };
  const rand = QW.rng(11);
  const mk = (o) => {
    const s = o.holdout ? QW.simulateHoldoutSession({ rand, ...o }) : QW.simulateSession({ rand, pointsPerArm: 3, noise: 0.01, ...o });
    const sub = { file: o.sessionId, header: { ...s.header, simulated: false, raw: { url: "sim" }, label_emulated: Boolean(o.emulated) }, rows: s.rows };
    sub.error = QW.validateSubmission(sub, prices);
    return sub;
  };
  const a1 = mk({ sessionId: "a1", account: "acctA", submitter: "alice" });
  const a2 = mk({ sessionId: "a2", account: "acctA", submitter: "alice" });
  const b1 = mk({ sessionId: "b1", account: "acctB", submitter: "bob" });
  const h1 = mk({ sessionId: "h1", account: "acctH", submitter: "carol", holdout: true });
  const key = "anthropic/claude-opus-5-5/5h/sdk";
  const run = (subs, simulationPass = true) => QW.fitCell(key, QW.buildSegments(subs, prices), { boot: 100, perm: 30, simulationPass });
  const v = run([a1, a2, b1, h1]);
  assert.equal(v.status, "validated", `expected validated, gate ${JSON.stringify(v.gate)}`);
  for (const k of QW_KINDS.slice(1)) assert.ok(Math.abs(v.weights[k] / QW.SIM_TRUE_W[k] - 1) < 0.05, `${k}: ${v.weights[k]}`);
  assert.equal(run([a1, a2, b1]).status, "provisional", "no holdout must not validate");
  assert.equal(run([a1, a2, h1]).gate.coverage, false, "one account must fail G1");
  assert.equal(run([a1, a2, b1, h1], false).status, "provisional", "failed simulation must not validate");
  const e1 = mk({ sessionId: "e1", account: "acctE", submitter: "erin", emulated: true });
  assert.equal(run([e1]).gate.coverage, false, "emulated-label sessions alone must fail G1");
  assert.equal(run([a1, a2, b1, h1, e1]).n.excludedEmulated, 1, "emulated sessions excluded when real ones exist");
  const shared = mk({ sessionId: "s1", account: "acctS", submitter: "sam" });
  shared.header.shared_account = true;
  assert.ok(QW.validateSubmission(shared, prices), "shared_account must be rejected");
  const sim = mk({ sessionId: "d1", account: "acctD", submitter: "dan" });
  sim.header.simulated = true;
  assert.ok(QW.validateSubmission(sim, prices), "dry-run files must be rejected");
  assert.equal(QW.fitCell("anthropic/claude-opus-5-5/7d/interactive", [], {}).status, "unmeasured");
});

test("Quota weights: the build applies the Claude mix correction only for validated cells", () => {
  const q = relStats.claudeMixCorrection;
  assert.ok(q && typeof q === "object", "stats.reliability.claudeMixCorrection missing");
  assert.equal(typeof q.forcedOff, "boolean");
  assert.equal(typeof q.fit?.present, "boolean");
  assert.ok(q.cells && Object.values(q.cells).every((s) => ["validated", "provisional", "unmeasured"].includes(s)), "cell statuses");
  if (qwFit) for (const c of qwFit.cells) assert.equal(q.cells[c.key], c.status, `${c.key}: build status differs from fit.json`);
  const claude = entries.filter((e) => /^Claude (Pro|Max|Ultra|Team)\b/.test(e.plan) && e.billing === "subscription" && !e.unmetered);
  assert.ok(claude.length > 50, "Too few Claude rows");
  let applied = 0;
  for (const e of entries) {
    if (!claude.includes(e)) {
      assert.ok(!e.quotaMix, `Non-Claude row ${e.id} has a mix correction`);
      continue;
    }
    // σ_mix floor: 0.03 where the fitted correction is applied, the uncorrected range (≥ 0.05) elsewhere
    assert.ok(e.rel.w.task >= (e.quotaMix?.task ? 0.03 : 0.05) - 1e-9, `${e.id}: Claude mix σ missing`);
    assert.ok(e.rel.mix && Array.isArray(e.rel.mix.cells), `${e.id}: rel.mix missing`);
    const statuses = e.rel.mix.cells.map((k) => q.cells[k] || "unmeasured");
    if (e.quotaMix) {
      applied++;
      assert.ok(!q.forcedOff, `${e.id}: correction applied while forced off`);
      assert.ok(statuses.every((s) => s === "validated"), `${e.id}: correction applied with cells ${JSON.stringify(e.rel.mix.cells)} → ${statuses}`);
      for (const [m, x] of Object.entries(e.quotaMix)) {
        assert.ok(x.f >= 0.5 && x.f <= 1.5, `${e.id} ${m}: F ${x.f} outside 0.5–1.5`);
        assert.ok(x.lo <= x.f + 1e-9 && x.f <= x.hi + 1e-9, `${e.id} ${m}: F outside its range`);
        assert.ok(e.rel.w[m] >= 0.03 - 1e-9, `${e.id} ${m}: applied σ_mix below 0.03`);
      }
    } else if (statuses.every((s) => s === "validated") && !q.forcedOff) {
      // validated but not applicable (no own token breakdown, several sample models): uncorrected
      assert.equal(e.rel.mix.applied, false);
    }
  }
  assert.equal(applied, q.rows.applied, "rows.applied out of sync");
  // Decision rule
  const V = { status: "validated" };
  const P = { status: "provisional" };
  const U = { status: "unmeasured" };
  assert.equal(REL.quotaMixDecision({ cells: [V, V] }).apply, true);
  assert.equal(REL.quotaMixDecision({ cells: [V, P] }).apply, false);
  assert.equal(REL.quotaMixDecision({ cells: [V, U] }).status, "unmeasured");
  assert.equal(REL.quotaMixDecision({ cells: [V], forcedOff: true }).apply, false);
  assert.equal(REL.quotaMixDecision({ cells: [V], sampleKnown: false }).apply, false);
  assert.equal(REL.quotaMixDecision({ cells: [V], singleSampleModel: false }).apply, false);
  assert.equal(REL.quotaMixDecision({ cells: [] }).apply, false);
  assert.equal(REL.parseQuotaFit("not json").present, false, "unreadable fit.json → no cells");
  // Fitted correction on a synthetic validated cell (reads 0.5, 1h writes 0.6)
  const rand = QW.rng(3);
  const cell = {
    status: "validated",
    weights: { input: 1, output: 1, cacheRead: 0.5, cacheWrite5m: 0.9, cacheWrite1h: 0.6 },
    drawKinds: QW_KINDS,
    draws: Array.from({ length: 200 }, () => [1, 1 + 0.01 * (rand() - 0.5), 0.5 + 0.02 * (rand() - 0.5), 0.9, 0.6 + 0.02 * (rand() - 0.5)]),
    tauBetween: { cacheRead: 0.02 },
  };
  const sample = { read: 260, w1h: 44.8, input: 0.092, output: 60 }; // Fei Max 5x × Opus 5.5 sample, list $
  const aa = { read: 4.738, w5m: 1.796, input: 0.036, output: 3.466 }; // AA Opus 5.5 breakdown, list $
  const r = REL.quotaMixFromCells({ sampleMix: sample, metricMix: aa, sampleCell: cell, metricCell: cell, p1hOver5m: 1.6 });
  const ps = (0.5 * 260 + 0.6 * 44.8 + 0.092 + 60) / (260 + 44.8 + 0.092 + 60);
  const pm = (0.5 * 4.738 + 0.6 * 1.6 * 1.796 + 0.036 + 3.466) / (4.738 + 1.796 + 0.036 + 3.466);
  assert.ok(Math.abs(r.f - ps / pm) < 1e-3, `F ${r.f} vs ${ps / pm}`);
  assert.ok(r.lo <= r.f && r.f <= r.hi && r.sigma >= 0.03, `range / σ floor: ${JSON.stringify(r)}`);
  const wide = { ...cell, draws: cell.draws.map((d, i) => [1, 1, i % 2 ? 0.2 : 1.6, 0.9, 0.6]) };
  assert.equal(REL.quotaMixFromCells({ sampleMix: sample, metricMix: aa, sampleCell: wide, metricCell: wide }).f, 1, "G6: a range containing 1 sets F = 1");
  assert.equal(REL.quotaMixFromCells({ sampleMix: sample, metricMix: aa, sampleCell: { ...cell, weights: { ...cell.weights, cacheWrite1h: null } }, metricCell: cell }), null, "a needed weight that is null blocks the correction");
});

test("AA cost breakdowns sum to total; T3 harness ratios present", () => {
  let n = 0;
  for (const e of entries) {
    const b = e.aaCostPerTaskBreakdown;
    if (!b?.total) continue;
    n++;
    const sum = (b.cacheRead || 0) + (b.cacheWrite || 0) + (b.nonCacheInput || 0) + (b.output || 0);
    assert.ok(Math.abs(sum / b.total - 1) < 0.01, `${e.id}: breakdown sums to ${sum} of ${b.total}`);
  }
  assert.ok(n > 0, "No AA cost breakdowns");
  const h = relStats.t3Harness || {};
  for (const slug of ["codex", "claude-code"]) {
    assert.ok(h[slug]?.n >= 5, `t3Harness.${slug} n = ${h[slug]?.n}`);
    assert.ok(h[slug].ratio > 0 && h[slug].ratio < 5, `t3Harness.${slug} ratio ${h[slug].ratio}`);
  }
});

test("Parser coverage: Fei derived rows resolve an anchor; no silent carry", () => {
  const unresolved = relStats.unresolved || [];
  assert.ok(relStats.feiDerived > 0, "No Fei derived rows counted");
  assert.ok(unresolved.length / relStats.feiDerived <= 0.05, `${unresolved.length}/${relStats.feiDerived} Fei derived rows unresolved: ${unresolved.join(", ")}`);
  for (const e of entries) {
    if (["shared-pool-assumed", "ratio-transfer", "priors-assumed"].includes(e.origin)) {
      assert.ok(REL.chainDerived(chains[e.rel.chain]), `${e.id} carries a subsidy without a transfer step`);
    }
    assert.ok(!e.replacesId, `${e.id} still uses replacesId`);
  }
});

test("Level counts and UI wiring (Min confidence, Cost, Fable cap, glyphs)", () => {
  const counts = { high: 0, medium: 0, low: 0, speculative: 0 };
  for (const e of entries) counts[e.rel.level]++;
  assert.deepEqual(counts, relStats.counts, "stats.reliability.counts out of sync");
  if (counts.speculative > entries.length * 0.08) console.warn(`WARN  Speculative ${counts.speculative} > 8% of entries`);
  if (counts.high < entries.length * 0.3) console.warn(`WARN  High ${counts.high} < 30% of entries`);
  console.log(`     Levels: ${JSON.stringify(counts)}`);
  for (const id of ["minConf", "costView", "fableCap", "relLegend"]) assert.ok(html.includes(`id="${id}"`), `Missing #${id}`);
  for (const id of ["hideEstimated", "showTier-high", "estFootnote"]) assert.ok(!html.includes(`id="${id}"`), `Old control #${id} still present`);
  const opts = (id) => [...(html.match(new RegExp(`<select id="${id}"[\\s\\S]*?</select>`))?.[0] || "").matchAll(/<option value="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(opts("minConf"), ["high", "medium", "low", "speculative"]);
  assert.deepEqual(opts("costView"), ["point", "range"]);
  assert.deepEqual(opts("fableCap"), ["shared", "own"]);
  assert.ok(/<option value="medium" selected>/.test(html.match(/<select id="minConf"[\s\S]*?<\/select>/)[0]), "Min confidence default must be Medium");
  assert.ok(appJs.includes('speculative: "◌"') && appJs.includes('high: "●"'), "Level glyphs missing");
  assert.ok(!/est-star|estMark|interpMark/.test(appJs), "Old * / tier markers still rendered");
  // Bar chart follows Min confidence like the table (a fixed Medium floor hid every Claude first-party plan).
  assert.ok(!appJs.includes("CHART_MIN_CONF") && /renderBarChart[\s\S]{0,500}passesConf\(r, state\.minConf\)/.test(appJs), "Bar chart must follow the Min confidence setting");
  // Legacy est= mapping
  for (const [k, v] of [["0", "high"], ["h", "medium"], ["hm", "low"], ["hml", "speculative"]]) {
    assert.ok(appJs.includes(`${k === "0" ? "0" : k}: "${v}"`), `Legacy est=${k} → ${v} mapping missing`);
  }
});

// 13. Site: phone card table, self-hosted font, T3 Hours/mo, drawer provenance
const cssText = fs.readFileSync(path.join(ROOT, "public", "styles.css"), "utf8");
const fnBody = (name) => {
  const start = appJs.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `Missing function ${name}`);
  const next = appJs.indexOf("\nfunction ", start + 1);
  return appJs.slice(start, next === -1 ? undefined : next);
};

test("Full table cells carry data-label (phone card rows) with Sort and Show 50 more", () => {
  const body = fnBody("renderTable");
  const tds = [...body.matchAll(/<td\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(tds.length >= 20, `Too few <td> templates in renderTable: ${tds.length}`);
  const unlabeled = tds.filter((t) => !t.includes("${dl(") && !/class="(card-sub|empty)"/.test(t));
  assert.equal(unlabeled.length, 0, `Table cells without data-label: ${unlabeled.join(" | ")}`);
  assert.ok(/const dl = \(key\) => ` data-label="\$\{esc\(labelOf\[key\]\)\}"`/.test(body), "dl() must emit the column label");
  assert.ok(/<tr class="group-row"[\s\S]*?\$\{dl\("model"\)\}/.test(body), "Group rows must carry data-label");
  assert.ok(/td\[data-label\]::before\s*\{\s*content:\s*attr\(data-label\)/.test(cssText), "Missing td[data-label]::before { content: attr(data-label) }");
  assert.ok(/@media \(max-width: 600px\)[\s\S]*\.data-table thead\s*\{\s*display: none;/.test(cssText), "Phone card view must hide the table header");
  for (const id of ["tableSort", "tableSortDir", "tableMore", "tableMoreBtn"]) assert.ok(html.includes(`id="${id}"`), `Missing #${id}`);
  assert.ok(/TABLE_PAGE = 50/.test(appJs) && /state\.tableLimit \+= TABLE_PAGE/.test(appJs), "Show 50 more must page by 50");
  assert.ok(/tr\.group-row\s*\{[^}]*min-height: 44px/.test(cssText), "Phone group rows must be >= 44px");
});

test("DejaVu Sans subset is self-hosted, licensed, and follows Verdana in the font stacks", () => {
  const faces = [...cssText.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(faces.length >= 1, "No @font-face in styles.css");
  let total = 0;
  for (const face of faces) {
    assert.ok(/font-family:\s*"DejaVu Sans"/.test(face), "@font-face must define DejaVu Sans");
    const url = face.match(/url\("\.\/(fonts\/[^"]+\.woff2)"\)/)?.[1];
    assert.ok(url, `@font-face without a ./fonts/*.woff2 url: ${face}`);
    const file = path.join(ROOT, "public", url);
    assert.ok(fs.existsSync(file), `Font file missing: ${url}`);
    const buf = fs.readFileSync(file);
    assert.equal(buf.subarray(0, 4).toString("latin1"), "wOF2", `${url} is not woff2`);
    total += buf.length;
  }
  assert.ok(total <= 60 * 1024, `Font files total ${total} bytes (> 60 KB)`);
  assert.ok(fs.existsSync(path.join(ROOT, "public", "fonts", "LICENSE")), "Missing public/fonts/LICENSE");
  const stacks = [...cssText.matchAll(/font(?:-family)?:[^;]*Verdana[^;]*;/g)].map((m) => m[0]);
  assert.ok(stacks.length >= 5, "Too few Verdana font stacks");
  for (const s of stacks) assert.ok(/Verdana, "DejaVu Sans"/.test(s), `DejaVu Sans must follow Verdana: ${s}`);
});

test("Hours/mo column appears in T3 turn mode only, = fee ÷ real $/turn × min/turn ÷ 60", () => {
  const body = fnBody("renderTable");
  assert.ok(/isTurn \? \[\{ key: "hoursPerMonth", label: "Hours\/mo"/.test(body), "Hours/mo column must be gated on turn mode");
  assert.ok(/isTurn \? `<td[^`]*\$\{dl\("hoursPerMonth"\)\}/.test(body), "Hours/mo cell must be gated on turn mode");
  assert.ok(/const isTurn = state\.costMode === "turn"/.test(body));
  assert.ok(/mode === "turn" && minPerTurn > 0/.test(appJs) && /\(volumePerMonth \* minPerTurn\) \/ 60/.test(appJs), "hoursPerMonth formula changed");
  const withMin = entries.filter((e) => e.billing === "subscription" && !e.unmetered && e.t3Turn?.minutesPerTurn > 0 && e.priceUsd > 0);
  assert.ok(withMin.length >= 50, `Only ${withMin.length} subscription rows have minutesPerTurn`);
  for (const e of withMin) {
    const realTurn = e.t3Turn.costPerTurnUsd / (e.subsidyMultiple * (e.quotaMix?.turn?.f ?? 1));
    const hours = ((e.priceUsd / realTurn) * (e.capShare ?? 1) * e.t3Turn.minutesPerTurn) / 60;
    assert.ok(Number.isFinite(hours) && hours > 0 && hours < 1e6, `Implausible Hours/mo ${hours} on ${e.id}`);
  }
});

test("Plan drawer lists subsidy provenance from stats.chains", () => {
  const body = fnBody("renderProvenance");
  assert.ok(/subsidySources\(e\)/.test(body) && /subsidyText\(e\)/.test(body), "Provenance must reuse the tooltip's subsidy sources");
  assert.ok(/renderProvenance\(planEntries, models\)/.test(fnBody("renderPlanDrawer")), "Drawer must render provenance");
  assert.ok(/chain\?\.lines/.test(fnBody("subsidySources")), "Sources must come from stats.chains lines");
  const missing = entries.filter((e) => e.billing === "subscription" && !(chains[e.rel.chain]?.lines?.length));
  assert.ok(missing.length <= entries.length * 0.05, `${missing.length} subscription rows have no chain lines`);
});

// Billing period (Monthly | Yearly): app.js billingView() is evaluated against the dataset.
const subsEntries = entries.filter((e) => e.billing === "subscription");
const extractFn = (re, name) => {
  const m = appJs.match(re);
  assert.ok(m, `Missing ${name} in public/app.js`);
  return m[0];
};
const billingSrc = [
  extractFn(/const parseBillingParam = [^\n]+\n/, "parseBillingParam"),
  extractFn(/function billingView\(e, billing\) \{[\s\S]*?\n\}\n/, "billingView"),
].join("\n");
const { parseBillingParam, billingView } = new Function(`${billingSrc}; return { parseBillingParam, billingView };`)();

test("Billing: every subscription entry has priceUsdMonthly; yearly ≤ monthly; table rows are complete", () => {
  for (const e of subsEntries) {
    assert.ok(e.priceUsdMonthly > 0, `${e.id} lacks priceUsdMonthly`);
    assert.ok(e.priceUsdYearly === null || e.priceUsdYearly > 0, `${e.id} priceUsdYearly must be > 0 or null`);
    if (e.priceUsdYearly != null) assert.ok(e.priceUsdYearly <= e.priceUsdMonthly + 1e-6, `${e.id} yearly ${e.priceUsdYearly} > monthly ${e.priceUsdMonthly}`);
    assert.ok(["official", "none", "unknown", "variant"].includes(e.billingYearly), `${e.id} billingYearly ${e.billingYearly}`);
  }
  for (const r of BILLING_PERIODS) {
    assert.ok(["official", "none", "unknown"].includes(r.status), `${r.plan} status ${r.status}`);
    assert.ok(/^https:\/\//.test(r.url) && /^\d{4}-\d{2}-\d{2}$/.test(r.checked), `${r.plan} needs a source URL and a checked date`);
    if (r.status === "official") assert.ok(r.annual > 0 && r.annual <= r.monthly * 12 + 1e-6, `${r.plan} annual ${r.annual} vs 12 × ${r.monthly}`);
    else assert.ok(!(r.annual > 0), `${r.plan} is ${r.status} but has an annual price`);
  }
  const unmatched = dataset.stats?.billing?.unmatched || [];
  assert.deepEqual(unmatched, [], `Plans without a billing record: ${unmatched.join("; ")}`);
});

test("Billing: no plan × model appears twice in Monthly or Yearly mode", () => {
  for (const mode of ["monthly", "yearly"]) {
    const seen = new Map();
    for (const e of subsEntries) {
      const v = billingView(e, mode);
      if (v.hidden) continue;
      if (mode === "monthly") assert.ok(e.billingOnly !== "yearly", `${e.id} annual-only row shown in Monthly`);
      // Same plan name once the annual marker is removed = same subscription
      const k = `${e.plan.replace(/\s*\(CN Annual\)/, " (CN)").replace(/\s*\(Annual\)|\s*年付/, "")}|${e.modelId}`;
      assert.ok(!seen.has(k), `${mode}: ${e.id} and ${seen.get(k)} are the same plan × model`);
      seen.set(k, e.id);
    }
  }
  const variants = subsEntries.filter((e) => isAnnualVariant(e.plan));
  assert.ok(variants.length > 0 && variants.every((e) => e.billingOnly === "yearly"), "Annual-variant rows must be yearly-only");
});

test("Billing: Yearly subsidy = monthly subsidy × monthly fee ÷ yearly fee per month", () => {
  let n = 0;
  for (const e of subsEntries) {
    if (!(e.subsidyMultiple > 0) || e.billingOnly) continue;
    const m = billingView(e, "monthly");
    const y = billingView(e, "yearly");
    assert.ok(Math.abs(m.fee - e.priceUsdMonthly) < 1e-9 && Math.abs(m.scale - 1) < 1e-9, `${e.id} Monthly must use the stored fee and subsidy`);
    const sM = e.subsidyMultiple * m.scale;
    const sY = e.subsidyMultiple * y.scale;
    if (e.priceUsdYearly > 0) {
      assert.ok(Math.abs(sY - (sM * e.priceUsdMonthly) / e.priceUsdYearly) < 1e-6 * sM, `${e.id} subsidy identity fails`);
      assert.ok(Math.abs(sY * y.fee - sM * m.fee) < 1e-6 * sM * m.fee, `${e.id} yearly quota (subsidy × fee) must equal monthly`);
      assert.ok(y.yearly && y.fee === e.priceUsdYearly, `${e.id} Yearly fee must be priceUsdYearly`);
      assert.equal(e.rel?.y, REL.BILLING_STEP_SIGMA, `${e.id} official yearly price must carry the list-price σ`);
      n++;
    } else {
      assert.ok(y.fee === e.priceUsdMonthly && Math.abs(sY - sM) < 1e-9, `${e.id} without an annual price must keep the monthly fee`);
      assert.ok(y.mark === (e.billingYearly === "none" ? "no annual" : "annual ?"), `${e.id} fee mark ${y.mark}`);
    }
  }
  assert.ok(n > 0, "No row has an official yearly price");
  for (const e of subsEntries.filter((x) => x.billingOnly === "yearly")) {
    const y = billingView(e, "yearly");
    assert.ok(Math.abs(y.scale - 1) < 1e-9 && y.fee === e.priceUsd, `${e.id} annual-variant row must keep its own fee and subsidy`);
  }
});

test("Billing: Settings row, URL param and fee text are wired", () => {
  assert.equal(parseBillingParam("yearly"), "yearly");
  for (const v of [null, "", "monthly", "YEARLY", "annual"]) assert.equal(parseBillingParam(v), "monthly", `billing=${v}`);
  const sel = html.match(/<select id="billing"[\s\S]*?<\/select>/)?.[0] || "";
  assert.deepEqual([...sel.matchAll(/<option value="(\w+)"/g)].map((m) => m[1]), ["monthly", "yearly"]);
  assert.ok(/<option value="monthly" selected>Monthly<\/option>/.test(sel), "Billing default must be Monthly");
  assert.ok(/<input id="billingYearly" type="checkbox" \/>\s*<span>Use cheaper yearly billing where available<\/span>/.test(html), "Missing yearly-billing tick box");
  assert.ok(appJs.includes('state.billing = parseBillingParam(params.get("billing"))') && appJs.includes('params.set("billing", "yearly")'), "billing URL param not read/written");
  assert.ok(/\/yr`/.test(appJs) && appJs.includes('"no annual"'), "Yearly fee text missing");
  assert.ok(html.includes("<code>Yearly</code>: subsidy × monthly price ÷ yearly price per month"), "Methodology Yearly formula missing");
  // Budget, Tasks/mo and sort read the resolved fee
  assert.ok(appJs.includes("priceUsd: isApi ? e.priceUsd : bill.fee") && appJs.includes("(bill.fee / effectiveCost) * capShare"), "Fee / Tasks/mo must follow the billing setting");
});

// Bundled credits (scripts/included-credits.mjs): recorded and shown, never counted in the subsidy.
const CREDIT_STATUSES = ["listed", "none", "unknown"];
const creditsSrc = [
  extractFn(/function fmtFee\(n\) \{[\s\S]*?\n\}\n/, "fmtFee"),
  extractFn(/const creditItemText = [^\n]+\n/, "creditItemText"),
  extractFn(/function creditsText\(r\) \{[\s\S]*?\n\}\n/, "creditsText"),
].join("\n");
const { creditsText } = new Function(`${creditsSrc}; return { creditsText };`)();

test("Included credits: every subscription row has a status; listed records cite a URL and a check date", () => {
  for (const e of subsEntries) {
    assert.ok(CREDIT_STATUSES.includes(e.includedCreditsStatus), `${e.id} includedCreditsStatus ${e.includedCreditsStatus}`);
    assert.ok(Array.isArray(e.includedCredits), `${e.id} lacks includedCredits`);
    assert.equal(e.includedCredits.length > 0, e.includedCreditsStatus === "listed", `${e.id} credits vs status`);
    for (const c of e.includedCredits) {
      assert.ok(/^https:\/\//.test(c.url) && /^\d{4}-\d{2}-\d{2}$/.test(c.checked), `${e.id} credit needs url + checked`);
      assert.ok(c.kind && c.text && (c.usdPerMonth === null || c.usdPerMonth > 0), `${e.id} credit record incomplete`);
    }
  }
  for (const e of entries.filter((x) => x.billing !== "subscription")) assert.ok(!("includedCredits" in e), `${e.id} metered row has includedCredits`);
  for (const r of INCLUDED_CREDITS) {
    assert.ok(CREDIT_STATUSES.includes(r.status), `${r.plan} status ${r.status}`);
    assert.equal(r.credits.length > 0, r.status === "listed", `${r.plan} credits vs status`);
    assert.ok(/^https:\/\//.test(r.url || r.credits[0]?.url || "") && /^\d{4}-\d{2}-\d{2}$/.test(r.checked), `${r.plan} needs a source URL and a checked date`);
  }
  const unmatched = dataset.stats?.includedCredits?.unmatched || [];
  assert.deepEqual(unmatched, [], `Plans without an included-credits record: ${unmatched.join("; ")}`);
});

test("Unknown billing / credit records carry a valid reason and tried date; listed / official records cite a URL and checked date", () => {
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  const rows = [...BILLING_PERIODS.map((r) => ["billing", r]), ...INCLUDED_CREDITS.map((r) => ["credits", r])];
  let unknowns = 0;
  for (const [table, r] of rows) {
    const id = `${table}: ${r.plan}`;
    if (r.status === "unknown") {
      unknowns++;
      assert.ok(UNKNOWN_REASONS.includes(r.reason), `${id} reason ${r.reason} not in ${UNKNOWN_REASONS.join("/")}`);
      assert.ok(DATE.test(r.tried || ""), `${id} needs a tried date`);
      assert.ok(/^https:\/\//.test(r.url || ""), `${id} needs the URL that was tried`);
    } else {
      assert.ok(!("reason" in r) && !("tried" in r), `${id} is ${r.status} but has an unknown reason`);
    }
    if (r.status === "listed" || r.status === "official") {
      assert.ok(/^https:\/\//.test(r.url || "") && DATE.test(r.checked || ""), `${id} (${r.status}) needs url + checked`);
      for (const c of r.credits || []) assert.ok(/^https:\/\//.test(c.url || "") && DATE.test(c.checked || ""), `${id} credit ${c.kind} needs url + checked`);
    }
  }
  assert.ok(unknowns > 0, "No unknown records found (reason check would be vacuous)");
  assert.deepEqual(UNKNOWN_REASONS, ["blocked", "login", "dns", "not-stated", "js-only"]);
});

test("Pricing page watch: baseline schema; every table URL is watched and in the baseline", () => {
  const baseline = JSON.parse(fs.readFileSync(PP.BASELINE_PATH, "utf8"));
  assert.equal(baseline.version, 1);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(baseline.generated), `baseline.generated ${baseline.generated}`);
  const urls = PP.watchUrls();
  assert.equal(new Set(urls).size, urls.length, "watch list has duplicates");
  const tableUrls = new Set([...BILLING_PERIODS.map((r) => r.url), ...INCLUDED_CREDITS.flatMap((r) => [r.url, ...r.credits.map((c) => c.url)])].filter(Boolean));
  for (const u of tableUrls) {
    assert.ok(urls.includes(u), `${u} is cited in a table but not watched`);
    assert.ok(baseline.pages[u], `${u} is not in data/pricing-pages/baseline.json (run --update-baseline)`);
  }
  for (const [u, p] of Object.entries(baseline.pages)) {
    assert.ok(/^https:\/\//.test(u), `baseline key ${u}`);
    assert.ok(PP.PAGE_STATES.includes(p.state), `${u} state ${p.state}`);
    if (p.state === "ok") assert.ok(/^[0-9a-f]{16}$/.test(p.hash) && Number.isInteger(p.priceLines) && p.priceLines >= 0, `${u} ok needs a 16-hex hash and priceLines`);
    else assert.equal(p.hash, null, `${u} ${p.state} must have hash null`);
  }
  const ok = Object.values(baseline.pages).filter((p) => p.state === "ok").length;
  assert.ok(ok >= urls.length * 0.6, `only ${ok}/${urls.length} baseline pages loaded`);
});

test("Pricing page watch: diff reports readable / changed / stopped; hash ignores layout, keeps prices", () => {
  const baseline = {
    version: 1,
    generated: "2026-01-01",
    pages: {
      "https://a.example/pricing": { state: "blocked", hash: null, priceLines: 0 },
      "https://b.example/pricing": { state: "ok", hash: "1111111111111111", priceLines: 3 },
      "https://c.example/pricing": { state: "ok", hash: "2222222222222222", priceLines: 3 },
      "https://d.example/pricing": { state: "ok", hash: "3333333333333333", priceLines: 3 },
      "https://e.example/pricing": { state: "dns", hash: null, priceLines: 0 },
    },
  };
  const report = {
    pages: {
      "https://a.example/pricing": { state: "ok", hash: "aaaaaaaaaaaaaaaa" },
      "https://b.example/pricing": { state: "ok", hash: "bbbbbbbbbbbbbbbb" },
      "https://c.example/pricing": { state: "ok", hash: "2222222222222222" },
      "https://d.example/pricing": { state: "login", hash: null },
      "https://e.example/pricing": { state: "dns", hash: null },
      "https://f.example/pricing": { state: "ok", hash: "ffffffffffffffff" },
    },
  };
  const d = PP.diffPages(baseline, report, { "https://a.example/pricing": ["Plan A (annual)"] });
  assert.deepEqual(d.readable.map((r) => [r.url, r.was]), [["https://a.example/pricing", "blocked"], ["https://f.example/pricing", "missing"]]);
  assert.deepEqual(d.readable[0].unknownPlans, ["Plan A (annual)"]);
  assert.deepEqual(d.changed, [{ url: "https://b.example/pricing", was: "1111111111111111", now: "bbbbbbbbbbbbbbbb" }]);
  assert.deepEqual(d.stopped, [{ url: "https://d.example/pricing", now: "login" }]);
  assert.ok(PP.hasChanges(d) && !PP.hasChanges(PP.diffPages(baseline, { pages: { "https://c.example/pricing": { state: "ok", hash: "2222222222222222" } } })));
  assert.match(PP.issueBody(d), /Readable now \(2\)[\s\S]*Prices changed \(1\)[\s\S]*Stopped loading \(1\)[\s\S]*pricing_baseline/);
  // Hash: whitespace / non-price lines do not matter; a price change does.
  const page = "Plans\nPlus\n$8/month\nBilled annually $80\nGet started";
  assert.equal(PP.textHash(page).hash, PP.textHash("Menu\n  Plus \n$8/month\n\nBilled   annually $80\nSign up").hash);
  assert.notEqual(PP.textHash(page).hash, PP.textHash(page.replace("$80", "$90")).hash);
  assert.equal(PP.textHash(page).hash, PP.textHash("Billed annually $80\nPlus\n$8/month\n$8/month").hash, "line order / repeats must not change the hash");
  assert.equal(PP.textHash(page).priceLines, 2);
  // Classification
  assert.equal(PP.classify({ errorText: "net::ERR_NAME_NOT_RESOLVED" }), "dns");
  assert.equal(PP.classify({ status: 403, text: "x".repeat(500) }), "blocked");
  assert.equal(PP.classify({ status: 200, title: "Just a moment...", text: "x".repeat(500) }), "blocked");
  assert.equal(PP.classify({ status: 200, text: "登录" }), "login");
  assert.equal(PP.classify({ status: 200, text: "" }), "empty");
  assert.equal(PP.classify({ status: 200, text: page.repeat(10) }), "ok");
});

test("Pricing page watch: deploy.yml step is scheduled-only, continue-on-error, after tests, and opens one issue", () => {
  const steps = workflowYml.split(/\n      - name: /);
  const names = steps.map((s) => s.split("\n")[0]);
  const step = steps.find((s) => /scripts\/check-pricing-pages\.mjs/.test(s) && /^Watch/.test(s)) || "";
  assert.ok(step, "deploy.yml has no pricing page watch step");
  assert.match(step, /\n\s+if: github\.event_name == 'schedule'\n/, "watch step must run on scheduled runs only");
  assert.match(step, /\n\s+continue-on-error: true\n/, "watch step must not fail the deploy");
  assert.match(step, /--issue/, "watch step must open/update the issue");
  assert.match(step, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.ok(!/--update-baseline/.test(step), "baseline updates are manual");
  // The baseline is recorded on the same CI runner (US, USD), only on a manual dispatch with pricing_baseline.
  const base = steps.find((s) => /--update-baseline/.test(s)) || "";
  assert.match(base, /\n\s+if: github\.event_name == 'workflow_dispatch' && inputs\.pricing_baseline\n/, "baseline step must be manual-dispatch only");
  assert.match(base, /\n\s+continue-on-error: true\n/, "baseline step must not fail the deploy");
  assert.match(workflowYml, /\n\s+pricing_baseline:\n/, "workflow_dispatch needs the pricing_baseline input");
  const d = PP.diffPages(
    { pages: { u: { state: "ok", hash: "a", lines: ["$20/month", "$200 billed annually"] } } },
    { pages: { u: { state: "ok", hash: "b", lines: ["$25/month", "$200 billed annually"] } } }
  );
  assert.deepEqual([d.changed[0].removed, d.changed[0].added], [["$20/month"], ["$25/month"]]);
  assert.match(PP.issueBody(d), /− `\$20\/month`[\s\S]*\+ `\$25\/month`/);
  const iTests = names.findIndex((n) => /^Run automated site and data tests/.test(n));
  const iWatch = names.indexOf(step.split("\n")[0]);
  assert.ok(iTests >= 0 && iWatch > iTests, "watch step must come after the tests");
  assert.ok(/^\s+issues: write$/m.test(workflowYml), "deploy.yml needs issues: write");
  assert.equal(PP.ISSUE_TITLE, "Pricing pages changed");
  const src = fs.readFileSync(path.join(ROOT, "scripts", "check-pricing-pages.mjs"), "utf8");
  assert.ok(!/^import .* from "(?!node:|\.\/)/m.test(src), "check-pricing-pages.mjs must have zero dependencies");
});

test("Included credits: Claude Max $100 and Claude Ultra $200 API credits per month", () => {
  for (const [plan, usd] of [["Claude Max", 100], ["Claude Ultra", 200]]) {
    const rows = subsEntries.filter((e) => e.plan === plan);
    assert.ok(rows.length > 0, `No ${plan} rows`);
    for (const e of rows) {
      assert.equal(e.includedCreditsStatus, "listed", `${e.id} status`);
      const api = e.includedCredits.find((c) => c.kind === "API credits");
      assert.ok(api && api.usdPerMonth === usd && api.url === "https://claude.com/pricing", `${e.id} API credits ${JSON.stringify(api)}`);
    }
    assert.equal(creditsText(rows[0]), `+$${usd}/mo API credits (not counted)`);
  }
});

test("Included credits: subsidyMultiple is independent of includedCredits", () => {
  // 1. Applying the table changes only the two credit fields.
  const sample = subsEntries.filter((e, i) => i % 7 === 0 || e.includedCreditsStatus === "listed").map((e) => structuredClone(e));
  const before = sample.map((e) => JSON.stringify({ ...e, includedCredits: undefined, includedCreditsStatus: undefined }));
  for (const e of sample) e.includedCredits = [{ kind: "API credits", usdPerMonth: 1e6, text: "x", url: "https://x", checked: "2026-01-01" }];
  applyIncludedCredits(sample);
  sample.forEach((e, i) => assert.equal(JSON.stringify({ ...e, includedCredits: undefined, includedCreditsStatus: undefined }), before[i], `${e.id} fields changed`));
  // 2. Recompute: Fei rows' subsidy = list ÷ real $/Mtok, with no credit term.
  const fei = subsEntries.filter((e) => /^Claude (Max|Ultra)$/.test(e.plan) && e.origin === "fei2411" && !e.subsidyReadings && !e.pooled && e.realUsdPerMtok > 0);
  assert.ok(fei.length > 0, "No Fei Claude Max/Ultra rows to recompute");
  for (const e of fei) {
    const s = e.listBlendedUsdPerMtok / e.realUsdPerMtok;
    // Credits would add usdPerMonth ÷ fee (1× on Max and Ultra, about 2% of the subsidy); later steps move Fei rows < 0.5%.
    const withCredits = s + e.includedCredits.reduce((a, c) => a + (c.usdPerMonth || 0), 0) / e.priceUsd;
    assert.ok(Math.abs(s - e.subsidyMultiple) < 0.005 * s, `${e.id} subsidy ${e.subsidyMultiple} ≠ list/real ${s}`);
    assert.ok(Math.abs(withCredits - e.subsidyMultiple) > 0.01 * s, `${e.id} subsidy includes credits`);
  }
  // 3. The page's subsidy and cost path never reads the credits.
  const resolve = fnBody("getAllEntriesResolved");
  assert.ok(!/includedCredits|creditsText/.test(resolve), "getAllEntriesResolved must not read includedCredits");
  assert.ok(dataset.stats?.includedCredits?.subsidyUnchanged === true, "Build invariant subsidyUnchanged missing");
});

test("Included credits: meta line, tooltips, drawer, table row and Methodology show the note", () => {
  assert.ok(/credits-note" title="\$\{esc\(creditsFullText\(r\)\)\}"> · \$\{esc\(credits\)\}/.test(fnBody("renderBarChart")), "Bar meta line must show credits with the full list on hover");
  // Popups can't be hovered further: the plan popup must list every bundled item, not a summary
  assert.ok(/planText = [^;]*creditsFullText|creditItems = creditsFullText\(r\)[\s\S]{0,300}Bundled \(not counted in the subsidy\)/.test(fnBody("renderBarChart")), "Bar plan popup must list every bundled item");
  assert.ok(/includedCredits/.test(fnBody("relTooltip")) && /not counted in the subsidy/.test(fnBody("relTooltip")), "Reliability tooltip must list every bundled item");
  assert.ok(/includedCredits/.test(fnBody("renderProvenance")) && /Bundled extras, not counted in the subsidy/.test(fnBody("renderProvenance")), "Drawer provenance must list credits");
  assert.ok((fnBody("renderTable").match(/creditsDiv\(/g) || []).length >= 2, "Table row and group row must show credits");
  assert.ok(html.includes("Bundled credits (API, cloud) are listed per plan and not counted in the subsidy."), "Methodology credits line missing");
  assert.equal(creditsText({ includedCredits: [] }), "");
  assert.equal(creditsText({ isApi: true, includedCredits: [{ kind: "API credits", usdPerMonth: 5 }] }), "");
  assert.equal(creditsText({ includedCredits: [{ kind: "API credits", usdPerMonth: 10 }, { kind: "2 TB storage", usdPerMonth: null }] }), "+$10/mo API credits and 1 other bundled extra (not counted)");
  assert.equal(creditsText({ includedCredits: [{ kind: "web search", usdPerMonth: null }] }), "+web search (not counted)");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);

test("Agent SDK client step: Claude first-party T3 rows only, ÷2.1, σ from 1.8–2.9, behind the flag", () => {
  const sdk = relStats.sdkClient;
  assert.ok(sdk && typeof sdk.on === "boolean", "stats.reliability.sdkClient missing");
  assert.ok(sdk.lo < sdk.central && sdk.central < sdk.hi, `sdkClient range ${sdk.lo}–${sdk.hi} around ${sdk.central}`);
  assert.ok(Math.abs(sdk.sigma - Math.log(sdk.hi / sdk.lo) / (2 * REL.Z80)) < 1e-3, `sdkClient σ ${sdk.sigma}`);
  let n = 0;
  for (const e of entries) {
    const claudeT3 = /^Claude (Pro|Max|Ultra|Team)\b/.test(e.plan) && e.billing === "subscription" && !e.unmetered && e.t3Turn?.costPerTurnUsd > 0;
    if (!claudeT3 || !sdk.on) {
      assert.ok(!e.clientFactor && !(e.rel.x?.turn > 0 && !e.ownMeasurement), `${e.id} has an SDK client step`);
      continue;
    }
    n++;
    assert.ok(Math.abs(e.clientFactor?.turn?.f * sdk.central - 1) < 1e-3, `${e.id}: clientFactor.turn.f ${e.clientFactor?.turn?.f}`);
    assert.ok(e.clientFactor.turn.lo < e.clientFactor.turn.f && e.clientFactor.turn.f < e.clientFactor.turn.hi, `${e.id}: clientFactor range`);
    assert.ok(Math.abs(e.rel.x?.turn - sdk.sigma) < 1e-3, `${e.id}: rel.x.turn ${e.rel.x?.turn}`);
    assert.deepEqual(Object.keys(e.clientFactor), ["turn"], `${e.id}: SDK factor outside T3 turn mode`);
  }
  assert.equal(n, sdk.rows, "sdkClient.rows out of sync");
  if (sdk.on) assert.ok(n >= 20, `Only ${n} Claude T3 rows carry the SDK step`);
  assert.ok(/clientFactor/.test(appJs) && /rl\.x\?\.\[mode\]/.test(appJs), "app.js must apply clientFactor and rel.x");
  assert.ok(/SDK client uses the limit faster/.test(appJs), "Tooltip chain must list the SDK client step");
  for (const u of sdk.sources) assert.match(u, /^https:\/\/github\.com\/anthropics\/claude-code\/issues\/(97074|111890)$/);
});

test("T3 cross-harness σ follows stats.reliability.t3Harness (0.15–0.35)", () => {
  const fit = REL.t3HarnessSigma(relStats.t3Harness);
  assert.ok(Math.abs(relStats.costSteps.t3Harness - fit.sigma) < 1e-6, `costSteps.t3Harness ${relStats.costSteps.t3Harness} != fit ${fit.sigma}`);
  assert.ok(fit.sigma >= 0.15 && fit.sigma <= 0.35, `T3 harness σ ${fit.sigma}`);
  for (const e of entries.filter((x) => x.t3Turn?.costPerTurnUsd > 0)) {
    const want = REL.qsum(REL.costSteps(null, null, fit.sigma).t3(e.t3Turn.turns || 0), fit.sigma);
    assert.ok(Math.abs(e.rel.c.turn - want) < 2e-3, `${e.id}: rel.c.turn ${e.rel.c.turn} vs ${want.toFixed(4)}`);
  }
});

test("Methodology and RELIABILITY.md show step σ in buckets 0.05 / 0.1 / 0.2 / 0.35 / 0.5 / 0.7", () => {
  assert.deepEqual(REL.SIGMA_BUCKETS, [0.05, 0.1, 0.2, 0.35, 0.5, 0.7]);
  assert.deepEqual(relStats.sigmaBuckets, REL.SIGMA_BUCKETS);
  const block = html.match(/<summary>How the trust levels are calculated<\/summary>[\s\S]*?<\/details>/)?.[0] || "";
  assert.ok(block, "Methodology trust-level section missing");
  assert.match(block, /starting estimates/i, "Methodology must say the step values are starting estimates");
  assert.match(block, /independent/i, "Methodology must say the steps are treated as independent");
  const table = block.match(/<table class="method-table">[\s\S]*?<\/table>/)?.[0] || "";
  const cells = [...table.matchAll(/<tr><td>[^<]*<\/td><td>([^<]*)<\/td><\/tr>/g)].map((m) => m[1]);
  assert.ok(cells.length >= 15, `Too few σ rows in the Methodology table: ${cells.length}`);
  const allowed = new Set(REL.SIGMA_BUCKETS.map((b) => String(b)));
  for (const c of cells) {
    for (const num of c.match(/\d+(?:\.\d+)?/g) || []) {
      if (num === "2" || num === "1.6") continue; // "|ln D| / 2", "×1.6" are not σ values
      assert.ok(allowed.has(String(Number(num))), `Methodology σ "${c}" contains ${num}, not a bucket`);
    }
  }
  const S = REL.STEP_SIGMA;
  for (const [k, shown] of [["S1", 0.05], ["S2", 0.1], ["S6", 0.5], ["P1", 0.2], ["M1", 0.2], ["M3", 0.5], ["M3far", 0.7], ["M3pool", 0.7], ["T90", 0.35]]) {
    assert.equal(REL.bucketSigma(S[k]), shown, `${k} ${S[k]} should show as ${shown}`);
  }
  const doc = fs.readFileSync(path.join(ROOT, "docs", "RELIABILITY.md"), "utf8");
  const stepRows = [...doc.matchAll(/^\| (S\d|T|P\d|X1|M\d) \| [^|]+ \| ([^|]+) \|$/gm)];
  assert.ok(stepRows.length >= 15, `RELIABILITY.md step rows: ${stepRows.length}`);
  for (const [, id, val] of stepRows) {
    for (const num of val.match(/\d+(?:\.\d+)?/g) || []) assert.ok(allowed.has(String(Number(num))), `RELIABILITY.md ${id} σ "${val.trim()}" not a bucket`);
  }
});

// ---- Tests that need deploy history (data/reliability/history.jsonl) ----
const HISTORY_PATH = path.join(ROOT, "data", "reliability", "history.jsonl");
const historyLines = fs.existsSync(HISTORY_PATH)
  ? fs.readFileSync(HISTORY_PATH, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];
const lastDeploy = relStats.lastDeploy;
const cal = relStats.calibration;

test("Calibration ledger lines are well formed; workflow commits the ledger back", () => {
  for (const l of historyLines) {
    if (l.t === "deploy") {
      assert.ok(l.d && l.counts && Number.isInteger(l.quadFails), `Bad deploy line ${JSON.stringify(l)}`);
      continue;
    }
    assert.ok(l.id && l.d && Number.isFinite(l.v) && Number.isFinite(l.s) && Array.isArray(l.k) && (l.x === 0 || l.x === 1), `Bad ledger line ${JSON.stringify(l)}`);
    assert.ok(l.lo <= l.v && l.v <= l.hi, `Ledger range excludes its value: ${JSON.stringify(l)}`);
    assert.match(l.id, /^[^|]+\|[a-z0-9][a-z0-9.-]*(\|offpeak)?$/, `Bad ledger cell id ${l.id}`);
  }
  // One line per cell per recorded run (runs end with their deploy line).
  let run = new Set();
  for (const l of historyLines) {
    if (l.t === "deploy") {
      run = new Set();
      continue;
    }
    assert.ok(!run.has(l.id), `Cell ${l.id} recorded twice in one run`);
    run.add(l.id);
  }
  assert.ok(cal && Number.isInteger(cal.cases) && cal.minN === 15 && cal.minCoverage === 0.6, "stats.reliability.calibration missing");
  assert.ok(/^\s+contents: write$/m.test(workflowYml), "deploy.yml needs contents: write to push the ledger");
  const step = workflowYml.split(/\n      - name: /).find((s) => /^Commit reliability history/.test(s)) || "";
  assert.ok(step, "deploy.yml has no 'Commit reliability history' step");
  assert.match(step, /^\s+if: github\.ref == 'refs\/heads\/main'$/m, "Ledger commit must run on main only");
  assert.match(step, /^\s+continue-on-error: true$/m, "Ledger commit step must not block the deploy");
  assert.match(step, /F=data\/reliability\/history\.jsonl/, "Ledger commit must add data/reliability/history.jsonl");
  assert.match(step, /git -C \/tmp\/hist-wt add "\$F"/);
  assert.match(step, /git -C \/tmp\/hist-wt commit [^\n]*\[skip ci\]/, "Ledger commit message must carry [skip ci]");
  assert.match(step, /git -C \/tmp\/hist-wt push [^\n]*origin HEAD:main/, "Ledger commit must push to main");
  const order = workflowYml.split(/\n      - name: /).map((s) => s.split("\n")[0]);
  assert.ok(order.findIndex((n) => /^Commit reliability history/.test(n)) > order.findIndex((n) => /^Abort deploy/.test(n)), "Ledger commit must run after the test gate");
  console.log(`     Ledger: ${historyLines.length} lines, ${historyLines.filter((l) => l.t === "deploy").length} deploys; calibration cases ${cal.cases}`);
});

{
  const due = Object.entries(cal?.kinds || {}).filter(([, v]) => v.n >= REL.CALIBRATION_MIN_N);
  const name = "Calibration: coverage ≥ 60% for every step kind with n ≥ 15";
  if (!due.length) {
    skip(name, `history too short: ${cal?.cases ?? 0} cases, largest kind n = ${Math.max(0, ...Object.values(cal?.kinds || {}).map((v) => v.n))}`);
  } else {
    test(name, () => {
      for (const [k, v] of due) {
        assert.ok(v.refitDue, `${k}: refitDue flag missing at n = ${v.n}`);
        assert.ok(v.coverage >= REL.CALIBRATION_MIN_COVERAGE, `${k}: coverage ${(v.coverage * 100).toFixed(0)}% at n = ${v.n} (prior ${v.prior}, fitted ${v.fitted})`);
      }
      console.log(`     Refit due: ${due.map(([k, v]) => `${k} n=${v.n} cov=${v.coverage} prior=${v.prior} fitted=${v.fitted}`).join("; ")}`);
    });
  }
}

{
  const name = "T3 harness ratios within ×1.5 of the last deploy";
  const prev = lastDeploy?.t3 || {};
  const pairs = ["codex", "claude-code"].filter((k) => prev[k] > 0 && relStats.t3Harness?.[k]?.ratio > 0);
  if (!pairs.length) {
    skip(name, "no previous deploy with T3 harness ratios");
  } else {
    test(name, () => {
      for (const k of pairs) {
        const r = relStats.t3Harness[k].ratio / prev[k];
        assert.ok(r >= 1 / 1.5 && r <= 1.5, `t3Harness.${k} ratio ${relStats.t3Harness[k].ratio} vs last deploy ${prev[k]} (×${r.toFixed(2)})`);
      }
    });
  }
}

{
  const name = "Consistency quad fails ≤ last deploy + 2";
  if (!Number.isInteger(lastDeploy?.quadFails)) {
    skip(name, "no previous deploy recorded");
  } else {
    test(name, () => {
      let fails = (relStats.consistency || []).filter((q) => q.type === "quad" && q.verdict === "fail");
      // A deploy before SemiAnalysis (no `semi` on its line) had fewer measured cells, so fewer quads ran:
      // compare only quads with no SemiAnalysis cell.
      if (!lastDeploy.semi) {
        const semiCell = new Set(entries.filter((e) => e.origin === "semianalysis" || e.pooled?.semianalysis || e.confirmedBy).map((e) => `${e.plan}|${e.baseModelId}`));
        fails = fails.filter((q) => ![[q.p, q.a], [q.p, q.b], [q.q, q.a], [q.q, q.b]].some(([pl, m]) => semiCell.has(`${pl}|${m}`)));
      }
      const now = fails.length;
      assert.ok(now <= lastDeploy.quadFails + 2, `${now} quad fails vs ${lastDeploy.quadFails} at ${lastDeploy.d}`);
    });
  }
}

// ---- Behavioural tests: public/app.js runs in a VM against a stub DOM and the real dataset ----
const HTML_IDS = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
class StubEl {
  constructor(tag = "div", id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.listeners = {};
    this.value = "";
    this.checked = false;
    this.textContent = "";
    this.innerHTML = "";
    this.hidden = false;
    this.open = false;
    this.disabled = false;
    const props = {};
    this.style = { setProperty: (k, v) => { props[k] = v; }, getPropertyValue: (k) => props[k] ?? "" };
    this.dataset = {};
    this.attrs = {};
    this.children = [];
    const cls = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => cls.add(x)),
      remove: (...c) => c.forEach((x) => cls.delete(x)),
      toggle: (c, on) => ((on ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)),
      contains: (c) => cls.has(c),
    };
  }
  addEventListener(t, f) {
    (this.listeners[t] ||= []).push(f);
  }
  removeEventListener() {}
  dispatchEvent(ev) {
    this.fire(ev.type);
    return true;
  }
  fire(type, props = {}) {
    for (const f of this.listeners[type] || []) f({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...props });
  }
  closest() {
    return new StubEl();
  }
  querySelector() {
    return new StubEl();
  }
  querySelectorAll() {
    return [];
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  insertAdjacentHTML() {}
  remove() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  focus() {}
}

/** Runs public/app.js with ?search in a fresh VM. Data loading never resolves; pass data to set state.dataset. */
function loadApp(search = "", { phone = false, data = null } = {}) {
  const els = new Map();
  const created = [];
  const docListeners = {};
  const document = {
    documentElement: new StubEl("html"),
    body: new StubEl("body"),
    head: new StubEl("head"),
    getElementById: (id) => {
      if (!HTML_IDS.has(id)) return null;
      if (!els.has(id)) els.set(id, new StubEl("div", id));
      return els.get(id);
    },
    createElement: (tag) => {
      const el = new StubEl(tag);
      created.push(el);
      return el;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t, f) => (docListeners[t] ||= []).push(f),
  };
  const location = { search: search ? `?${search.replace(/^\?/, "")}` : "", pathname: "/", hash: "", hostname: "test.invalid", reload() {} };
  const mqs = new Map();
  const g = {
    document,
    location,
    console,
    Event: class { constructor(type) { this.type = type; } },
    history: { replaceState: (_s, _t, url) => (location.search = new URL(url, "http://test.invalid").search) },
    matchMedia: (q) => {
      if (!mqs.has(q)) mqs.set(q, { matches: q === "(max-width: 600px)" ? phone : false, media: q, addEventListener() {}, removeEventListener() {} });
      return mqs.get(q);
    },
    localStorage: (() => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; })(),
    sessionStorage: { getItem: () => null, setItem() {} },
    fetch: () => new Promise(() => {}),
    requestAnimationFrame: () => 0,
    setTimeout: () => 0,
    clearTimeout() {},
    performance,
    URL,
    URLSearchParams,
    Audio: class {
      play() {
        return Promise.resolve();
      }
      pause() {}
    },
    innerWidth: 1280,
    innerHeight: 800,
  };
  g.window = g;
  const ctx = vm.createContext(g);
  vm.runInContext(appJs.replace(/\bimport\.meta\.url\b/g, JSON.stringify("http://localhost/app.js?v=test")), ctx, { filename: "public/app.js" });
  const api = vm.runInContext(
    "({ state, render, renderMeta, subsidySources, realCostText, getAllEntriesResolved, getFilteredRows, chartBars, relTooltip, plainSource, renderProvenance, fmtUsd, syncUrlFromState, pairedBench, pairedCost, COST_MODES, BENCHMARKS, LEVELS, LEVEL_LABEL, LEVEL_GLYPH, LEVEL_RANK, TABLE_PAGE, contrib, combo, contributeOutput, contributeSteps, contributeEnds, contributeMatches, contributeModel, renderContribute, openContribute, pickContributePlan })",
    ctx
  );
  const app = { ...api, $: document.getElementById, document, location, localStorage: g.localStorage, created, keydown: (props) => (docListeners.keydown || []).forEach((f) => f({ repeat: false, ...props })) };
  if (data) {
    app.state.dataset = data;
    app.render();
  }
  return app;
}
const appWithData = (search = "", opts = {}) => loadApp(search, { ...opts, data: dataset });
const near = (a, b, tol = 1e-6) => a === b || Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
const countOf = (s, re) => (s.match(re) || []).length;

const API_OF = {
  task: (e) => e.aaCostPerTaskUsd,
  agent: (e) => e.codingAgent?.costPerTaskUsd,
  cursor: (e) => e.cursorBench?.costPerTaskUsd,
  arena: (e) => e.arena?.costPerTaskUsd,
  turn: (e) => e.t3Turn?.costPerTurnUsd,
  tokens: (e) => e.aaPricing?.blended3to1Per1M ?? e.aaPricing?.blended7to2to1Per1M ?? e.listBlendedUsdPerMtok,
};

test("App: each cost metric uses its own API cost, subsidy factor and σ; heading and column follow", () => {
  const app = appWithData();
  assert.deepEqual(Object.keys(app.COST_MODES).sort(), Object.keys(API_OF).sort());
  for (const m of Object.keys(API_OF)) {
    app.state.costMode = m;
    const byIdR = new Map(app.getAllEntriesResolved().map((r) => [r.id, r]));
    let priced = 0;
    for (const e of entries) {
      const r = byIdR.get(e.id);
      assert.ok(r, `${e.id} not resolved`);
      const api = API_OF[m](e) ?? null;
      assert.equal(r.apiMetric, api, `${m}: ${e.id} apiMetric ${r.apiMetric} != ${api}`);
      if (api > 0 && e.billing === "subscription" && !e.unmetered && e.subsidyMultiple > 0) {
        const S = (e.subsidyByMode?.[m] ?? e.subsidyMultiple) * billingView(e, "monthly").scale * (e.quotaMix?.[m]?.f ?? 1) * (e.clientFactor?.[m]?.f ?? 1);
        assert.ok(near(r.effectiveCost, api / S), `${m}: ${e.id} real ${r.effectiveCost} != ${api} / ${S}`);
        assert.ok(near(r.subsidy, S), `${m}: ${e.id} subsidy ${r.subsidy} != ${S}`);
        priced++;
      }
      if (e.billing === "metered" && api > 0) assert.ok(near(r.effectiveCost, api), `${m}: API row ${e.id} must cost its list price`);
      const rl = e.rel;
      const sigma = Math.hypot(rl.s, rl.w?.[m] ?? 0, rl.c?.[m] ?? 0, rl.x?.[m] ?? 0);
      assert.ok(near(r.sigma, sigma, 1e-9), `${m}: ${e.id} σ ${r.sigma} != ${sigma}`);
    }
    assert.ok(priced >= 50, `${m}: only ${priced} subscription rows priced`);
    app.render();
    assert.equal(app.$("chartHeading").textContent, app.COST_MODES[m].heading, `${m}: chart heading`);
    assert.ok(app.$("tableHead").innerHTML.includes(`>Real $/${app.COST_MODES[m].unit}</th>`), `${m}: Real $/${app.COST_MODES[m].unit} column`);
    assert.equal(app.$("maxCostLabel").textContent, app.COST_MODES[m].maxLabel, `${m}: max-cost label`);
  }
  // Per-mode subsidy factors (no row carries one while the correction and SDK step are off): inject them
  const claude = entries.find((e) => e.plan === "Claude Max" && e.t3Turn?.costPerTurnUsd > 0 && e.aaCostPerTaskUsd > 0);
  assert.ok(claude, "no Claude Max row with T3 data");
  const probe = { ...claude, quotaMix: { task: { f: 0.8, lo: 0.7, hi: 0.9 } }, clientFactor: { turn: { f: 0.5, lo: 0.4, hi: 0.6 } } };
  const synth = loadApp("", { data: { ...dataset, entries: [probe] } });
  const at = (m) => {
    synth.state.costMode = m;
    return synth.getAllEntriesResolved()[0];
  };
  const S0 = claude.subsidyMultiple * billingView(claude, "monthly").scale;
  assert.ok(near(at("task").effectiveCost, claude.aaCostPerTaskUsd / (S0 * 0.8)), "task mode must apply quotaMix.task");
  assert.ok(near(at("turn").effectiveCost, claude.t3Turn.costPerTurnUsd / (S0 * 0.5)), "turn mode must apply clientFactor.turn only");
  if (claude.codingAgent?.costPerTaskUsd > 0) assert.ok(near(at("agent").effectiveCost, claude.codingAgent.costPerTaskUsd / S0), "agent mode must not apply task / turn factors");
});

test("Auto-pair: pairedBench / pairedCost on every transition; custom benchmarks are kept", () => {
  const app = loadApp();
  const PAIR = { task: "intelligenceIndex", agent: "codingAgentIndex", cursor: "cursorBench", arena: "arenaAgent" };
  const COST_FOR = Object.fromEntries(Object.entries(PAIR).map(([c, b]) => [b, c]));
  const costs = Object.keys(app.COST_MODES);
  const benches = Object.keys(app.BENCHMARKS);
  for (const b of ["intelligenceIndex", "codingAgentIndex", "cursorBench", "arenaAgent", "hle"]) assert.ok(benches.includes(b), `benchmark ${b} missing`);
  // Rule: the other control follows only if it is at its default or still paired with the previous choice.
  for (const prev of costs) for (const next of costs) for (const bench of benches) {
    const want = PAIR[next] && (bench === "intelligenceIndex" || bench === PAIR[prev]) ? PAIR[next] : bench;
    assert.equal(app.pairedBench(prev, next, bench), want, `cost ${prev} → ${next} with benchmark ${bench}`);
  }
  for (const prev of benches) for (const next of benches) for (const cost of costs) {
    const want = COST_FOR[next] && (cost === "task" || cost === COST_FOR[prev]) ? COST_FOR[next] : cost;
    assert.equal(app.pairedCost(prev, next, cost), want, `benchmark ${prev} → ${next} with cost ${cost}`);
  }
  // Hand-written cases: [prev cost, next cost, benchmark, expected benchmark]
  for (const [p, n, b, want] of [
    ["task", "agent", "intelligenceIndex", "codingAgentIndex"],
    ["agent", "cursor", "codingAgentIndex", "cursorBench"],
    ["cursor", "task", "cursorBench", "intelligenceIndex"],
    ["agent", "task", "codingAgentIndex", "intelligenceIndex"],
    ["task", "agent", "hle", "hle"],
    ["agent", "cursor", "hle", "hle"],
    ["task", "turn", "intelligenceIndex", "intelligenceIndex"],
    ["agent", "tokens", "codingAgentIndex", "codingAgentIndex"],
    ["task", "cursor", "codingAgentIndex", "codingAgentIndex"],
  ]) assert.equal(app.pairedBench(p, n, b), want, `cost ${p} → ${n}, benchmark ${b}`);
  // [prev benchmark, next benchmark, cost, expected cost]
  for (const [p, n, c, want] of [
    ["intelligenceIndex", "codingAgentIndex", "task", "agent"],
    ["codingAgentIndex", "cursorBench", "agent", "cursor"],
    ["cursorBench", "intelligenceIndex", "cursor", "task"],
    ["codingAgentIndex", "hle", "agent", "agent"],
    ["intelligenceIndex", "codingAgentIndex", "turn", "turn"],
    ["intelligenceIndex", "cursorBench", "agent", "agent"],
    ["hle", "codingAgentIndex", "task", "agent"],
  ]) assert.equal(app.pairedCost(p, n, c), want, `benchmark ${p} → ${n}, cost ${c}`);

  // The change handlers apply it
  const ui = appWithData();
  const pick = (id, value) => {
    ui.$(id).value = value;
    ui.$(id).fire("change");
  };
  pick("costMode", "agent");
  assert.equal(ui.state.benchKey, "codingAgentIndex");
  assert.equal(ui.$("benchSelect").value, "codingAgentIndex");
  assert.equal(ui.state.minScore, ui.BENCHMARKS.codingAgentIndex.def, "paired benchmark resets its threshold");
  pick("benchSelect", "hle");
  assert.equal(ui.state.costMode, "agent", "hle has no paired cost");
  pick("costMode", "cursor");
  assert.equal(ui.state.benchKey, "hle", "a custom benchmark is never overwritten");
  pick("benchSelect", "cursorBench");
  pick("benchSelect", "intelligenceIndex");
  assert.equal(ui.state.costMode, "task", "cost paired with the previous benchmark follows back to task");
  assert.equal(ui.$("costMode").value, "task");
  pick("benchSelect", "cursorBench");
  assert.equal(ui.state.costMode, "cursor");
  assert.equal(ui.state.maxCostIdx, 4, "paired cost resets Max cost");
});

test("Legacy URL params: bench implies mode, mode=task written when needed, est/noest/nointerp/extrap → conf", () => {
  const st = (q) => loadApp(q).state;
  assert.equal(st("bench=codingAgentIndex").costMode, "agent");
  assert.equal(st("bench=cursorBench").costMode, "cursor");
  assert.equal(st("bench=codingAgentIndex&mode=task").costMode, "task");
  assert.equal(st("bench=cursorBench&mode=turn").costMode, "turn");
  assert.equal(st("bench=arenaAgent").costMode, "arena");
  assert.equal(st("bench=arenaWebdev").costMode, "task");
  assert.equal(st("bench=hle").costMode, "task");
  assert.equal(st("mode=bogus").costMode, "task");
  // Every benchmark × cost metric survives a write → read round trip, and mode= appears only when needed
  const app0 = loadApp();
  for (const bench of ["intelligenceIndex", "codingAgentIndex", "cursorBench", "arenaAgent", "arenaWebdev", "hle"]) {
    for (const mode of Object.keys(app0.COST_MODES)) {
      const a = loadApp();
      a.state.benchKey = bench;
      a.state.minScore = a.BENCHMARKS[bench].def;
      a.state.costMode = mode;
      a.syncUrlFromState();
      const p = new URLSearchParams(a.location.search);
      const implied = bench === "codingAgentIndex" ? "agent" : bench === "cursorBench" ? "cursor" : bench === "arenaAgent" ? "arena" : "task";
      assert.equal(p.get("mode"), mode === implied ? null : mode, `bench=${bench} mode=${mode}: URL ${a.location.search}`);
      const b = loadApp(a.location.search);
      assert.equal(b.state.benchKey, bench, `round trip bench ${a.location.search}`);
      assert.equal(b.state.costMode, mode, `round trip mode ${a.location.search}`);
    }
  }
  // Min confidence: default Medium; legacy estimate params; conf= wins
  for (const [q, want] of [
    ["", "medium"],
    ["conf=bogus", "medium"],
    ["est=0", "high"],
    ["est=h", "medium"],
    ["est=hm", "low"],
    ["est=hml", "speculative"],
    ["nointerp=1", "high"],
    ["extrap=1", "speculative"],
    ["noest=1", "medium"],
    ["extrap=1&noest=1", "medium"],
    ["est=hml&noest=1", "medium"],
    ["est=0&noest=1", "high"],
    ["est=hm&conf=h", "high"],
    ["conf=h", "high"],
    ["conf=m", "medium"],
    ["conf=l", "low"],
    ["conf=s", "speculative"],
  ]) assert.equal(st(q).minConf, want, `?${q} → minConf ${want}`);
  // Legacy params are rewritten as conf= (and dropped at the default)
  for (const [q, want] of [["est=hm", "?conf=l"], ["extrap=1", "?conf=s"], ["nointerp=1", "?conf=h"], ["est=h", ""], ["noest=1", ""]]) {
    const a = loadApp(q);
    a.syncUrlFromState();
    assert.equal(a.location.search, want, `?${q} rewritten as ${a.location.search}`);
  }
});

test("Reliability display: glyph after the model name, tooltip on the whole name, footer wording, chart follows Min confidence", () => {
  const app = appWithData();
  assert.equal(app.state.minConf, "medium", "Min confidence default must be Medium");
  const checkNames = (htmlText, cls, where) => {
    const names = [...htmlText.matchAll(new RegExp(`<div class="${cls}"( title="([^"]*)")?>([\\s\\S]*?)</div>`, "g"))];
    assert.ok(names.length > 0, `${where}: no model names rendered`);
    for (const [, hasTitle, title, inner] of names) {
      const m = inner.match(/^(?:<a [^>]*>[^<]*<\/a>|[^<]+)<span class="tier-glyph rel-glyph rel-(\w+)" title="([^"]*)">([^<]+)<\/span>(?:<span class="sub-derived" title="[^"]+">†<\/span>)?$/);
      assert.ok(m, `${where}: glyph must follow the model name: ${inner}`);
      assert.ok(hasTitle, `${where}: tooltip must be on the whole model name`);
      assert.equal(m[3], app.LEVEL_GLYPH[m[1]], `${where}: glyph for ${m[1]}`);
      assert.ok(title.startsWith(`${app.LEVEL_LABEL[m[1]]} confidence\n`), `${where}: tooltip must open with "${app.LEVEL_LABEL[m[1]]} confidence": ${title.slice(0, 60)}`);
    }
    return names.length;
  };
  const chart = app.$("barChart").innerHTML;
  const nBars = checkNames(chart, "bar-model", "bar chart");
  assert.equal(countOf(chart, /<span class="bar-val">[^<]*<\/span>/g), nBars, "cost cell must hold only the cost (no glyph)");
  checkNames(app.$("rows").innerHTML, "model", "table");
  assert.ok(!/rel-(low|speculative)/.test(chart + app.$("rows").innerHTML), "Low and Speculative rows must be hidden by default");

  // Tooltip text
  for (const mode of ["task", "turn"]) {
    app.state.costMode = mode;
    app.state.minConf = "speculative";
    let banded = 0;
    for (const r of app.getAllEntriesResolved()) {
      const lines = app.relTooltip(r).split("\n");
      assert.equal(lines[0], `${app.LEVEL_LABEL[r.level]} confidence`, `${r.id}: first tooltip line`);
      if (Number.isFinite(r.relLo) && Number.isFinite(r.relHi)) {
        banded++;
        assert.equal(lines[1], `Real cost is likely ${app.fmtUsd(r.relLo)} to ${app.fmtUsd(r.relHi)} (80% chance)`, `${r.id}: band line`);
        assert.match(lines[1], /^Real cost is likely \$[\d.,]+ to \$[\d.,]+ \(80% chance\)$/);
      }
      const factor = `×${Math.exp(1.2816 * r.sigma).toFixed(1)}`;
      assert.ok(!lines.slice(0, Number.isFinite(r.relLo) ? 2 : 1).some((l) => l.includes("×")), `${r.id}: no ×factor in the header lines: ${JSON.stringify(lines.slice(0, 3))}`);
      assert.ok(!lines.some((l) => /^\s*Range\b/.test(l) || l.includes(`· ${factor}`)), `${r.id}: old ${factor} / Range line in tooltip`);
    }
    assert.ok(banded > 100, `${mode}: only ${banded} tooltips carry the band line`);
  }

  // Footer: rows at the next level down (one level per "Show"); banner: rows below Medium on view
  app.state.costMode = "task";
  const NEXT = { high: "medium", medium: "low", low: "speculative" };
  const WORD = { medium: "medium-confidence", low: "low-confidence", speculative: "speculative" };
  for (const level of ["high", "medium", "low", "speculative"]) {
    app.state.minConf = level;
    app.render();
    const all = app.getAllEntriesResolved();
    // Counts follow the chart's deduplicated bars, not the full table rows
    const shownRows = app.chartBars(app.getFilteredRows(all));
    const below = shownRows.filter((r) => app.LEVEL_RANK[r.level] > app.LEVEL_RANK.medium);
    assert.equal(app.$("barChart").innerHTML.split('<div class="bar-row').length - 1, shownRows.length, `${level}: chart bars != chartBars()`);
    assert.equal(app.$("extrapBanner").hidden, below.length === 0, `${level}: banner visibility`);
    if (below.length) assert.ok(app.$("extrapBannerText").textContent.startsWith(`${below.length} `), `${level}: banner counts every row below Medium`);
    if (level === "speculative") {
      assert.equal(app.$("extrapFooter").hidden, true, "no footer when everything is shown");
      continue;
    }
    const nextLevel = NEXT[level];
    const hidden = app.chartBars(app.getFilteredRows(all, nextLevel)).filter((r) => r.level === nextLevel).length;
    if (hidden === 0) {
      assert.equal(app.$("extrapFooter").hidden, true, `${level}: no footer when no chart bar would change`);
      continue;
    }
    assert.equal(app.$("extrapFooter").hidden, false, `${level}: footer must show`);
    assert.equal(app.$("extrapFooterText").textContent, `${hidden} ${WORD[nextLevel]} ${hidden === 1 ? "row" : "rows"} hidden`, `${level}: footer text`);
    // "Show" reveals exactly the next level
    app.$("enableExtrapBtn").fire("click");
    assert.equal(app.state.minConf, nextLevel, `${level}: Show must step to ${nextLevel}`);
    app.state.minConf = level;
  }

  // Bar chart follows Min confidence (one bar per row when both dedupe toggles are off)
  app.state.cheapestPlanOnly = false;
  app.state.cheapestEffortOnly = false;
  for (const level of ["high", "medium", "low", "speculative"]) {
    app.state.minConf = level;
    app.render();
    const rows = app.getFilteredRows(app.getAllEntriesResolved());
    const html2 = app.$("barChart").innerHTML;
    assert.equal(countOf(html2, /<div class="bar-row/g), rows.length, `${level}: bar count != filtered rows`);
    const shown = new Set([...html2.matchAll(/rel-glyph rel-(\w+)/g)].map((m) => m[1]));
    assert.deepEqual([...shown].sort(), [...new Set(rows.map((r) => r.level))].sort(), `${level}: chart levels`);
  }
});

test("Methodology: sections, collapsed trust-level details, glyph table, plain language, renderMeta counts", () => {
  const dlg = html.match(/<dialog id="methodDialog"[\s\S]*?<\/dialog>/)?.[0] || "";
  assert.ok(dlg, "Missing #methodDialog");
  const headings = [...dlg.matchAll(/class="settings-heading"[^>]*>([^<]+)</g)].map((m) => m[1].trim());
  for (const h of ["Real cost", "Cost metrics", "Reliability"]) assert.ok(headings.includes(h), `Methodology section "${h}" missing (have ${headings})`);
  const sources = dlg.match(/<div class="method-sources"><b>Sources:<\/b>([\s\S]*?)<\/div>/)?.[1] || "";
  for (const name of ["Artificial Analysis", "Real API Pricing", "Priors", "GitHub Copilot", "Ollama Cloud", "Kilo Pass", "OpenRouter", "ARC Prize", "CursorBench"]) assert.ok(sources.includes(`>${name}</a>`), `Sources line must link ${name}`);
  const details = dlg.match(/<details class="method-details"([^>]*)>\s*<summary>How the trust levels are calculated<\/summary>[\s\S]*?<\/details>/);
  assert.ok(details, "Collapsed 'How the trust levels are calculated' section missing");
  assert.ok(!/\bopen\b/.test(details[1]), "Trust-level details must start collapsed");
  for (const href of ["github.com/Fei2411/real-api-pricing", "github.com/adamholter/priors", "openrouter.ai", "arcprize.org"]) assert.ok(dlg.includes(href), `Source link ${href} missing`);
  // Metrics table lists every cost metric
  const metrics = dlg.match(/<table class="method-table method-metrics">[\s\S]*?<\/table>/)?.[0] || "";
  assert.equal(countOf(metrics, /<tr><td>/g), Object.keys(API_OF).length, "Cost metrics table must have one row per cost metric");
  // Level table rows match the app's glyphs and labels, in order
  const app = appWithData();
  const levelsTable = dlg.match(/<table class="method-table method-levels">[\s\S]*?<\/table>/)?.[0] || "";
  const rows = [...levelsTable.matchAll(/<tr><td class="tier-glyph">([^<]+)<\/td><td>([^<]+)<\/td><td>([^<]+)<\/td><td id="relCount-(\w+)">/g)];
  assert.deepEqual(rows.map((r) => r[4]), [...app.LEVELS], "Level table rows / relCount ids");
  for (const [, glyph, label, , level] of rows) {
    assert.equal(glyph, app.LEVEL_GLYPH[level], `Glyph for ${level}`);
    assert.equal(label, app.LEVEL_LABEL[level], `Label for ${level}`);
  }
  const legend = html.match(/<p id="relLegend"[\s\S]*?<\/p>/)?.[0] || "";
  // The legend explains each mark in a full sentence (terse "◐ medium" labels were flagged as a regression twice)
  // "Usually within" figures follow the σ cutoffs: e^(1.2816 σ) − 1 up, 1 − e^(−1.2816 σ) down.
  const up = (s) => `${Math.round((Math.exp(REL.Z80 * s) - 1) * 100)}%`;
  const down = (s) => `−${Math.round((1 - Math.exp(-REL.Z80 * s)) * 100)}%`;
  const within = [`usually within ${up(REL.LEVEL_SIGMA_HIGH.published)}`, `usually within ${up(REL.LEVEL_SIGMA_HIGH.measured)}`, `${down(REL.LEVEL_SIGMA.medium)} to +${up(REL.LEVEL_SIGMA.medium)}`];
  assert.deepEqual(within, ["usually within 26%", "usually within 40%", "−40% to +67%"], "cutoffs moved: update the legend and Methodology figures");
  for (const phrase of ["next to a circle: the plan's subsidy was worked out from a related plan or model", "before a score: the benchmark didn't run this reasoning level", "Usually within 1–3 points", "High confidence:", ...within, "Medium confidence:", "Low confidence:", "2.5× higher or lower", "Speculative:", "Hidden by default"])
    assert.ok(legend.includes(phrase), `Legend lost its description: "${phrase}"`);
  for (const phrase of within) assert.ok(levelsTable.includes(phrase), `Methodology level table lost "${phrase}"`);
  assert.deepEqual([...legend.matchAll(/<span class="tier-glyph">([^<]+)<\/span>/g)].map((m) => m[1]), [...app.LEVELS].map((l) => app.LEVEL_GLYPH[l]), "Legend glyph order");
  for (const l of ["low", "speculative"]) assert.match(rows.find((r) => r[4] === l)[3], /Hidden by default/, `${l} row must say Hidden by default`);
  // Plain language: formulas and σ live only inside the collapsed details
  const outside = dlg.replace(details[0], "");
  for (const jargon of ["σ", "ln(", "e<sup>", "1/σ²", "quota-weight"]) assert.ok(!outside.includes(jargon), `Jargon "${jargon}" outside the collapsed details`);
  assert.ok(outside.includes("What a piece of work actually costs you on a plan"), "Plain-language Real cost text missing");
  assert.ok(outside.includes("50× means a $20 plan covers $1,000 of API usage"), "Subsidy example missing");
  assert.ok(/<code>Real cost<\/code> = API price of the work ÷ plan subsidy/.test(outside), "Real cost formula missing");
  // renderMeta fills the Rows column from stats.reliability.counts
  app.renderMeta();
  for (const l of app.LEVELS) assert.equal(app.$(`relCount-${l}`).textContent, relStats.counts[l].toLocaleString(), `relCount-${l}`);
});

// Minimal CSS reader: top-level and @media rules with their declarations (comments stripped).
const cssRules = (() => {
  const out = [];
  const walk = (text, media) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open === -1) break;
      const head = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (depth && j < text.length) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (head.startsWith("@media")) walk(body, head.replace(/^@media\s*/, ""));
      else if (!head.startsWith("@")) {
        const decls = {};
        for (const d of body.split(";")) {
          const k = d.indexOf(":");
          if (k > 0) decls[d.slice(0, k).trim()] = d.slice(k + 1).trim();
        }
        out.push({ media, selectors: head.split(",").map((s) => s.trim().replace(/\s+/g, " ")), decls });
      }
      i = j;
    }
  };
  walk(cssText.replace(/\/\*[\s\S]*?\*\//g, ""), null);
  return out;
})();
/** Last value of prop for selector inside @media query (null = top level), as the cascade would apply it. */
const cssDecl = (media, selector, prop) => {
  let v;
  for (const r of cssRules) if (r.media === media && r.selectors.includes(selector) && r.decls[prop] != null) v = r.decls[prop];
  return v;
};
const PHONE = "(max-width: 600px)";
const NARROW = "(max-width: 780px)";
const px = (v) => (v == null ? NaN : parseFloat(v));

test("Methodology CSS: wraps instead of overflowing (min-width 0, white-space rules, dialog width)", () => {
  assert.equal(cssDecl(null, "#methodDialog", "width"), "min(1040px, calc(100vw - 28px))");
  assert.equal(cssDecl(null, "#methodDialog .method-body > *", "min-width"), "0");
  assert.equal(cssDecl(null, "#methodDialog .method-levels td:nth-child(3)", "white-space"), "normal");
  assert.equal(cssDecl(null, "#methodDialog .method-metrics td:nth-child(2)", "white-space"), "normal");
  assert.equal(cssDecl(null, ".method-table td:not(:first-child)", "white-space"), "nowrap");
  assert.equal(cssDecl(PHONE, "#methodDialog .method-table td", "white-space"), "normal");
  assert.equal(cssDecl(PHONE, "#methodDialog .method-table th", "white-space"), "normal");
  assert.equal(cssDecl(PHONE, "#methodDialog .method-metrics td:first-child", "white-space"), "normal");
  for (const r of cssRules) {
    if (!r.selectors.some((s) => /method/.test(s))) continue;
    for (const p of ["min-width", "width"]) {
      const v = r.decls[p];
      if (v && /^\d+(\.\d+)?px$/.test(v)) assert.ok(px(v) <= 320, `${r.selectors.join(", ")} { ${p}: ${v} } can overflow a phone`);
    }
  }
});

test("Mobile CSS: full-screen dialogs ≤600px, card rows, tap targets ≤780px, no grid overflow", () => {
  for (const sel of [".dialog", "#methodDialog"]) {
    assert.equal(cssDecl(PHONE, sel, "width"), "100vw", `${sel} width`);
    assert.equal(cssDecl(PHONE, sel, "max-width"), "100vw", `${sel} max-width`);
    assert.equal(cssDecl(PHONE, sel, "height"), "100dvh", `${sel} height`);
    assert.equal(cssDecl(PHONE, sel, "max-height"), "100dvh", `${sel} max-height`);
    assert.equal(cssDecl(PHONE, sel, "margin"), "0", `${sel} margin`);
  }
  assert.equal(cssDecl(PHONE, ".data-table thead", "display"), "none");
  assert.equal(cssDecl(PHONE, ".data-table tbody td[data-label]::before", "content"), 'attr(data-label) " "');
  assert.equal(cssDecl(PHONE, ".toolbar-sort", "display"), "inline-flex", "Sort select shows on phones");
  assert.equal(cssDecl(null, ".toolbar-sort", "display"), "none", "Sort select hidden on wide screens");
  for (const [sel, prop, min] of [
    [".btn", "min-height", 40],
    [".select", "min-height", 36],
    [".search-input", "min-height", 36],
    [".select", "font-size", 16],
    [".search-input", "font-size", 16],
    [".head-check", "min-height", 32], // floor: tightened by design to 32px; WCAG 2.5.8 minimum is 24px
    [".settings-check", "min-height", 32], // floor: tightened by design to 32px; WCAG 2.5.8 minimum is 24px
    [".toolbar-check", "min-height", 32], // floor: tightened by design to 32px; WCAG 2.5.8 minimum is 24px
    ['input[type="checkbox"]', "width", 18],
    ['input[type="range"]', "height", 40],
    ["tr.group-row td", "height", 44],
  ]) assert.ok(px(cssDecl(NARROW, sel, prop)) >= min, `${sel} { ${prop} } at ≤780px is ${cssDecl(NARROW, sel, prop)}, want ≥ ${min}px`);
  // Plan expand button: tap area = box + invisible ::after hit box (negative inset), ≥ 32 × 32.
  {
    const inset = String(cssDecl(NARROW, ".plan-exp-btn::after", "inset") || "0").split(/\s+/).map((v) => -Math.min(0, px(v) || 0));
    const [iv, ih] = [inset[0] || 0, inset[1] ?? inset[0] ?? 0];
    const w = px(cssDecl(NARROW, ".plan-exp-btn", "min-width")) + 2 * ih;
    const h = px(cssDecl(NARROW, ".plan-exp-btn", "min-height")) + 2 * iv;
    assert.ok(w >= 32 && h >= 32, `.plan-exp-btn tap area at ≤780px is ${w}×${h}px, want ≥ 32×32`);
    if (inset.some((v) => v > 0)) assert.equal(cssDecl(NARROW, ".plan-exp-btn", "position"), "relative", ".plan-exp-btn needs position: relative for its hit box");
  }
  assert.equal(cssDecl(NARROW, ".workspace", "grid-template-columns"), "minmax(0, 1fr)");
  assert.equal(cssDecl(NARROW, ".workspace > *", "min-width"), "0");
  let grids = 0;
  for (const r of cssRules) {
    const g = r.decls["grid-template-columns"];
    if (!g || !r.selectors.some((s) => /^\.workspace\b/.test(s))) continue;
    grids++;
    assert.ok(!/(^|[\s(,])1fr/.test(g.replace(/minmax\(0, 1fr\)/g, "")), `${r.selectors.join(", ")} uses a bare 1fr track (${g}); use minmax(0, 1fr)`);
  }
  assert.ok(grids >= 1, "no .workspace grid rule found");
});

test("Marks: † exactly on derived subsidies, no ~ on any cost, Fable wording, phone layout rules, legend hint", () => {
  const app = loadApp("?conf=s", { data: dataset });
  app.state.cheapestPlanOnly = false;
  app.state.cheapestEffortOnly = false;
  app.render();
  const rows = app.getFilteredRows(app.getAllEntriesResolved());
  const chart = app.$("barChart").innerHTML;
  const bars = chart.split('<div class="bar-row').slice(1);
  assert.equal(bars.length, rows.length, "one bar per row");
  const sorted = app.chartBars(rows);
  sorted.forEach((r, i) => {
    assert.equal(/class="sub-derived"[^>]*>†</.test(bars[i]), Boolean(r.subDerived), `${r.id}: † must appear exactly when the subsidy is derived`);
    assert.ok(!/~\$/.test(bars[i]), `${r.id}: costs never carry ~`);
  });
  assert.ok(sorted.some((r) => r.subDerived) && sorted.some((r) => !r.subDerived), "both derived and measured subsidies on view");
  // Table and drawer costs carry no ~ either
  const tableHtml = app.$("rows").innerHTML;
  assert.ok(!/~\$/.test(tableHtml), "table costs never carry ~");
  // Fable use wording
  assert.ok(/<span>With other models<\/span><\/label>/.test(html) && /<span>Fable only<\/span><\/label>/.test(html), "Fable use options");
  assert.ok(/id="fableCap-label">Fable use</.test(html), "Fable use label");
  assert.ok(appJs.includes("Fable-only use: counts Fable's half of the weekly limit; the other half is for other Claude models"), "Fable-only tooltip wording");
  assert.ok(!/Halved: Fable|halved: Fable/.test(appJs), "no 'halved' wording");
  // Phone: credits note leaves the bar rows; source dates move under the source text
  assert.equal(cssDecl(PHONE, ".bar-meta .credits-note", "display"), "none");
  assert.equal(cssDecl(PHONE, ".prov-table .prov-date-inline", "display"), "block");
  assert.equal(cssDecl(null, ".prov-table .prov-date-inline", "display"), "none");
  assert.ok(/class="prov-date-inline"/.test(appJs), "inline date rendered for phones");
  // Legend: one hover hint for all marks
  const legend = html.match(/<p id="relLegend"[\s\S]*?<\/p>/)?.[0] || "";
  assert.ok(/<span class="rel-legend-hint">Hover a model name, or tap ▸ next to a plan, to see where its numbers come from\.<\/span>/.test(legend), "legend hover hint");
  assert.equal((legend.match(/Hover a model name/g) || []).length, 1, "hover hint appears once, not per mark");
});

test("Methodology states the Claude cache correction plainly, and only while it matches the data", () => {
  const dlg = html.match(/<dialog id="methodDialog"[\s\S]*?<\/dialog>/)?.[0] || "";
  for (const jargon of ["φ", "quota-weight cells", "quotaCellCounts", "Claude token mix"]) assert.ok(!dlg.includes(jargon), `Methodology jargon "${jargon}"`);
  const sentence = "No correction is applied until our own quota measurements confirm it";
  const applied = dataset.stats?.reliability?.claudeMixCorrection?.rows?.applied ?? 0;
  if (applied === 0) assert.ok(dlg.includes(sentence), "Methodology must say the Claude cache correction is not applied");
  else assert.ok(!dlg.includes(sentence), `The correction now applies to ${applied} rows: update the Methodology sentence`);
});

test("Claude models are named 'Claude …'; Fable whole-week conversion is worded as a conversion", () => {
  const bare = [...new Set(entries.map((e) => e.modelDisplay).filter((n) => /^(?:Opus|Sonnet|Haiku|Fable)\s+\d/i.test(n || "")))];
  assert.deepEqual(bare, [], "Claude model names without 'Claude'");
  for (const c of Object.values(chains)) for (const l of c.lines || []) assert.ok(!/^Fable only ÷/.test(l), `chain line reads like the Fable-only setting: ${l}`);
  const f51 = entries.filter((e) => e.baseModelId === "claude-fable-5-1" && e.plan === "Claude Max" && e.subsidyReadings);
  for (const e of f51) assert.ok(Math.abs(e.subsidyMultiple - e.subsidyReadings.shared) < 1e-6 && Math.abs(e.subsidyReadings.own * 2 - e.subsidyReadings.shared) < 0.01, `${e.id}: default subsidy must be the whole-week reading`);
});

test("Range mode: a point only when σ ≤ 0.18, whatever the level; page level follows kind, gate and cap", () => {
  const app = appWithData();
  app.state.costView = "range";
  const rows = app.getAllEntriesResolved().filter((r) => r.effectiveCost > 0 && Number.isFinite(r.relLo));
  const wideHigh = rows.filter((r) => r.level === "high" && r.sigma > REL.LEVEL_SIGMA.high);
  assert.ok(wideHigh.length > 0, "no High row with σ > 0.18 to check");
  for (const r of rows) {
    const range = `${app.fmtUsd(r.relLo)}–${app.fmtUsd(r.relHi).replace(/^\$/, "")}`;
    assert.equal(app.realCostText(r), r.sigma > REL.LEVEL_SIGMA.high ? range : app.fmtUsd(r.effectiveCost), `${r.id} σ ${r.sigma} ${r.level}`);
    const rl = r.rel;
    if (app.state.costMode === "task") assert.equal(r.level, REL.worseLevel(REL.levelFromSigma(r.sigma, rl.kind), REL.levelFromScore(r.scorePts), rl.cap, rl.gate), `${r.id} page level`);
  }
});

test("Range mode reserves room beside the bars so the range label never wraps under the bar", () => {
  assert.match(cssDecl(null, ".bar-fill", "width") || "", /var\(--bar-label-room, 100px\)/);
  assert.ok(px(cssDecl(null, ".bar-chart.range-view", "--bar-label-room")) >= 160, "range labels need ≥ 160px beside the bar");
  const app = loadApp("?cost=range", { data: dataset });
  app.render();
  assert.ok(app.$("barChart").classList.contains("range-view"), "chart gets range-view in Range mode");
  app.state.costView = "point";
  app.render();
  assert.ok(!app.$("barChart").classList.contains("range-view"), "no range-view in Point mode");
});

test("?blackout gives a near-black dark theme, stays in the URL, and saves nothing", () => {
  const app = loadApp("?blackout", { data: dataset });
  app.render();
  const root = app.document.documentElement;
  assert.equal(root.getAttribute("data-theme"), "dark");
  assert.ok(root.classList.contains("blackout"));
  assert.equal(root.style.getPropertyValue("--outer-bg"), "#010101");
  assert.equal(app.localStorage.getItem("ai-plan-value-theme"), null, "blackout must not change the saved theme");
  app.state.minScore = 50;
  app.syncUrlFromState();
  assert.match(app.location.search, /(\?|&)blackout(&|$)/);
  for (const v of ["--shell-bg", "--panel-head-top", "--filter-bg", "--zebra", "--title-top"]) {
    const hex = cssDecl(null, 'html.blackout[data-theme="dark"]', v) || "";
    const n = parseInt(hex.slice(1), 16);
    const lum = ((n >> 16) + ((n >> 8) & 255) + (n & 255)) / 3;
    assert.ok(/^#[0-9a-f]{6}$/i.test(hex) && lum < 32, `${v} is near-black (${hex})`);
  }
  const plain = loadApp("", { data: dataset });
  plain.render();
  assert.ok(!plain.document.documentElement.classList.contains("blackout"));
});

test("?ultrablackout is pure black and white with gradients and shadows removed", () => {
  const app = loadApp("?ultrablackout", { data: dataset });
  app.render();
  const root = app.document.documentElement;
  assert.equal(root.getAttribute("data-theme"), "dark");
  assert.ok(root.classList.contains("ultrablackout"));
  assert.equal(root.style.getPropertyValue("--outer-bg"), "#000000");
  app.syncUrlFromState();
  assert.match(app.location.search, /(\?|&)ultrablackout(&|$)/);
  const sel = 'html.ultrablackout[data-theme="dark"] *';
  assert.match(cssDecl(null, sel, "background-image") || "", /^none/);
  assert.match(cssDecl(null, sel, "box-shadow") || "", /^none/);
  for (const v of ["--shell-bg", "--panel-head-top", "--btn-top", "--zebra", "--fg", "--muted", "--link"]) {
    const hex = (cssDecl(null, 'html.ultrablackout[data-theme="dark"]', v) || "").toLowerCase();
    assert.ok(["#000", "#fff", "transparent"].includes(hex), `${v} is pure black or white (${hex})`);
  }
});

test("Source-disagreement lines are never shown on the site", () => {
  const app = appWithData();
  app.render();
  const fake = { ...app.getAllEntriesResolved()[0] };
  const chainId = Object.keys(chains)[0];
  const saved = chains[chainId].lines;
  app.state.dataset.stats.chains[chainId].lines = ["2 accounts, 26 pp, 2026-09-11", "inconsistent ×1.63 (A / B, Plus vs Pro)", "disagrees with Priors 12.0×"];
  fake.rel = { ...fake.rel, chain: chainId };
  const text = app.subsidySources(fake).join(" | ");
  app.state.dataset.stats.chains[chainId].lines = saved;
  assert.ok(!/inconsistent|disagrees/i.test(text), text);
  assert.match(text, /2 accounts/);
});

const KIT_READMES = ["kits/README.md", "kits/codex/README.md", "kits/api-plan/README.md", "kits/harness/README.md", "kits/claude-code/README.md"];

const PROMPT_INTRO = "Or paste one of these into an AI coding tool.";

/** The ```text block after the first line starting with `label` past `from`, fences included, byte for byte. */
function promptBlock(md, rel, label, from = 0) {
  const at = md.indexOf(`\n${label}`, from);
  assert.ok(at >= 0, `${rel}: no "${label}" copy-this-prompt block`);
  const open = md.indexOf("```text\n", at);
  assert.ok(open > at, `${rel}: no \`\`\`text fence after "${label}"`);
  assert.ok(md[open - 1] === "\n", `${rel}: the prompt fence is indented or not at a line start`);
  const close = md.indexOf("\n```\n", open + 8);
  assert.ok(close > open, `${rel}: prompt block not closed`);
  return { text: md.slice(open, close + 5), end: close + 5 };
}

/** A README's two prompt blocks: Standard, then Full, right after PROMPT_INTRO. */
function promptBlocks(md, rel) {
  const at = md.indexOf(PROMPT_INTRO);
  assert.ok(at >= 0, `${rel}: no copy-this-prompt blocks`);
  const std = promptBlock(md, rel, "Standard (", at);
  const full = promptBlock(md, rel, "Full (", std.end);
  assert.ok(!md.slice(full.end).includes("```text\nMeasure my AI subscription"), `${rel}: more than two prompt blocks`);
  return { std: std.text, full: full.text };
}

test("Every kit README carries the two canonical copy-this-prompt blocks, Standard and Full, byte-identical, differing only in step 5", () => {
  const blocks = Object.fromEntries(KIT_READMES.map((rel) => [rel, promptBlocks(fs.readFileSync(path.join(ROOT, rel), "utf8"), rel)]));
  const { std: ref, full: refFull } = blocks["kits/README.md"];
  for (const [rel, b] of Object.entries(blocks)) {
    assert.equal(b.std, ref, `${rel}: the Standard prompt block differs from kits/README.md's`);
    assert.equal(b.full, refFull, `${rel}: the Full prompt block differs from kits/README.md's`);
  }
  for (const rel of KIT_READMES) assert.equal(fs.readFileSync(path.join(ROOT, rel), "utf8").split(PROMPT_INTRO).length, 2, `${rel}: more than one prompt intro`);
  const a = ref.split("\n");
  const b = refFull.split("\n");
  assert.equal(a.length, b.length);
  const differ = a.map((l, i) => (l === b[i] ? null : l.split(".")[0])).filter((x) => x != null);
  assert.deepEqual(differ, ["5"], "the Standard and Full blocks differ in step 5 only");
  assert.match(a.find((l) => l.startsWith("5. ")), /standard measurement as the kit page's "Standard:" line/);
  assert.match(b.find((l) => l.startsWith("5. ")), /full measurement as the kit page's "Full:" line/);
  // the measured-plan branch launches the level's own start command
  assert.match(b.find((l) => l.startsWith("5. ")), /launch it with the kit page's `start` command for Full, tell me the end time/);
  // every kit page documents start and status, and keeps the hand-off only as the fallback
  for (const rel of KIT_READMES.slice(1)) {
    const md = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const where = md.slice(md.search(/^#{2,3} Where to run$/m), md.search(/^#{2,3} Where to run$/m) + 4000).split(/\n#{2,3} /)[0];
    assert.match(where, /`start`/, `${rel}: Where to run does not name start`);
    assert.match(where, /`status --latest`/, `${rel}: Where to run does not name status --latest`);
    assert.match(where, /tmux/, `${rel}: Where to run does not say how start detaches`);
    assert.ok(!/must not run `smoke` or `run`: it gives you the commands/.test(md), `${rel}: the old hand-off is back`);
    assert.match(md, /scripts\/[\w-]+\.mjs start\b/, `${rel}: no start command`);
    assert.match(md, /scripts\/[\w-]+\.mjs status --latest/, `${rel}: no status command`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, "kits/README.md"), "utf8"), new RegExp(`${PROMPT_INTRO.replace(".", "\\.")}\n\nStandard: one run, at most 5% of a month's usage\\. Full: two runs, at most 10%\\. Your plan's own limit is in the table below\\.`), "kits/README.md: no one-line choice above the blocks");
  const steps = ref.split("\n").filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(steps.map((l) => l.split(".")[0]), ["1", "2", "3", "4", "5", "6", "7"], "steps 1–7, numbered in order");
  for (const want of [
    "kits/README.md, pick the kit for my plan from its table",
    "also read kits/harness/README.md",
    "Do not edit the kit's files.",
    "Ask me which subscription you yourself run on",
    "\"Where to run\"",
    "If you run on the plan being measured",
    "give me each command that uses quota to run in a separate terminal",
    "If you run on another subscription, run every kit command yourself.",
    "run only the setup check, the smoke check and `start`",
    "If that section or `start` rules you out",
    "On another subscription, run it and watch it",
    "launch it with the kit page's `start` command for Standard, tell me the end time it prints and that I must not use the tool or the plan until then",
    "end with \"You'll get a desktop notification when it's done.\", and stop: send no further messages and do not check on it.",
    "When I later ask for the result, run `status --latest` and show me the result files and how to send them.",
    "a few cents of quota",
    "only a kit with a typed-in meter asks for meter readings",
    "`tool`",
    "`sandbox`",
    "`turn-calls`",
    "what it says to install or change",
    "run nothing else until the smoke check passes",
    "A skipped `meter-moved` on a whole-% meter is not a failure",
    "If kits/status.json lists my plan as untested, show me the result and the issue link",
    "\"Standard:\" line",
    "reset-time check",
    "If the kit page has a `misses` command, also run it; if it prints a link, show it to me.",
    "7. If the kit page has a billing check for my tool's provider, ask whether I have an API key for that provider (and an admin key if the page asks for one) and will spend about $1 of API credit; if yes, run it and show me its link, also when it fails.",
    "Run the kit page's required setup check, then the smoke check",
    "Never print, log or store my keys.",
  ]) assert.ok(ref.includes(want), `prompt block lacks: ${want}`);
  assert.ok(!/a little longer/.test(ref), "prompt block says \"a little longer\" without saying than what");
  // step 5 works on a page that gives no time ("Time unknown until the first real run")
  assert.ok(!ref.includes("the page gives the times"), "step 5 still says every page gives the times");
  assert.ok(ref.includes("It can take hours; if the page gives no time, plan for several hours."), "step 5 has no rule for a page without a time");
  // the model rule: Most needed's model when the kit lists it, else the kit's default
  assert.ok(ref.includes("If my model is \"default\", use the model kits/NEEDED.md names for my plan when the kit page lists it, else the kit's default model."), "prompt block has no model rule");
  const idx = fs.readFileSync(path.join(ROOT, "kits/README.md"), "utf8");
  assert.match(idx, /\[Most needed\]\(NEEDED\.md\): .* Measure that model if your kit's page lists it; otherwise measure the kit's default model\./);
  assert.match(fs.readFileSync(path.join(ROOT, "kits/NEEDED.md"), "utf8"), /measure the model in \*\*Measure first\*\* if the kit's page lists it \(otherwise the kit's default model\)/);
});

test("Kit pages: Claude Code, API plan and Antigravity give the newcomer's missing commands, values and failures", () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  // Claude Code
  const cc = read("kits/claude-code/README.md");
  const where = cc.slice(cc.indexOf("### Where to run"), cc.indexOf("### Set up"));
  assert.match(where, /`probe` runs with `CLAUDE_CODE_ENTRYPOINT` set/);
  assert.match(where, /`probe --oauth` reads both bars from `api\.anthropic\.com\/api\/oauth\/usage`: no model call, no quota\./);
  assert.match(where, /`probe --ping` sends one one-word prompt to `claude-haiku-5-5` through `claude -p`: it uses a little quota\./);
  assert.match(cc, /Before the weekly run, read the 7d reset time `probe --oauth` prints and start with at least a day left before it\./);
  assert.match(cc, /On a plan with a 5h bar, a weekly run pauses when the 5h bar reaches 85%/);
  assert.match(cc, /^Standard: .*at most 10% of the weekly bar, up to 12% when every arm runs on to its next tick\.$/m);
  assert.match(cc, /^Full: .*Ultra has no 5h bar: on Ultra run Standard only\.$/m);
  for (const l of cc.split("\n").filter((x) => /quota-probe\.mjs (run --model|record-holdout)/.test(x))) assert.match(l, /--submitter <your GitHub login>/, l);
  assert.match(cc, /\| `Claude Ultra has no 5h bar` \| run `--bar 7d` \|/);
  // API plan
  const api = read("kits/api-plan/README.md");
  const smokeCmd = 'api-plan.mjs smoke --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"';
  assert.ok(api.includes(smokeCmd) && read("kits/README.md").includes(smokeCmd), "smoke commands lack --plan");
  assert.ok(!/at each `used:` prompt/.test(api) && api.includes("at each `% used:` prompt (two); an automatic meter asks for none."));
  assert.match(api, /`Setup failed at key`/);
  assert.match(api, /`\(peak\)` is the site's value for calls in GLM's peak hours, `\(mixed\)` the value between peak and off-peak\. Pick `\(peak\)` when the whole run falls in peak hours, else `\(mixed\)`\./);
  assert.match(api, /Add up to 5 h to the estimate's time per pause when a 5-hour or session window fills\./);
  assert.match(api, /^\| `--provider` \| Plans \| Key variable \| Default `--model` \|/m);
  // Antigravity
  const agy = read("kits/harness/antigravity.md");
  assert.ok(agy.includes("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0") && agy.includes("| sudo tee /etc/sysctl.d/60-userns.conf"), "no user-namespace commands");
  assert.match(agy, /asks Google's usage service: no model call, no quota/);
  assert.match(agy, /Start with at least a day left before the weekly reset `check` prints/);
  assert.ok(!agy.includes("refreshed every 5 hours up to it"));
  assert.match(agy, /Time unknown until the first real run\./);
});

test("kits/README.md: every kit row states what Standard uses at most, in the column the stop line points to", () => {
  const md = fs.readFileSync(path.join(ROOT, "kits/README.md"), "utf8");
  assert.match(md, /^Every kit stops at ±10% precision over whole task \[cycles\]\(#glossary\), or at the cap in the table\.$/m);
  const lines = md.split("\n");
  const at = lines.findIndex((l) => l.startsWith("| Plans | Tool |"));
  const head = lines[at].split("|").slice(1, -1).map((c) => c.trim());
  const col = head.indexOf("Standard uses, at most");
  assert.ok(col >= 0, "no Standard uses, at most column");
  const rows = [];
  for (let i = at + 2; lines[i]?.startsWith("|"); i++) rows.push(lines[i].split("|").slice(1, -1).map((c) => c.trim()));
  assert.ok(rows.length >= 10);
  for (const r of rows) assert.match(r[col], /^(10|4|2\.5)% of the |^weekly window 10%; monthly window 4% \(whole-%\) or 2\.5% \(decimal\)$/, r[0]);
  assert.match(md, /On a whole-% monthly meter the kits stop at 4% of the limit; on a monthly meter that shows decimals, at 2\.5%\./);
});

test("Every kit README defines its standard and full measurements, the files each sends, and its Where to run rule", () => {
  for (const rel of KIT_READMES.slice(1)) {
    const md = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!/^Full measurement: /m.test(md), `${rel}: the old "Full measurement:" line is back`);
    for (const level of ["Standard", "Full"]) {
      const lines = md.split("\n").filter((l) => l.startsWith(`${level}: `));
      assert.equal(lines.length, 1, `${rel}: ${lines.length} "${level}:" lines`);
      assert.match(lines[0], /at most [\d.]+% of|twice that/, `${rel}: the ${level} line gives no quota share`);
    }
    const send = md.slice(md.search(/^## (Send your result|Submit)$/m));
    assert.match(send, /Standard: .*\n?.*Full: /, `${rel}: the send section does not say which files each level sends`);
    assert.match(md, /^#{2,3} Where to run$/m, `${rel}: no Where to run section`);
    assert.ok(!/A plain terminal, not one inside/.test(md), `${rel}: the old plain-terminal requirement is back`);
    assert.ok(!/One set is required/.test(md), `${rel}: "One set is required" reads as if token weights were required`);
    assert.match(md, /\]\(\.\.\/README\.md#glossary\)/, `${rel}: no link to the glossary`);
  }
  const cx = fs.readFileSync(path.join(ROOT, "kits/codex/README.md"), "utf8");
  assert.match(cx, /^Standard: run A /m);
  assert.match(cx, /^Full: run A, then run B, then `compare --latest`/m);
  assert.match(cx, /weekly reset … · in …/, "codex: no reset-time step");
  assert.match(cx, /100 or more turns with follow-up calls/, "codex: no misses sample minimum");
  assert.match(cx, /smoke checks included/, "codex: misses does not say smoke sessions are left out");
});

test("Kit pages with a misses command document it in a Cache misses section; kits/README.md names the any-tool command", () => {
  for (const [rel, cmd] of [
    ["kits/codex/README.md", "node kits/codex/scripts/codex-quota.mjs misses"],
    ["kits/claude-code/README.md", "node kits/claude-code/scripts/quota-probe.mjs misses"],
    ["kits/harness/README.md", "node kits/harness/scripts/harness-quota.mjs misses --harness kimi"],
    ["kits/README.md", "node kits/misses.mjs --tool all"],
  ]) {
    const md = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const at = md.search(/^## Cache misses$/m);
    assert.ok(at >= 0, `${rel}: no Cache misses section`);
    const sec = md.slice(at).split(/\n## /)[0];
    assert.ok(sec.includes(cmd), `${rel}: the Cache misses section does not give ${cmd}`);
    assert.match(sec, /no quota/, `${rel}: the Cache misses section does not say it uses no quota`);
    assert.match(sec, /`low sample`/, `${rel}: the Cache misses section does not give the low-sample rule`);
    assert.match(sec, /no prompts, paths/, `${rel}: the Cache misses section does not say what the report leaves out`);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, "kits/README.md"), "utf8").includes("Any tool: `node kits/misses.mjs --tool all` (no quota)"), "kits/README.md: no any-tool line");
  const form = fs.readFileSync(path.join(ROOT, ".github/ISSUE_TEMPLATE/cache-miss-share.yml"), "utf8");
  for (const id of ["tool", "plan", "share", "report"]) assert.match(form, new RegExp(`\\n    id: ${id}\\n`), `cache-miss-share.yml: no ${id} field`);
});

test("Kit pages document their billing check: command, keys, cost, cap, method, delay and failures; the form and the Billing assumptions table exist", () => {
  for (const [rel, cmd, keys] of [
    ["kits/README.md", "node kits/billing-check.mjs --vendor deepseek", ["DEEPSEEK_API_KEY", "ANTHROPIC_ADMIN_KEY"]],
    ["kits/codex/README.md", "node kits/codex/scripts/codex-quota.mjs billing-check", ["OPENAI_API_KEY", "OPENAI_ADMIN_KEY"]],
    ["kits/claude-code/README.md", "node kits/claude-code/scripts/quota-probe.mjs billing-check", ["ANTHROPIC_API_KEY", "ANTHROPIC_ADMIN_KEY"]],
    ["kits/api-plan/README.md", "node kits/api-plan/scripts/api-plan.mjs billing-check --vendor deepseek", ["DEEPSEEK_API_KEY", "MOONSHOT_API_KEY", "STEPFUN_API_KEY", "XAI_API_KEY"]],
    ["kits/harness/README.md", "node kits/harness/scripts/harness-quota.mjs billing-check --harness gemini", ["GEMINI_API_KEY", "DASHSCOPE_API_KEY"]],
  ]) {
    const md = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const at = md.search(/^## Billing check/m);
    assert.ok(at >= 0, `${rel}: no Billing check section`);
    const sec = md.slice(at).split(/\n## /)[0];
    assert.ok(sec.includes(cmd), `${rel}: no ${cmd}`);
    for (const k of keys) assert.ok(sec.includes(k), `${rel}: no ${k}`);
    assert.match(sec, /\$0\.50|about \$1/, `${rel}: no cost`);
    assert.match(sec, /--max-usd/, `${rel}: no cap`);
    assert.match(sec, /[Mm]ethod/, `${rel}: no method`);
    assert.match(sec, /minutes?|min\b|whole UTC days|undocumented/, `${rel}: no delay`);
    assert.match(sec, /\| Message \| Do \|/, `${rel}: no failure table`);
    assert.match(sec, /\| Status \|$|^Billing check status: /m, `${rel}: no billing check status`);
    if (rel !== "kits/codex/README.md") {
      for (const msg of ["`rejected model <id>`", "`rejected the key in <KEY>`", "`no credit on the key`", "`could not reach <host>`", "`rate-limited the key … twice`", "`send the report`"]) assert.ok(sec.includes(`| ${msg} |`), `${rel}: no ${msg} row`);
      assert.ok(sec.includes("Open the link it prints and press Create, also when it fails."), `${rel}: no link on failure`);
    }
  }
  const form = fs.readFileSync(path.join(ROOT, ".github/ISSUE_TEMPLATE/billing-check.yml"), "utf8");
  for (const id of ["vendor", "tool", "method", "result", "verdict", "reason", "report"]) assert.match(form, new RegExp(`\\n    id: ${id}\\n`), `billing-check.yml: no ${id} field`);
  assert.match(form, /id: result\n    attributes:\n      label: Result\n      options:\n        - ran\n        - fails\n/, "billing-check.yml: result options");
  const rel = fs.readFileSync(path.join(ROOT, "docs/RELIABILITY.md"), "utf8");
  const ba = rel.slice(rel.indexOf("\n## Billing assumptions\n")).split(/\n## /)[1];
  assert.ok(ba, "RELIABILITY.md: no Billing assumptions section");
  for (const v of ["OpenAI", "Anthropic", "Google Gemini API", "Moonshot / Kimi", "Z.ai / GLM", "DeepSeek", "MiniMax", "Alibaba / Qwen", "xAI", "Mistral", "Xiaomi MiMo", "StepFun"]) {
    const row = ba.split("\n").find((l) => l.startsWith(`| ${v} |`));
    assert.ok(row, `Billing assumptions: no ${v} row`);
    assert.match(row, /\| (untested|tested \d{4}-\d{2}-\d{2}: [^|]+) \| `[^`]*billing-check/, `${v}: no test status or command`);
  }
});

test("kits/README.md has a glossary with every listed term, in full sentences", () => {
  const md = fs.readFileSync(path.join(ROOT, "kits/README.md"), "utf8");
  const at = md.indexOf("\n## Glossary\n");
  assert.ok(at > 0, "no ## Glossary section");
  const g = md.slice(at);
  for (const term of ["Percentage point (pp)", "Arm", "Cycle", "Tick", "Whole-% meter", "Holdout", "Within-turn miss", "`low_precision`"]) {
    const line = g.split("\n").find((l) => l.startsWith(`**${term}.**`));
    assert.ok(line, `glossary lacks ${term}`);
    const body = line.slice(term.length + 6).trim();
    assert.match(body, /^[A-Z`].*\.$/, `${term}: not a full sentence`);
    assert.ok(body.split(/\.\s/).length >= 1 && body.length > 40, `${term}: too short`);
  }
  for (const rel of KIT_READMES) assert.ok(!/\breplayed\b/.test(fs.readFileSync(path.join(ROOT, rel), "utf8")), `${rel}: "replayed" is not in the glossary`);
});

test("No committed file contains merge conflict markers", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => /\.(md|mjs|js|json|yml|html|css)$/.test(f));
  const bad = files.filter((f) => /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(ROOT, f), "utf8")));
  assert.deepEqual(bad, [], `conflict markers in ${bad.join(", ")}`);
});

test("Chart model names are never cut off with an ellipsis", () => {
  for (const r of cssRules) {
    if (!r.selectors.some((x) => /^\.bar-model$/.test(x))) continue;
    assert.notEqual(r.decls["text-overflow"], "ellipsis", `.bar-model${r.media ? ` in ${r.media}` : ""} must not truncate`);
    assert.notEqual(r.decls["white-space"], "nowrap", `.bar-model${r.media ? ` in ${r.media}` : ""} must wrap`);
  }
});

test("Plan drawer sources: a table with plain-language sources and a date column", () => {
  const app = loadApp("", { data: dataset });
  // Shorthand → plain words
  for (const [raw, want] of [
    ["Priors medium, 2026-11-09", "Priors dataset (medium), 2026-11-09"],
    ["1 screenshot, 19 pp, 2026-10-03", "one user's screenshot, 19% of the limit, 2026-10-03"],
    ["= GPT-6.1 Sol (same pool, rate card)", "Assumed to use the same quota as GPT-6.1 Sol, priced by OpenAI's rate card. Not measured for this model on this plan."],
    ["= Gemini 4 Neon (same pool)", "Assumed to use the same quota as Gemini 4 Neon at API prices. Not measured for this model on this plan."],
    ["= Gemini 3.8 Flash (assumed equal)", "Assumed the same as Gemini 3.8 Flash. Not measured for this model on this plan."],
    ["GPT 5.6 Luna Plus × 2 (ruled plan ratio)", "Assumed to be 2 × GPT 5.6 Luna Plus, by Fei2411's plan ratio. Not measured on this plan."],
    ["Grok 4.6 Cursor Ultra × 0.889 (official plan ratio)", "Assumed to be 0.889 × Grok 4.6 Cursor Ultra, by the official plan ratio Fei2411 cites. Not measured on this plan."],
    ["GPT-6 Luna Plus × 2 (Priors plan ratio)", "Assumed to be 2 × GPT-6 Luna Plus, the fixed ratio Priors lists between the two plans. Not measured on this plan."],
    ["Gemini 4 Carbon Devin Max × 1.675 (shared $ pool)", "Assumed to be 1.675 × Gemini 4 Carbon Devin Max, from one shared dollar pool. Not measured for this model on this plan."],
    ["Kimi K3 (v2) × 0.667 (token pool)", "Assumed to be 0.667 × Kimi K3 (v2), from one shared token pool. Not measured for this model on this plan."],
    ["Opus 5.5 Max ÷ 2.51 (Fable/Opus, Pro + Ultra)", "Assumed to be Opus 5.5 Max ÷ 2.51: Fable used the limit 2.51× as fast as Opus on Pro and Ultra, assumed the same here. Not measured for this model on this plan."],
    ["Kimi K3.1 Pro measurement (price ratio)", "Measured with Kimi K3.1 Pro, assumed to hold for this model at API prices. Not measured for this model."],
    ["derived (official plan ratio)", "Assumed from a sibling plan by the official plan ratio Fei2411 cites. Not measured on this plan."],
    ["Twice the ChatGPT Plus measurement, from the Plus-to-Pro ratio in Fei2411 and Priors. Not measured on this plan.", "Twice the ChatGPT Plus measurement, from the Plus-to-Pro ratio in Fei2411 and Priors. Not measured on this plan."],
    ["gateway panel, 2026-10-06", "third-party gateway's usage panel, 2026-10-06"],
    ["Priors, tweet, large sample, 2026-11-11", "Priors dataset, a tweet, large sample, 2026-11-11"],
    ["1 account, 19.633 pp, 2026-09-27", "1 account, 20% of the limit, 2026-09-27"],
    ["Fable-only reading ÷ 0.5 (converted to whole week)", "source assumed Fable alone (half the week); doubled to count the whole week"],
    ["pooled 17.1× Fei + 20.8× Priors", "average of Fei (17.1×) and Priors (20.8×)"],
    ["Opus 5.5 tokens × 2 (price ratio)", "Assumed to use the same quota as Opus 5.5 at API prices: 2× the tokens, at 1/2 the price each. Not measured for this model on this plan."],
    ["GPT-6 Astra Pro 10x: GPT 5.6 Sol tokens × 0.295 (price ratio)", "GPT-6 Astra Pro 10x: Assumed to use the same quota as GPT 5.6 Sol at API prices: 0.295× the tokens, at 3.39× the price each. Not measured for this model on this plan."],
  ]) assert.equal(app.plainSource(raw), want);
  // Rendered table for a plan with a chain and bundled credits
  const plan = "ChatGPT Pro 20x";
  const planEntries = app.getAllEntriesResolved().filter((e) => e.plan === plan);
  assert.ok(planEntries.length > 0, `no ${plan} rows`);
  const models = [...new Set(planEntries.map((e) => String(e.modelDisplay).replace(/\s*\(.*\)$/, "")))].map((baseName) => ({ baseName }));
  const html = app.renderProvenance(planEntries, models);
  assert.ok(/<details class="prov-details"[^>]*><summary>[^<]+<\/summary><table class="prov-table"/.test(html), "sources must render as a table, collapsed by default");
  assert.ok(!/<details class="prov-details"[^>]* open/.test(html), "sources collapsed by default");
  // Open state survives re-renders (theme switch, filter changes)
  app.state.openSources.add(plan);
  assert.ok(/<details class="prov-details"[^>]* open>/.test(app.renderProvenance(planEntries, models)), "an opened sources table stays open after re-render");
  app.state.openSources.delete(plan);
  // Hover lights every cell, including zebra cells and the sticky model column
  assert.equal(cssDecl(null, ".prov-table tbody tr:hover > td", "background-color"), "var(--row-hover)");
  assert.equal(cssDecl(null, ".plan-matrix tbody tr:hover > td", "background-color"), "var(--row-hover)");
  assert.deepEqual([...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]).slice(0, 4), ["Model", "Subsidy", "Source", "Data date"]);
  assert.ok(/class="prov-date">\d{4}-\d{2}-\d{2}</.test(html), "dates must sit in their own column");
  const visible = html.replace(/ title="[^"]*"/g, ""); // the page's own wording stays on hover only
  assert.ok(!/Priors medium|\bpp\b|\| \$/.test(visible), "shorthand or raw source cells leaked into the drawer");
  assert.ok(/Bundled extras, not counted in the subsidy/.test(html) && /developers\.openai\.com/.test(html), "bundled credits row with its source host");
  // Phone: the Checked column hides, but the bundled-extras sub-header (a <th colspan> in tbody) must not
  assert.equal(cssDecl("(max-width: 600px)", ".prov-table thead th:last-child", "display"), "none");
  assert.ok(!cssRules.some((r) => r.media === "(max-width: 600px)" && r.selectors.includes(".prov-table th:last-child")), "phone rule must not hide every last <th> (it hid the bundled sub-header)");
});

test("Two-option settings are radio pairs over the hidden select; segmented buttons on phones", () => {
  for (const [id, values] of [["costView", ["point", "range"]], ["fableCap", ["shared", "own"]]]) {
    const group = html.match(new RegExp(`<span class="radio-pair"[^>]*data-for="${id}">[\\s\\S]*?</span>\\s*\\n\\s*</div>`))?.[0] || "";
    assert.deepEqual([...group.matchAll(/type="radio" name="([\w-]+)" value="(\w+)"/g)].map((m) => m[2]), values, `${id}: radio values`);
    assert.ok(new RegExp(`<select id="${id}" class="pair-source"`).test(html), `${id}: hidden select stays for URLs and reset`);
    assert.ok(new RegExp(`aria-labelledby="${id}-label"`).test(group) && /role="radiogroup"/.test(group), `${id}: labelled radiogroup`);
  }
  assert.equal(cssDecl(null, ".pair-source", "display"), "none");
  const PHONE = "(max-width: 600px)";
  assert.ok(px(cssDecl(PHONE, ".radio-opt", "min-height")) >= 36, "phone segments ≥ 36px tall");
  assert.ok(/inset/.test(cssDecl(PHONE, ".radio-opt:has(input:checked)", "box-shadow") || ""), "checked segment looks pressed");
  assert.equal(cssDecl(PHONE, ".radio-opt input[type=\"radio\"]", "opacity"), "0", "radio dots hidden on phones");
  // Behaviour: render() checks the radio that matches the select; clicking a radio drives the select's handler
  const body = fnBody("syncRadioPairs");
  assert.ok(/input\.checked = input\.value === sel\.value/.test(body), "syncRadioPairs must mirror the select");
  assert.ok(/syncRadioPairs\(\);[\s\S]{0,160}syncUrlFromState\(\);/.test(appJs), "render() must sync the radio pairs");
  assert.ok(/sel\.value = e\.target\.value;\s*\n\s*sel\.dispatchEvent\(new Event\("change"\)\)/.test(appJs), "a radio change must drive the select's change handler");
});

test("Settings help tips explain Cost metric, Min confidence, Cost and Fable use; yearly billing is a tick box", () => {
  const tips = [...html.matchAll(/<button class="help-tip" type="button" aria-label="What this means" title="([^"]+)">\?<\/button><span class="help-pop" hidden>([^<]+)<\/span>/g)];
  assert.ok(tips.length >= 4, `only ${tips.length} help tips`);
  for (const [, title, pop] of tips) assert.equal(title, pop, "hover text and tap text must match");
  const byLabel = (label) => new RegExp(`${label}</(?:label|span)><button class="help-tip"`).test(html);
  for (const label of ["Cost metric", "Min confidence", "Cost", "Fable use"]) assert.ok(byLabel(label), `${label} needs a help tip`);
  assert.ok(tips.some(([, t]) => /other half goes unused/.test(t)), "Fable use tip must explain the half-week cap");
  assert.ok(tips.some(([, t]) => /80% chance/.test(t)), "Cost tip must explain Range");
  // Behaviour: tapping a tip toggles its text; the yearly tick box drives billing and follows state
  const app = loadApp("", { data: dataset });
  assert.ok(/pop\.hidden = !pop\.hidden/.test(appJs), "a tap must toggle the inline help text");
  app.$("billingYearly").checked = true;
  app.$("billingYearly").fire("change");
  assert.equal(app.state.billing, "yearly", "ticking the box switches to yearly billing");
  const app2 = loadApp("?billing=yearly", { data: dataset });
  app2.render();
  assert.equal(app2.$("billingYearly").checked, true, "?billing=yearly ticks the box");
});

test("Phone table: every cell carries its column's data-label; Sort select and Show 50 more page the rows", () => {
  for (const group of [false, true]) {
    const app = appWithData("", { phone: true });
    app.state.groupByPlan = group;
    app.render();
    if (group) {
      const first = app.$("rows").innerHTML.match(/data-group="([^"]+)"/)[1];
      app.state.expandedTableGroups.add(first.replace(/&amp;/g, "&"));
      app.render();
      assert.ok(/class="grouped-item/.test(app.$("rows").innerHTML), "expanded group rows missing");
    }
    const cols = [...app.$("tableHead").innerHTML.matchAll(/<th data-sort="([^"]+)" class="[^"]*">([^<]*)<\/th>/g)].map((m) => ({ key: m[1], label: m[2] }));
    assert.ok(cols.length >= 9, `Too few columns: ${cols.length}`);
    for (const tr of app.$("rows").innerHTML.split("</tr>").filter((t) => /<td/.test(t))) {
      const tds = [...tr.matchAll(/<td\b([^>]*)>/g)].map((m) => m[1]);
      const labelled = tds.filter((a) => /data-label="/.test(a)).map((a) => a.match(/data-label="([^"]*)"/)[1]);
      for (const a of tds) assert.ok(/data-label="/.test(a) || /class="card-sub"/.test(a), `cell without data-label: <td${a}>`);
      assert.deepEqual(labelled, cols.map((c) => c.label), `row cells must follow the columns in order (group=${group})`);
    }
    // Sort select mirrors the columns
    const opts = [...app.$("tableSort").innerHTML.matchAll(/<option value="([^"]+)">([^<]*)<\/option>/g)].map((m) => m[1]);
    assert.deepEqual(opts, cols.map((c) => c.key), "Sort options must equal the columns");
    assert.equal(app.$("tableSort").value, app.state.sortKey);
  }
  const app = appWithData("", { phone: true });
  app.$("tableSort").value = "score";
  app.$("tableSort").fire("change");
  assert.equal(app.state.sortKey, "score");
  assert.equal(app.state.sortDir, "desc", "score sorts high → low");
  assert.equal(app.$("tableSortDir").textContent, "▼");
  app.$("tableSortDir").fire("click");
  assert.equal(app.state.sortDir, "asc");
  app.$("tableSort").value = "fee";
  app.$("tableSort").fire("change");
  assert.equal(app.state.sortDir, "asc", "fee sorts low → high");
  // Show 50 more
  const total = app.getFilteredRows(app.getAllEntriesResolved()).length;
  assert.ok(total > 2 * app.TABLE_PAGE, `need > ${2 * app.TABLE_PAGE} rows, got ${total}`);
  const shown = () => countOf(app.$("rows").innerHTML, /<tr[\s>]/g);
  assert.equal(shown(), 50);
  assert.equal(app.$("tableMore").hidden, false);
  assert.equal(app.$("tableMoreCount").textContent, `50 / ${total.toLocaleString()}`);
  app.$("tableMoreBtn").fire("click");
  assert.equal(shown(), 100);
  assert.equal(app.$("tableMoreCount").textContent, `100 / ${total.toLocaleString()}`);
  app.$("tableSort").value = "subsidy";
  app.$("tableSort").fire("change");
  assert.equal(shown(), 50, "changing the sort returns to the first page");
  const desk = appWithData();
  assert.equal(countOf(desk.$("rows").innerHTML, /<tr[\s>]/g), total, "wide screens render every row");
  assert.equal(desk.$("tableMore").hidden, true);
});

test("Hours/mo: column only in T3 turn mode; = fee ÷ real $/turn × share × min/turn ÷ 60", () => {
  const app = appWithData();
  for (const m of Object.keys(API_OF)) {
    app.state.costMode = m;
    app.render();
    assert.equal(app.$("tableHead").innerHTML.includes(">Hours/mo</th>"), m === "turn", `${m}: Hours/mo column`);
  }
  app.state.costMode = "turn";
  let n = 0;
  for (const r of app.getAllEntriesResolved()) {
    const min = r.t3Turn?.minutesPerTurn;
    if (!(min > 0) || r.isApi) {
      assert.equal(r.hoursPerMonth, null, `${r.id}: Hours/mo without minutes per turn`);
      continue;
    }
    if (r.unmetered) {
      assert.equal(r.hoursPerMonth, Infinity);
      continue;
    }
    n++;
    const turns = (r.priceUsd / r.effectiveCost) * (r.capShare ?? 1);
    assert.ok(near(r.tasksPerMonth, turns), `${r.id}: turns/mo ${r.tasksPerMonth} != ${turns}`);
    assert.ok(near(r.hoursPerMonth, (turns * min) / 60), `${r.id}: hours ${r.hoursPerMonth}`);
  }
  assert.ok(n >= 50, `only ${n} rows with Hours/mo`);
  app.state.costMode = "task";
  assert.ok(app.getAllEntriesResolved().every((r) => r.hoursPerMonth == null), "Hours/mo outside turn mode");
});

test("Billing: ?billing=yearly resolves yearly fees in the app and survives the URL round trip", () => {
  const app = appWithData("billing=yearly");
  assert.equal(app.state.billing, "yearly");
  let n = 0;
  for (const r of app.getAllEntriesResolved()) {
    if (r.isApi || r.billingOnly || !(r.priceUsdYearly > 0)) continue;
    n++;
    assert.equal(r.priceUsd, r.priceUsdYearly, `${r.id}: yearly fee`);
    assert.equal(r.feeYearly, true);
  }
  assert.ok(n > 0);
  app.syncUrlFromState();
  assert.equal(new URLSearchParams(app.location.search).get("billing"), "yearly");
  assert.ok(app.$("rows").innerHTML.includes("/yr<"), "Yearly fee text in the table");
});

test("Usage-limit windows: filters No 5h / No weekly drop plans with those windows", () => {
  const app = appWithData();
  app.state.minConf = "speculative";
  const base = app.getFilteredRows(app.getAllEntriesResolved());
  app.state.no5h = true;
  const no5h = app.getFilteredRows(app.getAllEntriesResolved());
  assert.ok(no5h.length < base.length && no5h.every((r) => r.isApi || !r.quotaWindows.some((w) => w === "5h" || w === "daily")), "No 5h filter");
  app.state.no5h = false;
  app.state.noWeekly = true;
  const noWk = app.getFilteredRows(app.getAllEntriesResolved());
  assert.ok(noWk.length < base.length && noWk.every((r) => r.isApi || !r.quotaWindows.some((w) => w === "weekly" || w === "7d")), "No weekly filter");
  assert.ok(base.some((r) => /^Claude (Pro|Max)$/.test(r.plan)) && !no5h.some((r) => /^Claude (Pro|Max)$/.test(r.plan)), "Claude Pro/Max have a 5h window");
});

test("Easter egg: Slopstrap loads only after Shift ×5 in a row", () => {
  assert.ok(!/slopstrap|confetti/i.test(html), "index.html must not load Slopstrap or confetti up front");
  for (const f of ["slopstrap.css", "site-slop.css", "slopstrap.js"]) assert.ok(fs.existsSync(path.join(ROOT, "public", "vendor", "slopstrap", f)), `public/vendor/slopstrap/${f} missing`);
  assert.ok(fs.existsSync(path.join(ROOT, "public", "vendor", "canvas-confetti", "confetti.browser.js")), "confetti missing");
  const app = loadApp();
  const loaded = () => app.created.filter((el) => /slopstrap|confetti/.test(`${el.href || ""} ${el.src || ""}`));
  assert.equal(loaded().length, 0, "nothing loaded at start-up");
  for (let i = 0; i < 4; i++) app.keydown({ key: "Shift" });
  app.keydown({ key: "a" });
  for (let i = 0; i < 4; i++) app.keydown({ key: "Shift" });
  app.keydown({ key: "Shift", repeat: true });
  assert.equal(loaded().length, 0, "4 presses, an interruption or a key repeat must not trigger it");
  app.keydown({ key: "Shift" });
  const urls = loaded().map((el) => el.href || el.src).sort();
  // Asset URLs carry app.js's deploy stamp (?v=…) so each deploy refetches them.
  assert.deepEqual(urls, ["./vendor/canvas-confetti/confetti.browser.js", "./vendor/slopstrap/site-slop.css", "./vendor/slopstrap/slopstrap.css", "./vendor/slopstrap/slopstrap.js"].map((u) => `${u}?v=test`));
});

test("OG card: public/og.png is a 1200×630 PNG; og:* / twitter:* tags use absolute URLs", () => {
  const png = fs.readFileSync(path.join(ROOT, "public", "og.png"));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "og.png is not a PNG");
  assert.equal(png.subarray(12, 16).toString("latin1"), "IHDR");
  assert.equal(png.readUInt32BE(16), 1200, "og.png width");
  assert.equal(png.readUInt32BE(20), 630, "og.png height");
  const meta = {};
  for (const m of html.matchAll(/<meta (?:property|name)="((?:og|twitter):[^"]+)" content="([^"]*)"/g)) meta[m[1]] = m[2];
  for (const k of ["og:type", "og:site_name", "og:title", "og:description", "og:url", "og:image", "og:image:width", "og:image:height", "og:image:alt", "twitter:card", "twitter:title", "twitter:description", "twitter:image"]) assert.ok(meta[k], `Missing <meta> ${k}`);
  for (const k of ["og:url", "og:image", "twitter:image"]) assert.match(meta[k], /^https:\/\/[^/]+\//, `${k} must be an absolute https URL`);
  assert.ok(meta["og:image"].startsWith(meta["og:url"]) && /\/og\.png$/.test(meta["og:image"]), "og:image must be og.png under og:url");
  assert.equal(meta["twitter:image"], meta["og:image"]);
  assert.equal(meta["twitter:card"], "summary_large_image");
  assert.equal(Number(meta["og:image:width"]), png.readUInt32BE(16));
  assert.equal(Number(meta["og:image:height"]), png.readUInt32BE(20));
});

test("Deploy: OG render step runs after the test gate, cannot block the deploy; og.png gets a cache-busting ?v=", () => {
  const steps = workflowYml.split(/\n      - name: /).slice(1).map((s) => ({ name: s.split("\n")[0].trim(), body: s }));
  const idx = (re) => steps.findIndex((s) => re.test(s.name));
  const render = idx(/link-preview image/i);
  assert.ok(render !== -1, "deploy.yml has no link-preview render step");
  const r = steps[render].body;
  assert.match(r, /scripts\/og\/render\.sh/);
  assert.match(r, /continue-on-error: true/, "render step must not block the deploy");
  assert.ok(render > idx(/Abort deploy/) && render < idx(/Upload public/), "render step must run after the test gate and before the upload");
  const sh = fs.readFileSync(path.join(ROOT, "scripts", "og", "render.sh"), "utf8");
  assert.ok(sh.includes('--window-size=1200,630 --screenshot="$ROOT/public/og.png"'), "render.sh must write a 1200×630 public/og.png");
  assert.ok((fs.statSync(path.join(ROOT, "scripts", "og", "render.sh")).mode & 0o111) !== 0, "render.sh must be executable");
  for (const f of ["card.html", "inject.html"]) assert.ok(fs.existsSync(path.join(ROOT, "scripts", "og", f)), `scripts/og/${f} missing`);
  // Apply the stamp step's sed expression to index.html
  const stampStep = steps[idx(/cache-busting/i)]?.body || "";
  const sed = stampStep.match(/sed -i -E "s\|(\(\/og\\\.png\)[^|]*)\|\\1\?v=\$\{STAMP\}\|g" public\/index\.html/);
  assert.ok(sed, "Stamp step must version /og.png in public/index.html");
  const re = new RegExp(sed[1].replace(/\\"/g, '"'), "g");
  const stamped = html.replace(re, "$1?v=2026010100");
  assert.equal(countOf(stamped, /\/og\.png\?v=2026010100"/g), 2, "og:image and twitter:image both stamped");
});

test("Quota probe: --dry-run needs no credentials; plans pro | max | ultra | team; max_5x / max_20x aliases", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qp-test-"));
  try {
    // Empty PATH and HOME: no claude binary, no ~/.claude credentials, no API keys
    const env = { PATH: path.join(tmp, "no-bin"), HOME: tmp, TMPDIR: tmp, XDG_CONFIG_HOME: path.join(tmp, "xdg"), AIPV_SITE_OFFLINE: "1" };
    const subsDir = path.join(ROOT, "data", "quota-weights", "submissions");
    const before = fs.readdirSync(subsDir).sort();
    const probe = (args) => spawnSync(process.execPath, [path.join(ROOT, "kits", "claude-code", "scripts", "quota-probe.mjs"), ...args], { env, cwd: tmp, encoding: "utf8", timeout: 60000 });
    const run = (plan, out) => probe(["run", "--dry-run", "--bar", "7d", "--class", "interactive", "--plan", plan, "--out", out]);
    const readSub = (dir) => {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl") && !f.endsWith(".raw.jsonl"));
      assert.equal(files.length, 1, `expected one submission in ${dir}: ${files}`);
      const lines = fs.readFileSync(path.join(dir, files[0]), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      return { header: lines[0], rows: lines.slice(1) };
    };
    const prices = QW.loadPrices();
    for (const [plan, want, price] of [["ultra", "ultra", 200], ["max_5x", "max", 100]]) {
      const out = path.join(tmp, `out-${plan}`);
      const r = run(plan, out);
      assert.equal(r.status, 0, `dry run --plan ${plan} failed: ${r.stderr || r.stdout}`);
      const sub = readSub(out);
      assert.equal(sub.header.plan, want, `--plan ${plan} recorded as ${sub.header.plan}`);
      assert.equal(sub.header.plan_price_usd, price);
      assert.equal(sub.header.simulated, true, "dry-run file must be marked simulated");
      assert.equal(sub.header.bar_under_test, "7d");
      assert.equal(sub.header.client_class, "interactive");
      assert.ok(QW.validateSubmission({ file: "dry", ...sub }, prices), "the fitter must reject dry-run files");
      // The fitter normalises old plan names the same way
      for (const [alias, norm] of [["max_5x", "max"], ["max_20x", "ultra"], ["ultra", "ultra"], ["team", "team"]]) {
        const segs = QW.buildSegments([{ file: "dry", error: null, header: { ...sub.header, plan: alias, simulated: false }, rows: sub.rows }], prices);
        assert.ok(segs.length > 0 && segs.every((s) => s.plan === norm && s.group.includes(`|${norm}|`)), `fitter plan ${alias} → ${norm}`);
      }
    }
    const bad = run("max_10x", path.join(tmp, "out-bad"));
    assert.notEqual(bad.status, 0, "an unknown plan must fail");
    assert.match(bad.stderr + bad.stdout, /unknown plan max_10x/);
    const help = probe(["help"]);
    assert.match(help.stdout + help.stderr, /--plan\s+pro \| max \(default\) \| ultra \| team/);
    assert.ok(!fs.existsSync(path.join(tmp, ".claude")) && !fs.existsSync(path.join(tmp, ".claude.json")), "dry run must not touch Claude credentials");
    assert.deepEqual(fs.readdirSync(subsDir).sort(), before, "dry run wrote into data/quota-weights/submissions");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Agent SDK client step flag in refresh-data.mjs matches the dataset", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "refresh-data.mjs"), "utf8");
  const flag = src.match(/^const APPLY_SDK_CLIENT_MULTIPLIER = (true|false);$/m)?.[1];
  assert.ok(flag, "APPLY_SDK_CLIENT_MULTIPLIER missing from scripts/refresh-data.mjs");
  assert.equal(relStats.sdkClient.on, flag === "true", `flag ${flag} but stats.reliability.sdkClient.on ${relStats.sdkClient.on} (rerun refresh-data.mjs)`);
  const app = appWithData();
  app.state.costMode = "turn";
  const withStep = app.getAllEntriesResolved().filter((r) => r.clientFactor);
  if (flag === "false") assert.equal(withStep.length, 0, "SDK step applied while the flag is off");
  else assert.ok(withStep.length > 0 && withStep.every((r) => near(r.subsidy, r.subsidyMultiple * (r.quotaMix?.turn?.f ?? 1) * r.clientFactor.turn.f)));
});

test("Fable 5.2 on Claude Max / Ultra does not reuse the Fable 5.1 multiplier", () => {
  for (const plan of ["Claude Max", "Claude Ultra"]) {
    const m = (id) => [...new Set(entries.filter((e) => e.plan === plan && e.baseModelId === id).map((e) => e.subsidyMultiple))];
    const f52 = m("claude-fable-5-2");
    const f51 = m("claude-fable-5-1");
    assert.equal(f52.length, 1, `${plan}: Fable 5.2 multiples ${f52}`);
    if (f51.length) assert.ok(Math.abs(f52[0] / f51[0] - 1) > 0.05, `${plan}: Fable 5.2 ${f52[0]}× equals Fable 5.1 ${f51[0]}×`);
    assert.ok(!entries.some((e) => e.plan === plan && e.baseModelId === "claude-fable-5-2" && chains[e.rel.chain].steps.some((x) => x.k === "M4" || x.k === "M5")), `${plan}: Fable 5.2 still on a placeholder step`);
  }
});

// Own quota measurements: ChatGPT Plus (data/quota-measurements, docs/RELIABILITY.md)
const MEAS_DIR = path.join(ROOT, "data", "quota-measurements");
// Expected values come from the measurement files themselves (re-analysing a run changes them).
const MEAS_ALL = fs
  .readdirSync(MEAS_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => ({ ...JSON.parse(fs.readFileSync(path.join(MEAS_DIR, f), "utf8")), file: f }));
const OWN_RESULTS = MEAS_ALL.filter((m) => m.schema === "ai-plan-value.quota-measurement/1" && m.plan === "ChatGPT Plus");
const OWN_TOKEN = MEAS_ALL.find((m) => m.schema === "ai-plan-value.quota-token-weights/1");
const OWN_MISS = MEAS_ALL.find((m) => m.schema === "ai-plan-value.quota-miss-shares/1");
const OWN_MODES = ["task", "agent", "cursor", "arena", "turn", "tokens"];
const MISS_MODES = ["agent", "turn"];
const fmtX = (v) => `${v.toFixed(v >= 10 ? 1 : 2)}×`;
const OWN_CELLS = (OWN_TOKEN?.cells || []).map((c) => {
  const files = OWN_RESULTS.filter((m) => m.siteModelId === c.siteModelId);
  return { ...c, files, rows: entries.filter((e) => e.plan === c.plan && e.baseModelId === c.siteModelId), pp: files.reduce((a, m) => a + (m.meter?.ppConsumed || 0), 0) };
});
const ownRows = OWN_CELLS.flatMap((c) => c.rows);
const ownCellOf = (e) => OWN_CELLS.find((c) => c.plan === e.plan && c.siteModelId === e.baseModelId);
const ownFileFor = (cell, mode) => cell.files.find((m) => m.appliesTo?.modes?.includes(mode)) || cell.files.find((m) => m.appliesTo?.default) || cell.files[0];
const MISS_SUM = REL.missSummary(OWN_MISS);
const MISS_TOKENS = {
  agent: (e) => (e.codingAgent?.estimate ? null : e.codingAgent?.tokens || null),
  turn: (e) => (e.t3Turn?.perTurn ? { uncached: e.t3Turn.perTurn.fresh, cached: e.t3Turn.perTurn.cached, output: e.t3Turn.perTurn.output } : null),
};
const missFallback = (m) => {
  const us = entries.filter((e) => /^ChatGPT\b/.test(e.plan) && e.billing === "subscription").map((e) => REL.uncachedUsdShare(MISS_TOKENS[m](e), e.aaPricing)).filter((u) => u > 0).sort((a, b) => a - b);
  return REL.r4(us[Math.floor((us.length - 1) / 2)]);
};
const MISS_FALLBACK = Object.fromEntries(MISS_MODES.map((m) => [m, missFallback(m)]));
/** Expected miss factor of a row in a metric, from the row's own tokens and the miss-share file. */
const missFactorOf = (e, m) => {
  if (!MISS_MODES.includes(m) || !(API_OF[m](e) > 0)) return null;
  return REL.cacheMissFactor(REL.uncachedUsdShare(MISS_TOKENS[m](e), e.aaPricing) ?? MISS_FALLBACK[m], MISS_SUM.phiHi, missTopOf(e).ratio);
};
/** Top of a row's agent / turn range ÷ its token subsidy: the largest measured share, never an upstream value. */
const missTopOf = () => ({ ratio: 1 / (1 - MISS_SUM.hi), top: "runs" });
const UPSTREAM_NAME = { fei2411: "Fei2411", "priors-repo": "Priors" };
const upstreamLine = (e) => `${UPSTREAM_NAME[e.replaced.origin]} measured ${fmtX(e.replaced.subsidy)} (${e.replaced.lines[0]}) and did not state the workload; it is not used for this row.`;
// Rounded to 4 places like the build's subsidyByMode, so the page and the test format the same stored value.
const ownSubsidyOf = (e, m) => REL.r4(REL.r4(ownCellOf(e).subsidy.est) * (missFactorOf(e, m)?.f ?? 1));
// Confirmation pool: the replaced upstream row is direct, at most 45 days old and within ×1.1 of ours.
const ownConfirmed = (plus) => {
  const cell = ownCellOf(plus);
  const d = REL.lastDate(plus.replaced.lines[0]);
  return Boolean(d && REL.daysBetween(d, genDate) <= 45 && Math.abs(Math.log(plus.replaced.subsidy / REL.r4(cell.subsidy.est))) <= Math.log(1.1));
};
const pooledS = (upstreamS) => REL.r4(1 / Math.sqrt(1 / REL.STEP_SIGMA.S4 ** 2 + 1 / upstreamS ** 2));
// σ_S of an own cell: S4 pooled with every confirming source (the replaced upstream row, then SemiAnalysis).
const confirmedS = (e) =>
  REL.r4(1 / Math.sqrt(1 / REL.STEP_SIGMA.S4 ** 2 + (e.replaced?.pooled ? 1 / e.replaced.pooled.s ** 2 : 0) + (e.confirmedBy || []).reduce((a, c) => a + 1 / c.s ** 2, 0)));
const confirmLines = (e) => {
  const ours = REL.r4(ownCellOf(e).subsidy.est);
  return (e.confirmedBy || []).map((c) => `SemiAnalysis measured ${fmtX(c.subsidy)} (${c.date}), within ${Math.max(1, Math.ceil(Math.abs(c.subsidy / ours - 1) * 100))}% of this measurement.`);
};
const pooledLine = (e) => {
  const ours = REL.r4(ownCellOf(e).subsidy.est);
  return `${UPSTREAM_NAME[e.replaced.origin]} measured ${fmtX(e.replaced.subsidy)} (${e.replaced.pooled.date}), within ${Math.max(1, Math.ceil(Math.abs(e.replaced.subsidy / ours - 1) * 100))}% of this measurement.`;
};

test("Own measurement files: token weights, miss shares and one result file per agentic run", () => {
  assert.ok(OWN_TOKEN && OWN_MISS, "token-weights or miss-share file missing");
  assert.equal(OWN_TOKEN.status, "provisional");
  assert.equal(OWN_TOKEN.sets, 1);
  assert.deepEqual(OWN_CELLS.map((c) => c.siteModelId).sort(), ["gpt-6-1-sol", "gpt-6-2-astra", "gpt-6-2-sol"]);
  for (const [k, w] of Object.entries(OWN_TOKEN.weights)) {
    if (w.reference) continue;
    assert.ok(w.ci95[0] < 1 && 1 < w.ci95[1], `weight ${k} ${w.est} (${w.ci95}) excludes the API price`);
  }
  const fee = OWN_TOKEN.planPriceUsd;
  const month = OWN_TOKEN.subsidy.monthFactor;
  for (const c of OWN_CELLS) {
    assert.ok(near(c.subsidy.est, (100 * c.usdPerPp.est * month) / fee, 1e-5), `${c.siteModelId} token subsidy ${c.subsidy.est}`);
    assert.ok(c.subsidy.ci95[0] < c.subsidy.est && c.subsidy.est < c.subsidy.ci95[1], `${c.siteModelId} CI`);
    assert.ok(c.files.length >= 1 && c.rows.length >= 3, `${c.siteModelId}: ${c.files.length} files, ${c.rows.length} rows`);
  }
  assert.ok(near(OWN_CELLS.find((c) => c.siteModelId === "gpt-6-2-sol").usdPerPp.est, OWN_TOKEN.usdPerPp.est, 1e-9), "GPT-6.2 Sol cell is not the fitted scale");
  const agentic = OWN_MISS.runs.filter((r) => r.workload === "agentic coding");
  // Every agentic result file with web search at the Codex default (kit 1.5.0+) is one run in runs[] and shares[].
  const defaultSearch = OWN_RESULTS.filter((m) => m.workload === "agentic coding" && m.webSearch?.tool === "default");
  assert.deepEqual(agentic.map((r) => r.tag).sort(), defaultSearch.map((m) => m.tag).sort());
  assert.deepEqual(OWN_MISS.shares.map((x) => x.tag).sort(), defaultSearch.map((m) => m.tag).sort());
  assert.ok(agentic.length >= 4 && agentic.some((r) => r.tag === "plus-A3" && r.siteModelId === "gpt-6-2-astra"), "plus-A3 (GPT-6.2 Astra) not counted");
  assert.equal(MISS_SUM.runs, agentic.length);
  assert.ok(near(MISS_SUM.phiHi, Math.max(...agentic.map((r) => r.missUsd / r.uncachedInputUsd)), 1e-9), "phiHi is not the largest miss ÷ uncached-input $");
  // shares[]: the list new measured shares are appended to; today the agentic runs.
  assert.deepEqual(OWN_MISS.shares.map((x) => x.missShare).sort(), agentic.map((r) => r.missShare).sort());
  for (const x of OWN_MISS.shares) for (const k of ["tag", "source", "model", "date", "missShare"]) assert.ok(x[k] != null, `shares[] entry lacks ${k}`);
  assert.deepEqual(MISS_SUM.shares, OWN_MISS.shares.map((x) => x.missShare).sort((a, b) => a - b));
  assert.equal(REL.missSummary({ ...OWN_MISS, shares: [...OWN_MISS.shares, { missShare: 0.4 }] }).hi, 0.4, "an appended share must move the range");
  for (const r of OWN_MISS.runs) {
    assert.ok(near(r.missShare, r.missUsd / r.apiUsd, 1e-5), `${r.tag} miss share ${r.missShare}`);
    assert.ok(near(r.subsidy.withoutMisses, r.subsidy.measured * (1 - r.missShare), 1e-5), `${r.tag} subsidy without misses`);
    assert.ok(r.missUsd <= r.uncachedInputUsd, `${r.tag} misses exceed uncached input`);
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
    const f = OWN_RESULTS.find((m) => m.tag === r.tag);
    assert.ok(f, `${r.tag}: no public result file`);
    assert.equal(f.siteModelId, r.siteModelId);
    assert.equal(f.date, r.date);
    if (f.followUpCalls) {
      assert.equal(f.followUpCalls?.calls, r.followUpCalls, `${r.tag}: follow-up calls`);
      assert.equal(f.followUpCalls?.zeroCached, r.zeroCachedCalls, `${r.tag}: zero-cached calls`);
      assert.ok(near(f.followUpCalls?.missShareOfResent, r.missShareOfResent, 1e-6), `${r.tag}: miss ÷ resent`);
    }
    if (f.cacheHealth) assert.equal(f.cacheHealth.followUpCalls, f.followUpCalls.calls, `${r.tag}: cacheHealth and followUpCalls disagree`);
    assert.ok(near(f.subsidy.est, r.subsidy.measured, 1e-6) && near(f.apiUsd.total, r.apiUsd, 1e-6), `${r.tag}: result file and miss file disagree`);
    // Without the misses every run lands on its model's token subsidy.
    const cell = OWN_CELLS.find((c) => c.siteModelId === r.siteModelId);
    assert.ok(Math.abs(Math.log(r.subsidy.withoutMisses / cell.subsidy.est)) < 0.03, `${r.tag}: ${r.subsidy.withoutMisses} vs token subsidy ${cell.subsidy.est}`);
  }
  for (const r of OWN_MISS.runs.filter((x) => x.workload !== "agentic coding")) assert.equal(r.missShare, 0, `${r.tag}: single-call run with misses`);
  assert.ok(OWN_MISS.meterWeight.est === 0 && OWN_MISS.meterWeight.ci95[1] < 0.05, "meter weight of the misses");
  assert.equal(OWN_MISS.apiBilling, "unconfirmed");
});

test("Own measurement: task, tokens and cursor take the token subsidy; agent and turn add the row's miss factor", () => {
  let withFactor = 0;
  for (const e of ownRows) {
    const S = REL.r4(ownCellOf(e).subsidy.est);
    assert.equal(e.origin, "own-measurement", `${e.id} origin ${e.origin}`);
    assert.ok(near(e.subsidyMultiple, S, 1e-9), `${e.id} subsidyMultiple ${e.subsidyMultiple}`);
    for (const m of OWN_MODES) {
      const cf = missFactorOf(e, m);
      assert.ok(near(e.subsidyByMode?.[m], REL.r4(S * (cf?.f ?? 1)), 1e-9), `${e.id} subsidyByMode.${m} = ${e.subsidyByMode?.[m]}, want ${S} × ${cf?.f ?? 1}`);
      if (!cf) {
        assert.ok(!e.cacheMiss?.[m], `${e.id}: miss factor in ${m}`);
        continue;
      }
      withFactor++;
      const top = missTopOf(e);
      assert.ok(cf.f > 1 && cf.f < cf.hi, `${e.id} ${m}: point ×${cf.f} outside ×1 to ×${cf.hi}`);
      assert.ok(near(cf.hi, REL.r4(top.ratio), 1e-9) && cf.hi >= REL.r4(1 / (1 - MISS_SUM.hi)), `${e.id} ${m}: range top ×${cf.hi}`);
      assert.ok(near(cf.f, 1 / Math.sqrt(1 - cf.share), 1e-3), `${e.id} ${m}: point is not the row's own estimate`);
      assert.ok(cf.share <= MISS_SUM.phiHi * 0.9 && cf.share > 0, `${e.id} ${m}: share ${cf.share}`);
      for (const k of ["f", "lo", "hi", "share"]) assert.ok(near(e.cacheMiss?.[m]?.[k], cf[k], 1e-9), `${e.id} cacheMiss.${m}.${k} ${e.cacheMiss?.[m]?.[k]} ≠ ${cf[k]}`);
      assert.equal(e.cacheMiss[m].top, "runs", `${e.id} ${m}: top of the range`);
      assert.ok(!("source" in e.cacheMiss[m]), `${e.id} ${m}: range top names a source`);
      assert.equal(Boolean(e.cacheMiss[m].fallback), MISS_TOKENS[m](e) == null, `${e.id} ${m}: fallback flag`);
    }
    assert.ok(near(e.rel.lo * e.rel.hi, (e.aaCostPerTaskUsd / S) ** 2, 1e-2), `${e.id} build range not centred on the token subsidy`);
    assert.ok(near(e.realUsdPerMtok, e.listBlendedUsdPerMtok / S, 1e-9), `${e.id} realUsdPerMtok ${e.realUsdPerMtok}`);
  }
  assert.ok(withFactor >= ownRows.length, `only ${withFactor} miss factors on ${ownRows.length} rows`);
  assert.ok(ownRows.some((e) => MISS_TOKENS.agent(e)) && ownRows.some((e) => MISS_TOKENS.turn(e)), "no row has its own agent / turn token counts");
  for (const m of MISS_MODES) assert.ok(near(relStats.ownMeasurements.cacheMiss.fallbackUncached[m], MISS_FALLBACK[m], 1e-9), `fallback uncached share ${m}`);
  for (const m of OWN_MODES) {
    const app = appWithData();
    app.state.costMode = m;
    const rows = app.getAllEntriesResolved().filter((r) => ownCellOf(r));
    assert.equal(rows.length, ownRows.length);
    for (const r of rows) {
      const S = ownSubsidyOf(r, m);
      assert.ok(near(r.subsidy, S, 1e-4), `${m}: ${r.id} subsidy ${r.subsidy} ≠ ${S}`);
      const api = API_OF[m](r);
      if (api > 0) assert.ok(near(r.effectiveCost, api / S, 1e-4), `${m}: ${r.id} real cost ${r.effectiveCost} ≠ ${api} / ${S}`);
      if (r.effectiveCost > 0) {
        const shift = missFactorOf(r, m)?.shift ?? 0;
        assert.ok(near(r.relLo * r.relHi, (r.effectiveCost * Math.exp(-shift)) ** 2, 1e-6), `${m}: ${r.id} range centre`);
        assert.ok(r.relLo < r.effectiveCost && r.effectiveCost < r.relHi, `${m}: ${r.id} point outside its range`);
      }
    }
  }
});

test("Own measurement: Range widens in agent and turn by the miss step and spans the token subsidy to the highest measured", () => {
  // The top of the GPT-6.2 Sol range is its own agentic run (the largest share).
  const top = OWN_MISS.runs.find((r) => r.missShare === MISS_SUM.hi);
  const sol = OWN_CELLS.find((c) => c.siteModelId === top.siteModelId);
  assert.ok(Math.abs(Math.log((sol.subsidy.est / (1 - MISS_SUM.hi)) / top.subsidy.measured)) < 0.03, "largest-share top is not the measured agentic subsidy");
  for (const e of ownRows) {
    for (const m of OWN_MODES) {
      const cf = missFactorOf(e, m);
      const dirty = REL.ownMeasurementVerdict(ownFileFor(ownCellOf(e), m)).verdict === "contaminated";
      const want = REL.qsum(dirty ? REL.STEP_SIGMA.attribution : 0, cf?.sigma ?? 0);
      if (want > 0) assert.ok(near(e.rel.x?.[m], REL.r4(want), 1e-9), `${e.id} x.${m} ${e.rel.x?.[m]} ≠ ${want}`);
      else assert.ok(!(e.rel.x?.[m] > 0) && e.rel.d?.[m] == null, `${e.id} x.${m} ${e.rel.x?.[m]} without a step`);
      if (!cf) continue;
      assert.ok(near(cf.sigma, Math.log(cf.hi) / (2 * REL.Z80), 1e-3), `${e.id} ${m}: miss σ ${cf.sigma}`);
      assert.ok(near(e.rel.d?.[m], -cf.shift, 1e-9), `${e.id} d.${m} ${e.rel.d?.[m]} ≠ ${-cf.shift}`);
      // The step alone: ×f × e^shift × e^(∓1.28σ) = ×1 (token subsidy) and ×hi (highest measured).
      assert.ok(near(cf.f * Math.exp(cf.shift - REL.Z80 * cf.sigma), 1, 2e-3) && near(cf.f * Math.exp(cf.shift + REL.Z80 * cf.sigma), cf.hi, 2e-3), `${e.id} ${m}: range of the step`);
      // Not narrow: at least the spread of our own runs.
      assert.ok(cf.sigma >= REL.r4(MISS_SUM.lnGap / (2 * REL.Z80)) - 1e-4, `${e.id} ${m}: miss σ ${cf.sigma} below the measured spread`);
    }
  }
  for (const m of OWN_MODES) {
    const app = appWithData();
    app.state.costMode = m;
    app.state.costView = "range";
    for (const r of app.getAllEntriesResolved().filter((x) => ownCellOf(x) && x.effectiveCost > 0)) {
      const rl = r.rel;
      const without = REL.qsum(rl.s, rl.w[m], rl.c[m]);
      const width = Math.log(r.relHi / r.relLo) / (2 * REL.Z80);
      assert.ok(near(width, REL.qsum(without, rl.x?.[m]), 1e-6), `${m}: ${r.id} range σ ${width}`);
      if (MISS_MODES.includes(m)) assert.ok(width > without + 1e-4, `${m}: ${r.id} range not widened (${width} vs ${without})`);
      else assert.ok(near(width, without, 1e-9), `${m}: ${r.id} range widened without a miss step`);
      if (r.sigma > REL.LEVEL_SIGMA.high) assert.equal(app.realCostText(r), `${app.fmtUsd(r.relLo)}–${app.fmtUsd(r.relHi).replace(/^\$/, "")}`, `${m}: ${r.id} Range text`);
      else assert.equal(app.realCostText(r), app.fmtUsd(r.effectiveCost), `${m}: ${r.id} point text`);
    }
  }
});

test("Own measurement: token-mix σ comes from the fitted weights; other ChatGPT rows keep the widest measured miss gap", () => {
  const ws = REL.tokenWeightSigma(OWN_TOKEN);
  const widest = Math.max(...Object.values(OWN_TOKEN.weights).filter((w) => w.identified).map((w) => Math.log(w.ci95[1] / w.ci95[0]) / 2));
  assert.ok(near(ws, REL.r4(widest / 1.959964), 1e-9) && ws >= 0.05, `token-weight σ ${ws}`);
  assert.ok(near(relStats.ownMeasurements.tokenWeights.sigma, ws, 1e-9), `stats σ ${relStats.ownMeasurements.tokenWeights.sigma}`);
  for (const e of ownRows) for (const m of OWN_MODES) assert.ok(near(e.rel.w[m], ws, 1e-9), `${e.id} w.${m} ${e.rel.w[m]}`);
  const mixS = REL.workloadGapSigma(MISS_SUM.lnGap);
  assert.ok(near(MISS_SUM.lnGap, -Math.log(1 - Math.max(...OWN_MISS.runs.map((r) => r.missShare))), 1e-3), `gap ${MISS_SUM.lnGap}`);
  assert.ok(near(mixS, Math.max(0.05, MISS_SUM.lnGap / (2 * REL.Z80)), 1e-3), `ChatGPT mix σ ${mixS}`);
  assert.ok(near(relStats.ownMeasurements.chatgptMixSigma.sigma, mixS, 1e-9), `stats σ ${relStats.ownMeasurements.chatgptMixSigma.sigma}`);
  const others = entries.filter((x) => /^ChatGPT\b/.test(x.plan) && !x.ownMeasurement && x.billing === "subscription" && !x.unmetered);
  assert.ok(others.length > 50, `${others.length} other ChatGPT rows`);
  for (const e of others) for (const m of OWN_MODES) assert.ok(near(e.rel.w[m], mixS, 1e-9), `${e.id} w.${m} ${e.rel.w[m]}`);
});

test("Own measurement: a contaminated verdict adds the attribution σ to that file's metrics unless its flags are known false positives", () => {
  const v = (flags, extra = {}) => REL.ownMeasurementVerdict({ verdict: "contaminated", flags, ...extra }).verdict;
  const idle = { code: "meter_moved_idle", severity: "error", detail: "x" };
  assert.equal(v([idle]), "contaminated");
  assert.equal(v([idle], { falsePositives: [{ code: "meter_moved_idle", reason: "closing ping read as the first task call" }] }), "clean");
  assert.equal(v([idle], { falsePositives: [{ code: "meter_moved_idle" }] }), "contaminated", "a false positive needs a reason");
  assert.equal(v([idle, { code: "idle_unchecked", severity: "warning" }], { falsePositives: [{ code: "meter_moved_idle", reason: "r" }] }), "check");
  assert.equal(REL.ownMeasurementVerdict({ verdict: "contaminated" }).verdict, "contaminated");
  for (const e of ownRows) {
    const cell = ownCellOf(e);
    for (const o of e.ownMeasurement) assert.equal(o.verdict, REL.ownMeasurementVerdict(cell.files.find((m) => o.file.endsWith(m.file))).verdict, `${e.id} ${o.file} verdict`);
    assert.equal(e.ownMeasurement.length, cell.files.length, `${e.id} files`);
  }
});

test("Own measurement: graded S4 (σ 0.2) or pooled with a confirming upstream row, no †, sources in plain sentences", () => {
  const runs = relStats.ownMeasurements.cacheMiss;
  assert.equal(runs.runs, MISS_SUM.runs);
  assert.ok(near(runs.lo, REL.r4(MISS_SUM.lo), 1e-9) && near(runs.hi, REL.r4(MISS_SUM.hi), 1e-9), `stats miss range ${runs.lo}–${runs.hi}`);
  assert.equal(runs.apiBilling, OWN_MISS.apiBilling);
  assert.equal(runs.rows, entries.filter((e) => e.cacheMiss).length);
  const pct = (x) => `${Math.round(x * 100)}%`;
  assert.deepEqual(runs.shares, MISS_SUM.shares.map(REL.r4));
  // GPT-6.1 Sol: Fei's value stays in the sources; the agent / turn range stops at our largest miss share.
  const sol61 = OWN_CELLS.find((c) => c.siteModelId === "gpt-6-1-sol").rows;
  assert.ok(sol61.every((e) => e.replaced.shown && e.replaced.origin === "fei2411"), "GPT-6.1 Sol Plus lost Fei's measurement");
  for (const e of sol61) for (const c of Object.values(e.cacheMiss || {})) assert.ok(c.hi < e.replaced.subsidy / e.subsidyMultiple, `${e.id}: range reaches Fei's value`);
  // No upstream top on any row, and no shown upstream line explains the gap by cache misses.
  for (const e of entries) for (const [m, c] of Object.entries(e.cacheMiss || {})) assert.ok(c.top === "runs" && !c.source, `${e.id} ${m}: range top ${c.top} ${c.source || ""}`);
  for (const e of entries) for (const l of chains[e.rel?.chain]?.lines || []) assert.ok(!/difference matches cache misses/.test(l), `${e.id}: ${l}`);
  for (const e of ownRows) {
    const cell = ownCellOf(e);
    const ch = chains[e.rel.chain];
    const pooled = ownConfirmed(e);
    assert.equal(Boolean(e.replaced.pooled), pooled, `${e.id} replaced.pooled`);
    assert.deepEqual(ch.steps.map((x) => x.k), [pooled ? "pooled" : "S4"], `${e.id} steps ${ch.steps.map((x) => x.k)}`);
    assert.ok(near(e.rel.s, confirmedS(e), 1e-4), `${e.id} σ_S ${e.rel.s}`);
    assert.equal(e.rel.sd, false, `${e.id} still marked derived`);
    assert.ok(!REL.chainDerived(ch), `${e.id} chain has a transfer step`);
    assert.equal(e.rel.cap, null, `${e.id} cap ${e.rel.cap}`);
    assert.equal(e.dataDate, [...cell.files.map((m) => m.date), cell.date].sort().at(-1));
    assert.deepEqual(ch.lines, [
      `Measured with Codex: 1 account, ${cell.pp}% of the weekly limit, ${e.dataDate}`,
      `The limit counts every kind of token at its API price, which gives ${fmtX(cell.subsidy.est)}.`,
      ...(e.replaced.shown ? [upstreamLine(e)] : []),
      ...(pooled ? [pooledLine(e)] : []),
      ...confirmLines(e),
    ]);
    assert.ok(!(pooled && e.replaced.shown), `${e.id}: pooled and shown`);
    // An upstream measurement more than ×1.3 away is shown beside ours, never dropped.
    assert.equal(Boolean(e.replaced.shown), Math.abs(Math.log(e.replaced.subsidy / cell.subsidy.est)) > Math.log(1.3), `${e.id} replaced.shown`);
    assert.ok(e.replaced && e.replaced.subsidy > 0 && !/own-measurement/.test(e.replaced.id), `${e.id} replaced ${JSON.stringify(e.replaced)}`);
  }
  for (const mode of OWN_MODES) {
    const app = appWithData();
    app.state.costMode = mode;
    const all = app.getAllEntriesResolved();
    for (const cell of OWN_CELLS) {
      const rows = all.filter((r) => ownCellOf(r) === cell);
      assert.ok(rows.every((r) => !r.subDerived), `${mode}: † on a ${cell.siteModelId} row`);
      const token = `The limit counts every kind of token at its API price, which gives ${fmtX(cell.subsidy.est)}.`;
      for (const r of rows) {
        const src = app.subsidySources(r);
        const tip = app.relTooltip(r);
        const S = ownSubsidyOf(r, mode);
        const cf = missFactorOf(r, mode);
        assert.equal(src[0], `Measured with Codex: 1 account, ${cell.pp}% of the weekly limit, ${r.dataDate}`);
        assert.equal(src[1], token);
        const n = (r.replaced.shown || r.replaced.pooled ? 3 : 2) + (r.confirmedBy?.length || 0);
        if (r.replaced.shown) assert.equal(src[2], app.plainSource(upstreamLine(r)));
        if (r.replaced.pooled) assert.equal(src[2], app.plainSource(pooledLine(r)));
        confirmLines(r).forEach((l, i) => assert.equal(src[3 + i], app.plainSource(l)));
        if (cf) {
          const base = S / cf.f;
          const shares = MISS_SUM.shares.map(pct);
          assert.equal(src.slice(n).join("\n"), [
            `Coding-agent work gets ${fmtX(S)} here, in a range from ${fmtX(base)} with no uncounted input to ${fmtX(base * cf.hi)} at the largest share measured.`,
            `The limit does not count input that Codex re-sends within a turn after a cache miss. That input was ${shares.slice(0, -1).join(", ")} and ${shares.at(-1)} of the API cost in ${MISS_SUM.runs} measured coding runs.`,
            `The typical share in real use is unknown, and contributors' Codex logs will measure it.`,
            `Whether OpenAI's API bills that input is not confirmed.`,
          ].join("\n"));
          assert.ok(near(base, REL.r4(cell.subsidy.est), 1e-3), `${mode}: ${r.id} range does not start at the token subsidy`);
          if (r.replaced.shown) assert.ok(base * cf.hi < r.replaced.subsidy, `${mode}: ${r.id} range reaches the upstream value`);
        } else assert.equal(src.length, n, `${mode}: ${r.id} sources ${src.slice(n).join(" | ")}`);
        for (const l of src) {
          assert.ok(!/\bpp\b|σ|\bS4\b|\barm\b|\bEV\b|expected value|\bprefix\b|lucky/.test(l), `jargon in source line: ${l}`);
          assert.ok(tip.includes(l), `${mode}: ${r.id} tooltip lacks: ${l}`);
        }
        assert.ok(tip.includes(fmtX(S)), `${mode}: ${r.id} tooltip lacks ${fmtX(S)}`);
      }
    }
    const plus = all.filter((r) => r.plan === "ChatGPT Plus");
    const prov = app.renderProvenance(plus, []);
    for (const cell of OWN_CELLS) {
      const r = plus.find((x) => ownCellOf(x) === cell);
      assert.ok(prov.includes(`Measured with Codex: 1 account, ${cell.pp}% of the weekly limit`) && prov.includes(r.dataDate), "drawer lacks the measurement source");
      assert.ok(prov.includes(`which gives ${fmtX(cell.subsidy.est)}.`), `${mode}: drawer lacks the ${cell.siteModelId} token subsidy`);
      assert.ok(prov.includes(`<td class="prov-num">${fmtX(ownSubsidyOf(r, mode))}</td>`), `${mode}: drawer subsidy of ${cell.siteModelId} not the ${mode} value`);
    }
    assert.equal(prov.includes("is not confirmed."), MISS_MODES.includes(mode), `${mode}: drawer and the API billing sentence`);
  }
});

test("Codex kit prices.json: each measured Plus cell's reference is the upstream value the measurement replaced", () => {
  const pj = JSON.parse(fs.readFileSync(path.join(ROOT, "kits", "codex", "prices.json"), "utf8"));
  for (const cell of OWN_CELLS) {
    const ref = pj.sites["ChatGPT Plus"][cell.model];
    const e = cell.rows[0];
    assert.equal(ref.id, e.replaced.id);
    assert.ok(near(ref.subsidy, e.replaced.subsidy, 1e-9), `prices.json ${ref.subsidy} vs replaced ${e.replaced.subsidy}`);
    assert.ok(!/own-measurement/.test(ref.id));
  }
});

// Sibling plans of the measured cells: ChatGPT Pro rows of the same models.
const PRO_ROWS = entries.filter((e) => e.planRatio);
const plusTwinOf = (e) => entries.find((p) => p.plan === e.planRatio.from && p.modelId === e.modelId);

test("Own measurement: ChatGPT Pro rows of the measured models are the plan ratio × the Plus value in every metric", () => {
  const stats = relStats.ownMeasurements.planRatios;
  assert.deepEqual([...new Set(PRO_ROWS.map((e) => `${e.plan}|${e.baseModelId}`))].sort(), stats.map((x) => x.cell).sort());
  // Every Pro plan carries the ratio for a measured Plus model, except where SemiAnalysis measured that plan × model.
  for (const cell of OWN_CELLS) {
    const plans = [...new Set(PRO_ROWS.filter((e) => e.baseModelId === cell.siteModelId).map((e) => e.plan))].sort();
    const semiPlans = new Set(SEMI.records.filter((r) => r.modelId === cell.siteModelId).map((r) => r.plan));
    assert.deepEqual(plans, [...new Set(entries.filter((e) => /^ChatGPT Pro/.test(e.plan) && !semiPlans.has(e.plan)).map((e) => e.plan))].sort(), `${cell.siteModelId}: Pro plans with the ratio`);
  }
  for (const e of PRO_ROWS) {
    const plus = plusTwinOf(e);
    const cell = ownCellOf(plus);
    assert.ok(plus && cell, `${e.id}: no Plus twin`);
    const k = e.planRatio.ratio;
    // The ratio is the one the sources themselves use: upstream value on this plan ÷ upstream value on Plus.
    assert.ok(Number.isInteger(k) && near(e.replaced.subsidy / plus.replaced.subsidy, k, 1e-2), `${e.id}: ratio ${k} vs upstream ${e.replaced.subsidy} / ${plus.replaced.subsidy}`);
    assert.equal(e.origin, "own-measurement");
    assert.ok(near(e.subsidyMultiple, REL.r4(k * plus.subsidyMultiple), 1e-9), `${e.id} subsidyMultiple ${e.subsidyMultiple}`);
    for (const m of OWN_MODES) {
      assert.ok(near(e.subsidyByMode[m], k * plus.subsidyByMode[m], 1e-3), `${e.id} ${m}: ${e.subsidyByMode[m]} ≠ ${k} × ${plus.subsidyByMode[m]}`);
      assert.ok(near(e.rel.w[m], plus.rel.w[m], 1e-9), `${e.id} w.${m}`);
      // Same miss step, point and range as Plus (× the ratio).
      assert.equal(Boolean(e.cacheMiss?.[m]), Boolean(plus.cacheMiss?.[m]), `${e.id} ${m}: miss step`);
      if (e.cacheMiss?.[m]) {
        for (const f of ["f", "hi", "share", "top"]) assert.ok(e.cacheMiss[m][f] === plus.cacheMiss[m][f] || near(e.cacheMiss[m][f], plus.cacheMiss[m][f], 1e-3), `${e.id} cacheMiss.${m}.${f}`);
        assert.ok(near(e.rel.x[m], plus.rel.x[m], 1e-3) && near(e.rel.d[m], plus.rel.d[m], 1e-3), `${e.id} ${m}: range step`);
        if (e.replaced.shown) assert.ok((e.subsidyByMode[m] / e.cacheMiss[m].f) * e.cacheMiss[m].hi < e.replaced.subsidy, `${e.id} ${m}: range reaches the upstream value on this plan`);
      }
    }
    // Upstream value on this plan: shown when more than ×1.3 from the ratio × ours. An agreeing upstream
    // value is the same plan ratio, not a measurement: every row keeps the Plus source step (S4, or pooled
    // when an upstream Plus value confirmed it) + P1.
    const far = Math.abs(Math.log(e.replaced.subsidy / e.subsidyMultiple)) > Math.log(1.3);
    assert.equal(Boolean(e.replaced.shown), far, `${e.id} replaced.shown`);
    const ch = chains[e.rel.chain];
    const plusS = plus.replaced.pooled ? pooledS(plus.replaced.pooled.s) : REL.STEP_SIGMA.S4;
    const ratioStep = e.planRatio.statedBy ? "P0" : "P1";
    const derived = REL.qsum(plusS, REL.STEP_SIGMA[ratioStep]);
    assert.ok(!("confirmedBy" in e.planRatio), `${e.id}: an upstream value confirms a plan ratio`);
    assert.deepEqual(ch.steps.map((x) => x.k), [plus.replaced.pooled ? "pooled" : "S4", ratioStep], `${e.id} steps`);
    assert.equal(e.rel.gate, "medium", `${e.id}: † row passes the High gate`);
    assert.ok(near(e.rel.s, REL.r4(derived), 1e-4) && e.rel.sd === true, `${e.id} σ_S ${e.rel.s}`);
    const from = [...new Set([UPSTREAM_NAME[plus.replaced.origin], UPSTREAM_NAME[e.replaced.origin]])].join(" and ");
    // Pro 10x / 20x: the plan name states the usage multiple (10× / 20× Plus at 5× / 10× the price = 2× per dollar).
    const usageX = Number(/\b(\d+)x\b/i.exec(e.plan)?.[1]);
    const feeX = usageX ? e.priceUsd / plus.priceUsd : null;
    const stated = usageX > 0 && Math.abs(usageX / feeX - k) < 0.01;
    assert.equal(e.planRatio.statedBy === "OpenAI", stated, `${e.id}: plan-name ratio`);
    // SemiAnalysis' Pro ÷ Plus ratio on GPT-6.2 Sol, when it measured both plans.
    const sPro = SEMI.records.find((r) => r.plan === e.plan && r.modelId === "gpt-6-2-sol");
    const sPlus = SEMI.records.find((r) => r.plan === "ChatGPT Plus" && r.modelId === "gpt-6-2-sol");
    const semiNote = sPro && sPlus ? ` SemiAnalysis measured ${(sPro.shared / sPlus.shared).toFixed(2)} times the Plus value on this plan with GPT-6.2 Sol (${fmtX(sPro.shared)} and ${fmtX(sPlus.shared)}, ${sPro.date}).` : "";
    assert.ok(near(e.planRatio.semianalysis?.ratio ?? 0, sPro && sPlus ? REL.r4(sPro.shared / sPlus.shared) : 0, 1e-9), `${e.id} planRatio.semianalysis`);
    assert.equal(ch.lines[0], stated
      ? `${k === 2 ? "Twice" : `${k} times`} the ChatGPT Plus measurement: OpenAI's plan name gives ${usageX}× the Plus usage at ${Number.isInteger(feeX) ? feeX : feeX.toFixed(1)}× the price, and ${from} ${from.includes(" and ") ? "list" : "lists"} the same ratio.${semiNote} Not measured on this plan.`
      : `${k === 2 ? "Twice" : `${k} times`} the ChatGPT Plus measurement, from the Plus-to-Pro ratio in ${from}.${semiNote} Not measured on this plan.`);
    assert.equal(ch.lines[1], `The limit counts every kind of token at its API price, which gives ${fmtX(cell.subsidy.est)}.`);
    assert.equal(ch.lines.length, far ? 3 : 2, ch.lines.join(" | "));
    if (far) assert.equal(ch.lines[2], `${UPSTREAM_NAME[e.replaced.origin]} lists ${fmtX(e.replaced.subsidy)} for this plan as of ${e.replaced.lines[0].slice(-10)} and did not state the workload; it is not used for this row.`);
  }
  assert.ok(PRO_ROWS.length > 0, "no plan-ratio Pro rows");
  // Page: Pro real cost = Plus real cost × (API cost ratio) ÷ plan ratio, in every metric.
  for (const m of OWN_MODES) {
    const app = appWithData();
    app.state.costMode = m;
    const byId = new Map(app.getAllEntriesResolved().map((r) => [r.id, r]));
    for (const e of PRO_ROWS) {
      const r = byId.get(e.id);
      const p = byId.get(plusTwinOf(e).id);
      assert.ok(near(r.subsidy, e.planRatio.ratio * p.subsidy, 1e-3), `${m}: ${e.id} subsidy ${r.subsidy} ≠ ${e.planRatio.ratio} × ${p.subsidy}`);
      const src = app.subsidySources(r);
      assert.equal(src.some((l) => /not confirmed/.test(l)), MISS_MODES.includes(m) && API_OF[m](e) > 0, `${m}: ${e.id} miss sentences`);
      for (const l of src) assert.ok(!/\bpp\b|σ|\bS4\b|\bP1\b|lucky/.test(l), `jargon in source line: ${l}`);
    }
  }
});


// ---- SemiAnalysis (data/upstream/semianalysis-*.json) ----
const semiRows = (plan, model) => entries.filter((e) => e.billing === "subscription" && e.plan === plan && e.baseModelId === model && !e.isOffPeak);

test("SemiAnalysis: records parse and map to site plans, fees and model ids", () => {
  assert.equal(SEMI.date, "2026-12-03");
  assert.equal(SEMI.methodDate, "2026-10-05");
  assert.equal(SEMI.records.length, 33);
  assert.deepEqual(SEMI.notOnSite, []);
  const billing = new Map(BILLING_PERIODS.map((b) => [b.plan, b]));
  for (const r of SEMI.records) {
    assert.ok(billing.has(r.plan), `${r.plan}: not a site plan`);
    assert.ok(Math.abs(billing.get(r.plan).monthly - r.sourceFeeUsd) <= 0.011, `${r.plan}: fee ${r.sourceFeeUsd} vs site ${billing.get(r.plan).monthly}`);
    assert.ok(semiRows(r.plan, r.modelId).length > 0, `${r.plan} × ${r.modelId}: no row`);
    assert.ok(/^https:\/\/x\.com\/SemiAnalysis_\/status\/\d+$/.test(r.url) && r.date === "2026-12-03" && r.quote, `${r.plan} × ${r.modelId}: url / date / quote`);
    assert.equal(r.shared, r.fableHalf ? REL.r4(r.multiple / 0.5) : r.multiple, `${r.plan} × ${r.modelId}: shared reading`);
    assert.equal(r.fableHalf, /^claude-fable-/.test(r.modelId), `${r.plan} × ${r.modelId}: Fable-half flag`);
  }
  // ChatGPT Pro 100 / 200 / 500 are the site's Pro 10x / 20x / 500.
  assert.deepEqual([...new Set(SEMI.records.filter((r) => /^ChatGPT Pro/.test(r.plan)).map((r) => `${r.sourcePlan}=${r.plan}`))], ["ChatGPT Pro 100=ChatGPT Pro 10x", "ChatGPT Pro 200=ChatGPT Pro 20x", "ChatGPT Pro 500=ChatGPT Pro 500"]);
  assert.throws(() => SEMIM.parseSemiAnalysis({ ...SEMI_FILE.json, schema: "x" }), /schema/);
  assert.throws(() => SEMIM.parseSemiAnalysis({ ...SEMI_FILE.json, records: [SEMI_FILE.json.records[0], SEMI_FILE.json.records[0]] }), /duplicate/);
  assert.ok(dataset.sources.semianalysis?.ok && dataset.sources.semianalysis.recordCount === 33, "sources.semianalysis");
  // Every on-site record became a row with its value, or was pooled into / confirmed the row there.
  const actions = new Map(relStats.semianalysis.cells.map((c) => [c.cell, c.action]));
  for (const r of SEMI.records) assert.ok(["pooled", "confirmed", "replaced-rule", "added"].includes(actions.get(`${r.plan}|${r.modelId}`)), `${r.plan} × ${r.modelId}: ${actions.get(`${r.plan}|${r.modelId}`)}`);
});

test("Muse Code: SemiAnalysis starts Everyday, High and Power; Maximum is Power × 1 by Meta's stated usage ratio", () => {
  const muse = (plan) => entries.filter((e) => e.billing === "subscription" && e.plan === plan && e.baseModelId === "muse-wonder" && !e.isOffPeak && !e.billingVariant);
  for (const [t, fee, x] of [["Everyday", 5, 5.1], ["High", 15, 8.1], ["Power", 50, 10.1]]) {
    const rows = muse(`Muse Code ${t} Usage`);
    assert.ok(rows.length > 0, `Muse Code ${t} Usage × Muse Wonder: no row`);
    for (const e of rows) {
      assert.equal(e.priceUsd, fee, `${e.plan}: fee`);
      assert.equal(e.subsidyMultiple, x, `${e.plan}: SemiAnalysis value`);
      assert.equal(e.vendor, "Meta");
      assert.equal(e.planUrl, "https://dev.meta.ai/docs/muse-code/subscriptions");
      assert.equal(e.harness, "Muse Code CLI");
      assert.deepEqual(e.quotaWindows, ["5h", "weekly"]);
    }
  }
  const max = muse("Muse Code Maximum Usage");
  assert.ok(max.length > 0, "Muse Code Maximum Usage × Muse Wonder: no row");
  for (const e of max) {
    assert.equal(e.priceUsd, 200);
    assert.equal(e.subsidyMultiple, 10.1, "4× Power's usage at 4× the price");
    assert.deepEqual(e.statedPlanRatio, { from: "Muse Code Power Usage", ratio: 1, statedBy: "Meta" });
    const lines = chains[e.rel.chain].lines;
    assert.match(lines[0], /Meta states 80× the Everyday Usage plan's usage on Maximum and 20× on Power/);
    assert.match(lines.join(" "), /SemiAnalysis measured 10\.1×/);
  }
});

test("SemiAnalysis: grade S4 and 1/σ² pooling with Fei2411 / Priors rows of the same cell", () => {
  assert.equal(SEMIM.SEMI_STEP.k, "S4");
  assert.equal(SEMIM.SEMI_STEP.s, REL.STEP_SIGMA.S4);
  const p = SEMIM.poolLog([{ x: 20, s: 0.2 }, { x: 40, s: 0.2 }]);
  assert.ok(near(p.value, Math.sqrt(800), 1e-12) && near(p.s, 0.2 / Math.SQRT2, 1e-12) && near(p.weights[0], 0.5, 1e-12), "equal-σ pool");
  const q = SEMIM.poolLog([{ x: 10, s: 0.1 }, { x: 20, s: 0.2 }]);
  assert.ok(near(q.weights[0], 0.8, 1e-12) && near(q.value, Math.exp(0.8 * Math.log(10) + 0.2 * Math.log(20)), 1e-12) && near(q.s, 1 / Math.sqrt(125), 1e-12), "weighted pool");
  assert.equal(SEMIM.poolOrKeep({ x: 10, s: 0.1 }, { x: 11, s: 0.2 }).action, "pool");
  assert.equal(SEMIM.poolOrKeep({ x: 10, s: 0.05 }, { x: 30, s: 0.2 }).action, "keep");
  assert.equal(SEMIM.poolOrKeep({ x: 10, s: 0.3 }, { x: 40, s: 0.2 }).action, "replace");
  const pooled = relStats.semianalysis.cells.filter((c) => c.action === "pooled");
  assert.deepEqual(pooled.map((c) => c.cell).sort(), [
    "Claude Max|claude-opus-5-5", "Claude Pro|claude-opus-5-5", "Claude Pro|claude-sonnet-5-5", "Claude Ultra|claude-fable-5-2", "Claude Ultra|claude-opus-5-5",
    "Google AI Pro|gemini-4-neon", "Google AI Ultra 20x|gemini-4-neon", "Google AI Ultra 5x|gemini-4-neon",
  ]);
  for (const c of pooled) {
    const exp = SEMIM.poolLog([{ x: c.previous, s: c.previousS }, { x: c.semi, s: 0.2 }]);
    const [plan, model] = c.cell.split("|");
    for (const e of semiRows(plan, model)) {
      assert.ok(near(e.subsidyMultiple, REL.r4(exp.value), 1e-4), `${e.id}: ${e.subsidyMultiple} ≠ ${exp.value}`);
      const ch = chains[e.rel.chain];
      assert.deepEqual(ch.steps.map((x) => x.k), ["pooled"], `${e.id} steps`);
      assert.ok(near(ch.steps[0].s, REL.r4(exp.s), 1e-4), `${e.id} σ ${ch.steps[0].s} ≠ ${exp.s}`);
      assert.ok(/ \+ [\d.]+× SemiAnalysis$/.test(ch.lines[0]) && /^SemiAnalysis measured /.test(ch.lines.at(-1)), `${e.id} lines ${ch.lines.join(" | ")}`);
      assert.ok(e.pooled?.semianalysis === c.semi && e.pooled.weightSemi > 0 && e.pooled.weightSemi < 1, `${e.id} pooled ${JSON.stringify(e.pooled)}`);
      assert.ok(!ch.lines.some((l) => /\b(our|we)\b/i.test(l)), `${e.id}: first person in sources`);
    }
  }
  const app = appWithData();
  assert.equal(app.plainSource("pooled 35.0× Fei + 48.0× Priors + 52.2× SemiAnalysis"), "average of Fei (35.0×), Priors (48.0×) and SemiAnalysis (52.2×)");
  assert.equal(app.plainSource("pooled 63.8× Fei + 58.9× SemiAnalysis"), "average of Fei (63.8×) and SemiAnalysis (58.9×)");
});

test("SemiAnalysis: a direct value replaces a rule-derived row; new cells skip the carry rules", () => {
  for (const c of relStats.semianalysis.cells.filter((x) => x.action === "replaced-rule" || x.action === "added")) {
    const [plan, model] = c.cell.split("|");
    const rows = semiRows(plan, model);
    assert.ok(rows.length, `${c.cell}: no rows`);
    for (const e of rows) {
      const ch = chains[e.rel.chain];
      assert.equal(e.origin, "semianalysis", `${e.id} origin`);
      assert.deepEqual(ch.steps.map((x) => x.k), ["S4"], `${e.id} steps`);
      assert.equal(e.rel.sd, false, `${e.id} marked derived`);
      assert.equal(e.subsidyMultiple, c.semi, `${e.id} value`);
      assert.equal(e.dataDate, "2026-12-03");
      assert.match(ch.lines[0], /^SemiAnalysis measured [\d.]+× (for Fable's half of the weekly limit )?\(2026-12-03\), per-token-type experiments at ±5%(; doubled to count the whole week)?\.$/);
      if (c.action === "replaced-rule") assert.ok(c.derived && e.replaced?.origin, `${e.id}: replaced ${JSON.stringify(e.replaced)}`);
    }
  }
  for (const id of ["shared-pool::google-ai-pro::gemini-4-carbon", "shared-pool::kimi-plus::kimi-k3-1-pro", "ratio-transfer::claude-max::claude-fable-5-2"]) {
    assert.ok(!entries.some((e) => e.id.replace(/@.*/, "") === id), `${id}: a carry row next to SemiAnalysis' value`);
  }
});

test("SemiAnalysis: ChatGPT Pro 10x / 20x / 500 × GPT-6.2 Sol and Astra are the measurement, not 2 × Plus", () => {
  const pro = SEMI.records.filter((r) => /^ChatGPT Pro/.test(r.plan));
  assert.equal(pro.length, 6);
  for (const r of pro) {
    const rows = semiRows(r.plan, r.modelId);
    assert.ok(rows.length, `${r.plan} × ${r.modelId}: no rows`);
    for (const e of rows) {
      assert.equal(e.origin, "semianalysis");
      assert.equal(e.subsidyMultiple, r.multiple, `${e.id}`);
      assert.ok(!e.planRatio && !e.subsidyByMode && !e.ownMeasurement && !e.cacheMiss, `${e.id}: still a plan-ratio row`);
      assert.equal(e.replaced?.origin, "own-measurement", `${e.id}: replaced ${e.replaced?.origin}`);
      assert.ok(e.replaced.subsidy > 0 && Number.isInteger(Math.round(e.replaced.subsidy)), `${e.id}: replaced value`);
      assert.deepEqual(chains[e.rel.chain].steps.map((x) => x.k), ["S4"], `${e.id} steps`);
    }
  }
  // The rule's σ covers SemiAnalysis' Pro ÷ Plus ratio on GPT-6.2 Sol: ln(22.4 / 9.3 / 2) / z80 ≤ P0.
  const r20 = pro.find((r) => r.plan === "ChatGPT Pro 20x" && r.modelId === "gpt-6-2-sol").shared;
  const rPlus = SEMI.records.find((r) => r.plan === "ChatGPT Plus" && r.modelId === "gpt-6-2-sol").shared;
  assert.ok(Math.log(r20 / rPlus / 2) / REL.Z80 <= REL.STEP_SIGMA.P0, `P0 ${REL.STEP_SIGMA.P0} < ${Math.log(r20 / rPlus / 2) / REL.Z80}`);
  assert.equal(REL.STEP_SIGMA.P0, 0.15);
  assert.ok(REL.STEP_SIGMA.P0 < REL.STEP_SIGMA.P1, "P0 (plan name) above P1 (official ratio)");
  // The rule now sets only GPT-6.1 Sol on Pro (no SemiAnalysis value); P0 on 10x / 20x carries the new σ.
  const ruled = entries.filter((e) => e.planRatio);
  assert.deepEqual([...new Set(ruled.map((e) => e.baseModelId))], ["gpt-6-1-sol"]);
  for (const e of ruled.filter((x) => x.planRatio.statedBy)) {
    const st = chains[e.rel.chain].steps.find((x) => x.k === "P0");
    assert.ok(st && st.s === 0.15, `${e.id}: P0 step ${JSON.stringify(st)}`);
  }
});

test("SemiAnalysis: Fable 5.2 values are Fable's half of the weekly limit (FABLE_CAP_SHARE)", () => {
  const fable = SEMI.records.filter((r) => r.fableHalf);
  assert.deepEqual(fable.map((r) => `${r.plan}:${r.multiple}`), ["Claude Max:12.3", "Claude Ultra:12.3"]);
  const app = appWithData();
  const value = (cap) => {
    app.state.fableCap = cap;
    return new Map(app.getAllEntriesResolved().map((r) => [r.id, r.subsidy]));
  };
  const shared = value("shared");
  const own = value("own");
  for (const r of fable) {
    for (const e of semiRows(r.plan, r.modelId)) {
      assert.equal(e.capShare, 0.5, `${e.id} capShare`);
      assert.ok(near(e.subsidyReadings.own, e.subsidyMultiple * 0.5, 1e-4) && e.subsidyMultiple === e.subsidyReadings.shared, `${e.id} readings`);
      if (e.origin === "semianalysis") assert.ok(e.subsidyReadings.own === r.multiple && e.subsidyMultiple === r.shared, `${e.id}: ${JSON.stringify(e.subsidyReadings)}`);
      assert.ok(near(own.get(e.id) / shared.get(e.id), 0.5, 1e-4), `${e.id}: Fable's half setting ${own.get(e.id)} vs whole week ${shared.get(e.id)}`);
    }
  }
  assert.ok(!entries.some((e) => e.plan === "Claude Pro" && e.baseModelId === "claude-fable-5-2"), "SemiAnalysis gives no Claude Pro × Fable value");
});

// Measured model ratio (X1), price ratio (M3 / M3far) and Google same pool (M3pool): docs/RELIABILITY.md
// § Assumptions to test. The rules as revised on SemiAnalysis 2026-12-03.
const chainSigma = (e) => REL.qsum(...chains[e.rel.chain].steps.map((x) => x.s));
const RATIO_FAMS = SEMIM.RATIO_FAMILIES.map((f) => ({ ...f, ratios: SEMIM.modelRatios(SEMI.records, f) }));
const semiCell = (plan, model) => SEMI.records.find((r) => r.plan === plan && r.modelId === model);

test("Measured model ratio: every Claude / Google rule row whose model has a ratio measured on a sibling plan uses it", () => {
  let n = 0;
  for (const fam of RATIO_FAMS) {
    for (const model of fam.ratios.keys()) {
      for (const plan of fam.plans) {
        if (semiCell(plan, model)) continue;
        const rows = semiRows(plan, model);
        const rule = SEMIM.ratioRule(fam.ratios, model, plan);
        const anchor = semiRows(plan, fam.anchorModel)[0];
        if (!rows.length || !rule || !anchor) continue;
        const direct = rows.filter((e) => !REL.chainDerived(chains[e.rel.chain]));
        if (direct.length === rows.length) continue;
        for (const e of rows) {
          const ch = chains[e.rel.chain];
          assert.equal(e.origin, "ratio-transfer", `${e.id}: origin ${e.origin}`);
          assert.ok(near(e.subsidyMultiple, anchor.subsidyMultiple * rule.ratio, 1e-3 * e.subsidyMultiple), `${e.id}: ${e.subsidyMultiple} ≠ ${anchor.subsidyMultiple} × ${rule.ratio}`);
          const x1 = ch.steps.filter((x) => x.k === "X1");
          const ratio = ch.steps.filter((x) => x.k === "ratio");
          assert.ok(x1.length === 1 && x1[0].s === REL.STEP_SIGMA.X1, `${e.id}: X1 ${JSON.stringify(x1)}`);
          assert.ok(ratio.length === 1 && near(ratio[0].s, rule.s, 1e-4), `${e.id}: ratio step ${JSON.stringify(ratio)} vs ${rule.s}`);
          assert.ok(!ch.steps.some((x) => /^M3/.test(x.k)), `${e.id} keeps a price-ratio or same-pool step`);
          assert.match(ch.lines[0], new RegExp(`^Assumed to use the limit at ${rule.ratio.toFixed(2)} × .+'s value per dollar, as SemiAnalysis measured on ${fam.plans.find((p) => p !== plan)}.* Not measured on this plan\\.$`));
          assert.equal(e.measuredRatio?.source, "semianalysis", `${e.id}: measuredRatio`);
          n++;
        }
      }
    }
  }
  // 2026-12-10: Claude Ultra × Haiku 5.5 = Ultra Opus 5.5 × 0.729 (Pro 0.793, Max 0.670).
  const haiku = semiRows("Claude Ultra", "claude-haiku-5-5");
  assert.ok(haiku.length && haiku.every((e) => e.origin === "ratio-transfer" && near(e.measuredRatio.ratio, Math.sqrt((46.7 / 58.9) * (38.4 / 57.3)), 1e-3)), "Claude Ultra × Haiku 5.5 is not the measured ratio");
  assert.ok(n >= haiku.length, `measured-ratio rows: ${n}`);
  assert.ok((relStats.semianalysis?.ratioRule || []).some((x) => x.cell === "Claude Ultra|claude-haiku-5-5"), "stats.reliability.semianalysis.ratioRule");
});

test("Price ratio: M3 0.47 and M3far 0.70 cover SemiAnalysis' misses; no Claude price-ratio row has a measured ratio", () => {
  const S = REL.STEP_SIGMA;
  // Largest miss of the rule's published Claude rows: Max Sonnet 5.5 76.8195× vs 42.1×.
  assert.ok(S.M3 * REL.Z80 >= Math.log(76.8195 / 42.1) - 1e-3, `M3 ${S.M3}`);
  // Fable 5.2 whole week vs the price ratio from Opus 5.5: ×2.38 on Ultra.
  assert.ok(S.M3far * REL.Z80 >= Math.log(58.6 / 24.6) - 1e-3, `M3far ${S.M3far}`);
  let n = 0;
  const measured = new Map(RATIO_FAMS.map((f) => [f.family, f]));
  for (const e of entries) {
    for (const x of chains[e.rel?.chain]?.steps || []) {
      if (x.k === "M3") assert.equal(x.s, S.M3, `${e.id}: M3 ${x.s}`);
      if (x.k === "M3far") assert.equal(x.s, S.M3far, `${e.id}: M3far ${x.s}`);
    }
    const last = chains[e.rel?.chain]?.steps?.filter((x) => REL.TRANSFER_KINDS.has(x.k)).at(-1);
    if (last?.k === "M3" || last?.k === "M3far") n++;
    const fam = /^Claude (Pro|Max|Ultra)$/.test(e.plan) ? measured.get("Claude") : null;
    if (fam && (last?.k === "M3" || last?.k === "M3far")) {
      assert.ok(!SEMIM.ratioRule(fam.ratios, e.baseModelId, e.plan), `${e.id}: price ratio although a ratio was measured on a sibling plan`);
    }
  }
  assert.ok(n > 100, `price-ratio rows: ${n}`);
});

test("Google same pool (M3pool): σ covers ×3; Gemini rows on Google AI plans are measured, measured-ratio or M3pool", () => {
  const S = REL.STEP_SIGMA;
  assert.ok(S.M3pool * REL.Z80 >= Math.log(3) - 1e-3, `M3pool ${S.M3pool}`);
  const g = RATIO_FAMS.find((f) => f.family === "Google AI");
  assert.ok(g.ratios.get("gemini-4-carbon").every((x) => near(x.ratio, 1 / 3, 1e-3)), "Carbon ÷ Neon ≠ 1/3");
  for (const e of entries.filter((x) => /^Google AI\b/.test(x.plan) && /^gemini-/.test(x.baseModelId || "") && x.billing === "subscription" && !x.unmetered)) {
    const steps = chains[e.rel.chain].steps;
    for (const x of steps) assert.ok(x.k !== "M1", `${e.id}: Google same pool as M1`);
    if (!REL.chainDerived(chains[e.rel.chain])) continue;
    const ratio = SEMIM.ratioRule(g.ratios, e.baseModelId, e.plan);
    if (ratio) assert.equal(e.origin, "ratio-transfer", `${e.id}: has a measured ratio, origin ${e.origin}`);
    else assert.ok(steps.some((x) => x.k === "M3pool" && x.s === S.M3pool), `${e.id}: unmeasured Gemini model without M3pool`);
  }
  // T-pool compares against the measured ratio: Carbon ÷ Neon and Sonnet 5.5 ÷ Opus 5.5 no longer fail.
  const pools = (relStats.consistency || []).filter((c) => c.type === "pool");
  for (const c of pools) assert.ok(c.expected > 0, `${JSON.stringify(c)}: no expected ratio`);
  for (const c of pools.filter((x) => /gemini-4-(neon|hydrogen|carbon)/.test(x.a) && /gemini-4-(neon|hydrogen|carbon)/.test(x.b))) assert.equal(c.verdict, "pass", JSON.stringify(c));
  for (const c of pools.filter((x) => [x.a, x.b].sort().join() === "claude-opus-5-5,claude-sonnet-5-5")) assert.equal(c.verdict, "pass", JSON.stringify(c));
});

test("Calibration: each SemiAnalysis Claude / Google cell, left out, falls in the 80% range of the rules", () => {
  const out = [];
  for (const fam of RATIO_FAMS) {
    const priceStep = fam.family === "Google AI" ? "M3pool" : null;
    for (const [model, list] of fam.ratios) {
      for (const { plan } of list) {
        const semi = semiCell(plan, model);
        const anchor = semiRows(plan, fam.anchorModel)[0];
        assert.ok(anchor, `${plan}: no ${fam.anchorModel} row`);
        const sa = chainSigma(anchor);
        // Rule as now defined, without this cell: the ratio measured on the other plans.
        const rule = SEMIM.ratioRule(fam.ratios, model, plan);
        if (rule) {
          const pred = anchor.subsidyMultiple * rule.ratio;
          const s = REL.qsum(sa, rule.s, REL.STEP_SIGMA.X1);
          out.push({ rule: "X1", cell: `${plan} × ${model}`, pred, semi: semi.shared, miss: Math.log(semi.shared / pred), half: REL.Z80 * s });
        }
        // Price ratio / same pool (the rule for a model with no measured ratio): same $ pool, factor 1.
        const k = priceStep || (/fable/.test(model) ? "M3far" : "M3");
        const s = REL.qsum(sa, REL.STEP_SIGMA[k]);
        out.push({ rule: k, cell: `${plan} × ${model}`, pred: anchor.subsidyMultiple, semi: semi.shared, miss: Math.log(semi.shared / anchor.subsidyMultiple), half: REL.Z80 * s });
      }
    }
  }
  assert.ok(out.filter((x) => x.rule === "X1").length >= 13, `cells: ${out.length}`);
  for (const x of out) console.log(`     ${x.rule.padEnd(6)} ${x.cell.padEnd(42)} pred ${x.pred.toFixed(2).padStart(6)} SemiAnalysis ${x.semi.toFixed(1).padStart(5)} miss ×${Math.exp(Math.abs(x.miss)).toFixed(2)} 80% ×${Math.exp(x.half).toFixed(2)}${Math.abs(x.miss) > x.half ? "  MISS" : ""}`);
  const misses = out.filter((x) => Math.abs(x.miss) > x.half);
  assert.deepEqual(misses.map((x) => `${x.rule} ${x.cell}`), [], "SemiAnalysis cells outside the rule's 80% range");
});

// GPT-6.3 Astra (AA 2026-12-11) is its own model; persistent mode is one of its levels (AA: "6 effort levels:
// persistent, max, xhigh, high, medium, and low"; OpenAI: the same gpt-6.3-astra id, "Reasoning effort is fixed
// while Persistent mode is active").
test("GPT-6.3 Astra: its own base model, persistent is its level, Intelligence Index and cost per task are AA's", async () => {
  const { gunzipSync } = await import("node:zlib");
  const snap = JSON.parse(gunzipSync(fs.readFileSync(path.join(ROOT, "data", "aa-api", "models-free.json.gz"))).toString("utf8"));
  const aa = new Map(snap.data.filter((m) => /^gpt-6-3-astra/.test(m.slug)).map((m) => [m.slug, m]));
  assert.ok(aa.size >= 6, `AA snapshot: ${aa.size} GPT-6.3 Astra levels`);
  const rows = entries.filter((e) => e.baseModelId === "gpt-6-3-astra");
  assert.ok(!entries.some((e) => e.baseModelId === "gpt-6-3-astra-persistent"), "Persistent shown as a model of its own");
  assert.ok(!rows.some((e) => e.effort === "default"), "a level-less GPT-6.3 Astra row (Persistent filed as default)");
  const effSlug = (eff) => (eff === "max" ? "gpt-6-3-astra" : `gpt-6-3-astra-${eff}`);
  const efforts = new Set(rows.map((e) => e.effort));
  for (const eff of ["low", "medium", "high", "xhigh", "max", "persistent"]) assert.ok(efforts.has(eff), `no GPT-6.3 Astra ${eff} row`);
  for (const e of rows) {
    const a = aa.get(effSlug(e.effort));
    assert.ok(a, `${e.id}: no AA record ${effSlug(e.effort)}`);
    assert.equal(e.intelligenceIndex, a.evaluations.artificial_analysis_intelligence_index, `${e.id}: II ${e.intelligenceIndex}`);
    assert.ok(near(e.aaCostPerTaskUsd, a.artificial_analysis_intelligence_index_cost.cost_per_task.total_cost, 1e-3), `${e.id}: $/task ${e.aaCostPerTaskUsd}`);
    assert.equal(e.modelCreator, "OpenAI", e.id);
    assert.equal(e.color, "#1f1f1f", `${e.id}: colour ${e.color}`);
    assert.match(e.modelDisplay, /^GPT-6\.3 Astra \((low|medium|high|xhigh|max|persistent)\)$/, e.id);
  }
  // GPT-6.2 Astra stays a model of its own: no 6.3 score or price on its rows, and the reverse.
  const old = entries.filter((e) => e.baseModelId === "gpt-6-2-astra");
  assert.ok(old.length > 0, "no GPT-6.2 Astra rows");
  const astraColor = new Set([...old, ...entries.filter((e) => e.baseModelId === "gpt-6-astra")].map((e) => e.color));
  assert.deepEqual([...astraColor], ["#1f1f1f"], "Astra family colours differ");
  for (const e of old) {
    assert.ok(!/6\.3/.test(e.modelDisplay) && !/6-3/.test(e.aaUrl || ""), `${e.id} carries GPT-6.3 Astra`);
    assert.ok(!(chains[e.rel?.chain]?.anchors || []).some((x) => /gpt-6-3-astra/.test(x)), `${e.id} anchored on GPT-6.3 Astra`);
  }
  for (const e of rows) assert.ok(!/6\.2/.test(e.modelDisplay) && !/6-2-astra/.test(e.aaUrl || ""), `${e.id} carries GPT-6.2 Astra`);
  // Every subscription row has a source line; every ChatGPT row is the successor rule on a GPT-6.2 Astra row of the same plan.
  for (const e of rows.filter((x) => x.billing === "subscription")) {
    const ch = chains[e.rel?.chain];
    assert.ok(ch?.lines?.length && e.sourceNote, `${e.id}: no source`);
  }
});

test("Successor rule: GPT-6.3 Astra on ChatGPT plans = 3 × GPT-6.2 Astra on the plan, M0 step, OpenAI's statement first", () => {
  const app = appWithData();
  const plans = ["ChatGPT Plus", "ChatGPT Pro 10x", "ChatGPT Pro 20x", "ChatGPT Pro 500"];
  const rows = entries.filter((e) => e.baseModelId === "gpt-6-3-astra" && /^ChatGPT\b/.test(e.plan));
  assert.deepEqual([...new Set(rows.map((e) => e.plan))].sort(), [...plans].sort(), "GPT-6.3 Astra ChatGPT plans");
  for (const e of rows) {
    const anchor = entries.find((x) => x.plan === e.plan && x.baseModelId === "gpt-6-2-astra" && x.effort === "medium");
    assert.ok(anchor, `${e.id}: no GPT-6.2 Astra row on ${e.plan}`);
    assert.equal(e.origin, "successor-rule", `${e.id}: origin ${e.origin}`);
    assert.ok(near(e.subsidyMultiple, REL.r4(anchor.subsidyMultiple * 3), 1e-4), `${e.id}: ${e.subsidyMultiple} vs 3 × ${anchor.subsidyMultiple}`);
    assert.deepEqual(e.successor && [e.successor.from, e.successor.ratio, e.successor.statedBy], ["gpt-6-2-astra", 3, "OpenAI"], `${e.id}: successor`);
    assert.match(e.successor.source, /^https:\/\/help\.openai\.com\//, e.id);
    const ch = chains[e.rel.chain];
    const m0 = ch.steps.filter((x) => x.k === "M0");
    assert.equal(m0.length, 1, `${e.id}: M0 steps ${m0.length}`);
    assert.equal(m0[0].s, REL.STEP_SIGMA.M0, `${e.id}: M0 σ`);
    assert.ok(near(e.rel.s, REL.qsum(anchor.rel.s, REL.STEP_SIGMA.M0), 1e-3), `${e.id}: σ_S ${e.rel.s} vs anchor ${anchor.rel.s} + M0`);
    assert.ok(REL.chainDerived(ch) && e.rel.gate === "medium", `${e.id}: not gated as a transfer`);
    assert.equal(ch.lines[0], app.plainSource(ch.lines[0]), `${e.id}: first line rewritten by plainSource`);
    assert.match(ch.lines[0], /^Assumed to be 3 × GPT-6\.2 Astra on this plan, as OpenAI states .* Not measured for this model on this plan\.$/, e.id);
    // Our Plus measurement reaches GPT-6.3 Astra only through the stated ratio: no measurement fields on the row.
    assert.ok(!e.subsidyByMode && !e.cacheMiss && !e.ownMeasurement && !e.planRatio, `${e.id} took a measurement's fields`);
    // Priors' preliminary 3× of its own GPT-6.2 Astra reading is the same statement: replaced, not pooled.
    if (e.replaced) assert.equal(e.replaced.origin, "priors-preliminary", `${e.id}: replaced ${e.replaced.origin}`);
    assert.ok(!e.pooled && !e.confirmedBy, `${e.id}: pooled with a copy of the same rule`);
  }
  // No other plan × GPT-6.3 Astra row borrows a ChatGPT value.
  for (const e of entries.filter((x) => x.baseModelId === "gpt-6-3-astra" && !/^ChatGPT\b/.test(x.plan))) {
    assert.ok(e.origin !== "successor-rule" && !(chains[e.rel?.chain]?.steps || []).some((x) => x.k === "M0"), `${e.id}: successor rule off ChatGPT`);
  }
});

test("Own measurement: other models' Pro rows and every non-ChatGPT plan keep their own values", () => {
  const own = entries.filter((e) => e.subsidyByMode || e.origin === "own-measurement" || e.ownMeasurement || e.cacheMiss);
  assert.deepEqual(
    [...new Set(own.map((e) => `${e.plan}|${e.baseModelId}`))].sort(),
    [...OWN_CELLS.map((c) => `${c.plan}|${c.siteModelId}`), ...new Set(PRO_ROWS.map((e) => `${e.plan}|${e.baseModelId}`))].sort()
  );
  for (const e of entries.filter((x) => !/^ChatGPT\b/.test(x.plan))) {
    assert.ok(!e.cacheMiss && !e.subsidyByMode && !e.ownMeasurement && !e.planRatio, `${e.id}: a ChatGPT measurement on another plan`);
    assert.ok(!chains[e.rel.chain].lines.some((l) => /Measured with Codex|every kind of token/.test(l)), `${e.id} cites our measurement`);
  }
  // Their token-mix σ is the vendor's own, not the ChatGPT terms.
  const ws = REL.tokenWeightSigma(OWN_TOKEN);
  for (const e of entries.filter((x) => /^(Cursor|GitHub Copilot|GLM)\b/.test(x.plan) && x.billing === "subscription" && !x.unmetered)) assert.ok(near(e.rel.w.task, 0.05, 1e-9) && e.rel.w.task !== ws, `${e.id} w.task ${e.rel.w.task}`);
  for (const e of entries.filter((x) => /^(Google AI|SuperGrok|Kimi|MiniMax)\b/.test(x.plan) && x.billing === "subscription" && !x.unmetered)) assert.ok(near(e.rel.w.task, 0.15, 1e-9), `${e.id} w.task ${e.rel.w.task}`);
  // Pro rows of models we have not measured on Plus keep their upstream value and chain.
  const measured = new Set(OWN_CELLS.map((c) => c.siteModelId));
  const otherPro = entries.filter((e) => /^ChatGPT Pro/.test(e.plan) && !measured.has(e.baseModelId));
  assert.ok(otherPro.length > 30, `${otherPro.length} other Pro rows`);
  for (const e of otherPro) {
    assert.ok(!e.subsidyByMode && !e.cacheMiss && !e.planRatio && e.origin !== "own-measurement", `${e.id} took the Plus measurement`);
    assert.ok(!chains[e.rel.chain].lines.some((l) => /our ChatGPT Plus measurement/.test(l)), `${e.id} cites our measurement`);
    assert.ok(!(chains[e.rel.chain].anchors || []).some((x) => /own-measurement/.test(x)), `${e.id} anchored on the Plus measurement`);
  }
  // Page side: rows without subsidyByMode get subsidyMultiple × billing scale × mix factors in every metric.
  const rawById = new Map(entries.map((e) => [e.id, e]));
  const app = appWithData();
  for (const m of OWN_MODES) {
    app.state.costMode = m;
    for (const r of app.getAllEntriesResolved()) {
      if (r.subsidyByMode || r.isApi || r.unmetered || r.subsidyReadings || !(r.subsidyMultiple > 0)) continue;
      const raw = rawById.get(r.id);
      const scale = raw.priceUsd > 0 && raw.priceUsdMonthly > 0 ? raw.priceUsd / raw.priceUsdMonthly : 1;
      const f = (r.quotaMix?.[m]?.f ?? 1) * (r.clientFactor?.[m]?.f ?? 1);
      assert.ok(near(r.subsidy, r.subsidyMultiple * scale * f, 1e-9), `${m}: ${r.id} subsidy ${r.subsidy} ≠ ${r.subsidyMultiple} × ${scale} × ${f}`);
      assert.equal(app.subsidySources(r).some((l) => /re-sends|not confirmed/.test(l)), false, `${m}: ${r.id} shows the miss sentence`);
    }
  }
});

test("Own measurement: public JSON carries no identifying fields", () => {
  const files = fs.readdirSync(MEAS_DIR).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 7, `files: ${files}`);
  for (const schema of ["ai-plan-value.quota-token-weights/1", "ai-plan-value.quota-miss-shares/1"]) assert.ok(MEAS_ALL.some((m) => m.schema === schema), `no ${schema} file`);
  const BAD_KEY = /account.?id|session|user|email|path|cwd|home|host|prompt|resets?at|^start$|^end$|generatedAt|hash|token.?id|org/i;
  const BAD_VAL = /\/home\/|\/Users\/|[A-Za-z]:\\|@|\b[0-9a-f]{8}-[0-9a-f]{4}-|\d{4}-\d{2}-\d{2}T\d{2}:|\bsk-|meow/i;
  const walk = (o, where) => {
    if (Array.isArray(o)) return o.forEach((x, i) => walk(x, `${where}[${i}]`));
    if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) {
        assert.ok(!BAD_KEY.test(k), `${where}.${k}: identifying key`);
        walk(v, `${where}.${k}`);
      }
      return;
    }
    if (typeof o === "string") assert.ok(!BAD_VAL.test(o), `${where}: identifying value ${o}`);
  };
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(path.join(MEAS_DIR, f), "utf8"));
    walk(j, f);
    if (j.schema === "ai-plan-value.quota-measurement/1") {
      for (const k of ["plan", "model", "effort", "harness", "harnessVersion", "date", "meter", "tokens", "apiUsd", "usdPerPp", "subsidy", "flags", "verdict", "appliesTo"]) assert.ok(j[k] != null, `${f} lacks ${k}`);
      assert.ok(Array.isArray(j.subsidy.ci95) && j.subsidy.ci95[0] < j.subsidy.est && j.subsidy.est < j.subsidy.ci95[1], `${f} subsidy CI`);
    }
    if (j.schema === "ai-plan-value.quota-token-weights/1") {
      for (const k of ["plan", "model", "harness", "status", "sets", "date", "prices", "runs", "weights", "usdPerPp", "cells"]) assert.ok(j[k] != null, `${f} lacks ${k}`);
      for (const c of j.cells) for (const k of ["plan", "model", "siteModelId", "usdPerPp", "subsidy", "basis", "date"]) assert.ok(c[k] != null, `${f} cell lacks ${k}`);
    }
    if (j.schema === "ai-plan-value.quota-miss-shares/1") {
      for (const k of ["plan", "harness", "definition", "meterWeight", "apiBilling", "runs"]) assert.ok(j[k] != null, `${f} lacks ${k}`);
      for (const r of j.runs) for (const k of ["tag", "model", "siteModelId", "date", "calls", "apiUsd", "missUsd", "missShare"]) assert.ok(r[k] != null, `${f} run lacks ${k}`);
    }
  }
});

test("Methodology names our ChatGPT Plus measurement and links the kit", () => {
  const dlg = html.match(/<dialog id="methodDialog"[\s\S]*?<\/dialog>/)?.[0] || "";
  assert.ok(/Subsidies: Real API Pricing, Priors, SemiAnalysis and <span id="methodOwnMeasurement">our own measurements<\/span>/.test(dlg), "Methodology lacks the measurement sentence");
  assert.ok(
    dlg.includes('Have some spare inference this week? Consider contributing by using our <a id="contributeLink" href="https://github.com/melo-foundation/ai-plan-value/tree/main/kits" target="_blank" rel="noopener noreferrer">subsidy measuring kit</a>.'),
    "Methodology lacks the kit line"
  );
});

const KITS_DIR = path.join(ROOT, "kits");

test("kits: README index and Codex README exist", () => {
  for (const rel of ["kits/README.md", "kits/codex/README.md"]) assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} missing`);
});

test("kits: no personal paths, account names or private repo names", () => {
  const BAD = /\/home\/meow|meowous3|claude-quota-weights/i;
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return d.name === "results" ? [] : walk(p);
      return [p];
    });
  for (const f of walk(KITS_DIR)) {
    const m = fs.readFileSync(f, "utf8").match(BAD);
    assert.ok(!m, `${path.relative(ROOT, f)} contains ${m?.[0]}`);
  }
});

test("kits: the Methodology kit link points at a folder in this repo", () => {
  const m = html.match(/href="https:\/\/github\.com\/melo-foundation\/ai-plan-value\/tree\/main\/([^"]+)"/);
  assert.ok(m, "no tree/main link in index.html");
  const dir = path.join(ROOT, m[1]);
  assert.ok(fs.existsSync(dir) && fs.statSync(dir).isDirectory(), `${m[1]} is not a folder`);
});

test("kits: quota-measurement issue form has name and body", () => {
  const p = path.join(ROOT, ".github", "ISSUE_TEMPLATE", "quota-measurement.yml");
  assert.ok(fs.existsSync(p), "quota-measurement.yml missing");
  const y = fs.readFileSync(p, "utf8");
  assert.match(y, /^name:\s*\S/m, "no name:");
  assert.match(y, /^body:\s*$/m, "no body:");
  for (const id of ["plan", "harness", "model", "effort", "result", "unusual"]) assert.match(y, new RegExp(`^\\s+id:\\s*${id}\\s*$`, "m"), `no field ${id}`);
});

// ---- kits/NEEDED.md (scripts/measurement-needs.mjs) ----
const MN = await import("./measurement-needs.mjs");
const NEEDED_FILE = path.join(ROOT, "kits", "NEEDED.md");
const neededRows = (md) =>
  md
    .split("\n")
    .filter((l) => /^\| \d+ \|/.test(l))
    .map((l) => {
      const c = l.split(/(?<!\\)\|/).slice(1, -1).map((x) => x.trim().replace(/\\\|/g, "|"));
      return { rank: +c[0], plan: c[1], harness: c[2], why: c[3], first: c[4], kit: c[5] };
    });

test("Most needed: generator is deterministic and kits/NEEDED.md is current", () => {
  const a = MN.renderNeeded(dataset);
  const b = MN.renderNeeded(structuredClone(dataset));
  assert.equal(a, b, "two runs differ");
  const shuffled = structuredClone(dataset);
  shuffled.entries.reverse();
  shuffled.stats.reliability.consistency.reverse();
  assert.equal(MN.renderNeeded(shuffled), a, "output depends on entry order");
  assert.ok(fs.existsSync(NEEDED_FILE), "kits/NEEDED.md missing (node scripts/measurement-needs.mjs)");
  // In CI the refresh has just regenerated it from this build. Locally, the committed file may come from a newer CI build than the committed combined.json.
  if (process.env.CI) assert.equal(fs.readFileSync(NEEDED_FILE, "utf8"), a, "kits/NEEDED.md is stale (node scripts/measurement-needs.mjs)");
  const rows = neededRows(a);
  assert.ok(rows.length >= 10, `only ${rows.length} plans listed`);
  rows.forEach((r, i) => assert.equal(r.rank, i + 1, "ranks are not 1..n"));
  assert.equal(new Set(rows.map((r) => r.plan)).size, rows.length, "a plan is listed twice");
  for (const r of rows) assert.ok(r.why && r.first && r.kit, `empty cell on ${r.plan}`);
});

test("Most needed: every plan with a disagreement fail is listed with its model", () => {
  const rows = neededRows(fs.readFileSync(NEEDED_FILE, "utf8"));
  const byPlan = new Map(rows.map((r) => [r.plan, r]));
  const fails = (dataset.stats.reliability.consistency || []).filter((c) => c.verdict === "fail");
  const chainOf = new Map(Object.entries(dataset.stats.chains).map(([k, v]) => [k, v.entity]));
  for (const c of fails) {
    const e = entries.find((x) => MN.isDefaultVisible(x) && chainOf.get(x.rel?.chain) === c.flagged);
    if (e?.discontinued) continue; // leaving the plan: excluded from the list on purpose
    const plan = MN.planGroup(e ? e.plan : c.q || c.p);
    const r = byPlan.get(plan);
    assert.ok(r, `${plan} (flagged ${c.flagged}) missing from kits/NEEDED.md`);
    assert.match(r.why, /sources disagree/, `${plan}: no "sources disagree"`);
  }
});

test("Models leaving a plan (data/discontinued.json) say so, keep their confidence, and are left out of Most needed", () => {
  const disc = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "discontinued.json"), "utf8")).items;
  const md = fs.readFileSync(NEEDED_FILE, "utf8");
  const builtOn = String(dataset.generatedAt).slice(0, 10);
  for (const d of disc) {
    const rows = entries.filter((e) => new RegExp(d.plans).test(e.plan) && d.models.includes(e.baseModelId));
    // From the date the rows are gone, and no cross-plan check names them.
    if (builtOn >= d.date) {
      assert.equal(rows.length, 0, `${d.models.join(", ")} still on ${d.family} after ${d.date}`);
      assert.ok(!(relStats.consistency || []).some((q) => [q.a, q.b].some((m) => d.models.some((x) => String(m).startsWith(x)))), `a cross-plan check still names ${d.models.join(", ")}`);
      continue;
    }
    assert.ok(rows.length > 0, `no rows for ${d.models.join(", ")}`);
    for (const e of rows) {
      assert.ok(e.discontinued, `${e.id} not marked`);
      assert.ok(chains[e.rel.chain].lines.some((l) => /discontinued on/.test(l)), `${e.id} has no discontinued line`);
    }
    for (const m of d.models) {
      const name = rows.find((e) => e.baseModelId === m)?.modelDisplay?.replace(/\s*\(.*$/, "");
      if (name) assert.ok(!md.split("\n").some((l) => /^\| \d+ \| Google AI/.test(l) && l.includes(`| ${name} |`)), `${name} still the model to measure first`);
    }
  }
});

test("Most needed: plans with a kit link to it; the rest say No kit yet", () => {
  const rows = neededRows(fs.readFileSync(NEEDED_FILE, "utf8"));
  let linked = 0;
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const r of rows) {
    const f = MN.familyOf(r.plan);
    // a plan with a kit also links the site's Contribute dialog, preselected on the plan (and its default model)
    const contribute = `${reEsc(` · [Contribute](${MN.CONTRIBUTE_URL}${MN.planSlug(r.plan)}`)}\\)`;
    if (f?.kit) {
      linked++;
      assert.match(r.kit, new RegExp(`^${reEsc(`[Kit: ${f.kit.name}](${f.kit.href})`)}( · untested)?${contribute}$`), `${r.plan}: kit cell ${r.kit}`);
      assert.ok(fs.existsSync(path.join(ROOT, "kits", f.kit.href)), `${f.kit.href} does not exist`);
    } else if (MN.kitRegistry().some((k) => k.re.test(r.plan))) {
      linked++;
      const m = new RegExp(`^\\[Kit: [^\\]]+\\]\\(([^)]+)\\)( · untested)?${contribute}$`).exec(r.kit);
      assert.ok(m, `${r.plan}: kit cell ${r.kit}`);
      assert.ok(fs.existsSync(path.join(ROOT, "kits", m[1])), `${m[1]} does not exist`);
    } else if (f?.notNeeded) assert.match(r.kit, /^Not needed/, `${r.plan}: kit cell ${r.kit}`);
    else assert.match(r.kit, /^No kit yet/, `${r.plan}: kit cell ${r.kit}`);
  }
  assert.ok(rows.some((r) => r.plan === "ChatGPT Plus" && /Kit: Codex/.test(r.kit)), "ChatGPT Plus row has no Codex kit link");
  assert.ok(rows.some((r) => /^Claude /.test(r.plan) && /Kit: Claude Code/.test(r.kit)), "no Claude row links the Claude Code kit");
  assert.ok(linked > 0);
  const idx = fs.readFileSync(path.join(ROOT, "kits", "README.md"), "utf8");
  assert.match(idx, /\[Most needed\]\(NEEDED\.md\)/, "kits/README.md has no Most needed link");
  assert.match(idx, /\(METHODS\.md\)/, "kits/README.md has no METHODS.md link");
});

test("Most needed: a plan never measured, with a value from a rule, ranks above every measured plan", () => {
  const { plans } = MN.rankPlans(dataset);
  const listed = plans.filter((p) => !p.priced);
  const never = listed.filter((p) => p.neverMeasured);
  assert.ok(never.length > 0, "no never-measured plan");
  const lastNever = Math.max(...never.map((p) => listed.indexOf(p)));
  const firstOther = listed.findIndex((p) => !p.neverMeasured);
  assert.ok(lastNever < firstOther, "a measured plan ranks above a never-measured one");
  for (const p of never) assert.match(p.reasons[0], /^never measured: values from /, `${p.plan}: ${p.reasons[0]}`);
  // ChatGPT Pro 10x / 20x / 500: SemiAnalysis measured GPT-6.2 Sol and Astra on each plan, so none is never-measured.
  // The borrowed reason names the model to measure first and its source. Which model that is moves with each
  // release (GPT-6.1 Sol until GPT-6.3 Astra arrived on 2026-12-14), so it is read from rankPlans, not named here.
  for (const plan of ["ChatGPT Pro 10x", "ChatGPT Pro 20x", "ChatGPT Pro 500"]) {
    const p = listed.find((x) => x.plan === plan);
    assert.ok(p && !p.neverMeasured, `${plan} is never-measured`);
    const bor = p.reasons.find((r) => /^\d+ of \d+ models borrowed; |^borrowed from /.test(r));
    assert.ok(bor, `${plan}: no borrowed reason: ${p.reasons.join(" | ")}`);
    if (p.first && !bor.startsWith("borrowed from")) assert.ok(bor.includes(`; ${p.first} from `), `${plan}: borrowed reason doesn't name ${p.first}: ${bor}`);
    // Rows still carried by the Plus × 2 rule word it as the plan name's ratio (Pro 10x / 20x) or a rule (Pro 500).
    const rule = plan === "ChatGPT Pro 500" ? "the Plus × 2 rule" : "the Plus × 2 ratio in the plan name";
    const ruled = entries.filter((e) => e.plan === plan && e.rel && chains[e.rel.chain]?.steps?.some((x) => /^ChatGPT Plus × 2\b/.test(x.t)));
    assert.ok(ruled.length > 0, `${plan}: no row from the Plus × 2 rule`);
    for (const e of ruled) assert.equal(MN.planRuleText(chains[e.rel.chain], new Map(), plan), rule, `${e.id}: rule wording`);
  }
  const table = neededRows(MN.renderNeeded(dataset)).map((r) => r.why).join("\n");
  assert.ok(!/every source gives|\.\s|measurement:/.test(table), "a sources sentence is quoted in What's wrong");
});

test("Rule-derived rows say they are an assumption not measured on this plan", () => {
  const app = appWithData();
  for (const e of entries) {
    if (!MN.isDefaultVisible(e)) continue;
    const ch = chains[e.rel?.chain];
    if (!ch || !REL.chainDerived(ch)) continue;
    const plain = ch.lines.map(app.plainSource);
    assert.ok(plain.some((l) => /Not measured (on this plan|for this model)/.test(l)), `${e.id}: no "Not measured" line: ${plain.join(" | ")}`);
    for (const l of plain) assert.ok(!/every source gives|all sources give/i.test(l), `${e.id}: rule stated as a fact: ${l}`);
  }
});

test("Priors rows that are a fixed multiple of a sibling plan carry the sibling's chain plus a P2 step", () => {
  const relayed = entries.filter((e) => chains[e.rel?.chain]?.steps.some((x) => x.t === "Priors plan ratio"));
  assert.ok(relayed.length > 0, "no relayed Priors row");
  for (const e of relayed) {
    const ch = chains[e.rel.chain];
    assert.equal(e.origin, "priors-repo", e.id);
    assert.equal(ch.steps.at(-1).k, "P2", `${e.id}: the plan step is not last`);
    assert.match(ch.lines[0], / × [\d.]+ \(Priors plan ratio\)$/, e.id);
    assert.ok(ch.anchors.length > 0 && e.rel.sd === true, `${e.id}: no anchor or not marked derived`);
  }
  for (const plan of ["ChatGPT Pro 10x", "ChatGPT Pro 500"]) assert.ok(relayed.some((e) => e.plan === plan), `${plan}: no relayed row`);
  // X Plus / X Ultra: Priors 2026-11-30 gave them as a fixed multiple of SuperGrok (relayed); since 2026-12-07 they
  // are a fixed multiple of Priors' own X Premium, which is no first-hand anchor. Relayed exactly when the value
  // over SuperGrok is one ratio for every shared Grok model.
  const superGrok = new Map(entries.filter((e) => e.plan === "SuperGrok" && e.billing === "subscription").map((e) => [e.modelId, e]));
  const relayRef = (a) => a.replaced?.subsidy ?? a.pooled?.priors ?? a.subsidyMultiple;
  for (const plan of ["X Plus", "X Ultra"]) {
    const rows = entries.filter((e) => e.plan === plan && e.origin === "priors-repo" && superGrok.has(e.modelId));
    const bases = new Set(rows.map((e) => e.baseModelId || e.modelId));
    const lr = rows.map((e) => Math.log(e.subsidyMultiple / relayRef(superGrok.get(e.modelId))));
    const fixed = bases.size >= 2 && Math.max(...lr) - Math.min(...lr) <= Math.log(1.002);
    assert.equal(relayed.some((e) => e.plan === plan), fixed, `${plan}: relayed ≠ fixed multiple of SuperGrok (${lr.map((x) => Math.exp(x).toFixed(4)).join(", ")})`);
  }
  // Official quota tables give fixed ratios by design: never treated as a relayed ratio.
  assert.ok(!relayed.some((e) => /^(MiMo|GLM|Ollama|OpenCode)\b/.test(e.plan)), "an official quota table was treated as a relay");
});

test("X Subscription: X Super and X Ultra follow xAI's stated multiples of X Premium; X Plus runs at medium effort only", () => {
  // docs.grok.com/x-subscription/pricing: weekly usage Plus base, Premium 4x, Super 15x, Ultra 50x.
  const prem = new Map(entries.filter((e) => e.plan === "X Premium" && e.billing === "subscription").map((e) => [e.modelId, e]));
  for (const [plan, usage, fee] of [["X Super", 15 / 4, 100], ["X Ultra", 50 / 4, 200]]) {
    for (const e of entries.filter((x) => x.plan === plan && x.billing === "subscription")) {
      const p = prem.get(e.modelId);
      assert.ok(p, `${e.id}: no X Premium row for ${e.modelId}`);
      assert.equal(e.origin, "ratio-transfer", `${e.id}: not from xAI's stated ratio`);
      assert.deepEqual(e.statedPlanRatio, { from: "X Premium", ratio: Number(((usage * p.priceUsd) / fee).toFixed(4)), statedBy: "xAI" }, e.id);
      assert.ok(Math.abs(e.subsidyMultiple / p.subsidyMultiple - (usage * p.priceUsd) / fee) < 0.002, `${e.id}: ${e.subsidyMultiple} vs X Premium ${p.subsidyMultiple}`);
      assert.equal(e.priceUsd, fee, e.id);
    }
  }
  // "On Plus ... Fast is off, effort is medium": no other reasoning level on X Plus.
  const plus = entries.filter((e) => e.plan === "X Plus" && e.billing === "subscription");
  assert.ok(plus.every((e) => e.effort === "medium"), `X Plus efforts: ${[...new Set(plus.map((e) => e.effort))].join(", ")}`);
});

test("X Subscription: X Premium and X Super are their own plans, not duplicates of SuperGrok at the same fee", () => {
  const flags = { isOffPeak: false, isLegacy: false };
  // Same seller, fee and model: before the fix X Premium ($30) and X Super ($100) took SuperGrok's and
  // SuperGrok Plus's key, so Priors' rows for them were dropped as Fei2411 duplicates.
  assert.notEqual(RD.planVendorFeeKey("X Premium", "xAI", 30, "grok-4-7", flags), RD.planVendorFeeKey("SuperGrok", "xAI", 30, "grok-4-7", flags));
  assert.notEqual(RD.planVendorFeeKey("X Super", "xAI", 100, "grok-4-7", flags), RD.planVendorFeeKey("SuperGrok Plus", "xAI", 100, "grok-4-7", flags));
  assert.equal(RD.planVendorFeeKey("SuperGrok", "xAI", 30, "grok-4-7", flags), RD.planVendorFeeKey("SuperGrok", "xAI", 30, "grok-4-7", flags));
  // Priors gives X Plus and X Ultra as multiples of its X Premium measurement: when they show, X Premium shows too.
  const plans = new Set(entries.filter((e) => e.origin === "priors-repo").map((e) => e.plan));
  if (plans.has("X Plus") || plans.has("X Ultra")) assert.ok(plans.has("X Premium"), "Priors X Plus / X Ultra rows show but X Premium does not");
});

test("Most needed: plain wording, no personal paths, names or emails", () => {
  for (const rel of ["kits/NEEDED.md", "kits/METHODS.md", "kits/README.md", "scripts/measurement-needs.mjs"]) {
    const t = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const bad = t.match(/\/home\/[a-z]|\/Users\/[A-Za-z]|meowous3|claude-quota-weights|[\w.+-]+@[\w-]+\.[\w.]+/i);
    assert.ok(!bad || /noreply/.test(bad[0]), `${rel} contains ${bad?.[0]}`);
  }
  const md = fs.readFileSync(NEEDED_FILE, "utf8");
  const table = neededRows(md).map((r) => r.why).join("\n");
  assert.ok(!/σ|\bpp\b|\b(S[1-7]|P[12]|X1|T45|T90)\b|sigma/i.test(table), "What's wrong uses σ, pp or step codes");
});

test("Most needed: refresh writes kits/NEEDED.md and CI commits it with the ledger", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "refresh-data.mjs"), "utf8");
  assert.match(src, /writeNeeded\(payload\)/, "refresh-data.mjs does not call writeNeeded");
  const step = workflowYml.split(/\n      - name: /).find((s) => /^Commit reliability history/.test(s)) || "";
  assert.match(step, /N=kits\/NEEDED\.md/, "commit step does not name kits/NEEDED.md");
  assert.match(step, /git -C \/tmp\/hist-wt add "\$N"/, "commit step does not add kits/NEEDED.md");
});

// ---- kits/status.json, smoke check, Kit check issue form ----
const KS = await import("./kit-status.mjs");
const KIT_STATUS = KS.loadStatus();
const { ADAPTERS: API_ADAPTERS } = await import("../kits/api-plan/scripts/adapters.mjs");
const { ADAPTERS: HARNESS_ADAPTERS } = await import("../kits/harness/scripts/adapters/index.mjs");
const CODEX_PLANS = await import("../kits/codex/scripts/plans.mjs");
const SMOKE = await import("../kits/lib/smoke.mjs");

test("kit status: kits/status.json lists every kit adapter, with date and evidence when tested", () => {
  const API = API_ADAPTERS;
  const HARNESS = HARNESS_ADAPTERS;
  const { PLANS, planFee } = CODEX_PLANS;
  const keys = (k) => Object.keys(KIT_STATUS.kits[k].adapters).sort();
  assert.equal(KIT_STATUS.schema, "kit-status/1");
  assert.deepEqual(Object.keys(KIT_STATUS.kits).sort(), ["api-plan", "claude-code", "codex", "harness"]);
  assert.deepEqual(keys("claude-code"), ["max", "pro", "team", "ultra"]);
  assert.deepEqual(keys("codex"), PLANS.filter((p) => planFee(p) != null).map((p) => p.id).sort());
  assert.deepEqual(keys("api-plan"), Object.keys(API).sort());
  assert.deepEqual(keys("harness"), Object.keys(HARNESS).sort());
  for (const [kit, k] of Object.entries(KIT_STATUS.kits)) {
    assert.ok(fs.existsSync(path.join(ROOT, k.readme)), `${kit}: ${k.readme} missing`);
    for (const [id, e] of Object.entries(k.adapters)) {
      assert.ok(["tested", "untested"].includes(e.status), `${kit}/${id}: status ${e.status}`);
      if (e.status === "tested") {
        assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/, `${kit}/${id}: date`);
        assert.ok(e.evidence, `${kit}/${id}: no evidence`);
        const dir = /^(data\/[\w./-]+\/)/.exec(e.evidence)?.[1] || /^(data\/[\w-]+\/[\w-]+)\//.exec(e.evidence)?.[1];
        assert.ok(dir && fs.existsSync(path.join(ROOT, dir)), `${kit}/${id}: evidence path ${dir} missing`);
      } else assert.equal(e.date, null, `${kit}/${id}: untested with a date`);
    }
  }
  assert.equal(KIT_STATUS.kits.codex.adapters.plus.status, "tested");
  for (const f of ["chatgpt-plus-gpt-6-2-sol-agentic.json", "chatgpt-plus-gpt-6-2-sol-single-prompt.json", "chatgpt-plus-gpt-6-2-sol-compare.json"]) {
    assert.ok(KIT_STATUS.kits.codex.adapters.plus.evidence.includes(f), f);
    assert.ok(fs.existsSync(path.join(ROOT, "data", "quota-measurements", f)), f);
  }
  // Only real kit runs count: seed files converted from outside sources ("seed": true) do not.
  const dir = path.join(ROOT, "data", "quota-weights", "submissions", "anthropic");
  const kitRuns = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).filter((f) => !fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).some((l) => { try { return JSON.parse(l).seed === true; } catch { return false; } }));
  // Per plan: tested needs a real kit run on that plan (a non-seed submission, or a recorded probe --ping)
  for (const [id, cc] of Object.entries(KIT_STATUS.kits["claude-code"].adapters)) {
    if (cc.status !== "tested") continue;
    assert.ok(kitRuns.length > 0 || /probe --ping/.test(cc.evidence || ""), `claude-code/${id}: tested without a kit run`);
    assert.match(cc.evidence, new RegExp(`Claude ${id[0].toUpperCase()}${id.slice(1)}`), `claude-code/${id}: evidence is not from this plan`);
  }
});

test("kit status: README Status cells match kits/status.json (node scripts/kit-status.mjs)", () => {
  const all = KS.renderAll(KIT_STATUS);
  for (const [rel, v] of Object.entries(all)) {
    assert.equal(v.current, v.rendered, `${rel}: Status cells are stale (node scripts/kit-status.mjs)`);
    assert.ok(v.filled > 0, `${rel}: no Status cells`);
  }
  assert.equal(all["kits/harness/README.md"].filled, Object.keys(KIT_STATUS.kits.harness.adapters).length, "a harness without a Status cell");
  assert.equal(all["kits/api-plan/README.md"].filled, Object.keys(KIT_STATUS.kits["api-plan"].adapters).length, "a provider without a Status cell");
  assert.equal(all["kits/codex/README.md"].filled, Object.keys(KIT_STATUS.kits.codex.adapters).length, "a Codex plan without a Status cell");
  const idx = fs.readFileSync(path.join(ROOT, "kits", "README.md"), "utf8");
  assert.match(idx, /\| \[Claude Code\]\([^)]*\) \| .* \| Tested: Ultra \(2026-11-28\)\. Untested: Pro, Max, Team \|/);
  assert.match(idx, /\| \[Codex CLI\]\([^)]*\) \| .* \| Tested: Plus \(2026-11-27\)\. Untested: Pro 10x, Pro 20x, Pro 500 \|/);
  for (const h of KS.harnessPages()) {
    assert.equal(all[h.readme]?.filled, 1, `${h.readme}: not exactly one Status line`);
    const want = KS.cellText(KS.entryOf(KIT_STATUS, "harness", h.id));
    assert.match(all[h.readme].current, new RegExp(`^Status: ${want.replace(/[()]/g, "\\$&")}$`, "m"), `${h.readme}: Status line`);
  }
  // a flipped status changes the tool page, the harness README table and the index
  const flipped = structuredClone(KIT_STATUS);
  flipped.kits.harness.adapters.grok = { status: "tested", date: "2026-12-01", evidence: "x" };
  const re = KS.renderAll(flipped);
  assert.match(re["kits/harness/grok.md"].rendered, /^Status: Tested \(2026-12-01\)$/m);
  assert.match(re["kits/harness/gemini.md"].rendered, /^Status: Untested$/m);
  assert.match(re["kits/harness/README.md"].rendered, /\| \[Grok Build\]\(grok\.md\) \| `grok` \| Tested \(2026-12-01\) \|/);
  assert.match(re["kits/README.md"].rendered, /\| \[Grok Build\]\(harness\/grok\.md\) \| .* \| Tested \(2026-12-01\) \|/);
});

const { VENDORS: BILLING_VENDORS } = await import("../kits/lib/billing/vendors.mjs");
test("billing status: kits/status.json lists every billing-check vendor and tool; kit pages and the Billing assumptions table show it; a received result marks one tested", () => {
  const VENDORS = BILLING_VENDORS;
  const B = KIT_STATUS.billing;
  assert.deepEqual(Object.keys(B).sort(), Object.keys(VENDORS).sort());
  for (const v of Object.values(VENDORS)) {
    assert.equal(B[v.id].name, v.name, `${v.id}: name`);
    assert.deepEqual(Object.keys(B[v.id].tools).sort(), (v.id === "openai" ? [...v.tools, "codex"] : v.tools).sort(), `${v.id}: tools`);
    for (const [t, e] of Object.entries(B[v.id].tools)) {
      assert.ok(["tested", "untested"].includes(e.status), `${v.id}/${t}: status`);
      if (e.status === "tested") assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(e.date) && e.verdict && e.evidence, `${v.id}/${t}: date, verdict, evidence`);
      else assert.deepEqual([e.date, e.verdict], [null, null], `${v.id}/${t}: untested with a date or verdict`);
    }
  }
  const all = KS.renderAll(KIT_STATUS);
  for (const [rel, n] of [["kits/README.md", Object.keys(VENDORS).length], ["kits/api-plan/README.md", 11], ["kits/harness/README.md", 2], ["kits/claude-code/README.md", 1], ["kits/codex/README.md", 1], ["docs/RELIABILITY.md", 12]]) {
    assert.equal(all[rel].billingFilled, n, `${rel}: billing status cells`);
    assert.equal(all[rel].current, all[rel].rendered, `${rel}: billing status is stale (node scripts/kit-status.mjs)`);
  }
  // a received result marks the vendor and tool tested; every page and the Billing assumptions row follow
  const result = { schema: "kit-billing-check/1", vendor: "deepseek", tool: "api", date: "2026-12-02", verdicts: { total: { verdict: "matches", byPct: 1.2, reason: null } } };
  const m = KS.markBillingTested(KIT_STATUS, result);
  assert.deepEqual(m.entry, { status: "tested", date: "2026-12-02", verdict: "matches +1.2%", evidence: "billing-check result deepseek · api · 2026-12-02" });
  const re = KS.renderAll(m.status);
  assert.match(re["kits/README.md"].rendered, /^\| `deepseek` \| .* \| Tested \(2026-12-02\) \|$/m);
  assert.match(re["kits/api-plan/README.md"].rendered, /^\| `deepseek` \| .* \| Tested \(2026-12-02\) \|$/m);
  assert.match(re["docs/RELIABILITY.md"].rendered, /^\| DeepSeek \| .* \| tested 2026-12-02: matches \+1\.2% \| `api-plan\.mjs billing-check --vendor deepseek` \|$/m);
  assert.match(re["docs/RELIABILITY.md"].rendered, /^\| StepFun \| .* \| untested \|/m);
  const cc = KS.markBillingTested(KIT_STATUS, { ...result, vendor: "anthropic", tool: "api", verdicts: { total: { verdict: "billed_higher", byPct: 7, reason: null } } });
  assert.match(KS.renderAll(cc.status)["kits/claude-code/README.md"].rendered, /^Billing check status: Tested: api \(2026-12-02\)\. Untested: claude-code$/m);
  const cx = KS.markBillingTested(KIT_STATUS, { schema: "codex-quota.api-check/2", date: "2026-12-03", billing: { kinds: { total: { verdict: "matches", byPct: 0.5, reason: null } } } });
  assert.match(KS.renderAll(cx.status)["kits/codex/README.md"].rendered, /^Billing check status: Tested \(2026-12-03\)$/m);
  assert.throws(() => KS.markBillingTested(KIT_STATUS, { schema: "kit-billing-check-failure/1", vendor: "xai", tool: "api" }), /a failure report/);
  assert.throws(() => KS.markBillingTested(KIT_STATUS, { ...result, verdicts: { total: { verdict: "undetermined", reason: "pending" } } }), /undetermined \(pending\)/);
  assert.throws(() => KS.markBillingTested(KIT_STATUS, { ...result, vendor: "nope" }), /no billing\.nope/);
  assert.equal(KIT_STATUS.billing.deepseek.tools.api.status, "untested", "markBillingTested changed its input");
  assert.match(fs.readFileSync(path.join(ROOT, "docs/RELIABILITY.md"), "utf8"), /^- Mark a received result tested: `node scripts\/kit-status\.mjs --billing-tested <result\.json>`\.$/m);
});

test("harness kit: one page per adapter, linked from both indexes, with smoke, run and Status", () => {
  const pages = KS.harnessPages();
  assert.deepEqual(pages.map((h) => h.id).sort(), Object.keys(HARNESS_ADAPTERS).sort());
  const readme = fs.readFileSync(path.join(ROOT, "kits", "harness", "README.md"), "utf8");
  for (const h of pages) {
    assert.equal(h.readme, `kits/harness/${h.id}.md`, `${h.id}: kit.json readme`);
    const p = path.join(ROOT, h.readme);
    assert.ok(fs.existsSync(p), `${h.readme} missing`);
    const md = fs.readFileSync(p, "utf8");
    assert.match(md, new RegExp(`^# ${h.harness.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), `${h.readme}: title`);
    assert.match(md, new RegExp(`^    node kits/harness/scripts/harness-quota\\.mjs smoke --harness ${h.id} --plan "`, "m"), `${h.readme}: smoke command`);
    assert.match(md, new RegExp(`^    node kits/harness/scripts/harness-quota\\.mjs run --harness ${h.id} --plan "`, "m"), `${h.readme}: run command`);
    assert.match(md, /^Status: (Untested|Tested \(\d{4}-\d{2}-\d{2}\))$/m, `${h.readme}: Status line`);
    for (const sec of ["Plans", "Install and log in", "Smoke check", "Run", "Required inputs", "Model and effort", "Meter", "Tokens", "Sandbox", "When it fails"]) assert.match(md, new RegExp(`^## ${sec}$`, "m"), `${h.readme}: no ${sec} section`);
    assert.ok(readme.includes(`](${h.id}.md)`), `kits/harness/README.md does not link ${h.id}.md`);
    assert.ok(!/^\| \| /m.test(md), `${h.readme}: side-by-side table`);
  }
  // the shared README has no per-harness columns left
  assert.ok(!/^\| \| /m.test(readme), "kits/harness/README.md still has side-by-side harness tables");
  // every link in both indexes resolves
  for (const rel of ["kits/README.md", "kits/harness/README.md"]) {
    const md = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const [, href] of md.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^https?:/.test(href)) continue;
      assert.ok(fs.existsSync(path.join(ROOT, path.dirname(rel), href)), `${rel}: link ${href} does not exist`);
    }
  }
  const idx = fs.readFileSync(path.join(ROOT, "kits", "README.md"), "utf8");
  assert.ok(!idx.includes("](harness/README.md)"), "kits/README.md still links a tool to harness/README.md");
  for (const id of ["antigravity", "grok", "factory", "mistral", "kimi", "qwen", "cursor", "devin", "muse"]) assert.ok(idx.includes(`](harness/${id}.md)`), `kits/README.md does not link harness/${id}.md`);
});

test("kit status: NEEDED.md kit cells say untested exactly for untested adapters", () => {
  // the Contribute link to the site's dialog follows the kit link and its untested mark
  const rows = neededRows(fs.readFileSync(NEEDED_FILE, "utf8")).map((r) => ({ ...r, kit: r.kit.replace(/ · \[Contribute\]\([^)]*\)$/, "") }));
  let checked = 0;
  for (const r of rows) {
    const k = MN.statusKeyFor(r.plan);
    if (!k) {
      assert.ok(!r.kit.includes("untested"), `${r.plan}: ${r.kit}`);
      continue;
    }
    const e = KS.entryOf(KIT_STATUS, k.kit, k.id);
    assert.equal(r.kit.endsWith(MN.UNTESTED_SUFFIX), !KS.isTested(e), `${r.plan} (${k.kit}/${k.id}): ${r.kit}`);
    checked++;
  }
  assert.ok(checked > 20, `${checked} kit cells checked`);
  assert.ok(rows.some((r) => r.plan === "ChatGPT Plus" && !r.kit.includes("untested")), "ChatGPT Plus marked untested");
  assert.ok(rows.some((r) => r.plan === "ChatGPT Pro 20x" && r.kit.endsWith(" · untested")), "ChatGPT Pro 20x not marked untested");
});

test("smoke: Kit check issue form has the fields the prefilled URL fills, label kit-check", () => {
  const p = path.join(ROOT, ".github", "ISSUE_TEMPLATE", "kit-check.yml");
  assert.ok(fs.existsSync(p), "kit-check.yml missing");
  const y = fs.readFileSync(p, "utf8");
  assert.match(y, /^name:\s*Kit check\s*$/m);
  assert.match(y, /^labels:\s*\["kit-check"\]\s*$/m);
  for (const id of ["kit", "adapter", "plan", "result", "report", "notes"]) assert.match(y, new RegExp(`^\\s+id:\\s*${id}\\s*$`, "m"), `no field ${id}`);
  for (const o of ["works", "partly", "fails"]) assert.match(y, new RegExp(`^\\s+- ${o}\\s*$`, "m"), `no result option ${o}`);
  const S = SMOKE;
  assert.equal(S.ISSUE_TEMPLATE, "kit-check.yml");
  const { url } = S.issueUrl({ kit: "harness", adapter: "grok", plan: "SuperGrok", result: "works", steps: [] });
  const u = new URL(url);
  for (const k of u.searchParams.keys()) if (!["template", "title"].includes(k)) assert.match(y, new RegExp(`^\\s+id:\\s*${k}\\s*$`, "m"), `URL fills ${k}, the form has no such field`);
  // too long → no report field, attach instead
  const big = S.issueUrl({ kit: "harness", adapter: "grok", plan: null, result: "works", steps: Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, status: "pass", reason: "x".repeat(40) })) });
  assert.equal(big.attach, true);
  assert.ok(big.url.length < S.URL_LIMIT && !new URL(big.url).searchParams.has("report"));
});

test("smoke: every kit README starts with the smoke check and states its cost", () => {
  const TOOL = "Run the smoke check first; it uses one short prompt and one tiny tool task";
  const API = "Run the smoke check first; it uses one short prompt and one follow-up call";
  for (const [rel, cmd, LINE] of [["kits/README.md", null, TOOL], ["kits/codex/README.md", "codex-quota.mjs smoke", TOOL], ["kits/api-plan/README.md", "api-plan.mjs smoke", API], ["kits/harness/README.md", "harness-quota.mjs smoke", TOOL]]) {
    const md = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const at = md.indexOf(LINE);
    assert.ok(at > 0, `${rel}: no smoke line`);
    const firstSection = md.indexOf("\n## ");
    assert.ok(firstSection === -1 || at < firstSection, `${rel}: smoke line is not before the first section`);
    if (cmd) assert.ok(md.slice(at, at + 400).includes(cmd), `${rel}: no ${cmd} after the smoke line`);
  }
});

// ---- Contribute a measurement (public/app.js, data from scripts/contribute.mjs) ----
// CI tests the file the refresh has just written. Locally the committed combined.json may predate the
// section: build it from the kit pages the same way.
if (process.env.CI) assert.ok(dataset.contribute, "combined.json has no contribute section (scripts/contribute.mjs)");
const CONTRIB_MOD = await import("./contribute.mjs");
const CONTRIB = (dataset.contribute ||= CONTRIB_MOD.buildContribute(dataset));
const contribApp = (search = "") => loadApp(search, { data: dataset });
const contribPlan = (name) => CONTRIB.plans.find((p) => p.plan === name);
/** Choices with defaults: prompt, Standard, plan default model, no billing check. */
const contribOpts = (o = {}) => ({ slug: null, model: null, format: "prompt", size: "standard", billing: false, step: 0, ...o });
const contribText = (app, p, o = {}) => app.contributeOutput(p, contribOpts(o));
const listOptions = (app) => [...app.$("contributePlanList").innerHTML.matchAll(/<li id="contributeOpt-([^"]+)" role="option"[^>]*data-slug="([^"]+)"[^>]*>([^<]*)<\/li>/g)].map((m) => ({ slug: m[2], label: m[3].replace(/&amp;/g, "&") }));
const key = (k, extra = {}) => {
  const ev = { key: k, prevented: false, ...extra };
  ev.preventDefault = () => (ev.prevented = true);
  ev.stopPropagation = () => {};
  return ev;
};
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const HARNESS_KIT = JSON.parse(readRel("kits/harness/kit.json"));
/** The kit page rels behind a plan: the index, the kit README, the harness tool page. */
const kitRels = (plan) => {
  const k = MN.statusKeyFor(plan);
  const rels = ["kits/README.md", `kits/${k.kit}/README.md`];
  if (k.kit === "harness") rels.push(HARNESS_KIT.harnesses.find((h) => h.id === k.id).readme);
  return rels;
};

test("Contribute: combined.json lists every plan with a kit, in Most needed order, with unique slugs", () => {
  assert.ok(CONTRIB && Array.isArray(CONTRIB.plans), "combined.json has no contribute section (scripts/contribute.mjs)");
  const want = MN.rankPlans(dataset).plans.filter((p) => MN.statusKeyFor(p.plan)).map((p) => p.plan);
  assert.deepEqual(CONTRIB.plans.map((p) => p.plan), want, "plans differ from the Most needed order of plans with a kit");
  assert.ok(want.length >= 30, `only ${want.length} plans`);
  for (const p of CONTRIB.plans) {
    assert.equal(p.slug, MN.planSlug(p.plan), `${p.plan}: slug`);
    assert.match(p.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${p.plan}: slug ${p.slug}`);
    assert.ok(fs.existsSync(path.join(ROOT, p.kit)), `${p.plan}: kit ${p.kit} does not exist`);
    assert.equal(Boolean(p.steps.full), p.full, `${p.plan}: full flag and Full steps disagree`);
  }
  assert.equal(new Set(CONTRIB.plans.map((p) => p.slug)).size, CONTRIB.plans.length, "two plans share a slug");
  // the rows of kits/NEEDED.md link the same slugs and no model: the dialog's default entry decides
  for (const r of neededRows(MN.renderNeeded(dataset))) {
    const m = /\[Contribute\]\(https:\/\/melo-foundation\.github\.io\/ai-plan-value\/\?contribute=([\w-]+)\)$/.exec(r.kit);
    if (!MN.statusKeyFor(r.plan)) assert.ok(!/Contribute/.test(r.kit), `${r.plan}: no kit, but a Contribute link`);
    else assert.ok(m && m[1] === contribPlan(r.plan)?.slug, `${r.plan}: Contribute link ${r.kit}`);
  }
});

test("Contribute: opens from the header button, the Methodology link, ?contribute and ?contribute=<slug>&model=<id>", () => {
  assert.match(html, /<button id="contributeBtn" class="btn" type="button">\s*<svg class="ico"[^>]*>[\s\S]*?<\/svg>\s*<span>Contribute<\/span>\s*<\/button>/, "no Contribute button styled like the header buttons");
  assert.ok(html.indexOf('id="contributeBtn"') > html.indexOf('class="titlebar-right"') && html.indexOf('id="contributeBtn"') < html.indexOf("</header>"), "Contribute button is not in the header");
  const head = contribApp();
  assert.equal(head.$("contributeDialog").open, false, "open without being asked");
  head.$("contributeBtn").fire("click");
  assert.equal(head.$("contributeDialog").open, true, "the header button does not open it");

  const app = contribApp();
  app.$("methodDialog").open = true;
  app.$("contributeLink").fire("click");
  assert.equal(app.$("contributeDialog").open, true, "the spare-inference link does not open it");
  assert.equal(app.$("methodDialog").open, false, "Methodology stays open under it");
  assert.equal(app.$("contributePlan").value, CONTRIB.plans[0].plan, "the most needed plan is not preselected");
  assert.match(app.location.search, /(\?|&)contribute(=|&|$)/, "the URL does not carry the open dialog");
  app.$("closeContributeBtn").fire("click");
  assert.equal(app.$("contributeDialog").open, false);
  assert.ok(!/contribute/.test(app.location.search), "the URL keeps contribute after closing");

  const bare = contribApp("?contribute");
  assert.equal(bare.$("contributeDialog").open, true, "?contribute does not open it");
  assert.equal(bare.$("contributePlan").value, CONTRIB.plans[0].plan);
  for (const p of [CONTRIB.plans.at(-1), contribPlan("ChatGPT Plus")]) {
    const one = contribApp(`?contribute=${p.slug}`);
    assert.equal(one.$("contributePlan").value, p.plan, `?contribute=${p.slug} does not preselect it`);
    // The separate default entry "Most needed" is selected; the text uses the plan's most needed model.
    assert.equal(one.$("contributeModel").value, "", `${p.slug}: the default entry is not selected`);
    assert.match(one.$("contributeModel").innerHTML, /^<option value="">Most needed<\/option>/, `${p.slug}: default entry label`);
    const def = p.models.find((x) => x.id === p.model);
    assert.ok(one.$("contributeText").value.includes(`\nModel: ${def.id} (${def.name})\n`), `${p.slug}: text does not use the default model`);
    assert.ok(!/[?&]model=/.test(one.location.search), `${p.slug}: the default entry pins a model in the link`);
    assert.ok(one.$("contributeText").value.includes(`\nPlan: ${p.plan}\n`), `${p.slug}: text is for another plan`);
  }
  // plan and model round-trip through the URL
  const plus = contribPlan("ChatGPT Plus");
  const other = plus.models.find((m) => m.id !== plus.model);
  const rt = contribApp(`?contribute=${plus.slug}&model=${other.id}`);
  assert.equal(rt.$("contributeModel").value, other.id, "?model does not preselect the model");
  rt.syncUrlFromState();
  assert.match(rt.location.search, new RegExp(`contribute=${plus.slug}&model=${other.id.replace(/\./g, "\\.")}(&|$)`), `URL ${rt.location.search}`);
  const back = contribApp(rt.location.search);
  assert.equal(back.$("contributePlan").value, plus.plan);
  assert.equal(back.$("contributeModel").value, other.id);
  // a model the kit does not list: the default
  assert.equal(contribApp(`?contribute=${plus.slug}&model=no-such-model`).$("contributeModel").value, "");
  // unknown slug: the most needed plan
  assert.equal(contribApp("?contribute=no-such-plan").$("contributePlan").value, CONTRIB.plans[0].plan);
  // before the data arrives: a short loading state
  const early = loadApp("?contribute=chatgpt-plus");
  assert.equal(early.$("contributePlan").value, "Loading…");
  assert.equal(early.$("contributePlan").disabled, true);
  assert.equal(early.$("contributeCopyBtn").disabled, true);
});

test("Contribute: the plan picker is a combobox that filters on any part of the name, ignoring case and punctuation", () => {
  const dlg = html.match(/<dialog id="contributeDialog"[\s\S]*?<\/dialog>/)[0];
  assert.match(dlg, /<input id="contributePlan"[^>]*role="combobox"[^>]*aria-autocomplete="list"[^>]*aria-expanded="false"[^>]*aria-controls="contributePlanList"/);
  assert.match(dlg, /<ul id="contributePlanList" class="combo-list" role="listbox" aria-labelledby="contributePlan-label" hidden><\/ul>/);
  assert.match(dlg, /<label class="settings-heading" for="contributePlan" id="contributePlan-label">Plan<\/label>/);
  const app = contribApp("?contribute");
  const input = app.$("contributePlan");
  input.fire("focus");
  assert.equal(app.$("contributePlanList").hidden, false, "focus does not open the list");
  assert.equal(input.getAttribute("aria-expanded"), "true");
  // every option is a plain plan name, in Most needed order
  const opts = listOptions(app);
  assert.deepEqual(opts.map((o) => o.label), CONTRIB.plans.map((p) => p.plan));
  for (const o of opts) assert.ok(!/\b(un)?tested\b|\bkit\b|^#?\d+[.)]?\s|·/i.test(o.label), `option "${o.label}" is not a plain plan name`);
  const order = CONTRIB.plans.map((p) => p.plan);
  const filter = (q) => {
    input.value = q;
    input.fire("input", { target: input });
    return listOptions(app).map((o) => o.label);
  };
  const inOrder = (names) => names.every((n, i) => i === 0 || order.indexOf(names[i - 1]) < order.indexOf(n));
  for (const [q, must, all] of [
    ["pro 20", ["ChatGPT Pro 20x"], (n) => /pro/i.test(n) && /20/.test(n)],
    ["glm", CONTRIB.plans.filter((p) => /^GLM/.test(p.plan)).map((p) => p.plan), (n) => /glm/i.test(n)],
    ["GLM", CONTRIB.plans.filter((p) => /^GLM/.test(p.plan)).map((p) => p.plan), (n) => /glm/i.test(n)],
    ["cursor pro+", ["Cursor Pro+", "Cursor Pro"], (n) => /^Cursor Pro/.test(n)],
    ["chatgpt-pro", ["ChatGPT Pro 10x", "ChatGPT Pro 20x", "ChatGPT Pro 500"], (n) => /^ChatGPT Pro/.test(n)],
    ["pro20", ["ChatGPT Pro 20x"], () => true],
  ]) {
    const got = filter(q);
    for (const n of must) assert.ok(got.includes(n), `"${q}" does not find ${n}: ${got.join(", ")}`);
    assert.ok(got.every(all), `"${q}" finds ${got.filter((n) => !all(n)).join(", ")}`);
    assert.ok(inOrder(got), `"${q}": not in Most needed order`);
  }
  assert.deepEqual(app.contributeMatches("ChatGPT Plus").map((p) => p.plan), ["ChatGPT Plus"]);
  filter("zzzz");
  assert.match(app.$("contributePlanList").innerHTML, /<li class="combo-empty" role="option" aria-disabled="true" aria-selected="false">No match<\/li>/);
  assert.equal(input.getAttribute("aria-activedescendant"), null);
});

test("Contribute: the plan combobox keyboard: arrows, Enter, Esc", () => {
  const app = contribApp("?contribute=chatgpt-plus");
  const input = app.$("contributePlan");
  const glm = CONTRIB.plans.filter((p) => /^GLM/.test(p.plan));
  input.value = "glm";
  input.fire("input", { target: input });
  assert.equal(input.getAttribute("aria-activedescendant"), `contributeOpt-${glm[0].slug}`, "first match not active");
  let ev = key("ArrowDown");
  input.fire("keydown", ev);
  assert.ok(ev.prevented, "ArrowDown scrolls the page");
  assert.equal(input.getAttribute("aria-activedescendant"), `contributeOpt-${glm[1].slug}`);
  input.fire("keydown", key("ArrowUp"));
  input.fire("keydown", key("ArrowUp"));
  assert.equal(input.getAttribute("aria-activedescendant"), `contributeOpt-${glm.at(-1).slug}`, "ArrowUp does not wrap");
  input.fire("keydown", key("Home"));
  input.fire("keydown", key("ArrowDown"));
  ev = key("Enter");
  input.fire("keydown", ev);
  assert.ok(ev.prevented);
  assert.equal(app.contrib.slug, glm[1].slug, "Enter does not pick the active plan");
  assert.equal(input.value, glm[1].plan);
  assert.equal(app.$("contributePlanList").hidden, true, "the list stays open after Enter");
  assert.ok(app.$("contributeText").value.includes(`\nPlan: ${glm[1].plan}\n`), "the text does not follow the picked plan");
  assert.match(app.location.search, new RegExp(`contribute=${glm[1].slug}`));
  // Esc closes the list and restores the name; a second Esc is left to the dialog
  input.value = "kimi";
  input.fire("input", { target: input });
  ev = key("Escape");
  input.fire("keydown", ev);
  assert.ok(ev.prevented, "Esc in the open list closes the dialog");
  assert.equal(app.$("contributePlanList").hidden, true);
  assert.equal(input.value, glm[1].plan, "Esc does not restore the selected plan");
  assert.equal(app.contrib.slug, glm[1].slug);
  ev = key("Escape");
  input.fire("keydown", ev);
  assert.ok(!ev.prevented, "Esc with the list closed does not reach the dialog");
  // ArrowDown on a closed list opens it on the selected plan; blur closes it
  input.fire("keydown", key("ArrowDown"));
  assert.equal(app.$("contributePlanList").hidden, false);
  assert.equal(input.getAttribute("aria-activedescendant"), `contributeOpt-${glm[1].slug}`);
  input.fire("blur");
  assert.equal(app.$("contributePlanList").hidden, true);
  // a click on an option: pickContributePlan
  app.pickContributePlan("chatgpt-plus");
  assert.equal(input.value, "ChatGPT Plus");
});

test("Contribute: models per plan come from the kit's own list or the site, default by prompt step 2", () => {
  const { plans } = MN.rankPlans(dataset);
  const byPlan = new Map(plans.map((p) => [p.plan, p]));
  const siteBase = (id) => id.trim().replace(/^.*\//, "").toLowerCase().replace(/[.\s_]+/g, "-");
  for (const p of CONTRIB.plans) {
    const key = MN.statusKeyFor(p.plan);
    const md = kitRels(p.plan).slice(1).map(readRel).join("\n");
    const row = readRel(kitRels(p.plan).at(-1)).split("\n").find((l) => l.startsWith("| `--model` |")) || "";
    const kitIds = new Set([...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
    if (key.kit === "api-plan") for (const m of md.matchAll(/^\| `(\w+)` \| [^|]+ \| [^|]+ \| `([^`]+)` \|/gm)) if (m[1] === key.id) kitIds.add(m[2]);
    const onPlan = new Set(entries.filter((e) => MN.planGroup(e.plan) === p.plan && e.billing === "subscription" && e.aaPricing).map((e) => e.baseModelId));
    assert.ok(p.models.length >= 1, `${p.plan}: no models`);
    assert.equal(new Set(p.models.map((m) => m.id)).size, p.models.length, `${p.plan}: a model twice`);
    for (const m of p.models) {
      assert.ok(kitIds.has(m.id) || onPlan.has(siteBase(m.id)), `${p.plan}: ${m.id} is neither in the kit's --model list nor priced on the plan`);
      assert.ok(m.name && !/--/.test(m.name), `${p.plan}: ${m.id} has no display name`);
    }
    if (key.kit === "codex") for (const m of p.models) assert.ok(entries.some((e) => e.baseModelId === siteBase(m.id) && e.aaPricing), `${p.plan}: ${m.id} has no site price`);
    // default ("Most needed"): the first model in Most needed's own order the kit lists, else the kit's default;
    // never a separate-limit model
    const r = byPlan.get(p.plan);
    const listed = r && !r.priced && (r.score > 0 || r.fails.length);
    const named = listed ? (r.firstOrder || []).map((b) => p.models.find((m) => siteBase(m.id) === b && !m.ownLimit)).find(Boolean) || null : null;
    const kitDefault = key.kit === "api-plan" ? [...md.matchAll(/^\| `(\w+)` \| [^|]+ \| [^|]+ \| `([^`]+)` \|/gm)].find((m) => m[1] === key.id)[2] : /`([^`]+)` \|\s*$/.exec(row)[1];
    assert.equal(p.model, named ? named.id : kitDefault, `${p.plan}: default model`);
    if (named) assert.equal(p.models[0].id, named.id, `${p.plan}: the Most needed model is not listed first`);
    assert.ok(!p.models.find((m) => m.id === p.model)?.ownLimit, `${p.plan}: the default has a limit of its own`);
  }
  // the display names
  const app = contribApp(`?contribute=${contribPlan("ChatGPT Plus").slug}`);
  const opts = [...app.$("contributeModel").innerHTML.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(opts, contribPlan("ChatGPT Plus").models.map((m) => [m.id, m.name]));
  assert.ok(opts.some(([id, name]) => id === "gpt-6.2-sol" && name === "GPT-6.2 Sol"));
  // Claude Fable has a limit of its own on Claude Max: listed, marked, never the default
  const max = contribPlan("Claude Max");
  assert.ok(max.models.some((m) => /^claude-fable/.test(m.id) && m.ownLimit), "Claude Max lists no Fable with its own limit");
});

test("Contribute: the generated --model follows the Model choice, in the prompt and in every step", () => {
  for (const p of CONTRIB.plans) {
    const app = contribApp(`?contribute=${p.slug}`);
    for (const m of p.models) {
      const sel = app.$("contributeModel");
      sel.value = m.id;
      sel.fire("change", { target: sel });
      assert.equal(app.contrib.model, m.id);
      const lines = app.$("contributeText").value.split("\n");
      assert.ok(lines.includes(`Plan: ${p.plan}`) && lines.includes(`Model: ${m.id} (${m.name})`) && lines.includes(`Kit: ${p.kit}`), `${p.plan}: filled plan / model / kit lines`);
      const cmds = app.contributeSteps(p, contribOpts({ model: m.id, format: "steps" })).flatMap((s) => s.commands);
      const withModel = cmds.filter((c) => /--model /.test(c));
      assert.ok(withModel.length >= (MN.statusKeyFor(p.plan).kit === "claude-code" ? 1 : 2), `${p.plan}: --model on ${withModel.length} commands`);
      for (const c of withModel) if (!/billing-check/.test(c)) assert.match(c, new RegExp(`--model ${m.id.replace(/\./g, "\\.")}( |$)`), `${p.plan}: ${c}`);
      assert.ok(cmds.some((c) => / (smoke|run) /.test(c) && c.includes(`--model ${m.id}`)) || MN.statusKeyFor(p.plan).kit === "claude-code", `${p.plan}: smoke/run lack --model`);
      assert.ok(!cmds.some((c) => c.includes("{model}")), `${p.plan}: unfilled {model}`);
    }
  }
  // Codex: the end time follows the model (the kit's pacing per model price)
  const app = contribApp();
  const p500 = contribPlan("ChatGPT Pro 500");
  const ends = (model, size) => app.contributeEnds(p500, contribOpts({ model, size }));
  assert.equal(ends("gpt-6.2-sol", "full"), "Ends within ~9 h");
  assert.equal(ends("gpt-6.2-astra", "full"), "Ends within ~6 h");
  // from this build's site data: Pro 500 × GPT-6.2 Sol at SemiAnalysis' 22.4× (4 h 5 min, 8 h 45 min). The Codex page's
  // Values table follows kits/codex/prices.json, regenerated with the committed combined.json.
  assert.equal(p500.ends.byModel["gpt-6.2-sol"].run.standard, 245);
  assert.equal(p500.ends.byModel["gpt-6.2-sol"].run.full, 525);
});

const contribPromptBlocks = () => {
  const b = promptBlocks(readRel("kits/README.md"), "kits/README.md");
  const inner = (t) => t.slice("```text\n".length, -"```\n".length);
  return { standard: inner(b.std), full: inner(b.full) };
};

test("Contribute: Prompt for an AI is the canonical Standard or Full block with its plan, tool and model lines filled", () => {
  const canon = contribPromptBlocks();
  assert.deepEqual(CONTRIB.prompts, canon, "combined.json prompts differ from the kits/README.md blocks");
  for (const rel of KIT_READMES) {
    const b = promptBlocks(readRel(rel), rel);
    assert.ok(b.std.includes(canon.standard) && b.full.includes(canon.full), `${rel}: blocks differ`);
  }
  const app = contribApp();
  for (const p of CONTRIB.plans) {
    for (const size of p.full ? ["standard", "full"] : ["standard"]) {
      const { text } = contribText(app, p, { size });
      const m = p.models.find((x) => x.id === p.model);
      // no placeholder left; the filled lines in place of the placeholders; everything else byte for byte
      assert.ok(!/<[^>\n]*(plan name|e\.g\.|model id)[^>\n]*>/.test(text), `${p.plan} ${size}: a placeholder is left`);
      const filled = [`Plan: ${p.plan}`, `Tool on that plan: ${p.tool}`, `Model: ${m.id} (${m.name})`, `Kit: ${p.kit}`];
      for (const l of filled) assert.ok(text.split("\n").includes(l), `${p.plan} ${size}: missing "${l}"`);
      const back = text
        .replace(`\nPlan: ${p.plan}\n`, "\nPlan: <plan name, e.g. ChatGPT Plus>\n")
        .replace(`\nTool on that plan: ${p.tool}\n`, "\nTool on that plan: <e.g. Codex CLI>\n")
        .replace(`\nModel: ${m.id} (${m.name})\nKit: ${p.kit}\n`, '\nModel: <model id, or "default">\n');
      assert.equal(back, canon[size], `${p.plan} ${size}: the canonical block is altered beyond its placeholders`);
      assert.ok(!/You run on|You, the AI tool/.test(text), `${p.plan}: a run-on line (the canonical step 3 asks it)`);
    }
    if (!p.full) assert.equal(contribText(app, p, { size: "full" }).size, "standard", `${p.plan}: Full offered without Full steps`);
  }
  const ultra = contribPlan("Claude Ultra");
  assert.ok(ultra && !ultra.full, "Claude Ultra offers Full (its page: Standard only)");
  const one = contribApp(`?contribute=${ultra.slug}`);
  assert.equal(one.$("contributeSizeFull").disabled, true);
  one.$("contributeSizeFull").checked = true; one.$("contributeSizeFull").value = "full";
  one.$("contributeSizeFull").fire("change");
  const tail = (b) => b.slice(b.indexOf("\n\n"));
  assert.ok(one.$("contributeText").value.endsWith(tail(canon.standard)), "Claude Ultra Full gives the Full block");
});

/** Command lines of a kit page: indented code, fenced (not ```text) lines and inline `node kits/…` / `KEY=…` spans. */
function kitPageCommands(md) {
  const out = new Set();
  let fence = null;
  for (const line of md.split("\n")) {
    const f = /^\s*```(\w*)/.exec(line);
    if (f) {
      fence = fence == null ? f[1] : null;
      continue;
    }
    if (fence != null) {
      if (fence !== "text" && line.trim()) out.add(line.trim());
      continue;
    }
    if (/^ {4,}\S/.test(line)) out.add(line.trim());
    for (const m of line.matchAll(/`((?:node kits\/|[A-Z][A-Z0-9_]+=)[^`]+)`/g)) out.add(m[1].trim());
  }
  return out;
}
/** A command with its per-plan values masked: plan, provider, model, harness, vendor, key variables and values. */
const maskCmd = (c) =>
  c
    .replace(/ --region \S+/g, "")
    .replace(/--plan "[^"]*"/g, '--plan "*"')
    .replace(/--plan (?!")\S+/g, "--plan *")
    .replace(/--(provider|model|harness|vendor) \S+/g, "--$1 *")
    .replace(/\b[A-Z][A-Z0-9_]+=\S+/g, "*=*");

const STEP_TITLES = {
  codex: { standard: ["Download the kit", "Setup check", "Smoke check", "Run A", "Send the result"], full: ["Download the kit", "Setup check", "Smoke check", "Run A", "Run B", "Compare A and B", "Send the result"] },
  "claude-code": {
    standard: ["Prepare the terminal", "Download the kit", "Setup check", "Smoke check", "Weekly-bar run", "Upload the raw file", "Send the result"],
    full: ["Prepare the terminal", "Download the kit", "Setup check", "Smoke check", "Weekly-bar run", "Upload the raw file", "5h-bar run", "Upload the raw file", "Send the result"],
  },
  harness: { standard: ["Download the kit", "Setup check", "Smoke check", "Run arm A", "Send the result"], full: ["Download the kit", "Setup check", "Smoke check", "Run arm A", "Run arm B", "Send the result"] },
  "api-plan": {
    standard: ["Download the kit", "Set the API key", "Setup check", "Smoke check", "Mixed run", "Send the result"],
    full: ["Download the kit", "Set the API key", "Setup check", "Smoke check", "Mixed run", "Token-weight runs", "Fit the weights", "Send the result"],
  },
};

test("Contribute: Steps to follow: the step list per kit, Full and billing steps in place", () => {
  const app = contribApp();
  for (const p of CONTRIB.plans) {
    const kit = MN.statusKeyFor(p.plan).kit;
    for (const size of p.full ? ["standard", "full"] : ["standard"]) {
      const steps = app.contributeSteps(p, contribOpts({ format: "steps", size }));
      assert.deepEqual(steps.map((s) => s.title), STEP_TITLES[kit][size], `${p.plan} ${size}: steps`);
      const last = steps.at(-1);
      assert.ok(last.send && last.commands.length === 0, `${p.plan}: the last step is not Send the result`);
      assert.ok(kitRels(p.plan).slice(1).map(readRel).join("\n").includes(last.send) || fs.existsSync(path.join(ROOT, ".github/ISSUE_TEMPLATE", new URL(last.send).searchParams.get("template"))), `${p.plan}: send link ${last.send}`);
      const billed = app.contributeSteps(p, contribOpts({ format: "steps", size, billing: true }));
      if (p.billing) {
        assert.deepEqual(billed.map((s) => s.title), [...STEP_TITLES[kit][size].slice(0, -1), "Billing check", "Send the result"], `${p.plan}: billing step`);
        assert.deepEqual([...billed.at(-2).commands], [p.billing.command]);
      } else assert.deepEqual(billed.map((s) => s.title), STEP_TITLES[kit][size], `${p.plan}: a billing step without a billing check`);
      // values: "Expected: ok" where the page says so, the end time on the first run, nothing else
      for (const s of steps) if (s.value) assert.match(s.value, /^(Expected: ok|Ends within ~\d+ h|End time unknown)$/, `${p.plan}: value ${s.value}`);
      if (kit !== "claude-code") assert.equal(steps.find((s) => s.title === "Setup check").value, "Expected: ok", `${p.plan}: setup check value`);
      assert.equal(steps.filter((s) => /^(Ends|End time)/.test(s.value || "")).length, 1, `${p.plan}: end time on one step`);
    }
  }
});

test("Contribute: every step's command is a kit page line with the plan's values", () => {
  const app = contribApp();
  const index = readRel("kits/README.md");
  let checked = 0;
  for (const p of CONTRIB.plans) {
    const key = MN.statusKeyFor(p.plan);
    const rels = kitRels(p.plan);
    const md = rels.map(readRel).join("\n");
    const page = new Set(rels.flatMap((r) => [...kitPageCommands(readRel(r))]).map(maskCmd));
    const variants = (m) => {
      const out = [m];
      // Codex and harness pages give --model in their options tables: smoke, run and compare take it
      const noModel = /--model \*/.test(m) && ["codex", "harness"].includes(key.kit) ? m.replace(" --model *", "") : m;
      out.push(noModel);
      // Codex Pro: "On Pro, add your tier, e.g. `--plan pro-20x`" (run, check, compare)
      if (key.kit === "codex" && /add your tier/.test(md)) out.push(noModel.replace(/ --plan \*$/, ""));
      // Harness Full: "For the full measurement, run it again with `--arm B`."
      if (key.kit === "harness" && /run it again with `--arm B`/.test(md)) out.push(noModel.replace(/ --arm B$/, ""));
      // API plan Full on --api anthropic: "also run `--arm write`", fitted with the other arms
      if (key.kit === "api-plan" && /also run `--arm write`/.test(md)) out.push(m.replace(/--arm write$/, "--arm cache").replace("<write tag>,", ""));
      return out;
    };
    for (const size of p.full ? ["standard", "full"] : ["standard"]) {
      const steps = app.contributeSteps(p, contribOpts({ format: "steps", size, billing: true }));
      const lines = steps.flatMap((s) => s.commands);
      assert.ok(lines.includes("cd ai-plan-value-main") && index.includes(lines[lines.indexOf("cd ai-plan-value-main") - 1]), `${p.plan}: no download`);
      for (const l of lines) {
        assert.ok(variants(maskCmd(l)).some((v) => page.has(v)), `${p.plan} ${size}: "${l}" is not a line of ${rels.join(", ")}`);
        checked++;
      }
      const planArgs = lines.map((l) => /--plan (?:"([^"]*)"|(\S+))/.exec(l)).filter(Boolean).map((m) => m[1] ?? m[2]);
      assert.ok(planArgs.length >= 1, `${p.plan}: no --plan`);
      for (const a of planArgs) {
        const want = key.kit === "codex" ? KS.codexIdForPlan(p.plan) : key.kit === "claude-code" ? key.id : key.kit === "harness" ? p.plan : null;
        if (want) assert.equal(a, want, `${p.plan}: --plan ${a}`);
        else assert.ok(MN.planGroup(a) === p.plan, `${p.plan}: --plan ${a}`);
      }
      if (key.kit === "harness") for (const l of lines.filter((x) => x.includes("--harness "))) assert.match(l, new RegExp(`--harness ${key.id} `), `${p.plan}: ${l}`);
      if (key.kit === "api-plan") for (const l of lines.filter((x) => x.includes("--provider "))) assert.match(l, new RegExp(`--provider ${key.id} `), `${p.plan}: ${l}`);
      const smoke = lines.findIndex((l) => / smoke |probe --ping$/.test(l));
      const run = lines.findIndex((l) => / run /.test(l));
      assert.ok(smoke >= 0 && run > smoke, `${p.plan}: smoke check is not before the run`);
    }
  }
  assert.ok(checked > 300, `only ${checked} command lines checked`);
  const glm = contribPlan("GLM Coding Lite ¥118");
  const glmRun = app.contributeSteps(glm, contribOpts({ format: "steps", model: "glm-5.3" })).find((s) => s.title === "Mixed run").commands[0];
  assert.equal(glmRun, 'node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"', "GLM: not the page's own run line");
});

test("Contribute: Steps to follow walks Start, Back, Next and Done, one step per screen", () => {
  const p = contribPlan("ChatGPT Plus");
  const app = contribApp(`?contribute=${p.slug}`);
  const steps = app.contributeSteps(p, contribOpts({ format: "steps", model: p.model }));
  assert.equal(app.$("contributeStartBtn").hidden, true, "Start shows for the prompt");
  app.$("contributeFormatSteps").checked = true; app.$("contributeFormatSteps").value = "steps";
  app.$("contributeFormatSteps").fire("change");
  assert.equal(app.$("contributeStartBtn").hidden, false, "no Start for Steps to follow");
  assert.equal(app.$("contributeText").hidden, true, "the prompt box shows for steps");
  assert.equal(app.$("contributeEnds").textContent, app.contributeEnds(p, contribOpts({ format: "steps" })));
  app.$("contributeStartBtn").fire("click");
  assert.equal(app.$("contributeChoices").hidden, true);
  assert.equal(app.$("contributeStepScreen").hidden, false);
  const title = () => app.$("contributeStepTitle").textContent;
  assert.equal(title(), `Step 1 of ${steps.length} · Download the kit`);
  assert.match(html, /<h3 id="contributeStepTitle" class="contribute-step-title" tabindex="-1" aria-live="polite"><\/h3>/, "the step title is not focusable or not announced");
  assert.match(appJs, /if \(n > 0\) \$\("contributeStepTitle"\)\.focus\?\.\(\)/, "focus does not move to the step title");
  const cmdHtml = app.$("contributeStepCmds").innerHTML;
  assert.equal(countOf(cmdHtml, /data-copy="/g), 2, "Download: one Copy per command");
  assert.match(cmdHtml, /<code class="contribute-cmd-text">curl -fsSL [^<]+<\/code><button class="btn btn-sm" type="button" data-copy="0" aria-label="Copy command 1">Copy<\/button>/);
  assert.match(app.location.search, /format=steps&step=1/);
  for (let i = 2; i <= steps.length; i++) {
    app.$("contributeNextBtn").fire("click");
    assert.equal(title(), `Step ${i} of ${steps.length} · ${steps[i - 1].title}`);
  }
  assert.equal(app.$("contributeNextBtn").textContent, "Done");
  assert.equal(app.$("contributeSendLink").hidden, false, "the last step has no issue link");
  assert.equal(app.$("contributeSendLink").getAttribute("href"), p.send);
  app.$("contributeBackBtn").fire("click");
  assert.equal(title(), `Step ${steps.length - 1} of ${steps.length} · ${steps.at(-2).title}`);
  assert.equal(app.$("contributeSendLink").hidden, true);
  assert.equal(app.$("contributeNextBtn").textContent, "Next");
  const run = steps.findIndex((s) => s.title === "Run A") + 1;
  const d = contribApp(`?contribute=${p.slug}&format=steps&step=${run}`);
  assert.equal(d.$("contributeStepTitle").textContent, `Step ${run} of ${steps.length} · Run A`, "?step does not open the step");
  assert.equal(d.$("contributeStepValue").textContent, app.contributeEnds(p, contribOpts({ format: "steps" })));
  assert.match(d.$("contributeStepCmds").innerHTML, /run --arm A --model gpt-/);
  // Back from step 1 returns to the choices; changing a choice restarts at step 1
  for (let i = run; i > 0; i--) d.$("contributeBackBtn").fire("click");
  assert.equal(d.$("contributeStepScreen").hidden, true);
  assert.equal(d.$("contributeChoices").hidden, false);
  d.$("contributeSizeFull").checked = true; d.$("contributeSizeFull").value = "full";
  d.$("contributeSizeFull").fire("change");
  d.$("contributeStartBtn").fire("click");
  assert.match(d.$("contributeStepTitle").textContent, /^Step 1 of \d+ · Download the kit$/);
  // Done closes; Esc closes natively (dialog), and the step resets
  d.contrib.step = d.contributeSteps().length;
  d.renderContribute();
  d.$("contributeNextBtn").fire("click");
  assert.equal(d.$("contributeDialog").open, false, "Done does not close the dialog");
  d.$("contributeDialog").fire("close");
  assert.equal(d.contrib.step, 0);
});

test("Contribute: the billing check row and its step or line appear only for kits with a billing check", () => {
  let withBilling = 0;
  for (const p of CONTRIB.plans) {
    const kit = MN.statusKeyFor(p.plan).kit;
    const app = contribApp(`?contribute=${p.slug}`);
    assert.equal(app.$("contributeBillingRow").hidden, !p.billing, `${p.plan}: billing row ${p.billing ? "hidden" : "shown"}`);
    const ai = contribText(app, p, { billing: true }).text;
    if (!p.billing) {
      assert.ok(!/Billing check/.test(ai), `${p.plan}: billing text without a billing check`);
      continue;
    }
    withBilling++;
    assert.ok(readRel(`kits/${kit}/README.md`).includes("## Billing check"), `${p.plan}: its kit page has no billing check`);
    assert.ok(p.billing.keys.length <= 40 && !/[.!?]$/.test(p.billing.keys), `${p.plan}: keys value "${p.billing.keys}"`);
    assert.equal(app.$("contributeKeys").textContent, p.billing.keys);
    assert.ok(ai.split("\n\n")[0].split("\n").includes(`Billing check: yes, run it (${p.billing.keys}, about $1 of API credit).`), `${p.plan}: no billing line in the prompt`);
    assert.ok(!contribText(app, p).text.includes("Billing check:"), `${p.plan}: billing text while unticked`);
    app.$("contributeBilling").checked = true;
    app.$("contributeBilling").fire("change");
    assert.ok(app.$("contributeText").value.includes("Billing check: yes, run it"), `${p.plan}: ticking the box adds nothing`);
  }
  assert.ok(withBilling > 0 && withBilling < CONTRIB.plans.length, `${withBilling} plans with a billing check`);
  for (const [plan, keys] of [["ChatGPT Plus", "OpenAI key + admin key"], ["Claude Max", "Anthropic key + admin key"]]) assert.equal(contribPlan(plan)?.billing?.keys, keys, plan);
  assert.equal(contribPlan("SuperGrok")?.billing, null, "Grok Build has no billing check on its page");
});

test("Contribute: the end time: the kit's start time for a prompt, the hand-started run's for steps", () => {
  const app = contribApp();
  const ends = (name, o) => app.contributeEnds(contribPlan(name), contribOpts(o));
  // Codex: Values 3 h 15 min (A) / 5 h 30 min (A and B), plus 5 h / 10 h of 5-hour pauses on Plus
  assert.equal(ends("ChatGPT Plus", { model: "gpt-6.2-sol" }), "Ends within ~9 h");
  assert.equal(ends("ChatGPT Plus", { model: "gpt-6.2-sol", size: "full", format: "steps" }), "Ends within ~16 h");
  assert.equal(ends("ChatGPT Pro 20x", { model: "gpt-6.2-sol" }), "Ends within ~4 h");
  // start stops each run at --max-hours (Claude Code 10); a hand-started run has no time on the page
  assert.equal(ends("Claude Max", {}), "Ends within ~10 h");
  assert.equal(ends("Claude Max", { size: "full" }), "Ends within ~20 h");
  assert.equal(ends("Claude Max", { format: "steps" }), "End time unknown");
  assert.equal(ends("Google AI Pro", {}), "Ends within ~4 h");
  // a typed-in meter: start does not run it
  assert.equal(ends("SuperGrok", {}), "End time unknown");
  for (const p of CONTRIB.plans) for (const e of [p.ends, ...Object.values(p.ends.byModel || {})]) for (const s of ["standard", "full"]) for (const k of ["run", "start"]) {
    const v = e[k]?.[s];
    assert.ok(v == null || (Number.isInteger(v) && v > 0 && v <= 24 * 60), `${p.plan} ${k} ${s}: ${v}`);
  }
});

test("Model to measure first never names a model with a limit of its own; none left: the kit's default", () => {
  const { plans } = MN.rankPlans(dataset);
  const own = new Set();
  for (const e of entries) if (MN.separateLimit(e, chains[e.rel?.chain])) own.add(`${MN.planGroup(e.plan)}|${e.baseModelId}`);
  assert.ok([...own].some((k) => /^Claude (Max|Ultra)\|claude-fable/.test(k)), "Claude Fable on Max / Ultra is not marked");
  for (const p of plans) if (p.firstBase) assert.ok(!own.has(`${p.plan}|${p.firstBase}`), `${p.plan}: measure first ${p.first} has a limit of its own`);
  for (const r of neededRows(MN.renderNeeded(dataset))) assert.ok(!/Fable/.test(r.first) || !/^Claude/.test(r.plan), `${r.plan}: Measure first ${r.first}`);
  for (const p of CONTRIB.plans) assert.ok(!p.models.find((m) => m.id === p.model).ownLimit, `${p.plan}: wizard default has a limit of its own`);
  assert.match(MN.renderNeeded(dataset), /\*\*Measure first\*\* never names a model with a limit of its own/);
  assert.match(readRel("docs/RELIABILITY.md"), /Models with a limit of their own \(`separateLimit`/);
  // detection: capShare, an M5 step, a non-Gemini model on a Google AI plan
  assert.ok(MN.separateLimit({ capShare: 0.5, plan: "Claude Max", baseModelId: "claude-fable-5-2" }));
  assert.ok(MN.separateLimit({ plan: "X", baseModelId: "y" }, { steps: [{ k: "M5", t: "" }] }));
  assert.ok(MN.separateLimit({ plan: "Google AI Pro", baseModelId: "claude-opus-5-5" }));
  assert.equal(MN.separateLimit({ plan: "Google AI Pro", baseModelId: "gemini-4-neon" }), null);
  // fallback: every model of a plan with a limit of its own → no model to measure first; the dialog takes the kit's default
  const synth = structuredClone(dataset);
  for (const e of synth.entries) if (MN.planGroup(e.plan) === "Claude Max") e.capShare = 0.5;
  delete synth.contribute;
  const row = MN.rankPlans(synth).plans.find((p) => p.plan === "Claude Max");
  assert.equal(row.first, null);
  assert.ok(neededRows(MN.renderNeeded(synth)).some((r) => r.plan === "Claude Max" && r.first === MN.KIT_DEFAULT_TEXT), "Measure first cell of the fallback");
  const c = CONTRIB_MOD.buildContribute(synth).plans.find((p) => p.plan === "Claude Max");
  assert.equal(c.model, "claude-opus-5-5", "the fallback is not the Claude Code kit's default model");
});

test("Contribute: the dialog has labels, values and options only: no intro, no help text, no sentences", () => {
  const dlg = html.match(/<dialog id="contributeDialog"[\s\S]*?<\/dialog>/)?.[0] || "";
  assert.ok(dlg, "no contributeDialog");
  assert.match(dlg, /<h2 id="contributeTitle">Contribute a measurement<\/h2>/);
  assert.match(dlg, /aria-labelledby="contributeTitle"/);
  assert.ok(!/<p\b|intro-text|help-tip|help-pop|\btitle="/.test(dlg), "intro paragraph, help tip or tooltip in the dialog");
  const BANNED = /\b(lets? you|enables?|allows?|teach|marks?|this will|you can|click|choose|select the|pick the|used to|helps?|explain)\b/i;
  const texts = [...dlg.replace(/<option[^>]*>[^<]*<\/option>/g, "").matchAll(/>([^<>]+)</g)].map((m) => m[1].trim()).filter(Boolean);
  const attrs = [...dlg.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]);
  for (const t of [...texts, ...attrs]) {
    assert.ok(!BANNED.test(t), `explanatory prose in the dialog: "${t}"`);
    assert.ok(t.split(/\s+/).filter((w) => w !== "·").length <= 5, `"${t}" is a sentence, not a label or value`);
    assert.ok(!/[a-z]\.$/.test(t), `"${t}" reads as a sentence`);
  }
  assert.deepEqual(
    texts,
    ["Contribute a measurement", "Close", "Plan", "Model", "Format", "Prompt for an AI", "Steps to follow", "Size", "Standard · ≤5% of a month", "Full · ≤10%", "Billing check", "~$1 API credit", "Copy", "Start", "Open issue form", "Back", "Next"],
    "dialog text changed: keep it to labels, values and options"
  );
  assert.ok(!/AI tool on|This plan|Another plan|Run from|Your AI tool uses/.test(dlg), "the old rows are back");
  for (const id of ["contributeFormatPrompt", "contributeFormatSteps", "contributeSizeStandard", "contributeSizeFull", "contributeBilling"]) {
    assert.ok(new RegExp(`<label[^>]*>\\s*<input type="(radio|checkbox)" id="${id}"`).test(dlg), `${id} is not inside a label`);
  }
  for (const g of ["contributeFormat", "contributeSize"]) assert.ok(dlg.includes(`role="radiogroup" aria-labelledby="${g}-label"`) && dlg.includes(`id="${g}-label"`), `${g}: unlabelled radio group`);
  assert.match(dlg, /<label class="settings-heading" for="contributeModel">Model<\/label>\s*<select id="contributeModel" class="select"/);
  assert.match(dlg, /<textarea id="contributeText"[^>]*readonly[^>]*aria-label="Prompt to paste"/);
  assert.match(dlg, /id="contributeCopied"[^>]*role="status"/);
  // row order: Plan, Model, Format, Size, Billing check
  const order = ["contributePlan-label", 'for="contributeModel"', "contributeFormat-label", "contributeSize-label", 'for="contributeBilling"'].map((s) => dlg.indexOf(s));
  assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), "rows are not Plan, Model, Format, Size, Billing check");
  // step titles and values: a few words, no sentences
  const app = contribApp();
  for (const p of CONTRIB.plans) {
    for (const s of app.contributeSteps(p, contribOpts({ format: "steps", size: p.full ? "full" : "standard", billing: true }))) {
      assert.ok(s.title.split(/\s+/).length <= 4 && !BANNED.test(s.title) && !/[.:!?]$/.test(s.title), `step title "${s.title}"`);
      if (s.value) assert.ok(s.value.split(/\s+/).length <= 4 && !BANNED.test(s.value), `step value "${s.value}"`);
    }
  }
  for (const s of ["Loading…", "No kits yet", "No match", "Copied", "Copy failed: press Ctrl+C", "End time unknown", "Ends within ~", "Expected: ", "Done"]) assert.ok(appJs.includes(s), `no "${s}"`);
});

test("Contribute: Copy uses the clipboard API with a select-the-text fallback and says Copied", () => {
  const body = appJs.slice(appJs.indexOf("async function copyText"), appJs.indexOf('$("contributeStepCmds").addEventListener'));
  assert.match(body, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(body, /el\.select\(\)/);
  assert.match(body, /selectNodeContents\(el\)/);
  assert.match(body, /execCommand\?\.\("copy"\)/);
  assert.match(body, /showCopied\(statusId, ok \? "Copied" : "Copy failed: press Ctrl\+C"\)/);
  assert.match(appJs, /setTimeout\(\(\) => \{\s*el\.textContent = "";\s*\}, 2000\)/, "Copied does not clear");
});

test("Contribute: full-screen on phones, wrapping commands, combobox and themes (blackout, ultrablackout)", () => {
  for (const [prop, v] of [["width", "100vw"], ["max-width", "100vw"], ["height", "100dvh"], ["max-height", "100dvh"], ["margin", "0"]]) assert.equal(cssDecl(PHONE, "#contributeDialog", prop), v, `#contributeDialog ${prop}`);
  assert.equal(cssDecl(null, "#contributeDialog", "width"), "min(760px, calc(100vw - 28px))");
  assert.equal(cssDecl(null, ".contribute-body .settings-head-row", "flex-wrap"), "wrap");
  assert.equal(cssDecl(null, ".contribute-cmd-text", "white-space"), "pre-wrap");
  assert.equal(cssDecl(null, ".contribute-cmd-text", "overflow-wrap"), "anywhere");
  assert.equal(cssDecl(null, ".contribute-cmd-text", "min-width"), "0");
  assert.equal(cssDecl(null, ".combo-list", "position"), "absolute");
  assert.ok(px(cssDecl(PHONE, ".combo-opt", "min-height")) >= 36, "phone list options under 36px");
  for (const prop of ["color", "background", "border-top"]) assert.match(cssDecl(null, ".contribute-text", prop) || "", /var\(--/, `.contribute-text ${prop} is not a theme variable`);
  assert.match(cssDecl(null, ".combo-list", "background") || "", /var\(--/);
  assert.equal(cssDecl(null, 'html.ultrablackout[data-theme="dark"] .combo-opt.is-active', "color"), "#000 !important", "active option invisible in ultrablackout");
  for (const q of ["?blackout", "?ultrablackout"]) {
    const app = loadApp(`${q}&contribute=chatgpt-plus`, { data: dataset });
    assert.equal(app.$("contributeDialog").open, true, `${q}: dialog not open`);
    app.syncUrlFromState();
    assert.match(app.location.search, new RegExp(`${q.slice(1)}(&|$)`), `${q} dropped`);
    assert.match(app.location.search, /contribute=chatgpt-plus/, `${q}: contribute dropped`);
  }
});

// Copilot Fusion and agent-only rows (scripts/copilot-fusion.mjs). The plans page and AA's coding-agent
// page are read live on each refresh; these fixtures pin the parser's rules for the shapes it accepts.
test("Copilot Fusion: plans per level from the plans page, fail-loud on unreadable cells", () => {
  const row = (label, cells) => JSON.stringify({ title: label, ...cells });
  const html = (rows, extra = "") =>
    `<script>{"heading":"Copilot Fusion","rows":[${rows.join(",")}]}</script><p>${extra}</p>`;
  const page = html(
    [
      row("Fusion Standard", { customTextForFree: "Included", customTextForPro: "Included", customTextForProPlus: "Included", customTextForMax: "Included" }),
      row("Fusion High", { valueForFree: false, valueForPro: false, valueForProPlus: true, valueForMax: true }),
      row("Fusion Max", { customTextForFree: "—", customTextForPro: "Not included", customTextForProPlus: { type: "doc", content: [{ text: "Included" }] }, customTextForMax: "✓" }),
    ],
    "<b>30% off Copilot Fusion usage until Dec 31</b>"
  );
  const now = new Date("2026-12-14T00:00:00Z");
  const f = CF.parseCopilotFusion(page, { now });
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.levels, { standard: ["Free", "Pro", "ProPlus", "Max"], high: ["ProPlus", "Max"], max: ["ProPlus", "Max"] });
  assert.deepEqual(f.promo, { pct: 30, until: "2026-12-31" });
  // A cell it can't read leaves that level out with an error naming the keys; it never guesses.
  const odd = CF.parseCopilotFusion(html([row("Fusion High", { customTextForFree: "No", customTextForPro: "Ask sales", customTextForProPlus: "Included", customTextForMax: "Included" })]), { now });
  assert.equal(odd.levels.high, undefined);
  assert.match(odd.errors.join("\n"), /Fusion High: can't read the cell for Pro/);
  assert.match(odd.errors.join("\n"), /Fusion Standard: no plan columns/);
  assert.throws(() => CF.parseCopilotFusion("<html>plans</html>", { now }), /No "Copilot Fusion" section/);
  // Enum status cells (statusForPro: "included" / {icon: "check"}), as on the live page's Fusion rows.
  const st = CF.parseCopilotFusion(html([row("Fusion High", { statusForFree: "not-included", statusForPro: { icon: "x" }, statusForProPlus: "included", statusForMax: { icon: "check" }, statusForBusiness: "included" })]), { now });
  assert.deepEqual(st.levels.high, ["ProPlus", "Max"]);
  assert.match(odd.errors.join("\n"), /cells: Pro="Ask sales"/, "unread cells are shown in the warning");
  // Promo year: explicit, else this year, else next year once the date is long past.
  assert.deepEqual(CF.parseFusionPromo("20% off Copilot Fusion until Jan 15, 2027", now), { pct: 20, until: "2027-01-15" });
  assert.equal(CF.parseFusionPromo("10% off Copilot Fusion usage until Feb 2", now).until, "2027-02-02");
  assert.equal(CF.parseFusionPromo("Copilot Fusion is included", now), null);
  assert.ok(CF.promoActive({ pct: 30, until: "2026-12-31" }, "2026-12-31") && !CF.promoActive({ pct: 30, until: "2026-12-31" }, "2027-01-01"));
});

test("Copilot Fusion: AA runs map to levels; agent-only rows per plan with the promotion applied", () => {
  const configs = [
    { agentSlug: "copilot-cli", agentName: "GitHub Copilot CLI", baseSlug: "copilot-fusion", label: "Copilot Fusion (Max)", effort: "max", isRouter: true, index: 60, costPerTaskUsd: 4.13 },
    { agentSlug: "copilot-cli", agentName: "GitHub Copilot CLI", baseSlug: "copilot-fusion", label: "Copilot Fusion (Standard)", isRouter: true, index: 50, costPerTaskUsd: 1.1 },
    { agentSlug: "copilot-cli", agentName: "GitHub Copilot CLI", baseSlug: "mai-code-2", label: "MAI Code 2", effort: "default", index: 39, costPerTaskUsd: 0.6 },
    { agentSlug: "devin-cli", agentName: "Devin", baseSlug: "devin-fusion", label: "Devin Fusion (Max)", isRouter: true, index: 58, costPerTaskUsd: 8.75 },
  ];
  const runs = CF.fusionRuns(configs);
  assert.deepEqual([...runs.keys()].sort(), ["max", "standard"], "Devin's router is not Copilot Fusion");
  const tiers = [
    { plan: "GitHub Copilot Pro", feeUsd: 10, creditsUsd: 15, multiple: 1.5 },
    { plan: "GitHub Copilot Pro+", feeUsd: 39, creditsUsd: 70, multiple: 70 / 39 },
  ];
  const fusion = { levels: { standard: ["Free", "Pro", "ProPlus", "Max"], high: ["ProPlus", "Max"], max: ["ProPlus", "Max"] }, promo: { pct: 30, until: "2026-12-31" }, errors: [] };
  const unscored = new Map(tiers.map((t) => [t.plan, new Set(["mai-code-2", "mai-code-2-flash"])]));
  const b = CF.buildCopilotAgentOnlyRows({ tiers, fusion, configs, unscored, today: "2026-12-14" });
  const key = (r) => `${r.plan}|${r.baseModelId}@${r.effort}`;
  assert.deepEqual(b.rows.map(key).sort(), [
    "GitHub Copilot Pro+|copilot-fusion@default",
    "GitHub Copilot Pro+|copilot-fusion@max",
    "GitHub Copilot Pro+|mai-code-2@default",
    "GitHub Copilot Pro|copilot-fusion@default",
    "GitHub Copilot Pro|mai-code-2@default",
  ]);
  assert.equal(b.fusionRows, 3);
  assert.equal(b.modelRows, 2);
  assert.ok(b.missing.some((m) => /Fusion High: no AA coding-agent run/.test(m)));
  assert.ok(b.missing.some((m) => /mai-code-2-flash/.test(m)));
  const fx = b.rows.find((r) => r.plan === "GitHub Copilot Pro" && r.kind === "fusion");
  assert.ok(Math.abs(fx.subsidyMultiple - 1.5 / 0.7) < 1e-9, "promo divides the Fusion multiple");
  // A run AA lists as unavailable still counts for a model the plan offers; Copilot CLI's run wins over the
  // editor agent's at the same effort, and a model the plans page doesn't list gets no row.
  const mai = CF.buildCopilotAgentOnlyRows({
    tiers: [tiers[0]],
    fusion: null,
    configs: [
      { agentSlug: "github-copilot", agentName: "GitHub Copilot", baseSlug: "mai-code-2", effort: "default", unavailable: true, index: 39, costPerTaskUsd: 0.5 },
      { agentSlug: "copilot-cli", agentName: "GitHub Copilot CLI", baseSlug: "mai-code-2-1", label: "MAI Code 2.1 (Max)", effort: "max", unavailable: true, index: 53.5, costPerTaskUsd: 0.52 },
    ],
    unscored: new Map([[tiers[0].plan, new Set(["mai-code-2"])]]),
    today: "2026-12-14",
  });
  assert.deepEqual(mai.rows.map((r) => `${r.baseModelId}@${r.effort} ${r.run.agentSlug}`), ["mai-code-2@default github-copilot"]);
  const pick = CF.buildCopilotAgentOnlyRows({
    tiers: [tiers[0]], fusion: null, unscored: new Map([[tiers[0].plan, new Set(["mai-code-2"])]]), today: "2026-12-14",
    configs: [
      { agentSlug: "github-copilot", agentName: "GitHub Copilot", baseSlug: "mai-code-2", effort: "default", index: 39, costPerTaskUsd: 0.5 },
      { agentSlug: "copilot-cli", agentName: "GitHub Copilot CLI", baseSlug: "mai-code-2", effort: "default", index: 41, costPerTaskUsd: 0.55 },
    ],
  });
  assert.deepEqual(pick.rows.map((r) => r.run.agentSlug), ["copilot-cli"]);
  const after = CF.buildCopilotAgentOnlyRows({ tiers, fusion, configs, unscored, today: "2027-01-01" });
  assert.equal(after.rows.find((r) => r.kind === "fusion").subsidyMultiple, 1.5, "promo ends on its date");
  // An entry: no task cost or Intelligence Index, the agent run, the plan's own subsidy chain.
  const donor = entries.find((e) => e.plan === "GitHub Copilot Pro" && e.rel && !e.unmetered && !e.agentOnly);
  if (!donor) return;
  const e = CF.agentOnlyEntry(fx, donor, {
    nowIso: "2026-12-14T00:00:00Z", planUrl: "u", aaUrl: "a", planSlug: (p) => p.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    color: () => "#888888", creator: null, name: null, effortLabels: {}, REL,
  });
  assert.equal(e.agentOnly, true);
  assert.equal(e.intelligenceIndex, null);
  assert.equal(e.aaCostPerTaskUsd, null);
  assert.equal(e.codingAgent.index, 50);
  assert.equal(e.codingAgent.costPerTaskUsd, 1.1);
  assert.equal(e.modelCreator, "GitHub");
  assert.equal(e.rel.chain, donor.rel.chain);
  assert.equal(e.rel.w.task, donor.rel.w.task);
  assert.equal(e.rel.c.task, undefined, "no task cost on an agent-only row");
  assert.ok(e.rel.c.agent > 0 && REL.LEVELS.includes(e.rel.level));
});

test("Agent-only rows: Coding Agent score and cost only, never an Intelligence Index or task cost", () => {
  for (const e of entries.filter((x) => x.agentOnly)) {
    assert.equal(e.origin, "github-copilot", `${e.id}: agent-only rows are Copilot's`);
    assert.ok(e.intelligenceIndex == null && e.aaCostPerTaskUsd == null, `${e.id}: task values on an agent-only row`);
    assert.ok(e.codingAgent?.costPerTaskUsd > 0 && Number.isFinite(e.codingAgent.index), `${e.id}: no agent run`);
    assert.ok(e.subsidyMultiple > 0, `${e.id}: subsidy`);
  }
  const gh = dataset.sources?.githubCopilot || {};
  if (gh.fusion) assert.ok(Array.isArray(gh.fusion.errors), "sources.githubCopilot.fusion.errors missing");
  console.log(`     Agent-only Copilot rows: ${entries.filter((x) => x.agentOnly).map((x) => `${x.plan} ${x.modelDisplay} ${x.codingAgent.index} @ $${x.codingAgent.costPerTaskUsd}`).join("; ") || "none"}`);
  if (gh.fusion) console.log(`     Copilot Fusion levels: ${JSON.stringify(gh.fusion.levels)}; promo ${JSON.stringify(gh.fusion.promo)}; errors ${JSON.stringify(gh.fusion.errors)}`);
});

test("Agent-only rows show with the Coding Agent score and agent cost, and stay out of the default view", () => {
  const donor = entries.find((e) => e.plan === "GitHub Copilot Pro+" && e.rel && !e.unmetered && !e.agentOnly);
  if (!donor) return;
  const tier = { plan: donor.plan, feeUsd: 39, creditsUsd: 70, multiple: 70 / 39 };
  const run = { agentSlug: "copilot-cli", agentName: "GitHub Copilot CLI", baseSlug: "copilot-fusion", label: "Copilot Fusion (Max)", effort: "max", isRouter: true, index: 60, costPerTaskUsd: 4.13 };
  const [r] = CF.buildCopilotAgentOnlyRows({ tiers: [tier], fusion: { levels: { max: ["ProPlus"] }, promo: null, errors: [] }, configs: [run], unscored: new Map(), today: "2026-12-14" }).rows;
  const e = CF.agentOnlyEntry(r, donor, {
    nowIso: dataset.generatedAt || "2026-12-14T00:00:00Z", planUrl: donor.planUrl, aaUrl: "https://artificialanalysis.ai/agents/coding-agents",
    planSlug: (p) => p.toLowerCase().replace(/\+/g, " plus ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    color: () => donor.color, creator: null, name: null, effortLabels: {}, REL,
  });
  Object.assign(e, { priceUsdMonthly: e.priceUsd, priceUsdYearly: null, billingYearly: "none", includedCredits: [], includedCreditsStatus: "none" });
  const data = { ...dataset, entries: [...entries, e] };
  const has = (app) => app.getFilteredRows(app.getAllEntriesResolved(), "speculative").some((x) => x.id === e.id || x.entry?.id === e.id || (x.rows || []).some((y) => y.id === e.id));
  assert.ok(!has(loadApp("", { data })), "agent-only row in the default (Intelligence Index, task cost) view");
  assert.ok(has(loadApp("mode=agent&bench=codingAgentIndex&plans=all&efforts=all", { data })), "agent-only row missing from the Coding Agent view");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) {
  process.exit(1);
}
