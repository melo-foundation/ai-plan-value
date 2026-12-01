# Reliability

Every row carries `σ`, the standard deviation of ln(real cost). The build writes it to `entry.rel`; the page recomputes it for the active cost metric, benchmark and Fable cap.

## Levels

| Level | Glyph | σ, published kind | σ, measured kind | 80% of values within | Score error | Shown by default |
|---|---|---|---|---|---|---|
| High | ● | ≤ 0.18 | ≤ 0.26 and no High gate | ×1.26 published / ×1.40 measured | ≤ 1.5 pts | yes |
| Medium | ◐ | ≤ 0.40 | ≤ 0.40 | ×1.67 | ≤ 3 pts | yes |
| Low | ○ | ≤ 0.70 | ≤ 0.70 | ×2.45 | ≤ 5 pts | no (faded when shown) |
| Speculative | ◌ | > 0.70 | > 0.70 | beyond ×2.45 | > 5 pts | no |

Row level = the worst of: the cost level from σ and the row's kind, the score level from the active benchmark's error, the upstream grade (Fei2411 / Priors `high`, `medium`, `low`), and the High gate. A row with an M4 or M5 step, or data predating a listed quota change, is Speculative.

Kind (`REL.chainKind`, `entry.rel.kind`):

| Kind | Chain | High cutoff (`LEVEL_SIGMA_HIGH`) |
|---|---|---|
| `published` | first step S1 or S2, no transfer step | 0.18 |
| `measured` | every other chain | 0.26 |

High gates (`REL.highGate`, `entry.rel.gate = "medium"`): a measured-kind row is at most Medium when its chain has any of:

| Gate | Step kinds |
|---|---|
| transfer (†) | P1, P2, X1, M1, M2, M3, M3far, M3proxy, M4, M5, token |
| single source (`SINGLE_SOURCE_KINDS`) | S4, S5, S6, S7, T, prelim, unresolved |
| data older than 45 days | T45, T90, or the latest date in `dataDate` more than 45 days before the build (`HIGH_MAX_AGE`) |

- `REL.levelFromSigma(σ)` without a kind uses 0.18; σ_S checks (a derived value never above its source) use it.
- Range mode shows a single cost when σ ≤ 0.18 and `$lo–hi` otherwise, whatever the level.

## Combination

```
σ² = σ_S² + σ_W² + σ_C² + σ_X²
σ_S² = Σ subsidy-chain steps (A, B)
σ_W  = token-mix term for the active cost metric
σ_C  = cost-metric step (C)
σ_X  = subsidy step for one cost metric only (sdkClient, T3 turn)
range = real cost × e^(±1.2816 σ)
```

- Independent steps add in quadrature.
- An agent estimate built on an effort estimate counts the effort step once.
- Two sources for one cell pool in log space with weights 1/σ² when they differ by ≤ 2·√(σ₁² + σ₂²); otherwise the lower-σ source is kept and widened by |ln S₁ − ln S₂| / 2.
- Upstream grade floors σ_S: high 0.08, medium 0.18, low 0.40.
- Level = worst of levelFromSigma(σ, kind), the score level, `rel.cap` and `rel.gate`.

## Step σ

Values are starting estimates. Steps are treated as independent.

Tables show σ snapped to the buckets 0.05 / 0.1 / 0.2 / 0.35 / 0.5 / 0.7 (nearest in log space; ≥ 0.7 shows as 0.7). The computation uses the exact values: `STEP_SIGMA` and `costSteps` in `scripts/reliability.mjs`, published as `stats.reliability.steps` and `stats.reliability.costSteps`.

### A. Sources

| Id | Source | σ |
|---|---|---|
| S1 | Official credit pool, rate table, API list price | 0.05 |
| S2 | Official quota table through a workload mix | 0.1 |
| S3 | Several accounts, ≥ 100 pp, within ×1.1 | 0.1 |
| S4 | One account, own token logs + first-party meter | 0.2 |
| pooled | Two sources of one cell pooled by 1/σ²: Fei + Priors preliminary; own measurement + a confirming upstream row | 1 / √(1/σ₁² + 1/σ₂²), 0.15 typical |
| S5 | Screenshot: first-party panel, token breakdown, ≥ 15 pp | 0.35 |
| T | Known account, large sample, figures in text | 0.35 |
| S6 | Tweet, gateway panel, any other screenshot | 0.5 |
| S7 | Claim with no numbers | 0.7 |
| Priors | Preliminary, n users | 0.40 / √n |
| Priors | Graded row: high / medium / low | 0.1 / 0.2 / 0.5 |

Fei2411 sample rows graded `high` are S3 only when the source text states two or more accounts or sources (`REL.statedSources`): "N个…账号" → N accounts, "N源" → N sources, "A 与 B … 按百分点合并" → 2 sources (+1 per 及). Otherwise S4, labelled "1 account".

Tweets and single screenshots start at S6 (Low). They start at S5 (Medium) only with a first-party panel, a token breakdown and ≥ 15 pp of quota.

Add-ons: integer % reading over Δ pp `0.41/Δ`; promo period 0.2; attribution inferred 0.2; raw tokens 0.1; data older than 45 / 90 days 0.2 / 0.35.

### B. Transfers

| Id | Step | σ |
|---|---|---|
| P0 | Sibling plan, usage multiple stated in the plan name (ChatGPT Pro 10x, 20x) | 0.1 |
| P1 | Sibling plan, official ratio | 0.2 |
| P2 | Sibling plan, ruled ratio (Fei2411) or a fixed ratio in Priors | 0.35 |
| X1 | Sibling plan via the model's measured ratio to an anchor model | 0.2 + pooled σ of the cells used |
| M1 | Other model, same pool, vendor-stated price-proportional draw | 0.2 |
| M2 | Other model, same pool, rate card (OpenAI) | 0.35 |
| M3 | Other model, price ratio assumed (≤ 5× / > 5× or ruled weight) | 0.2 / 0.5 |
| M3proxy | Kimi K3 from measured K3.1 Pro traffic; raw-token or $ pool untested | 0.3 |
| M4 | Successor assumed equal | 0.7 |
| M5 | Model with its own weight or cap valued by another model's multiple | > 0.7 |
| token | Other model, same token pool, list-price blend ratio | 0.2 |
| inconsistent | Fei and Priors disagree on the same plan × model | + \|D\| / 2 |

### W. Token mix

| Plans | σ_W |
|---|---|
| Claude Pro / Max / Ultra / Team | from the scenario range below, min 0.05 (0.1 when the sample mix is unrecorded); CursorBench 0.2 |
| Google AI, SuperGrok, Kimi, MiniMax | 0.2 |
| ChatGPT Plus × GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.2 Astra | 0.1 (exact 0.073): fitted token weights, Own measurements |
| Other ChatGPT rows | 0.05 (floor; exact 0.044): widest measured miss share, Own measurements |
| Cursor, GitHub Copilot, GLM | 0.05 |
| API, Kilo Pass, Ollama credits | 0 |
| Other | 0.1 |

Claude correction (per quota-weight cell in `data/quota-weights/fit.json`, reported as `stats.reliability.claudeMixCorrection`; `docs/QUOTA-WEIGHTS.md`):

```
φ(mix) = Σ w_k · $_k / Σ $_k
w = { input 1, output 1, cache write 5m 1, cache write 1h 0.625, cache read 0.5 }
S_eff = S × φ(sample mix) / φ(metric mix)
```

- Scenarios (cache read, 1h write): (0.31, 1.0), (0.50, 0.625), (0.56, 0.5), (0.81, 0). The metric's cache writes are also evaluated as 1-hour writes.
- σ_W = ln(max/min factor) / 2.563.
- Sample mix: Fei's `worth $X（读 … 写 … 入 … 出 …）` breakdown; else the anchor row's; else Fei's anthropic workload convention.
- Metric mix: AA Intelligence cost breakdown; T3 per-turn tokens (also used for AA Coding Agent); 3:1 input:output for per-1M tokens.
- Cells not `validated` (today: all): S stays uncorrected and σ_W = √(σ_range² + (ln factor)²).
- `validated` cells: fitted weights replace the scenarios; σ_W = √(sd(ln F)² + τ_b² + 0.03²). `FORCE_CLAUDE_MIX_CORRECTION_OFF = true` in `scripts/refresh-data.mjs` keeps every row uncorrected.

### C. Cost and score

| Step | σ ($) | Score error |
|---|---|---|
| AA measured | 0.05 | 0 |
| Effort interpolated | live LOOCV (≈ 0.2) | ≈ ±1.1 pts |
| Effort extrapolated 1 / 2 / 3 / 4+ steps | ≈ 0.2 / 0.35 / 0.5 / 0.7 | ≈ ±1.5 / 2.6 / 3.1 / 4.6 |
| ARC-AGI-2 effort ratio | 0.35 | ±2.9 |
| Agent: same agent / other agent | ≈ 0.2 / 0.35 | ±1.5 / 2.7 |
| Agent: Terminal-Bench fit / below range | 0.2 / 0.7 | ±2.8 / 4.6 |
| T3 turn: ≥ 1,000 / ≥ 100 / < 100 turns | 0.1 / 0.2 / 0.35 | — |
| T3 turn: across agents | live, 0.15–0.35 (≈ 0.2) | — |
| CursorBench | 0.1 | 0 |
| Per 1M tokens | 0.05 | — |

LOOCV values: σ = ln(1 + median % error) / 0.6745, from `stats.effortAccuracy` and `stats.codingAgentEstimates.accuracy`.

T3 across agents (`REL.t3HarnessSigma`, reported as `stats.reliability.t3HarnessFit`):

```
σ = n-weighted sd of ln(T3 min/turn) over stats.reliability.t3Harness groups with n ≥ 3, × k/(k − 1)
clamped to 0.15–0.35; 0.2 with fewer than 2 groups
```

- Inputs on 2026-11-26: Codex 5.8 min (n 14), Claude Code 6.8 (n 9), Antigravity 7.0 (n 4), OpenCode 5.1 (n 3). Raw sd 0.12; σ = 0.15 (floor).
- The T3 $/turn ÷ AA $/task gap (Codex 0.68, Claude Code 0.16) is on the AA side: AA Coding Agent tasks take 16 min in Codex and 53 min in Claude Code.

### X. Metric-only subsidy steps

| Id | Rows | Factor on subsidy | σ |
|---|---|---|---|
| sdkClient | Claude Pro / Max / Ultra / Team, T3 turn metric | ÷ 2.1 (range 1.8–2.9) | 0.2 |
| cacheMiss | ChatGPT Plus × GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.2 Astra; AA Coding Agent and T3 turn metrics | × 1.03–1.06 per row (range ×1 to ×1.12) | 0.044 |

- Switch: `APPLY_SDK_CLIENT_MULTIPLIER` in `scripts/refresh-data.mjs`; constants `REL.SDK_CLIENT`; σ = ln(2.9 / 1.8) / 2.563 = 0.186.
- Sources: [claude-code #97074](https://github.com/anthropics/claude-code/issues/97074) (1.8×, 2.0×, 2.4× via T3 Code, 2.83–2.97× via the Agent SDK, 1.6–1.7× from the T3 Code maintainer), [claude-code #111890](https://github.com/anthropics/claude-code/issues/111890) (1.86× over 8 runs).
- The reports measure the 5-hour bar. Two of them see no change on the weekly bar.
- Data: `entry.clientFactor.turn { f, lo, hi, k }`, `entry.rel.x.turn`, `stats.reliability.sdkClient`.

## Own measurements

Files in `data/quota-measurements/`, public copies of the quota kit results:

| File | Schema | Holds |
|---|---|---|
| `chatgpt-plus-token-weights.json` | `ai-plan-value.quota-token-weights/1` | fitted token weights, $ per weekly point, token subsidy per cell |
| `chatgpt-plus-cache-misses.json` | `ai-plan-value.quota-miss-shares/1` | miss share per run, meter weight of the misses, superseded runs |
| `chatgpt-plus-<model>-agentic.json`, `-agentic-a2.json`, `-single-prompt.json` | `ai-plan-value.quota-measurement/1` | one run: tokens, API $, $/pp, measured subsidy, flags; `-agentic-a2.json` also web search setting and follow-up call counts |
| `chatgpt-plus-gpt-6-2-sol-compare.json` | `ai-plan-value.quota-comparison/1` | $/pp ratio of the agentic and single-prompt runs |

### Token subsidy

Meter model (ChatGPT Plus, Codex CLI 0.172.0, weekly window):

```
meter points per call = Σ_kind w_kind × API $_kind ÷ $ per point
subsidy = 100 × $ per point × 4 weeks ÷ $20
```

| Weight (uncached input = 1) | Estimate | 95% CI |
|---|---|---|
| Cached input | 1.00 | 0.87–1.14 |
| Visible output | 0.99 | 0.86–1.14 |
| Reasoning (not identified: 38% of its run's API $) | 0.98 | 0.74–1.31 |
| Input re-sent within a turn and reported uncached | 0.00 | 0–0.033 |
| A session's first call missing the shared prefix | 0.99 | 0.93–1.07 |

- Fit: four single-kind runs (cached input, uncached input, output, reasoning), GPT-6.2 Sol, one set, `status: "provisional"`, 2026-11-28.
- Check: the single-prompt run, predicted ÷ measured meter use 0.999 (0.942–1.060).
- Cache rate does not change the ChatGPT Plus token subsidy: cached input weight 1.00 (0.87–1.14). Only input re-sent within a turn (weight 0.00) changes it; see Re-sent input.

| Cell | $ per weekly point (95% CI) | Token subsidy (95% CI) | From |
|---|---|---|---|
| ChatGPT Plus × GPT-6.2 Sol, all levels | 0.4795 (0.4278–0.5375) | 9.59× (8.56–10.75) | the four single-kind runs |
| ChatGPT Plus × GPT-6.1 Sol, all levels | 0.4765 (0.4650–0.4905) | 9.53× (9.30–9.81) | its agentic run plus-sol61-A1 (kit 1.3.0), re-sent input fitted as its own kind |
| ChatGPT Plus × GPT-6.2 Astra, all levels | 0.3735 (0.3708–0.3802) | 7.47× (7.42–7.60) | its agentic run plus-astra62-A1 (kit 1.3.0), re-sent input fitted as its own kind |

- The token subsidy sets `subsidyMultiple` and `subsidyByMode` for AA Intelligence task, CursorBench and per 1M tokens.
- σ_W on these rows, every metric: widest 95% interval of an identified weight as a ln half-width ÷ 1.96, min 0.05. ln(1.145 ÷ 0.866) ÷ 2 ÷ 1.96 = 0.073 (`REL.tokenWeightSigma`, `stats.reliability.ownMeasurements.tokenWeights`).
- Grade: S4 (one account, own token logs + first-party meter), σ_S 0.2, no transfer step (no †), no upstream cap. Pooled instead when an upstream row confirms it (Confirmation, below).
- API prices per 1M tokens: GPT-6.2 Sol and GPT-6.1 Sol $2 input, $0.10 cached, $10 output; GPT-6.2 Astra $8, $0.40, $40; source: [Artificial Analysis API](https://artificialanalysis.ai/) (`price_1m_input_tokens`, `price_1m_cache_hit_tokens`, `price_1m_output_tokens`), 2026-11-26, recorded in `kits/codex/prices.json`.

### Re-sent input (miss share)

Miss tokens of a follow-up call in a turn = min(its input, the previous call's input) − cached, at most its uncached input. m = miss API $ ÷ run API $.

| Run | Model | Date | Kit | Calls | Zero-cached follow-up calls | Cached share of input tokens | m | Miss ÷ uncached-input $ | Measured subsidy (95% CI) | × (1 − m) |
|---|---|---|---|---|---|---|---|---|---|---|
| plus-A2 | GPT-6.2 Sol | 2026-11-29 | 1.5.0 | 446 | 0 of 361 | 91% | 0.106 | 0.278 | 11.05× (10.93–11.16) | 9.87× |
| plus-sol61-A2 | GPT-6.1 Sol | 2026-11-29 | 1.5.0 | 379 | 0 of 302 | 92% | 0.079 | 0.252 | 10.20× (10.05–10.36) | 9.39× |
| plus-astra62-A2 | GPT-6.2 Astra | 2026-11-30 | 1.5.1 | 140 | 0 of 104 | 92% | 0.094 | 0.242 | 8.01× (7.80–8.22) | 7.25× |
| plus-A3 | GPT-6.2 Astra | 2026-11-30 | 1.5.2 | 211 | 0 of 156 | 93% | 0.058 | 0.161 | 7.89× (7.45–8.33) | 7.43× |
| plus-B1 (single prompts) | GPT-6.2 Sol | 2026-11-27 | 1.4.0 | 32 | — | 23% | 0 | 0 | 9.65× (9.32–9.98) | 9.65× |
| plus-A1 (superseded) | GPT-6.2 Sol | 2026-11-27 | 1.4.0 | 643 | 40 of 529 | 80% | 0.270 | 0.476 | 13.22× (12.33–14.11) | 9.65× |
| plus-sol61-A1 (superseded) | GPT-6.1 Sol | 2026-11-28 | 1.4.0 | 610 | 16 of 485 | 86% | 0.117 | 0.289 | 10.69× (10.43–10.96) | 9.45× |
| plus-astra62-A1 (superseded) | GPT-6.2 Astra | 2026-11-28 | 1.4.0 | 132 | 1 of 97 | 85% | 0.067 | 0.129 | 8.14× (7.93–8.36) | 7.60× |

- The agentic runs use the same 20 tasks. Kit 1.5.0–1.5.2 leave Codex web search at its default.
- Superseded runs: kits before 1.5.0 disabled Codex web search, which causes zero-cached follow-up calls; [CODEX-CACHE-MISSES.md](CODEX-CACHE-MISSES.md). Kept under `superseded` in `chatgpt-plus-cache-misses.json`; not in `shares[]` or `runs[]`.
- plus-astra62-A2: `low_precision`, 1 whole cycle at the +10 pp weekly cap; a precision stop needs 2.
- plus-A3: GPT-6.2 Astra, arm A; tag `plus-A3` from the kit's `start` default. `check`: `window_reset`, `not_exactly_linear`, `low_precision` (2 whole cycles, between-cycle spread ±30% against a ±10% target). Weekly fit 63 → 79%, 16 pp. Cache health recomputed by `codex-quota.mjs analyse` (kit 1.5.3): 156 follow-up calls, 0 zero-cached, miss ÷ resent 1.6%.
- API billing of these tokens: unconfirmed (`apiBilling: "unconfirmed"`). The run logs report them as uncached.

Agent and turn metrics on the three cells (`REL.cacheMissFactor`):

```
u       = uncached-input share of the cost's API $
          AA Coding Agent: the config's mean inputTokens − cacheTokens, cacheTokens, outputTokens at AA prices
          T3 turn: fresh, cached, output tokens per turn at AA prices
          no token counts (estimated agent cost): median u over ChatGPT rows, agent 0.287, turn 0.206
top     = 1 ÷ (1 − largest m in shares[])
share   = u × 0.278            (0.278 = largest miss ÷ uncached-input $ of the agentic runs in runs[])
factor  = 1 ÷ √(1 − share);  √top when that is not inside 1…top
subsidyByMode[metric] = token subsidy × factor
range   = token subsidy × 1 … token subsidy × top
σ_X     = ln(top) ÷ (2 × 1.2816), added to rel.x[metric]
rel.d[metric] = ln(factor) − ln(top) ÷ 2      (ln shift of the cost range's centre from the point)
page    = real cost × e^(d ± 1.2816 σ)
```

- `shares[]` in `chatgpt-plus-cache-misses.json`: one `{ tag, source, model, date, missShare }` per measured agentic Codex run with web search at the Codex default (kit 1.5.0 or later). Append a run's entry to move `top`.
- `superseded { reason, shares, runs }`: plus-A1, plus-sol61-A1, plus-astra62-A1; read by nothing.
- Typical miss share in real use: unknown.
- Values on 2026-11-30: top 1.119 (m 0.106, plus-A2), σ_X 0.044; u 0.19–0.39, share 0.05–0.11, factor 1.03–1.06. GPT-6.2 Sol medium: agent 9.59× × 1.043 = 10.00×, range 9.59–10.73×; turn 9.89×.
- AA Codex configs report 89–97% of input tokens cached; T3 Codex turns 94–99%.
- Other ChatGPT rows (Pro plans, other models): no factor. σ_W = max(0.05, −ln(1 − largest m) ÷ (2 × 1.2816)) = max(0.05, 0.112 ÷ 2.563 = 0.044) = 0.05 on every metric (`stats.reliability.ownMeasurements.chatgptMixSigma`).
- Data: `entry.cacheMiss[metric] { f, lo, hi, top: "runs", share, uncached, fallback }`, `entry.rel.x[metric]`, `entry.rel.d[metric]`, `stats.reliability.ownMeasurements.cacheMiss { runs, shares, lo, hi, shareOfUncachedHi, apiBilling, fallbackUncached, rows }`, `entry.codingAgent.tokens { uncached, cached, output }`.

Upstream measurement of the same cell (`entry.replaced`):

| Condition | Sources | Agent and turn range |
|---|---|---|
| direct (no transfer step) and more than ×1.3 from the token subsidy | its own line under ours, `replaced.shown: true`: "`<name>` measured X× (`<its line>`) and did not state the workload; it is not used for this row." | runs' `top` |
| otherwise | not shown | runs' `top` |

- GPT-6.1 Sol: Fei2411 14.93× (6 pp, 2026-11-09, workload not stated) is shown; top 1.119, σ_X 0.044, agent and turn range 9.53–10.66×. Task, CursorBench and per 1M tokens: 9.53×. Listed under [Disagreements worth measuring](#disagreements-worth-measuring).
- GPT-6.2 Sol (Priors 9.712×) and GPT-6.2 Astra (Priors 7.656×): not shown as disagreements; pooled (Confirmation).

Confirmation: an own-measurement cell pools with the upstream row it replaced when that row is:

| Condition | Value |
|---|---|
| direct | no transfer step |
| age at build | ≤ 45 days (`POOL_MAX_AGE`) |
| ratio to ours | within ×1.1 either way (`POOL_MAX_RATIO`) |

```
σ_S    = 1 / √(1/0.2² + 1/σ_upstream²)      step kind `pooled`
value  = ours (unchanged)
```

- Sources line: "`<name>` measured X× (`<date>`), within N% of this measurement." N = ⌈|upstream ÷ ours − 1| × 100⌉.
- 2026-11-30: GPT-6.2 Sol, Priors 9.712× (2026-11-27, Priors medium σ 0.22) vs 9.59×: σ_S 0.148, σ 0.172, High. GPT-6.2 Astra, Priors 7.656× (2026-11-27) vs 7.47×: σ_S 0.148, σ 0.172, High. GPT-6.1 Sol: Fei2411 ×1.57 away, stays S4, Medium.
- Data: `entry.replaced.pooled { s, date }`, `stats.reliability.ownMeasurements.pooled[] { cell, id, upstream, upstreamId, upstreamDate, upstreamS, ours, s }`.

### Sibling plans (ChatGPT Pro)

Rows: same family and model as a measured cell, a direct upstream value that is a whole multiple (ratio ≥ 2) of the measured plan's upstream value. On 2026-11-29: ChatGPT Pro 10x / 20x / 500 × GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.2 Astra, ratio 2 (29.87 ÷ 14.93, 19.42 ÷ 9.71, 15.31 ÷ 7.66).

```
subsidyMultiple = ratio × the measured plan's token subsidy
agent, turn     = the measured plan's miss step: same u, factor, range and σ_X
```

First sources line: "Twice our ChatGPT Plus measurement, from the Plus-to-Pro ratio in `<sources>`. Not measured on this plan." `<sources>`: the upstream names of the Plus and Pro values (Fei2411, Priors).

| Upstream value on the sibling plan | Sources | Chain | σ_S |
|---|---|---|---|
| more than ×1.3 from ratio × ours | its own line, `replaced.shown: true`: "`<name>` lists X× for this plan as of `<date>` and did not state the workload; it is not used for this row." | the Plus source step (S4, or pooled) + P1, marked † | S4: √(0.2² + 0.25²) = 0.32; pooled: √(0.148² + 0.25²) = 0.29 |
| within ×1.3 | not shown | the Plus source step (S4, or pooled) + P1, marked † | 0.32 / 0.29 |

- Level: at most Medium (transfer gate). 2026-11-30: Pro 10x / 20x × GPT-6.2 Sol and GPT-6.2 Astra pooled + P0, σ 0.199; × GPT-6.1 Sol S4 + P0, σ 0.240; Pro 500 pooled + P1, σ 0.304, and S4 + P1, σ 0.332.

| Model | Pro subsidy | Upstream on Pro | Shown | Agent and turn range |
|---|---|---|---|---|
| GPT-6.2 Sol | 19.18× | Priors 19.42× | no | 19.18–21.46× |
| GPT-6.1 Sol | 19.06× | Priors 29.87× (2026-11-09) | yes | 19.06–21.33× |
| GPT-6.2 Astra | 14.94× | Priors 15.31× | no | 14.94–16.72× |

- σ_W: 0.073, as on the measured cells.
- Data: `entry.planRatio { from, ratio }`, `entry.replaced`, `stats.reliability.ownMeasurements.planRatios[] { cell, from, ratio, subsidy, previous, previousId, shown }`.
- Pro rows of other models: Priors plan ratios, below.

### Priors plan ratios

A graded Priors row is carried as a sibling plan's row × a fixed ratio when:

| Shared models with the sibling plan | Test on value ÷ sibling value |
|---|---|
| ≥ 2 | the same within 0.2% for every shared model |
| 1 | a whole number ≥ 2, within 0.2% |

- Sibling plan: same family (SuperGrok and X count as one), first-hand rows from a source other than Priors (S3–S6, T, Priors preliminary, pooled); no transfer step first, then the lowest mean σ.
- Chain: the sibling row's chain + P2 (0.35), marked †; line `<sibling cell> × <ratio> (Priors plan ratio)`. Grade cap: the worse of the two.
- Rows on 2026-11-30: ChatGPT Pro 10x / 20x × GPT-6 Luna, GPT-6 Sol; ChatGPT Pro 500 × GPT-6 Luna, GPT-6 Sol, GPT-6 Astra, GPT-5.6 Luna, GPT-5.6 Terra (Plus × 2); X Plus (SuperGrok × 0.937); X Ultra (SuperGrok × 1.875); legacy SuperGrok and Kimi rows.
- Build log: `Priors plan ratios: N row(s)`.

### Build

- A cell in `chatgpt-plus-token-weights.json` `cells[]` sets every metric of its plan × model rows. A cell with result files only: the file with `appliesTo.default` sets `subsidyMultiple`; each file sets `subsidyByMode[metric]` for its `appliesTo.modes`.
- Row id prefix `own-measurement::`. The page uses `subsidyByMode[metric]` for real cost, sort and ranges.
- Replaced: GPT-6.2 Sol 9.712× (Priors medium, 2026-11-27); GPT-6.1 Sol 14.93× (Fei2411, 6 pp, 2026-11-09); GPT-6.2 Astra 7.656× (Priors medium, 2026-11-27). Build record: `entry.replaced { id, origin, subsidy, lines }`, `stats.reliability.ownMeasurements.cells[].previous` / `previousId`.
- Kit reference: `kits/codex/prices.json` gives the Codex kit the replaced upstream value for each cell; the kit prints `measured ÷ upstream`. Regenerate: `node kits/codex/scripts/codex-quota.mjs prices --site public/data/combined.json`.
- To add a run: append its miss share to `shares[]`; commit the kit's result as a new file with `plan`, `siteModelId`, `accounts`, `meter.ppConsumed`, `subsidy { est, ci95 }`, `appliesTo { modes, default }`; add its row to `runs[]` of the miss-share file and its cell to `cells[]` of the token-weights file. Strip account and session ids, paths, timestamps and prompts.

Verdict (per result file, `REL.ownMeasurementVerdict`):

| File verdict after false positives | Metrics | Step |
|---|---|---|
| `contaminated` | its `appliesTo.modes` (the default file: modes no file names) | attribution, σ 0.15, in `rel.x[metric]` |
| `check`, `clean` | — | none |

- False positives: `falsePositives: [{ code, reason }]` in the measurement file drops every flag with that code before the verdict is recomputed (worst remaining severity: error → contaminated, warning → check, else clean). An entry without a `reason` is ignored.
- Data: `entry.ownMeasurement[].verdict`, `entry.ownMeasurement[].falsePositives`, `stats.reliability.ownMeasurements.cells[].contaminatedModes`.

## Consistency checks

| Check | Rule | Action |
|---|---|---|
| T-quad | Plan families (Claude, ChatGPT, Google AI, Kimi, SuperGrok, Cursor); quads with ≥ 3 measured cells; D = ln[S(a,p)/S(b,p)] − ln[S(a,q)/S(b,q)] | \|D\| ≤ ln 1.3 pass; > ln 1.6 or z > 2 fail: listed under Disagreements; no σ change |
| T-pool | Measured Gemini models on one Google plan; Opus / Sonnet on one Claude plan | > ×1.3 fail: listed under Disagreements; no σ change |

Results: `stats.reliability.consistency`.


### Disagreements worth measuring

Failed T-quad and T-pool checks change no range and show nothing on the site. Each build lists them in the log line `Disagreements worth measuring` and in `stats.reliability.consistency` (`verdict: "fail"`, `flagged` = the least certain cell). To clear one, measure the flagged cell.

As of 2026-11-29:

| Check | Gap | Measure next |
|---|---|---|
| Claude Opus 5 / Opus 5.5, Pro vs Max | ×2.07 | Claude Max, Opus 5 |
| Claude Opus 5 / Opus 5.5, Pro vs Ultra | ×1.78 | Claude Ultra, Opus 5 |
| Claude Opus 5 vs Opus 5.5, same pool on Pro | ×1.55 | Claude Pro, Opus 5 |
| Google Gemini 3.8 Flash vs Gemini 4 Neon, same pool on Pro | ×1.49 | Google AI Pro, Gemini 3.8 Flash |

Kimi pool accounting (no check; two rules, one value):

| Rule | Reading | Kimi K3 ÷ measured K3.1 Pro value | Kimi K3.1 Pro ÷ Kimi K3 |
|---|---|---|---|
| K3.1 Pro proxy (M3proxy), site values | token pool: one K3 token = one K3.1 Pro token | × 1.5 | × 0.667 |
| $ pool | K3 draws the pool at API prices | × 1 | × 1 |

- Gap: × 1.5 (ln 0.405) on the 42 Kimi K3 rows. M3proxy σ 0.32: 80% range × 1.51 either side.
- Kimi K3.1 Pro rows: measured K3.1 Pro value × official plan ratio under both readings.
- kimi.com help (membership credit rules, Kimi Code membership): credits by token usage, "usage varies with the model", no per-model rate.
- Test: `node kits/api-plan/scripts/api-plan.mjs run --provider kimi --model kimi-k3 --plan "Kimi Pro"` and `--model kimi-k3.1-pro` on the same plan; K3 ÷ K3.1 Pro $ per % of the pool: × 1 = $ pool, × 1.5 = token pool.

Same cell, upstream vs our measurement (`replaced.shown: true`; no range change, nothing on the site):

| Cell | Upstream | Ours | Gap | Measure next |
|---|---|---|---|---|
| ChatGPT Plus, GPT-6.1 Sol | Fei2411 14.93× | 9.53× | ×1.57 | ChatGPT Plus, GPT-6.1 Sol, more of the weekly limit |
| ChatGPT Pro 10x / 20x / 500, GPT-6.1 Sol | Priors 29.87× (2 × 14.93×) | 19.06× | ×1.57 | as above |

- Fei2411 `derived/points.csv` row `chatgpt_plus::gpt-6.1-sol`: `data_date` 2026-11-09, changed 2026-11-10, workload not stated.
- Its value, 15.16亿 tokens a month: the midpoint of two readings ($73.17 and $62.71) over one 6-point stretch (65%→71%) of a whole-percent weekly meter.
- It replaced their 31-point reading (81%→50%): 8.70亿 tokens a month, about 8.6× on the same scale.
- Source text: `维护者本机 Codex`; graded S4, chain line `1 account`.

## Assumptions to test

Every rule below sets a value on a plan × model cell that no one measured. Each is untested on the cells it covers. Rows: default-visible rows (every effort level), 2026-11-30. The first sources line of each row states the rule and "Not measured on this plan." or "Not measured for this model on this plan." (`plainSource` in `public/app.js`). Plans with no measurement of any model rank first in [kits/NEEDED.md](../kits/NEEDED.md).

| Rule (code) | Step, σ | Cells | Rows | Assumes | Evidence | Test |
|---|---|---|---|---|---|---|
| Own plan ratio (`planRatios`, `scripts/refresh-data.mjs`) | P1, 0.25 | ChatGPT Pro 10x / 20x / 500 × GPT-6.1 Sol, GPT-6.2 Sol, GPT-6.2 Astra | 45 | Pro = 2 × our ChatGPT Plus value per dollar, every model | Fei2411 and Priors list Pro at exactly 2 × Plus (Priors snapshot 2026-11-29, from realapipricing.com). Fei2411 cites "official 10x / 20x". No OpenAI page in `data/pricing-pages/baseline.json` states a Plus-to-Pro ratio; help article 9793128 says Pro 100 and Pro 500 "now include more work and codex usage". | `node kits/codex/scripts/codex-quota.mjs smoke --plan pro-20x`, then `start`; same for `pro-10x`, `pro-500` |
| Priors plan ratio (relay, `scripts/refresh-data.mjs`) | P2, 0.35 | ChatGPT Pro 10x / 20x × GPT-6 Luna, GPT-6 Sol; ChatGPT Pro 500 × GPT-6 Luna, GPT-6 Sol, GPT-6 Astra, GPT-5.6 Luna, GPT-5.6 Terra; X Plus, X Ultra × Grok 4.6, Grok 4.7 | 69 | Priors' fixed ratio to the sibling plan (Plus × 2, SuperGrok × 0.937, SuperGrok × 1.875) | Priors snapshot 2026-11-29: same ratio within 0.2% on every shared model | Codex as above; `node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "X Plus"`, then `run` |
| Official plan ratio (`feiChain`, `scripts/reliability.mjs`) | P1, 0.25 | ChatGPT Pro 10x × GPT-5.6 Luna, GPT-5.6 Terra, GPT-6 Astra; Kimi Plus / Pro / Max / Ultra × Kimi K3, K3.1 Pro; Kimi Moderato × Kimi K3; MiniMax M Plan Build / Explore (CN) × MiniMax-M3.1-Flash; Cursor Pro+ × Grok 4.6 | 77 | Sibling plan value × the quota ratio the vendor states | Fei2411 derived rows citing an official ratio (`官方`), data 2026-09 to 2026-11 | `node kits/api-plan/scripts/api-plan.mjs smoke --provider kimi --model kimi-k3 --plan "Kimi Pro"`, then `run`; `node kits/api-plan/scripts/api-plan.mjs smoke --provider minimax --plan "MiniMax M Plan Build (CN)"`, then `start`; `node kits/harness/scripts/harness-quota.mjs smoke --harness cursor --plan "Cursor Pro+" --included-usd <$>`, then `run`; Codex `--plan pro-10x` |
| Ruled plan ratio (`feiChain`) | P2, 0.35 | ChatGPT Pro 20x × GPT-5.6 Luna; Claude Max × Claude Opus 5, Claude Fable 5.1; SuperGrok Plus / Heavy × Grok 4.6, Grok 4.7 | 33 | Sibling plan value × a ratio Fei2411 sets, no vendor figure | Fei2411 only, data 2026-08 to 2026-09 | `node kits/claude-code/scripts/quota-probe.mjs probe --oauth`, `probe --ping`, then `start --oauth --plan max --model claude-opus-5 --submitter <your GitHub login>`; `node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok Plus"`, then `run` |
| Ratio transfer (`ratioTransferRules`) | X1, 0.15 + ratio | Claude Max × Claude Fable 5.2 | 5 | Fable ÷ Opus 5.5 on Max = 1 ÷ 2.51, the ratio on Pro and Ultra | Claude Pro and Ultra Fable 5.2 and Opus 5.5 cells (Fei2411 2026-09, Priors 2026-11-11) | `node kits/claude-code/scripts/quota-probe.mjs start --oauth --plan max --model claude-fable-5-2 --submitter <your GitHub login>` |
| Price ratio (`feiChain`, `由同套餐 … ×`) | M3 0.25 / M3far 0.45 | Claude Pro / Max / Ultra × Claude Sonnet 5.5, Claude Haiku 5.5; Droid Max × 22 models; ChatGPT Plus, Pro 10x / 20x / 500 × GPT-5.6 Terra; ChatGPT Pro 10x × GPT-6 Astra | 163 | The model draws the same $ quota as the measured model, at API list prices | Fei2411 derived rows. T-pool fail on Claude Pro, Opus 5 vs Opus 5.5 ×1.55 (2026-11-29) | `node kits/claude-code/scripts/quota-probe.mjs start --oauth --plan pro --model claude-sonnet-5-5 --submitter <your GitHub login>`; `node kits/harness/scripts/harness-quota.mjs smoke --harness factory --plan "Droid Max"`, then `run`; Codex `--plan plus` |
| Ruled model weight (`feiChain`, Fable) | M3far, 0.45 | Claude Max, Droid Max × Claude Fable 5.1 | 10 | Fable 5.1 weight Fei2411 sets | Fei2411 only | `node kits/claude-code/scripts/quota-probe.mjs start --oauth --plan max --model claude-fable-5-1 --submitter <your GitHub login>` |
| K3.1 Pro proxy (`feiChain`) | M3proxy, 0.32 | Kimi Allegretto, Allegro, Moderato, Plus, Pro, Max, Ultra × Kimi K3 | 42 | K3 tokens count one-for-one with the K3.1 Pro tokens measured (token pool): K3 = K3.1 Pro tokens × K3 list price = measured K3.1 Pro value × 1.5. A $ pool gives × 1; [Disagreements worth measuring](#disagreements-worth-measuring) | Fei2411 Allegretto 2026-10-27 (raw K3.1 Pro tokens), Allegro 2026-11-02 (K3.1 Pro $ ÷ K3.1 Pro standard-mix price $0.294), both valued at K3's $0.441. kimi.com help: "Credits are deducted based on actual token usage", "Usage varies with the model"; no per-model rate | `node kits/api-plan/scripts/api-plan.mjs smoke --provider kimi --model kimi-k3 --plan "Kimi Allegretto"`, then `run` |
| Shared $ pool (`feiChain`, `由 … 共享周池`) | M1, 0.15 | Devin Max × GPT-6.1 Sol, Claude Sonnet 5.5, Gemini 4 Neon, Claude Opus 5.5, GPT-6 Astra, Claude Fable 5.2 | 29 | One dollar pool across models at list price | Fei2411 Gemini 4 Carbon, 1 account, 2 pp, 2026-11-21 | `node kits/harness/scripts/harness-quota.mjs smoke --harness devin --plan "Devin Max"`, then `run --harness devin --plan "Devin Max" --acu-usd <$>` |
| Same pool, price-proportional (`sharedPoolRules`) | M1, 0.15 | Google AI Pro, Ultra 5x, Ultra 20x × Gemini 4 Hydrogen, Gemini 4 Carbon | 21 | Same pool as Gemini 4 Neon, drawn at API prices | Gemini parity controls; T-pool fail on Google AI Pro, Gemini 3.8 Flash vs Gemini 4 Neon ×1.49 (2026-11-29) | `node kits/harness/scripts/harness-quota.mjs smoke --harness antigravity --plan "Google AI Pro"`, then `run` |
| Assumed equal (Priors `sameAs`) | M4, 0.7 | Droid Max, Command Code GOAT × Gemini 4 Hydrogen, Gemini 4 Argon, Gemini 4 Carbon | 20 | Successor = Gemini 3.8 Flash | Priors assumed rows, 2026-11 | `node kits/harness/scripts/harness-quota.mjs smoke --harness factory --plan "Droid Max"`, then `run` |
| Token pool (`sharedPoolRules`, Kimi) | token, 0.15 | Kimi Plus / Pro / Max / Ultra × Kimi K3.1 Pro | 24 | K3.1 Pro shares Kimi K3's token pool, weighted by list-price blend (× 0.667); drops K3's M3proxy step. Value = measured K3.1 Pro value × official plan ratio under a token pool and a $ pool | Kimi K3 rows of the same plans (themselves official plan ratio + K3.1 Pro proxy) | `node kits/api-plan/scripts/api-plan.mjs smoke --provider kimi --model kimi-k3.1-pro --plan "Kimi Pro"`, then `run` |

- No rows on 2026-11-30: same pool, rate card (M2); Priors preliminary plan ratio (P1, "Extrapolated from"); M5.

Vendor-stated plan rules: no σ step, nothing for a kit to test.

| Rule (code) | Cells | Rows | Rule | Evidence |
|---|---|---|---|---|
| Fable cap share (`FABLE_CAP_SHARE`) | Claude Max, Claude Ultra × Claude Fable 5.1 | 10 | Fable 5.1 uses at most 50% of the weekly limit; Fei2411's Fable-only reading × 2 = whole-week reading | [support.claude.com 15424964](https://support.claude.com/en/articles/15424964) |

Models with a limit of their own (`separateLimit` in `scripts/measurement-needs.mjs`: a `capShare`, an M5 step, a non-Gemini model on a Google AI plan) are never Most needed's model to measure first or the Contribute dialog's default; a plan with no other model falls back to the kit's default model.

## Calibration

Ledger: `data/reliability/history.jsonl`, one JSON object per line.

| Line | Fields | Written when |
|---|---|---|
| cell | `d` date, `id` (`plan\|model[\|offpeak]`), `v` subsidy, `s` σ_S, `lo` / `hi` 80% range of the subsidy, `k` chain step kinds, `x` 1 derived / 0 direct | derived cell new or changed (value ±0.5%, σ ±0.005, kinds); direct cell right after a derived line |
| deploy | `t: "deploy"`, `d`, `counts`, `quadFails`, `t3` (harness ratios, n ≥ 3), `t3Sigma`, `highShare { published, measured }` | every recorded run |

- Recorded when `GITHUB_ACTIONS=true` or with `node scripts/refresh-data.mjs --record-history`. Other runs read the ledger only.
- CI: the deploy workflow appends this run's new lines to the latest `main` in a separate worktree and pushes `Record reliability history … [skip ci]` (needs `contents: write`). A failed push logs a warning and the deploy continues; that run's lines are lost.
- Branch protection that blocks `github-actions[bot]` pushes to `main` stops the ledger; allow the bot or the push fails every run.
- `.gitattributes` sets `merge=union` on the ledger.

`stats.reliability.calibration`:

| Field | Value |
|---|---|
| `cases` | derived cells later measured directly |
| `coverage` | share of cases whose direct value fell inside the old 80% range; target 0.8 |
| `kinds[k]` | per step kind: `n`, `coverage`, `meanLn` and `sdLn` of ln(direct / derived), `prior` |
| `kinds[k].fitted`, `refitDue` | from n ≥ 15: σ_k² = mean[ln² r − (σ_pred² − σ_k,prior²) − σ_direct²]; reported, not applied |
| `refitDue`, `lowCoverage` | kinds with n ≥ 15; kinds with n ≥ 15 and coverage < 0.6 |
| `recent` | last 50 cases |

To apply a refit: copy `kinds[k].fitted` into `STEP_SIGMA` in `scripts/reliability.mjs`.

High cutoffs (reported, never applied):

| Field | Value |
|---|---|
| `stats.reliability.levelSigmaHigh` | `{ published: 0.18, measured: 0.26 }` |
| `stats.reliability.highShare[kind]` | share of rows at High or Medium (default view) with σ ≤ the kind's cutoff; also on the deploy line |
| `stats.reliability.recalDue`, `recalDueKinds` | true when a kind's share was outside 0.35–0.65 on each of the last 5 deploy lines (`RECAL_BAND`, `RECAL_RUNS`); a deploy line without `highShare` breaks the run |

To recalibrate: set `LEVEL_SIGMA_HIGH[kind]` in `scripts/reliability.mjs` and `public/app.js` to the σ that puts half of that kind's shown rows at or under it, and update the legend and Methodology "usually within" figures (e^(1.2816 σ) − 1).

`stats.reliability.lastDeploy` is the previous deploy line; `stats.reliability.history` gives the ledger size.

## Site-side lists (`scripts/refresh-data.mjs`)

| List | Effect |
|---|---|
| `PROMO_EXPIRY` (`plan`, `model`, `until`) and Fei `promo_until` | row dropped after `until`; kept as a ratio-transfer reference |
| `QUOTA_CHANGES` (`plan`, `model`, `date`, `action`) | older rows dropped (`drop`) or Speculative |
| `MODEL_RETIREMENTS` (`model`, `after`) | rows dropped after the date |
| `sharedPoolRules` | `same-pool` (M1) or `token` carryover; skipped when the cell is measured |
| `ratioTransferRules` | X1 carryover, pooled over reference plans |

## Billing

```
Yearly fee     = annual price ÷ 12
Yearly subsidy = subsidy × monthly price ÷ yearly price per month
σ²            += 0.03²   (official annual list price, Yearly only)
```

| Row | Monthly | Yearly |
|---|---|---|
| Official annual price | monthly fee | `$X/yr` |
| No annual option | monthly fee | `$X/mo (no annual)` |
| Annual price unknown | monthly fee | `$X/mo (annual ?)` |
| Annual variant (`(Annual)`, `(CN Annual)`) | hidden | shown; its monthly twin for the same model is hidden |

- Prices, sources and check dates: `BILLING_PERIODS` in `scripts/billing-periods.mjs`.
- To add a plan: add a record with `status` `official` (and `annual`), `none` or `unknown`, plus `url` and `checked`. `legacy: true` applies the record to the `, legacy` row.
- `unknown` records also need `reason` and `tried` (see Unknown reasons).
- `stats.billing.unmatched` non-empty: add records for the listed plans.
- `stats.billing.mismatches` non-empty: recheck the official monthly price.

## Billing assumptions

Every API $ on the site and in the kits is a tool's logged per-call tokens × `aaPricing` list prices (uncached input, cache read, output incl. reasoning; cache writes at `cacheWritePer1M`, else Anthropic 1.25× input for 5 m and 2× for 1 h, else input). `billing-check` tests that against what the vendor bills, ±5% of the batch (`kits/lib/billing/core.mjs` `TOLERANCE`).

| Vendor | Assumption | Evidence | Test status | Command |
|---|---|---|---|---|
| OpenAI | cache read 0.1× input (0.05× GPT-6.2 Astra / Sol, GPT-6.1 Sol / Terra); cache write 1.25× (30 m) and 2.5× (12 h) on GPT-5.6+, in place of input; reasoning as output | [pricing](https://developers.openai.com/api/docs/pricing), [prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), 2026-11-30 | untested | `codex-quota.mjs billing-check`; `billing-check.mjs --vendor openai` |
| Anthropic | cache read 0.1× (0.05× Opus 5.5 and Sonnet 5.5, 0.025× Fable 5.1 and 5.2); cache write 1.25× (5 m), 2× (1 h); thinking as output (unverified) | [pricing](https://platform.claude.com/docs/en/about-claude/pricing), 2026-11-30 | untested | `quota-probe.mjs billing-check` |
| Google Gemini API | thinking as output; implicit caching only on Gemini 4, cached about 0.05× input, min 4,096 tokens; no write fee (unverified) | [pricing](https://aistudio.google.com/docs/pricing), [caching](https://aistudio.google.com/docs/caching), 2026-11-30 | untested | `harness-quota.mjs billing-check --harness gemini` |
| Moonshot / Kimi | cache hit 0.1× input; write 1.0× (5 m), 2× (1 h) on request (the price page also says no write charge); thinking as output (unverified) | [pricing](https://platform.kimi.ai/docs/pricing/chat), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor moonshot` |
| Z.ai / GLM | GLM-5.3 cached $0.26 vs $1.40 input (the caching guide says about 50%); no write fee stated | [pricing](https://docs.z.ai/guides/overview/pricing), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor glm` |
| DeepSeek | prompt = cache hit + miss; no write fee; peak hours (01:00–04:00, 06:00–10:00 UTC weekdays) at 2× the off-peak list | [pricing](https://api-docs.deepseek.com/quick_start/pricing), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor deepseek` |
| MiniMax | cache read 0.2× (M3), 0.1× (M3.1-Flash); no write price listed | [pricing](https://platform.minimax.io/docs/pricing/overview), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor minimax` |
| Alibaba / Qwen | implicit hit 0.2× input; explicit write 1.25×, explicit hit 0.1× | [models](https://www.alibabacloud.com/help/en/model-studio/models), [context cache](https://www.alibabacloud.com/help/en/model-studio/context-cache), 2026-11-30 | untested | `harness-quota.mjs billing-check --harness qwen` |
| xAI | cached at the cached rate (grok-4.7 $0.50 vs $2.00); no write fee; reasoning at the completion rate; long-context rate on every token past the threshold | [pricing](https://docs.x.ai/developers/pricing), [cost tracking](https://docs.x.ai/developers/cost-tracking), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor xai` |
| Mistral | cached 0.1× input in 64-token multiples; no write fee | [pricing](https://mistral.ai/pricing), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor mistral` |
| Xiaomi MiMo | cache hit about 0.01× input (v2.6-pro); write free for a limited time | [pay-as-you-go](https://mimo.mi.com/docs/en-US/price/pay-as-you-go), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor mimo` |
| StepFun | hit 0.1× (step-5-preview); the miss rate includes the cache write; output includes reasoning | [pricing](https://platform.stepfun.ai/docs/en/pricing/details), 2026-11-30 | untested | `api-plan.mjs billing-check --vendor stepfun` |

- Methods per vendor, endpoints and delays: `kits/lib/billing/vendors.mjs` and [kits/README.md](../kits/README.md#billing-check).
- Mark a received result tested: `node scripts/kit-status.mjs --billing-tested <result.json>`.

## Included credits

Credits and products a plan bundles outside its quota (API credits, cloud credits, storage, X Premium) are listed per plan and not counted in the subsidy or any cost.

| Where | Shows |
|---|---|
| Bar meta line, bar and row tooltips, table row | `+$100/mo API credits (not counted)`; more items as `, +N more` |
| Plan drawer | one line per item: value, official quote, check date, link |

- Records, sources and check dates: `INCLUDED_CREDITS` in `scripts/included-credits.mjs`.
- To add a plan: add a record with `status` `listed` (and `credits`), `none` or `unknown`, plus `url` and `checked`. Set `usdPerMonth` only when the official page states a $ amount per month.
- `unknown` records: `unknown(plan, url, reason)` sets `reason` and `tried`.
- `stats.includedCredits.unmatched` non-empty: add records for the listed plans.
- The build throws if applying the records changes `subsidyMultiple`, a price or a cost.

## Sources

- Intelligence Index, cost per task, the six capability indices, token prices and output speed, per model and reasoning level: [Artificial Analysis](https://artificialanalysis.ai/) free API (`/api/v2/language/models/free`). Status in `sources.aaApi`, provenance per row in `entry.aaSource` (`api`, `fei`, `priors`, `scrape`, `estimate`), counts in `stats.aaApi`.
- Key: repo secret `AA_API_KEY` in CI. Local build: `AA_API_KEY="$(cat ~/.config/ai-plan-value/aa-api-key)" node scripts/refresh-data.mjs`.
- Levels the API does not list: Fei2411 benchmark configurations or Priors, newest observation first, then the artificialanalysis.ai/models page.
- Per-test scores (HLE, Terminal-Bench, FrontierCode and the rest) and subscription subsidies: Priors and Fei2411. ChatGPT Plus × GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.2 Astra: own measurement (Own measurements).
- Coding Agent Index: the artificialanalysis.ai/agents/coding-agents page (the free API tier returns 403).
- Snapshot: `data/aa-api/models-free.json.gz`, rate-limit state in `data/aa-api/rate.json`. Builds fetch live on the 6-hourly schedule, when the snapshot is older than 6 h, or with `--refresh-aa`; CI commits the new snapshot. `--no-aa-fetch` never fetches. Limit: 100 requests per 24 h; one fetch costs 4.
- Key missing, rate-limited or API down: the build uses the snapshot (`sources.aaApi.cached`, `ageHours`, `error`). No snapshot: the fallbacks above. Snapshot older than 48 h or missing: the data alert lists the source; once `rate.json` `resetAt` has passed, run `AA_API_KEY="$(cat ~/.config/ai-plan-value/aa-api-key)" node scripts/refresh-data.mjs --refresh-aa` and commit `data/aa-api/`.
- Read every pricing page with headless Chrome: `node scripts/check-pricing-pages.mjs --url URL --text`. Add `--click 年付` (or `Yearly`, `连续包年`) to read an annual tab.
- One-off: `chromium-browser --headless=new --disable-gpu --user-agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36" --virtual-time-budget=15000 --dump-dom URL`. Pages that never go idle (kimi.com/en/help, bigmodel.cn) hang with `--virtual-time-budget`; use the script.
- Host fails to resolve locally: look it up with `curl "https://dns.google/resolve?name=HOST&type=A"`, then `CHROME_ARGS='--host-resolver-rules=MAP HOST IP'`.
- grok.com/plans shows local currency; read USD prices from docs.x.ai/x-subscription/pricing.
- StepFun: platform.stepfun.com/step-plan (CN, ¥), platform.stepfun.ai/step-plan (global, $).

## Unknown reasons

Every `unknown` record in `BILLING_PERIODS` and `INCLUDED_CREDITS` has `reason` and `tried` (date of the last render).

| `reason` | Page state | Action |
|---|---|---|
| `blocked` | 403 / bot wall in headless Chrome | find another official page |
| `login` | figure shown only when signed in (GLM existing-subscriber tiers) | read it from a subscriber account or an official doc |
| `dns` | host does not resolve | retry with public DNS (Sources) |
| `not-stated` | page renders and does not state it | wait for the page watch to report a change |
| `js-only` | figure needs interaction `--click` cannot reproduce | read it in a browser |

## Page watch

`scripts/check-pricing-pages.mjs` renders every URL cited in both tables (deduplicated) and compares each page with `data/pricing-pages/baseline.json`.

- Chrome: `CHROME_BIN`, else `google-chrome`, `chromium-browser`, `chromium`. Extra flags: `CHROME_ARGS`. Node ≥ 22.
- Page state: `ok`, `blocked` (401 / 403 / 429 or bot wall), `login`, `dns`, `error`, `empty` (< 200 characters).
- Hash: sha256 (16 hex) of the unique, sorted lines carrying a digit and a currency, period or credit word (`$`, `¥`, `/mo`, `annual`, `年付`, `credits`, `额度` …); of the unique, sorted lines carrying a digit when none.
- A page reported `changed` or `stopped` is rendered again; it is reported only when both renders differ from the baseline (`flaky` otherwise).
- Report (stdout, `--out FILE`): `pages`, `readable` (was not `ok`, now `ok`), `changed` (hash differs), `stopped` (was `ok`, now not). Entries list the `unknown` plans citing that URL.
- Deploy workflow, scheduled runs only, after the tests, `continue-on-error`: `--issue` comments on the open "Pricing pages changed" issue or opens it.
- After updating the tables: run the workflow manually with `pricing_baseline` ticked (Actions → Refresh Data and Deploy → Run workflow). The CI runner records the baseline in USD and commits it.
- Never record the baseline locally: pages show local currency outside the US.
- The baseline keeps each page's price lines; the issue lists lines removed (−) and added (+).

## Fable cap

Fable on Claude Pro / Max / Ultra: `capShare` 0.5, `subsidyReadings { shared, own }`, own = shared × 0.5. `Tasks/mo` = fee ÷ real cost × capShare in the Shared reading.

## Markers

| Mark | Meaning |
|---|---|
| `~` before a value | derived cell: subsidy with a transfer step, estimated cost, or estimated score |
| ● ◐ ○ ◌ after the model name | row level; tooltip lists level, the 80% likely range of real cost, subsidy chain (with token mix and Agent SDK client factors), cost source, score error |
| faded row | Low or Speculative |

## Settings

| Setting | Values | Default |
|---|---|---|
| Min confidence | High, Medium, Low, Speculative | Medium |
| Cost | Point, Range | Point |
| Fable use | With other models (`shared`), Fable only (`own`) | With other models |
| Billing | Monthly, Yearly | Monthly |

The bar chart and the table both show rows at or above the Min confidence setting. Range shows `$lo–hi` for rows with σ > 0.18 and a single cost otherwise.

## URL parameters

| Parameter | Values |
|---|---|
| `conf` | `h`, `l`, `s` (`m` is the default) |
| `cost` | `range`, a max cost, or both: `cost=2,range` |
| `fable` | `own` |
| `billing` | `yearly` |
| `est` (legacy) | `0` → `h`, `h` → `m`, `hm` → `l`, `hml` → `s` |
| `extrap=1` / `nointerp=1` (legacy) | `s` / `h` |
| `noest=1` (legacy) | at most `m` |

## Data

- `entry.rel`: `level`, `sigma`, `lo`, `hi` (AA task cost, Intelligence Index, Shared); `s`; `w` and `c` per cost metric; `x` per cost metric (metric-only subsidy steps); `score { ii, agent }`; `cap`; `kind` (`published`, `measured`); `gate` (`medium` or null); `chain`; `flags`; `sd` (subsidy derived); `ce` (metrics with an estimated cost); `cl` (cost source labels).
- `entry.quotaMix[metric]`: `{ f, lo, hi }` on corrected Claude rows.
- `entry.clientFactor[metric]`: `{ f, lo, hi, k }`; the page multiplies the subsidy by `f`.
- `entry.subsidyByMode[metric]`: measured subsidy per cost metric on own-measurement rows; the page uses it instead of `subsidyMultiple`. `entry.cacheMiss[metric]`: `{ f, lo, hi, top, source, share, uncached, fallback }` on agent and turn; `entry.rel.d[metric]`: ln shift of the range centre. `entry.ownMeasurement`: `[{ file, workload, modes, subsidy, ci95, pp }]`. `stats.reliability.ownMeasurements`: files read, cells applied.
- Subscription rows: `priceUsdMonthly`; `priceUsdYearly` (annual fee ÷ 12, or null); `billingYearly` (`official`, `none`, `unknown`, `variant`); `billingOnly: "yearly"` on annual-variant rows; `hideYearly` on their monthly twins; `rel.y` (0.03) on rows with an official annual price.
- Subscription rows: `includedCredits` (`[{ kind, usdPerMonth, text, url, checked }]`); `includedCreditsStatus` (`listed`, `none`, `unknown`).
- `stats.includedCredits`: row counts per status, `unmatched` plans, `subsidyUnchanged`.
- `stats.billing`: row counts per status, `unmatched` plans, `mismatches` (stored vs official monthly price).
- `stats.chains[id]`: `steps [{k, s, t}]`, `lines` (nearest step first), `anchors`, `flags`.
- `stats.reliability`: σ tables, `sigmaBuckets`, thresholds, `levelSigmaHigh`, `highShare`, `recalDue`, `counts`, `countsByMode`, `consistency`, `unresolved`, `priorsSkipped`, `droppedRows`, `t3Harness`, `t3HarnessFit`, `sdkClient`, `calibration`, `lastDeploy`, `history`.

## Tests

`node scripts/test-site.mjs` fails when: an entry lacks `rel`; Σ step σ² ≠ rel.s²; a derived subsidy is above its anchor's level or a row above its upstream grade; an M4/M5 row is not Speculative; a High measured-kind row has a transfer, single-source or T45 / T90 step, or a data date more than 45 days old; a sampled row older than 90 days is High; Range text is not a point exactly when σ ≤ 0.18; ChatGPT Plus × GPT-6.2 Sol or Astra is not pooled, or GPT-6.1 Sol is; an S3 step does not name 2+ accounts or sources; `highShare` differs from the rows; `recalDue` fails its fixture; an expired promotion or pre-change row is listed; a failed quad or pool check has no cell to measure or still changes a range; the Priors `plans: []` records are missing; Neon is not pooled; Kimi K3.1 Pro ≠ K3 × 0.667; Fable readings are inconsistent; the Claude mix correction does not match the flag; `t3Harness` has < 5 Codex or Claude Code pairs; > 5% of Fei derived rows are unresolved; a subscription row lacks `priceUsdMonthly`; a yearly price exceeds the monthly one; a plan × model shows twice in Monthly or Yearly; the yearly subsidy ≠ subsidy × monthly ÷ yearly; a plan has no billing record; a subscription row lacks `includedCreditsStatus`; a listed credit lacks a URL or check date; Claude Max ≠ $100 or Claude Ultra ≠ $200 API credits; a subsidy changes with `includedCredits`; a plan has no included-credits record; an `unknown` record lacks a valid `reason` or `tried` date; a `listed` or `official` record lacks a URL or check date; the page-watch baseline is malformed or misses a table URL; the watch step is missing, not scheduled-only, before the tests or without `continue-on-error`; the page diff misreports readable / changed / stopped.

Tests that need history print `SKIP` until the ledger has the data:

| Test | Fails when | Needs |
|---|---|---|
| Calibration coverage | a step kind with n ≥ 15 has coverage < 60% | a kind with n ≥ 15 |
| T3 harness drift | Codex or Claude Code ratio moved more than ×1.5 since the last deploy | a previous deploy line |
| Quad fails | quad fails > last deploy's + 2 | a previous deploy line |
