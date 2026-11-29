# Antigravity CLI

`--harness antigravity`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Google AI Pro`, `Google AI Ultra 5x`, `Google AI Ultra 20x`

## Install and log in

1. `curl -fsSL https://antigravity.google/cli/install.sh | bash`. Linux: turn on unprivileged user namespaces.
2. Run `agy` and sign in with the Google account that holds the plan.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness antigravity --plan "Google AI Pro"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness antigravity --plan "Google AI Pro"

Standard uses at most 10% of the weekly meter; Full, twice that.

Close the Antigravity app and every other `agy` session until the run ends.

Headless command: `agy -p … --output-format stream-json`.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`; `agy models` lists the rest | `gemini-4-neon` |
| `--effort` | `low`, `medium`, `high`, `xhigh`, `max`; per model | `high` |
| `--window` | `weekly` | `weekly` |
| `--bin` | path | `agy` |
| `--agy-ls-port` | port of a running language server | from the server's command line |

## Meter

Unit: % of the weekly Gemini Models limit. One weekly limit per pool (Gemini Models; Claude and GPT models), refreshed every 5 hours up to it. The subsidy uses weekly × 4. The 5-hour limit is read and reported in the result.

Automatic (default):

1. `agy -p "/usage" --output-format json`: documented command, undocumented JSON fields.
2. Fallback: a running local language server's `RetrieveUserQuotaSummary` (undocumented).

If the weekly and 5-hour readings stay the same while the run spends 4× the API $ that 0.1 point should cost at the site's rate (at least $1; $5 when the site has no rate), the kit prints `auto meter failed: the weekly meter stayed at …; switching to manual`, asks for one reading, and fits only the readings from there. The result carries `meter_stuck`.

Manual (`--manual`): when asked, open `agy` in a second terminal, type `/usage`, read Gemini Models, Weekly Limit Remaining, type it as `63% left`, then exit `agy`.

## Tokens

Per call from the `stream-json` step usage; per task from the result usage when the steps do not add up. The requested model is recorded.

## Sandbox

`--mode accept-edits` (edits inside the task folder only), `--sandbox`, `--settings` with `toolPermission: proceed-in-sandbox` (file form of `--settings` unverified).

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `auto meter failed: agy -p /usage exited 2` | sign in to `agy` with Google, not a `GEMINI_API_KEY` |
| `auto meter failed: the weekly meter stayed at …` | type the readings; send the result with `meter_stuck` |
| `check`: `unprivileged user namespaces are off` | run the `sysctl` it prints, or pass `--force` (shell commands then ask and are denied) |
