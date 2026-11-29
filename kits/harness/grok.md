# Grok Build

`--harness grok`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `SuperGrok Lite`, `SuperGrok`, `SuperGrok Plus`, `SuperGrok Heavy`, `X Plus`, `X Ultra`, and the `, legacy` variants (`SuperGrok, legacy` and so on).

## Install and log in

1. `curl -fsSL https://x.ai/cli/install.sh | bash`. Linux: install `bubblewrap`.
2. `grok login` with the SuperGrok / X account (`grok login --device-auth` over SSH). Subscription billing for a CLI login is unverified.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness grok --plan "SuperGrok"

Standard uses at most 10% of the weekly meter; Full, twice that.

Close every other Grok Build session, grok.com chats, the Grok app and Cursor on the account until the run ends.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `grok-4.7` (unverified), `grok-4.6` | `grok-4.7` |
| `--effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `medium` |
| `--window` | `weekly`, `monthly` | `weekly` |
| `--bin` | path | `grok` |

## Meter

Unit: % of the weekly pool shared with grok.com and Cursor. The subsidy uses weekly × 4.

Manual (default): read the weekly % at [grok.com](https://grok.com) > Settings > Usage and type it.

`--auto-meter`: asks `grok agent stdio` for `x.ai/billing`. Written from source; the `_x.ai/billing` method name is unverified.

## Tokens

Per task from `--output-format json`.

## Sandbox

`--sandbox strict`, `--permission-mode bypassPermissions`.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `check`: `bubblewrap (bwrap) not found` | install `bubblewrap` |
