/**
 * Fake vendor for the billing-check tests, on a random free port: chat endpoints (OpenAI and
 * Anthropic style, with each vendor's usage fields), the usage and cost APIs of OpenAI and
 * Anthropic, the balance endpoints of DeepSeek, Moonshot and StepFun, and POST /record for fake
 * tools. It bills every call at the site's list prices × `factor[kind]` (default 1).
 * No real provider is ever called.
 */

import http from "node:http";
import { loadSite, sitePricer } from "../misses/prices.mjs";

const KINDS = ["uncached", "cacheRead", "write5m", "write1h", "out"];
const RATE = { uncached: "input", cacheRead: "cached", write5m: "write5m", write1h: "write1h", out: "output" };
const tok = (s) => Math.ceil(String(s).length / 4);

export async function startVendor({ flavor = "openai", factor = {}, tokenFactor = {}, balance = 10, holdUsage = false, extraRequests = 0, ticks = true, chatErrors = [], models = null, adminError = null, balanceBody = null, noUsage = false, hugeUsageAt = null } = {}) {
  const { priceOf } = sitePricer(loadSite());
  // chatErrors: [{ status, body, headers }] answered to the next chat requests in turn; models: ids
  // of GET …/models; adminError { status, body } for the usage and cost APIs; balanceBody: the
  // balance endpoint's JSON; noUsage: chat answers without usage; hugeUsageAt: the chat call
  // (1-based) that reports 5M prompt tokens (a budget guard misfire)
  const state = { flavor, factor, tokenFactor, holdUsage, calls: 0, chatRequests: 0, modelsRequests: 0, byModel: {}, balance, chatAuth: [], seenSystems: new Set(), extraRequests, chatErrors: [...chatErrors] };
  const add = (model, t) => {
    const m = (state.byModel[model] ||= Object.fromEntries(KINDS.map((k) => [k, 0])));
    for (const k of KINDS) m[k] += Math.round((t[k] || 0) * (state.tokenFactor[k] ?? 1));
    const p = priceOf({ model, provider: /^claude/.test(model) ? "anthropic" : null });
    let usd = 0;
    for (const k of KINDS) usd += (((t[k] || 0) * p[RATE[k]]) / 1e6) * (state.factor[k] ?? 1);
    state.balance -= usd;
    state.calls++;
    return usd;
  };
  const totals = () => {
    const all = Object.fromEntries(KINDS.map((k) => [k, 0]));
    for (const m of Object.values(state.byModel)) for (const k of KINDS) all[k] += m[k];
    return all;
  };
  const costKinds = () => {
    const out = {};
    for (const [model, t] of Object.entries(state.byModel)) {
      const p = priceOf({ model, provider: /^claude/.test(model) ? "anthropic" : null });
      for (const k of KINDS) out[k] = (out[k] || 0) + ((t[k] * p[RATE[k]]) / 1e6) * (state.factor[k] ?? 1);
    }
    return out;
  };

  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const url = new URL(req.url, "http://x");
    const json = (code, o) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(o));
    };
    const p = url.pathname;
    if (req.method === "POST" && p === "/record") {
      const r = JSON.parse(body);
      add(r.model, r.t);
      return json(200, { ok: true });
    }
    if (req.method === "GET" && p.endsWith("/models")) {
      state.modelsRequests++;
      if (!models) return json(404, { error: { message: "not found" } });
      return json(200, flavor === "gemini" ? { models: models.map((id) => ({ name: `models/${id}` })) } : { object: "list", data: models.map((id) => ({ id, object: "model" })) });
    }
    if (adminError && (p.startsWith("/organization/") || p.startsWith("/v1/organizations/"))) return json(adminError.status, adminError.body);
    if (req.method === "POST" && (p.endsWith("/chat/completions") || p.endsWith("/v1/messages"))) {
      state.chatAuth.push(req.headers.authorization || req.headers["x-api-key"] || req.headers["api-key"] ? "key" : "none");
      state.chatRequests++;
      const err = state.chatErrors.shift();
      if (err) {
        res.writeHead(err.status, { "content-type": "application/json", ...(err.headers || {}) });
        return res.end(JSON.stringify(err.body));
      }
      const b = JSON.parse(body);
      if (p.endsWith("/v1/messages")) {
        const sys = b.system.map((s) => s.text).join("");
        const sysT = tok(sys);
        const first = !state.seenSystems.has(sys);
        state.seenSystems.add(sys);
        const msgT = tok(JSON.stringify(b.messages));
        const t = first ? { uncached: 5, write1h: sysT, write5m: msgT, out: 12 } : { uncached: 5, cacheRead: sysT, write5m: msgT, out: 12 };
        add(b.model, t);
        return json(200, { model: b.model, content: [{ type: "text", text: "42" }], usage: { input_tokens: t.uncached, cache_read_input_tokens: t.cacheRead || 0, cache_creation_input_tokens: (t.write1h || 0) + t.write5m, cache_creation: { ephemeral_5m_input_tokens: t.write5m, ephemeral_1h_input_tokens: t.write1h || 0 }, output_tokens: t.out } });
      }
      const sys = b.messages[0].content;
      const first = !state.seenSystems.has(sys);
      state.seenSystems.add(sys);
      const prompt = state.chatRequests === hugeUsageAt ? 5000000 : tok(JSON.stringify(b.messages));
      const cached = first ? 0 : tok(sys);
      const t = { uncached: prompt - cached, cacheRead: cached, out: 40 };
      const usd = add(b.model, t);
      if (noUsage) return json(200, { model: b.model, choices: [{ message: { role: "assistant", content: "42" } }] });
      const usage = { prompt_tokens: prompt, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 25 } };
      if (state.flavor === "deepseek") Object.assign(usage, { prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: prompt - cached });
      else if (state.flavor === "moonshot" || state.flavor === "stepfun") usage.cached_tokens = cached;
      else usage.prompt_tokens_details = { cached_tokens: cached };
      if (state.flavor === "xai" && ticks) usage.cost_in_usd_ticks = Math.round(usd * 1e10);
      return json(200, { model: b.model, choices: [{ message: { role: "assistant", content: "42" } }], usage });
    }
    // OpenAI organization usage and costs
    if (p === "/organization/usage/completions") {
      if (state.holdUsage) return json(200, { data: [], has_more: false });
      const grouped = url.searchParams.get("group_by") === "model";
      const rows = grouped ? Object.entries(state.byModel) : [["all", totals()]];
      return json(200, { data: [{ results: rows.map(([model, t]) => ({ model: grouped ? model : null, input_tokens: t.uncached + t.cacheRead + t.write5m, input_cached_tokens: t.cacheRead, output_tokens: t.out, num_model_requests: state.calls + state.extraRequests })) }], has_more: false });
    }
    if (p === "/organization/costs") {
      if (state.holdUsage) return json(200, { data: [], has_more: false });
      const k = costKinds();
      return json(200, { data: [{ results: [{ amount: { value: k.uncached, currency: "usd" }, line_item: "gpt, input" }, { amount: { value: k.cacheRead, currency: "usd" }, line_item: "gpt, cached input" }, { amount: { value: k.out, currency: "usd" }, line_item: "gpt, output" }] }], has_more: false });
    }
    // Anthropic Admin API
    if (p === "/v1/organizations/usage_report/messages") {
      if (state.holdUsage) return json(200, { data: [], has_more: false });
      const grouped = url.searchParams.getAll("group_by[]").includes("model");
      const rows = grouped ? Object.entries(state.byModel) : [["all", totals()]];
      return json(200, { data: [{ results: rows.map(([model, t]) => ({ model: grouped ? model : null, uncached_input_tokens: t.uncached, cache_read_input_tokens: t.cacheRead, cache_creation: { ephemeral_5m_input_tokens: t.write5m, ephemeral_1h_input_tokens: t.write1h }, output_tokens: t.out })) }], has_more: false });
    }
    if (p === "/v1/organizations/cost_report") {
      const k = costKinds();
      const tt = { uncached: "uncached_input_tokens", cacheRead: "cache_read_input_tokens", write5m: "cache_creation.ephemeral_5m_input_tokens", write1h: "cache_creation.ephemeral_1h_input_tokens", out: "output_tokens" };
      return json(200, { data: [{ results: KINDS.map((x) => ({ amount: String((100 * (k[x] || 0)).toFixed(6)), currency: "USD", cost_type: "tokens", token_type: tt[x] })) }], has_more: false });
    }
    // balances
    if (balanceBody && (p === "/user/balance" || p === "/v1/users/me/balance" || p === "/v1/accounts")) return json(200, balanceBody);
    if (p === "/user/balance") return json(200, { is_available: true, balance_infos: [{ currency: "USD", total_balance: state.balance.toFixed(2), granted_balance: "0.00", topped_up_balance: state.balance.toFixed(2) }] });
    if (p === "/v1/users/me/balance") return json(200, { code: 0, data: { available_balance: Number(state.balance.toFixed(5)), voucher_balance: 0, cash_balance: Number(state.balance.toFixed(5)) }, scode: "0x0", status: true });
    if (p === "/v1/accounts") return json(200, { object: "account", type: "prepaid", balance: Number(state.balance.toFixed(2)), total_cash_balance: Number(state.balance.toFixed(2)), total_voucher_balance: 0 });
    json(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, state, close: () => new Promise((r) => server.close(r)) };
}
