# API plan kit

Measures the API dollars behind each unit of a coding plan's quota meter when you use the plan through its API key, and the plan's monthly API value and subsidy multiple.

Run the smoke check first; it uses one short prompt and one follow-up call and gives a report to send:

    export ZAI_API_KEY=<your key>
    node kits/api-plan/scripts/api-plan.mjs smoke --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"

Use your provider's `--provider`, key variable and `--model` from the table below, and a `--plan` name from `plans`. On a manual meter or with `--manual`, type the dashboard value at each `% used:` prompt (two); an automatic meter asks for none. If it stops with `Setup failed at key` or `Setup failed at endpoint`, fix the key variable or the network and run it again; there is no report to send. On a plan `kits/status.json` lists as untested it prints a link: open it and press Create. On a tested plan it prints `This plan is already tested; no need to send the report.` The report is `kits/api-plan/results/smoke-<provider>-<date>.json`. The smoke check makes API calls only and writes no work folder.

Standard: one mixed-workload run (`run` without `--arm`, [2. Run](#2-run)): at most 10% of a weekly window, 4% of a monthly window (2.5% if it shows decimals).

Full: the mixed run, then one [token-weight](#token-weights) set with the mixed run as holdout: at most twice that; `--arm write` adds 0.625% of a month. Needs an automatic meter. On a whole-% monthly window with no 5-hour or session window, the token-weight set is optional and outside Full.

Terms (pp, arm, set, cycle, tick, whole-% meter, holdout, `low_precision`): [glossary](../README.md#glossary).

## Requirements

- A paid plan from the table below and its API key.
- Node.js 20 or newer.
- Automatic Bailian runs: the `bl` CLI, logged in with `bl auth login` on the account that holds the plan.
- Automatic DeepRelay runs: the `deeprelay` CLI, logged in on the account that holds the plan.
- The primary window below 80% used at the start.

## Where to run

- Until the run ends, nothing else may use the plan or its key: no other tool, IDE, agent or device.
- An AI tool on another subscription (e.g. Claude Code on a Claude plan) may run every command.
- An AI tool that runs on this plan or key runs `check` and `smoke`, then `start` (Standard) or `start --full` (Full), and stays idle until the job ends.
- `start` needs an automatic meter and the key variable set in the same shell; on a manual meter it stops with `the meter is typed in`: run `run` in a terminal and type each reading.
- `start` launches the mixed run; `start --full` launches the mixed run, the token-weight arms and `weights`. Each is one background job: a `tmux` session when tmux is installed (watch: `tmux attach -t <tag>`), else a detached process. It waits 60 s, then runs; it prints the tag, the log `kits/api-plan/results/runs/<tag>/run.log`, `ends by <time> (worst case)` and the `status` command, and exits. Add the `run` options (`--provider`, `--model`, `--plan`, …) to `start`. It stops (`Ctrl-C`) each run after `--max-hours` (default 4; token-weight arms 2).
- Until the job ends, do not use the key or the plan. At the end, and at a pause for a reset, it sends a desktop notification (`notify-send`, `osascript` or a PowerShell toast; else a terminal bell). `--no-notify`: none.
- `status --latest` (or `status <tag>`) reads the log and prints `running`, `finished`, `failed` or `stopped`, the step, the last log line and, once finished, the files to attach. It uses no quota.
- Without tmux or detached processes (`start` fails, or the job dies when the AI tool's command ends), the AI tool gives you each command that uses quota to run in a separate terminal.
- `plans`, `estimate`, `analyse`, `weights` and `--dry-run` use no quota and may run anywhere.

    node kits/api-plan/scripts/api-plan.mjs start --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"
    node kits/api-plan/scripts/api-plan.mjs start --full --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"
    node kits/api-plan/scripts/api-plan.mjs status --latest

## Providers

| `--provider` | Plans | Key variable | Default `--model` | Meter | Meter source | Dashboard | Status |
|---|---|---|---|---|---|---|---|
| `kimi` | Kimi Moderato, Allegretto, Allegro, Plus, Pro, Max, Ultra | `KIMI_API_KEY` | `kimi-k3` | manual | dashboard | https://www.kimi.com/membership/subscription?tab=quota | Untested |
| `glm` | GLM Coding Lite, Pro, Max | `ZAI_API_KEY` | `glm-5.3` | automatic | `GET api.z.ai/api/monitor/usage/quota/limit` (undocumented) | https://z.ai/manage-apikey/coding-plan/personal/my-plan | Untested |
| `minimax` | MiniMax M Plan Go, Explore, Build; Token Plan Plus, Max, Ultra | `MINIMAX_API_KEY` | `MiniMax-M3` | automatic | `GET www.minimax.io/v1/token_plan/remains` (documented endpoint, undocumented fields) | https://platform.minimax.io/console/usage | Untested |
| `bailian` | 阿里云百炼 Token Plan Lite, Essential, Standard, Pro; Qwen Token Plan Standard (`--region intl`, meter unverified) | `BAILIAN_API_KEY` (`sk-sp-…`) | `qwen4-max` | automatic | `bl usage token-plan --output json` (documented command, undocumented fields) | https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan | Untested |
| `deeprelay` | DeepRelay Base, Plus | `DEEPRELAY_API_KEY` | `deepseek-v4.1-flash-1017` | automatic | `deeprelay billing subscription -o json` (documented) | https://deeprelay.ai/dashboard | Untested |
| `ollama` | Ollama Pro, Max | `OLLAMA_API_KEY` | `glm-5.3` | automatic | `GET ollama.com/api/balance` (documented) | https://ollama.com/settings | Untested |
| `step` | Step Plan Plus, Pro, Max; Mini, Max ¥699 (existing subscribers) | `STEPFUN_API_KEY` | `step-5` | manual | dashboard | https://platform.stepfun.com/step-plan | Untested |
| `mimo` | MiMo Token Plan Lite, Standard, Pro, Max | `MIMO_API_KEY` (`tp-…`) | `mimo-v2.6-pro` | automatic | `GET token-plan-cn.xiaomimimo.com/v1/platform/token_plan` (documented) | https://platform.xiaomimimo.com/#/console/plan-manage | Untested |
| `opencode` | OpenCode Go, Go Plus, Go Teams | `OPENCODE_API_KEY` | `glm-5.3` | automatic | `GET opencode.ai/inference/go/v1/usage` (documented) | https://opencode.ai/console/go | Untested |
| `opendesign` | OpenDesign Go; Go Plus, Go Pro, Go Max (not on the site yet) | `COROUTER_API_KEY` (`sk-amr_…`) | `minimax-m3.1-flash` | manual (% used: weekly, 5-hour) | dashboard | https://open-design.ai/cloud/dashboard | Untested |

`--model` takes the provider's API name; GLM also takes the site's form (`glm-5-3` for `glm-5.3`).

Starts at the first tick of the plan window and counts whole 24-call workload cycles. Stops at a tick after a completed cycle when the whole-cycle estimate is within ±10% (2+ cycles), or at the cap: +10 pp of a weekly window, +4 pp of a whole-% monthly window, +2.5 pp of a monthly window that shows decimals, plus up to 1 pp to finish a cycle. No real run yet; per-plan estimates at the cap (API $, calls, time):

    node kits/api-plan/scripts/api-plan.mjs estimate

Add up to 5 h to the estimate's time per pause when a 5-hour or session window fills.

Every automatic provider also runs with `--manual`.

## Values

| Window | Month factor |
|---|---|
| monthly | × 1 |
| weekly, 7-day (Kimi legacy included) | × 4 |
| daily | × 28 (7 × 4) |
| 5-hour, session | none |

Factors: `kits/lib/windows.mjs`, shared by every kit. With several windows, the lowest monthly value sets the subsidy.

| Value | Source |
|---|---|
| API price | site data `combined.json` `aaPricing` for the model, or `--price input,cached,output` |
| Plan fee | the site's USD fee; CNY plans at the site's USD/CNY rate, CNY fee recorded |
| Plan fee, plans not on the site | `planTable` in `kits/api-plan/scripts/adapters.mjs` (OpenDesign Go Plus, Go Pro, Go Max: https://go.open-design.ai/) |
| Stated $ per window (`opencode`, `opendesign`) | `planTable` in `kits/api-plan/scripts/adapters.mjs`, per plan and `--model` |
| Site multiple | `combined.json` `subsidyMultiple` for the plan and model |

If a 5-hour or session window reaches 95%, the run pauses until its reset and prints the time.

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

Standard (at most 10% of a weekly window, 4% of a monthly window):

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

Full (twice the Standard):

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

Required: set the key variable for your provider:

    export ZAI_API_KEY=<your key>

Required: list the plan names your provider takes:

    node kits/api-plan/scripts/api-plan.mjs plans --provider glm

GLM plans come as `(peak)` and `(mixed)`: `(peak)` is the site's value for calls in GLM's peak hours, `(mixed)` the value between peak and off-peak. Pick `(peak)` when the whole run falls in peak hours, else `(mixed)`.

Step Plan plans come as `(peak)`: the site's value for calls Monday–Friday 09:00–12:00 and 14:00–18:00 Beijing time. Pick `(peak)` when the whole run falls in those hours, else pass the same plan name with `(off-peak)`.

Required: check the setup; it must end with `ok`:

    node kits/api-plan/scripts/api-plan.mjs check --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"

Optional: run the kit's tests (about 2 min, no quota):

    node --test kits/api-plan/test/*.test.mjs

Optional: print the request and the tag the run will use, without spending quota:

    node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)" --dry-run

## 2. Run

Close every other tool, IDE, agent and device that uses the same plan until the run ends.

Before the run, read the plan window's reset time (automatic meters: the `meter reading … (resets …)` line of `check`; manual meters: the dashboard) and your plan's `Time` from `estimate`, plus 5 h per 5-hour pause. Start only if the reset is further away than that time.

Automatic meter:

    node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)"

Manual meter:

    node kits/api-plan/scripts/api-plan.mjs run --provider kimi --model kimi-k3 --plan "Kimi Allegretto"

Each run takes the next free tag of its provider, plan and arm (`glm-coding-lite-118-mixed-run1`, then `…-run2`; token-weight arms `…-cache1` and so on) and prints its result file on its first lines (`result <file>`) and its last line (`run <tag> · result <file>`).

At each `meter>` prompt, open the dashboard and type the window's value with every digit it shows:

| Dashboard shows | Type |
|---|---|
| 12.34% used | `12.34%` |
| 62.5% left | `62.5% left` |
| 1,234,567 credits used | `1234567` |
| 765,433 credits left | `765433 left` (with `--capacity <window size>`) |

A manual run asks before the run, after a 2-minute idle check, after every call (every 5 calls when your first reading has decimals; `--every N` to change), 5 minutes after the last call, and 2 minutes later.

Press `Ctrl-C` once to stop after the current call and analyse up to that point; press it again to quit at once.

Run file: `kits/api-plan/results/runs/<tag>/run.json`. Result: `kits/api-plan/results/<tag>.json`.

With `--tag <tag>`, if either exists, `run` stops with `run <tag> exists: pass --tag <free tag>`: pass the tag it names, or add `--overwrite` to delete both and run the tag again.

## 3. Watch

One line per call:

    14:02 s0004 shared 200 in 7360 (cached 6615) out 912  $0.0068  Σ$0.412  weekly 24.00% +3.00/10  ±14.2% (3 steps, weekly)  5h 41.0%  cap in ~28 min

| You see | Do |
|---|---|
| status `200` and `Σ$` rising | nothing |
| `failed` three times in a row | the run stops; send the output with your result |
| the meter not moving after 30 calls | press `Ctrl-C` and send the output |
| `low precision: ±x% at the stop` | send the result as is |

## 4. Result

Each run writes `kits/api-plan/results/<tag>.json` and prints a summary. To analyse a run again:

    node kits/api-plan/scripts/api-plan.mjs analyse --run <tag>

| Line | Value |
|---|---|
| `whole cycles N × 24 calls … (…, with between-cycle spread lo–hi)` | API $ per point from the first tick to the last tick after a completed cycle; the interval adds the cycle-to-cycle spread |
| `whole cycles: no complete cycle after the first tick` | rerun with a larger `--max-pct` |
| `<window> … $x per pp (95% fit precision for this workload lo–hi)` | API $ per 1% of the window (per credit, count or token on those meters); the interval is the fit's precision on this workload's token mix and leaves out the workload effect |
| `window $` | API $ in one full window |
| `month $` | window $ × the month factor |
| `monthly API value` | the smallest month $ over the windows |
| `subsidy` | monthly API value ÷ the plan fee in USD |
| `dashboard $ → list-price $` | list-price $ per stated $ on the plan window (`opencode`, `opendesign`) |
| `allowance <window>` | the window's stated $ and its list-price $ (`allowanceListUsd` in the result file) |
| `measured ÷ site` | your multiple ÷ the site's multiple for the plan and model |
| `verdict` | `clean`, `check` (warnings) or `contaminated` (errors) |

## Token weights

Part of the full measurement; not of the standard one. Measures the meter's weight for uncached input, cached input, cache writes, visible output and reasoning, each relative to its API price (uncached input = 1), per provider and model, on every window the meter reports.

Requirements: an automatic meter (not `kimi`, `step`, `opendesign` or `--manual`). Reasoning gets its own weight on OpenAI-style APIs only (`completion_tokens_details.reasoning_tokens`); on `--api anthropic` and `ollama` thinking counts as output.

Run the arms one after another, then fit them with the tags the runs printed and the mixed run as holdout:

    node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)" --arm cache
    node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)" --arm input
    node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)" --arm output
    node kits/api-plan/scripts/api-plan.mjs run --provider glm --model glm-5.3 --plan "GLM Coding Lite ¥118 (mixed)" --arm reasoning
    node kits/api-plan/scripts/api-plan.mjs weights --runs <cache tag>,<input tag>,<output tag>,<reasoning tag>,<mixed run tag>

On `--api anthropic` (MiniMax by default) also run `--arm write`. The result is `kits/api-plan/results/weights-<plan>-<model>.json`.

| Arm | Request | `max_tokens` | Effort field |
|---|---|---|---|
| `cache` | one ≈ 40k-token system prompt, the same every call (Anthropic: `cache_control`), one-word question | 16 | none |
| `input` | a unique ≈ 30k-token user prompt | 16 | none |
| `output` | a short prompt for 400 numbered lines | 8000 | `reasoning_effort: low` (OpenAI); none (Anthropic) |
| `reasoning` | a short puzzle, number-only answer | 16000 | `reasoning_effort: high` (OpenAI); `thinking` (Anthropic); `think: true` (Ollama) |
| `write` | a unique ≈ 30k-token system prompt with `cache_control` (Anthropic API only) | 16 | none |

Each arm stops at +8 pp of the 5-hour or session window, or at 0.625% of a month of the plan's allowance (2.5 pp of a weekly window), whichever comes first. Cap only, plus up to 1 pp to finish a cycle.

| Plan window | Plan-window points per arm |
|---|---|
| weekly, whole-% | 2.5 |
| weekly, decimals | 1.25 |
| monthly, decimals | 0.625 |
| monthly, whole-%, with a 5-hour or session window | +8 pp of that window × the window ratio, else the first monthly tick |
| monthly, whole-%, no 5-hour or session window | 2.5 (optional set, outside Full) |

OpenCode Go: each arm stops at +4 pp of the 5-hour window. Without a 5-hour or session window each arm stops at its plan-window points. `--max-pct N` sets the points of the window the arm stops on; `--window` picks the plan window. Four arms use at most 2.5% of a month of the plan's allowance; five arms 3.125%.

One set is the arms run one after another on one account (`--set <id>`, default today's date). `weights` needs one set; a second is optional: run the arms again with another `--set`, then list every run in `weights`. To pool result files from several accounts or contributors:

    node kits/api-plan/scripts/api-plan.mjs weights --pool weights-a.json,weights-b.json

| Message or flag | Do |
|---|---|
| `--arm … needs an automatic meter` | use a provider with an automatic meter |
| `--arm write needs the Anthropic API` | add `--api anthropic` where the provider has one, or skip the write arm |
| `5h at N%: start a weight arm at M% or less` (or `session at N%`) | run that arm after that window resets |
| HTTP 400 on `output` or `reasoning` | rerun that arm with `--no-effort` |
| `cache_low` | send the result as is |
| `run_short`, `window_unusable` | rerun that arm with a larger `--max-pct` |
| `single_set`, `arm_low_precision`, `precision … not reached` | send the result as is |
| `arm_impure`, `holdout_miss`, `windows_differ` | send the result as is |
| `results on different plans` or `models` | pool one provider, plan and model at a time |
| `run <tag> not found` | pass `--runs-dir <folder holding <tag>/run.json>` |

`weights` takes `--runs <tags>`, `--holdout <tags>` (default: every run without `--arm`), `--runs-dir <folders>`, `--set <id>` (one set id for every arm run), `--boot` (400), `--seed` (1), `--out <file>`; or `--pool <files>` and `--out <file>`.

## Billing check (needs API credit, about $1)

Optional; uses no plan quota. Needs the vendor's pay-as-you-go API key with credit, not the plan key. Run:

    DEEPSEEK_API_KEY=sk-... node kits/api-plan/scripts/api-plan.mjs billing-check --vendor deepseek

| `--vendor` | Key | Method | Billed $ from | Delay | Status |
|---|---|---|---|---|---|
| `deepseek` | `DEEPSEEK_API_KEY` | c | `api.deepseek.com/user/balance` | undocumented | Untested |
| `moonshot` | `MOONSHOT_API_KEY` | c | `api.moonshot.ai` balance endpoint (`--region cn`: `api.moonshot.cn`) | undocumented | Untested |
| `stepfun` | `STEPFUN_API_KEY` | c | `api.stepfun.ai/v1/accounts` (`--region cn`: `api.stepfun.com`) | undocumented | Untested |
| `xai` | `XAI_API_KEY` | b | `usage.cost_in_usd_ticks` of each response | none | Untested |
| `glm` | `ZAI_API_KEY` | d | z.ai billing (`--region cn`: bigmodel.cn) | undocumented | Untested |
| `minimax` | `MINIMAX_API_KEY` | d | platform.minimax.io balance (`--region cn`: minimaxi.com) | undocumented | Untested |
| `mimo` | `MIMO_API_KEY` | d | platform.xiaomimimo.com balance | undocumented | Untested |
| `qwen` | `DASHSCOPE_API_KEY` | d | Model Studio costing-balance (`--base-url` required) | 2–10 min | Untested |
| `mistral` | `MISTRAL_API_KEY` | d | admin.mistral.ai usage | undocumented | Untested |
| `openai` | `OPENAI_API_KEY`, `OPENAI_ADMIN_KEY` | a | organization usage and costs | undocumented | Untested |
| `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_ADMIN_KEY` | a | usage report and cost report | about 5 min | Untested |

Methods: a, the usage API per token kind; b, the billed $ of each response; c, the balance before and after; d, the console reading you type before and after (`12.34`, `$12.34`, `¥12.34`). Methods b, c and d give the total only.

It sends 4-turn conversations over a 5,000-token table straight to the vendor's API (`--model <id>`, default the vendor's model on the site) until $0.50 of logged usage at list prices (`--target-usd`), stopping before `--max-usd` (default 1). It waits up to 10 minutes for the balance to settle (`--wait <min>`) and writes `kits/api-plan/results/billing-check-<vendor>-api-<date>.json` (counts and $ only). A CNY balance is converted at the site's USD/CNY rate. DeepSeek bills peak hours (01:00–04:00 and 06:00–10:00 UTC, weekdays) at 2×: run outside them.

It prints a verdict for the total and for each token kind the method reports: `matches`, `billed higher +N%`, `billed lower -N%` or `undetermined (<reason>)`, at ±5% of the batch's logged $ (or two steps of the balance or console rounding when larger). Open the link it prints and press Create, also when it fails.

| Message | Do |
|---|---|
| `set <KEY>` | set the variable to an API key with credit |
| `set <ADMIN_KEY>` | set it to an admin key of the same organization, or pass `--method d` |
| `one task may cost up to $X` | raise `--max-usd`, or pass a cheaper `--model` |
| `no list price on the site for <model>` | pass `--price-as <site model id>` or `--price <model>=<input>,<cached>,<output>` (USD per 1M tokens) |
| `rejected the key in <KEY>` | set the variable to a valid key |
| `rejected model <id>` | pass `--model <its API id, e.g. one of the closest ids> --price-as <site model id>` |
| `refused … with the key in <ADMIN_KEY>` | pass `--method d` |
| `no credit on the key` | add credit |
| `could not reach <host>` | check the network or `--base-url` |
| `rate-limited the key … twice` | run again later; send the report |
| `send the report` | open the link it prints and press Create |
| `did not use the API key` | update the tool and run again |
| `not found: install it or pass --bin <path>` | install the tool, or pass its path |
| `undetermined (pending)` | run the `--collect <file>` command it prints once the vendor shows the batch, with the same keys set |
| `undetermined (other_usage)` | stop other use of the key's organization and run again |
| `undetermined (below_precision)` | run with `--target-usd 1 --max-usd 2` |
| `undetermined (unpriced)` | pass `--price` for each listed model |
| `stopReason` `max_usd` or `errors` | send the result as is |

## When it fails

| Message or flag | Do |
|---|---|
| `start`: `the meter is typed in` | run `run` in a terminal and type each reading |
| `status`: `<tag> · failed` | look up the reason on its `ended` line in this table, fix it, then `start` again |
| `status`: `the job stopped without a DONE marker` | read the log it names; `start` again |
| `set <VAR>` | export the provider's key variable |
| `smoke`: `Setup failed at key` | export the provider's key variable and run smoke again; no report to send |
| `smoke`: `Setup failed at endpoint` | check the network, `--region` or `--base-url` and run smoke again; no report to send |
| `smoke`: `meter-auto` fails | fix the error it names, or run smoke again with `--manual` |
| `smoke`: `partly` or `fails` | send the report if it prints a link |
| `rejected the key in $<VAR>` | use the plan's own key (Bailian `sk-sp-…`, MiMo `tp-…`, MiniMax Token Plan key) |
| `no API price for <model>` | pass `--site-model <id>` from the list it prints, or `--price input,cached,output` |
| `plan "…" is not a … plan`, `no plan "…"` | copy a name from the `plans` command |
| `meter: unexpected response` | rerun with `--manual` and send the message with your result |
| `bl not found`, `deeprelay not found` | install the CLI, pass `--bl <path>` / `--deeprelay <path>`, or rerun with `--manual` |
| `hasQuotaData is false` | run `bl auth login` with the account that holds the plan |
| `<window> at N%: +T pp would pass` | run after the window resets, or pass a smaller `--max-pct` |
| `--target is gone`, `--usd-target is gone` | drop the option; use `--max-pct` or `--precision` |
| `low_precision` | send the result as is; on a manual meter, for a tighter result rerun with `--every 1` if you passed a larger `--every` |
| `run <tag> exists: pass --tag <free tag>` | pass the `--tag` it names, or `--overwrite` to delete that run and start it again |
| `meter_moved_idle`, `meter_jump` | close everything else using the plan; rerun |
| `window_reset` (error) | rerun inside one window |
| `window_unusable` | rerun with a larger `--max-pct` |
| `model_mismatch` | pass `--expect-model <name the responses carry>` if it is an alias; otherwise send the result as is |
| `no_usage` | send the result as is |
| `dashboard_usd_differs` | send the result as is |
| `allowance_unmeasured` | rerun with a larger `--max-pct` |

## Options

| Option | Values | Default |
|---|---|---|
| `--provider` | `kimi`, `glm`, `minimax`, `bailian`, `deeprelay`, `ollama`, `step`, `mimo`, `opencode`, `opendesign` | none |
| `--model` | the model name the provider's API takes; GLM also `glm-5-3` | per provider, in the Providers table |
| `--plan` | a name from `plans` | none |
| `--tag` | letters, digits, `.` `_` `-` | first free `<provider>-<plan>-<arm or run>N`, e.g. `glm-coding-lite-118-mixed-run1` |
| `--arm` | `cache`, `input`, `output`, `reasoning`, `write` | none (mixed workload) |
| `--no-effort` | omit the effort field on `output` and `reasoning` | off |
| `--manual` | type the meter from the dashboard | automatic where the table says so |
| `--window` | a window the meter reports | per provider |
| `--precision` | 95% half-width ÷ estimate to stop at | 0.1 |
| `--max-pct` | points of the plan window since the start | 10 (weekly), 4 (whole-% monthly), 2.5 (decimal monthly) |
| `--ceiling-pct` | % of any monthly or weekly window never to pass | 85 |
| `--every` | calls between manual readings | 1; 5 when your first reading has decimals |
| `--region` | `glm`, `minimax`: `cn`; `bailian`, `step`: `intl`; `mimo`: `sgp` | global (`bailian`, `step`, `mimo`: mainland China) |
| `--api` | `openai`, `anthropic`, `ollama` | `minimax`: `anthropic`; `ollama`: `ollama`; others `openai` |
| `--base-url` | API base URL | per provider and region |
| `--meter-url` | meter URL | per provider and region |
| `--bl`, `--deeprelay` | path to the meter CLI | `bl`, `deeprelay` |
| `--price` | `input,cached,output` USD per 1M tokens | from `combined.json` |
| `--site-model` | a `combined.json` `baseModelId` | `--model` lowercased, `.` → `-` |
| `--site` | path to `combined.json` | live site data, cached 6 h; offline: `public/data/combined.json` |
| `--expect-model` | model name in the responses | `--model` |
| `--capacity` | window size in the meter's unit | from the meter |
| `--max-usd` | API $ to stop at | 3 × the expected $ of `--max-pct` points |
| `--max-calls` | calls | 3000 |
| `--max-tokens` | output tokens per call | 4000; arms: see Token weights |
| `--poll-every` | calls between meter reads | 1 |
| `--idle-min` | minutes | 3 (manual 2) |
| `--settle-min` | minutes | 2 (manual 5) |
| `--overwrite` | delete the run folder and result of a used `--tag` and start it again | off |
| `--dry-run` | print the request only | off |

## Send your result

Open a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue, pick harness `API plan kit`, and attach:

- Standard: the file on the mixed run's `result` line.
- Full: that file and `kits/api-plan/results/weights-<plan>-<model>.json` from `weights`.
