/**
 * Billing check errors: a vendor's error response (HTTP status, body code and message) → one
 * kind and one printed line that names the action. Vendor bodies are read, never printed: a
 * line carries the vendor's name, the HTTP status, a plain error code and the model id only.
 *
 * Kinds. Setup (fixed on the user's side, no report link): auth, admin, credit, network.
 * Findings (the vendor answered and the check could not go on; a report link): model, rate,
 * server, http, no_usage, shape, tool_error, no_calls_logged, budget.
 *
 * Error shapes, checked against the doc URLs below on 2026-11-30; not exercised against a live
 * API (every billing check is untested). "not documented": the docs state no status or body for
 * it, and the broad fallback decides: the HTTP status plus a model, key or credit keyword.
 *   OpenAI     https://developers.openai.com/api/docs/guides/error-codes
 *              401 "Incorrect API key provided" · 429 credit_balance_exhausted (type may be
 *              insufficient_quota), organization_ / project_spend_limit_exceeded,
 *              organization_usage_limit_exceeded (no credit) · 429 rate limit (slow_down) · unknown
 *              model: not documented (Agents API: 404 not_found_error model_not_found) · admin
 *              refused: not documented; body: error { type, code, message, param }
 *   Anthropic  https://platform.claude.com/docs/en/api/errors
 *              { type: "error", error: { type, message, details?: { error_code } }, request_id } ·
 *              401 authentication_error · 402 billing_error · 403 permission_error · 404
 *              not_found_error (an unknown model: not documented) · 400 invalid_request_error (a
 *              spend limit you set) · 429 rate_limit_error, error_code enforced_spend_limit_reached
 *              (tier spend cap) · 529 overloaded_error · "credit balance is too low": not documented ·
 *              Admin API with a workspace key: "don't work", status not documented
 *   DeepSeek   https://api-docs.deepseek.com/quick_start/error_codes
 *              401 Authentication Fails · 402 Insufficient Balance · 422 Invalid Parameters · 429
 *              Rate Limit Reached · unknown model and body: not documented
 *   Moonshot   https://platform.kimi.ai/docs/api/errors.md
 *              { error: { type, message, code? } } · 401 invalid_authentication_error,
 *              incorrect_api_key_error · 403 permission_denied_error · 404 resource_not_found_error
 *              "Model not found, ..." · 429 exceeded_current_quota_error (balance) ·
 *              429 rate_limit_reached_error, engine_overloaded_error
 *   StepFun    https://platform.stepfun.ai/docs/en/api-reference/error-codes.md
 *              400 invalid parameters (incl. an unknown model) · 401 · 402 Insufficient balance ·
 *              404 wrong path · 429; body: not documented
 *   xAI        https://docs.x.ai/docs/key-information/debugging
 *              400 or 401 invalid key · 403 permission or blocked · 404 model not found · 429;
 *              no credits and body: not documented
 *   Gemini     https://aistudio.google.com/docs/api-errors.md?generate-content=true
 *              400 INVALID_ARGUMENT details[].reason API_KEY_INVALID "API key not valid" · 402
 *              RESOURCE_EXHAUSTED (prepay credit depleted) · 403 PERMISSION_DENIED (unpaid balance) ·
 *              400 FAILED_PRECONDITION (enable billing) · 429 RESOURCE_EXHAUSTED · unknown model:
 *              not documented (the 404 NOT_FOUND row names files)
 *   Qwen       https://www.alibabacloud.com/help/en/model-studio/error-code
 *              compatible mode { error: { message, type, param, code } } · 401 InvalidApiKey /
 *              invalid_api_key · 404 ModelNotFound / model_not_found, 400 InvalidParameter "Model not
 *              exist." · 400 Arrearage · 429 Throttling.*, Throttling.AllocationQuota / insufficient_quota
 *   GLM        https://docs.z.ai/api-reference/api-code, https://docs.bigmodel.cn/cn/faq/api-code
 *              { error: { code: "1211", message } } (code a string; integer in the OpenAPI schema) ·
 *              401 1000 / 1001 / 1003 / 1005 · 403 1220 · 429 1113, 1309, 1314, 1316–1321 (no credit) ·
 *              400 1211 / 1212, 429 1311 (model) · 429 1302 / 1305 / 1308 / 1310 / 1313 (rate)
 *   MiniMax    https://platform.minimax.io/docs/api-reference/errorcode
 *              base_resp { status_code, status_msg }, HTTP status not documented · 1004 / 2049 /
 *              2057 (key) · 1008 / 2053 / 2067 (credit) · 2022 / 2061 / 2068 / 2069 (model) · 1002 /
 *              1039 / 1041 / 1045 / 2045–2047 / 2056 / 2062 / 2064 (rate)
 *   MiMo       https://mimo.mi.com/static/docs/api/guidance/error-codes.md
 *              400 (incl. an unknown model) · 401 Authentication Fails · 402 Insufficient Balance ·
 *              403 · 404 (no image input) · 429; body: not documented (the status is the identifier)
 *   Mistral    https://docs.mistral.ai/resources/error-glossary
 *              { object: "error", message, type, param, code, raw_status_code } · 400 invalid_model
 *              "1500" "Invalid model: <id>" · 401 { detail: "Invalid API Key" } · 402 billing_*
 *              (billing_wallet_depleted 2308) · 429 rate_limited 1300, backend_out_of_capacity
 */

export const SETUP_KINDS = ["auth", "admin", "credit", "network"];
export const isSetup = (kind) => SETUP_KINDS.includes(kind);

/**
 * Vendor body codes that decide the kind on their own (string or number in the body).
 *   GLM      https://docs.z.ai/api-reference/api-code, https://docs.bigmodel.cn/cn/faq/api-code
 *   MiniMax  https://platform.minimax.io/docs/api-reference/errorcode
 *   OpenAI   https://developers.openai.com/api/docs/guides/error-codes (429 billing codes)
 *   Anthropic https://platform.claude.com/docs/en/api/errors (error.details.error_code)
 */
const CODE_KINDS = {
  glm: {
    1000: "auth", 1001: "auth", 1003: "auth", 1005: "auth", 1220: "auth", 1315: "auth",
    1113: "credit", 1309: "credit", 1314: "credit", 1316: "credit", 1317: "credit", 1318: "credit", 1319: "credit", 1320: "credit", 1321: "credit",
    1211: "model", 1212: "model", 1311: "model",
    1302: "rate", 1305: "rate", 1308: "rate", 1310: "rate", 1313: "rate",
  },
  minimax: {
    1004: "auth", 2049: "auth", 2057: "auth",
    1008: "credit", 2053: "credit", 2067: "credit",
    2022: "model", 2061: "model", 2068: "model", 2069: "model",
    1002: "rate", 1039: "rate", 1041: "rate", 1045: "rate", 2045: "rate", 2046: "rate", 2047: "rate", 2056: "rate", 2062: "rate", 2064: "rate",
  },
  openai: { credit_balance_exhausted: "credit", organization_spend_limit_exceeded: "credit", project_spend_limit_exceeded: "credit", organization_usage_limit_exceeded: "credit" },
  anthropic: { enforced_spend_limit_reached: "credit", contract_spend_limit_reached: "credit", linked_organization_spend_limit_reached: "credit" },
};
/** Vendors whose 404 is a wrong path or an unsupported input, not a model (StepFun, MiMo: an unknown model is 400). */
const NOT_FOUND_NOT_MODEL = new Set(["stepfun", "mimo"]);
const CREDIT_RE = /insufficient[_ ]?(quota|balance|funds|credit)|balance is insufficient|enable billing|unpaid balance|credit balance|credit_balance_exhausted|no prepaid credits|arrear|exceeded_current_quota|no credits|doesn'?t have any credits|does not have any credits|out of credits|payment required|余额不足|欠费|积分不足/i;
const AUTH_RE = /invalid_api_key|incorrect[_ ]api[_ ]key|invalid api key|api key not valid|invalid_authentication_error|api_key_invalid|invalidapikey|invalid x-api-key|authentication_error|invalid_authentication|authentication fails|unauthori[sz]ed/i;
const MODEL_CODE_RE = /^(model_not_found|not_found_error|resource_not_found_error|NOT_FOUND|ModelNotFound|model_not_exist|invalid_model)$/i;
const MODEL_MSG_RE = /model[^.]{0,80}(not (exist|found|supported|available)|does not exist|doesn'?t exist|unknown|unsupported|no such|不存在)|(invalid|unknown|unsupported) model|model not exist|^model: /i;

/** A plain error code (letters, digits, _ . : -), or null: nothing else from a vendor body is printed. */
export function safeCode(c) {
  if (c == null) return null;
  const s = String(c);
  return /^[\w.:-]{1,60}$/.test(s) ? s : null;
}

/** { code, message, reason } of a vendor error body (OpenAI, Anthropic, Google, GLM, MiniMax shapes). */
export function errorInfo(json) {
  if (!json || typeof json !== "object") return { code: null, message: "", reason: null };
  const e = json.error && typeof json.error === "object" ? json.error : json.error != null ? { message: String(json.error) } : json;
  const br = json.base_resp && Number(json.base_resp.status_code) ? json.base_resp : null;
  const code = br ? br.status_code : e.code ?? e.type ?? e.status ?? json.code ?? null;
  const status = typeof e.status === "string" ? e.status : null;
  // Google: details[].reason (ErrorInfo); Anthropic: error.details.error_code
  const reason = (Array.isArray(e.details) && e.details.map((d) => d?.reason).find(Boolean)) || (e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details.error_code ?? null : null) || null;
  // Mistral 401: { detail: "Invalid API Key" }
  const detail = typeof json.detail === "string" ? json.detail : null;
  const message = String(br ? br.status_msg ?? "" : e.message ?? json.message ?? json.msg ?? detail ?? "");
  return { code: code == null ? null : String(code), status, message, reason, type: e.type ?? null };
}

/**
 * Kind of a failed vendor call: { kind, status, code }. r: { status, json, error } where error is
 * a network error code and status null. vendorId picks body codes (GLM, MiniMax).
 */
export function classify(vendorId, { status = null, json = null, error = null } = {}) {
  if (status == null && error) return { kind: "network", status: null, code: safeCode(error) || "network" };
  const info = errorInfo(json);
  const all = [info.code, info.type, info.status, info.reason].filter(Boolean).map(String);
  // a numeric code equal to the HTTP status (Google) says nothing more: the named status instead
  const numeric = info.code != null && String(info.code) === String(status);
  const code = (numeric ? null : safeCode(info.code)) || safeCode(info.status) || safeCode(info.type);
  const text = `${all.join(" ")} ${info.message}`;
  const byCode = all.map((c) => CODE_KINDS[vendorId]?.[c]).find(Boolean);
  if (byCode) return { kind: byCode, status, code };
  if (status === 402 || CREDIT_RE.test(text)) return { kind: "credit", status, code };
  const modelSaid = all.some((c) => MODEL_CODE_RE.test(c)) || MODEL_MSG_RE.test(info.message) || (all.includes("INVALID_ARGUMENT") && /\bmodel\b/i.test(info.message) && !AUTH_RE.test(text));
  if (modelSaid && (status === 400 || status === 403 || status === 404 || status === 422 || all.some((c) => /model/i.test(c)))) return { kind: "model", status, code };
  if (status === 404 && /model/i.test(info.message) && !NOT_FOUND_NOT_MODEL.has(vendorId)) return { kind: "model", status, code };
  if (status === 401 || AUTH_RE.test(text)) return { kind: "auth", status, code };
  if (status === 403) return { kind: "auth", status, code };
  if (status === 429 || /rate.?limit|RESOURCE_EXHAUSTED|too many requests/i.test(text)) return { kind: "rate", status, code };
  if (status != null && status >= 500) return { kind: "server", status, code };
  return { kind: "http", status, code };
}

/**
 * An error a tool printed (Claude Code's `API Error: 404 {...}`, Gemini CLI's `[API Error: {...}]`
 * or JSON error output) → { status, json } or null. Best effort: the first JSON object holding
 * an error, and the HTTP status next to it or in it.
 */
export function errorFromText(text) {
  const t = String(text ?? "");
  for (const l of t.split("\n")) {
    const s = l.trim();
    if (!s.startsWith("{")) continue;
    try {
      const j = JSON.parse(s);
      if (j?.type === "result" && j.is_error && typeof j.result === "string") {
        const inner = errorFromText(j.result);
        if (inner) return inner;
      }
      if (j?.error) {
        const st = Number(j.error.code ?? j.error.status);
        return { status: Number.isInteger(st) && st >= 100 ? st : null, json: j };
      }
    } catch {}
  }
  // the tail only, and a bounded number of tries: a tool's output can be long
  const tail = t.slice(-8000);
  let tries = 0;
  for (let i = tail.indexOf("{"); i >= 0 && tries < 400; i = tail.indexOf("{", i + 1)) {
    for (let j = tail.lastIndexOf("}"); j > i && tries++ < 400; j = tail.lastIndexOf("}", j - 1)) {
      let o;
      try {
        o = JSON.parse(tail.slice(i, j + 1));
      } catch {
        continue;
      }
      if (!o || typeof o !== "object" || !(o.error || o.type === "error")) break;
      const before = tail.slice(Math.max(0, i - 40), i);
      const m = before.match(/\b([1-5]\d\d)\b\D*$/);
      const inner = Number(o.error?.code);
      const status = m ? Number(m[1]) : Number.isInteger(inner) && inner >= 100 ? inner : null;
      return { status, json: o };
    }
  }
  // no JSON: a status and the words next to it (Claude Code: "Invalid API key · Fix external API key")
  const m = t.match(/\b(?:API Error|status(?: code)?|HTTP)[:\s]+([1-5]\d\d)\b/i);
  const said = AUTH_RE.test(t) ? "invalid api key" : CREDIT_RE.test(t) ? "insufficient balance" : MODEL_MSG_RE.test(t) ? "model does not exist" : null;
  if (m) return { status: Number(m[1]), json: { error: { message: said || "" } } };
  if (said === "invalid api key") return { status: 401, json: { error: { message: said } } };
  if (said === "insufficient balance") return { status: 402, json: { error: { message: said } } };
  return null;
}

// ---------------------------------------------------------------------------------------------
// models list
// ---------------------------------------------------------------------------------------------

/** Model ids of the vendor's models list with the user's key (free), or null. */
export async function listModels(v, { baseUrl, key, fetchImpl = fetch, timeoutMs = 20000 }) {
  if (!v.models || !baseUrl || !key) return null;
  try {
    const url = v.models.url ? v.models.url(baseUrl) : `${baseUrl}${v.models.path}`;
    if (!url) return null;
    const res = await fetchImpl(url, { headers: v.models.headers(key), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const j = await res.json();
    // data[].id (OpenAI style), models[].name "models/<id>" (Gemini), output.models[].model (DashScope)
    const list = (j?.data || j?.models || j?.output?.models || []).map((m) => String(m?.id ?? m?.model ?? m?.name ?? "").replace(/^models\//, "")).filter((x) => /^[\w.:/-]{1,100}$/.test(x));
    return list.length ? [...new Set(list)] : null;
  } catch {
    return null;
  }
}

function lev(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
}

/** The `n` ids closest to `target`: a shared prefix first, then edit distance. */
export function closestIds(target, ids, n = 3) {
  const t = String(target).toLowerCase();
  const prefix = (x) => {
    let i = 0;
    while (i < x.length && i < t.length && x[i] === t[i]) i++;
    return i;
  };
  return [...ids]
    .map((id) => ({ id, p: prefix(id.toLowerCase()), d: lev(id.toLowerCase(), t) }))
    .sort((a, b) => b.p - a.p || a.d - b.d || (a.id < b.id ? -1 : 1))
    .slice(0, n)
    .map((x) => x.id);
}

// ---------------------------------------------------------------------------------------------
// lines
// ---------------------------------------------------------------------------------------------

const httpText = (c) => (c.status ? `HTTP ${c.status}${c.code ? ` ${c.code}` : ""}` : c.code || "");

/**
 * The printed line of a failure. ctx: { v, keyEnv, model, priceAs, host, what (the endpoint:
 * "the chat request", "the balance endpoint", ...), tool and logName (tool drivers) }.
 */
export function messageOf(c, { v, keyEnv, model, priceAs = null, host = null, what = "the chat request", tool = null, logName = null }) {
  switch (c.kind) {
    case "model":
      return `${v.name} rejected model ${model} (${httpText(c)}): pass --model <its API id> --price-as ${priceAs || model}`;
    case "auth":
      return `${v.name} rejected the key in ${keyEnv} (${httpText(c)})`;
    case "admin":
      return `${v.name} refused ${v.adminWhat || "the usage API"} with the key in ${v.adminKeyEnv} (${httpText(c)})${v.adminHint ? `; ${v.adminHint}` : ""}: pass --method d to type console readings`;
    case "credit":
      return `${v.name}: no credit on the key in ${keyEnv} (${httpText(c)}): add credit`;
    case "network":
      return `could not reach ${host || v.name} (${c.code}): check the network${tool ? "" : " or --base-url"}`;
    case "rate":
      return `${v.name} rate-limited the key in ${keyEnv} twice (${httpText(c)}): run again later and send the report`;
    case "server":
      return `${v.name} answered ${httpText(c)} to ${what} after retries: run again later and send the report`;
    case "no_usage":
      return `${v.name} answered ${what} without a usage field: send the report`;
    case "shape":
      return `${v.name} answered ${what} without the fields the check reads: send the report`;
    case "tool_error":
      return `${tool} exited ${c.code ?? "with an error"} and printed no vendor error: send the report`;
    case "no_calls_logged":
      return `${tool} ran but ${logName || "its logs"} held no per-call usage: send the report`;
    default:
      return `${v.name} answered ${httpText(c)} to ${what}: send the report`;
  }
}
