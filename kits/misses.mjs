#!/usr/bin/env node
/**
 * Within-turn cache behaviour of your own sessions in every tool whose local logs record per-call
 * token usage (kits/lib/misses). Reads local logs only: no calls, no quota.
 *
 *   node kits/misses.mjs [--tool codex|claude-code|pi|kimi|qwen|gemini|antigravity|all]
 *                        [--days 30 | --from <date> [--to <date>]] [--out <file>]
 *                        [--codex-sessions <folder>] [--claude-projects <folder>] [--pi-sessions <folder>]
 *                        [--kimi-home <folder>] [--qwen-home <folder>] [--qwen-telemetry <file>]
 *                        [--gemini-home <folder>] [--gemini-telemetry <file>] [--site <combined.json>]
 *
 * Writes kits/results/misses-<tool>-<date>.json per tool (counts, $ and shares only), or every
 * report in one file with --out. Zero dependencies (Node ≥ 20).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMisses, TOOLS } from "./lib/misses/index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) {
      a._.push(t);
      continue;
    }
    const [k, v] = t.slice(2).split(/=(.*)/s);
    if (v !== undefined) a[k] = v;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) a[k] = argv[++i];
    else a[k] = true;
  }
  return a;
}

const HELP = `node kits/misses.mjs [--tool ${TOOLS.join("|")}|all] [--days 30 | --from <date> [--to <date>]] [--out <file>]
  --codex-sessions <folder>   default ~/.codex/sessions
  --claude-projects <folder>  default ~/.claude/projects
  --pi-sessions <folder>      default ~/.pi/agent/sessions
  --kimi-home <folder>        default ~/.kimi-code
  --qwen-home <folder>        default ~/.qwen;  --qwen-telemetry <file>
  --gemini-home <folder>      default ~/.gemini;  --gemini-telemetry <file>
  --out <file>                every report in one file (default kits/results/misses-<tool>-<date>.json)
  --site <file>               combined.json to price from (default: the live site data, cached 6 h)`;

export function main(argv = process.argv.slice(2), log = console.log) {
  const a = parseArgs(argv);
  if (a.help || a._[0] === "help") return log(HELP);
  const want = typeof a.tool === "string" ? a.tool : "all";
  const tools = want === "all" ? TOOLS : want.split(",");
  for (const t of tools) if (!TOOLS.includes(t)) throw new Error(`--tool ${TOOLS.join(" | ")} | all`);
  const s = (k) => (typeof a[k] === "string" ? path.resolve(a[k]) : undefined);
  return runMisses({
    tools,
    a,
    kit: "any",
    resultsDir: path.join(here, "results"),
    log,
    dirs: { codex: s("codex-sessions"), claudeCode: s("claude-projects"), pi: s("pi-sessions"), kimi: s("kimi-home"), qwen: s("qwen-home"), gemini: s("gemini-home") },
    telemetry: { qwen: s("qwen-telemetry"), gemini: s("gemini-telemetry") },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}
