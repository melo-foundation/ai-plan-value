# Harness quota kit (Antigravity CLI, Gemini CLI, Grok Build, Factory Droid, Kimi Code, Qwen Code, Mistral Vibe, Muse Code, Cursor, Devin)

Measures the API dollars behind each percentage point of a subscription's usage meter by running the vendor's coding CLI on the Codex kit's fixed workload. It also gives the plan's monthly API value and subsidy multiple.

Run the smoke check first; it uses one short prompt and gives a report to send:

    node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok"

Use your `--harness` and `--plan` from the tables below, plus the Required input row (Muse Code, Cursor CLI). When asked, type one meter reading as in [Manual readings](#manual-readings); Devin: run the printed prompt in a new session and type its ACUs. Open the link it prints and press Create. The report is `kits/harness/results/smoke-<harness>-<date>.json`.

| `smoke` option | Values | Default |
|---|---|---|
| `--manual` | on / off | off: the automatic meter where the harness has one |
| `--task-timeout-min` | minutes | 10 |

## Requirements

- A plan from the table below.
- Node.js 20 or newer.
- The harness installed and logged in with that plan's account.
- A plain terminal, not one inside Claude Code, Codex or an IDE agent.
- Meter below 80% at the start.

## Harnesses

"Unverified" means not found in the vendor's docs or source.

| | Antigravity CLI |
|---|---|
| Status | Untested |
| `--harness` | `antigravity` |
| Plans (`--plan`) | `Google AI Pro`, `Google AI Ultra 5x`, `Google AI Ultra 20x` |
| Install | `curl -fsSL https://antigravity.google/cli/install.sh \| bash`; Linux: unprivileged user namespaces on |
| Login | run `agy`, sign in with Google |
| Command | `node kits/harness/scripts/harness-quota.mjs run --harness antigravity --plan "Google AI Pro"` |
| Headless | `agy -p … --output-format stream-json` |
| Model (`--model`) | `gemini-4-neon` (default), `gemini-4-hydrogen`, `gemini-4-carbon`; `agy models` lists the rest |
| Effort (`--effort`) | `low`, `medium`, `high` (default), `xhigh`, `max`; per model |
| Meter | % of the weekly Gemini Models limit; the subsidy uses weekly × 4; the 5-hour limit is read and reported |
| Meter mode | automatic (default): `agy -p "/usage" --output-format json` (documented command, undocumented JSON fields); fallback: a running local language server's `RetrieveUserQuotaSummary` (undocumented); `--manual` to type readings |
| Where to read it (manual) | `/usage` in an interactive `agy` session: Gemini Models, Weekly Limit Remaining (% left) |
| Tokens | per call from the `stream-json` step usage; per task from the result usage when the steps do not add up; the requested model is recorded |
| Sandbox | `--mode accept-edits` (edits inside the task folder only), `--sandbox`, `--settings` with `toolPermission: proceed-in-sandbox` (file form of `--settings` unverified) |
| Run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run |

| | Gemini CLI | Grok Build |
|---|---|---|
| Status | Untested | Untested |
| Plans (`--plan`) | `Google AI Pro`, `Google AI Ultra 5x`, `Google AI Ultra 20x`; Gemini CLI stopped serving these plans on 2026-06-18: use Antigravity CLI | `SuperGrok Lite`, `SuperGrok`, `SuperGrok Plus`, `SuperGrok Heavy`, `X Plus`, `X Ultra`, and the `, legacy` variants |
| Install | `npm install -g @google/gemini-cli`, plus Docker or Podman on Linux | `curl -fsSL https://x.ai/cli/install.sh \| bash`, plus `bubblewrap` on Linux |
| Login | run `gemini`, choose Sign in with Google | `grok login` (`grok login --device-auth` over SSH); subscription billing for a CLI login is unverified |
| Command | `node kits/harness/scripts/harness-quota.mjs run --harness gemini --plan "Google AI Pro"` | `node kits/harness/scripts/harness-quota.mjs run --harness grok --plan "SuperGrok"` |
| Model (`--model`) | `gemini-3.8-flash` (default); Gemini 4 model ids unverified | `grok-4.7` (default, unverified); `grok-4.6` |
| Effort (`--effort`) | none | `none`, `minimal`, `low`, `medium` (default), `high`, `xhigh`, `max` |
| Meter | % of the model's daily requests; the subsidy uses daily × 7 × 4 (an upper bound if a weekly cap runs out first; a reading whose reset is over 26 h away counts as weekly × 4) | % of the weekly pool shared with grok.com and Cursor; the subsidy uses weekly × 4 |
| Meter mode | manual (default); `--auto-meter` reads the undocumented Code Assist `retrieveUserQuota` call through the installed CLI's core package (written from source, untested against a real install) | manual (default); `--auto-meter` asks `grok agent stdio` for `x.ai/billing` (written from source; the `_x.ai/billing` method name is unverified) |
| Where to read it (manual) | `/stats model` in an interactive `gemini` session: the model's usage (screen format unverified) | [grok.com](https://grok.com) > Settings > Usage: the weekly % |
| Tokens | per call from the telemetry file; per task from `--output-format json` when the file is missing | per task from `--output-format json` |
| Sandbox | `--sandbox` with `GEMINI_SANDBOX` = `docker`, `podman` or `sandbox-exec` (macOS), `--approval-mode yolo` | `--sandbox strict`, `--permission-mode bypassPermissions` |
| Run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run |

| | Factory Droid | Kimi Code | Qwen Code | Mistral Vibe |
|---|---|---|---|---|
| Status | Untested | Untested | Untested | Untested |
| `--harness` | `factory` | `kimi` | `qwen` | `mistral` |
| Plans (`--plan`) | `Droid Pro`, `Droid Max` | `Kimi Plus`, `Kimi Pro`, `Kimi Max`, `Kimi Ultra`, `Kimi Moderato`, `Kimi Allegretto`, `Kimi Allegro`, and the `, legacy` variants | `阿里云百炼 Token Plan Lite (¥39)`, `… Essential (¥79)`, `… Standard (¥139)`, `… Pro (¥312)`, `Qwen Token Plan Standard` | `Mistral Vibe Pro` |
| Install | `curl -fsSL https://app.factory.ai/cli \| sh`, plus `bubblewrap` on Linux | `curl -fsSL https://code.kimi.com/kimi-code/install.sh \| bash` or `npm install -g @moonshot-ai/kimi-code` | `npm install -g @qwen-code/qwen-code@latest` (Node 22+), plus Docker or Podman on Linux | `curl -LsSf https://mistral.ai/vibe/install.sh \| bash` |
| Login | run `droid`, sign in in the browser (or `/login`) | `kimi login` | run `qwen`, `/auth` > Alibaba ModelStudio > Token Plan, paste the Token Plan key; `Qwen Token Plan Standard` = ModelStudio Singapore unverified | run `vibe`, sign in in the browser (or `vibe --setup`) |
| Command | `node kits/harness/scripts/harness-quota.mjs run --harness factory --plan "Droid Pro"` | `node kits/harness/scripts/harness-quota.mjs run --harness kimi --plan "Kimi Pro"` | `node kits/harness/scripts/harness-quota.mjs run --harness qwen --plan "阿里云百炼 Token Plan Standard (¥139)"` | `node kits/harness/scripts/harness-quota.mjs run --harness mistral --plan "Mistral Vibe Pro"` |
| Headless | `droid exec` | `kimi -p` | `qwen -p` | `vibe -p` |
| Model (`--model`) | `claude-opus-5-5` (default) | `kimi-k3` (default; sent as `kimi-code/kimi-k3`, unverified) | `qwen4-max` (default), `qwen3.8-max`, `glm-5.3`, `deepseek-v4.1-flash-1017` | `mistral-large-4-0` (default), `mistral-medium-3.5` |
| Effort (`--effort`) | `none`, `minimal`, `low`, `medium` (default), `high`, `xhigh`, `max`; per model | none | none | `default` (no `--thinking`), `off`, `low`, `medium`, `high`, `xhigh`, `max` |
| Meter | % of the 7-day Standard Credits window (credits × model multiplier); the subsidy uses 7-day × 4; `--window 30d` × 1, `5h` none | % of the monthly total; legacy plans `--window weekly`, × 4 | % of the monthly Token Plan quota; `--window weekly` × 4, `5h` none | % of the monthly Vibe budget |
| Meter mode | manual only | manual (default); `--auto-meter` calls the undocumented `GET api.kimi.com/coding/v1/usages` with `$KIMI_CODE_API_KEY` | manual (default); `--auto-meter` runs `bl usage token-plan --output json` (field names undocumented) | manual (default); `--auto-meter` calls the undocumented `GET api.mistral.ai/v1/billing/budget` with `$MISTRAL_API_KEY` |
| Where to read it (manual) | `/limits` in an interactive `droid` session: the 7-day % (screen format unverified) | `/usage` in an interactive `kimi` session: Monthly limit | [Bailian console](https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan) > Token Plan: the monthly % | [console](https://console.mistral.ai) > Code > CLI > View organization usage, or the usage gauge in the `vibe` footer (menu path unverified) |
| Tokens | per task from `-o json` (`input_tokens` read as uncached, unverified); the requested model is recorded | per call from `~/.kimi-code/sessions/*/<session>/agents/*/wire.jsonl` | per call from the telemetry file; per task from `--output-format json` when the file is missing (always missing with Docker or Podman, unverified) | per task from `--output-dir` `export.json`; the requested model is recorded |
| Sandbox | `--settings` file with `sandbox.enabled: true`, `mode: "whole-process"`; `--auto medium` | none: writes are not confined to the task folder; `-p` runs with `auto` permission | `--sandbox` with `QWEN_SANDBOX` = `docker`, `podman` or `sandbox-exec` (macOS), `--approval-mode yolo` | none on the host; `--approval-policy accept-edits` approves file edits inside the task folder and denies everything that asks (shell commands, paths outside) |
| Run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run |

| | Muse Code | Cursor CLI | Devin |
|---|---|---|---|
| Status | Untested | Untested | Untested |
| Plans (`--plan`) | `Muse Code Everyday Usage` ($5), `Muse Code High Usage` ($15), `Muse Code Power Usage` ($50), `Muse Code Maximum Usage` ($200); not on the site yet, fees from `kit.json` | `Cursor Pro`, `Cursor Pro+`, `Cursor Ultra` | `Devin Pro`, `Devin Max` |
| Install | `curl -fsSL https://dev.meta.ai/install.sh \| bash` | `curl https://cursor.com/install -fsS \| bash` | nothing (paste mode); `--devin-api`: a personal access token (`cog_…`, Settings > Devin API > PATs) in `DEVIN_API_KEY` and the organization id (`org-…`) in `DEVIN_ORG_ID`; tokens and org ids on individual Pro / Max accounts unverified |
| Login | run `muse`, sign in with the Meta Model API account that holds the subscription; unset `META_API_KEY` | `agent login`; unset `CURSOR_API_KEY` | [app.devin.ai](https://app.devin.ai) |
| Command | `node kits/harness/scripts/harness-quota.mjs run --harness muse --plan "Muse Code Power Usage" --contributor on` | `node kits/harness/scripts/harness-quota.mjs run --harness cursor --plan "Cursor Pro+" --included-usd <$>` | `node kits/harness/scripts/harness-quota.mjs run --harness devin --plan "Devin Max" --acu-usd <$>` |
| Required input | `--contributor on\|off`, matching Contributor mode in `/settings` | `--included-usd`: the plan's included usage in $ on the dashboard (dashboard format unverified) | none; `--acu-usd` ($ per ACU) for the $ lines |
| Model (`--model`) | `muse-spark-1.3` (default); `muse exec --list-models` lists the rest | `grok-4.6` (default; CLI model id unverified); `agent --list-models` lists the rest | `claude-sonnet-5.5` (default), the model the account's sessions use; label for the site comparison only |
| Effort (`--effort`) | `minimal`, `low`, `medium`, `high` (default), `xhigh`, `max`, `ultra` | none | none |
| Meter | % of the weekly allowance; the subsidy uses weekly × 4 | $ of the month's included usage, converted to % of `--included-usd`; the subsidy uses monthly × 1 and leaves out usage past the included $ | % of the weekly quota, × 4 |
| Meter mode | manual (default); `--auto-meter` runs `muse usage --json` (command documented; JSON fields taken from a third-party tool, unverified) | manual only | manual only |
| Where to read it (manual) | `muse usage`: the weekly % (screen format unverified) | [cursor.com/dashboard/spending](https://cursor.com/dashboard/spending): included usage used, $, then the on-demand line, $ (labels unverified) | [app.devin.ai/settings/usage](https://app.devin.ai/settings/usage): the weekly % (screen format unverified) |
| Tokens | per call or per task from `muse exec --json` (field names unverified) | per task from the `usage` object of `--output-format json` (undocumented; reported on the Cursor forum) | none |
| Cost per task | API $ from tokens | API $ from tokens | ACUs per session: typed by hand (paste mode) or `acus_consumed` from the v3 API (`--devin-api`) |
| Sandbox | default sandbox (writes to the task folder and temp only), `--disable-approval`, `--trust-workspace` (unverified) | `--sandbox enabled`, `--force`, `--trust`, `--workspace <task folder>` | Devin's cloud machine |
| Run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run | Stops at ±10% over whole cycles or at 10% of the limit (5% on decimal meters); time unknown until the first real run |

Devin result: ACUs per task, ACUs per 1% of the quota, monthly ACUs, and $ at `--acu-usd`. It reports no API-$ subsidy.

## 1. Set up

Download the kits and run every command from the folder:

    curl -fsSL https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz | tar -xz
    cd ai-plan-value-main

Windows: `curl.exe -fsSLo kits.tar.gz https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz`, then `tar -xzf kits.tar.gz` and `cd ai-plan-value-main`. Browser: [main.zip](https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.zip).

Or paste this into an AI coding tool:

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. SuperGrok>
Tool on that plan: <e.g. Grok Build>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/harness/README.md and follow it exactly. Do not edit the kit's files.
3. Run the smoke check for my plan. Show me the result and the issue link it prints.
4. Ask me which subscription you yourself run on. If it is the plan being measured, stop and give me the full-run command to run in a separate terminal. Otherwise run the full measurement, then show me the result file and how to send it.
Never print, log or store my keys.
```

Check the setup; it must end with `ok`:

    node kits/harness/scripts/harness-quota.mjs check --harness antigravity --plan "Google AI Pro"

Add `--auto-meter` to `check` to test the automatic meter (Antigravity CLI: on by default); it makes no model call.

Qwen Code automatic meter: `npm install -g bailian-cli`, then `bl auth login --console` with the account that holds the plan.

Run the kit's tests:

    node --test kits/harness/test/*.test.mjs

Print the commands without spending quota:

    node kits/harness/scripts/harness-quota.mjs run --harness antigravity --plan "Google AI Pro" --dry-run

List the plans with fee and site multiple:

    node kits/harness/scripts/harness-quota.mjs plans --harness grok

## 2. Run

Close every other session of the harness and every other tool on the same account (for Grok: grok.com chats, the Grok app, Cursor) until the run ends.

Run the command from the table, with a tag:

    node kits/harness/scripts/harness-quota.mjs run --harness grok --plan "SuperGrok" --tag supergrok-1

The measurement starts at the first tick of the plan's meter and counts whole workload cycles (run A: 20 tasks; run B: 1). The run stops at a tick after a completed cycle when the whole-cycle estimate is within ±10% (2+ cycles), or after +10 points of the plan's meter since the start (+5 when the meter shows decimals); at the cap it finishes a cycle that ends within +1 point. A run stopped by the cap carries the `low_precision` flag. A result with fewer than 3 steps or no interval carries `low_precision` and no subsidy.

Gemini CLI: run inside one day. Antigravity CLI: close the Antigravity app and every other `agy` session.

Cursor CLI: close the Cursor editor too. Muse Code: no image or 3D generation on the account. Devin: no other sessions, Devin CLI or Devin Desktop on the account.

### Manual readings

The kit asks for the meter before the run, after 5 minutes idle, after every task until the run stops (Cursor: every 5 tasks), and after 5 more idle minutes.

| Type | Means |
|---|---|
| `37`, `37.5%`, `37% used` | % used |
| `63% left` | % left |
| `skip` | no reading this time |
| `stop` | end the run here |

Antigravity CLI (`--manual`): open `agy` in a second terminal when asked, type `/usage`, read Gemini Models, Weekly Limit Remaining, type it as `63% left`, then exit it. Gemini CLI: the same with `gemini` and `/stats model`. Factory Droid and Kimi Code: the same with `droid` and `/limits`, `kimi` and `/usage`.

Muse Code: run `muse usage` in a second terminal when asked and type the weekly %.

Cursor CLI: the kit asks twice per reading. Type the dashboard's included usage used, in $ (`12.34`), then the on-demand line, in $ (`0` if none).

### Devin tasks

Paste mode (default): the kit prints each task between `==== task … ====` lines.

1. Open a new Devin session and paste everything between the lines.
2. When the session stops, type its ACUs at `the session's ACUs used:`.

| Type | Means |
|---|---|
| `2.5`, `2.5 ACUs` | the session's ACUs |
| `fail 2.5` | the task failed; its ACUs |
| `skip` | no ACU reading for this task |
| `stop` | end the run here |

`--devin-api`: the kit starts each session itself, waits for it to stop and reads its ACUs. Set `DEVIN_API_KEY` and `DEVIN_ORG_ID` first.

### Automatic readings

With `--auto-meter` (Antigravity CLI: by default) the kit reads the meter after every task; Antigravity CLI, Kimi Code, Qwen Code and Muse Code also read the 5-hour meter and report it in the result. If a reading fails, it prints `auto meter failed: <reason>; switching to manual` and asks for manual readings from then on.

Antigravity CLI: if the weekly and 5-hour readings stay the same while the run spends 4× the API $ that 0.1 point should cost at the site's rate (at least $1; $5 when the site has no rate), the kit prints `auto meter failed: the weekly meter stayed at …; switching to manual`, asks for one reading, and fits only the readings from there. The result carries `meter_stuck`.

Press `Ctrl-C` once to stop after the current task, give the final reading and analyse; press it again to quit at once.

Task folders: `~/.cache/harness-quota-runs/<tag>/`. Logs and manifest: `kits/harness/results/runs/<tag>/`.

## 3. Result

Each run writes `kits/harness/results/<tag>.json` and prints a summary. To analyse a run again:

    node kits/harness/scripts/harness-quota.mjs analyse --run supergrok-1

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

Devin:

| Line | Value |
|---|---|
| `ACUs … per task` | mean ACUs per session |
| `daily` / `weekly … ACU/pp (95% fit precision for this workload lo–hi)` | ACUs per 1% of the quota |
| `monthly ACUs` | 100 × ACU/pp × 4 (weekly), × 28 (daily) |
| `at $x/ACU` | $ per task, $ per month and multiple of the fee at `--acu-usd` |

The result file records `--contributor`, `--included-usd` and `--acu-usd` under `inputs`. `planNotOnSite: true` marks a fee taken from `kit.json`.

## When it fails

| Message or flag | Do |
|---|---|
| `check`: `<bin> not found` | install the harness or pass `--bin <path>` |
| `check`: `close the processes listed above` | close them and run `check` again |
| `smoke`: `close these first (or pass --force)` | close the other sessions of the harness and run `smoke` again |
| `smoke`: `partly` or `fails` | send the report as is |
| `check`: `no sandbox for Gemini CLI` | install Docker or Podman, or pass `--gemini-sandbox docker\|podman\|sandbox-exec` |
| `check`: `bubblewrap (bwrap) not found` | install `bubblewrap` |
| `check`: `no sandbox for Qwen Code` | install Docker or Podman, or pass `--qwen-sandbox docker\|podman\|sandbox-exec` |
| `has no automatic meter` (Factory Droid) | run without `--auto-meter` |
| `auto meter failed: Kimi /usages HTTP 401` or `export KIMI_CODE_API_KEY` | export a valid `KIMI_CODE_API_KEY`, or run without `--auto-meter` |
| `auto meter failed: bl … exited`, `hasQuotaData is false` | run `bl auth login --console` with the account that holds the plan, or pass `--bl <path>` |
| `auto meter failed: MISTRAL_API_KEY is not set`, `HTTP 403` | export `MISTRAL_API_KEY` with a key that has `see_org_inference_usage`, or type the readings |
| `meter at N%: +10 pp would pass 85%` | run after the reset, or pass a smaller `--max-pct` |
| `auto meter failed: …` | type the readings by hand; send the message with your result |
| `auto meter failed: agy -p /usage exited 2` | sign in to `agy` with Google, not a `GEMINI_API_KEY` |
| `auto meter failed: the weekly meter stayed at …` | type the readings; send the result with `meter_stuck` |
| `check`: `unprivileged user namespaces are off` | run the `sysctl` it prints, or pass `--force` (shell commands then ask and are denied) |
| `run <tag> exists` | pick another `--tag` |
| `no aaPricing for <model>` | pick a `--model` the site prices |
| `first task made no calls`, `3 failed tasks in a row` | send the `stderr` lines with your result |
| `meter_moved_idle`, `meter_jump` | close everything else on the account; rerun with a new `--tag` |
| `window_reset` | rerun inside one window |
| `window_unusable`, `low_precision` | rerun with a smaller `--every`, or `--auto-meter` |
| `low_precision` | send the result as is; for a tighter result rerun with `--auto-meter`, or `--every 1` if you passed a larger `--every` |
| `--target-pp is gone` | drop `--target-pp`; use `--max-pct` or `--precision` |
| `model_mismatch` | send the result as is |
| `plan_mismatch` | rerun with the `--plan` the meter reports |
| `on_demand` | turn off on-demand credits; rerun after the reset |
| `Muse Code needs --contributor on \| off` | pass the contributor mode set in Muse Code `/settings` |
| `META_API_KEY is set`, `CURSOR_API_KEY is set` | unset it and log in with the plan's account |
| `Subscription quota exhausted` in Muse Code `stderr` | the 5-hour allowance ran out: rerun after its reset with a new `--tag` |
| `Cursor CLI needs --included-usd <number>` | pass the plan's included usage in $ from the dashboard |
| Devin: `set DEVIN_API_KEY (cog_…) and DEVIN_ORG_ID` | set both, or drop `--devin-api` |
| Devin: `HTTP 401`, `HTTP 403` | create a new token with session access, or drop `--devin-api` |
| `no_acus`, `acus_missing` | type each session's ACUs; rerun with a new `--tag` |

## Options

| Option | Values | Default |
|---|---|---|
| `--harness` | `antigravity`, `gemini`, `grok`, `factory`, `kimi`, `qwen`, `mistral` | none |
| `--plan` | a plan from the table | none |
| `--model` | harness model id | per harness |
| `--effort` | Antigravity CLI, Grok Build, Factory Droid, Mistral Vibe: see the tables | `medium`; Antigravity `high`; Mistral `default` |
| `--auto-meter` | on / off | off; Antigravity CLI on |
| `--manual` | on / off | off |
| `--agy-ls-port` | Antigravity CLI: port of a running language server | from the server's command line |
| `--every` | tasks between manual readings | 1; Cursor 5 |
| `--precision` | 95% half-width ÷ estimate to stop at | 0.1 |
| `--max-pct` | meter points since the start to stop at | 10 (whole-% meter), 5 (decimal readings) |
| `--ceiling-pct` | meter % never passed | 85 |
| `--window` | Antigravity `weekly`; Gemini `daily`; Grok `weekly`, `monthly`; Factory `7d`, `30d`, `5h`; Kimi and Qwen `monthly`, `weekly`, `5h`; Mistral `monthly` | Antigravity and Grok `weekly`, Gemini `daily`, Factory `7d`, others `monthly` |
| `--idle-min` | minutes | 5 |
| `--task-timeout-min` | minutes | 25 |
| `--max-tasks` | tasks | 200 |
| `--meter-timeout-s` | seconds per automatic reading | 90 |
| `--arm` | `A` (coding tasks), `B` (low-cache prompts) | `A` |
| `--tag` | letters, digits, `.` `_` `-` | `<date>-<harness>-<arm>` |
| `--bin` | path | `agy`, `gemini`, `grok`, `droid`, `kimi`, `qwen`, `vibe` |
| `--gemini-sandbox` | `docker`, `podman`, `sandbox-exec` | Docker, then Podman; `sandbox-exec` on macOS |
| `--qwen-sandbox` | `docker`, `podman`, `sandbox-exec` | Docker, then Podman; `sandbox-exec` on macOS |
| `--bl` | path to `bl` (Qwen Code automatic meter) | `bl` |
| `--site` | path to `combined.json` | `public/data/combined.json` |
| `--force` | start with other harness processes or preflight warnings, or reuse a tag | off |
| `--dry-run` | print commands only | off |
| `--harness` (more) | `muse`, `cursor`, `devin` | none |
| `--effort` (Muse Code) | see the table | `high` |
| `--window` (Muse Code, Cursor CLI, Devin) | Muse Code `weekly`; Cursor CLI `monthly`; Devin `weekly`, `daily` | Muse Code `weekly`, Cursor CLI `monthly`, Devin `weekly` |
| `--bin` (Muse Code, Cursor CLI) | path | `muse`, `agent` (older installs: `cursor-agent`) |
| `--contributor` | Muse Code: `on`, `off` | none (required) |
| `--included-usd` | Cursor CLI: $ | none (required) |
| `--devin-api` | Devin: on / off | off |
| `--acu-usd` | Devin: $ per ACU | none |

## Send your result

Open a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue and attach `kits/harness/results/<tag>.json`.
