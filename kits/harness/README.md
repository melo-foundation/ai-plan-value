# Harness quota kit

Measures the API dollars behind each percentage point of a subscription's usage meter by running the vendor's coding CLI on the Codex kit's fixed workload. It also gives the plan's monthly API value and subsidy multiple.

Run the smoke check first; it uses one short prompt and one tiny tool task and gives a report to send:

    node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok"

Use the `--harness`, `--plan` and required inputs from your tool's page. When asked, type the meter reading as in [Manual readings](#manual-readings); it asks again after the tool task. On a plan `kits/status.json` lists as untested it prints a link: open it and press Create. On a tested plan it prints `This plan is already tested; no need to send the report.` The report is `kits/harness/results/smoke-<harness>-<date>.json`. Its work folder is `~/.cache/harness-quota-runs/smoke-<random>/`, removed when the smoke check ends.

| `smoke` option | Values | Default |
|---|---|---|
| `--manual` | on / off | off: the automatic meter where the harness has one |
| `--task-timeout-min` | minutes | 10 |

Standard: one arm A run (the default) with the command from your tool's page ([2. Run](#2-run)): at most 10% of a weekly meter, 4% of a monthly meter (2.5% if it shows decimals), 30% of a daily meter. Your tool's page gives its number.

Full: the arm A run, then `--arm B`: twice that.

Terms (pp, arm, cycle, tick, whole-% meter, `low_precision`): [glossary](../README.md#glossary).

## Tools

| Tool | `--harness` | Status |
|---|---|---|
| [Antigravity CLI](antigravity.md) | `antigravity` | Untested |
| [Gemini CLI](gemini.md) | `gemini` | Untested |
| [Grok Build](grok.md) | `grok` | Untested |
| [Factory Droid](factory.md) | `factory` | Untested |
| [Kimi Code](kimi.md) | `kimi` | Untested |
| [Qwen Code](qwen.md) | `qwen` | Untested |
| [Mistral Vibe](mistral.md) | `mistral` | Untested |
| [Muse Code](muse.md) | `muse` | Untested |
| [Cursor CLI](cursor.md) | `cursor` | Untested |
| [Devin](devin.md) | `devin` | Untested |

"Unverified" means not found in the vendor's docs or source.

## Requirements

- A plan from your tool's page.
- Node.js 20 or newer.
- The harness installed and logged in with that plan's account.
- Meter below 80% at the start.

## Where to run

- Run `check`, `smoke`, `run` and `start` where no other copy of the harness runs: on Linux `smoke`, `run` and `start` stop with `close these first` while one does and `check` warns `close the processes listed above`; on macOS and Windows close it yourself. The harness session that runs the command is not another copy: `check` and `run` print `launched from <tool>; keep it idle until the run ends`, and the result carries the `launched_from_tool` flag (info).
- Until the run ends, nothing else may use the plan's account: no other session of the harness, no other tool, no other device. Your tool's page lists the rest.
- An AI tool on another subscription (e.g. Claude Code on a Claude plan) may run every command; on a typed-in meter it must type each reading into the running command.
- An AI tool on the plan being measured runs `check` and `smoke`, then `start` (Standard) or `start --full` (Full), and stays idle until the job ends.
- `start` needs an automatic meter; on a typed-in meter it stops with `the meter is typed in`: run `run` in a terminal and type each reading.
- `start` launches arm A; `start --full` launches arm A, then arm B. Each is one background job: a `tmux` session when tmux is installed (watch: `tmux attach -t <tag>`), else a detached process. It waits 60 s, then runs; it prints the tag, the log `kits/harness/results/runs/<tag>/run.log`, `ends by <time> (worst case)` and the `status` command, and exits. Add the `run` options (`--harness`, `--plan`, …) to `start`. It stops (`Ctrl-C`) each run after `--max-hours` (default 4).
- Until the job ends, do not use the harness or the plan. At the end, and at a pause for a reset, it sends a desktop notification (`notify-send`, `osascript` or a PowerShell toast; else a terminal bell). `--no-notify`: none.
- `status --latest` (or `status <tag>`) reads the log and prints `running`, `finished`, `failed` or `stopped`, the step, the last log line and, once finished, the files to attach. It uses no quota.
- Without tmux or detached processes (`start` fails, or the job dies when the AI tool's command ends), the AI tool gives you each command that uses quota to run in a separate terminal.
- `plans`, `analyse`, `status` and `--dry-run` use no quota and may run anywhere.

    node kits/harness/scripts/harness-quota.mjs start --harness antigravity --plan "Google AI Pro"
    node kits/harness/scripts/harness-quota.mjs start --full --harness antigravity --plan "Google AI Pro"
    node kits/harness/scripts/harness-quota.mjs status --latest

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

Standard (at most 10% of a weekly meter, 4% of a monthly meter, 30% of a daily meter):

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

Required: check the setup; it must end with `ok`:

    node kits/harness/scripts/harness-quota.mjs check --harness antigravity --plan "Google AI Pro"

Optional: add `--auto-meter` to `check` to test the automatic meter (Antigravity CLI: on by default); it makes no model call.

Optional: run the kit's tests (about 1.5 min, no quota):

    node --test kits/harness/test/*.test.mjs

Optional: print the commands and the tag the run will use, without spending quota:

    node kits/harness/scripts/harness-quota.mjs run --harness antigravity --plan "Google AI Pro" --dry-run

Its `tag` line reads `antigravity-google-ai-pro-A1 (free)`, or `(used)` with the free tag to pass.

Optional: list the plans with fee and site multiple:

    node kits/harness/scripts/harness-quota.mjs plans --harness grok

## 2. Run

Close every other session of the harness and every other tool on the same account until the run ends. Your tool's page lists the rest.

Before the run, read the meter window's reset time (automatic meters: the `meter reading … · resets …` line of `check --auto-meter`; typed-in meters: the usage page your tool's page names). The run time is unknown until the first real run: start right after a reset, or with at least a day left on a weekly or monthly window. A run that crosses the reset ends with `window_reset`; rerun it.

Run the command from your tool's page:

    node kits/harness/scripts/harness-quota.mjs run --harness grok --plan "SuperGrok"

For the full measurement, run it again with `--arm B`.

Each run takes the next free tag of its harness, plan and arm (`grok-supergrok-A1`, then `grok-supergrok-A2`, …) and prints its result file on its first lines (`result <file>`) and its last line (`run <tag> · result <file>`).

Stopping rule: [kits/README.md](../README.md). Time is unknown until the first real run.

The measurement starts at the first tick of the plan's meter and counts whole workload cycles: 20 tasks in arm A; in arm B each task is a one-task cycle. The cap is +10 pp of a weekly meter, +4 pp of a monthly meter (+2.5 pp if it shows decimals), +30 pp of a daily meter, plus up to 1 pp to finish a cycle. A run stopped by the cap carries the `low_precision` flag. A result with fewer than 3 steps or no interval carries `low_precision` and no subsidy.

### Manual readings

The kit asks for the meter before the run, after 5 minutes idle, after every task until the run stops (Cursor CLI: every 5 tasks), and after 5 more idle minutes.

| Type | Means |
|---|---|
| `37`, `37.5%`, `37% used` | % used |
| `63% left` | % left |
| `skip` | no reading this time |
| `stop` | end the run here |

Where to read the meter: your tool's page.

### Automatic readings

With `--auto-meter` (Antigravity CLI: by default) the kit reads the meter after every task. If a reading fails, it prints `auto meter failed: <reason>; switching to manual` and asks for manual readings from then on.

Press `Ctrl-C` once to stop after the current task, give the final reading and analyse; press it again to quit at once.

Task folders: `~/.cache/harness-quota-runs/<tag>/`. Logs and manifest: `kits/harness/results/runs/<tag>/`. Result: `kits/harness/results/<tag>.json`.

With `--tag <tag>`, if any of the three exists, `run` stops with `run <tag> exists: pass --tag <free tag>`: pass the tag it names, or add `--overwrite` to delete all three and run the tag again.

## 3. Result

Each run writes `kits/harness/results/<tag>.json` and prints a summary. To analyse a run again:

    node kits/harness/scripts/harness-quota.mjs analyse --run <tag>

| Line | Value |
|---|---|
| `daily` / `weekly … $x/pp (95% fit precision for this workload lo–hi)` | API $ per 1% of the meter; the interval is the fit's precision on this workload's token mix and leaves out the workload effect |
| `whole cycles N × 20 tasks … $x/pp (…, with between-cycle spread lo–hi)` | API $ per 1% from the first meter tick to the last tick after a completed cycle; the interval adds the cycle-to-cycle spread |
| `whole cycles: no complete cycle after the first tick` | rerun with a larger `--max-pct` |
| `monthly API value` | 100 × $/pp × 4 (weekly), × 28 (daily), × 1 (monthly); factors in `kits/lib/windows.mjs` |
| `subsidy` | monthly API value ÷ the plan's monthly fee |
| `measured ÷ site` | your multiple ÷ the site's multiple for the plan and model |
| `low precision: ±x% at the stop` | the cap stopped the run before ±10% |
| `verdict` | `clean`, `check` (warnings) or `contaminated` (errors) |

Devin result lines: [devin.md](devin.md).

The result file records `--contributor`, `--included-usd` and `--acu-usd` under `inputs`. `planNotOnSite: true` marks a fee taken from `kit.json`.

## When it fails

Failures for one tool: that tool's page.

| Message or flag | Do |
|---|---|
| `start`: `the meter is typed in` | run `run` in a terminal and type each reading |
| `start`: `close these first: …` | close the listed harness sessions, then `start` again |
| `status`: `<tag> · failed` | look up the reason on its `ended` line in this table, fix it, then `start` again |
| `status`: `the job stopped without a DONE marker` | read the log it names; `start` again |
| `check`: `<bin> not found` | install the harness or pass `--bin <path>` |
| `check`: `close the processes listed above` | close them and run `check` again |
| `smoke`: `close these first (or pass --force)` | close the other sessions of the harness and run `smoke` again |
| `smoke`: `tool`, `sandbox` or `turn-calls` fails | install or change what the step's reason names, then run `smoke` again |
| `smoke`: `partly` or `fails` | send the report if it prints a link |
| `<tool> has no automatic meter` (Factory Droid, Cursor CLI, Devin) | run without `--auto-meter` |
| `meter at N%: +X pp would pass 85%` | run after the reset, or pass a smaller `--max-pct` |
| `auto meter failed: …` | type the readings by hand; send the message with your result |
| `run <tag> exists: pass --tag <free tag>` | pass the `--tag` it names, or `--overwrite` to delete that run and start it again |
| `no aaPricing for <model>` | pick a `--model` the site prices |
| `first task made no calls`, `3 failed tasks in a row` | send the `stderr` lines with your result |
| `meter_moved_idle`, `meter_jump` | close everything else on the account; rerun |
| `window_reset` | rerun inside one window |
| `window_unusable`, `low_precision` | rerun with a smaller `--every`, or `--auto-meter` |
| `low_precision` | send the result as is; for a tighter result rerun with `--auto-meter`, or `--every 1` if you passed a larger `--every` |
| `--target-pp is gone` | drop `--target-pp`; use `--max-pct` or `--precision` |
| `model_mismatch` | send the result as is |
| `cache_loss` | send the result as is |
| `plan_mismatch` | rerun with the `--plan` the meter reports |
| `on_demand` | turn off on-demand credits; rerun after the reset |

## Options

Options for one tool (`--effort`, `--window`, `--bin` defaults, sandbox and required inputs): that tool's page.

| Option | Values | Default |
|---|---|---|
| `--harness` | `antigravity`, `gemini`, `grok`, `factory`, `kimi`, `qwen`, `mistral`, `muse`, `cursor`, `devin` | none |
| `--plan` | a plan from your tool's page | none |
| `--model` | harness model id | per harness |
| `--effort` | per harness | per harness |
| `--auto-meter` | on / off | off; Antigravity CLI on |
| `--manual` | on / off | off |
| `--every` | tasks between manual readings | 1; Cursor CLI 5 |
| `--precision` | 95% half-width ÷ estimate to stop at | 0.1 |
| `--max-pct` | meter points since the start to stop at | 10 (weekly), 4 (whole-% monthly), 2.5 (decimal monthly), 30 (daily) |
| `--ceiling-pct` | meter % never passed | 85 |
| `--window` | per harness | per harness |
| `--idle-min` | minutes | 5 |
| `--task-timeout-min` | minutes | 25 |
| `--max-tasks` | tasks | 200 |
| `--meter-timeout-s` | seconds per automatic reading | 90; `check`: 30 |
| `--arm` | `A` (coding tasks), `B` (low-cache prompts) | `A` |
| `--tag` | letters, digits, `.` `_` `-` | first free `<harness>-<plan>-<arm>N`, e.g. `grok-supergrok-A1` |
| `--bin` | path | per harness |
| `--site` | path to `combined.json` | live site data, cached 6 h; offline: `public/data/combined.json` |
| `--force` | start with other harness processes or preflight warnings | off |
| `--overwrite` | delete the run, work folder and result of a used `--tag` and start it again | off |
| `--dry-run` | print commands only | off |

## Cache misses

Optional; uses no quota. Run:

    node kits/harness/scripts/harness-quota.mjs misses --harness kimi

It reads the usage fields and turn ids of your own sessions from the last 30 days (`--days N`, or `--from 2026-11-01 --to 2026-11-30`) and prints the within-turn cache miss share, the cached share of input tokens and, where the tool writes to the cache, the follow-up write share, overall, per model and per week. It leaves out the kit's own sessions.

| `--harness` | Reads | Other folder or file |
|---|---|---|
| `kimi` | `~/.kimi-code/sessions/*/*/agents/*/wire.jsonl` | `--kimi-home <folder>` |
| `qwen` | `~/.qwen/projects/*/chats/*.jsonl` | `--qwen-home <folder>`; telemetry export: `--qwen-telemetry <file>` |
| `gemini` | `~/.gemini/tmp/*/chats/session-*.json` | `--gemini-home <folder>`; telemetry export: `--gemini-telemetry <file>` |
| `antigravity` and the rest | nothing: prints `skipped` | — |

Send the report only when it prints no `low sample` line, i.e. 100 or more turns with follow-up calls. Otherwise open the link it prints and press Create.

The report is `kits/harness/results/misses-<harness>-<date>.json`. It holds counts, API $, shares and model names only: no prompts, paths or session ids.

## Billing check (needs API credit, about $1)

Optional; uses no plan quota. Gemini CLI needs a Gemini API key with billing (`GEMINI_API_KEY`); Qwen Code needs a Model Studio API key (`DASHSCOPE_API_KEY`) and your workspace endpoint. Method: d, you type the console spend before and after. Run:

    GEMINI_API_KEY=... node kits/harness/scripts/harness-quota.mjs billing-check --harness gemini
    DASHSCOPE_API_KEY=sk-... node kits/harness/scripts/harness-quota.mjs billing-check --harness qwen --base-url https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1

| `--harness` | Console to read | Delay | Status |
|---|---|---|---|
| `gemini` | aistudio.google.com/spend | about 10 minutes, up to 24 h | Untested |
| `qwen` | modelstudio.console.alibabacloud.com, Costing and balance | 2–10 minutes | Untested |

It asks for the spend shown now, runs 3-prompt tasks (`--model <id>`) in a temporary home with the key until $0.50 of logged usage at list prices (`--target-usd`), stopping before `--max-usd` (default 1), then asks for the spend again; type `later` and run the `--collect <file>` command it prints once the console shows the batch. Your own `~/.gemini` and `~/.qwen` are not read or written. It writes `kits/harness/results/billing-check-<harness>-<harness>-<date>.json` (counts and $ only).

It prints a verdict for the total and for each token kind the method reports: `matches`, `billed higher +N%`, `billed lower -N%` or `undetermined (<reason>)`, at ±5% of the batch's logged $ (or two steps of the balance or console rounding when larger). Open the link it prints and press Create, also when it fails.

| Message | Do |
|---|---|
| `set <KEY>` | set the variable to an API key with credit |
| `set <ADMIN_KEY>` | set it to an admin key of the same organization, or pass `--method d` |
| `one task may cost up to $X` | raise `--max-usd`, or pass a cheaper `--model` |
| `no list price on the site for <model>` | pass `--price-as <site model id>` or `--price <model>=<input>,<cached>,<output>` (USD per 1M tokens) |
| `rejected the key in <KEY>` | set the variable to a valid key |
| `rejected model <id>` | pass `--model <its API id, e.g. one of the closest ids> --price-as <site model id>` |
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

## Send your result

Open a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue and attach:

- Standard: the file on the arm A run's `result` line.
- Full: the files on the arm A and arm B runs' `result` lines.
