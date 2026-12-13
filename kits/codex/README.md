# Codex quota kit (ChatGPT Plus, Pro)

Measures the API dollars behind each percentage point of the Codex weekly limit on ChatGPT Plus, Pro 10x, Pro 20x and Pro 500, and the plan's monthly API value and subsidy multiple.

Run the smoke check first; it uses one short prompt and one tiny tool task and gives a report to send:

    node kits/codex/scripts/codex-quota.mjs smoke --plan plus

On Pro, pass `--plan pro-10x`, `pro-20x` or `pro-500`. On a plan `kits/status.json` lists as untested it prints a link: open it and press Create. On a tested plan it prints `This plan is already tested; no need to send the report.` The report is `kits/codex/results/smoke-codex-<date>.json`. Its work folder is `~/.cache/codex-quota-runs/smoke-<random>/`, removed when the smoke check ends.

Standard: run A ([2. Run](#2-run)), at most 10% of the weekly limit (11% to finish a cycle) and about 65% of one 5-hour limit.

Full: run A, then run B, then `compare --latest` ([2. Run](#2-run), [4. Result](#4-result)), at most 20% of the weekly limit.

[Token weights](#token-weights) and [Cache misses](#cache-misses) are optional and not part of either.

Terms (pp, arm, cycle, tick, whole-% meter, holdout, within-turn miss, `low_precision`): [glossary](../README.md#glossary).

## Requirements

- ChatGPT Plus, Pro 10x, Pro 20x or Pro 500.
- Node.js 20 or newer.
- Codex CLI (`codex`) on your `PATH`, logged in with that ChatGPT account.
- Weekly limit below 75% at the start.

## Where to run

- Run `check`, `smoke`, `run`, `start` and `api-check` where no other Codex or pi process runs, on any subscription: on Linux `smoke`, `run`, `start` and `api-check` stop with `close these first` while one does and `check` warns `close the processes listed above`; on macOS and Windows close them yourself. The Codex session that runs the command is not another one: `check` and `run` print `launched from Codex; keep it idle until the run ends`, and the result carries the `launched_from_tool` flag (info).
- Until the last run ends, use nothing else logged in with the same ChatGPT account: no other Codex session (CLI, IDE extension, desktop app, chatgpt.com Codex tasks) and no other tool.
- An AI tool on another subscription that is not Codex or pi (e.g. Claude Code on a Claude plan) may run every command.
- An AI tool on this ChatGPT account (Codex included) runs `check` and `smoke`, then `start` (Standard) or `start --full` (Full), and stays idle until the job ends.
- `start` launches run A; `start --full` launches run A, run B and `compare`. Each is one background job: a `tmux` session when tmux is installed (watch: `tmux attach -t <tag>`), else a detached process. It waits 60 s, then runs; it prints the tag, the log `kits/codex/results/runs/<tag>/run.log`, `ends by <time> (worst case)` and the `status` command, and exits. Each run is stopped (`Ctrl-C`) at its longest time in [Values](#values), plus 5 h on Plus, plus 15 min.
- Until the job ends, do not use Codex or the plan. At the end, and at a pause for a reset, it sends a desktop notification (`notify-send`, `osascript` or a PowerShell toast; else a terminal bell). `--no-notify`: none.
- `status --latest` (or `status <tag>`) reads the log and prints `running`, `finished`, `failed` or `stopped`, the step, the last log line and, once finished, the files to attach. It uses no quota.
- Without tmux or detached processes (`start` fails, or the job dies when the AI tool's command ends), the AI tool gives you each command that uses quota to run in a separate terminal.
- `misses`, `compare`, `analyse`, `weights`, `prices` and `--dry-run` use no quota and may run anywhere, Codex included.

    node kits/codex/scripts/codex-quota.mjs start
    node kits/codex/scripts/codex-quota.mjs start --full
    node kits/codex/scripts/codex-quota.mjs status --latest

## Plans

| Plan | `--plan` | Fee | Status |
|---|---|---|---|
| ChatGPT Plus | `plus` (optional) | $20 | Tested (2026-11-27) |
| ChatGPT Pro 10x | `pro-10x` (required) | $100 | Untested |
| ChatGPT Pro 20x | `pro-20x` (required) | $200 | Untested |
| ChatGPT Pro 500 | `pro-500` (required) | $500 | Untested |

Pass `--plan` on Pro: its `plan_type` (`pro`, `prolite` or `promax`) does not name the tier. A `--plan` that does not match the account's `plan_type` stops the run after the first ping.

## Values

Defaults with GPT-6.2 Sol, medium effort. The measurement starts at the first weekly tick and counts whole workload cycles: 20 tasks in run A; in run B each task is a one-task cycle. It stops at a weekly tick after a completed cycle when the whole-cycle estimate is within ±10% (2+ cycles), or at the cap: +10 pp of the weekly limit, plus up to 1 pp to finish a cycle. A cycle that would not end within that 1 pp is cut at the cap; the estimate is then the one at the last tick after a completed cycle, flagged `low_precision`. A run also stops at `--max-hours` (A 3, B 2) once the weekly meter has moved 3 points.

| Measurement | Weekly limit used |
|---|---|
| Standard (run A) | about 10 pp, at most 11 pp |
| Full (runs A and B) | about 20 pp, at most 22 pp |

| Plan | Tasks at a time, A | Longest time, A | Tasks at a time, B | Longest time, B | Longest time, A and B back to back |
|---|---|---|---|---|---|
| Plus | 1 | 3 h 15 min | 1 | 2 h 15 min | 5 h 30 min |
| Pro 10x | 5 | 3 h 15 min | 6 | 2 h 15 min | 5 h 30 min |
| Pro 20x | 6 | 3 h 15 min | 6 | 2 h 15 min | 5 h 30 min |
| Pro 500 | 6 | 4 h 5 min | 6 | 4 h 40 min | 8 h 45 min |

Longest times include the 14 min of idle checks of each run. `run --dry-run` prints the tasks at a time, the longest time and the API value of a run for your plan and `--model`.

If the 5-hour limit reaches 95% (Plus), the run pauses until its reset and prints the time. Each pause adds up to 5 h: up to 5 h to run A or run B, and up to 10 h to A and B back to back.

Plus reference runs, 2026-11-27: run A used +10% of the weekly limit in 93 min (4 cycles, `low_precision`); run B used +6% in 43 min (±10% reached before the cap).

`Model: default` in the prompt below means the kit's default model, `gpt-6.2-sol`. The kit runs Codex with `--ignore-user-config`: the model, effort and other settings in your Codex config do not apply.

## 1. Set up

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

Standard (at most 10% of the weekly limit):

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
7. If the kit page has a billing check for my tool's provider, ask whether I have an API key for that provider (and an admin key if the page asks for one) and will spend about $1 of API credit; if yes, run it and show me its link, also when it fails.
Never print, log or store my keys.
```

Full (at most 20% of the weekly limit):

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
7. If the kit page has a billing check for my tool's provider, ask whether I have an API key for that provider (and an admin key if the page asks for one) and will spend about $1 of API credit; if yes, run it and show me its link, also when it fails.
Never print, log or store my keys.
```

Required: check the setup; it must end with `ok` (Pro: add `--plan pro-20x` or your tier):

    node kits/codex/scripts/codex-quota.mjs check

Optional: run the kit's tests (about 30 s, no quota):

    node --test kits/codex/test/*.test.mjs

Optional: print the commands and the tag the run will use, without spending quota:

    node kits/codex/scripts/codex-quota.mjs run --arm A --dry-run

Its `tag` line shows the next free tag, e.g. `plus-A1 (free)`, or `plus-A2 (free)` after an earlier run.

## 2. Run

Close every other Codex session (CLI, IDE extension, desktop app, chatgpt.com Codex tasks) and every other tool logged in with the same ChatGPT account until the last run ends.

Before each run, run `check` and read its `weekly reset … · in …` line (no line: run the smoke check first). Start the run only if the reset is further away than the run's longest time in [Values](#values); on Plus add 5 h per run for the 5-hour pause.

Run A (standard and full):

    node kits/codex/scripts/codex-quota.mjs run --arm A

Then run B (full only):

    node kits/codex/scripts/codex-quota.mjs run --arm B

On Pro, add your tier, e.g. `--plan pro-20x`.

Each run takes the next free tag of its plan and arm (`plus-A1`, then `plus-A2`, …; Pro 20x: `pro-20x-A1`) and prints it with its result file on its first lines (`run <tag> · …`, `result <file>`) and its last line (`run <tag> · result <file>`).

Press `Ctrl-C` once to stop after the current tasks and analyse up to that point; press it again to quit at once.

Task folders: `~/.cache/codex-quota-runs/<tag>/`. Logs and manifest: `kits/codex/results/runs/<tag>/`. Result: `kits/codex/results/<tag>.json`.

With `--tag <tag>`, if any of the three exists, `run` stops with `run <tag> exists: pass --tag <free tag>`: pass the tag it names, or add `--overwrite` to delete all three and run the tag again.

## 3. Watch

One line per task:

    14:02 r1-lru           exit 0       calls  18  $  0.412  5h 6%  weekly 22%  +3/10 pp  ±12.1% (3 steps, weekly)  cap in ~50 min

Plans without a 5-hour window show no `5h` column.

| You see | Do |
|---|---|
| `calls` above 0 and `$` rising | nothing |
| `exit` not 0 three times in a row | the run stops; send the `stderr` lines with your result |
| weekly not moving after 10 tasks (Plus) or 40 tasks (Pro) | press `Ctrl-C` and send the output |
| `low precision: ±x% at the stop` | send the result as is |

## 4. Result

Each run writes `kits/codex/results/<tag>.json` and prints a summary. Full measurement: compare the newest A and B results of the plan and model:

    node kits/codex/scripts/codex-quota.mjs compare --latest

It prints the two result files it used (`A …`, `B …`) and the compare file it wrote (`wrote kits/codex/results/compare-<A tag>-vs-<B tag>.json`). On Pro add `--plan pro-20x`; for another model add `--model <slug>`.

To analyse a run again, with the tag the run printed:

    node kits/codex/scripts/codex-quota.mjs analyse --run <tag>

| Line | Value |
|---|---|
| `weekly … $x/pp (95% fit precision for this workload lo–hi)` | API $ per 1% of the weekly limit; the interval is the fit's precision on this workload's token mix and leaves out the workload effect |
| `whole cycles N × 20 tasks … $x/pp (…, with between-cycle spread lo–hi)` | API $ per 1% from the first weekly tick to the last tick after a completed cycle; the interval adds the cycle-to-cycle spread |
| `whole cycles: no complete cycle after the first tick` | rerun with a larger `--max-pct` |
| `monthly API value` | 100 × weekly $/pp × 4 |
| `subsidy` | monthly API value ÷ the plan's fee |
| `measured ÷ site` or `measured ÷ upstream` | your multiple ÷ the site's multiple for the model on your plan; `upstream` (Fei2411 or Priors) where the site row is our own measurement |
| `verdict` | `clean`, `check` (warnings) or `contaminated` (errors) |
| compare `verdict` | `price-proportional`, `not price-proportional` or `inconclusive` |

## Token weights

Optional; not part of the standard or full measurement. Measures the meter's weight for uncached input, cached input, visible output and reasoning, each relative to its API price (uncached input = 1), on the 5-hour and weekly windows.

A set is the four arms run one after another on one account. Start each arm with the 5-hour limit at 55% or less, and with the weekly reset further away than the arm's time below:

    node kits/codex/scripts/codex-quota.mjs run --arm cache --set plus1
    node kits/codex/scripts/codex-quota.mjs run --arm input --set plus1
    node kits/codex/scripts/codex-quota.mjs run --arm output --set plus1
    node kits/codex/scripts/codex-quota.mjs run --arm reasoning --set plus1

Fit them with the tags the runs printed, with your A and B runs (or A alone) as holdouts:

    node kits/codex/scripts/codex-quota.mjs weights --runs plus-cache1,plus-input1,plus-output1,plus-reasoning1,plus-A1,plus-B1

Runs kept in another folder: add `--runs-dir <folder holding <tag>/manifest.json>`. The result is `kits/codex/results/weights-<plan>-<model>.json`; send it. `weights` needs one set. A second set is optional: run the four arms again with `--set plus2`, then list all eight runs in `weights`.

Each arm stops at +8 pp of the 5-hour limit, plus up to 1 pp to finish a cycle, cap only. Without a 5-hour limit (Pro) it stops at +3 pp of the weekly limit, plus up to 1 pp to finish a cycle. `--arm-points N` sets the points.

| Plan | Per arm | Per set |
|---|---|---|
| Plus | +8% of the 5-hour limit, ≈ +1.3% of the weekly limit | ≈ +5.7% of the weekly limit, idle checks included |
| Pro | +3% of the weekly limit | +12% of the weekly limit |

Plus, GPT-6.2 Sol:

| Arm | Calls | Effort | Tasks at a time | Takes |
|---|---|---|---|---|
| `cache` | one ≈ 40k-token first message per stream, then `codex exec resume` with a one-word question | low | 2 | ≈ 4 min (plus-cache1: 26 points in 13 min) |
| `input` | a unique ≈ 30k-token prompt, one-word answer | low | 1 | ≈ 1.1 h (plus-input1: 18 points in 2.5 h) |
| `output` | a short prompt for 400 numbered lines | low | 3 | no real run yet |
| `reasoning` | a short puzzle, number-only answer | high | 3 | no real run yet |

Add 14 min of idle checks to each arm. `run --arm <arm> --dry-run` prints the commands, the stop and the set.

To pool result files from several accounts or contributors (one or more sets each):

    node kits/codex/scripts/codex-quota.mjs weights --pool weights-a.json,weights-b.json

The result is `kits/codex/results/weights-<plan>-<model>-pooled.json`.

| Line | Value |
|---|---|
| `<window> · … $x/pp at weight 1` | API $ per 1% of the window at API prices |
| `cached input 2.95 (95% lo–hi)` | meter weight ÷ API price |
| `holdout plus-A1 predicted ÷ measured` | the run's meter use predicted from the weights ÷ measured; 1 inside the interval passes |
| `at API prices` | the same ratio with every weight 1 |
| `5h ÷ weekly` | weight on the 5-hour window ÷ weight on the weekly window; `same weights` when every interval contains 1 |
| `pooled <window> · N sets` | weights averaged over sets; 95% interval from the between-set spread |
| `pooled <window> · 1 set (single_set)` | one set; 95% interval widened by an assumed 3% arm-level spread |
| `subsidy by mix` | subsidy of the `3:1` (3 input : 1 output tokens), `aa` (run B's mix) and `agentic` (run A's mix) token mixes, from each holdout's measured subsidy |
| `precision target ±10% · N sets · reached` | 2+ sets pooled and one pooled window's widest interval (scale or weight) within ±10% |
| `<window> worst ±x%` | the widest pooled 95% interval on that window, scale or weight |

| Message or flag | Do |
|---|---|
| `cached N% of input: below 80%` (cache arm) | press `Ctrl-C`, rerun with `--cache-mode fresh` |
| `cache_low` | same |
| `run <tag> not found` | pass `--runs-dir <folder holding <tag>/manifest.json>` |
| `5h at N%: start a weight arm at 55% or less` | run after the 5-hour reset |
| `run_short`, `window_unusable` (warning or error) | rerun that arm with `--arm-points 12` |
| `window_unusable` (info, weekly) | send the result as is |
| `single_set`, `arm_low_precision`, `precision … not reached` | send the result as is |
| `results on different plans` or `models` | pool one plan and model at a time |
| arms of one set with different `set` ids | pass `--set <id>` to `weights` |
| `arm_impure`, `holdout_miss`, `windows_differ`, `weight_unidentified` | send the result as is |
| `run_contaminated` | rerun that arm |

`weights --fit plus-A1` fits the `within-turn miss` weight from run A. Without it the weight is held at 0 and flagged `miss_weight_held`; send the result as is. Every run in the result lists `misses` (tokens, API $, share of API $).

To read rollouts straight from the sessions folder:

    node kits/codex/scripts/codex-quota.mjs analyse --dir ~/.codex/sessions --root ~/.cache/codex-quota-runs/plus-A1 --plan plus

## Cache misses

Optional; not part of the standard or full measurement. Uses no quota and may run anywhere, Codex included. Run:

    node kits/codex/scripts/codex-quota.mjs misses

It reads your Codex sessions from the last 30 days (`--days N`, or `--from 2026-11-01 --to 2026-11-30`) and prints the within-turn cache miss share and the cached share of input tokens, overall, per model, per effort and per week. It leaves out every kit session, smoke checks included: any session whose folder is under `~/.cache/codex-quota-runs/` or a run's task folder.

Send the report only when it prints no `low sample` line, i.e. 100 or more turns with follow-up calls (turns where Codex made 2 or more model calls). Below 100 it prints `low sample: N turns with follow-up calls, 100 needed; use Codex for more agentic work, or pass a larger --days, and run misses again`, flags the report `low_sample` and prints no link. Otherwise open the link it prints and press Create.

The report is `kits/codex/results/misses-<date>.json`. It holds counts, API $, shares, model and effort names and plan type only: no prompts, paths, session ids or account ids.

| Message | Do |
|---|---|
| `no Codex sessions folder` | run `codex` once, or pass `--sessions-dir <folder>` |
| `no Codex turns with turn ids in this period` | update the Codex CLI, use it, and run `misses` again |
| `low sample: N turns with follow-up calls, 100 needed; …` | use Codex for more agentic work, or pass a larger `--days`, and run `misses` again |
| `Open this link and attach …` | open the link and attach `misses-<date>.json` |

## Billing check (needs API credit, about $1)

Billing check status: Untested

Optional; uses no ChatGPT quota. Needs an OpenAI API key with credit (OpenAI's minimum top-up is $10) and an admin key of the same organization (platform.openai.com/settings/organization/admin-keys, organization owners only). Method: a, the organization usage API (usage in 1-minute buckets, delay undocumented; costs in whole UTC days). Close every other Codex session, then run:

    OPENAI_API_KEY=sk-... OPENAI_ADMIN_KEY=sk-admin-... node kits/codex/scripts/codex-quota.mjs billing-check

PowerShell: `$env:OPENAI_API_KEY="sk-..."; $env:OPENAI_ADMIN_KEY="sk-admin-..."; node kits/codex/scripts/codex-quota.mjs billing-check`. `api-check` is the same command.

It runs 4 rounds of 5 arm-A tasks (`--rounds N`, 1–20, about $0.25–0.33 a round) with web search disabled, in a temporary Codex home logged in with the key (`CODEX_HOME=<temp>`, `codex login --with-api-key`); your own `~/.codex` login and sessions are not touched, and every other command keeps your ChatGPT login. It stops past `--max-usd` (default 1) of usage at list prices and writes `kits/codex/results/api-check-<date>.json` (counts only).

It prints one line: `zero-cached calls billed as uncached`, `billed as cached` or `undetermined (<reason>)`, then the number of zero-cached calls, their resent tokens and their billed $. Then one line for the total and for each token kind (uncached input, cache read, output incl. reasoning): `matches`, `billed higher +N%`, `billed lower -N%` or `undetermined (<reason>)`, at ±5% of the batch's logged $. Open the link it prints and press Create.

| Message | Do |
|---|---|
| `set OPENAI_API_KEY` | set it to an API key with credit |
| `set OPENAI_ADMIN_KEY` | set it to an admin key of the key's organization; `--no-org` runs without it (verdict `undetermined (no_admin_key)`) |
| `undetermined (no_zero_cached_calls)` | run `api-check --rounds 8` |
| `undetermined (other_usage_in_window)` | stop other use of the organization's API keys and run `api-check` again |
| `undetermined (usage_error)` | check the admin key and send the report as is |
| `not logged in with an API key` | update the Codex CLI and run `api-check` again |
| `close these first` | close the listed Codex or pi processes |
| `stopReason` `max_usd` | send the report as is |
| `the rollouts carry a ChatGPT plan_type` | do not send the report; send the console output instead |

## When it fails

| Message or flag | Do |
|---|---|
| `check`: `codex not found` | install the Codex CLI or pass `--codex <path>` |
| `start`: `close these first: …` | close the listed Codex or pi sessions, then `start` again |
| `status`: `<tag> · failed` | look up the reason on its `ended` line in this table, fix it, then `start` again |
| `status`: `the job stopped without a DONE marker` | read the log it names; `start` again |
| `check`: `no ~/.codex/sessions` | run `codex` once and log in |
| `check`: `close the processes listed above` | close them and run `check` again |
| `check`: `weekly reset passed since the last reading` | run the smoke check, then `check` again |
| `smoke`: `close these first (or pass --force)` | close the other Codex sessions and run `smoke` again |
| `smoke`: `tool`, `sandbox` or `turn-calls` fails | install or change what the step's reason names, then run `smoke` again |
| `smoke`: `partly` or `fails` | send the report if it prints a link |
| `plan_type pro is one of …: pass --plan` | add `--plan pro-10x`, `pro-20x` or `pro-500` |
| `--plan … does not match plan_type …` | log in with the account for that plan, or fix `--plan` |
| `plan_type … is not a plan this kit measures` | log in with a Plus or Pro account |
| `ChatGPT Business: no monthly fee in scripts/billing-periods.mjs` | add a `ChatGPT Business` record to `scripts/billing-periods.mjs` |
| `weekly at N%: +X pp would pass 85%` | run after the weekly reset, or pass a smaller `--max-pct` |
| `--target-pp is gone` | drop `--target-pp`; use `--max-pct` or `--precision` |
| `--window is gone` | drop `--window` |
| `low_precision` | send the result as is |
| `run <tag> exists: pass --tag <free tag>` | pass the `--tag` it names, or `--overwrite` to delete that run and start it again |
| `no price for <model>` | run the `prices` command it prints |
| `meter_jump`, `meter_moved_idle` | close everything else using the account; rerun |
| `other_codex_session` | close that session; rerun |
| `window_reset` on weekly | rerun inside one week |
| `window_unusable` on weekly | rerun with a larger `--max-pct` or `--max-hours` |
| `window_missing` | send the result as is |
| `plan_mismatch`, `plan_unknown`, `plan_ambiguous` | analyse again with the right `--plan` |
| `credits` | rerun after the weekly reset |
| `model_mismatch`, `effort_mismatch`, `effort_unrecorded` | send the result as is |
| `cache_loss` | send the result as is |

## Options

| Option | Values | Default |
|---|---|---|
| `--arm` | `A`, `B`, `cache`, `input`, `output`, `reasoning` | none |
| `--cache-mode` | `resume`, `fresh` | `resume` |
| `--plan` | `plus`, `pro-10x`, `pro-20x`, `pro-500` | from `plan_type`; required on Pro |
| `--model` | `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6-astra` | `gpt-6.2-sol` |
| `--tag` | letters, digits, `.` `_` `-` | first free `<plan>-<arm>N`, e.g. `plus-A1` |
| `--precision` | 95% half-width ÷ estimate of weekly $/pp to stop at | 0.1 |
| `--max-pct` | weekly points since the start | 10 |
| `--max-hours` | hours; applies once the weekly meter has moved 3 points | A 3, B 2; token-weight arms: no hours stop |
| `--parallel` | tasks at a time, 1–6 | per plan: see Values and Token weights |
| `--ceiling-pct` | weekly % never to pass | 85 |
| `--effort` | `low`, `medium`, `high`, `xhigh`, `max` | `medium`; `cache`, `input`, `output`: `low`; `reasoning`: `high` |
| `--idle-min` | minutes | 5 |
| `--settle-min` | minutes | 2 |
| `--task-timeout-min` | minutes | 25 |
| `--codex` | path | `codex` |
| `--force` | start with other Codex processes open | off |
| `--overwrite` | delete the run, work folder and result of a used `--tag` and start it again | off |
| `--dry-run` | print commands only | off |

`compare` takes two result files, or `--latest` with `--plan` (default: the plan of the newest A or B result) and `--model` (default `gpt-6.2-sol`), and `--out <file>`.

`analyse` also takes `--dir <folder of rollout-*.jsonl, searched recursively>` or `--from <ISO> --to <ISO>`, with `--root <dir>`, `--plan`, `--model`, `--effort`, `--out <file>`.

`weights` takes `--runs <tags or folders>`, `--holdout <tags>` (default: every run that is not a token-weight arm), `--fit <tags>` (runs to fit that are not token-weight arms), `--runs-dir <folders>`, `--sessions-dir <folder>` (default `~/.codex/sessions`), `--plan`, `--model`, `--boot` (400), `--seed` (1), `--out <file>`.

Prices come from the live site data; `kits/codex/prices.json` is the offline fallback. Refresh it:

    node kits/codex/scripts/codex-quota.mjs prices

## Send your result

Open a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue and attach:

- Standard: the file on run A's `result` line.
- Full: the files on run A's and run B's `result` lines, and the file on the `wrote` line of `compare --latest`.

After a token-weight fit, also attach `kits/codex/results/weights-<plan>-<model>.json`.
