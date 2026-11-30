/**
 * Fake vendor for the billing-check tests, on a random free port: chat endpoints (OpenAI and
 * Anthropic style, with each vendor's usage fields), the usage and cost APIs of OpenAI and
 * Anthropic, the balance endpoints of DeepSeek, Moonshot and StepFun, and POST /record for fake
 * tools. It bills every call at the site's list prices × `factor[kind]` (default 1).
 * No real provider is ever called.
 */

import http from "node:http";
import { loadSite, sitePricer } from "../misses/prices.mjs";
import { VENDORS } from "../billing/vendors.mjs";

const KINDS = ["uncached", "cacheRead", "write5m", "write1h", "out"];
const RATE = { uncached: "input", cacheRead: "cached", write5m: "write5m", write1h: "write1h", out: "output" };
const tok = (s) => Math.ceil(String(s).length / 4);

export async function startVendor({ flavor = "openai", factor = {}, tokenFactor = {}, balance = 10, holdUsage = false, extraRequests = 0, ticks = true, chatErrors = [], models = null, adminError = null, balanceBody = null, noUsage = false, hugeUsageAt = null, anthropicApi = "both", analyticsStale = false } = {}) {
  const site = sitePricer(loadSite());
  // OpenAI models at OpenAI's cache-write rates (vendors.mjs writePrices), as the check prices them
  const priceOf = (c) => {
    const p = site.priceOf(c);
    return p && /^gpt-/i.test(c.model) ? VENDORS.openai.writePrices(c.model, p) : p;
  };
  // chatErrors: [{ status, body, headers }] answered to the next chat requests in turn; models: ids
  // of GET …/models; adminError { status, body } for the usage and cost APIs; balanceBody: the
  // balance endpoint's JSON; noUsage: chat answers without usage; hugeUsageAt: the chat call
  // (1-based) that reports 5M prompt tokens (a budget guard misfire); anthropicApi: "both",
  // "analytics" (the legacy reports answer 404) or "legacy" (the analytics endpoints answer 404);
  // analyticsStale: analytics data_refreshed_at an hour back
  const state = { flavor, factor, tokenFactor, holdUsage, calls: 0, chatRequests: 0, modelsRequests: 0, byModel: {}, balance, chatAuth: [], balanceAuth: [], seenSystems: new Set(), extraRequests, chatErrors: [...chatErrors], adminPaths: [] };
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
      // OpenAI: the first call writes the system prompt to the cache (30 m, the Chat Completions lifetime)
      const write = state.flavor === "openai" && first ? Math.min(prompt, tok(sys)) : 0;
      const t = { uncached: prompt - cached - write, cacheRead: cached, write5m: write, out: 40 };
      const usd = add(b.model, t);
      if (noUsage) return json(200, { model: b.model, choices: [{ message: { role: "assistant", content: "42" } }] });
      const usage = { prompt_tokens: prompt, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 25 } };
      if (state.flavor === "deepseek") Object.assign(usage, { prompt_cache_hit_tokens: cached, prompt_cache_miss_tokens: prompt - cached });
      else if (state.flavor === "moonshot" || state.flavor === "stepfun") usage.cached_tokens = cached;
      else if (state.flavor === "openai") usage.prompt_tokens_details = { cached_tokens: cached, cache_write_tokens: write };
      else usage.prompt_tokens_details = { cached_tokens: cached };
      if (state.flavor === "xai" && ticks) usage.cost_in_usd_ticks = Math.round(usd * 1e10);
      return json(200, { model: b.model, choices: [{ message: { role: "assistant", content: "42" } }], usage });
    }
    // OpenAI organization usage and costs
    if (p === "/organization/usage/completions") {
      if (state.holdUsage) return json(200, { data: [], has_more: false });
      const grouped = url.searchParams.get("group_by") === "model";
      const rows = grouped ? Object.entries(state.byModel) : [["all", totals()]];
      // input_tokens holds cached and cache-write tokens; input_uncached_tokens excludes writes
      return json(200, { data: [{ results: rows.map(([model, t]) => ({ model: grouped ? model : null, input_tokens: t.uncached + t.cacheRead + t.write5m + t.write1h, input_cached_tokens: t.cacheRead, input_uncached_tokens: t.uncached, input_cache_write_tokens: t.write5m + t.write1h, input_cache_write_30m_tokens: t.write5m, input_cache_write_12h_tokens: t.write1h, output_tokens: t.out, num_model_requests: state.calls + state.extraRequests })) }], has_more: false });
    }
    if (p === "/organization/costs") {
      if (state.holdUsage) return json(200, { data: [], has_more: false });
      const k = costKinds();
      // cache-write line_item names are not documented: the fake's own
      const writes = [["write5m", "gpt, cache write 30m input"], ["write1h", "gpt, cache write 12h input"]].filter(([x]) => k[x]).map(([x, li]) => ({ amount: { value: k[x], currency: "usd" }, line_item: li }));
      return json(200, { data: [{ results: [{ amount: { value: k.uncached, currency: "usd" }, line_item: "gpt, input" }, { amount: { value: k.cacheRead, currency: "usd" }, line_item: "gpt, cached input" }, ...writes, { amount: { value: k.out, currency: "usd" }, line_item: "gpt, output" }] }], has_more: false });
    }
    // Anthropic Admin API: Usage and Cost Analytics API (beta header required) and the legacy reports
    const tt = { uncached: "uncached_input_tokens", cacheRead: "cache_read_input_tokens", write5m: "cache_creation.ephemeral_5m_input_tokens", write1h: "cache_creation.ephemeral_1h_input_tokens", out: "output_tokens" };
    const usageOf = (t) => ({ uncached_input_tokens: t.uncached, cache_read_input_tokens: t.cacheRead, cache_creation: { ephemeral_5m_input_tokens: t.write5m, ephemeral_1h_input_tokens: t.write1h }, output_tokens: t.out });
    if (p.startsWith("/v1/organizations/")) state.adminPaths.push(p);
    if (p.startsWith("/v1/organizations/analytics/")) {
      if (anthropicApi === "legacy") return json(404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
      if (req.headers["anthropic-beta"] !== "analytics-usage-cost-2026-08-24") return json(400, { type: "error", error: { type: "invalid_request_error", message: "beta header" } });
      // fresh: past the check's window end (it reads up to 2 min ahead, and the tests wait milliseconds)
      const refreshed = state.holdUsage ? null : new Date(Date.now() + (analyticsStale ? -3600000 : 600000)).toISOString();
      if (state.holdUsage) return json(200, { data: [], has_more: false, next_page: null, data_refreshed_at: null });
      if (p === "/v1/organizations/analytics/usage") {
        const grouped = url.searchParams.getAll("group_by[]").includes("model");
        const rows = grouped ? Object.entries(state.byModel) : [["all", totals()]];
        return json(200, { data: rows.map(([model, t]) => ({ starting_at: url.searchParams.get("starting_at"), ending_at: url.searchParams.get("ending_at"), group: { model: grouped ? model : null, workspace_id: null }, usage: { ...usageOf(t), total_tokens: KINDS.reduce((s, k) => s + t[k], 0), requests: state.calls } })), has_more: false, next_page: null, data_refreshed_at: refreshed });
      }
      if (p === "/v1/organizations/analytics/cost") {
        const k = costKinds();
        return json(200, { data: KINDS.map((x) => ({ starting_at: url.searchParams.get("starting_at"), ending_at: url.searchParams.get("ending_at"), group: { model: null, cost_type: "tokens", token_type: tt[x] }, cost: { currency: "USD", amount: (100 * (k[x] || 0)).toFixed(6), list_amount: (100 * (k[x] || 0)).toFixed(6), requests: null } })), has_more: false, next_page: null, data_refreshed_at: refreshed });
      }
    }
    if (anthropicApi === "analytics" && (p === "/v1/organizations/usage_report/messages" || p === "/v1/organizations/cost_report")) return json(404, { type: "error", error: { type: "not_found_error", message: "Not found" } });
    if (p === "/v1/organizations/usage_report/messages") {
      if (state.holdUsage) return json(200, { data: [], has_more: false });
      const grouped = url.searchParams.getAll("group_by[]").includes("model");
      const rows = grouped ? Object.entries(state.byModel) : [["all", totals()]];
      return json(200, { data: [{ results: rows.map(([model, t]) => ({ model: grouped ? model : null, ...usageOf(t) })) }], has_more: false });
    }
    if (p === "/v1/organizations/cost_report") {
      const k = costKinds();
      return json(200, { data: [{ results: KINDS.map((x) => ({ amount: String((100 * (k[x] || 0)).toFixed(6)), currency: "USD", cost_type: "tokens", token_type: tt[x] })) }], has_more: false });
    }
    // balances
    if (p === "/v1/platform/balance") state.balanceAuth.push(req.headers["api-key"] ? "api-key" : req.headers.authorization ? "bearer" : "none");
    if (balanceBody && (p === "/user/balance" || p === "/v1/users/me/balance" || p === "/v1/accounts" || p === "/v1/platform/balance")) return json(200, balanceBody);
    // MiMo: the fields of https://mimo.mi.com/static/docs/api/asset/balance-get.md (no sample response there)
    if (p === "/v1/platform/balance") {
      const s = state.balance.toFixed(2);
      return json(200, { object: "balance", is_available: state.balance > 0, balance_infos: [{ currency: "USD", cash_balance: s, gift_balance: "0.00", frozen_balance: "0.00", credit_limit: "0.00", credit_available: "0.00", total_available: s }] });
    }
    if (p === "/user/balance") return json(200, { is_available: true, balance_infos: [{ currency: "USD", total_balance: state.balance.toFixed(2), granted_balance: "0.00", topped_up_balance: state.balance.toFixed(2) }] });
    if (p === "/v1/users/me/balance") return json(200, { code: 0, data: { available_balance: Number(state.balance.toFixed(5)), voucher_balance: 0, cash_balance: Number(state.balance.toFixed(5)) }, scode: "0x0", status: true });
    if (p === "/v1/accounts") return json(200, { object: "account", type: "prepaid", balance: Number(state.balance.toFixed(2)), total_cash_balance: Number(state.balance.toFixed(2)), total_voucher_balance: 0 });
    json(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, state, close: () => new Promise((r) => server.close(r)) };
}
