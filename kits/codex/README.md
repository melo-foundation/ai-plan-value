# Codex quota kit (ChatGPT Plus, Pro)

Measures the API dollars behind each percentage point of the Codex weekly limit on ChatGPT Plus, Pro 10x, Pro 20x and Pro 500, and the plan's monthly API value and subsidy multiple.

Run the smoke check first; it uses one short prompt and one tiny tool task and gives a report to send:

    node kits/codex/scripts/codex-quota.mjs smoke --plan plus

On Pro, pass `--plan pro-10x`, `pro-20x` or `pro-500`. Open the link it prints and press Create. The report is `kits/codex/results/smoke-codex-<date>.json`.

## Requirements

- ChatGPT Plus, Pro 10x, Pro 20x or Pro 500.
- Node.js 20 or newer.
- Codex CLI (`codex`) on your `PATH`, logged in with that ChatGPT account.
- Weekly limit below 75% at the start.
- A plain terminal, not one inside Codex, Claude Code or an IDE agent.

## Plans

| Plan | `--plan` | Fee | Status |
|---|---|---|---|
| ChatGPT Plus | `plus` (optional) | $20 | Tested (2026-11-27) |
| ChatGPT Pro 10x | `pro-10x` (required) | $100 | Untested |
| ChatGPT Pro 20x | `pro-20x` (required) | $200 | Untested |
| ChatGPT Pro 500 | `pro-500` (required) | $500 | Untested |

Pass `--plan` on Pro: its `plan_type` (`pro`, `prolite` or `promax`) does not name the tier. A `--plan` that does not match the account's `plan_type` stops the run after the first ping.

## Values

Defaults with GPT-6.2 Sol, medium effort. The measurement starts at the first weekly tick and counts whole workload cycles (run A: 20 tasks; run B: 1). It stops at a weekly tick after a completed cycle when the whole-cycle estimate is within ±10% (2+ cycles), or at +10% of the weekly limit (whole-% meter; +5% if the meter shows decimals). At the cap it finishes the current cycle if that ends within +1%, else stops; the estimate is then the one at the last tick after a completed cycle, flagged `low_precision`. A run also stops at `--max-hours` once the weekly meter has moved 3 points.

| Plan | Run | Uses | Tasks at a time | Takes |
|---|---|---|---|---|
| Plus | A | +10% of the weekly limit; 4 cycles, `low_precision` | 1 | 93 min (2026-11-27 run, replayed) |
| Plus | B | +6%; ±10% reached | 1 | 43 min plus any 5-hour pause (2026-11-27 run, replayed) |
| Pro 10x | A | up to +11% | 5 | unknown until the first real run |
| Pro 10x | B | up to +11% | 6 | unknown until the first real run |
| Pro 20x | A | up to +11% | 6 | unknown until the first real run |
| Pro 20x | B | up to +11% | 6 | unknown until the first real run |
| Pro 500 | A | up to +11% | 6 | unknown until the first real run |
| Pro 500 | B | up to +11% | 6 | unknown until the first real run |

Add 14 min of idle checks to each run. `run --dry-run` prints the stop rule, tasks at a time and the most time and API value a run can take for your plan and `--model`.

If the 5-hour limit reaches 95%, the run pauses until its reset and prints the time.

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

Or paste this into an AI coding tool:

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/codex/README.md and follow it exactly. Do not edit the kit's files.
3. Run the smoke check for my plan: one short prompt, one tiny tool task and a second meter reading; it takes a little longer and uses a few cents of quota. When it asks for a meter reading, ask me; it may ask twice. If a step fails (e.g. `tool`, `sandbox`, `turn-calls`), show me its message and what it says to install or change, and do not start a full run until the smoke check passes. A skipped `meter-moved` on a whole-% meter is not a failure. If kits/status.json lists my plan as untested, show me the result and the issue link it prints so I can send it; otherwise just tell me whether it passed.
4. Ask me which subscription you yourself run on. If it is the plan being measured, stop and give me the full-run command to run in a separate terminal. Otherwise run the full measurement, then show me the result file and how to send it.
5. If I use Codex for coding, also run `misses` and show me its report link.
Never print, log or store my keys.
```

Check the setup; it must end with `ok` (Pro: add `--plan pro-20x` or your tier):

    node kits/codex/scripts/codex-quota.mjs check

Run the kit's tests:

    node --test kits/codex/test/*.test.mjs

Print the commands without spending quota:

    node kits/codex/scripts/codex-quota.mjs run --arm A --dry-run

## 2. Run

Close every other Codex session (CLI, IDE extension, desktop app, chatgpt.com Codex tasks) and every other tool logged in with the same ChatGPT account until both runs end.

Run A first:

    node kits/codex/scripts/codex-quota.mjs run --arm A --tag plus-A1

Then run B:

    node kits/codex/scripts/codex-quota.mjs run --arm B --tag plus-B1

On Pro, add your tier and name the tags after it:

    node kits/codex/scripts/codex-quota.mjs run --arm A --plan pro-20x --tag pro20-A1
    node kits/codex/scripts/codex-quota.mjs run --arm B --plan pro-20x --tag pro20-B1

Press `Ctrl-C` once to stop after the current tasks and analyse up to that point; press it again to quit at once.

Task folders: `~/.cache/codex-quota-runs/<tag>/`. Logs and manifest: `kits/codex/results/runs/<tag>/`.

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

Each run writes `kits/codex/results/<tag>.json` and prints a summary. Compare the two runs:

    node kits/codex/scripts/codex-quota.mjs compare kits/codex/results/plus-A1.json kits/codex/results/plus-B1.json

This writes `kits/codex/results/compare-plus-A1-vs-plus-B1.json`.

To analyse a run again:

    node kits/codex/scripts/codex-quota.mjs analyse --run plus-A1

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

Measures the meter's weight for uncached input, cached input, visible output and reasoning, each relative to its API price (uncached input = 1), on the 5-hour and weekly windows.

One set is the four arms run one after another on one account. Start each arm with the 5-hour limit at 55% or less:

    node kits/codex/scripts/codex-quota.mjs run --arm cache --tag plus-cache1 --set plus1
    node kits/codex/scripts/codex-quota.mjs run --arm input --tag plus-input1 --set plus1
    node kits/codex/scripts/codex-quota.mjs run --arm output --tag plus-output1 --set plus1
    node kits/codex/scripts/codex-quota.mjs run --arm reasoning --tag plus-reasoning1 --set plus1

Fit them, with your A and B runs as holdouts:

    node kits/codex/scripts/codex-quota.mjs weights --runs plus-cache1,plus-input1,plus-output1,plus-reasoning1,plus-A1,plus-B1

Runs kept in another folder: add `--runs-dir <folder holding <tag>/manifest.json>`. The result is `kits/codex/results/weights-<plan>-<model>.json`; send it. One set is required. A second set is optional: run the four arms again with new tags and `--set plus2`, then list all eight runs in `weights`.

Each arm stops at +8% of the 5-hour limit (+1% to finish a cycle), cap only. Without a 5-hour limit (Pro) it stops at +3% of the weekly limit. `--arm-points N` sets the points.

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
| `cached N% of input: below 80%` (cache arm) | press `Ctrl-C`, rerun with `--cache-mode fresh` and a new `--tag` |
| `cache_low` | same |
| `run <tag> not found` | pass `--runs-dir <folder holding <tag>/manifest.json>` |
| `5h at N%: start a weight arm at 55% or less` | run after the 5-hour reset |
| `run_short`, `window_unusable` (warning or error) | rerun that arm with `--arm-points 12` and a new `--tag` |
| `window_unusable` (info, weekly) | send the result as is |
| `single_set`, `arm_low_precision`, `precision … not reached` | send the result as is |
| `results on different plans` or `models` | pool one plan and model at a time |
| arms of one set with different `set` ids | pass `--set <id>` to `weights` |
| `arm_impure`, `holdout_miss`, `windows_differ`, `weight_unidentified` | send the result as is |
| `run_contaminated` | rerun that arm with a new `--tag` |

`weights --fit plus-A1` fits the `within-turn miss` weight from run A. Without it the weight is held at 0 and flagged `miss_weight_held`; send the result as is. Every run in the result lists `misses` (tokens, API $, share of API $).

To read rollouts straight from the sessions folder:

    node kits/codex/scripts/codex-quota.mjs analyse --dir ~/.codex/sessions --root ~/.cache/codex-quota-runs/plus-A1 --plan plus

## Cache misses

Uses no quota. Run:

    node kits/codex/scripts/codex-quota.mjs misses

It reads your Codex sessions from the last 30 days (`--days N`, or `--from 2026-11-01 --to 2026-11-30`), leaves out the kit's own runs, and prints the within-turn cache miss share overall, per model, per effort and per week. Open the link it prints and press Create.

The report is `kits/codex/results/misses-<date>.json`. It holds counts, API $, shares, model and effort names and plan type only: no prompts, paths, session ids or account ids.

| Message | Do |
|---|---|
| `no Codex sessions folder` | run `codex` once, or pass `--sessions-dir <folder>` |
| `no Codex turns with turn ids in this period` | update the Codex CLI, use it, and run `misses` again |
| `Open this link and attach …` | open the link and attach `misses-<date>.json` |

## API billing check (needs API credit, about $0.30)

Needs an OpenAI API key with credit. Close every other Codex session, then run:

    OPENAI_API_KEY=sk-... node kits/codex/scripts/codex-quota.mjs api-check

PowerShell: `$env:OPENAI_API_KEY="sk-..."; node kits/codex/scripts/codex-quota.mjs api-check`.

It runs 5 arm-A tasks in a temporary Codex home logged in with the key (`CODEX_HOME=<temp>`, `codex login --with-api-key`); your own `~/.codex` login and sessions are not touched, and every other command keeps your ChatGPT login. It stops past `--max-usd` (default 1) and writes `kits/codex/results/api-check-<date>.json` (counts only). Open the link it prints and press Create.

With `OPENAI_ADMIN_KEY` set to an organization admin key, it also reads the organization's usage and costs for the run.

| Message | Do |
|---|---|
| `set OPENAI_API_KEY` | set it to an API key with credit |
| `not logged in with an API key` | update the Codex CLI and run `api-check` again |
| `close these first` | close the listed Codex or pi processes |
| `stopReason` `max_usd` | send the report as is |
| `the rollouts carry a ChatGPT plan_type` | do not send the report; send the console output instead |

## When it fails

| Message or flag | Do |
|---|---|
| `check`: `codex not found` | install the Codex CLI or pass `--codex <path>` |
| `check`: `no ~/.codex/sessions` | run `codex` once and log in |
| `check`: `close the processes listed above` | close them and run `check` again |
| `smoke`: `close these first (or pass --force)` | close the other Codex sessions and run `smoke` again |
| `smoke`: `tool`, `sandbox` or `turn-calls` fails | install or change what the step's reason names, then run `smoke` again |
| `smoke`: `partly` or `fails` | send the report as is |
| `plan_type pro is one of …: pass --plan` | add `--plan pro-10x`, `pro-20x` or `pro-500` |
| `--plan … does not match plan_type …` | log in with the account for that plan, or fix `--plan` |
| `plan_type … is not a plan this kit measures` | log in with a Plus or Pro account |
| `ChatGPT Business: no monthly fee in scripts/billing-periods.mjs` | add a `ChatGPT Business` record to `scripts/billing-periods.mjs` |
| `weekly at N%: +X pp would pass 85%` | run after the weekly reset, or pass a smaller `--max-pct` |
| `--target-pp is gone` | drop `--target-pp`; use `--max-pct` or `--precision` |
| `--window is gone` | drop `--window` |
| `low_precision` | send the result as is |
| `run <tag> exists` | pick another `--tag` |
| `no price for <model>` | run the `prices` command it prints |
| `meter_jump`, `meter_moved_idle` | close everything else using the account; rerun with a new `--tag` |
| `other_codex_session` | close that session; rerun with a new `--tag` |
| `window_reset` on weekly | rerun inside one week |
| `window_unusable` on weekly | rerun with a larger `--max-pct` or `--max-hours` |
| `window_missing` | send the result as is |
| `plan_mismatch`, `plan_unknown`, `plan_ambiguous` | analyse again with the right `--plan` |
| `credits` | rerun after the weekly reset |
| `model_mismatch`, `effort_mismatch`, `effort_unrecorded` | send the result as is |

## Options

| Option | Values | Default |
|---|---|---|
| `--arm` | `A`, `B`, `cache`, `input`, `output`, `reasoning` | none |
| `--cache-mode` | `resume`, `fresh` | `resume` |
| `--plan` | `plus`, `pro-10x`, `pro-20x`, `pro-500` | from `plan_type`; required on Pro |
| `--model` | `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.2-astra`, `gpt-6-astra` | `gpt-6.2-sol` |
| `--tag` | letters, digits, `.` `_` `-` | `<date>-<arm>` |
| `--precision` | 95% half-width ÷ estimate of weekly $/pp to stop at | 0.1 |
| `--max-pct` | weekly points since the start | 10 (whole-% meter), 5 (decimal readings) |
| `--max-hours` | hours; applies once the weekly meter has moved 3 points | A 3, B 2, token-weight arms 2 |
| `--parallel` | tasks at a time, 1–6 | per plan: see Values and Token weights |
| `--ceiling-pct` | weekly % never to pass | 85 |
| `--effort` | `low`, `medium`, `high`, `xhigh`, `max` | `medium`; `cache`, `input`, `output`: `low`; `reasoning`: `high` |
| `--idle-min` | minutes | 5 |
| `--settle-min` | minutes | 2 |
| `--task-timeout-min` | minutes | 25 |
| `--codex` | path | `codex` |
| `--force` | start with other Codex processes open, or reuse a tag | off |
| `--dry-run` | print commands only | off |

`analyse` also takes `--dir <folder of rollout-*.jsonl, searched recursively>` or `--from <ISO> --to <ISO>`, with `--root <dir>`, `--plan`, `--model`, `--effort`, `--out <file>`.

`weights` takes `--runs <tags or folders>`, `--holdout <tags>` (default: every run that is not a token-weight arm), `--fit <tags>` (runs to fit that are not token-weight arms), `--runs-dir <folders>`, `--sessions-dir <folder>` (default `~/.codex/sessions`), `--plan`, `--model`, `--boot` (400), `--seed` (1), `--out <file>`.

Refresh `kits/codex/prices.json` from the site data:

    node kits/codex/scripts/codex-quota.mjs prices

## Send your result

Open a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue and attach both result files and the compare file, e.g. `kits/codex/results/plus-A1.json`, `plus-B1.json` and `compare-plus-A1-vs-plus-B1.json`.

After a token-weight fit, also attach `kits/codex/results/weights-<plan>-<model>.json`.
