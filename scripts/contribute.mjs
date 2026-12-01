#!/usr/bin/env node
/**
 * Data for the site's "Contribute a measurement" dialog, built from the kit pages at refresh time
 * (scripts/refresh-data.mjs writes it to combined.json as `contribute`).
 *
 *   node scripts/contribute.mjs            # prints the section for public/data/combined.json
 *
 * Every command is a line of a kit page with only its plan values swapped in (`--plan`,
 * `--provider`, `--model`, `--harness`, `--vendor`, key variables), so the dialog and the docs
 * cannot drift: scripts/test-site.mjs checks each line against the pages. The prompts are the
 * canonical copy-this-prompt blocks of kits/README.md, unchanged. A page that no longer has a
 * line this module looks for throws, and the refresh leaves the section out.
 *
 * Plans: every plan on the site with a kit (scripts/measurement-needs.mjs statusKeyFor), in the
 * Most needed order (rankPlans).
 *
 * Worst-case time ("ends"), in minutes, null when the page gives none:
 *   run    the plan's runs started by hand. Codex: the Values table's longest time, plus the
 *          5-hour pauses on the plans the page names. The other kits stop a hand-started run only
 *          at its cap; their pages say the time is unknown until the first real run.
 *   start  the background job of `start`, which stops each run after `--max-hours` (the page's
 *          "Where to run" default). Only kits and meters `start` runs on (automatic meters).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codexIdForPlan } from "./kit-status.mjs";
import { planGroup, planSlug, rankPlans, statusKeyFor } from "./measurement-needs.mjs";
import { ADAPTERS as API_ADAPTERS } from "../kits/api-plan/scripts/adapters.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

export const SITE_URL = "https://melo-foundation.github.io/ai-plan-value/";
export const PROMPT_INTRO = "Or paste one of these into an AI coding tool.";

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

/** "3 h 15 min" → 195. */
function minutesOf(text) {
  const m = /^(?:(\d+) h)?\s*(?:(\d+) min)?$/.exec(String(text).trim());
  if (!m || (!m[1] && !m[2])) return null;
  return 60 * Number(m[1] || 0) + Number(m[2] || 0);
}

/** `--max-hours` defaults of a page's "Where to run": { run, arm }. */
function maxHoursOf(md, rel) {
  const m = /after `--max-hours` \(default (\d+)(?:; token-weight arms (\d+))?\)/.exec(md);
  if (!m) throw new Error(`${rel}: no --max-hours default`);
  return { run: Number(m[1]), arm: m[2] != null ? Number(m[2]) : Number(m[1]) };
}

/** The first issue-form link of a page's "## Send your result" section, or null. */
function sendUrlOf(md) {
  const at = md.search(/^## Send your result$/m);
  if (at < 0) return null;
  return /\((https:\/\/github\.com\/[^)]+\/issues\/new\?template=[^)]+)\)/.exec(md.slice(at))?.[1] ?? null;
}

const setPlan = (cmd, plan) => cmd.replace(/--plan "[^"]*"/, `--plan "${plan}"`).replace(/--plan (?!")\S+/, `--plan ${plan}`);
const setFlag = (cmd, flag, v) => cmd.replace(new RegExp(`${flag} \\S+`), `${flag} ${v}`);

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

/** The kit pages, read once. */
function pages() {
  const rels = ["kits/README.md", "kits/codex/README.md", "kits/claude-code/README.md", "kits/api-plan/README.md", "kits/harness/README.md"];
  const out = Object.fromEntries(rels.map((r) => [r, read(r)]));
  const harness = JSON.parse(read("kits/harness/kit.json"));
  for (const h of harness.harnesses) out[h.readme] = read(h.readme);
  return { md: out, harness };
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

function codexPlan(plan, P) {
  const rel = "kits/codex/README.md";
  const md = P.md[rel];
  const C = pageCommands(md);
  const id = codexIdForPlan(plan);
  const opt = id === "plus" ? "" : ` --plan ${id}`; // Plus: `plus` (optional); Pro: required
  const runA = find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs run --arm A$/, rel) + opt;
  const runB = find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs run --arm B$/, rel) + opt;
  const billing = find(C, /^[A-Z_]+=\S+ .*codex-quota\.mjs billing-check$/, rel);
  // Values: longest times per plan; 5-hour pauses on the plans the page names
  const label = plan.replace(/^ChatGPT /, "");
  const row = tableRows(md, "| Plan | Tasks at a time, A |", rel).find((r) => r[0] === label);
  if (!row) throw new Error(`${rel}: no Values row for ${label}`);
  const pausePlans = (/If the 5-hour limit reaches \d+% \(([^)]+)\)/.exec(md)?.[1] || "").split(/,\s*/);
  const pause = /up to (\d+) h to run A or run B, and up to (\d+) h to A and B back to back/.exec(md);
  if (!pause) throw new Error(`${rel}: no 5-hour pause sentence`);
  const paused = pausePlans.includes(label);
  const std = minutesOf(row[2]) + (paused ? 60 * Number(pause[1]) : 0);
  const full = minutesOf(row[5]) + (paused ? 60 * Number(pause[2]) : 0);
  return {
    page: rel,
    kitPath: "kits/codex",
    full: true,
    setup: [find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs check$/, rel) + opt, setPlan(find(C, /codex-quota\.mjs smoke --plan \S+$/, rel), id)],
    standard: [runA],
    fullRuns: [runA, runB, find(C, /^node kits\/codex\/scripts\/codex-quota\.mjs compare --latest$/, rel) + opt],
    send: sendUrlOf(md),
    billing: { command: billing, keys: keysText(keyVarsOf(billing)) },
    ends: { run: { standard: std, full }, start: { standard: std, full } },
  };
}

function claudePlan(plan, id, P) {
  const rel = "kits/claude-code/README.md";
  const md = P.md[rel];
  const C = pageCommands(md);
  const run7d = setPlan(find(C, /quota-probe\.mjs run --model \S+ --bar 7d --class interactive --plan \S+ --submitter /, rel), id);
  const run5h = setPlan(find(C, /quota-probe\.mjs run --model \S+ --bar 5h --class interactive --plan \S+ --submitter /, rel), id);
  const setRaw = find(C, /quota-probe\.mjs set-raw /, rel);
  const billing = find(C, /^[A-Z_]+=\S+ .*quota-probe\.mjs billing-check$/, rel);
  const standardOnly = (/on (\w+) run Standard only/.exec(md)?.[1] || "").toLowerCase();
  const full = id !== standardOnly;
  const h = maxHoursOf(md, rel);
  return {
    page: rel,
    kitPath: "kits/claude-code",
    full,
    setup: [find(C, /^unset CLAUDE_CODE_ENTRYPOINT$/, rel), find(C, /^export DISABLE_AUTOUPDATER=1$/, rel)],
    afterDownload: [find(C, /quota-probe\.mjs probe --oauth$/, rel), find(C, /quota-probe\.mjs probe --ping$/, rel)],
    standard: [run7d, setRaw],
    fullRuns: full ? [run7d, setRaw, run5h, setRaw] : null,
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
  const check = setPlan(setFlag(find(C, /harness-quota\.mjs check --harness \S+ --plan "[^"]*"$/, rel), "--harness", id), plan);
  const smoke = setPlan(find(T, /harness-quota\.mjs smoke --harness /, h.readme), plan);
  const run = setPlan(find(T, /harness-quota\.mjs run --harness /, h.readme), plan);
  if (!/run it again with `--arm B`/.test(md)) throw new Error(`${rel}: Full is no longer "run it again with --arm B"`);
  const billingCmd = pageCommands(md).find((x) => /billing-check --harness (\S+)/.exec(x)?.[1] === id) || null;
  const mh = maxHoursOf(md, rel);
  const start = h.meter === "auto"; // start stops on a typed-in meter
  return {
    page: h.readme,
    kitPath: h.readme,
    full: true,
    setup: [check, smoke],
    standard: [run],
    fullRuns: [run, `${run} --arm B`],
    send: sendUrlOf(md),
    billing: billingCmd ? { command: billingCmd, keys: keysText(keyVarsOf(billingCmd)) } : null,
    ends: { run: { standard: null, full: null }, start: start ? { standard: 60 * mh.run, full: 120 * mh.run } : null },
  };
}

function apiPlan(plan, id, P, dataset) {
  const rel = "kits/api-plan/README.md";
  const md = P.md[rel];
  const C = pageCommands(md);
  const prov = tableRows(md, "| `--provider` | Plans |", rel).find((r) => r[0] === `\`${id}\``);
  if (!prov) throw new Error(`${rel}: no Providers row for ${id}`);
  const keyVar = /`([A-Z][A-Z0-9_]+)`/.exec(prov[2])?.[1];
  const model = /`([^`]+)`/.exec(prov[3])?.[1];
  const automatic = /^automatic\b/.test(prov[4]);
  if (!keyVar || !model) throw new Error(`${rel}: Providers row ${id} lacks a key variable or model`);
  // The site plan name the kit takes: the plan itself, else its (mixed) variant (the page's pick outside peak hours).
  const names = [...new Set((dataset.entries || []).filter((e) => planGroup(e.plan) === plan).map((e) => e.plan))].sort();
  const name = names.includes(plan) ? plan : names.includes(`${plan} (mixed)`) ? `${plan} (mixed)` : names[0] || plan;
  // --region: "(CN)" plans on a provider whose Options row takes cn; a plan the Providers row names with its region
  const regionRow = tableRows(md, "| Option | Values | Default |", rel).find((r) => r[0] === "`--region`")?.[1] || "";
  const regionOf = Object.fromEntries([...regionRow.matchAll(/((?:`\w+`(?:, )?)+): `(\w+)`/g)].flatMap((m) => [...m[1].matchAll(/`(\w+)`/g)].map((p) => [p[1], m[2]])));
  const named = [...prov[1].matchAll(/([^;,]+?) \(`--region (\w+)`/g)].find((m) => m[1].trim() === plan)?.[2];
  const region = named || (/\(CN\)$/.test(plan) && regionOf[id] === "cn" ? "cn" : null);
  const fill = (cmd) => {
    let c = setPlan(setFlag(setFlag(cmd, "--provider", id), "--model", model), name);
    if (region) c = c.replace(/(--plan "[^"]*")/, `$1 --region ${region}`);
    return c;
  };
  const run = fill(find(C, /api-plan\.mjs run --provider \S+ --model \S+ --plan "[^"]*"$/, rel));
  const arms = C.filter((x) => /api-plan\.mjs run --provider .* --arm \w+$/.test(x)).map(fill);
  if (arms.length < 4) throw new Error(`${rel}: fewer than 4 token-weight arms`);
  let weights = find(C, /api-plan\.mjs weights --runs </, rel);
  // "On `--api anthropic` (MiniMax by default) also run `--arm write`."
  if (API_ADAPTERS[id]?.api === "anthropic" && /also run `--arm write`/.test(md)) {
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
  return {
    page: rel,
    kitPath: "kits/api-plan",
    full: automatic, // "Full: … Needs an automatic meter."
    setup: [find(C, /^export [A-Z_]+=<your key>$/, rel).replace(/export [A-Z_]+=/, `export ${keyVar}=`), fill(find(C, /api-plan\.mjs check --provider /, rel)), fill(find(C, /api-plan\.mjs smoke --provider /, rel))],
    standard: [run],
    fullRuns: automatic ? [run, ...arms, weights] : null,
    send: sendUrlOf(md),
    billing,
    ends: { run: { standard: null, full: null }, start: automatic ? { standard: 60 * mh.run, full: 60 * mh.run + 60 * mh.arm * arms.length } : null },
  };
}

/**
 * The `contribute` section: { prompts: { standard, full }, plans: [{ plan, slug, tool, kit, full,
 * terminal: { standard: [lines], full: [lines] | null }, billing: { command, keys } | null,
 * ends: { run: { standard, full }, start: { standard, full } | null } }] }.
 */
export function buildContribute(dataset) {
  const P = pages();
  const prompts = canonicalPrompts(P.md["kits/README.md"]);
  const tools = toolNames(P.md["kits/README.md"]);
  const download = downloadLines(P.md["kits/README.md"]);
  const plans = [];
  for (const r of rankPlans(dataset).plans) {
    const key = statusKeyFor(r.plan);
    if (!key) continue;
    const k =
      key.kit === "codex" ? codexPlan(r.plan, P) : key.kit === "claude-code" ? claudePlan(r.plan, key.id, P) : key.kit === "harness" ? harnessPlan(r.plan, key.id, P) : key.kit === "api-plan" ? apiPlan(r.plan, key.id, P, dataset) : null;
    if (!k) throw new Error(`no wizard data for kit ${key.kit}`);
    // Claude Code: the page's terminal setup comes before the download
    const pre = k.afterDownload ? [...k.setup, ...download, ...k.afterDownload] : [...download, ...k.setup];
    const tail = k.send ? [`# Send: ${k.send}`] : [];
    plans.push({
      plan: r.plan,
      slug: planSlug(r.plan),
      tool: tools[k.page] || tools[`kits/${key.kit}/README.md`] || key.kit,
      kit: k.kitPath,
      full: k.full,
      terminal: { standard: [...pre, ...k.standard, ...tail], full: k.fullRuns ? [...pre, ...k.fullRuns, ...tail] : null },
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
