# Qwen Code

`--harness qwen`. Requirements, download, common options and failures: [Harness quota kit](README.md).

## Plans

`--plan`: `阿里云百炼 Token Plan Lite (¥39)`, `阿里云百炼 Token Plan Essential (¥79)`, `阿里云百炼 Token Plan Standard (¥139)`, `阿里云百炼 Token Plan Pro (¥312)`, `Qwen Token Plan Standard`

## Install and log in

1. `npm install -g @qwen-code/qwen-code@latest` (Node 22+). Linux: install Docker or Podman.
2. Run `qwen`, then `/auth` > Alibaba ModelStudio > Token Plan, and paste the Token Plan key. `Qwen Token Plan Standard` = ModelStudio Singapore is unverified.
3. Automatic meter only: `npm install -g bailian-cli`, then `bl auth login --console` with the account that holds the plan.

## Smoke check

    node kits/harness/scripts/harness-quota.mjs smoke --harness qwen --plan "阿里云百炼 Token Plan Standard (¥139)"

## Run

    node kits/harness/scripts/harness-quota.mjs run --harness qwen --plan "阿里云百炼 Token Plan Standard (¥139)"

Standard uses at most 4% of the monthly meter (2.5% if it shows decimals); Full, twice that.

Headless command: `qwen -p`.

## Required inputs

None.

## Model and effort

| Option | Values | Default |
|---|---|---|
| `--model` | `qwen4-max`, `qwen3.8-max`, `glm-5.3`, `deepseek-v4.1-flash-1017` | `qwen4-max` |
| `--effort` | none | none |
| `--window` | `monthly`, `weekly`, `5h` | `monthly` |
| `--bin` | path | `qwen` |
| `--qwen-sandbox` | `docker`, `podman`, `sandbox-exec` | Docker, then Podman; `sandbox-exec` on macOS |
| `--bl` | path to `bl` | `bl` |

## Meter

Unit: % of the monthly Token Plan quota. The subsidy uses monthly × 1; `--window weekly` × 4; `5h` none.

Manual (default): read the monthly % at [Bailian console](https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan) > Token Plan and type it.

`--auto-meter`: runs `bl usage token-plan --output json` (documented command, undocumented field names). Also reads the 5-hour meter and reports it in the result.

## Tokens

Per call from the telemetry file; per task from `--output-format json` when the file is missing (always missing with Docker or Podman, unverified).

## Sandbox

`--sandbox` with `QWEN_SANDBOX` = `docker`, `podman` or `sandbox-exec` (macOS), `--approval-mode yolo`.

Status: Untested

## When it fails

| Message or flag | Do |
|---|---|
| `check`: `no sandbox for Qwen Code` | install Docker or Podman, or pass `--qwen-sandbox docker\|podman\|sandbox-exec` |
| `auto meter failed: bl … exited`, `hasQuotaData is false` | run `bl auth login --console` with the account that holds the plan, or pass `--bl <path>` |
