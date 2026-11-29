# Kimi Code

`--harness kimi`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `Kimi Plus`, `Kimi Pro`, `Kimi Max`, `Kimi Ultra`, `Kimi Moderato`, `Kimi Allegretto`, `Kimi Allegro`, and the `, legacy` variants (`Kimi Moderato, legacy` and so on).

## Install and log in

1. `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash` or `npm install -g @moonshot-ai/kimi-code`.
2. `kimi login` with the Kimi membership account.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness kimi --plan "Kimi Pro"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness kimi --plan "Kimi Pro"

Standard uses at most 4% of the monthly meter (2.5% if it shows decimals); Full, twice that.

Legacy plans: add `--window weekly`.

Headless command: `kimi -p`.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `kimi-k3` (sent as `kimi-code/kimi-k3`, unverified) | `kimi-k3` |
| `--effort` | none | none |
| `--window` | `monthly`, `weekly`, `5h` | `monthly` |
| `--bin` | path | `kimi` |

## Meter

Unit: % of the monthly total. The subsidy uses monthly × 1; legacy plans `--window weekly`, × 4.

Manual (default): when asked, open `kimi` in a second terminal, type `/usage`, read Monthly limit, type it, then exit `kimi`.

`--auto-meter`: calls the undocumented `GET api.kimi.com/coding/v1/usages` with `$KIMI_CODE_API_KEY`. Also reads the 5-hour meter and reports it in the result.

## Tokens

Per call from `~/.kimi-code/sessions/*/<session>/agents/*/wire.jsonl`.

## Sandbox

None: writes are not confined to the task folder. `-p` runs with `auto` permission.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `auto meter failed: Kimi /usages HTTP 401` or `export KIMI_CODE_API_KEY` | export a valid `KIMI_CODE_API_KEY`, or run without `--auto-meter` |
