# Subsidy measuring kits

Download the kits and run every command from the folder:

    curl -fsSL https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz | tar -xz
    cd ai-plan-value-main

Windows: `curl.exe -fsSLo kits.tar.gz https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz`, then `tar -xzf kits.tar.gz` and `cd ai-plan-value-main`. Browser: [main.zip](https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.zip).

Or paste this into an AI coding tool:

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/README.md, pick the kit for my plan from its table, then read that kit's README and follow it exactly. Do not edit the kit's files.
3. Run the smoke check for my plan. Show me the result and the issue link it prints.
4. Ask me which subscription you yourself run on. If it is the plan being measured, stop and give me the full-run command to run in a separate terminal. Otherwise run the full measurement, then show me the result file and how to send it.
Never print, log or store my keys.
```

Run the smoke check first; it uses one short prompt and gives a report to send:

    node kits/codex/scripts/codex-quota.mjs smoke --plan plus
    node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok"
    node kits/api-plan/scripts/api-plan.mjs smoke --provider glm --model glm-5.3
    node kits/claude-code/scripts/quota-probe.mjs probe --ping

Open the link it prints and press Create. If it says the link is too long, open a [Kit check](https://github.com/melo-foundation/ai-plan-value/issues/new?template=kit-check.yml) issue and attach `kits/<kit>/results/smoke-<harness>-<date>.json`.

The last line is the Claude Code check: it prints the meters it read; send them in a Kit check issue.

[Most needed](NEEDED.md): plans ranked by need for a measurement, with the model to measure first.

[Methods](METHODS.md): where each plan's usage meter is and how a kit reads it.

| Plans | Tool | Usage reading | One run uses | Status |
|---|---|---|---|---|
| Claude Pro, Max, Ultra, Team | [Claude Code](claude-code/README.md) | automatic | 12% of the weekly limit | Tested: Ultra (2026-11-28). Untested: Pro, Max, Team |
| ChatGPT Plus, Pro 10x, Pro 20x, Pro 500 | [Codex CLI](codex/README.md) | automatic | up to 5% of the limit; token-weight arms up to 5% per arm | Tested: Plus (2026-11-27). Untested: Pro 10x, Pro 20x, Pro 500 |
| Google AI Pro, Ultra 5x, Ultra 20x | [Antigravity CLI](harness/README.md) | automatic | up to 5% of the limit | Untested |
| SuperGrok, X Plus, X Ultra | [Grok Build](harness/README.md) | typed in¹ | up to 5% of the limit | Untested |
| Droid Pro, Max | [Droid](harness/README.md) | typed in | up to 5% of the limit | Untested |
| Mistral Vibe Pro | [Mistral Vibe](harness/README.md) | typed in¹ | up to 5% of the limit | Untested |
| Kimi, 百炼 / Qwen Token Plan | [Kimi Code, Qwen Code](harness/README.md) | typed in¹ | up to 5% of the limit | Untested |
| Cursor Pro, Pro+, Ultra | [Cursor CLI](harness/README.md) | typed in | up to 5% of the limit | Untested |
| Devin Pro, Max | [Devin](harness/README.md) | typed in | up to 5% of the limit | Untested |
| Muse Code (not on the site yet) | [Muse Code](harness/README.md) | typed in¹ | up to 5% of the limit | Untested |
| Kimi, GLM Coding, MiniMax, 百炼 / Qwen Token Plan, DeepRelay, Ollama Cloud, Step Plan, MiMo Token Plan | [API key, no harness](api-plan/README.md) | automatic; typed in for Kimi and Step | up to 5% of the limit; token-weight arms up to 5% per arm | Untested |

¹ `--auto-meter` reads it automatically through an unofficial route.

Usage reading: automatic means the kit reads the meter itself; typed in means you read the plan's usage page when the kit asks and type the number. One run uses: estimates; harness kit runs are untested.

Published results: [data/quota-measurements/](../data/quota-measurements/).

Send results by opening a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue with the result file attached.
<<<<<<< HEAD
=======

## Next kits

2. Grok kit for SuperGrok and X plans.
3. Antigravity CLI kit for Google AI Pro and Ultra.
4. Factory Droid kit.
5. Generic semi-manual kit for Muse Code, Mistral Vibe, Cursor and Devin.

Details: [METHODS.md § Build order](METHODS.md#build-order).
>>>>>>> worktree-agent-a374802fac4c5689f
