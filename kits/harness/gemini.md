# Gemini CLI

`--harness gemini`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Google AI Pro`, `Google AI Ultra 5x`, `Google AI Ultra 20x`. Gemini CLI stopped serving these plans on 2026-06-18: use [Antigravity CLI](antigravity.md).

## Install and log in

1. `npm install -g @google/gemini-cli`. Linux: install Docker or Podman.
2. Run `gemini`, choose Sign in with Google, and use the Google AI Pro / Ultra account.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness gemini --plan "Google AI Pro"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness gemini --plan "Google AI Pro"

Standard uses at most 30% of the daily meter; Full, twice that.

Run inside one day.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`; ids unverified for the CLI: a wrong id fails the smoke check at the model | `gemini-4-neon` |
| `--effort` | none | none |
| `--window` | `daily` | `daily` |
| `--bin` | path | `gemini` |
| `--gemini-sandbox` | `docker`, `podman`, `sandbox-exec` | Docker, then Podman; `sandbox-exec` on macOS |

## Meter

Unit: % of the model's daily requests. The subsidy uses daily × 7 × 4: an upper bound if a weekly cap runs out first. A reading whose reset is over 26 h away counts as weekly × 4.

Manual (default): when asked, open `gemini` in a second terminal, type `/stats model`, read the model's usage (screen format unverified), type it, then exit `gemini`.

`--auto-meter`: reads the undocumented Code Assist `retrieveUserQuota` call through the installed CLI's core package. Written from source; untested against a real install.

## Tokens

Per call from the telemetry file; per task from `--output-format json` when the file is missing.

## Sandbox

`--sandbox` with `GEMINI_SANDBOX` = `docker`, `podman` or `sandbox-exec` (macOS), `--approval-mode yolo`.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `check`: `no sandbox for Gemini CLI` | install Docker or Podman, or pass `--gemini-sandbox docker\|podman\|sandbox-exec` |
