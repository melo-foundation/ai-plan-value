/**
 * Antigravity CLI adapter (`agy`; Google AI Pro, Google AI Ultra 5x / 20x). Google moved Google
 * AI Pro and Ultra from Gemini CLI to Antigravity CLI on 2026-06-18
 * (developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/).
 *
 * Sources (antigravity.google/docs, google-antigravity/antigravity-cli CHANGELOG.md to 1.5.19):
 *   install:   README (curl -fsSL https://antigravity.google/cli/install.sh | bash); login in the
 *              system keyring (Google sign-in in the browser); config in ~/.gemini/antigravity-cli/
 *   headless:  docs/cli/headless (-p, --output-format json | stream-json, --model, --effort,
 *              --mode accept-edits | auto | plan, --sandbox, --settings; exit 0 / 1 / 2 / 3).
 *              `json`: { conversation_id, status, response, num_turns, usage { input_tokens,
 *              output_tokens, thinking_tokens, cache_read_tokens, total_tokens } } and no model
 *              field. `stream-json` (NDJSON, key `event`): init { model when --model is passed },
 *              step_update { step_type, usage per step }, result (the json envelope).
 *              CHANGELOG 1.2.x: --model takes a base name and --effort picks the thinking level.
 *   tokens:    whether input_tokens includes cache_read_tokens is undocumented; total_tokens
 *              decides (input + output + thinking [+ cache_read]); thinking is priced as output.
 *   writes:    docs/permissions, docs/sandbox, docs/cli/modes. accept-edits approves edits inside
 *              the workspace only; edits outside it need approval, which -p soft-denies. Auto mode
 *              is not used: since 1.5.16 it allows some edits outside the workspace. Commands run
 *              in the terminal sandbox (writes to the project, temp dirs and build caches, no
 *              network) without asking (toolPermission proceed-in-sandbox, passed with
 *              --settings; that flag's file form is unverified). Linux needs unprivileged user
 *              namespaces, or --sandbox does nothing.
 *   meter:     docs/plans: two pools (Gemini Models, Claude and GPT models), each a 5-hour and a
 *              weekly limit. `agy -p "/usage" --output-format json` (CHANGELOG 1.1.11; no agent
 *              turn, no quota) prints command.data.groups[].buckets[] { id: gemini-weekly |
 *              gemini-5h | 3p-weekly | 3p-5h, remaining_fraction, reset_time }; the command is
 *              documented, the JSON fields are not (seen in issues 543, 1801). The CLI makes the
 *              call with its own login; the kit never reads the keyring or token files.
 *              Fallback: a running local language server (desktop app or an interactive agy):
 *              POST 127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/
 *              RetrieveUserQuotaSummary, then GetUserStatus for userTier.name (undocumented;
 *              community: OFK0/ai-usage-tracker#74, getagentseal/codeburn#1613). Port and CSRF
 *              token from the server's own command line (--extension_server_port, --csrf_token)
 *              or --agy-ls-port; the token is sent to 127.0.0.1 only and never printed.
 *              google-antigravity/antigravity-cli#387: retrieveUserQuota answered
 *              remainingFraction 1 whatever was used (closed 2026-09-24 as obsolete); a meter that
 *              stays flat while API $ accumulates sends the run to manual (lib/stuck.mjs).
 */

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { dotsToHyphens, loginFile, splitJsonStream, versionOf } from "../lib/util.mjs";
import { windowsOf } from "../../../lib/windows.mjs";

const PLANS = ["Google AI Pro", "Google AI Ultra 5x", "Google AI Ultra 20x"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX = new RegExp(`-(?:${EFFORTS.join("|")})$`);
export const LS_SERVICE = "/exa.language_server_pb.LanguageServerService";
export const SETTINGS = { toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true, allowNonWorkspaceAccess: false };

/** "gemini-4.0-neon-high" → "gemini-4-0-neon" (site baseModelId, effort suffix dropped). */
export const siteModelId = (m) => dotsToHyphens(m).replace(EFFORT_SUFFIX, "");

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);

/** One usage record from an Antigravity usage object; total_tokens says whether input includes cache reads. */
export function usageRecord(u, model = null) {
  const input = num(u.input_tokens);
  const cache = num(u.cache_read_tokens);
  const out = num(u.output_tokens);
  const think = num(u.thinking_tokens);
  const total = u.total_tokens != null ? num(u.total_tokens) : null;
  // total = input + output + thinking + cache → input is uncached; total = input + output + thinking → input includes cache
  const exclusive = total != null ? Math.abs(total - (input + out + think + cache)) < Math.abs(total - (input + out + think)) : cache > input;
  const uncached = exclusive ? input : Math.max(0, input - cache);
  return { model, uncached, cached: cache, cacheWrite: 0, output: out + think, reasoning: think, calls: 1 };
}

/**
 * Usage from `agy -p … --output-format stream-json` (or json) stdout. Per call when the
 * step_update events carry usage that adds up to the result's total; otherwise the result's
 * total as one record per task.
 */
export function usageFromOutput(stdout) {
  const vals = splitJsonStream(stdout).values.filter((v) => v && typeof v === "object" && !Array.isArray(v));
  const init = vals.find((v) => v.event === "init");
  const model = init?.model ?? null;
  const result = [...vals].reverse().find((v) => v.event === "result" || (!v.event && v.usage && (v.status || v.conversation_id)));
  const steps = vals.filter((v) => v.event === "step_update" && v.usage && typeof v.usage === "object" && (v.state == null || v.state === "DONE"));
  const tot = (u) => num(u.total_tokens) || num(u.input_tokens) + num(u.output_tokens) + num(u.thinking_tokens);
  const status = result?.status ?? null;
  if (steps.length && result?.usage) {
    const sum = steps.reduce((s, v) => s + tot(v.usage), 0);
    const want = tot(result.usage);
    if (want > 0 && Math.abs(sum - want) / want < 0.01) return { usage: steps.map((v) => usageRecord(v.usage, model)), tokenSource: "per-call", status };
  }
  if (result?.usage && tot(result.usage) > 0) return { usage: [usageRecord(result.usage, model)], tokenSource: "per-task", status };
  return { usage: [], tokenSource: "none", status };
}

// ---------------------------------------------------------------------------------------------
// meter
// ---------------------------------------------------------------------------------------------

/** Fraction left from the forms the payloads use: 0.6, "0.6", { remainingFraction }, { case, value }. */
function fraction(b) {
  const v = b.remaining_fraction ?? b.remainingFraction ?? b.remaining?.remainingFraction ?? b.remaining?.value ?? b.remaining;
  const x = v && typeof v === "object" ? v.value : v;
  return x == null || x === "" || !Number.isFinite(Number(x)) ? null : Number(x);
}

/** Every quota bucket in a payload (/usage JSON or the language server's summary) → [{ id, fraction, resetTime, disabled }]. */
export function bucketsOf(payload) {
  const out = [];
  const walk = (v, depth) => {
    if (!v || typeof v !== "object" || depth > 10) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    const id = v.id ?? v.bucketId ?? v.bucket_id;
    if (typeof id === "string" && /-(5h|weekly)$/.test(id)) {
      const f = fraction(v);
      const reset = v.reset_time ?? v.resetTime ?? null;
      const resetS = reset ? Math.floor(Date.parse(reset) / 1000) : null;
      out.push({ id, fraction: f, resetsAt: Number.isFinite(resetS) && resetS > 0 ? resetS : null, disabled: v.disabled === true || (resetS != null && resetS <= 0) });
      return;
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(payload, 0);
  return out;
}

/** Plan tier named anywhere in a payload (plan_tier, planTier, userTier.name). */
export function tierOf(payload) {
  let found = null;
  const walk = (v, depth) => {
    if (found || !v || typeof v !== "object" || depth > 10) return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && /^(plan_tier|planTier|plan_name)$/.test(k)) found = x;
      else if (k === "userTier" && x && typeof x.name === "string") found = x.name;
      else if (x && typeof x === "object") walk(x, depth + 1);
      if (found) return;
    }
  };
  walk(payload, 0);
  return found;
}

/** "Google AI Ultra 5x" → that plan; "Google AI Ultra" alone cannot tell 5x from 20x → null. */
export function planFromMeter(tier) {
  if (!tier) return null;
  const t = String(tier).trim().toLowerCase();
  return PLANS.find((p) => p.toLowerCase() === t) || null;
}

/** Pool of the model: Gemini models draw gemini-*, Claude and GPT models 3p-*. */
export const poolOf = (model) => (/^gemini-/i.test(String(model)) ? "gemini" : "3p");

/** Buckets → reading for `window` (weekly | 5h). Throws with the bucket ids it saw. */
export function readingFromBuckets(buckets, { model, window, tier = null }) {
  const id = `${poolOf(model)}-${window}`;
  const b = buckets.find((x) => x.id === id);
  if (!b) throw new Error(`no ${id} bucket in the quota answer (buckets: ${buckets.map((x) => x.id).join(", ") || "none"})`);
  if (b.disabled && window === "5h") throw new Error(`${id} is disabled (weekly limit reached)`);
  if (b.fraction == null || b.fraction < 0 || b.fraction > 1) throw new Error(`${id} has no remaining fraction`);
  const r = { pct: Math.round((1 - b.fraction) * 100 * 1e6) / 1e6, resetsAt: b.resetsAt, periodType: window === "weekly" ? "weekly" : null, plan: planFromMeter(tier) };
  if (buckets.length && buckets.every((x) => x.fraction === 1)) r.warning = "every bucket 100% left: stuck? (issue 387)";
  return r;
}

/**
 * The sysctl setting that turns unprivileged user namespaces back on, or null when they are on.
 * rd(file) reads a file under /proc (null when missing). Ubuntu 23.10+: AppArmor restriction;
 * Debian and older kernels: unprivileged_userns_clone; any kernel: max_user_namespaces 0.
 */
export function usernsFix(rd) {
  if (rd("sys/kernel/apparmor_restrict_unprivileged_userns") === "1") return "kernel.apparmor_restrict_unprivileged_userns=0";
  if (rd("sys/kernel/unprivileged_userns_clone") === "0") return "kernel.unprivileged_userns_clone=1";
  if (rd("sys/user/max_user_namespaces") === "0") return "user.max_user_namespaces=10000";
  return null;
}

/** `agy -p "/usage" --output-format json` → parsed JSON payload. Rejects with a one-line reason. */
export function usageViaCli({ bin, dir = os.tmpdir(), timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["-p", "/usage", "--output-format", "json"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs); // own child only
    child.on("error", (e) => reject(new Error(`cannot start ${bin}: ${e.code || e.message}`)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code == null) return reject(new Error(`agy -p /usage timed out after ${Math.round(timeoutMs / 1000)} s`));
      if (code === 2) return reject(new Error("agy -p /usage exited 2: no account quota (API key login?); sign in with Google"));
      const vals = splitJsonStream(out).values.filter((v) => v && typeof v === "object");
      const j = vals[vals.length - 1];
      if (code !== 0 || !j) return reject(new Error(`agy -p /usage exit ${code}${err.trim() ? `: ${err.trim().split("\n").pop().slice(0, 160)}` : ""}`));
      resolve(j);
    });
  });
}

/** Local language servers from process command lines: [{ port, csrf }] (nothing is signalled). */
export function findLanguageServers(procDir = "/proc") {
  const out = [];
  if (!fs.existsSync(procDir)) return out;
  for (const d of fs.readdirSync(procDir)) {
    if (!/^\d+$/.test(d)) continue;
    let argv;
    try {
      argv = fs.readFileSync(path.join(procDir, d, "cmdline"), "utf8").split("\0").filter(Boolean);
    } catch {
      continue;
    }
    if (!argv.some((x) => /language_server/.test(path.basename(x)))) continue;
    const opt = (k) => {
      const i = argv.findIndex((x) => x === `--${k}` || x.startsWith(`--${k}=`));
      if (i < 0) return null;
      return argv[i].includes("=") ? argv[i].split("=").slice(1).join("=") : argv[i + 1] ?? null;
    };
    const port = Number(opt("extension_server_port"));
    if (port > 0) out.push({ port, csrf: opt("csrf_token") });
  }
  return out;
}

/** POST one Connect JSON call to 127.0.0.1:port (https with the server's self-signed cert, then http). */
export function connectCall({ port, csrf = null, method, timeoutMs = 15000 }) {
  const body = JSON.stringify({ metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } });
  const headers = { "content-type": "application/json", "connect-protocol-version": "1", "content-length": Buffer.byteLength(body), ...(csrf ? { "x-codeium-csrf-token": csrf } : {}) };
  const once = (mod, extra) =>
    new Promise((resolve, reject) => {
      const req = mod.request({ host: "127.0.0.1", port, path: `${LS_SERVICE}/${method}`, method: "POST", headers, timeout: timeoutMs, ...extra }, (res) => {
        let t = "";
        res.on("data", (d) => (t += d));
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(`${method} HTTP ${res.statusCode}`));
          try {
            resolve(JSON.parse(t));
          } catch {
            reject(new Error(`${method}: not JSON`));
          }
        });
      });
      req.on("timeout", () => req.destroy(new Error(`${method} timed out`)));
      req.on("error", reject);
      req.end(body);
    });
  return once(https, { rejectUnauthorized: false }).catch((e) => (/HTTP \d|not JSON/.test(e.message) ? Promise.reject(e) : once(http, {})));
}

/** Quota and tier from a running language server: { buckets, tier, fields }. */
export async function quotaViaLanguageServer({ port, csrf, timeoutMs }) {
  const sum = await connectCall({ port, csrf, method: "RetrieveUserQuotaSummary", timeoutMs });
  let tier = tierOf(sum);
  let status = null;
  try {
    status = await connectCall({ port, csrf, method: "GetUserStatus", timeoutMs });
    tier ||= tierOf(status);
  } catch {}
  const buckets = bucketsOf(sum);
  // older servers: GetUserStatus quotaInfo per model only (no 5h / weekly buckets)
  if (!buckets.length) throw new Error("RetrieveUserQuotaSummary returned no 5h / weekly buckets");
  return { buckets, tier, fields: Object.keys(sum || {}) };
}

export default {
  id: "antigravity",
  name: "Antigravity CLI",
  bin: "agy",
  install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  login: "run `agy` and sign in with the Google account that holds Google AI Pro / Ultra",
  version(bin) {
    return versionOf(bin, ["--version"]);
  },
  loginCheck() {
    return loginFile(path.join(os.homedir(), ".gemini", "antigravity-cli"), "Antigravity CLI config folder", "run agy and sign in with Google");
  },
  procMatch(cmd) {
    const base = (s) => path.basename(s || "");
    return cmd.slice(0, 2).some((x) => ["agy", "antigravity", "antigravity-cli"].includes(base(x)) || /^language_server/.test(base(x)));
  },
  preflight() {
    const w = [];
    if (process.platform === "linux") {
      const proc = process.env.HARNESS_QUOTA_PROC || "/proc";
      const rd = (f) => {
        try {
          return fs.readFileSync(path.join(proc, f), "utf8").trim();
        } catch {
          return null;
        }
      };
      const fix = usernsFix(rd);
      if (fix) w.push(`unprivileged user namespaces are off: the Antigravity terminal sandbox cannot run; run: sudo sysctl -w ${fix}; to keep it after a reboot: echo '${fix}' | sudo tee /etc/sysctl.d/60-userns.conf`);
    }
    return w;
  },

  models: { default: "gemini-4-neon" },
  siteModelId,
  sameModel: (rec, exp) => siteModelId(rec) === siteModelId(exp),
  efforts: { default: "high", values: EFFORTS },

  plans: PLANS.map((plan) => ({ plan })),
  planFromMeter,

  command({ dir, prompt, model, effort, logDir, taskId, a = {} }) {
    // outside the task folder, so the agent cannot loosen its own permissions
    const settings = path.join(logDir, `${taskId}.agy-settings.json`);
    if (!a["dry-run"]) {
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(settings, JSON.stringify(SETTINGS, null, 2) + "\n");
    }
    const args = ["-p", prompt, "--output-format", "stream-json", "--model", model, "--mode", "accept-edits", "--sandbox", "--settings", settings];
    if (effort) args.push("--effort", effort);
    return { args, env: {}, cwd: dir };
  },
  /** smoke check: the per-task totals the tool reports beside its per-call records. */
  taskTotals({ stdout }) {
    const vals = splitJsonStream(stdout).values.filter((v) => v && typeof v === "object" && !Array.isArray(v));
    const result = [...vals].reverse().find((v) => v.event === "result" && v.usage);
    return result ? [usageRecord(result.usage)] : null;
  },
  parseUsage({ stdout }) {
    const { usage, tokenSource } = usageFromOutput(stdout);
    return { usage, tokenSource };
  },

  meter: {
    unit: "% of the weekly Gemini Models limit",
    windows: windowsOf("weekly", "5h"),
    window: "weekly",
    fineWindow: "5h",
    autoDefault: true,
    note: "One weekly limit per pool (Gemini Models; Claude and GPT models), refreshed every 5 hours up to it; the subsidy uses 100 × weekly $/pp × 4 weeks (site convention).",
    manual: {
      where: "`/usage` in an interactive `agy` session: Gemini Models, Weekly Limit Remaining",
      url: null,
      allowLeft: true,
    },
    auto: {
      route: "agy -p /usage --output-format json (undocumented fields); local language server RetrieveUserQuotaSummary as fallback (undocumented)",
      // what check names before the read: agy asks Google's usage service (no model call, no quota)
      via: "agy -p /usage",
      stuck: { hint: "the quota answer may be stuck at 100% left (google-antigravity/antigravity-cli issue 387)" },
      async read({ bin, model, dir, timeoutMs, window, a = {} }) {
        let cliErr;
        try {
          const j = await usageViaCli({ bin, dir, timeoutMs });
          const r = readingFromBuckets(bucketsOf(j), { model, window, tier: tierOf(j) });
          return { ...r, fields: Object.keys(j || {}) };
        } catch (e) {
          cliErr = e;
        }
        const given = Number(a["agy-ls-port"]);
        // HARNESS_QUOTA_PROC (tests): a stand-in /proc, so no real language server is ever asked
        const found = findLanguageServers(process.env.HARNESS_QUOTA_PROC || "/proc");
        const servers = given > 0 ? [found.find((x) => x.port === given) || { port: given, csrf: null }] : found;
        if (!servers.length) throw cliErr;
        try {
          const q = await quotaViaLanguageServer({ ...servers[0], timeoutMs: Math.min(timeoutMs, 15000) });
          return { ...readingFromBuckets(q.buckets, { model, window, tier: q.tier }), fields: q.fields };
        } catch (e) {
          throw new Error(`${cliErr.message}; language server: ${e.message}`);
        }
      },
    },
  },
  pacing: { every: 5 },
};
