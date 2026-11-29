# Factory Droid

`--harness factory`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Droid Pro`, `Droid Max`

## Install and log in

1. `curl -fsSL https://app.factory.ai/cli | sh` (or `brew install --cask droid`, `npm install -g droid`). Linux: install `bubblewrap`.
2. Run `droid` and sign in in the browser (or `/login`) with the Droid Pro / Max account.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness factory --plan "Droid Pro"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness factory --plan "Droid Pro"

Standard uses at most 10% of the 7-day window; Full, twice that.

Headless command: `droid exec`.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `claude-opus-5-5` | `claude-opus-5-5` |
| `--effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; per model | `medium` |
| `--window` | `7d`, `30d`, `5h` | `7d` |
| `--bin` | path | `droid` |

## Meter

Unit: % of the 7-day Standard Credits window (credits × model multiplier). The subsidy uses 7-day × 4; `--window 30d` × 1; `5h` none.

Manual only: when asked, open `droid` in a second terminal, type `/limits`, read the 7-day % (screen format unverified), type it, then exit `droid`.

`--auto-meter`: no route.

## Tokens

Per task from `-o json` (`input_tokens` read as uncached, unverified). The requested model is recorded.

## Sandbox

`--settings` file with `sandbox.enabled: true`, `mode: "whole-process"`; `--auto medium`.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `Factory Droid has no automatic meter` | run without `--auto-meter` |
| `check`: `bubblewrap (bwrap) not found` | install `bubblewrap` |
