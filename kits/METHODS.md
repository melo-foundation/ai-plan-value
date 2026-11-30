# Measurement methods

Checked 2026-11-29. "Unverified" means no official source was found.

Kit approach:

- **automatic:** the kit reads the meter and per-request tokens itself.
- **semi-manual:** you type the meter before and after the run. The kit reads the tokens.
- **not needed:** the plan is sold in $ or credits at API prices.
- **blocked:** no meter.

| Plan family | Meter | Machine-readable | Unit | Resolution | Windows | Tokens per request locally | Kit approach | Sources |
|---|---|---|---|---|---|---|---|---|
| ChatGPT Plus, Pro 10x / 20x / 500 (Codex CLI) | `/status`; `~/.codex/sessions/**/rollout-*.jsonl` (`rate_limits`); web usage page | yes, JSONL (format has no spec) | % | float (`used_percent: f64`) | 5h (300 min) and weekly (10080 min); Pro: weekly only | yes: input, cached input, output, reasoning (cumulative per session) | automatic (kit: [Codex](codex/README.md), Plus and Pro; `--plan` names the Pro tier: `plan_type` is `pro`, `prolite` or `promax`, tier mapping unverified) | [protocol.rs](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs), [Codex pricing](https://learn.chatgpt.com/docs/pricing.md) |
| Claude Pro, Max, Ultra, Team (Claude Code) | `/usage`; status line JSON `rate_limits.five_hour` / `seven_day` | yes, JSON on the status line's stdin | % | decimal (`23.5` in the docs) | 5h, 7d | yes: `usage` in `~/.claude/projects/*/*.jsonl` | automatic (kit: [Claude Code](claude-code/README.md)); `rate_limits` on Team unverified | [statusline](https://code.claude.com/docs/en/statusline), [issue 45133](https://github.com/anthropics/claude-code/issues/45133) |
| Google AI Pro, Ultra 5x / 20x (Antigravity CLI; Gemini CLI stopped serving these plans on 2026-06-18) | `/usage` in `agy`; `agy -p "/usage" --output-format json`; status line JSON `quota` (interactive only); local language server `RetrieveUserQuotaSummary` (undocumented) | yes: `/usage` JSON `command.data.groups[].buckets[]` (`gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h`: `remaining_fraction`, `reset_time`; fields undocumented) | fraction of each pool's limit (Gemini Models; Claude and GPT models), drawn by API price | float | 5h and weekly per pool | yes: `usage` per step in `--output-format stream-json` (`input_tokens`, `cache_read_tokens`, `output_tokens`, `thinking_tokens`) | automatic (kit: [harness](harness/README.md), `--harness antigravity`); flat meter while $ accumulates → manual ([issue 387](https://github.com/google-antigravity/antigravity-cli/issues/387)) | [headless](https://antigravity.google/docs/cli/headless/), [plans](https://antigravity.google/docs/plans/), [status line](https://antigravity.google/docs/cli/statusline), [CHANGELOG](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md), [transition post](https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/), [codeburn 1613](https://github.com/getagentseal/codeburn/issues/1613) |
| Gemini API key or Code Assist Standard / Enterprise (Gemini CLI) | `/stats model` | screen text only; internal `retrieveUserQuota` returns `remainingFraction` per model (undocumented) | requests | fraction (internal); screen unverified | daily, per minute | yes: `--telemetry-target=local --telemetry-outfile` | semi-manual; automatic through the undocumented quota call (`--harness gemini`) | [quota and pricing](https://www.geminicli.com/docs/resources/quota-and-pricing.md), [commands](https://geminicli.com/docs/reference/commands), [Code Assist quotas](https://developers.google.com/gemini-code-assist/resources/quotas), [types.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/types.ts) |
| GitHub Copilot | github.com/settings/billing; IDE status icon; REST billing usage (org and enterprise; per user unverified) | org and enterprise only | AI credits ($0.01); premium requests on annual legacy plans | per request (legacy) | monthly, 00:00 UTC on the 1st | unverified | not needed (credits); semi-manual (legacy premium requests) | [usage-based billing](https://docs.github.com/en/copilot/concepts/billing/usage-based-billing-for-individuals), [premium requests](https://docs.github.com/en/copilot/reference/copilot-billing/request-based-billing-legacy/monitor-premium-requests), [REST billing](https://docs.github.com/en/rest/billing/usage) |
| Cursor | cursor.com/dashboard spending page; Admin API `filtered-usage-events` (teams only) | teams only | $ of included API usage, plus an unstated bonus | per request | monthly | dashboard and Admin API per event; local unverified | semi-manual (the bonus above the included $ is the unknown) | [pricing](https://cursor.com/docs/account/pricing), [usage limits](https://cursor.com/help/models-and-usage/usage-limits), [Admin API](https://cursor.com/docs/account/teams/admin-api) |
| Devin | web usage page; consumption API (enterprise / org keys) | org and enterprise only; individual plans unverified | ACU | per session per day (API v3) | billing cycle | no | semi-manual; ACU $ price per plan unverified | [v3 consumption](https://docs.devin.ai/api-reference/v3/consumption/consumption-daily.md), [v2 consumption](https://docs.devin.ai/api-reference/v2/consumption/daily-consumption.md) |
| Factory Droid | `/limits`; `/cost` (session tokens); Settings > Usage | unverified | Standard Credits × model multiplier | unverified | rolling 5h, 7d, 30d | `/cost` screen text per session | semi-manual | [pricing](https://docs.factory.com/pricing/individuals.md), [token efficiency](https://docs.factory.ai/guides/power-user/token-efficiency) |
| Command Code | Studio billing page | unverified | $ credits at model API rates | unverified | billing cycle | unverified | not needed | [pricing and limits](https://commandcode.ai/docs/resources/pricing-limits), [pricing](https://commandcode.ai/pricing) |
| Kilo Pass | app.kilo.ai/usage; Analytics API (org admins) | org only | $ credits at provider prices + bonus | per request | monthly | dashboard | not needed | [usage and billing](https://kilo.ai/docs/gateway/usage-and-billing), [Kilo Pass](https://kilo.ai/pricing/kilo-pass) |
| Kimi Code, Kimi plans | `/usage` in Kimi Code; Console; Settings > Subscription > My Quota; `GET api.kimi.com/coding/v1/usages` with the API key (undocumented) | only through the undocumented route | % (monthly total); requests (legacy `usages` counts) | unverified | rolling 5h; weekly on legacy plans; monthly pool | yes: `usage` in API responses | semi-manual (kit: [API plans](api-plan/README.md)) | [membership](https://www.kimi.com/code/docs/en/kimi-code/membership.html), [benefits](https://www.kimi.com/en/help/kimi-code/benefits), [CodexBar notes](https://github.com/steipete/CodexBar/blob/main/docs/kimi.md) |
| GLM Coding (Z.ai) | `GET api.z.ai/api/monitor/usage/quota/limit` (also `open.bigmodel.cn`); `/glm-plan-usage:usage-query`; web usage page | yes, JSON (endpoint not in the API docs) | % (`TOKENS_LIMIT.percentage`); docs count prompts | unverified | 5h; weekly per the policy page; monthly for MCP tools | yes: `usage` in API responses | automatic (kit: [API plans](api-plan/README.md)); window length from `unit` + `number` (1 day, 3 hour, 5 minute, 6 week) | [usage query plugin](https://docs.z.ai/devpack/extension/usage-query-plugin.md), [query-usage.mjs](https://github.com/zai-org/zai-coding-plugins), [usage policy](https://docs.z.ai/devpack/usage-policy) |
| MiniMax M Plan, Token Plan | `GET www.minimax.io/v1/token_plan/remains`; `mmx quota`; console | yes; response fields undocumented (`model_remains[]`: `current_interval_total_count`, `current_interval_usage_count` = remaining, weekly twins) | count (per window) or % | 1 count | 5h, weekly | yes: `usage` in API responses | automatic (kit: [API plans](api-plan/README.md)) | [Token Plan FAQ](https://platform.minimax.io/docs/token-plan/faq.md), [Coding Plan FAQ](https://platform.minimax.io/docs/coding-plan/faq), [CodexBar MiniMaxModelRemains.swift](https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Providers/MiniMax/MiniMaxModelRemains.swift) |
| MiMo Token Plan | Subscription Management page; alerts at 50 / 90 / 100%; `GET token-plan-{cn\|sgp}.xiaomimimo.com/v1/platform/token_plan` with the `tp-` key | yes, JSON (`quota.total_credits`, `used_credits`, `period.end_at`) | credits, per-model rate per token | 1 credit | monthly | yes: `usage` in API responses (unverified) | automatic (kit: [API plans](api-plan/README.md)) | [credits API](https://mimo.mi.com/docs/en-US/api/asset/credits-get), [subscription](https://platform.xiaomimimo.com/docs/en-US/tokenplan/subscription), [FAQ](https://mimo.mi.com/docs/en-US/quick-start/faq/token-plan) |
| SuperGrok, X Plus / Ultra (Grok, Grok Build) | Settings > Usage (web, app); `cli-chat-proxy.grok.com/v1/billing` (undocumented) | only through undocumented routes | % (`creditUsagePercent`) | unverified | weekly, one pool across Grok, Grok Build, Cursor | unverified | semi-manual; automatic through the undocumented route | [FAQ](https://docs.x.ai/grok/faq), [X subscription limits](https://docs.x.ai/x-subscription/usage-limits.md), [CodexBar notes](https://github.com/steipete/CodexBar/blob/main/docs/grok.md) |
| Ollama Cloud | `GET ollama.com/api/balance`; `GET ollama.com/api/usage?range=24h\|7d\|30d` | yes, JSON | $ (new plans); % `remaining_percent` (legacy plans) | unverified | monthly (new); session and weekly (legacy) | yes: usage API and API responses | automatic (kit: [API plans](api-plan/README.md)): legacy %, and $ plans for API $ per credit $ | [balance](https://docs.ollama.com/api/balance.md), [cloud usage](https://docs.ollama.com/api/cloud-usage.md), [pricing post](https://ollama.com/blog/transparent-pricing) |
| Mistral Vibe | console Code > CLI > View organization usage; Admin API usage metrics (Pro scope unverified) | unverified for Pro | % of a monthly budget | unverified | monthly | yes: `usage` in API responses | semi-manual | [help article](https://help.mistral.ai/en/articles/698531), [usage limits](https://docs.mistral.ai/admin/billing-usage/usage-limits), [usage metrics](https://docs.mistral.ai/admin/admin-api/usage-metrics) |
| DeepRelay | `deeprelay billing subscription -o json`; `deeprelay usage` | yes, JSON | weighted tokens (input, output × model factor) | per token (unverified) | monthly, weekly | yes: OpenAI-compatible `usage` | automatic (kit: [API plans](api-plan/README.md)); monthly output and weekly quota field names unverified | [billing subscription](https://deeprelay.ai/docs/cli/deeprelay_billing_subscription), [pricing](https://deeprelay.ai/pricing) |
| OpenCode Go, Go Plus, Go Teams | console Go page; `GET opencode.ai/inference/go/v1/usage` with the Go key | yes, JSON (`usage.rolling` / `weekly` / `monthly`: `percent`, `resetsAt`, `status`) | % of a per-model $ limit (monthly; 5h 20%, weekly 50%), counted at Go's own token prices | 1% | 5h, weekly (Monday 00:00 UTC), monthly | yes: `usage` in API responses | automatic (kit: [API plans](api-plan/README.md)): list-price $ per stated $ | [OpenCode Go](https://opencode.ai/docs/go/), [harnesses](https://opencode.ai/docs/console/harnesses/) |
| OpenDesign Go, Go Plus, Pro, Max (not on the site yet) | open-design.ai/cloud/dashboard; `…/billing/coding-plan-usage` on `amr-api.open-design.ai` (undocumented; browser session or `vela_ctrl_` key, not the API key) | not with the API key | % of a $ allowance × model multiplier | unverified | 5h and 7d (Go); 7d (Plus, Pro, Max) | yes: `usage` in API responses | semi-manual (kit: [API plans](api-plan/README.md)): list-price $ per stated $ | [Go](https://go.open-design.ai/), [model credits](https://open-design.ai/model-credits/), [CodexBar notes](https://github.com/steipete/CodexBar/blob/main/docs/opendesign.md), [real-api-pricing PR 257](https://github.com/Fei2411/real-api-pricing/pull/257) |
| 阿里云百炼 / Qwen Token Plan | `bl usage token-plan --output json`; console | yes, JSON (documented field `hasQuotaData` only; console API fields `per5HourPercentage`, `per1WeekPercentage`, `per1MonthPercentage` as used ratios) | credits; % in the CLI | unverified | 5h, 7d, monthly | yes: `token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` with an `sk-sp-` key | automatic (kit: [API plans](api-plan/README.md)); "Qwen Token Plan" = 百炼 Token Plan unverified | [usage quota CLI](https://help.aliyun.com/zh/model-studio/cli/usage-quota), [Token Plan FAQ](https://help.aliyun.com/zh/model-studio/token-plan-personal-faq), [CodexBar OneConsoleTokenPlanSnapshot.swift](https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Providers/Shared/AliyunOneConsole/OneConsoleTokenPlanSnapshot.swift) |
| Step Plan (StepFun) | console; internal `QueryStepPlanRateLimit` (cookie login, undocumented) | only through undocumented routes | fraction left; credits (`plan_family` 2) | float (undocumented) | monthly credits (overview page: no time windows); 5h, weekly on rate-window plans | yes: `usage` in API responses (unverified) | semi-manual (kit: [API plans](api-plan/README.md)) | [Step Plan](https://platform.stepfun.ai/docs/en/step-plan/overview), [CodexBar notes](https://github.com/steipete/CodexBar/blob/main/docs/stepfun.md) |
| Tencent Token Plan | console Token Plan page | no API found | tokens per month (Lite 35M) | unverified | monthly; 5h unverified | unverified | not needed where the token allowance is published; otherwise semi-manual | [Token Plan](https://cloud.tencent.com/act/pro/tokenplan) |
| Muse Code (Meta) | `muse usage` (unverified; no official doc found) | unverified | prompts per 5h (official plan text) | unverified | 5h | unverified | semi-manual until `muse usage` output is seen | [Muse Code](https://dev.meta.ai/products/muse-code/), [real-api-pricing issue 99](https://github.com/Fei2411/real-api-pricing/issues/99) |

## Token weights

Meter weight of each token type ÷ its API price, from arms that each isolate one type, fitted jointly with one scale.

| Kit | Budget per arm | Set | Pooling |
|---|---|---|---|
| Codex | +8% of the 5-hour limit, cap only; +3% weekly without a 5-hour limit (Pro) | 4 arms; Plus ≈ +5.7% of the weekly limit | `weights` on several sets' runs, or `weights --pool <files>` |
| API plans | +8% of the 5-hour or session window, or 0.625% of a month of the plan's allowance (2.5 pp of a weekly window), whichever comes first; cap only | 4 arms (5 with `write`); at most 2.5% of a month | same |
| Claude Code | `--points N` anchored points per arm, or the run cap split over the arms | one session | the fitter's cell over 3+ sessions from 2+ accounts |

Codex and API plans: sets are pooled on ln weight with a between-set variance pooled over the weights, 95% interval t(weights × (sets − 1)), never narrower than the fits' own. One set is published as provisional, widened by an assumed 3% arm-level spread (√2 × 3% on a weight) and flagged `single_set`. `precision … reached` needs 2+ sets.

| Kit | Token types | Windows | Command |
|---|---|---|---|
| [Claude Code](../docs/QUOTA-WEIGHTS.md) | input, output, cache read, 5m write, 1h write | 5h, 7d | `scripts/fit-quota-weights.mjs` |
| [Codex](codex/README.md#token-weights) | uncached input, cached input, visible output, reasoning | 5h, weekly | `run --arm cache\|input\|output\|reasoning`, then `weights` |
| [API plans](api-plan/README.md#token-weights) | uncached input, cached input, cache write (Anthropic API), visible output, reasoning (OpenAI-style API) | every window the meter reports | `run --arm cache\|input\|output\|reasoning\|write`, then `weights`; automatic meters only |
| [Harness](harness/README.md) | none | none | none |

## Tool settings

Agentic arms run the tool with its default tool list and system prompt; only sandbox, approval and update flags are set.

- Token-weight arms may change the context: each arm isolates one token kind and the fit reads per-call cache counts.
- Audited 2026-11-30 against each adapter's sources (file headers). "Unverified": no source checked.
- Task folders are outside git (Codex controlled test, arm h: no effect on caching).

| Kit | Setting | Arms | Tool list, system prompt, context | Purpose | Verdict |
|---|---|---|---|---|---|
| Codex | `-c web_search="disabled"` | `api-check` only (runs: none since kit 1.5.0) | removes the web search tool, about 2,600 tokens | zero-cached calls for the billing check | keep, `api-check` only |
| Codex | `--ignore-user-config` | all | none (controlled test, arm f) | user config | keep |
| Codex | `--ignore-rules` | all | none (arm e) | user rules | keep |
| Codex | `-s workspace-write`, `sandbox_workspace_write.network_access=false` | all | sandbox lines of the system prompt | sandbox | keep |
| Codex | `sandbox_workspace_write.exclude_slash_tmp`, `exclude_tmpdir_env_var` | all | one writable-roots line (arm g: no effect) | sandbox | keep |
| Codex | `--skip-git-repo-check` | all | none (arm h) | non-git folder | keep |
| Codex | `-c model_reasoning_effort` | all | none | effort | keep |
| Codex | `resume`: `sandbox_mode="read-only"` | `cache` | sandbox lines | sandbox | keep |
| Claude Code | `--tools ""` | sdk weight arms | no tools: another prefix | token-weight arm | keep |
| Claude Code | `--strict-mcp-config` | sdk and TUI weight arms | user MCP servers off; a default install has none | token-weight arm | keep |
| Claude Code | `--safe-mode` | sdk and TUI weight arms | CLAUDE.md, skills, plugins, hooks, MCP servers, output styles off; built-in tools unchanged | token-weight arm | keep |
| Claude Code | `DISABLE_PROMPT_CACHING=1` | `input`, `output` | none; caching off | token-weight arm | keep |
| Claude Code | `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`, `FORCE_PROMPT_CACHING_5M=1` | `write1h`, `write5m` | none | token-weight arm | keep |
| Claude Code | `--settings` (status line only) | TUI arms, `record-holdout` | none | meter | keep |
| Claude Code | `DISABLE_AUTOUPDATER=1` | `start` | none | update | keep |
| Claude Code | `record-holdout`: `--model` and `--settings` only | holdout (your own work) | default | meter | keep |
| Antigravity | `--mode accept-edits` | A, B | approval level; prompt change unverified | approval | keep |
| Antigravity | `--sandbox`; `--settings` `toolPermission: proceed-in-sandbox`, `enableTerminalSandbox`, `allowNonWorkspaceAccess: false` | A, B | tools unchanged (unverified) | sandbox, approval | keep |
| Antigravity | `--output-format stream-json`, `--model`, `--effort` | A, B | none | per-call usage, model, effort | keep |
| Gemini CLI | `--approval-mode yolo` | A, B | tool list unchanged; headless drops `ask_user` in every mode | approval | keep |
| Gemini CLI | `--sandbox`, `GEMINI_SANDBOX` | A, B | sandbox section of the system prompt (unverified) | sandbox | keep |
| Gemini CLI | `--skip-trust` | A, B | none; an untrusted folder forces approval mode `default` | approval | keep |
| Gemini CLI | `GEMINI_TELEMETRY_*`, `--output-format json`, `-m` | A, B | none | per-call usage, model | keep |
| Qwen Code | `--approval-mode yolo` | A, B | tool list unchanged (Gemini CLI fork; unverified) | approval | keep |
| Qwen Code | `--sandbox`, `QWEN_SANDBOX` | A, B | sandbox section of the system prompt (unverified) | sandbox | keep |
| Qwen Code | `QWEN_TELEMETRY_*`, `--output-format json`, `-m` | A, B | none | per-call usage, model | keep |
| Grok Build | `--sandbox strict` | A, B | tools unchanged (unverified) | sandbox | keep |
| Grok Build | `--permission-mode bypassPermissions` | A, B | tools unchanged (unverified) | approval | keep |
| Grok Build | `--no-auto-update` | A, B | none | update | keep |
| Grok Build | `--cwd`, `-m`, `--reasoning-effort`, `--output-format json` | A, B | none | folder, model, effort, usage | keep |
| Factory Droid | `--auto medium` | A, B | approval level; tools unchanged (unverified) | approval | keep |
| Factory Droid | `--settings` `sandbox: { enabled, mode: "whole-process" }` | A, B | none | sandbox | keep |
| Factory Droid | `--settings` `hooksDisabled: true` | A, B | user hooks off; a default install has none | safety | keep |
| Factory Droid | `--cwd`, `-m`, `-r`, `-o json` | A, B | none | folder, model, effort, usage | keep |
| Kimi Code | `-p`, `--output-format stream-json`, `-m` | A, B | none; `-p` runs at `auto` permission; Kimi Code has no sandbox | headless, model | keep |
| Mistral Vibe | `--approval-policy accept-edits` | A, B | tool list unchanged; bash calls denied in `-p` | approval | keep |
| Mistral Vibe | `--workdir`, `--output-dir`, `--model`, `--thinking` | A, B | none | folder, usage, model, effort | keep |
| Muse Code | `--disable-approval` | A, B | none; the sandbox stays on | approval | keep |
| Muse Code | `--trust-workspace` | A, B | unverified | trust | keep |
| Muse Code | `--contributor-mode on\|off` | A, B | unverified | plan input (`--contributor`) | keep |
| Muse Code | `--json`, `--model`, `--reasoning-effort` | A, B | none | usage, model, effort | keep |
| Cursor CLI | `--force` | A, B | none (unverified) | approval | keep |
| Cursor CLI | `--sandbox enabled` | A, B | unverified | sandbox | keep |
| Cursor CLI | `--trust`, `--workspace` | A, B | none | trust, folder | keep |
| Cursor CLI | `--output-format json`, `--model` | A, B | none | usage, model | keep |
| Devin | starter files inlined in the prompt | A, B | prompt only | cloud session | keep |
| API plans | system and user message, no `tools` field | all | no tools: an API workload, no harness | workload | keep |
| API plans | OpenCode Go `x-opencode-session`, `user-agent` headers | all | none | required by OpenCode Go | keep |

Dropped: `web_search="disabled"` on Codex runs (kit 1.5.0). No other setting.

### Cache health

| Value | Rule |
|---|---|
| follow-up call | a call after its turn's first resending 1024+ tokens |
| zero-cached | a follow-up call with no cached tokens |
| miss ÷ resent | (miss + re-write tokens) ÷ resent tokens (`kits/lib/misses/core.mjs`) |
| `cache_loss` | warning, verdict `check`: zero-cached > 2% of follow-up calls, with 30+ follow-up calls |
| recorded | `cacheHealth` in the run manifest and the result |

| Kit | Per-call cache counts |
|---|---|
| Codex | rollouts |
| Harness: Gemini CLI, Qwen Code | telemetry file |
| Harness: Kimi Code | `wire.jsonl`, one thread per agent |
| Harness: Antigravity | `stream-json` step usage, when it adds up to the task total |
| Harness: Muse Code | `model_completed` events, when the stream has them (field names unverified) |
| Harness: Grok Build, Factory Droid, Mistral Vibe, Cursor CLI, per-task fallbacks | not available: per-task totals |
| Harness: Devin | not available: ACUs only |
| API plans | none: one request per call, no turns |
| Claude Code | none: token-weight arms only |
