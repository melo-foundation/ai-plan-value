# Codex cache misses on ChatGPT Plus

Status: Complete. Last updated 2026-11-30.

## Summary

- The Codex kit's agentic runs on kits before 1.5.0 lost 7–27% of their API cost to cache misses within a turn. Most of it came from one kit setting: `-c web_search="disabled"`.
- With web search disabled, 12 of 328 follow-up calls in the controlled test had no cached tokens at all. With Codex's default tool list, 0 of 441 did.
- Partial misses, where a call reuses only an older part of the context, happen with any setting: 3–5% of resent tokens at medium effort.
- Kit 1.5.0 leaves web search at the Codex default. No task in the test called web search.
- Kit 1.5.0 and later runs: 0 zero-cached calls in 923 follow-up calls; m 5.8–10.6%.
- The token subsidies (9.59× GPT-6.2 Sol, 9.53× GPT-6.1 Sol, 7.47× GPT-6.2 Astra) do not depend on this. The site's ChatGPT agentic figures use the kit 1.5.0 runs.

## Definitions

- **Turn:** one task prompt and every model call Codex makes until it finishes.
- **Follow-up call:** any call in a turn after the first. It resends the turn's context so far.
- **Resent tokens** of a follow-up call: min(its input, the previous call's input).
- **Miss tokens:** resent tokens − cached tokens, at most the call's uncached input.
- **m:** miss tokens at the uncached input rate ÷ the run's API cost.
- **Miss ÷ resent:** miss tokens ÷ resent tokens. It does not depend on context size.
- **Zero-cached call:** a follow-up call with no cached tokens.
- **Stale hit:** a follow-up call whose cached tokens equal an earlier, shorter prefix of the context.

Source: Codex rollout logs in `~/.codex/sessions`, `token_usage_record` per call. Parsers: `kits/codex/scripts/rollout-fit.mjs` (`missTokens`) and `kits/lib/misses/`, checked against an independent recount.

## 1. The original kit runs

Kit 1.3.0, 20 tasks (`kits/codex/workload/tasks.mjs`, `TASKS_A`), Codex CLI 0.172.0, `codex exec`, medium effort, web search disabled.

| Run | Model | Date | Follow-up calls | Hit | Stale hit | Zero-cached | Miss ÷ resent | m (95% CI) |
|---|---|---|---|---|---|---|---|---|
| plus-A1 | GPT-6.2 Sol | 2026-11-27 | 529 | 42% | 51% | 7.6% | 11.6% | 27.0% (24.0–30.1) |
| plus-sol61-A1 | GPT-6.1 Sol | 2026-11-28 | 485 | 72% | 25% | 3.3% | 5.1% | 11.7% (8.7–14.9) |
| plus-astra62-A1 | GPT-6.2 Astra | 2026-11-28 | 97 | 97% | 2% | 1.0% | 2.6% | 6.7% (0.5–14.2) |

Confidence intervals are bootstrapped over turns.

These runs are superseded: `superseded` in `data/quota-measurements/chatgpt-plus-cache-misses.json`. They do not set the site's agent and turn figures.

## 2. Ruled out from the logs

- **Parsing:** an independent recount of plus-A1 gives 1,002,603 miss tokens, $2.005 at $2 per 1M, the same as the kit.
- **Double counting:** `token_count` deltas equal `token_usage_record` usage in all 306 rollout files. Each session has one turn and one model.
- **Errors:** no `turn_aborted`, stream error, reconnect, retry, compaction, or model or effort change events. Every task exited 0.
- **Failed tool calls:** miss ÷ resent is 12.7% after a failed command and 9.6% after a successful one (plus-A1).
- **Cache expiry:** the gap before a call, p10/p50/p90, was 2/4/30 s for misses and 2/4/35 s for hits (plus-A1).
- **Time clustering:** plus-A1's 40 zero-cached calls fall 17, 9, 8 and 6 in its four half-hours.

## 3. Controlled test

Codex CLI 0.172.0, GPT-6.2 Sol, ChatGPT Plus, 2026-11-29 and 30. One session at a time; arm order rotates per task. Tasks from `TASKS_A`. Work folders under `~/.cache/codex-misses-test-quota-runs/`.

Kit 1.4.0 settings:

```
codex exec --skip-git-repo-check --ignore-user-config --ignore-rules -s workspace-write -C <dir> -m gpt-6.2-sol \
  -c 'model_reasoning_effort="medium"' -c 'web_search="disabled"' -c sandbox_workspace_write.network_access=false \
  -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true --json - < prompt
```

Plain settings, in a folder with `git init` and one commit:

```
codex exec -s workspace-write -C <dir> -m gpt-6.2-sol [-c 'model_reasoning_effort="medium"'] --json "<prompt>"
```

Completed sessions only:

| Arm | Settings | Effort | Web search tool | Sessions | Follow-up calls | Zero-cached | Miss ÷ resent (95% CI) |
|---|---|---|---|---|---|---|---|
| a | kit 1.4.0 | medium | removed | 8 | 48 | 5 | 11.9% (7.7–17.8) |
| a2 | kit 1.4.0 | medium | removed | 20 | 95 | 2 | 3.6% (1.4–6.5) |
| d | kit 1.4.0 | default | removed | 8 | 30 | 0 | 1.6% (0.8–3.7) |
| i | plain + `web_search="disabled"` | medium | removed | 15 | 77 | 2 | 6.1% (3.5–9.4) |
| k | kit 1.4.0 | medium | removed | 16 | 78 | 3 | 4.2% (0.8–7.5) |
| b | plain | default | default | 8 | 29 | 0 | 1.3% (0.6–3.5) |
| c | plain | medium | default | 8 | 42 | 0 | 3.3% (0.7–5.6) |
| c2 | plain | medium | default | 20 | 81 | 0 | 4.6% (2.9–6.5) |
| e | plain + `--ignore-rules` | medium | default | 15 | 69 | 0 | 3.5% (2.0–5.3) |
| f | plain + `--ignore-user-config` | medium | default | 15 | 74 | 0 | 3.5% (1.9–5.5) |
| g | plain + /tmp write blocks | medium | default | 15 | 76 | 0 | 3.2% (1.7–5.2) |
| h | plain, non-git folder | medium | default | 16 | 70 | 0 | 3.2% (1.5–4.7) |

- Web search tool removed: 12 zero-cached calls in 328. Default tool list: 0 in 441.
- The only differences between the kit's starting context and the plain one are the web search tool (about 2,600 tokens in the `exec` tool description) and one line listing `/tmp` as writable. Arm g changes the second and has no zero-cached calls.
- No session in any arm called web search.
- Default effort uses about 15 reasoning tokens per call, medium about 40. At default effort, partial misses are lower (1.3–1.6%).
- 149 later sessions failed when the Plus 5-hour limit was reached and are excluded. The tests took the weekly meter from 22% to 37%.

## 4. Real use through pi

The pi agent on the same ChatGPT login, last 30 days, from `node kits/misses.mjs --tool pi`:

| Model | Resent per follow-up | Miss per follow-up | Miss ÷ resent | Zero-cached |
|---|---|---|---|---|
| GPT-5.6 Sol | 188k | 2,237 | 1.19% | 1.1% |
| GPT-6 Astra | 121k | 627 | 0.52% | 1.6% |
| GPT-5.6 Luna | 162k | 555 | 0.34% | 0.5% |

pi has no sessions on GPT-6.2 Sol or GPT-6.1 Sol, and builds its context differently from Codex.

## 5. Kit 1.5.0 runs

Same 20 tasks (`TASKS_A`), Codex CLI 0.172.0, medium effort, web search at the Codex default (no web search calls), ChatGPT Plus. plus-astra62-A2 ran on kit 1.5.1 and plus-A3 on kit 1.5.2, which change only `api-check` and the `low_precision` wording. Dates are the UTC date of the run start.

| Run | Model | Date | Follow-up calls | Zero-cached | Miss ÷ resent | m (95% CI) | Measured subsidy (95% CI) |
|---|---|---|---|---|---|---|---|
| plus-A2 | GPT-6.2 Sol | 2026-11-29 | 361 | 0 | 3.1% | 10.6% (8.4–13.1) | 11.05× (10.93–11.16) |
| plus-sol61-A2 | GPT-6.1 Sol | 2026-11-29 | 302 | 0 | 2.6% | 7.9% (5.7–9.8) | 10.20× (10.05–10.36) |
| plus-astra62-A2 | GPT-6.2 Astra | 2026-11-30 | 104 | 0 | 2.6% | 9.4% (5.1–13.1) | 8.01× (7.80–8.22) |
| plus-A3 | GPT-6.2 Astra | 2026-11-30 | 156 | 0 | 1.6% | 5.8% (3.0–8.9) | 7.89× (7.45–8.33) |

- m at list prices: GPT-6.2 Sol and GPT-6.1 Sol $2 / $0.10 / $10 per 1M input / cached / output tokens; GPT-6.2 Astra $8 / $0.40 / $40.
- Miss ÷ uncached-input $: 0.278, 0.252, 0.242, 0.161.
- Measured subsidy × (1 − m): 9.87×, 9.39×, 7.25×, 7.43×.
- plus-astra62-A2: verdict `check`, `low_precision`: stopped at the +10 pp weekly cap after 1 whole cycle; a precision stop needs 2.
- plus-A3: GPT-6.2 Astra, arm A; the tag is the kit's `start` default. Verdict `check`: `window_reset`, `not_exactly_linear`, `low_precision` (2 whole cycles at the +16 pp weekly cap, between-cycle spread ±30%, target ±10%). Its manifest predates `cacheHealth`; the values above are from `analyse` (kit 1.5.3).
- Source: kit result files, re-analysed with `codex-quota.mjs analyse --run <tag>` (kit 1.5.2; plus-A3 kit 1.5.3). Public copies: `data/quota-measurements/chatgpt-plus-<model>-agentic-a2.json`, `chatgpt-plus-gpt-6-2-astra-agentic-a3.json`.

## 6. Effect on the site

- **Token subsidies:** unchanged: 9.59× GPT-6.2 Sol (four single-kind runs), 9.53× GPT-6.1 Sol and 7.47× GPT-6.2 Astra (plus-sol61-A1 and plus-astra62-A1 with re-sent input fitted as its own kind, weight 0).
- **Agentic figures:** agent and turn figures on ChatGPT Plus and Pro × GPT-6.2 Sol, GPT-6.1 Sol, GPT-6.2 Astra use the section 5 shares: `shares[]` 0.058, 0.079, 0.094, 0.106; largest miss ÷ uncached-input $ 0.278; range top × 1.119 (1 ÷ (1 − 0.106)); factor per row × 1.03–1.06. plus-A3 lies inside the range and leaves every value unchanged.

| Row | Agent, medium (range) | Turn, medium (range) |
|---|---|---|
| ChatGPT Plus × GPT-6.2 Sol | 10.00× (9.59–10.73) | 9.89× (9.59–10.73) |
| ChatGPT Plus × GPT-6.1 Sol | 9.94× (9.53–10.66) | 9.86× (9.53–10.66) |
| ChatGPT Plus × GPT-6.2 Astra | 7.87× (7.47–8.36) | 7.73× (7.47–8.36) |
| ChatGPT Pro 10x / 20x / 500 × GPT-6.2 Sol | 20.00× (19.18–21.46) | 19.77× (19.18–21.46) |
| ChatGPT Pro 10x / 20x / 500 × GPT-6.1 Sol | 19.87× (19.06–21.33) | 19.72× (19.06–21.33) |
| ChatGPT Pro 10x / 20x / 500 × GPT-6.2 Astra | 15.73× (14.94–16.72) | 15.45× (14.94–16.72) |

- Other ChatGPT rows: σ_W 0.05 (floor; −ln(1 − 0.106) ÷ 2.563 = 0.044).
- **Fei2411's 14.9× for GPT-6.1 Sol** is shown in that row's sources and sets no value or range. It comes from one 6-point reading on a whole-percent meter (`points.csv`, 2026-11-10), which replaced a 31-point reading of their own that gives about 8.6×. Our measurement of the same cell is 9.53× (9.30–9.81).

## Data

- Run results: `data/quota-measurements/chatgpt-plus-cache-misses.json` and the run files beside it.
- Report your own miss share: `node kits/misses.mjs --tool codex` (no quota).
- API billing of zero-cached calls: `node kits/codex/scripts/codex-quota.mjs api-check` (about $1 of API credit).
