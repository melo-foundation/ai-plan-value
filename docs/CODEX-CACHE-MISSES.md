# Codex cache misses on ChatGPT Plus

Status: cause found; new kit runs pending. Last updated 2026-11-30.

## Summary

- The Codex kit's agentic runs on ChatGPT Plus lost 7–27% of their API cost to cache misses within a turn. Most of it came from one kit setting: `-c web_search="disabled"`.
- With web search disabled, 12 of 328 follow-up calls in the controlled test had no cached tokens at all. With Codex's default tool list, 0 of 441 did.
- Partial misses, where a call reuses only an older part of the context, happen with any setting: 3–5% of resent tokens at medium effort.
- Kit 1.5.0 leaves web search at the Codex default. No task in the test called web search.
- The token subsidies (9.59× GPT-6.2 Sol, 9.53× GPT-6.1 Sol, 7.47× GPT-6.2 Astra) do not depend on this. The site's ChatGPT agentic figures do.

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

Kit 1.4.0, 20 tasks (`kits/codex/workload/tasks.mjs`, `TASKS_A`), Codex CLI 0.172.0, `codex exec`, medium effort, web search disabled.

| Run | Model | Date | Follow-up calls | Hit | Stale hit | Zero-cached | Miss ÷ resent | m (95% CI) |
|---|---|---|---|---|---|---|---|---|
| plus-A1 | GPT-6.2 Sol | 2026-11-27 | 529 | 42% | 51% | 7.6% | 11.6% | 27.0% (24.0–30.1) |
| plus-sol61-A1 | GPT-6.1 Sol | 2026-11-28 | 485 | 72% | 25% | 3.3% | 5.1% | 11.7% (8.7–14.9) |
| plus-astra62-A1 | GPT-6.2 Astra | 2026-11-28 | 97 | 97% | 2% | 1.0% | 2.6% | 6.7% (0.5–14.2) |

Confidence intervals are bootstrapped over turns.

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

## 5. Effect on the site

- **Token subsidies:** unaffected. They come from the four single-kind runs and the fitted token weights.
- **Agentic figures:** the ChatGPT Plus agent and turn figures add within-turn misses, which the meter does not charge. They use the shares in section 1 and are too high until the kit 1.5.0 runs replace them.
- **Fei2411's 14.9× for GPT-6.1 Sol** sets that row's range top. It comes from one 6-point reading on a whole-percent meter (`points.csv`, 2026-11-10), which replaced a 31-point reading of their own that gives about 8.6×. Our measurement of the same cell is 9.53× (9.30–9.81).

## Data

- Run results: `data/quota-measurements/chatgpt-plus-cache-misses.json` and the run files beside it.
- Report your own miss share: `node kits/misses.mjs --tool codex` (no quota).
- API billing of zero-cached calls: `node kits/codex/scripts/codex-quota.mjs api-check` (about $1 of API credit).
