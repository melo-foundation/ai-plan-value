/**
 * Billing check status per vendor and tool, from kits/status.json `billing` (KIT_STATUS_PATH in
 * tests): { <vendor>: { name, tools: { <tool>: { status: tested | untested, date, verdict,
 * evidence } } } }. scripts/kit-status.mjs --billing-tested <result> marks one tested.
 *
 * The ending of a billing check's output, success or failure:
 *   untested vendor / tool   the report link, then NOT_RUN_BEFORE
 *   tested, total matches    NO_REPORT_NEEDED and the link (every verdict is data for the
 *                            Billing assumptions table)
 *   tested, anything else    the report link
 */

import fs from "node:fs";
import path from "node:path";
import * as Smoke from "../smoke.mjs";

/** The status entry of vendor / tool, or null (no entry or no readable file: untested). */
export function billingEntry(vendor, tool, file = Smoke.STATUS_FILE()) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).billing?.[vendor]?.tools?.[tool] ?? null;
  } catch {
    return null;
  }
}

export const isTestedBilling = (vendor, tool, file) => billingEntry(vendor, tool, file)?.status === "tested";

export const NOT_RUN_BEFORE = (name) => `This check has not run against ${name} before: send the report.`;
export const NO_REPORT_NEEDED = (name) => `This check has run against ${name} before and the total matches: no report needed.`;

/**
 * Ending lines. { vendor, name, tool, url, attach, file, verdict (total verdict, null on a
 * failure), finding (a failure or a misfire to report) }.
 */
export function endingLines({ vendor, name, tool, url, attach = false, file = null, verdict = null, finding = false }) {
  const tested = isTestedBilling(vendor, tool);
  const attachLine = `Open this link and attach ${file ? path.basename(file) : "the result file"} (too long to fill in):`;
  if (tested && !finding && verdict === "matches") return ["", NO_REPORT_NEEDED(name), attach ? attachLine.replace(/:$/, " to add your verdict to the Billing assumptions table:") : "To add your verdict to the Billing assumptions table, open this link and press Create:", url];
  const head = attach ? attachLine : finding && verdict == null ? "Send the report: open this link and press Create." : "Send the result: open this link and press Create.";
  return ["", head, url, ...(tested ? [] : [NOT_RUN_BEFORE(name)])];
}
