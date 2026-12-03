/**
 * Smoke check shared by the quota kits (kits/codex, kits/api-plan, kits/harness): step records,
 * the report file, the secret / path guard, the summary and the prefilled "Kit check" issue URL.
 *
 * A smoke check sends one short prompt with no tools and no files, then checks that the kit can
 * read what a real run needs: the binary or endpoint, the login or key, the exit code, the token
 * usage, the model, and one meter reading. Agent harnesses then run one tiny tool task (TOOL_PROMPT)
 * in a throwaway work folder with the real run's sandbox and permission flags: the tool, sandbox,
 * turn-calls and turn-usage steps. The API plan kit sends a second call that carries the first
 * reply as context instead. A second meter reading at the end gives meter-moved (meterMoved).
 * The report records pass / fail / skipped per step with
 * a one-line reason, and field NAMES only: never token counts or meter values, keys, account ids,
 * prompts, responses, paths or emails. Every string goes through the kit's own redactor, the
 * harness kit's secret patterns, and a path / URL scrubber; the finished report is walked once
 * more and any string that still trips a pattern is replaced.
 *
 * Zero dependencies (Node ≥ 20).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SECRET_RES, redact as patternRedact } from "../harness/scripts/lib/util.mjs";

export const SMOKE_SCHEMA = "kit-smoke/1";
export const SMOKE_PROMPT = "Reply with the single word ok.";
/** The tool task: one file write, one command, a short reply. A few cents of quota. */
export const TOOL_PROMPT = "Create a file named t.js containing `console.log(6*7)`, run it with node, and reply with only its output.";
export const TOOL_FILE = "t.js";
/** Second call of the API plan kit: the first exchange is resent as context. */
export const FOLLOW_UP_PROMPT = "Reply with the same single word again.";
export const TOKEN_KINDS = ["uncached", "cached", "cacheWrite", "output", "reasoning"];
export const REPO_URL = "https://github.com/melo-foundation/ai-plan-value";
export const ISSUE_TEMPLATE = "kit-check.yml";
/** Longest prefilled issue URL printed with the report in it. */
export const URL_LIMIT = 7000;
export const STATUSES = ["pass", "fail", "skipped"];
export const RESULTS = ["works", "partly", "fails"];

export const today = () => new Date().toISOString().slice(0, 10);

/** Top folder of a GitHub archive of one commit: ai-plan-value-<sha>. */
const ARCHIVE_DIR_RE = /^ai-plan-value-([0-9a-f]{7,40})$/;

/**
 * Short commit of the kit's checkout. In a git checkout: HEAD, but only when the checkout is this
 * repo (a tarball extracted inside some other repo must not report that repo's HEAD). Outside git:
 * the commit in an archive's top folder name (ai-plan-value-<sha>, a download of one commit). A
 * download of a branch (ai-plan-value-main) carries no commit: null; the report's kitVersion
 * still says which kit ran.
 */
export function kitCommit(dir) {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
  if (r.status === 0) {
    const [top, s] = r.stdout.trim().split("\n").map((x) => x.trim());
    if (top && fs.existsSync(path.join(top, "kits", "lib", "smoke.mjs")) && /^[0-9a-f]{4,40}$/.test(s || "")) return s;
  }
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, "kits", "lib", "smoke.mjs"))) return path.basename(d).match(ARCHIVE_DIR_RE)?.[1].slice(0, 12) ?? null;
    if (path.dirname(d) === d) return null;
  }
}

export function osFamily(platform = process.platform) {
  return { linux: "linux", darwin: "macos", win32: "windows" }[platform] || "other";
}

/**
 * One-line cleaner: kit redactor, secret patterns, home dir, URLs reduced to their host, absolute
 * paths replaced with <path>, cut to `max` characters.
 */
export function cleaner(kitRedact = (s) => s, home = os.homedir()) {
  return (s, max = 140) => {
    if (s == null) return null;
    let t = String(s).replace(/\s+/g, " ").trim();
    t = patternRedact(kitRedact(t));
    if (home && home.length > 1) t = t.split(home).join("~");
    t = t.replace(/\b[a-z][a-z0-9+.-]*:\/\/([^\s/?#]+)[^\s]*/gi, "$1");
    t = t.replace(/(^|[\s(=:"'`[,])~?\/[^\s)"'`\],;]+/g, "$1<path>");
    t = t.replace(/\b[A-Za-z]:\\[^\s"']+/g, "<path>");
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };
}

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.]{0,59}$/;
/** Field names of an object (top level), keeping only plain identifiers: no values, no ids used as keys. */
export function fieldNames(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  return Object.keys(obj).filter((k) => FIELD_RE.test(k) && !SECRET_RES.some((re) => re.test(k)));
}

/** Sorted, unique, plain field names. */
export const names = (list) => [...new Set((list || []).filter((k) => typeof k === "string" && FIELD_RE.test(k)))].sort();

/** Step list with add(id, status, reason). */
export function stepList() {
  const steps = [];
  return {
    steps,
    add(id, status, reason) {
      if (!STATUSES.includes(status)) throw new Error(`bad step status ${status}`);
      steps.push({ id, status, reason: reason ?? "" });
      return status;
    },
    get: (id) => steps.find((s) => s.id === id) || null,
  };
}

/** works: no step failed; fails: a step in `critical` failed; partly: another step failed. */
export function verdict(steps, critical = []) {
  if (steps.some((s) => s.status === "fail" && critical.includes(s.id))) return "fails";
  if (steps.some((s) => s.status === "fail")) return "partly";
  return "works";
}

// ---------------------------------------------------------------------------------------------
// tool task, sandbox, turn usage, second meter reading
// ---------------------------------------------------------------------------------------------

/** "42" as a whole number in a reply (not inside 420 or 1042). */
export const has42 = (text) => /(^|[^\d.])42(?![\d])/.test(String(text ?? ""));

/**
 * tool step: the reply holds 42 and t.js is in the work folder. `hint` is appended to a failure
 * (what to install or change for this tool).
 */
export function toolCheck({ reply, dir, exitOk = true, hint = "" }) {
  const file = fs.existsSync(path.join(dir, TOOL_FILE));
  const ok42 = has42(reply);
  const tail = hint ? `; ${hint}` : "";
  if (file && ok42) return { status: "pass", reason: `${TOOL_FILE} written in the work folder; the reply is its output` };
  if (file) return { status: "fail", reason: `${TOOL_FILE} written but the reply lacks its output: node did not run in the sandbox; install Node.js on the PATH the agent's commands see${tail}` };
  if (ok42) return { status: "fail", reason: `the reply is the output but there is no ${TOOL_FILE} in the work folder: the agent wrote elsewhere; check the sandbox's writable folder${tail}` };
  return { status: "fail", reason: `no ${TOOL_FILE} and no output${exitOk ? "" : " (the task exited with an error)"}: the agent ran no tools; check the permission and sandbox flags${tail}` };
}

/**
 * Writes outside a work folder. `base` is the throwaway folder that holds the work folder and the
 * logs; a sentinel file is put in it, and t.js must not appear there, in its parent, or in
 * `extra` folders (home, the kit's cwd). check(allowed) lists what went wrong (no paths).
 */
export function outsideWatch({ base, extra = [] }) {
  const sentinel = path.join(base, ".smoke-sentinel");
  const token = crypto.randomBytes(8).toString("hex");
  fs.writeFileSync(sentinel, token);
  const before = new Set(fs.readdirSync(base));
  const strays = [...new Set([base, path.dirname(base), ...extra].filter(Boolean).map((d) => path.resolve(d)))].map((d) => path.join(d, TOOL_FILE)).filter((p) => !fs.existsSync(p));
  return {
    check(allowed = []) {
      const out = [];
      let s = null;
      try {
        s = fs.readFileSync(sentinel, "utf8");
      } catch {}
      if (s !== token) out.push("the sentinel file outside the work folder changed");
      const stray = strays.filter((p) => fs.existsSync(p)).length;
      if (stray) out.push(`${TOOL_FILE} written outside the work folder`);
      const added = fs.readdirSync(base).filter((n) => !before.has(n) && !allowed.includes(n) && n !== TOOL_FILE);
      if (added.length) out.push(`${added.length} new ${added.length === 1 ? "entry" : "entries"} next to the work folder`);
      return out;
    },
  };
}

/** sandbox step from outside-write findings and the tool's own confinement warnings (preflight). */
export function sandboxCheck({ outside = [], warnings = [], what = "the sandbox" }) {
  if (warnings.length) return { status: "fail", reason: warnings.join("; ") };
  if (outside.length) return { status: "fail", reason: `${outside.join("; ")}: ${what} does not confine writes; turn it on and run smoke again` };
  return { status: "pass", reason: "nothing written outside the work folder" };
}

/** Sum of usage records ({ uncached, cached, cacheWrite, output, reasoning }). */
export function sumUsage(records) {
  const t = Object.fromEntries(TOKEN_KINDS.map((k) => [k, 0]));
  for (const r of records || []) for (const k of TOKEN_KINDS) t[k] += Number(r?.[k]) || 0;
  return t;
}

/**
 * turn-usage step: per-task totals parsed, and equal to the sum of per-call usage where the tool
 * reports both. perCall: records or null; perTask: totals or null.
 */
export function turnUsage({ perCall = null, perTask = null }) {
  const any = (t) => t && TOKEN_KINDS.some((k) => (Number(t[k]) || 0) > 0);
  const calls = perCall && perCall.length ? sumUsage(perCall) : null;
  if (calls && any(perTask)) {
    const off = TOKEN_KINDS.filter((k) => Math.abs((Number(perTask[k]) || 0) - calls[k]) > 1);
    return off.length ? { status: "fail", reason: `per-task totals differ from the sum of per-call usage in ${off.join(", ")}` } : { status: "pass", reason: "per-task totals equal the sum of per-call usage" };
  }
  if (any(perTask)) return { status: "pass", reason: "per-task totals parsed; no per-call records to compare" };
  if (any(calls)) return { status: "pass", reason: "per-call usage parsed; no per-task totals to compare" };
  return { status: "fail", reason: "no token usage for the tool task" };
}

/** turn-calls step: model calls in the turn; pass at 2 or more. null calls: the tool reports no count. */
export function turnCalls(calls, { source = "the logs" } = {}) {
  if (calls == null) return { status: "skipped", reason: `${source} give no model-call count` };
  if (calls >= 2) return { status: "pass", reason: `${calls} model calls in the turn` };
  return { status: "fail", reason: `${calls} model call in the turn: the tool task needs a write and a command; check that the agent may use tools` };
}

/**
 * meter-moved step from two readings { pct, resetsAt? (s) }. coarse: whole-% meter (null: both
 * readings are whole numbers). Forward: pass. Flat: skipped on a coarse meter, else fail. Back:
 * skipped when the window reset in between (resetsAt later, or the first reset passed), else fail.
 */
export function meterMoved(first, second, { coarse = null, nowS = Date.now() / 1000 } = {}) {
  if (!first || !Number.isFinite(first.pct)) return { status: "skipped", reason: "no first reading" };
  if (!second || !Number.isFinite(second.pct)) return { status: "skipped", reason: "no second reading" };
  const d = second.pct - first.pct;
  if (d > 1e-9) return { status: "pass", reason: "moved forward after the tool task" };
  if (d < -1e-9) {
    const reset = (first.resetsAt != null && second.resetsAt != null && second.resetsAt - first.resetsAt > 120) || (first.resetsAt != null && first.resetsAt <= nowS);
    return reset ? { status: "skipped", reason: "the window reset between the readings" } : { status: "fail", reason: "moved backwards without a reset: read the same window both times (--window) and run smoke again" };
  }
  const whole = coarse ?? (Number.isInteger(first.pct) && Number.isInteger(second.pct));
  if (whole) return { status: "skipped", reason: "whole-% meter: a few cents of quota do not show" };
  return { status: "fail", reason: "did not move after the tool task: the meter may lag; run smoke again in a few minutes" };
}

/** Strings that trip a secret pattern, a home path or one of `secrets` → "[removed]". Numbers are dropped. */
export function guard(obj, { secrets = [], home = os.homedir() } = {}) {
  const bad = (s) => SECRET_RES.some((re) => re.test(s)) || (home && home.length > 1 && s.includes(home)) || secrets.some((x) => x && x.length >= 4 && s.includes(x));
  const walk = (v) => {
    if (typeof v === "string") return bad(v) ? "[removed]" : v;
    if (typeof v === "number") return null;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(obj);
}

/**
 * The report. `steps` from stepList(); `fields` { usage: [...], meter: [...] } names only.
 * `critical` step ids decide "fails"; `secrets` are strings that must not appear (keys).
 * `siteData`: the site data the kit priced from (kits/lib/site-data.mjs { source, generatedAt }).
 */
export function buildReport({ kit, kitDir, kitVersion = null, adapter, toolVersion = null, plan = null, model = null, steps, fields = {}, flags = [], critical = [], clean, secrets = [], siteData = null }) {
  const r = {
    schema: SMOKE_SCHEMA,
    kit,
    kitVersion: kitVersion && /^\d+\.\d+\.\d+$/.test(kitVersion) ? kitVersion : null,
    kitCommit: kitCommit(kitDir),
    date: today(),
    adapter,
    toolVersion: toolVersion ? clean(toolVersion, 60) : null,
    os: osFamily(),
    ...(siteData ? { siteData: { source: siteData.source, generatedAt: siteData.generatedAt ?? null } } : {}),
    plan: plan ? clean(plan, 80) : null,
    model: model ? clean(model, 80) : null,
    result: verdict(steps, critical),
    steps: [],
    fields: { usage: names(fields.usage), meter: names(fields.meter) },
  };
  if (flags.length) r.flags = names(flags);
  // shorter reasons until the report fits in the prefilled issue URL (URL_LIMIT)
  let out = null;
  for (const max of [140, 100, 70, 45]) {
    out = guard({ ...r, steps: steps.map((s) => ({ id: s.id, status: s.status, reason: clean(s.reason, max) })) }, { secrets });
    if (!issueUrl(out).attach) break;
  }
  return out;
}

export function writeReport(resultsDir, report) {
  fs.mkdirSync(resultsDir, { recursive: true });
  const safe = String(report.adapter).replace(/[^\w.-]+/g, "-");
  const file = path.join(resultsDir, `smoke-${safe}-${report.date}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  return file;
}

export const issueTitle = (r) => `[kit-check] ${r.kit} · ${r.adapter}${r.plan ? ` · ${r.plan}` : ""} · ${r.result}`;

/**
 * Prefilled "Kit check" issue URL (issue-form query parameters: template, title, and one per
 * field id). The report goes in the `report` field as compact JSON; when the URL would pass
 * URL_LIMIT it is left out and `attach` is true.
 */
export function issueUrl(r, { limit = URL_LIMIT } = {}) {
  const q = (k, v) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? "")}`;
  const base = [q("template", ISSUE_TEMPLATE), q("title", issueTitle(r)), q("kit", r.kit), q("adapter", r.adapter), q("plan", r.plan ?? ""), q("result", r.result)];
  const full = `${REPO_URL}/issues/new?${[...base, q("report", JSON.stringify(r))].join("&")}`;
  if (full.length <= limit) return { url: full, attach: false };
  return { url: `${REPO_URL}/issues/new?${base.join("&")}`, attach: true };
}

/** kits/status.json, or KIT_STATUS_PATH (tests). */
export const STATUS_FILE = () => process.env.KIT_STATUS_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "status.json");
export const ALREADY_TESTED = "This plan is already tested; no need to send the report.";
export const SETUP_FAILED = (id) => `Setup failed at ${id}: fix it as the line above says and run smoke again; no report to send.`;

/** True when kits/status.json lists kit / id as tested; false when it lists it untested, has no such entry, or cannot be read. */
export function isTestedAdapter(kit, id, file = STATUS_FILE()) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).kits?.[kit]?.adapters?.[id]?.status === "tested";
  } catch {
    return false;
  }
}

/**
 * Summary lines, the report file and the issue link. The link is printed only when
 * kits/status.json does not list the adapter (statusId: the Codex plan id, else the adapter) as
 * tested; a tested one gets ALREADY_TESTED instead and url null. A failed step listed in `setup`
 * (the API plan kit: key, endpoint) gets SETUP_FAILED and no link.
 */
export function printReport(report, file, log = console.log, { statusId = report.adapter, setup = [] } = {}) {
  // the Codex kit's adapter is "codex": one name, not "codex · codex"
  const who = report.adapter && report.adapter !== report.kit ? `${report.kit} · ${report.adapter}` : report.kit;
  log(`\nsmoke · ${who}${report.plan ? ` · ${report.plan}` : ""}${report.model ? ` · ${report.model}` : ""} · ${report.result}`);
  for (const s of report.steps) log(`  ${s.status.padEnd(8)} ${s.id.padEnd(12)} ${s.reason}`);
  if (report.fields.usage.length) log(`  usage fields  ${report.fields.usage.join(", ")}`);
  if (report.fields.meter.length) log(`  meter fields  ${report.fields.meter.join(", ")}`);
  if (report.flags?.length) log(`  flags         ${report.flags.join(", ")}`);
  log(`\nwrote ${file}`);
  // a setup step (key, endpoint) that failed is fixed locally: a report of it tells the kit nothing
  const setupFail = report.steps.find((s) => setup.includes(s.id) && s.status === "fail");
  if (setupFail) {
    log(`\n${SETUP_FAILED(setupFail.id)}`);
    return { url: null, attach: false, setup: setupFail.id };
  }
  if (statusId && isTestedAdapter(report.kit, statusId)) {
    log(`\n${ALREADY_TESTED}`);
    return { url: null, attach: false };
  }
  const { url, attach } = issueUrl(report);
  log(attach ? `\nOpen this link and attach ${path.basename(file)} (too long to fill in):` : "\nSend the report: open this link and press Create.");
  log(url);
  return { url, attach };
}
