/**
 * The misses scan over every supported tool: the source registry, one report per tool, and the
 * command shared by kits/misses.mjs, quota-probe.mjs misses and harness-quota.mjs misses.
 * Reads local logs only: no calls, no quota.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Smoke from "../smoke.mjs";
import { DEFAULT_DAYS, safeName, scan } from "./core.mjs";
import { kitRoots, excluder, KITS_DIR } from "./exclude.mjs";
import { loadSite, sitePricer } from "./prices.mjs";
import { loadSiteData } from "../site-data.mjs";
import { printMisses, printSend, scrubReport, TOOL_NAMES } from "./report.mjs";
import * as codex from "./sources/codex.mjs";
import * as claudeCode from "./sources/claude-code.mjs";
import * as pi from "./sources/pi.mjs";
import * as kimi from "./sources/kimi.mjs";
import * as qwen from "./sources/qwen.mjs";
import * as gemini from "./sources/gemini.mjs";

export const SCHEMA = "kit-misses/1";
export const ALL_SCHEMA = "kit-misses.all/1";
export const TOOLS = ["codex", "claude-code", "pi", "kimi", "qwen", "gemini", "antigravity"];

/** Tools whose logs on disk carry no per-call usage with turns. */
export const UNSUPPORTED = {
  antigravity: "Antigravity CLI keeps no per-call token usage on disk: ~/.gemini/antigravity-cli holds conversation summaries (step counts) and prompt history only; usage is in `agy -p` output only",
  cursor: "Cursor CLI reports usage per task in its output only; no per-call logs on disk",
  devin: "Devin reports ACUs per session only; no per-call token logs",
  factory: "Droid reports usage per task in its output only; no per-call logs on disk",
  grok: "Grok Build reports usage per task in its output only; no per-call logs on disk",
  mistral: "Mistral Vibe reports usage per task in its output only; no per-call logs on disk",
  muse: "Muse Code reports per-call usage in its output only; no per-call logs on disk",
};

const GROUPS = {
  codex: [
    ["byModel", (c) => safeName(c.model)],
    ["byEffort", (c) => safeName(c.effort)],
  ],
  pi: [
    ["byProvider", (c) => safeName(c.provider)],
    ["byModel", (c) => safeName(c.model)],
  ],
};

/**
 * Report body for one tool, or { skipped: reason }. opts: { fromMs, toMs, site (site data; the
 * repo copy when absent), dirs: { codex,
 * claudeCode, pi, kimi, qwen, gemini }, telemetry: { qwen, gemini }, extraRoots }.
 */
export function toolReport(tool, { fromMs = null, toMs = null, site = null, dirs = {}, telemetry = {}, extraRoots = [] } = {}) {
  if (UNSUPPORTED[tool]) return { skipped: UNSUPPORTED[tool] };
  const roots = kitRoots({ extra: extraRoots });
  let src;
  if (tool === "codex") src = codex.load({ fromMs, toMs, dir: dirs.codex ?? codex.sessionsDir() });
  else if (tool === "claude-code") src = claudeCode.load({ fromMs, dir: dirs.claudeCode ?? claudeCode.projectsDir() });
  else if (tool === "pi") src = pi.load({ fromMs, dir: dirs.pi ?? pi.sessionsDir() });
  else if (tool === "kimi") src = kimi.load({ fromMs, home: dirs.kimi ?? kimi.kimiHome(), kitLogDirs: extraRoots });
  else if (tool === "qwen") src = qwen.load({ fromMs, home: dirs.qwen ?? qwen.qwenHome(), telemetry: telemetry.qwen ?? process.env.QWEN_TELEMETRY_OUTFILE ?? null });
  else if (tool === "gemini") src = gemini.load({ fromMs, home: dirs.gemini ?? gemini.geminiHome(), telemetry: telemetry.gemini ?? process.env.GEMINI_TELEMETRY_OUTFILE ?? null, roots });
  else return { skipped: `unknown tool ${tool}: ${TOOLS.join(" | ")}` };
  if (src.skipped) return { skipped: src.skipped };
  const { priceOf, info } = sitePricer(site ?? loadSite());
  const body = scan({ tool, sessions: src.sessions, priceOf, fromMs, toMs, excludeRoots: roots, isExcluded: excluder(src.isExcluded), files: src.files, groups: GROUPS[tool], pricesInfo: info });
  return { body };
}

/** --days N, or --from <date> [--to <date>] → { fromMs, toMs }; throws on bad input. */
export function periodOf(a, now = Date.now()) {
  if (a.from != null || a.to != null) {
    const fromMs = typeof a.from === "string" ? Date.parse(a.from) : NaN;
    let toMs = typeof a.to === "string" ? Date.parse(a.to) : now;
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new Error("--from <ISO date> [--to <ISO date>]");
    if (typeof a.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.to)) toMs += 86400000 - 1;
    return { fromMs, toMs };
  }
  const days = a.days == null ? DEFAULT_DAYS : Number(a.days);
  if (!(Number.isInteger(days) && days >= 1 && days <= 3660)) throw new Error("--days N: a whole number of days, 1 or more");
  return { fromMs: now - days * 86400000, toMs: now };
}

/** The finished, scrubbed report of one tool: kit fields first. siteData: loadSiteData()'s { source, generatedAt }. */
export function finishReport(body, { kit, kitVersion = null, schema = SCHEMA, siteData = null }) {
  return scrubReport({ schema, kit, kitVersion, kitCommit: Smoke.kitCommit(KITS_DIR), date: Smoke.today(), os: Smoke.osFamily(), ...(siteData ? { siteData } : {}), ...body });
}

/**
 * The misses command over `tools`: prints each report and its link (or what to do), writes
 * <resultsDir>/misses-<tool>-<date>.json per tool, or every report in one file with --out.
 * Prices: `site` (a loadSiteData() result), else loadSiteData() with --site. Returns { reports, skipped }.
 */
export async function runMisses({ tools, a = {}, kit, kitVersion = null, resultsDir, log = console.log, dirs = {}, telemetry = {}, extraRoots = [], site = null }) {
  const { fromMs, toMs } = periodOf(a);
  const loaded = site ?? (tools.some((t) => !UNSUPPORTED[t]) ? await loadSiteData({ site: typeof a.site === "string" ? a.site : null }) : null);
  const siteData = loaded?.siteData ?? null;
  const reports = {};
  const skipped = {};
  for (const tool of tools) {
    const r = toolReport(tool, { fromMs, toMs, site: loaded?.data, dirs, telemetry, extraRoots });
    const name = TOOL_NAMES[tool] || tool;
    if (r.skipped) {
      skipped[tool] = r.skipped;
      log(`\nmisses · ${tool} · skipped: ${r.skipped}`);
      continue;
    }
    const report = finishReport(r.body, { kit, kitVersion, siteData });
    reports[tool] = report;
    printMisses(report, log);
    let file = null;
    if (typeof a.out !== "string") {
      fs.mkdirSync(resultsDir, { recursive: true });
      file = path.join(resultsDir, `misses-${tool}-${report.date}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
      log(`\nwrote ${file.split(os.homedir()).join("~")}`);
    }
    printSend(report, { log, file, toolName: name });
  }
  if (typeof a.out === "string") {
    const out = path.resolve(a.out);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const all = scrubReport({ schema: ALL_SCHEMA, kit, date: Smoke.today(), siteData, period: Object.values(reports)[0]?.period ?? null, tools: reports, skipped });
    fs.writeFileSync(out, JSON.stringify(all, null, 2) + "\n");
    log(`\nwrote ${out.split(os.homedir()).join("~")}`);
  }
  return { reports, skipped };
}
