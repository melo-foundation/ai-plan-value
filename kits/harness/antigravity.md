# Antigravity CLI

`--harness antigravity`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Google AI Pro`, `Google AI Ultra 5x`, `Google AI Ultra 20x`

## Install and log in

1. `curl -fsSL https://antigravity.google/cli/install.sh | bash`.
2. Linux: turn on unprivileged user namespaces with the command `check` prints, e.g. on Ubuntu:

       sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0

   To keep it after a reboot:

       echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-userns.conf

   Debian and older kernels: `kernel.unprivileged_userns_clone=1` in both commands.
3. Run `agy` and sign in with the Google account that holds the plan.
4. Check the setup; `check` reads the meter through `agy -p /usage`, which asks Google's usage service: no model call, no quota.

       node kits/harness/scripts/harness-quota.mjs check --harness antigravity --plan "Google AI Pro"

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness antigravity --plan "Google AI Pro"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness antigravity --plan "Google AI Pro"

Standard uses at most 10% of the weekly meter; Full, twice that. Time unknown until the first real run.

Start with at least a day left before the weekly reset `check` prints (`resets …`). The 5-hour limit refills every 5 hours on its own and does not end the run.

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

Unit: % of the weekly Gemini Models limit. Each pool (Gemini Models; Claude and GPT models) has a weekly limit and a 5-hour limit that refills every 5 hours. The subsidy uses weekly × 4. The 5-hour limit is read and reported in the result.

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
| `check`: `unprivileged user namespaces are off` | run the `sudo sysctl -w …` it prints, and the `tee` line to keep it; or pass `--force` (shell commands then ask and are denied) |
| `check`: `meter unreachable: agy -p /usage timed out after 30 s` | check the network and the `agy` login, or run with `--manual` |
