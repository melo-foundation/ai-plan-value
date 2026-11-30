/**
 * Billing check errors: a vendor's error response (HTTP status, body code and message) → one
 * kind and one printed line that names the action. Vendor bodies are read, never printed: a
 * line carries the vendor's name, the HTTP status, a plain error code and the model id only.
 *
 * Kinds. Setup (fixed on the user's side, no report link): auth, admin, credit, network.
 * Findings (the vendor answered and the check could not go on; a report link): model, rate,
 * server, http, no_usage, shape, tool_error, no_calls_logged, budget.
 *
 * Error shapes, from the vendors' error docs (codes not exercised against a live API; every
 * billing check is untested):
 *   OpenAI     401 invalid_api_key · 404 model_not_found · 429 insufficient_quota (no credit) or
 *              rate_limit_exceeded; GET /v1/models
 *   Anthropic  401 authentication_error · 403 permission_error · 404 not_found_error "model: <id>" ·
 *              400 invalid_request_error "credit balance is too low" · 429 rate_limit_error;
 *              GET /v1/models; Admin API with a non-admin key or an individual / Team account: 401 / 403
 *   DeepSeek   400 "Model Not Exist" · 401 · 402 Insufficient Balance · 429; GET /models
 *   Moonshot   401 invalid_authentication_error · 404 resource_not_found_error (model) ·
 *              429 exceeded_current_quota_error (balance) or rate_limit_reached_error; GET /v1/models
 *   StepFun    OpenAI-style 400 / 401 / 402 / 404 / 429; GET /v1/models
 *   xAI        400 "Incorrect API key provided" · 404 model not found · 403 no credits; GET /v1/models
 *   Gemini     400 INVALID_ARGUMENT (API_KEY_INVALID: the key) · 404 NOT_FOUND "models/<id> is not
 *              found" · 429 RESOURCE_EXHAUSTED; GET /v1beta/models
 *   Qwen       401 InvalidApiKey · 400 / 404 model_not_found · 400 Arrearage; GET /compatible-mode/v1/models
 *   GLM        body codes 1000–1003 (key) · 1113 (arrears) · 1211 (model does not exist) · 1302 / 1303 (rate)
 *   MiniMax    base_resp.status_code 1004 (key) · 1008 (balance) · 1002 (rate), sometimes on HTTP 200
 *   MiMo       OpenAI-style statuses
 *   Mistral    401 · 400 / 404 "Invalid model" · 429; GET /v1/models
 */

export const SETUP_KINDS = ["auth", "admin", "credit", "network"];
export const isSetup = (kind) => SETUP_KINDS.includes(kind);

/** Vendor body codes that decide the kind on their own. */
const CODE_KINDS = {
  glm: { 1000: "auth", 1001: "auth", 1002: "auth", 1003: "auth", 1113: "credit", 1211: "model", 1302: "rate", 1303: "rate", 1305: "rate" },
  minimax: { 1004: "auth", 1008: "credit", 1002: "rate", 1039: "rate" },
};
const CREDIT_RE = /insufficient[_ ]?(quota|balance|funds|credit)|credit balance|arrear|exceeded_current_quota|no credits|doesn'?t have any credits|does not have any credits|out of credits|payment required|余额不足|欠费/i;
const AUTH_RE = /invalid_api_key|incorrect api key|invalid api key|api key not valid|invalid_authentication_error|api_key_invalid|invalidapikey|invalid x-api-key|authentication_error|invalid_authentication|unauthori[sz]ed/i;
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
  const reason = (Array.isArray(e.details) && e.details.map((d) => d?.reason).find(Boolean)) || null;
  const message = String(br ? br.status_msg ?? "" : e.message ?? json.message ?? json.msg ?? "");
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
  if (status === 404 && /model/i.test(info.message)) return { kind: "model", status, code };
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
    const url = `${baseUrl}${v.models.path}`;
    const res = await fetchImpl(url, { headers: v.models.headers(key), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const j = await res.json();
    const list = (j?.data || j?.models || []).map((m) => String(m?.id ?? m?.name ?? "").replace(/^models\//, "")).filter((x) => /^[\w.:/-]{1,100}$/.test(x));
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
