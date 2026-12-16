# AI Plan Value

Live site: **https://melo-foundation.github.io/ai-plan-value/**

AI coding subscriptions ranked by real cost per task: the API price of the work divided by the plan's subsidy.

## Measure a plan

Have some spare inference this week? Run a kit on your subscription and send the result: [kits/README.md](kits/README.md).

- Start with the smoke check: one short prompt and one tiny tool task, and a prefilled "Kit check" issue to send.
- A full run stops at ±10% precision or 5% of the plan's limit, whichever comes first.
- Plans that most need a measurement: [kits/NEEDED.md](kits/NEEDED.md).

## Data sources

Refreshed every 6 hours by GitHub Actions (`.github/workflows/deploy.yml`) and deployed to GitHub Pages.

| Source | Used for |
|---|---|
| [Artificial Analysis API](https://artificialanalysis.ai/) (free tier, `AA_API_KEY` secret) | Intelligence Index, cost per task, capability indices, token prices and speed for each model and reasoning level; snapshot in `data/aa-api/` |
| [Artificial Analysis Coding Agents](https://artificialanalysis.ai/agents/coding) | Coding Agent Index and cost per task |
| [CursorBench](https://cursor.com/cursorbench) | CursorBench scores and cost per task |
| [Arena](https://arena.ai/leaderboard) ([dataset](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset), CC BY 4.0); saved copy in `data/arena/` | Arena agent cost per task, and Arena Agent, Agent: Code, Code Arena, Text and Text: Coding ratings (votes, shown beside Artificial Analysis, not mixed in) |
| [Fei2411/real-api-pricing](https://github.com/Fei2411/real-api-pricing) | Subscription subsidies |
| [adamholter/priors](https://github.com/adamholter/priors) | Subsidies where Fei2411 has none, per-test scores, T3 Code turn costs |
| [SemiAnalysis](https://x.com/SemiAnalysis_/status/2128294227326926985) ([method](https://newsletter.semianalysis.com/p/anthropic-subscriptions-offer-5x)), copied to `data/upstream/` | Subsidies on Claude, Google AI, ChatGPT, Kimi and Meta Muse Code plans, pooled with Fei2411 and Priors |
| [Our own measurements](data/quota-measurements/), from the [kits](kits/README.md) | Subscription subsidies measured with the kits |
| [OpenRouter](https://openrouter.ai/api/v1/models) | Context window, open-weights status |
| [GitHub Copilot](https://github.com/features/copilot/plans), [Ollama](https://ollama.com/pricing), [Kilo Pass](https://kilo.ai/pricing) | Credit-based plans; Copilot Fusion levels and the plans that offer them |
| [ARC Prize](https://arcprize.org/leaderboard) | ARC-AGI-2 scores |

Copilot Fusion and Copilot models that Artificial Analysis has not scored on its Intelligence Index (MAI Code) appear only with the Coding Agent score and cost per task, from AA's runs in GitHub's Copilot agents, including runs AA lists as unavailable ([scripts/copilot-fusion.mjs](scripts/copilot-fusion.mjs)).

Grading of every number: [docs/RELIABILITY.md](docs/RELIABILITY.md). Estimated reasoning levels: [docs/EFFORT-ESTIMATES.md](docs/EFFORT-ESTIMATES.md). Claude quota weights: [docs/QUOTA-WEIGHTS.md](docs/QUOTA-WEIGHTS.md).

## Alerts

Each refresh opens or updates GitHub issues:

- `[Test Failure]`: a site or data test failed; the previous deployment stays live.
- `[Data Alert]`: an upstream source failed; closes itself on recovery.
- `[New Plan]`, `[New Model]`: a plan or frontier model to classify.
- "Pricing pages changed": an official pricing page changed; the issue lists the price lines removed and added. Re-record the baseline with Actions → Refresh Data and Deploy → Run workflow → `pricing_baseline`.

## Run locally

Requires Node.js 20 or newer; no npm dependencies.

Linux and macOS:

```sh
curl -fsSL https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz | tar -xz
cd ai-plan-value-main
node server.mjs
```

Windows (PowerShell):

```powershell
curl.exe -fsSLo site.tar.gz https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz
tar -xzf site.tar.gz
cd ai-plan-value-main
node server.mjs
```

Open `http://127.0.0.1:3456`.

Refresh the data:

```bash
AA_API_KEY=<your key> node scripts/refresh-data.mjs
```

Without `AA_API_KEY`, or with the daily quota used up (100 requests), the build uses the snapshot in `data/aa-api/`. Add `--refresh-aa` to force a live fetch, `--no-aa-fetch` to skip it.

Run the tests:

```bash
node scripts/test-site.mjs
```
