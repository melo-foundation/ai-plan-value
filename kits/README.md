# Subsidy measuring kits

Download the kits and run every command from the folder:

Linux and macOS:

```sh
curl -fsSL https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz | tar -xz
cd ai-plan-value-main
```

Windows (PowerShell):

```powershell
curl.exe -fsSLo kits.tar.gz https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz
tar -xzf kits.tar.gz
cd ai-plan-value-main
```

Browser: download [main.zip](https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.zip), extract it, and open a terminal in the `ai-plan-value-main` folder.

Or paste one of these into an AI coding tool.

Standard: one run, at most 5% of a month's usage. Full: two runs, at most 10%. Your plan's own limit is in the table below.

Standard (at most 5% of a month's usage):

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/README.md, pick the kit for my plan from its table, and read the page it links; for a harness tool page, also read kits/harness/README.md. Follow them exactly. Do not edit the kit's files. If my model is "default", use the model kits/NEEDED.md names for my plan when the kit page lists it, else the kit's default model.
3. Ask me which subscription you yourself run on, then read the kit page's "Where to run" section. If you run on another subscription, run every kit command yourself. If you run on the plan being measured, run only the setup check, the smoke check and `start`, and use nothing else of that plan. If that section or `start` rules you out, give me each command that uses quota to run in a separate terminal, and read the output I paste back.
4. Run the kit page's required setup check, then the smoke check for my plan; the smoke check uses a few cents of quota. In the smoke check only a kit with a typed-in meter asks for meter readings, two of them. Whenever the kit asks for a reading, ask me and type my answer; if you cannot type into a running command, give me the command to run instead. If any step fails (e.g. `tool`, `sandbox`, `turn-calls`), show me its message and what it says to install or change, and stop: run nothing else until the smoke check passes. A skipped `meter-moved` on a whole-% meter is not a failure. If kits/status.json lists my plan as untested, show me the result and the issue link it prints so I can send it; otherwise just tell me whether it passed.
5. Run the standard measurement as the kit page's "Standard:" line defines it, after the reset-time check on that page. It can take hours; if the page gives no time, plan for several hours. On another subscription, run it and watch it; if your commands time out sooner, launch it with the kit page's `start` command for Standard instead and run `status --latest` until it ends. Then show me the result files and how to send them. On the plan being measured, launch it with the kit page's `start` command for Standard, tell me the end time it prints and that I must not use the tool or the plan until then, end with "You'll get a desktop notification when it's done.", and stop: send no further messages and do not check on it. When I later ask for the result, run `status --latest` and show me the result files and how to send them.
6. If the kit page has a `misses` command, also run it; if it prints a link, show it to me.
7. If my plan uses Codex, ask whether I have an OpenAI API key and admin key and will spend about $1 of API credit on the Codex kit page's `api-check`; if yes, run it and show me its link.
Never print, log or store my keys.
```

Full (at most 10% of a month's usage):

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/README.md, pick the kit for my plan from its table, and read the page it links; for a harness tool page, also read kits/harness/README.md. Follow them exactly. Do not edit the kit's files. If my model is "default", use the model kits/NEEDED.md names for my plan when the kit page lists it, else the kit's default model.
3. Ask me which subscription you yourself run on, then read the kit page's "Where to run" section. If you run on another subscription, run every kit command yourself. If you run on the plan being measured, run only the setup check, the smoke check and `start`, and use nothing else of that plan. If that section or `start` rules you out, give me each command that uses quota to run in a separate terminal, and read the output I paste back.
4. Run the kit page's required setup check, then the smoke check for my plan; the smoke check uses a few cents of quota. In the smoke check only a kit with a typed-in meter asks for meter readings, two of them. Whenever the kit asks for a reading, ask me and type my answer; if you cannot type into a running command, give me the command to run instead. If any step fails (e.g. `tool`, `sandbox`, `turn-calls`), show me its message and what it says to install or change, and stop: run nothing else until the smoke check passes. A skipped `meter-moved` on a whole-% meter is not a failure. If kits/status.json lists my plan as untested, show me the result and the issue link it prints so I can send it; otherwise just tell me whether it passed.
5. Run the full measurement as the kit page's "Full:" line defines it, after the reset-time check on that page. It can take hours; if the page gives no time, plan for several hours. On another subscription, run it and watch it; if your commands time out sooner, launch it with the kit page's `start` command for Full instead and run `status --latest` until it ends. Then show me the result files and how to send them. On the plan being measured, launch it with the kit page's `start` command for Full, tell me the end time it prints and that I must not use the tool or the plan until then, end with "You'll get a desktop notification when it's done.", and stop: send no further messages and do not check on it. When I later ask for the result, run `status --latest` and show me the result files and how to send them.
6. If the kit page has a `misses` command, also run it; if it prints a link, show it to me.
7. If my plan uses Codex, ask whether I have an OpenAI API key and admin key and will spend about $1 of API credit on the Codex kit page's `api-check`; if yes, run it and show me its link.
Never print, log or store my keys.
```

Run the smoke check first; it uses one short prompt and one tiny tool task (the API plan kit: one follow-up call) and gives a report to send:

| Kit | Smoke check | Report |
|---|---|---|
| Codex | `node kits/codex/scripts/codex-quota.mjs smoke --plan plus` | `kits/codex/results/smoke-codex-<date>.json` |
| Harness | `node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok"` | `kits/harness/results/smoke-<harness>-<date>.json` |
| API plan | `node kits/api-plan/scripts/api-plan.mjs smoke --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"` | `kits/api-plan/results/smoke-<provider>-<date>.json` |
| Claude Code | `node kits/claude-code/scripts/quota-probe.mjs probe --ping` | none: it prints the meters it read |

On a plan `kits/status.json` lists as untested it prints a link: open it and press Create. On a tested plan it prints `This plan is already tested; no need to send the report.` If it says the link is too long, open a [Kit check](https://github.com/melo-foundation/ai-plan-value/issues/new?template=kit-check.yml) issue and attach the report file from the table.

Claude Code: on a plan `kits/status.json` lists as untested, send the meters `probe --ping` prints in a [Kit check](https://github.com/melo-foundation/ai-plan-value/issues/new?template=kit-check.yml) issue.

[Most needed](NEEDED.md): plans ranked by need for a measurement, with the model to measure first. Measure that model if your kit's page lists it; otherwise measure the kit's default model.

[Methods](METHODS.md): where each plan's usage meter is and how a kit reads it.

Every kit stops at ±10% precision over whole task [cycles](#glossary), or at the cap in the table.

| Plans | Tool | Usage reading | Standard uses, at most | Status |
|---|---|---|---|---|
| Claude Pro, Max, Ultra, Team | [Claude Code](claude-code/README.md) | automatic | 10% of the weekly bar (12% when every arm runs on to its next tick) | Tested: Ultra (2026-11-28). Untested: Pro, Max, Team |
| ChatGPT Plus, Pro 10x, Pro 20x, Pro 500 | [Codex CLI](codex/README.md) | automatic | 10% of the weekly limit, and about 65% of one 5-hour limit | Tested: Plus (2026-11-27). Untested: Pro 10x, Pro 20x, Pro 500 |
| Google AI Pro, Ultra 5x, Ultra 20x | [Antigravity CLI](harness/antigravity.md) | automatic | 10% of the weekly limit | Untested |
| SuperGrok, X Plus, X Ultra | [Grok Build](harness/grok.md) | typed in¹ | 10% of the weekly limit | Untested |
| Droid Pro, Max | [Droid](harness/factory.md) | typed in | 10% of the 7-day window | Untested |
| Mistral Vibe Pro | [Mistral Vibe](harness/mistral.md) | typed in¹ | 4% of the monthly limit (2.5% if the meter shows decimals) | Untested |
| Kimi | [Kimi Code](harness/kimi.md) | typed in¹ | 4% of the monthly limit (2.5% if the meter shows decimals) | Untested |
| 百炼 / Qwen Token Plan | [Qwen Code](harness/qwen.md) | typed in¹ | 4% of the monthly limit (2.5% if the meter shows decimals) | Untested |
| Cursor Pro, Pro+, Ultra | [Cursor CLI](harness/cursor.md) | typed in | 2.5% of the monthly included $ | Untested |
| Devin Pro, Max | [Devin](harness/devin.md) | typed in | 10% of the weekly limit | Untested |
| Muse Code (not on the site yet) | [Muse Code](harness/muse.md) | typed in¹ | 10% of the weekly limit | Untested |
| Kimi, GLM Coding, MiniMax, 百炼 / Qwen Token Plan, DeepRelay, Ollama Cloud, Step Plan, MiMo Token Plan, OpenCode Go, OpenDesign Go (not on the site yet) | [API key, no harness](api-plan/README.md) | automatic; typed in for Kimi, Step and OpenDesign | weekly window 10%; monthly window 4% (whole-%) or 2.5% (decimal) | Untested |

¹ `--auto-meter` reads it automatically through an unofficial route.

Codex users: run `node kits/codex/scripts/codex-quota.mjs misses` (no quota) and send the [cache miss share](codex/README.md#cache-misses) of your own work once it counts 100 or more turns with follow-up calls.

Any tool: `node kits/misses.mjs --tool all` (no quota). See [Cache misses](#cache-misses).

Wanted: an OpenAI API key and admin key holder to run the [API billing check](codex/README.md#api-billing-check-needs-api-credit-about-1): `node kits/codex/scripts/codex-quota.mjs api-check` (about $1 of API credit, cap `--max-usd`). It prints whether the zero-cached calls were billed as uncached or cached.

Usage reading: automatic means the kit reads the meter itself; typed in means you read the plan's usage page when the kit asks and type the number.

Published results: [data/quota-measurements/](../data/quota-measurements/).

Send results by opening a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue with the result file attached.

## Cache misses

Uses no quota. Run:

    node kits/misses.mjs --tool all

It reads the usage fields and turn ids of your own sessions from the last 30 days (`--days N`, or `--from 2026-11-01 --to 2026-11-30`), one report per tool. It leaves out every kit's own sessions.

| `--tool` | Reads | Other folder or file |
|---|---|---|
| `codex` | `~/.codex/sessions/` | `--codex-sessions <folder>` |
| `claude-code` | `~/.claude/projects/*/*.jsonl`, subagent transcripts included | `--claude-projects <folder>` |
| `pi` | `~/.pi/agent/sessions/*/*.jsonl`, per provider | `--pi-sessions <folder>` |
| `kimi` | `~/.kimi-code/sessions/*/*/agents/*/wire.jsonl` | `--kimi-home <folder>` |
| `qwen` | `~/.qwen/projects/*/chats/*.jsonl` | `--qwen-home <folder>`, `--qwen-telemetry <file>` |
| `gemini` | `~/.gemini/tmp/*/chats/session-*.json` | `--gemini-home <folder>`, `--gemini-telemetry <file>` |
| `antigravity` | nothing: prints `skipped` | — |

Each report gives, overall, per model and per week: the within-turn miss share, the follow-up cache-write share and re-written share of resent context (tools that write to the cache), the cached share of input tokens, the uncached, cache-read, cache-write and output shares of API $, and calls per turn.

Send a tool's report only when it prints no `low sample` line, i.e. 100 or more turns with follow-up calls: open the link it prints and press Create. The reports are `kits/results/misses-<tool>-<date>.json` (`--out <file>`: all in one file). They hold counts, API $, shares and model and provider names only: no prompts, paths, session ids or turn ids.

## Glossary

**Percentage point (pp).** A percentage point is one unit of a usage meter that counts in percent, so a meter that goes from 22% to 23% has moved 1 pp. The kits report the API dollars behind each pp.

**Smoke check.** The smoke check is a short test of the kit on your plan: one short prompt, then one tiny tool task (the API plan kit: one follow-up call) and a second meter reading. It uses a few cents of quota and tells you whether a full measurement will work.

**Standard and full measurement.** The standard measurement is the run a kit page names on its "Standard:" line, and the full measurement adds the check on its "Full:" line; you send the result files of the one you ran. Anything else on the page, such as the Codex token weights, is optional.

**Arm.** An arm is one kind of workload, run on its own under its own tag. The Codex and harness kits have arm A (coding tasks) and arm B (prompts that reuse little cache), and the token-weight arms (`cache`, `input`, `output`, `reasoning`, `write`) each load mostly one kind of token.

**Set.** A set is the token-weight arms run one after another on one account. A token-weight fit needs one set, and a second set from the same or another account makes it more precise.

**Cycle.** A cycle is one pass through an arm's fixed list of tasks or calls: 20 tasks in arm A, 24 calls in the API plan kit. In arm B each task is a cycle of its own (a one-task cycle), so a precision stop in arm B needs at least 2 tasks after the first tick. The kits count whole cycles only, so every task in the list weighs the same in the result.

**Tick.** A tick is a moment when the meter's shown value goes up by one step, for example from 22% to 23% on a whole-% meter. A measurement starts at the first tick and stops at a later tick, so the usage between the two is known to the meter's step.

**Whole-% meter.** A whole-% meter shows usage in whole percent only (22%, 23%) with no decimals. On a whole-% monthly meter the kits stop at 4% of the limit; on a monthly meter that shows decimals, at 2.5%.

**Typed-in meter.** A typed-in meter is one the kit cannot read by itself. You open the plan's usage page when the kit asks and type the number you see.

**Holdout.** A holdout is a run that is kept out of a fit and used to test it. The fitted weights predict how far the holdout moved the meter, and the kit compares that prediction with the movement the meter showed.

**Within-turn miss.** A turn is one prompt and every model call the agent makes to answer it. Each follow-up call in a turn sends the conversation so far again, and the part of that resent text the provider reports as not cached is a within-turn miss; the kits price it at the uncached input rate.

**`low_precision`.** `low_precision` is a flag on a result whose run stopped at the cap before its estimate reached ±10%. The result is still valid and should be sent as it is; its interval is just wider.
