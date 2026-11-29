# Devin

`--harness devin`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Devin Pro`, `Devin Max`

## Install and log in

1. Paste mode (default): nothing to install.
2. `--devin-api`: put a personal access token (`cog_…`, Settings > Devin API > PATs) in `DEVIN_API_KEY` and the organization id (`org-…`) in `DEVIN_ORG_ID`. Tokens and org ids on individual Pro / Max accounts are unverified.
3. Log in at [app.devin.ai](https://app.devin.ai) with the Devin Pro / Max account.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness devin --plan "Devin Max"

When asked, run the printed prompt in a new session and type its ACUs.

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness devin --plan "Devin Max" --acu-usd <$>

Standard uses at most 10% of the weekly meter; Full, twice that.

No other sessions, Devin CLI or Devin Desktop on the account until the run ends.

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

## Required inputs

None. `--acu-usd` ($ per ACU) adds the $ lines; the result records it under `inputs`.

| Option | Values | Default |
|---|---|---|
| `--acu-usd` | $ per ACU | none |
| `--devin-api` | on / off | off |

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | the model the account's sessions use; label for the site comparison only | `claude-sonnet-5.5` |
| `--effort` | none | none |
| `--window` | `weekly`, `daily` | `weekly` |

## Meter

Unit: % of the plan's weekly quota. The subsidy uses weekly × 4. On Pro the weekly pool runs out before the daily one.

Manual only: read the weekly % at [app.devin.ai/settings/usage](https://app.devin.ai/settings/usage) (screen format unverified) and type it.

`--auto-meter`: no route.

## Tokens

None. Cost per task: ACUs per session, typed by hand (paste mode) or `acus_consumed` from the v3 API (`--devin-api`).

Result lines:

| Line | Value |
|---|---|
| `ACUs … per task` | mean ACUs per session |
| `daily` / `weekly … ACU/pp (95% fit precision for this workload lo–hi)` | ACUs per 1% of the quota |
| `monthly ACUs` | 100 × ACU/pp × 4 (weekly), × 28 (daily) |
| `at $x/ACU` | $ per task, $ per month and multiple of the fee at `--acu-usd` |

No API-$ subsidy.

## Sandbox

Devin's cloud machine.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `set DEVIN_API_KEY (cog_…) and DEVIN_ORG_ID` | set both, or drop `--devin-api` |
| `HTTP 401`, `HTTP 403` | create a new token with session access, or drop `--devin-api` |
| `no_acus`, `acus_missing` | type each session's ACUs; rerun |
| `Devin has no automatic meter` | run without `--auto-meter` |
