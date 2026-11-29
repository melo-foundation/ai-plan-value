# Muse Code

`--harness muse`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Muse Code Everyday Usage` ($5), `Muse Code High Usage` ($15), `Muse Code Power Usage` ($50), `Muse Code Maximum Usage` ($200). Not on the site yet: fees from `kit.json`; the result carries `planNotOnSite: true`.

## Install and log in

1. `curl -fsSL https://dev.meta.ai/install.sh | bash`
2. Unset `META_API_KEY`.
3. Run `muse` and sign in with the Meta Model API account that holds the subscription.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness muse --plan "Muse Code Power Usage" --contributor on

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness muse --plan "Muse Code Power Usage" --contributor on

Standard uses at most 10% of the weekly meter; Full, twice that.

No image or 3D generation on the account until the run ends.

## Required inputs

| Option | Values | Default |
|---|---|---|
| `--contributor` | `on`, `off`: Contributor mode in Muse Code `/settings` | none (required) |

The result records it under `inputs`.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `muse-spark-1.3`; `muse exec --list-models` lists the rest | `muse-spark-1.3` |
| `--effort` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `high` |
| `--window` | `weekly` | `weekly` |
| `--bin` | path | `muse` |

## Meter

Unit: % of the weekly allowance. The subsidy uses weekly × 4.

Manual (default): when asked, run `muse usage` in a second terminal and type the weekly % (screen format unverified).

`--auto-meter`: runs `muse usage --json` (documented command; JSON fields taken from a third-party tool, unverified). Also reads the 5-hour meter and reports it in the result.

## Tokens

Per call or per task from `muse exec --json` (field names unverified). Cost per task: API $ from tokens.

## Sandbox

Default sandbox (writes to the task folder and temp only), `--disable-approval`, `--trust-workspace` (unverified).

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `Muse Code needs --contributor on \| off` | pass the contributor mode set in Muse Code `/settings` |
| `META_API_KEY is set` | unset it and log in with the plan's account |
| `Subscription quota exhausted` in Muse Code `stderr` | the 5-hour allowance ran out: rerun after its reset |
