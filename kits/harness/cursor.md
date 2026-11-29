# Cursor CLI

`--harness cursor`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Cursor Pro`, `Cursor Pro+`, `Cursor Ultra`

## Install and log in

1. `curl https://cursor.com/install -fsS | bash`
2. Unset `CURSOR_API_KEY`.
3. `agent login` with the Cursor Pro / Pro+ / Ultra account.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness cursor --plan "Cursor Pro+" --included-usd <$>

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness cursor --plan "Cursor Pro+" --included-usd <$>

Standard uses at most 2.5% of the monthly included $; Full, twice that.

Close the Cursor editor too until the run ends.

## Required inputs

| Option | Values | Default |
|---|---|---|
| `--included-usd` | the plan's included usage in $ on the dashboard (dashboard format unverified) | none (required) |

The result records it under `inputs`.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `grok-4.6` (CLI model id unverified); `agent --list-models` lists the rest | `grok-4.6` |
| `--effort` | none | none |
| `--window` | `monthly` | `monthly` |
| `--every` | tasks between manual readings | 5 |
| `--bin` | path | `agent` (older installs: `cursor-agent`) |

## Meter

Unit: $ of the month's included usage, converted to % of `--included-usd`. The subsidy uses monthly × 1 and leaves out usage past the included $.

Manual only: the kit asks every 5 tasks, twice per reading. At [cursor.com/dashboard/spending](https://cursor.com/dashboard/spending) (labels unverified), type the included usage used, in $ (`12.34`), then the on-demand line, in $ (`0` if none).

`--auto-meter`: no route.

## Tokens

Per task from the `usage` object of `--output-format json` (undocumented; reported on the Cursor forum). Cost per task: API $ from tokens.

## Sandbox

`--sandbox enabled`, `--force`, `--trust`, `--workspace <task folder>`.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `Cursor CLI needs --included-usd <number>` | pass the plan's included usage in $ from the dashboard |
| `CURSOR_API_KEY is set` | unset it and log in with the plan's account |
| `Cursor CLI has no automatic meter` | run without `--auto-meter` |
| `on_demand` | turn off on-demand credits; rerun after the reset |
