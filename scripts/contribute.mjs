#!/usr/bin/env node
/**
 * Data for the site's "Contribute a measurement" dialog, built from the kit pages at refresh time
 * (scripts/refresh-data.mjs writes it to combined.json as `contribute`).
 *
 *   node scripts/contribute.mjs            # prints the section for public/data/combined.json
 *
 * Every command is a line of a kit page with only its plan values swapped in (`--plan`,
 * `--provider`, `--model`, `--harness`, `--vendor`, key variables), so the dialog and the docs
 * cannot drift: scripts/test-site.mjs checks each line against the pages. `{model}` in a command
 * stands for the model picked in the dialog; Codex and harness pages give `--model` in their
 * options tables, so it is appended to their smoke, run and compare lines. The prompts are the
 * canonical copy-this-prompt blocks of kits/README.md, unchanged. A page that no longer has a line
 * this module looks for throws, and the refresh leaves the section out.
 *
 * Plans: every plan on the site with a kit (scripts/measurement-needs.mjs statusKeyFor), in the
 * Most needed order (rankPlans).
 *
 * Models per plan: the kit's own `--model` list (the page's options row; Codex: those the site
 * prices; API plans: the provider's default plus the plan's models on the site, as `plans` prints
 * them). Order: the model Most needed names for the plan, then the plan's least certain cells
 * (largest σ first), then the rest in the kit's order. Default (prompt step 2): the Most needed
 * model when the kit lists it, else the kit's default. Models with a limit of their own
 * (measurement-needs separateLimit) are listed but never the default.
 *
 * Steps ("Steps to follow"): the commands grouped per action, each with a short title and at most
 * one value (`ok` where the page says the setup check ends with it; the end time on the first run).
 *
 * Worst-case time ("ends"), in minutes, null when the page gives none:
 *   run    the plan's runs started by hand. Codex: per model, the kit's own longest time
 *          (codex-quota.mjs pacing + longestMin, the numbers of the page's Values table for the
 *          default model) plus the 5-hour pauses on the plans the page names. The other kits stop
 *          a hand-started run only at its cap; their pages say the time is unknown.
 *   start  the background job of `start`, which stops each run after `--max-hours` (the page's
 *          "Where to run" default). Only kits and meters `start` runs on (automatic meters).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexIdForPlan } from "./kit-status.mjs";
import { isDefaultVisible, planGroup, planSlug, rankPlans, separateLimit, statusKeyFor } from "./measurement-needs.mjs";
import { ADAPTERS as API_ADAPTERS, apiModelOf } from "../kits/api-plan/scripts/adapters.mjs";
import { siteModelId } from "../kits/api-plan/scripts/site.mjs";
import { PRICED_MODELS, longestMin, pacing, pricesFromSite } from "../kits/codex/scripts/codex-quota.mjs";
import { planById } from "../kits/codex/scripts/plans.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

export const SITE_URL = "https://melo-foundation.github.io/ai-plan-value/";
export const PROMPT_INTRO = "Or paste one of these into an AI coding tool.";
export const MODEL = "{model}";

/** The text inside the ```text block after the line starting with `label`, past `from`. */
function fencedAfter(md, rel, label, from = 0) {
  const at = md.indexOf(`\n${label}`, from);
  if (at < 0) throw new Error(`${rel}: no "${label}" block`);
  const open = md.indexOf("```text\n", at);
  const close = md.indexOf("\n```\n", open + 8);
  if (open < 0 || close < 0) throw new Error(`${rel}: no \`\`\`text block after "${label}"`);
  return { text: md.slice(open + 8, close + 1), end: close + 5 };
}

/** The canonical Standard and Full prompts of kits/README.md, without their fences, byte for byte. */
export function canonicalPrompts(md = read("kits/README.md")) {
  const at = md.indexOf(PROMPT_INTRO);
  if (at < 0) throw new Error("kits/README.md: no copy-this-prompt blocks");
  const std = fencedAfter(md, "kits/README.md", "Standard (", at);
  const full = fencedAfter(md, "kits/README.md", "Full (", std.end);
  return { standard: std.text, full: full.text };
}

/**
 * Every command line of a page: indented code lines, lines of non-prompt fenced blocks, and inline
 * code spans that start with `node kits/` or a key variable. Trimmed.
 */
export function pageCommands(md) {
  const out = [];
  let fence = null;
  for (const line of md.split("\n")) {
    const f = /^\s*```(\w*)/.exec(line);
    if (f) {
      fence = fence == null ? f[1] : null;
      continue;
    }
    if (fence != null) {
      if (fence !== "text" && line.trim()) out.push(line.trim());
      continue;
    }
    if (/^ {4,}\S/.test(line)) out.push(line.trim());
    for (const m of line.matchAll(/`((?:node kits\/|[A-Z][A-Z0-9_]+=)[^`]+)`/g)) out.push(m[1].trim());
  }
  return out;
}

function find(cmds, re, rel) {
  const c = cmds.find((x) => re.test(x));
  if (!c) throw new Error(`${rel}: no command matching ${re}`);
  return c;
}

/** Rows of the first markdown table whose header row starts with `head`: arrays of trimmed cells. */
function tableRows(md, head, rel) {
  const lines = md.split("\n");
  const i = lines.findIndex((l) => l.startsWith(head));
  if (i < 0) throw new Error(`${rel}: no table "${head}"`);
  const rows = [];
  for (let j = i + 2; j < lines.length && lines[j].startsWith("|"); j++) rows.push(lines[j].split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()));
  return rows;
}

/** A page's `| \`--model\` | values | default |` options row: { ids, def }. */
function modelRow(md, rel) {
  const line = md.split("\n").find((l) => l.startsWith("| `--model` |"));
  if (!line) throw new Error(`${rel}: no --model options row`);
  const c = line.split(/(?<!\\)\|/).slice(1, -1).map((x) => x.trim());
  const def = /`([^`]+)`/.exec(c[2])?.[1];
  if (!def) throw new Error(`${rel}: --model row has no default`);
  // ids: the leading list of backticked ids, up to the first ";" note
  const ids = [...c[1].split(";")[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  return { ids: ids.length ? ids : [def], def };
}

/** `--max-hours` defaults of a page's "Where to run": { run, arm }. */
function maxHoursOf(md, rel) {
  const m = /after `--max-hours` \(default (\d+)(?:; token-weight arms (\d+))?\)/.exec(md);
  if (!m) throw new Error(`${rel}: no --max-hours default`);
  return { run: Number(m[1]), arm: m[2] != null ? Number(m[2]) : Number(m[1]) };
}

/**
 * The issue link to send the result: the first issue-form link of the page's "## Send your result"
 * section; else the issue form the page's "## Submit" section names (`"<name>" issue`), from
 * .github/ISSUE_TEMPLATE. Null when neither.
 */
function sendUrlOf(md) {
  const at = md.search(/^## Send your result$/m);
  if (at >= 0) {
    const m = /\((https:\/\/github\.com\/[^)]+\/issues\/new\?template=[^)]+)\)/.exec(md.slice(at));
    if (m) return m[1];
  }
  const sub = md.search(/^## Submit$/m);
  const name = sub >= 0 ? /"([^"]+)" issue/.exec(md.slice(sub, sub + 2000))?.[1] : null;
  if (!name) return null;
  const dir = path.join(ROOT, ".github", "ISSUE_TEMPLATE");
  for (const f of fs.readdirSync(dir).sort()) {
    if (new RegExp(`^name:\\s*"?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"?\\s*$`, "m").test(fs.readFileSync(path.join(dir, f), "utf8"))) {
      return `https://github.com/melo-foundation/ai-plan-value/issues/new?template=${f}`;
    }
  }
  return null;
}

const setPlan = (cmd, plan) => cmd.replace(/--plan "[^"]*"/, `--plan "${plan}"`).replace(/--plan (?!")\S+/, `--plan ${plan}`);
const setFlag = (cmd, flag, v) => cmd.replace(new RegExp(`${flag} \\S+`), `${flag} ${v}`);
/** "ok" when the page says its setup check must end with it. */
const okOf = (md) => (/check the setup; it must end with `ok`/.test(md) ? "ok" : null);

// Key variable prefix → vendor name, for the short "keys" value next to the billing check box.
const KEY_VENDOR = { OPENAI: "OpenAI", ANTHROPIC: "Anthropic", MOONSHOT: "Moonshot", STEPFUN: "StepFun", ZAI: "Z.ai", MINIMAX: "MiniMax", MIMO: "MiMo", DEEPSEEK: "DeepSeek", XAI: "xAI", GEMINI: "Gemini", DASHSCOPE: "DashScope", MISTRAL: "Mistral" };
/** ["OPENAI_API_KEY", "OPENAI_ADMIN_KEY"] → "OpenAI key + admin key". */
export function keysText(vars) {
  return vars.map((v) => (/_ADMIN_KEY$/.test(v) ? "admin key" : `${KEY_VENDOR[v.replace(/_(API_)?KEY$/, "")] || v} key`)).join(" + ");
}
const keyVarsOf = (cmd) => [...cmd.matchAll(/(?:^|\s)([A-Z][A-Z0-9_]+)=/g)].map((m) => m[1]);

// API plan provider → `billing-check --vendor` of the same company (kits/api-plan/README.md "Billing check").
// Providers that resell other vendors' models (DeepRelay, Ollama, OpenCode) and Bailian (needs the
// workspace --base-url) have none.
const API_BILLING_VENDOR = { kimi: "moonshot", glm: "glm", minimax: "minimax", step: "stepfun", mimo: "mimo" };

/**
 * The Codex kit's prices for the run-time estimates: from the dataset being built, as the kit
 * prices from the live site data; kits/codex/prices.json when the dataset cannot price a model.
 */
function codexPricesOf(dataset) {
  try {
    return pricesFromSite(dataset, PRICED_MODELS, "the dataset");
  } catch {
    return JSON.parse(read("kits/codex/prices.json"));
  }
}

/** The kit pages, read once. */
function pages(dataset) {
  const rels = ["kits/README.md", "kits/codex/README.md", "kits/claude-code/README.md", "kits/api-plan/README.md", "kits/harness/README.md"];
  const out = Object.fromEntries(rels.map((r) => [r, read(r)]));
  const harness = JSON.parse(read("kits/harness/kit.json"));
  for (const h of harness.harnesses) out[h.readme] = read(h.readme);
  return { md: out, harness, codexPrices: codexPricesOf(dataset) };
}

/** Tool name per kit page, from the kits/README.md table (the link text of its Tool cell). */
function toolNames(index) {
  const out = {};
  for (const r of tableRows(index, "| Plans | Tool |", "kits/README.md")) {
    const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(r[1]);
    if (m) out[`kits/${m[2]}`] = m[1];
  }
  return out;
}

/** Download lines: the Linux and macOS block of kits/README.md. */
function downloadLines(index) {
  const m = /Linux and macOS:\n\n```sh\n([\s\S]*?)\n```/.exec(index);
  if (!m) throw new Error("kits/README.md: no Linux and macOS download block");
  return m[1].split("\n").map((l) => l.trim()).filter(Boolean);
}

const step = (title, commands, extra = {}) => ({ title, commands, ...extra });

function codexPlan(plan, P) {
  const rel = "kits/codex/README.md";
  const md = P.md[rel];
  const C = pageCommands(md);
  const id = codexIdForPlan(plan);
  const opt = id === "plus" ? "" : ` --plan ${id}`; // Plus: `plus` (optional); Pro: required
  const withModel = (c) => `${c} --model ${MODEL}`;
  const runA = withModel(find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs run --arm A$/, rel) + opt);
  const runB = withModel(find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs run --arm B$/, rel) + opt);
  const billing = find(C, /^[A-Z_]+=\S+ .*codex-quota\.mjs billing-check$/, rel);
  // 5-hour pauses on the plans the page names
  const label = plan.replace(/^ChatGPT /, "");
  const pausePlans = (/If the 5-hour limit reaches \d+% \(([^)]+)\)/.exec(md)?.[1] || "").split(/,\s*/);
  const pause = /up to (\d+) h to run A or run B, and up to (\d+) h to A and B back to back/.exec(md);
  if (!pause) throw new Error(`${rel}: no 5-hour pause sentence`);
  const paused = pausePlans.includes(label);
  // models: the page's --model values the site prices
  const mr = modelRow(md, rel);
  const ids = mr.ids.filter((m) => PRICED_MODELS.includes(m) && P.codexPrices.models?.[m]);
  const byModel = {};
  for (const m of ids) {
    const a = longestMin(pacing({ arm: "A", plan: planById(id), model: m, prices: P.codexPrices }));
    const b = longestMin(pacing({ arm: "B", plan: planById(id), model: m, prices: P.codexPrices }));
    const t = { standard: a + (paused ? 60 * Number(pause[1]) : 0), full: a + b + (paused ? 60 * Number(pause[2]) : 0) };
    byModel[m] = { run: t, start: t };
  }
  const setup = [
    step("Setup check", [find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs check$/, rel) + opt], { value: okOf(md) }),
    step("Smoke check", [withModel(setPlan(find(C, /codex-quota\.mjs smoke --plan \S+$/, rel), id))]),
  ];
  return {
    page: rel,
    kitPath: "kits/codex",
    full: true,
    models: { ids, def: mr.def },
    setup,
    standard: [step("Run A", [runA], { ends: true })],
    fullRuns: [step("Run A", [runA], { ends: true }), step("Run B", [runB]), step("Compare A and B", [withModel(find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs compare --latest$/, rel) + opt)])],
    send: sendUrlOf(md),
    billing: { command: billing, keys: keysText(keyVarsOf(billing)) },
    ends: { run: byModel[mr.def].run, start: byModel[mr.def].start, byModel },
  };
}

function claudePlan(plan, id, P) {
  const rel = "kits/claude-code/README.md";
  const md = P.md[rel];
  const C = pageCommands(md);
  const run = (bar) => setFlag(setPlan(find(C, new RegExp(`quota-probe\\.mjs run --model \\S+ --bar ${bar} --class interactive --plan \\S+ --submitter `), rel), id), "--model", MODEL);
  const setRaw = find(C, /quota-probe\.mjs set-raw /, rel);
  const billing = find(C, /^[A-Z_]+=\S+ .*quota-probe\.mjs billing-check$/, rel);
  const standardOnly = (/on (\w+) run Standard only/.exec(md)?.[1] || "").toLowerCase();
  const full = id !== standardOnly;
  const h = maxHoursOf(md, rel);
  const weekly = [step("Weekly-bar run", [run("7d")], { ends: true }), step("Upload the raw file", [setRaw])];
  return {
    page: rel,
    kitPath: "kits/claude-code",
    full,
    models: modelRow(md, rel),
    before: [step("Prepare the terminal", [find(C, /^unset CLAUDE_CODE_ENTRYPOINT$/, rel), find(C, /^export DISABLE_AUTOUPDATER=1$/, rel)])],
    setup: [step("Setup check", [find(C, /quota-probe\.mjs probe --oauth$/, rel)]), step("Smoke check", [find(C, /quota-probe\.mjs probe --ping$/, rel)])],
    standard: weekly,
    fullRuns: full ? [...weekly, step("5h-bar run", [run("5h")]), step("Upload the raw file", [setRaw])] : null,
    send: sendUrlOf(md),
    billing: { command: billing, keys: keysText(keyVarsOf(billing)) },
    ends: { run: { standard: null, full: null }, start: { standard: 60 * h.run, full: full ? 120 * h.run : null } },
  };
}

function harnessPlan(plan, id, P) {
  const rel = "kits/harness/README.md";
  const md = P.md[rel];
  const h = P.harness.harnesses.find((x) => x.id === id);
  const tool = P.md[h.readme];
  const C = pageCommands(md);
  const T = pageCommands(tool);
  const withModel = (c) => `${c} --model ${MODEL}`;
  const check = setPlan(setFlag(find(C, /harness-quota\.mjs check --harness \S+ --plan "[^"]*"$/, rel), "--harness", id), plan);
  const smoke = withModel(setPlan(find(T, /harness-quota\.mjs smoke --harness /, h.readme), plan));
  const run = withModel(setPlan(find(T, /harness-quota\.mjs run --harness /, h.readme), plan));
  if (!/run it again with `--arm B`/.test(md)) throw new Error(`${rel}: Full is no longer "run it again with --arm B"`);
  const billingCmd = C.find((x) => /billing-check --harness (\S+)/.exec(x)?.[1] === id) || null;
  const mh = maxHoursOf(md, rel);
  const start = h.meter === "auto"; // start stops on a typed-in meter
  return {
    page: h.readme,
    kitPath: h.readme,
    full: true,
    models: modelRow(tool, h.readme),
    setup: [step("Setup check", [check], { value: okOf(md) }), step("Smoke check", [smoke])],
    standard: [step("Run arm A", [run], { ends: true })],
    fullRuns: [step("Run arm A", [run], { ends: true }), step("Run arm B", [`${run} --arm B`])],
    send: sendUrlOf(md),
    billing: billingCmd ? { command: billingCmd, keys: keysText(keyVarsOf(billingCmd)) } : null,
    ends: { run: { standard: null, full: null }, start: start ? { standard: 60 * mh.run, full: 120 * mh.run } : null },
  };
}

function apiPlan(plan, id, P, dataset) {
  const rel = "kits/api-plan/README.md";
  const md = P.md[rel];
  const C = pageCommands(md);
  const ad = API_ADAPTERS[id];
  const prov = tableRows(md, "| `--provider` | Plans |", rel).find((r) => r[0] === `\`${id}\``);
  if (!prov) throw new Error(`${rel}: no Providers row for ${id}`);
  const keyVar = /`([A-Z][A-Z0-9_]+)`/.exec(prov[2])?.[1];
  const def = /`([^`]+)`/.exec(prov[3])?.[1];
  const automatic = /^automatic\b/.test(prov[4]);
  if (!keyVar || !def) throw new Error(`${rel}: Providers row ${id} lacks a key variable or model`);
  // The site plan name the kit takes: the plan itself, else its (mixed) variant (the page's pick outside peak hours).
  const rows = (dataset.entries || []).filter((e) => planGroup(e.plan) === plan);
  const names = [...new Set(rows.map((e) => e.plan))].sort();
  const name = names.includes(plan) ? plan : names.includes(`${plan} (mixed)`) ? `${plan} (mixed)` : names[0] || plan;
  // Models: the provider's default, then the plan's models on the site as `plans` prints them (apiModelOf)
  const ids = [def];
  for (const b of [...new Set(rows.filter((e) => e.plan === name && e.billing === "subscription").map((e) => e.baseModelId))].sort()) {
    const m = apiModelOf(ad, b);
    if (!ids.some((x) => siteModelId(x) === siteModelId(m))) ids.push(m);
  }
  // --region: "(CN)" plans on a provider whose Options row takes cn; a plan the Providers row names with its region
  const regionRow = tableRows(md, "| Option | Values | Default |", rel).find((r) => r[0] === "`--region`")?.[1] || "";
  const regionOf = Object.fromEntries([...regionRow.matchAll(/((?:`\w+`(?:, )?)+): `(\w+)`/g)].flatMap((m) => [...m[1].matchAll(/`(\w+)`/g)].map((p) => [p[1], m[2]])));
  const named = [...prov[1].matchAll(/([^;,]+?) \(`--region (\w+)`/g)].find((m) => m[1].trim() === plan)?.[2];
  const region = named || (/\(CN\)$/.test(plan) && regionOf[id] === "cn" ? "cn" : null);
  const fill = (cmd) => {
    let c = setPlan(setFlag(setFlag(cmd, "--provider", id), "--model", MODEL), name);
    if (region) c = c.replace(/(--plan "[^"]*")/, `$1 --region ${region}`);
    return c;
  };
  const run = fill(find(C, /api-plan\.mjs run --provider \S+ --model \S+ --plan "[^"]*"$/, rel));
  const arms = C.filter((x) => /api-plan\.mjs run --provider .* --arm \w+$/.test(x)).map(fill);
  if (arms.length < 4) throw new Error(`${rel}: fewer than 4 token-weight arms`);
  let weights = find(C, /api-plan\.mjs weights --runs </, rel);
  // "On `--api anthropic` (MiniMax by default) also run `--arm write`."
  if (ad?.api === "anthropic" && /also run `--arm write`/.test(md)) {
    arms.push(arms[0].replace(/--arm \w+$/, "--arm write"));
    weights = weights.replace("<reasoning tag>,", "<reasoning tag>,<write tag>,");
  }
  const vendor = API_BILLING_VENDOR[id];
  let billing = null;
  if (vendor) {
    const row = tableRows(md, "| `--vendor` | Key |", rel).find((r) => r[0] === `\`${vendor}\``);
    const vars = row ? [...row[1].matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1]) : [];
    if (vars.length) {
      const tpl = find(C, /^[A-Z_]+=\S+ node kits\/api-plan\/scripts\/api-plan\.mjs billing-check --vendor \S+$/, rel);
      billing = { command: setFlag(tpl.replace(/^[A-Z_]+=\S+/, vars.map((v) => `${v}=...`).join(" ")), "--vendor", vendor), keys: keysText(vars) };
    }
  }
  const mh = maxHoursOf(md, rel);
  const mixed = step("Mixed run", [run], { ends: true });
  return {
    page: rel,
    kitPath: "kits/api-plan",
    full: automatic, // "Full: … Needs an automatic meter."
    models: { ids, def },
    before: [],
    setup: [
      step("Set the API key", [find(C, /^export [A-Z_]+=<your key>$/, rel).replace(/export [A-Z_]+=/, `export ${keyVar}=`)]),
      step("Setup check", [fill(find(C, /api-plan\.mjs check --provider /, rel))], { value: okOf(md) }),
      step("Smoke check", [fill(find(C, /api-plan\.mjs smoke --provider /, rel))]),
    ],
    standard: [mixed],
    fullRuns: automatic ? [mixed, step("Token-weight runs", arms), step("Fit the weights", [weights])] : null,
    send: sendUrlOf(md),
    billing,
    ends: { run: { standard: null, full: null }, start: automatic ? { standard: 60 * mh.run, full: 60 * mh.run + 60 * mh.arm * arms.length } : null },
  };
}

const baseName = (display) => String(display || "").replace(/\s*\((none|non-reasoning|minimal|low|medium|high|xhigh|max|persistent)\)$/i, "");

/**
 * The plan's model list: [{ id, name }] in the dialog's order, and the default id.
 * ids: the kit's `--model` values; name: the site's display name of the model (else the id).
 */
function modelsFor(plan, kitModels, first, dataset, chains, order = []) {
  const all = dataset.entries || [];
  const nameOf = new Map();
  for (const e of all) if (e.baseModelId && !nameOf.has(e.baseModelId)) nameOf.set(e.baseModelId, baseName(e.modelDisplay));
  // σ and separate limits of the plan's cells, per site model
  const sigma = new Map();
  const own = new Set();
  for (const e of all) {
    if (planGroup(e.plan) !== plan || !isDefaultVisible(e)) continue;
    const b = e.baseModelId;
    if (Number.isFinite(e.rel?.sigma)) sigma.set(b, Math.max(sigma.get(b) ?? 0, e.rel.sigma));
    if (separateLimit(e, chains[e.rel?.chain])) own.add(b);
  }
  const list = kitModels.ids.map((id, i) => ({ id, base: siteModelId(id), i }));
  const firstOf = list.find((m) => m.base === first && !own.has(m.base));
  const rank = (m) => (m === firstOf ? 0 : sigma.has(m.base) ? 1 : 2);
  list.sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? sigma.get(b.base) - sigma.get(a.base) : 0) || a.i - b.i);
  // Most needed: the first model in Most needed's own order (its "measure first" rule) that the kit lists,
  // else the kit's default.
  const nextNeeded = (order || []).map((b) => list.find((m) => m.base === b && !own.has(m.base))).find(Boolean);
  const def = firstOf ? firstOf.id : nextNeeded ? nextNeeded.id : kitModels.def;
  // the model "Most needed" resolves to leads the list
  const at = list.findIndex((m) => m.id === def);
  if (at > 0) list.unshift(...list.splice(at, 1));
  return {
    models: list.map((m) => ({ id: m.id, name: nameOf.get(m.base) || m.id, ...(own.has(m.base) ? { ownLimit: true } : {}) })),
    model: def,
    mostNeeded: def,
  };
}

/**
 * The `contribute` section: { prompts: { standard, full }, plans: [{ plan, slug, tool, kit, full,
 * models: [{ id, name, ownLimit? }], model, steps: { standard: [step], full: [step] | null },
 * send, billing: { command, keys } | null, ends: { run, start, byModel? } }] }.
 * step: { title, commands: [line], value?, ends? }; lines hold `{model}`.
 */
export function buildContribute(dataset) {
  const P = pages(dataset);
  const prompts = canonicalPrompts(P.md["kits/README.md"]);
  const tools = toolNames(P.md["kits/README.md"]);
  const download = step("Download the kit", downloadLines(P.md["kits/README.md"]));
  const chains = dataset.stats?.chains || {};
  const plans = [];
  for (const r of rankPlans(dataset).plans) {
    const key = statusKeyFor(r.plan);
    if (!key) continue;
    const k =
      key.kit === "codex" ? codexPlan(r.plan, P) : key.kit === "claude-code" ? claudePlan(r.plan, key.id, P) : key.kit === "harness" ? harnessPlan(r.plan, key.id, P) : key.kit === "api-plan" ? apiPlan(r.plan, key.id, P, dataset) : null;
    if (!k) throw new Error(`no wizard data for kit ${key.kit}`);
    // the model Most needed names: only for plans its table lists (renderNeeded)
    const listed = !r.priced && (r.score > 0 || r.fails.length);
    const m = modelsFor(r.plan, k.models, listed ? r.firstBase : null, dataset, chains, listed ? r.firstOrder : []);
    const pre = [...(k.before || []), download, ...k.setup];
    plans.push({
      plan: r.plan,
      slug: planSlug(r.plan),
      tool: tools[k.page] || tools[`kits/${key.kit}/README.md`] || key.kit,
      kit: k.kitPath,
      full: k.full,
      ...m,
      steps: { standard: [...pre, ...k.standard], full: k.fullRuns ? [...pre, ...k.fullRuns] : null },
      send: k.send,
      billing: k.billing,
      ends: k.ends,
    });
  }
  return { prompts, plans };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataset = JSON.parse(read("public/data/combined.json"));
  process.stdout.write(`${JSON.stringify(buildContribute(dataset), null, 2)}\n`);
}
