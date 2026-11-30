#!/usr/bin/env node
/**
 * Tested / untested status of every kit and adapter, from kits/status.json, written into the
 * Status cells of kits/README.md and the kit READMEs.
 *
 *   node scripts/kit-status.mjs           # rewrites the Status cells
 *   node scripts/kit-status.mjs --check   # exit 1 when a README cell differs from kits/status.json
 *   node scripts/kit-status.mjs --billing-tested <result.json> [--evidence <text>]
 *                                         # marks the result's vendor / tool tested, rewrites the cells
 *
 * Billing check status (kits/status.json billing, per vendor and tool), filled the same way:
 *   kits/README.md, kits/api-plan/README.md   column Status in the table with a `--vendor` column
 *   kits/harness/README.md                    column Status in the table with a `--harness` column
 *   kits/claude-code/README.md, kits/codex/README.md   the `Billing check status: …` line
 *   docs/RELIABILITY.md                       column Test status of the Billing assumptions table
 *
 * Tables it fills (the Status column or row must already exist):
 *   kits/README.md            column Status; the row's Harness cell names the adapters
 *   kits/codex/README.md      column Status in the table with a `--plan` column
 *   kits/api-plan/README.md   column Status in the table with a `--provider` column
 *   kits/harness/README.md    column Status in the Tools table
 *   kits/harness/<id>.md      the `Status: …` line (page per harness: kit.json harnesses[].readme)
 * scripts/measurement-needs.mjs appends " · untested" to kits/NEEDED.md kit cells from the same file.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verdictText } from "../kits/lib/billing/core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const STATUS_PATH = path.join(ROOT, "kits", "status.json");
export const UNTESTED_TEXT = "Untested";

export function loadStatus(file = STATUS_PATH) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Status entry for kit / adapter id; throws when kits/status.json has no such adapter. */
export function entryOf(status, kit, id) {
  const e = status.kits?.[kit]?.adapters?.[id];
  if (!e) throw new Error(`kits/status.json has no ${kit} / ${id}`);
  return e;
}

export const isTested = (e) => e?.status === "tested";
export const cellText = (e) => (isTested(e) ? `Tested (${e.date})` : UNTESTED_TEXT);

/** One cell for several adapters: "Tested (date)" / "Untested" when they agree, else "Tested: Ultra (date). Untested: Pro, Max". */
export function groupCell(items) {
  const tested = items.filter((it) => isTested(it.entry));
  const untested = items.filter((it) => !isTested(it.entry));
  if (!untested.length) {
    const dates = [...new Set(tested.map((it) => it.entry.date))];
    if (dates.length === 1) return `Tested (${dates[0]})`;
  }
  if (!tested.length) return UNTESTED_TEXT;
  const parts = [`Tested: ${tested.map((it) => `${it.label} (${it.entry.date})`).join(", ")}`];
  if (untested.length) parts.push(`Untested: ${untested.map((it) => it.label).join(", ")}`);
  return parts.join(". ");
}

// ---------------------------------------------------------------------------------------------
// kit and adapter names
// ---------------------------------------------------------------------------------------------

const CODEX_LABELS = { plus: "Plus", "pro-10x": "Pro 10x", "pro-20x": "Pro 20x", "pro-500": "Pro 500" };
const CLAUDE_LABELS = { pro: "Pro", max: "Max", ultra: "Ultra", team: "Team" };
const HARNESS_ALIASES = { Droid: "factory" };

function harnessIds() {
  const kit = JSON.parse(fs.readFileSync(path.join(ROOT, "kits", "harness", "kit.json"), "utf8"));
  const byName = Object.fromEntries(kit.harnesses.map((h) => [h.harness, h.id]));
  return { ...byName, ...HARNESS_ALIASES };
}

/** kits/README.md Harness cell → [{ kit, id, label }]. */
export function itemsForIndexHarness(cell, status) {
  const c = cell.trim().replace(/^\[([^\]]+)\]\([^)]*\)$/, "$1");
  if (c === "Claude Code") return Object.keys(status.kits["claude-code"].adapters).map((id) => ({ kit: "claude-code", id, label: CLAUDE_LABELS[id] || id }));
  if (c === "Codex CLI") return Object.keys(status.kits.codex.adapters).map((id) => ({ kit: "codex", id, label: CODEX_LABELS[id] || id }));
  if (/^API key\b/.test(c)) return Object.keys(status.kits["api-plan"].adapters).map((id) => ({ kit: "api-plan", id, label: id }));
  const ids = harnessIds();
  return c.split(/\s*,\s*/).map((name) => {
    if (!ids[name]) throw new Error(`kits/README.md: no harness adapter named "${name}"`);
    return { kit: "harness", id: ids[name], label: name };
  });
}

/** Codex plan name on the site → codex adapter id ("ChatGPT Pro 20x" → "pro-20x"), or null. */
export function codexIdForPlan(plan) {
  if (plan === "ChatGPT Plus") return "plus";
  const m = /^ChatGPT Pro (10x|20x|500)\b/.exec(plan);
  return m ? `pro-${m[1]}` : null;
}

// ---------------------------------------------------------------------------------------------
// markdown tables
// ---------------------------------------------------------------------------------------------

const splitRow = (line) => line.split(/(?<!\\)\|/);
const cells = (line) => splitRow(line).slice(1, -1).map((x) => x.trim());
const isSep = (line) => /^\|(\s*:?-+:?\s*\|)+\s*$/.test(line);
const setCell = (line, i, text) => {
  const parts = splitRow(line);
  parts[i + 1] = ` ${text} `;
  return parts.join("|");
};

/** Tables in `lines`: { head (line index), rows: [line indexes] }. */
function tables(lines) {
  const out = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].startsWith("|") || !isSep(lines[i + 1])) continue;
    const rows = [];
    let j = i + 2;
    while (j < lines.length && lines[j].startsWith("|")) rows.push(j++);
    out.push({ head: i, rows });
    i = j;
  }
  return out;
}

/** Fill the Status column of every table with a `key` column; idOf(cell) → items. */
function fillColumn(md, keyHeader, idsOf, status) {
  const lines = md.split("\n");
  let filled = 0;
  for (const t of tables(lines)) {
    const h = cells(lines[t.head]);
    const si = h.indexOf("Status");
    const ki = h.findIndex((x) => keyHeader(x));
    if (si < 0 || ki < 0) continue;
    for (const r of t.rows) {
      const items = idsOf(cells(lines[r])[ki]).map((x) => ({ ...x, entry: entryOf(status, x.kit, x.id) }));
      lines[r] = setCell(lines[r], si, groupCell(items));
      filled++;
    }
  }
  return { md: lines.join("\n"), filled };
}

/** Harness tool page (kits/harness/<id>.md): its one `Status: …` line. */
export const STATUS_LINE = /^Status: .*$/gm;
function fillStatusLine(md, entry) {
  let filled = 0;
  const out = md.replace(STATUS_LINE, () => {
    filled++;
    return `Status: ${cellText(entry)}`;
  });
  return { md: out, filled };
}

/** kits/harness/kit.json harnesses with their tool page: [{ id, harness, readme }]. */
export function harnessPages() {
  const kit = JSON.parse(fs.readFileSync(path.join(ROOT, "kits", "harness", "kit.json"), "utf8"));
  return kit.harnesses.map((h) => ({ id: h.id, harness: h.harness, readme: h.readme }));
}

const firstCode = (cell) => (/`([^`]+)`/.exec(cell) || [])[1] || cell.trim();

/** README file → its rendered text with Status cells from `status`. */
export const READMES = {
  "kits/README.md": (md, s) => fillColumn(md, (x) => x === "Tool", (c) => itemsForIndexHarness(c, s), s),
  "kits/codex/README.md": (md, s) => fillColumn(md, (x) => x === "`--plan`", (c) => [{ kit: "codex", id: firstCode(c), label: firstCode(c) }], s),
  "kits/api-plan/README.md": (md, s) => fillColumn(md, (x) => x === "`--provider`", (c) => [{ kit: "api-plan", id: firstCode(c), label: firstCode(c) }], s),
  "kits/harness/README.md": (md, s) => fillColumn(md, (x) => x === "Tool", (c) => itemsForIndexHarness(c, s), s),
  ...Object.fromEntries(harnessPages().map((h) => [h.readme, (md, s) => fillStatusLine(md, entryOf(s, "harness", h.id))])),
};

// ---------------------------------------------------------------------------------------------
// billing check status (kits/status.json billing: vendor → tools → entry)
// ---------------------------------------------------------------------------------------------

/** Billing entries of `vendor` as group items (label: the tool id); `tools` limits them. Throws on a vendor or tool kits/status.json lacks. */
export function billingItems(status, vendor, tools = null) {
  const b = status.billing?.[vendor];
  if (!b) throw new Error(`kits/status.json has no billing.${vendor}`);
  return (tools || Object.keys(b.tools)).map((t) => {
    if (!b.tools[t]) throw new Error(`kits/status.json has no billing.${vendor}.tools.${t}`);
    return { label: t, entry: b.tools[t] };
  });
}

/** docs/RELIABILITY.md Billing assumptions: Vendor cell → vendor id. */
export const ASSUMPTION_VENDORS = { OpenAI: "openai", Anthropic: "anthropic", "Google Gemini API": "gemini", "Moonshot / Kimi": "moonshot", "Z.ai / GLM": "glm", DeepSeek: "deepseek", MiniMax: "minimax", "Alibaba / Qwen": "qwen", xAI: "xai", Mistral: "mistral", "Xiaomi MiMo": "mimo", StepFun: "stepfun" };

/** Test status cell of the Billing assumptions table: "untested", or "tested <latest date>: <verdict>" (per tool when several are tested). */
export function assumptionCell(items) {
  const tested = items.filter((it) => isTested(it.entry));
  if (!tested.length) return "untested";
  const date = tested.map((it) => it.entry.date).sort().at(-1);
  if (tested.length === 1) return `tested ${date}: ${tested[0].entry.verdict}`;
  return `tested ${date}: ${tested.map((it) => `${it.label} ${it.entry.verdict}`).join("; ")}`;
}

/** Fill column `statusHeader` of every table with a `keyHeader` column; cellOf(key cell) → text. */
function fillTable(md, keyHeader, statusHeader, cellOf) {
  const lines = md.split("\n");
  let filled = 0;
  for (const t of tables(lines)) {
    const h = cells(lines[t.head]);
    const si = h.indexOf(statusHeader);
    const ki = h.indexOf(keyHeader);
    // the key is the first column: a table that names the flag in a later column (the Tools table) is not a billing table
    if (si < 0 || ki !== 0) continue;
    for (const r of t.rows) {
      lines[r] = setCell(lines[r], si, cellOf(cells(lines[r])[ki]));
      filled++;
    }
  }
  return { md: lines.join("\n"), filled };
}

/** The `Billing check status: …` line of a kit page without a vendor table. */
export const BILLING_LINE = /^Billing check status: .*$/gm;
function fillBillingLine(md, text) {
  let filled = 0;
  const out = md.replace(BILLING_LINE, () => {
    filled++;
    return `Billing check status: ${text}`;
  });
  return { md: out, filled };
}

/** File → its text with the billing check status from `status`. */
export const BILLING_PAGES = {
  "kits/README.md": (md, s) => fillTable(md, "`--vendor`", "Status", (c) => groupCell(billingItems(s, firstCode(c)))),
  "kits/api-plan/README.md": (md, s) => fillTable(md, "`--vendor`", "Status", (c) => groupCell(billingItems(s, firstCode(c), ["api"]))),
  "kits/harness/README.md": (md, s) => fillTable(md, "`--harness`", "Status", (c) => groupCell(billingItems(s, firstCode(c), [firstCode(c)]))),
  "kits/claude-code/README.md": (md, s) => fillBillingLine(md, groupCell(billingItems(s, "anthropic", ["claude-code", "api"]))),
  "kits/codex/README.md": (md, s) => fillBillingLine(md, groupCell(billingItems(s, "openai", ["codex"]))),
  "docs/RELIABILITY.md": (md, s) =>
    fillTable(md, "Vendor", "Test status", (c) => {
      if (!ASSUMPTION_VENDORS[c]) throw new Error(`docs/RELIABILITY.md Billing assumptions: no vendor id for "${c}"`);
      return assumptionCell(billingItems(s, ASSUMPTION_VENDORS[c]));
    }),
};

const RESULT_SCHEMA = "kit-billing-check/1";
const CODEX_SCHEMA = "codex-quota.api-check/2";
const FAILURE_SCHEMA = "kit-billing-check-failure/1";

/**
 * kits/status.json with vendor / tool marked tested from a received billing-check result (the
 * report JSON of the issue, or the result file). Returns { status, vendor, tool, entry }; throws
 * on a failure report, an undetermined total, or a vendor / tool kits/status.json lacks.
 */
export function markBillingTested(status, report, { evidence = null } = {}) {
  let vendor;
  let tool;
  let total;
  if (report?.schema === RESULT_SCHEMA) [vendor, tool, total] = [report.vendor, report.tool, report.verdicts?.total];
  else if (report?.schema === CODEX_SCHEMA) [vendor, tool, total] = ["openai", "codex", report.billing?.kinds?.total];
  else if (report?.schema === FAILURE_SCHEMA) throw new Error("a failure report: fix the check, then mark it from a result");
  else throw new Error(`not a billing-check result (schema ${report?.schema ?? "none"})`);
  billingItems(status, vendor, [tool]);
  if (!total || total.verdict === "undetermined") throw new Error(`the total is undetermined (${total?.reason ?? "no verdicts"}): ask for a run with a verdict`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(report.date))) throw new Error("the result has no date");
  const entry = { status: "tested", date: report.date, verdict: verdictText(total), evidence: evidence || `billing-check result ${vendor} · ${tool} · ${report.date}` };
  const next = structuredClone(status);
  next.billing[vendor].tools[tool] = entry;
  return { status: next, vendor, tool, entry };
}

/** { file: { current, rendered, filled, billingFilled } } for every README and docs/RELIABILITY.md. */
export function renderAll(status = loadStatus(), root = ROOT) {
  const out = {};
  for (const rel of [...new Set([...Object.keys(READMES), ...Object.keys(BILLING_PAGES)])]) {
    const current = fs.readFileSync(path.join(root, rel), "utf8");
    let md = current;
    let filled = 0;
    let billingFilled = 0;
    if (READMES[rel]) {
      ({ md, filled } = READMES[rel](md, status));
      if (!filled) throw new Error(`${rel}: no Status cells found`);
    }
    if (BILLING_PAGES[rel]) {
      ({ md, filled: billingFilled } = BILLING_PAGES[rel](md, status));
      if (!billingFilled) throw new Error(`${rel}: no billing check status found`);
    }
    out[rel] = { current, rendered: md, filled: READMES[rel] ? filled : billingFilled, billingFilled };
  }
  return out;
}

function writeStale(all) {
  const stale = Object.entries(all).filter(([, v]) => v.current !== v.rendered).map(([k]) => k);
  for (const rel of stale) fs.writeFileSync(path.join(ROOT, rel), all[rel].rendered);
  return stale;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--billing-tested");
  if (at >= 0) {
    const file = process.argv[at + 1];
    const ev = process.argv.indexOf("--evidence");
    let report;
    try {
      report = JSON.parse(fs.readFileSync(path.resolve(file || ""), "utf8"));
    } catch {
      console.error("--billing-tested <result.json>: the report JSON of the issue, saved to a file");
      process.exit(1);
    }
    let m;
    try {
      m = markBillingTested(loadStatus(), report, { evidence: ev >= 0 ? process.argv[ev + 1] : null });
    } catch (e) {
      console.error(`error: ${e.message}`);
      process.exit(1);
    }
    fs.writeFileSync(STATUS_PATH, JSON.stringify(m.status, null, 2) + "\n");
    const stale = writeStale(renderAll(m.status));
    console.log(`${m.vendor} · ${m.tool}: tested ${m.entry.date} (${m.entry.verdict}). Wrote kits/status.json${stale.length ? `, ${stale.join(", ")}` : ""}`);
    process.exit(0);
  }
  const all = renderAll();
  const stale = Object.entries(all).filter(([, v]) => v.current !== v.rendered).map(([k]) => k);
  if (process.argv.includes("--check")) {
    if (stale.length) {
      console.error(`stale Status cells: ${stale.join(", ")} (node scripts/kit-status.mjs)`);
      process.exit(1);
    }
    console.log("Status cells match kits/status.json");
  } else {
    for (const rel of stale) fs.writeFileSync(path.join(ROOT, rel), all[rel].rendered);
    console.log(stale.length ? `Wrote ${stale.join(", ")}` : "Status cells already match kits/status.json");
  }
}
