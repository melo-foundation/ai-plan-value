# Subsidy measuring kits

Download the kits and run every command from the folder:

Linux and macOS:

```sh
curl -fsSL https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz | tar -xz
cd ai-plan-value-main
```

Windows (PowerShell):

```powershell
curl.exe -fsSLo kits.tar.gz https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz
tar -xzf kits.tar.gz
cd ai-plan-value-main
```

Browser: download [main.zip](https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.zip), extract it, and open a terminal in the `ai-plan-value-main` folder.

Or paste this into an AI coding tool:

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/README.md, pick the kit for my plan from its table, then read the page it links (a harness tool page: also kits/harness/README.md) and follow it exactly. Do not edit the kit's files.
3. Run the smoke check for my plan: one short prompt, one tiny tool task and a second meter reading; it takes a little longer and uses a few cents of quota. When it asks for a meter reading, ask me; it may ask twice. If a step fails (e.g. `tool`, `sandbox`, `turn-calls`), show me its message and what it says to install or change, and do not start a full run until the smoke check passes. A skipped `meter-moved` on a whole-% meter is not a failure. If kits/status.json lists my plan as untested, show me the result and the issue link it prints so I can send it; otherwise just tell me whether it passed.
4. Ask me which subscription you yourself run on. If it is the plan being measured, stop and give me the full-run command to run in a separate terminal. Otherwise run the full measurement, then show me the result file and how to send it.
Never print, log or store my keys.
```

Run the smoke check first; it uses one short prompt and one tiny tool task (the API plan kit: one follow-up call) and gives a report to send:

    node kits/codex/scripts/codex-quota.mjs smoke --plan plus
    node kits/harness/scripts/harness-quota.mjs smoke --harness grok --plan "SuperGrok"
    node kits/api-plan/scripts/api-plan.mjs smoke --provider glm --model glm-5.3
    node kits/claude-code/scripts/quota-probe.mjs probe --ping

Open the link it prints and press Create. If it says the link is too long, open a [Kit check](https://github.com/melo-foundation/ai-plan-value/issues/new?template=kit-check.yml) issue and attach `kits/<kit>/results/smoke-<harness>-<date>.json`.

The last line is the Claude Code check: it prints the meters it read; send them in a Kit check issue.

[Most needed](NEEDED.md): plans ranked by need for a measurement, with the model to measure first.

[Methods](METHODS.md): where each plan's usage meter is and how a kit reads it.

Every kit stops at ±10% precision over whole task cycles, or at 10% of the plan's limit (5% on meters that show decimals).

| Plans | Tool | Usage reading | Status |
|---|---|---|---|
| Claude Pro, Max, Ultra, Team | [Claude Code](claude-code/README.md) | automatic | Tested: Ultra (2026-11-28). Untested: Pro, Max, Team |
| ChatGPT Plus, Pro 10x, Pro 20x, Pro 500 | [Codex CLI](codex/README.md) | automatic | Tested: Plus (2026-11-27). Untested: Pro 10x, Pro 20x, Pro 500 |
| Google AI Pro, Ultra 5x, Ultra 20x | [Antigravity CLI](harness/antigravity.md) | automatic | Untested |
| SuperGrok, X Plus, X Ultra | [Grok Build](harness/grok.md) | typed in¹ | Untested |
| Droid Pro, Max | [Droid](harness/factory.md) | typed in | Untested |
| Mistral Vibe Pro | [Mistral Vibe](harness/mistral.md) | typed in¹ | Untested |
| Kimi | [Kimi Code](harness/kimi.md) | typed in¹ | Untested |
| 百炼 / Qwen Token Plan | [Qwen Code](harness/qwen.md) | typed in¹ | Untested |
| Cursor Pro, Pro+, Ultra | [Cursor CLI](harness/cursor.md) | typed in | Untested |
| Devin Pro, Max | [Devin](harness/devin.md) | typed in | Untested |
| Muse Code (not on the site yet) | [Muse Code](harness/muse.md) | typed in¹ | Untested |
| Kimi, GLM Coding, MiniMax, 百炼 / Qwen Token Plan, DeepRelay, Ollama Cloud, Step Plan, MiMo Token Plan, OpenCode Go, OpenDesign Go (not on the site yet) | [API key, no harness](api-plan/README.md) | automatic; typed in for Kimi, Step and OpenDesign | Untested |

¹ `--auto-meter` reads it automatically through an unofficial route.

Codex users: run `node kits/codex/scripts/codex-quota.mjs misses` (no quota) and send the [cache miss share](codex/README.md#cache-misses) of your own work.

Wanted: an OpenAI API key holder to run the [API billing check](codex/README.md#api-billing-check-needs-api-credit-about-030) (about $0.30 of API credit).

Usage reading: automatic means the kit reads the meter itself; typed in means you read the plan's usage page when the kit asks and type the number.

Published results: [data/quota-measurements/](../data/quota-measurements/).

Send results by opening a [Quota measurement](https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml) issue with the result file attached.
