/**
 * Billing check vendors: for every vendor whose models the site prices, the API, the key, the
 * billing method and its endpoint, and the vendor's own billing rules (checked on the vendor's
 * official docs 2026-11-30; "unverified" where no official page states it).
 *
 * method: a usage API (admin key, per kind) · b per-response billed $ · c balance before and
 * after (total) · d console reading typed before and after (total). methods: the ones a user may
 * pick with --method; the first is the default.
 *
 * Skipped on purpose (see docs/RELIABILITY.md "Billing assumptions"):
 *   Kimi Admin API (a): data ready T+1 07:00 CST only; the balance (c) is used instead.
 *   Mistral Admin API (a): beta, Enterprise only, cached and output field names unverified.
 *   xAI Management API (a, c): needs a management key and team id; the per-response cost (b) is exact.
 *   Alibaba BSS QueryAccountBalance (c): needs a RAM AccessKey and request signing, not a DashScope key.
 *   Gemini API: no usage, cost or balance API (AI Studio Spend page only).
 *   OpenRouter: a reseller, not a vendor the site prices; its usage.cost (b) would test its prices.
 */

import * as M from "./methods.mjs";

const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const bearer = (key) => ({ Authorization: `Bearer ${key}` });
/** The vendor's models list (GET, free) relative to the API base: printed as the closest ids when a model is rejected. */
const modelsAt = (p, headers = bearer, url = null) => ({ path: p, headers, ...(url ? { url } : {}) });

export const VENDORS = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    pricingProvider: "anthropic",
    style: "anthropic",
    tools: ["claude-code", "api"],
    defaultModel: { api: "claude-sonnet-5-5", "claude-code": "claude-sonnet-5-5" },
    keyEnv: "ANTHROPIC_API_KEY",
    base: { default: "https://api.anthropic.com" },
    method: "a",
    methods: ["a", "d"],
    adminKeyEnv: "ANTHROPIC_ADMIN_KEY",
    adminKeyUrl: "platform.claude.com/settings/admin-keys",
    adminWhat: "the Admin API usage report",
    adminHint: "admin keys need an organization account, not an individual or Team account",
    // errors https://platform.claude.com/docs/en/api/errors · models https://platform.claude.com/docs/en/api/models/list (limit max 1000)
    // usage and cost https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api (beta), with the
    // legacy https://platform.claude.com/docs/en/manage-claude/usage-cost-api as fallback (methods.mjs anthropicUsage)
    models: modelsAt("/v1/models?limit=1000", (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" })),
    usage: { base: "https://api.anthropic.com", read: (o) => M.anthropicUsage(o) },
    waitMin: 15,
    delay: "analytics: typically within 4 hours, up to 24 hours; legacy usage report: typically within 5 minutes; costs: whole UTC days",
    console: "https://platform.claude.com/cost",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
    rules: "cache read 0.1× input (0.05× Opus 5.5 and Sonnet 5.5, 0.025× Fable 5.1 and 5.2); cache write 1.25× input (5 m) and 2× (1 h); thinking billed as output (unverified on the price page)",
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    pricingProvider: "openai",
    style: "openai",
    maxTokensField: "max_completion_tokens",
    tools: ["api"],
    defaultModel: { api: "gpt-6.2-sol" },
    keyEnv: "OPENAI_API_KEY",
    base: { default: "https://api.openai.com/v1" },
    method: "a",
    methods: ["a", "d"],
    adminKeyEnv: "OPENAI_ADMIN_KEY",
    adminKeyUrl: "platform.openai.com/settings/organization/admin-keys",
    adminWhat: "the organization usage API",
    adminHint: "admin keys are for organization owners",
    // errors https://developers.openai.com/api/docs/guides/error-codes · models https://developers.openai.com/api/reference/resources/models/methods/list
    // usage https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions
    // costs https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs
    // cache writes https://developers.openai.com/api/docs/guides/prompt-caching: GPT-5.6 and later 1.25× input (30 m) and
    // 2.5× (12 h); earlier models no write charge (the input rate)
    writePrices: (model, p) => {
      const m = String(model).match(/^gpt-(\d+)(?:\.(\d+))?/i);
      const v = m ? Number(m[1]) + Number(m[2] || 0) / 10 : 0;
      return v >= 5.6 ? { ...p, write5m: 1.25 * p.input, write1h: 2.5 * p.input } : { ...p, write5m: p.input, write1h: p.input };
    },
    models: modelsAt("/models"),
    usage: { base: "https://api.openai.com/v1", read: (o) => M.openaiUsage(o) },
    waitMin: 15,
    delay: "usage: freshness undocumented; costs: whole UTC days, sometimes days late",
    console: "https://platform.openai.com/usage",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://developers.openai.com/api/docs/pricing",
    rules: "cache read 0.1× input (0.05× GPT-6.2 Astra / Sol, GPT-6.1 Sol / Terra); cache write 1.25× (30 m) and 2.5× (12 h) on GPT-5.6 and later, in place of the input rate; reasoning billed as output",
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "deepseek-v4-pro-0813" },
    keyEnv: "DEEPSEEK_API_KEY",
    base: { default: "https://api.deepseek.com" },
    // errors https://api-docs.deepseek.com/quick_start/error_codes · models https://api-docs.deepseek.com/api/list-models
    // balance https://api-docs.deepseek.com/api/get-user-balance
    models: modelsAt("/models"),
    method: "c",
    methods: ["c", "d"],
    balance: {
      url: "https://api.deepseek.com/user/balance",
      headers: bearer,
      // balance_infos[] { currency CNY | USD, total_balance (string, 2 decimals) }: the first listed
      parse: (j) => {
        const b = (j?.balance_infos || [])[0];
        return b ? { amount: num(b.total_balance), currency: b.currency } : null;
      },
      precision: 0.01,
    },
    waitMin: 10,
    delay: "balance update delay undocumented",
    console: "https://platform.deepseek.com/usage",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://api-docs.deepseek.com/quick_start/pricing",
    rules: "cache on by default, prompt_tokens = prompt_cache_hit_tokens + prompt_cache_miss_tokens; no write fee; peak hours (01:00–04:00 and 06:00–10:00 UTC weekdays) at 2× the off-peak rate",
  },
  moonshot: {
    id: "moonshot",
    name: "Moonshot (Kimi API)",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "kimi-k3" },
    keyEnv: "MOONSHOT_API_KEY",
    base: { default: "https://api.moonshot.ai/v1", cn: "https://api.moonshot.cn/v1" },
    // errors https://platform.kimi.ai/docs/api/errors.md · models https://platform.kimi.ai/docs/api/list-models.md
    // balance https://platform.kimi.ai/docs/api/balance.md
    models: modelsAt("/models"),
    method: "c",
    methods: ["c", "d"],
    balance: {
      url: "https://api.moonshot.ai/v1/users/me/balance",
      urls: { default: "https://api.moonshot.ai/v1/users/me/balance", cn: "https://api.moonshot.cn/v1/users/me/balance" },
      headers: bearer,
      // data.available_balance (number; .ai USD, .cn CNY)
      parse: (j) => (j?.data && num(j.data.available_balance) != null ? { amount: num(j.data.available_balance) } : null),
      currency: { default: "USD", cn: "CNY" },
      precision: 0.01,
    },
    waitMin: 10,
    delay: "balance update delay undocumented; Admin API bills T+1 07:00 CST",
    console: "https://platform.kimi.ai/console",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://platform.kimi.ai/docs/pricing/chat",
    rules: "cache hit 0.1× input; cache write 1.0× input (5 m) and 2× (1 h) when prompt_cache_options.ttl asks for it (the price page also says no write charge); thinking as output unverified",
  },
  stepfun: {
    id: "stepfun",
    name: "StepFun",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "step-5-preview" },
    keyEnv: "STEPFUN_API_KEY",
    base: { default: "https://api.stepfun.ai/v1", cn: "https://api.stepfun.com/v1" },
    // errors https://platform.stepfun.ai/docs/en/api-reference/error-codes.md · models https://platform.stepfun.ai/docs/en/api-reference/models/list.md
    // balance https://platform.stepfun.ai/docs/en/api-reference/accounts/get
    models: modelsAt("/models"),
    method: "c",
    methods: ["c", "d"],
    balance: {
      url: "https://api.stepfun.ai/v1/accounts",
      urls: { default: "https://api.stepfun.ai/v1/accounts", cn: "https://api.stepfun.com/v1/accounts" },
      headers: bearer,
      // { object: "account", type, balance, total_cash_balance, total_voucher_balance }
      parse: (j) => (num(j?.balance) != null ? { amount: num(j.balance) } : null),
      currency: { default: "USD", cn: "CNY" },
      precision: 0.01,
    },
    waitMin: 10,
    delay: "balance update delay undocumented",
    console: "https://platform.stepfun.ai",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://platform.stepfun.ai/docs/en/pricing/details",
    rules: "cache hit at the listed hit rate (0.1× on step-5-preview); the miss rate includes the cache write; output includes reasoning",
  },
  xai: {
    id: "xai",
    name: "xAI",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "grok-4.7" },
    keyEnv: "XAI_API_KEY",
    base: { default: "https://api.x.ai/v1" },
    // errors https://docs.x.ai/docs/key-information/debugging · models https://docs.x.ai/developers/rest-api-reference/inference/models
    // cost https://docs.x.ai/developers/cost-tracking
    models: modelsAt("/models"),
    method: "b",
    methods: ["b", "d"],
    // usage.cost_in_usd_ticks: the amount billed for the request, 1 USD = 1e10 ticks
    responseCost: (body) => (num(body?.usage?.cost_in_usd_ticks) != null ? num(body.usage.cost_in_usd_ticks) / 1e10 : null),
    waitMin: 0,
    delay: "per response: none",
    console: "https://console.x.ai",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://docs.x.ai/developers/pricing",
    rules: "cached prompt tokens at the cached rate (grok-4.7 $0.50 vs $2.00); no write fee; reasoning at the completion rate; past the long-context threshold every token of the request at the long-context rate",
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini API",
    style: "openai",
    tools: ["gemini"],
    defaultModel: { gemini: "gemini-4-carbon" },
    keyEnv: "GEMINI_API_KEY",
    base: { default: "https://generativelanguage.googleapis.com/v1beta" },
    // errors https://aistudio.google.com/docs/api-errors.md?generate-content=true · models https://aistudio.google.com/api-reference/models/list-models
    // (pageSize default 50, max 1000; the page's example passes ?key=, the header keeps the key out of the URL)
    models: modelsAt("/models?pageSize=1000", (key) => ({ "x-goog-api-key": key })),
    method: "d",
    methods: ["d"],
    waitMin: 0,
    delay: "AI Studio Spend: about 10 minutes, up to 24 hours",
    console: "https://aistudio.google.com/spend",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://aistudio.google.com/docs/pricing",
    rules: "thinking billed as output; implicit caching (Gemini 4: implicit only, cached about 0.05× input, minimum 4,096 tokens); no write fee for implicit caching (unverified)",
  },
  qwen: {
    id: "qwen",
    name: "Alibaba Model Studio (Qwen)",
    style: "openai",
    tools: ["qwen", "api"],
    defaultModel: { api: "qwen4-max", qwen: "qwen4-max" },
    keyEnv: "DASHSCOPE_API_KEY",
    toolKeyEnv: { qwen: "DASHSCOPE_API_KEY" },
    // workspace hosts: https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1 (cn-beijing in China): --base-url
    base: { default: null },
    needsBaseUrl: "https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    // errors https://www.alibabacloud.com/help/en/model-studio/error-code · models https://www.alibabacloud.com/help/en/model-studio/list-models
    // GET <host>/api/v1/models → output.models[].model (no /compatible-mode/v1/models documented)
    models: modelsAt("/models", bearer, (b) => (/\/compatible-mode\/v1\/?$/.test(b) ? b.replace(/\/compatible-mode\/v1\/?$/, "/api/v1/models") : null)),
    method: "d",
    methods: ["d"],
    waitMin: 0,
    delay: "bills every minute, shown in 2–10 minutes",
    console: "https://modelstudio.console.alibabacloud.com/ap-southeast-1/costing-balance/overview",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://www.alibabacloud.com/help/en/model-studio/models",
    rules: "implicit cache hit 0.2× input (some models differ); explicit cache write 1.25×, explicit hit 0.1×, 5-minute TTL; thinking as output unverified",
  },
  glm: {
    id: "glm",
    name: "Z.ai (GLM)",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "glm-5.3" },
    keyEnv: "ZAI_API_KEY",
    base: { default: "https://api.z.ai/api/paas/v4", cn: "https://open.bigmodel.cn/api/paas/v4" },
    // errors https://docs.z.ai/api-reference/api-code, https://docs.bigmodel.cn/cn/faq/api-code; no models list documented
    method: "d",
    methods: ["d"],
    waitMin: 0,
    delay: "undocumented",
    console: "https://z.ai/manage-apikey/billing",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://docs.z.ai/guides/overview/pricing",
    rules: "implicit caching; GLM-5.3 cached $0.26 vs input $1.40 (the guide's \"usually 50%\" disagrees); no write fee stated; thinking as output unverified",
  },
  minimax: {
    id: "minimax",
    name: "MiniMax",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "MiniMax-M3" },
    keyEnv: "MINIMAX_API_KEY",
    base: { default: "https://api.minimax.io/v1", cn: "https://api.minimaxi.com/v1" },
    // errors https://platform.minimax.io/docs/api-reference/errorcode · models https://platform.minimax.io/docs/api-reference/models/openai/list-models.md
    models: modelsAt("/models"),
    method: "d",
    methods: ["d"],
    waitMin: 0,
    delay: "undocumented",
    console: "https://platform.minimax.io/user-center/",
    manual: { what: "balance", currency: "USD" },
    priceUrl: "https://platform.minimax.io/docs/pricing/overview",
    rules: "automatic caching; cache read 0.2× input on MiniMax-M3, 0.1× on M3.1-Flash; no write price listed; thinking as output unverified",
  },
  mimo: {
    id: "mimo",
    name: "Xiaomi MiMo",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "mimo-v2.6-pro" },
    keyEnv: "MIMO_API_KEY",
    base: { default: "https://api.xiaomimimo.com/v1" },
    authHeaders: (key) => ({ "api-key": key }),
    // errors https://mimo.mi.com/static/docs/api/guidance/error-codes.md · models https://mimo.mi.com/static/docs/api/model/list-models-get.md
    // (api-key or Authorization: Bearer)
    models: modelsAt("/models", (key) => ({ "api-key": key })),
    method: "c",
    methods: ["c", "d"],
    balance: {
      // GET https://api.xiaomimimo.com/v1/platform/balance (https://mimo.mi.com/static/docs/api/asset/balance-get.md, an sk- key):
      // { object: "balance", is_available, balance_infos: [{ currency, cash_balance, gift_balance, frozen_balance,
      // credit_limit, credit_available, total_available }] }, amounts strings with 2 decimals. The page gives no sample
      // response: parse defensively, and fall back to console readings (d) when total_available is missing.
      url: "https://api.xiaomimimo.com/v1/platform/balance",
      headers: (key) => ({ "api-key": key }),
      parse: (j) => {
        const infos = Array.isArray(j?.balance_infos) ? j.balance_infos : [];
        const b = infos.find((x) => x && num(x.total_available) != null);
        if (!b) return null;
        const cur = typeof b.currency === "string" && /^(usd|cny|rmb)$/i.test(b.currency) ? (/^usd$/i.test(b.currency) ? "USD" : "CNY") : null;
        return { amount: num(b.total_available), ...(cur ? { currency: cur } : {}) };
      },
      currency: { default: "USD" },
      precision: 0.01,
      fallback: "d",
    },
    waitMin: 10,
    delay: "\"billing may be delayed\" (the balance can go negative)",
    console: "https://platform.xiaomimimo.com/#/console/balance",
    manual: { what: "balance", currency: "USD" },
    priceUrl: "https://mimo.mi.com/docs/en-US/price/pay-as-you-go",
    rules: "cache hit about 0.01× input on mimo-v2.6-pro; cache write free for a limited time; domestic prices in RMB, overseas in USD",
  },
  mistral: {
    id: "mistral",
    name: "Mistral",
    style: "openai",
    tools: ["api"],
    defaultModel: { api: "mistral-medium-3.5" },
    keyEnv: "MISTRAL_API_KEY",
    base: { default: "https://api.mistral.ai/v1" },
    // errors https://docs.mistral.ai/resources/error-glossary · models https://docs.mistral.ai/api/endpoint/models
    models: modelsAt("/models"),
    method: "d",
    methods: ["d"],
    waitMin: 0,
    delay: "undocumented",
    console: "https://admin.mistral.ai",
    manual: { what: "spend", currency: "USD" },
    priceUrl: "https://mistral.ai/pricing",
    rules: "cached tokens 0.1× input, counted in multiples of 64; no write fee; Priority Tier 1.75×; reasoning as output unverified",
  },
};

export const vendorFor = (id) => VENDORS[String(id || "").toLowerCase()] || null;

/** Vendor ids whose default method is programmatic (a, b or c). */
export const PROGRAMMATIC = Object.values(VENDORS).filter((v) => v.method !== "d").map((v) => v.id);
