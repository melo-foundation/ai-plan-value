# Mistral Vibe

`--harness mistral`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Mistral Vibe Pro`

## Install and log in

1. `curl -LsSf https://mistral.ai/vibe/install.sh | bash` (or `uv tool install --python 3.14 mistral-vibe`).
2. Run `vibe` and sign in in the browser (or `vibe --setup`) with the Mistral Vibe Pro account.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness mistral --plan "Mistral Vibe Pro"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness mistral --plan "Mistral Vibe Pro"

Standard uses at most 4% of the monthly meter (2.5% if it shows decimals); Full, twice that.

Headless command: `vibe -p`.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `mistral-large-4-0`, `mistral-medium-3.5` | `mistral-large-4-0` |
| `--effort` | `default` (no `--thinking`), `off`, `low`, `medium`, `high`, `xhigh`, `max` | `default` |
| `--window` | `monthly` | `monthly` |
| `--bin` | path | `vibe` |

## Meter

Unit: % of the monthly Vibe budget. The subsidy uses monthly × 1.

Manual (default): read the % used at [console](https://console.mistral.ai) > Code > CLI > View organization usage, or the usage gauge in the `vibe` footer (menu path unverified), and type it.

`--auto-meter`: calls the undocumented `GET api.mistral.ai/v1/billing/budget` with `$MISTRAL_API_KEY`.

## Tokens

Per task from the `--output-dir` `export.json`. The requested model is recorded.

## Sandbox

None on the host. `--approval-policy accept-edits` approves file edits inside the task folder and denies everything that asks (shell commands, paths outside).

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `auto meter failed: MISTRAL_API_KEY is not set`, `HTTP 403` | export `MISTRAL_API_KEY` with a key that has `see_org_inference_usage`, or type the readings |
