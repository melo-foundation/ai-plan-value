#!/usr/bin/env node
/**
 * Billing check for any vendor the site prices (kits/lib/billing): runs a short batch on the
 * user's API key, prices the logged per-call tokens at the site's list prices and compares them
 * with what the vendor billed. Spends API credit, about $0.50, never past --max-usd (default $1).
 *
 *   node kits/billing-check.mjs --vendor <id> [--tool api|claude-code|gemini|qwen] [options]
 *   node kits/billing-check.mjs --collect <result file>
 *
 * Writes kits/results/billing-check-<vendor>-<tool>-<date>.json (counts and $ only).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./misses.mjs";
import { cli } from "./lib/billing/run.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH = process.env.BILLING_CHECK_SCRATCH ? path.resolve(process.env.BILLING_CHECK_SCRATCH) : null;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.vendor && !a.collect) a.help = true;
  await cli(a, { kit: "any", resultsDir: path.join(SCRATCH || here, "results"), collectCmd: "node kits/billing-check.mjs" });
}
