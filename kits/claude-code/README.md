# Claude Code kit

Measures how a Claude plan's usage limit counts each token type (input, output, cache read, cache write), and the plan's API value.

Smoke check: one short prompt; it prints the meters it read. On a plan `kits/status.json` lists as untested, send them in a [Kit check](https://github.com/melo-foundation/ai-plan-value/issues/new?template=kit-check.yml) issue:

    node kits/claude-code/scripts/quota-probe.mjs probe --ping

Standard: the weekly-bar interactive run (first row of step 3), then steps 4 and 5: at most 10% of the weekly bar, up to 12% when every arm runs on to its next tick.

Full: the standard run, then the 5h-bar interactive run (second row of step 3) with steps 4 and 5 for its file: at most 10% of the weekly bar and 10% of the 5h bar, up to 15% of the 5h bar when every arm runs on to its next tick (Pro: up to 20%). Ultra has no 5h bar: on Ultra run Standard only.

The `claude -p` rows of step 3 and the holdout (step 6) are optional.

Terms (pp, arm, cycle, tick, whole-% meter, holdout): [glossary](../README.md#glossary).

## Run a measurement

### Requirements

- Claude Pro, Max, Ultra or Team.
- Claude Code 2.1.300 or newer.
- Node.js 20 or newer.
- tmux, for `--drive tmux`.

### Where to run

- Run `run` and `record-holdout` in a terminal outside Claude Code with `CLAUDE_CODE_ENTRYPOINT` unset; they stop while it is set.
- `start --oauth` may run inside Claude Code: its job unsets `CLAUDE_CODE_ENTRYPOINT`, `CLAUDECODE` and the other Claude Code session variables and sets `DISABLE_AUTOUPDATER=1`. Claude Code on this plan runs `probe --oauth` and `probe --ping`, then `start --oauth` (Standard) or `start --oauth --full` (Full), and stays idle until the job ends.
- `start` needs tmux and `--oauth` (the idle baselines are read from `api.anthropic.com/api/oauth/usage`). Add `--plan`, `--model` and `--submitter <your GitHub login>`. It stops (`Ctrl-C`) each run after `--max-hours` (default 10). Ultra: `start` only, no `--full`.
- `start` launches the weekly-bar interactive run; `start --full` launches the weekly-bar run, then the 5h-bar run. Each is one background job: a `tmux` session when tmux is installed (watch: `tmux attach -t <tag>`), else a detached process. It waits 60 s, then runs; it prints the tag, the log `kits/claude-code/results/runs/<tag>/run.log`, `ends by <time> (worst case)` and the `status` command, and exits.
- Until the job ends, do not use Claude Code or the plan. At the end, and at a pause for a reset, it sends a desktop notification (`notify-send`, `osascript` or a PowerShell toast; else a terminal bell). `--no-notify`: none.
- `status --latest` (or `status <tag>`) reads the log and prints `running`, `finished`, `failed` or `stopped`, the step, the last log line and, once finished, the files to attach. It uses no quota.
- Without tmux or detached processes (`start` fails, or the job dies when the AI tool's command ends), the AI tool gives you each command that uses quota to run in a separate terminal.
- `probe` runs with `CLAUDE_CODE_ENTRYPOINT` set and prints whether it is set.
- `probe --oauth` reads both bars from `api.anthropic.com/api/oauth/usage`: no model call, no quota.
- `probe --ping` sends one one-word prompt to `claude-haiku-5-5` through `claude -p`: it uses a little quota.
- Until the run ends, keep the account idle on every other device and surface: web, desktop, phone, scheduled and cloud agents.
- An AI tool on another subscription (e.g. Codex on a ChatGPT plan) may run every command from its own terminal.
- `run --dry-run`, `set-raw` and the fitter use no quota and may run anywhere.

    node kits/claude-code/scripts/quota-probe.mjs start --oauth --plan max --submitter <your GitHub login>
    node kits/claude-code/scripts/quota-probe.mjs start --oauth --full --plan max --submitter <your GitHub login>
    node kits/claude-code/scripts/quota-probe.mjs status --latest

### Set up

Update Claude Code, then open a new terminal outside Claude Code:

    unset CLAUDE_CODE_ENTRYPOINT
    export DISABLE_AUTOUPDATER=1

`DISABLE_AUTOUPDATER=1` applies to this terminal only; it keeps `claude -p` runs on one version. Every file records the client version.

Download the kit and run every command from the folder:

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

Or paste one of these into an AI coding tool.

Standard (at most 10% of the weekly bar, up to 12%):

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/README.md, pick the kit for my plan from its table, and read the page it links; for a harness tool page, also read kits/harness/README.md. Follow them exactly. Do not edit the kit's files. If my model is "default", use the model kits/NEEDED.md names for my plan when the kit page lists it, else the kit's default model.
3. Ask me which subscription you yourself run on, then read the kit page's "Where to run" section. If you run on another subscription, run every kit command yourself. If you run on the plan being measured, run only the setup check, the smoke check and `start`, and use nothing else of that plan. If that section or `start` rules you out, give me each command that uses quota to run in a separate terminal, and read the output I paste back.
4. Run the kit page's required setup check, then the smoke check for my plan; the smoke check uses a few cents of quota. In the smoke check only a kit with a typed-in meter asks for meter readings, two of them. Whenever the kit asks for a reading, ask me and type my answer; if you cannot type into a running command, give me the command to run instead. If any step fails (e.g. `tool`, `sandbox`, `turn-calls`), show me its message and what it says to install or change, and stop: run nothing else until the smoke check passes. A skipped `meter-moved` on a whole-% meter is not a failure. If kits/status.json lists my plan as untested, show me the result and the issue link it prints so I can send it; otherwise just tell me whether it passed.
5. Run the standard measurement as the kit page's "Standard:" line defines it, after the reset-time check on that page. It can take hours; if the page gives no time, plan for several hours. On another subscription, run it and watch it; if your commands time out sooner, launch it with the kit page's `start` command for Standard instead and run `status --latest` until it ends. Then show me the result files and how to send them. On the plan being measured, launch it with the kit page's `start` command for Standard, tell me the end time it prints and that I must not use the tool or the plan until then, end with "You'll get a desktop notification when it's done.", and stop: send no further messages and do not check on it. When I later ask for the result, run `status --latest` and show me the result files and how to send them.
6. If the kit page has a `misses` command, also run it; if it prints a link, show it to me.
7. If the kit page has a billing check for my tool's provider, ask whether I have an API key for that provider (and an admin key if the page asks for one) and will spend about $1 of API credit; if yes, run it and show me its link, also when it fails.
Never print, log or store my keys.
```

Full (at most 10% of the weekly bar and 10% of the 5h bar, up to 15%; not on Ultra):

```text
Measure my AI subscription with the AI Plan Value kit.
Plan: <plan name, e.g. ChatGPT Plus>
Tool on that plan: <e.g. Codex CLI>
Model: <model id, or "default">

1. Download https://github.com/melo-foundation/ai-plan-value/archive/refs/heads/main.tar.gz, extract it, and work in ai-plan-value-main.
2. Read kits/README.md, pick the kit for my plan from its table, and read the page it links; for a harness tool page, also read kits/harness/README.md. Follow them exactly. Do not edit the kit's files. If my model is "default", use the model kits/NEEDED.md names for my plan when the kit page lists it, else the kit's default model.
3. Ask me which subscription you yourself run on, then read the kit page's "Where to run" section. If you run on another subscription, run every kit command yourself. If you run on the plan being measured, run only the setup check, the smoke check and `start`, and use nothing else of that plan. If that section or `start` rules you out, give me each command that uses quota to run in a separate terminal, and read the output I paste back.
4. Run the kit page's required setup check, then the smoke check for my plan; the smoke check uses a few cents of quota. In the smoke check only a kit with a typed-in meter asks for meter readings, two of them. Whenever the kit asks for a reading, ask me and type my answer; if you cannot type into a running command, give me the command to run instead. If any step fails (e.g. `tool`, `sandbox`, `turn-calls`), show me its message and what it says to install or change, and stop: run nothing else until the smoke check passes. A skipped `meter-moved` on a whole-% meter is not a failure. If kits/status.json lists my plan as untested, show me the result and the issue link it prints so I can send it; otherwise just tell me whether it passed.
5. Run the full measurement as the kit page's "Full:" line defines it, after the reset-time check on that page. It can take hours; if the page gives no time, plan for several hours. On another subscription, run it and watch it; if your commands time out sooner, launch it with the kit page's `start` command for Full instead and run `status --latest` until it ends. Then show me the result files and how to send them. On the plan being measured, launch it with the kit page's `start` command for Full, tell me the end time it prints and that I must not use the tool or the plan until then, end with "You'll get a desktop notification when it's done.", and stop: send no further messages and do not check on it. When I later ask for the result, run `status --latest` and show me the result files and how to send them.
6. If the kit page has a `misses` command, also run it; if it prints a link, show it to me.
7. If the kit page has a billing check for my tool's provider, ask whether I have an API key for that provider (and an admin key if the page asks for one) and will spend about $1 of API credit; if yes, run it and show me its link, also when it fails.
Never print, log or store my keys.
```

### Steps

1. Required: check the setup (`--oauth` also prints both bars and their reset times from `api.anthropic.com/api/oauth/usage`):

       node kits/claude-code/scripts/quota-probe.mjs probe --oauth

2. Optional: practise without API calls:

       node kits/claude-code/scripts/quota-probe.mjs run --dry-run --bar 7d --class interactive --plan ultra

   Optional: run the kit's tests (about 5 s, no quota):

       node --test kits/claude-code/test/*.test.mjs

3. Record. Pick the row for the bar and client class you measure, and set `--plan` and `--submitter <your GitHub login>`:

   | Bar and class | Command |
   |---|---|
   | weekly bar, interactive (the site's figure; required, run first) | `node kits/claude-code/scripts/quota-probe.mjs run --model claude-opus-5-5 --bar 7d --class interactive --plan ultra --submitter <your GitHub login>` |
   | 5h bar, interactive (full measurement; not on Ultra) | `node kits/claude-code/scripts/quota-probe.mjs run --model claude-opus-5-5 --bar 5h --class interactive --plan max --submitter <your GitHub login>` |
   | 5h bar, `claude -p` (optional; not on Ultra) | `node kits/claude-code/scripts/quota-probe.mjs run --model claude-opus-5-5 --bar 5h --class sdk --plan max --submitter <your GitHub login>` |
   | weekly bar, `claude -p` (optional) | `node kits/claude-code/scripts/quota-probe.mjs run --model claude-opus-5-5 --bar 7d --class sdk --plan ultra --submitter <your GitHub login>` |

4. Upload the `.raw.jsonl` file the run prints (gist or issue attachment), then:

       node kits/claude-code/scripts/quota-probe.mjs set-raw <submission.jsonl> <url>

5. Submit (below).

6. Optional: record a holdout (once per account): work normally in one of your own projects, one Claude Code session at a time, for at least 20 points of the bar:

       node kits/claude-code/scripts/quota-probe.mjs record-holdout --dir <project> --model claude-opus-5-5 --plan ultra --bar 7d --submitter <your GitHub login>

   Then step 4 and 5 for the file it writes.

Start with the bar under test below 60%. Before the weekly run, read the 7d reset time `probe --oauth` prints and start with at least a day left before it. Before a 5h-bar run, read the 5h reset time and start right after a reset. An arm that crosses a reset starts again. The run stops at 85% (5h) or 95% (weekly). On a plan with a 5h bar, a weekly run pauses when the 5h bar reaches 85% and resumes after the 5h reset; each pause adds up to 5 h.

### Values

Each arm stops at a tick when its $ per point is within ±10% over whole cycles (1 request each, 2+), or at its share of 10% of the bar (5% when the readings show decimals), split evenly over the arms; it then runs on to the next tick at least 1 point after its first tick, up to +1% more per arm. Worst case on a whole-% meter: 12% of the weekly bar (3 arms × 4%), 15% of the 5h bar (5 arms × 3%; Pro: up to 20%, as the `read` arm's first request takes about 4 points). Time unknown until the first real run.

| Run | Arms | Cap per arm, whole-% meter | Cap per arm, decimal meter |
|---|---|---|---|
| weekly bar | `input`, `read`, `write1h` | 3% | 1.67% |
| 5h bar | `input`, `output`, `read`, `write1h`, `write5m` | 2% | 1% |

| Option | Values | Default |
|---|---|---|
| `--model` | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2` | `claude-opus-5-5` |
| `--bar` | `7d`, `5h` | `7d` |
| `--class` | `interactive`, `sdk` | `interactive` |
| `--plan` | `pro`, `max`, `ultra` (`--bar 7d` only), `team` (`max_5x` → `max`, `max_20x` → `ultra`) | `max` |
| `--drive` | `tmux`, `guided` | `tmux` when installed |
| `--meter` | `statusline`, `manual`, `oauth` | `statusline` |
| `--arms` | comma list of `input,output,read,write1h,write5m` | per bar, above |
| `--precision` | 95% half-width ÷ estimate to stop an arm at | 0.1 |
| `--max-pct` | cap in points of the bar, split evenly over the arms | 10 (whole-% meter), 5 (decimal meter) |
| `--points` | fixed anchored points per arm, in place of the stopping rule; not with `--max-pct` | off; 10 with `--meter manual` or `oauth` |
| `--sim-resolution` | simulated meter step with `--dry-run`: `1`, `0.01` | 1 |
| `--sim-bars` | bars of the simulated meter with `--dry-run`: `5h,7d`, `7d` | `7d` on `ultra`, else `5h,7d` |
| `--idle-min` | idle baseline before and after, minutes | 10 |
| `--scale` | request size multiplier | 1 |
| `--submitter` | your GitHub login | `anonymous` |
| `--account-label` | any stable private string | account UUID in `~/.claude.json` |
| `--session-n` | arm rotation index | your earlier files today |
| `--no-safe-mode` | run Claude Code without `--safe-mode` | off |
| `--oauth` | allow reads of `api.anthropic.com/api/oauth/usage` (idle baseline, `--meter oauth`, `probe`) | off |

Drives for `--class interactive`:

- `tmux`: the probe starts the TUI in a detached tmux session and pastes each prompt. Watch with `tmux attach -t <name>`; do not type into it.
- `guided`: the probe prints the command to start Claude Code in a second terminal, then one line per request (`/clear`, `@prompt-0001.txt Reply with the single word: ok`, or the question to paste). Press Enter in the probe terminal after each answer. Use it for 5h runs on Pro; a weekly `read` arm needs thousands of pastes.

`--meter manual` and `--meter oauth` record start and end readings only (`anchored: false`, ±1 point). Each arm runs `--points` points (default 10). `manual`: type both bars from `/usage` when asked. `oauth` (needs `--oauth`): read from `api.anthropic.com/api/oauth/usage` (undocumented; the token is read from `~/.claude/.credentials.json` or `CLAUDE_CODE_OAUTH_TOKEN` and never written).

Idle baseline: `sdk` sends a one-word request before and after `--idle-min` minutes; `interactive` asks you to type both bars from `/usage` (`--oauth`: reads them).

The submission stores no credentials, prompts, paths or email. `account_hash` = first 8 hex of SHA-256(account UUID + a random salt in `~/.config/ai-plan-value/quota-probe-salt`).

### Failures

| Message | Do |
|---|---|
| `start needs --oauth` | add `--oauth` |
| `start`: `tmux not found` | install tmux, or run `run --drive guided` in a terminal outside Claude Code |
| `a detached run cannot ask for input` | the OAuth reading failed: run `run` in a terminal outside Claude Code |
| `status`: `<tag> · failed` | look up the reason on its `ended` line in this table, fix it, then `start` again |
| `status`: `the job stopped without a DONE marker` | read the log it names; `start` again |
| `CLAUDE_CODE_ENTRYPOINT=… is set in this shell` | `unset CLAUDE_CODE_ENTRYPOINT`, restart the terminal (and the tmux server) |
| `entrypoint mismatch` | same |
| `meter moved while idle` | something else is using the account; stop it and rerun |
| `window reset during arm …` | none; the probe restarts the arm. Rerun if it repeats |
| `request larger than 0.1 point` | rerun with `--scale 0.5` |
| `status line not running after 60 s` | rerun with `--no-safe-mode` |
| `tmux not found` | install tmux, or use `--drive guided` |
| `Claude Ultra has no 5h bar` | run `--bar 7d` |
| `no 5h bar on this account` | run `--bar 7d` |
| `--points and --max-pct: pass one` | drop one of them |
| `+N pp cap reached; no valid anchor 1 point after the first` | that arm gives no segment; rerun with `--scale 0.5` |
| `no account id found` | pass `--account-label <string>`; reuse the same string on every run from this account |
| `OAuth usage unavailable` | use `--meter manual` |
| `--meter oauth needs --oauth` | add `--oauth` |
| `record-holdout`: `fewer than 20 points` | keep working and record again |
| `stopped at 85% of the 5h bar` / `95% of the 7d bar` | rerun after the reset time shown by `probe` |
| fitter: `raw.url missing` | step 4 |
| fitter: `idle_ticks = N` | rerun |

## Cache misses

Optional; uses no quota. Run:

    node kits/claude-code/scripts/quota-probe.mjs misses

It reads the usage fields and prompt ids of your transcripts in `~/.claude/projects/`, subagent transcripts included, from the last 30 days (`--days N`, or `--from 2026-11-01 --to 2026-11-30`; another folder: `--projects-dir <folder>`). It leaves out the kit's own sessions: folders under `quota-probe-*` in the temp folder or under `~/.cache/*-quota-runs/`.

It prints, overall, per model and per week:

| Value | Is |
|---|---|
| `follow-up writes` | cache-write $ on calls after a turn's first ÷ API $ |
| `re-written … of resent` | cache-write tokens on a follow-up call's resent context ÷ resent tokens |
| `share` | resent tokens sent uncached, in $ ÷ API $ |
| `cached` | cache-read tokens ÷ input tokens |

Send the report only when it prints no `low sample` line, i.e. 100 or more turns with follow-up calls. Otherwise open the link it prints and press Create.

The report is `kits/claude-code/results/misses-claude-code-<date>.json`. It holds counts, API $, shares and model names only: no prompts, paths, session ids or prompt ids.

| Message | Do |
|---|---|
| `no Claude Code projects folder` | run `claude` once, or pass `--projects-dir <folder>` |
| `low sample: N turns with follow-up calls, 100 needed; …` | use Claude Code for more agentic work, or pass a larger `--days`, and run `misses` again |
| `Open this link and attach …` | open the link and attach `misses-claude-code-<date>.json` |

## Billing check (needs API credit, about $1)

Billing check status: Untested

Optional; uses no subscription quota. Needs an Anthropic API key with credit and an admin key of the same organization (platform.claude.com/settings/admin-keys; not on individual or Team accounts: pass `--method d` there and type the console spend from platform.claude.com/cost). Method: a, the Admin API usage report (1-minute buckets, typically within 5 minutes) and cost report (whole UTC days). Run:

    ANTHROPIC_API_KEY=sk-ant-... ANTHROPIC_ADMIN_KEY=sk-ant-admin... node kits/claude-code/scripts/quota-probe.mjs billing-check

PowerShell: `$env:ANTHROPIC_API_KEY="sk-ant-..."; $env:ANTHROPIC_ADMIN_KEY="sk-ant-admin..."; node kits/claude-code/scripts/quota-probe.mjs billing-check`.

It runs 3-turn `claude -p` tasks on `claude-sonnet-5-5` (`--model <id>`) in a temporary home and `CLAUDE_CONFIG_DIR` with the key, until $0.50 of logged usage at list prices (`--target-usd`), stopping before `--max-usd` (default 1). Your own `~/.claude` login and transcripts are not read or written. `--tool api` sends the same batch straight to the API, with 1-hour and 5-minute cache writes. It waits up to 15 minutes for the usage report (`--wait <min>`) and writes `kits/claude-code/results/billing-check-anthropic-<tool>-<date>.json` (counts and $ only).

It prints a verdict for the total and for each token kind the method reports: `matches`, `billed higher +N%`, `billed lower -N%` or `undetermined (<reason>)`, at ±5% of the batch's logged $ (or two steps of the balance or console rounding when larger). Open the link it prints and press Create, also when it fails. Kinds: uncached input, cache read, cache write 5m, cache write 1h, output incl. reasoning. `billed models the tool did not log` lists models billed in the window that no transcript holds.

| Message | Do |
|---|---|
| `set <KEY>` | set the variable to an API key with credit |
| `set <ADMIN_KEY>` | set it to an admin key of the same organization, or pass `--method d` |
| `one task may cost up to $X` | raise `--max-usd`, or pass a cheaper `--model` |
| `no list price on the site for <model>` | pass `--price-as <site model id>` or `--price <model>=<input>,<cached>,<output>` (USD per 1M tokens) |
| `rejected the key in <KEY>` | set the variable to a valid key |
| `rejected model <id>` | pass `--model <its API id, e.g. one of the closest ids> --price-as <site model id>` |
| `refused … with the key in <ADMIN_KEY>` | pass `--method d` |
| `no credit on the key` | add credit |
| `could not reach <host>` | check the network or `--base-url` |
| `rate-limited the key … twice` | run again later; send the report |
| `send the report` | open the link it prints and press Create |
| `did not use the API key` | update the tool and run again |
| `not found: install it or pass --bin <path>` | install the tool, or pass its path |
| `undetermined (pending)` | run the `--collect <file>` command it prints once the vendor shows the batch, with the same keys set |
| `undetermined (other_usage)` | stop other use of the key's organization and run again |
| `undetermined (below_precision)` | run with `--target-usd 1 --max-usd 2` |
| `undetermined (unpriced)` | pass `--price` for each listed model |
| `stopReason` `max_usd` or `errors` | send the result as is |

## Submit

Files to send:

- Standard: the weekly-bar run's `.jsonl` and `.raw.jsonl`.
- Full: also the 5h-bar run's two files.

Then either:

- commit the `.jsonl` under `data/quota-weights/submissions/anthropic/` and open a pull request, or
- open a "Quota weights submission" issue and attach the `.jsonl` and the `.raw.jsonl`.

Before submitting, check the file: `node scripts/fit-quota-weights.mjs --cell anthropic/<model>/<bar>/<class>`.

## Submission format

JSON Lines, UTF-8. Line 1 is the header. Unknown schema versions are rejected.

`quota-weights.session/1` (anchored meter): then `req` and `meter` rows in time order.

| Header field | Value |
|---|---|
| `schema` | `quota-weights.session/1` or `quota-weights.segments/1` |
| `session_id` | unique in the repo |
| `submitter` | GitHub login |
| `account_hash` | 8 hex |
| `vendor`, `plan`, `plan_price_usd` | `anthropic`, `max`, `100` |
| `model`, `effort` | `claude-opus-5-5`, `low` |
| `client`, `client_version`, `entrypoint` | `claude-code`, `2.1.332`, `cli` / `sdk-cli` / `sdk-ts` / `claude-vscode` |
| `client_class` | `interactive` / `sdk` (default: `sdk` when `entrypoint` starts with `sdk`) |
| `label_emulated` | `true` when `CLAUDE_CODE_ENTRYPOINT` was set by hand |
| `meter_source` | `rate_limit_event`, `statusline`, `oauth_usage`, `headers`, `usage_screenshot`, `manual`, `codex_rollout`, `antigravity_usage` |
| `meter_resolution` | `1` (whole %), `0.01` |
| `bars` | `[{id:"5h", resets_at}, {id:"7d", resets_at}]` |
| `bar_under_test` | `5h` / `7d` |
| `cache_ttl` | `1h`, `5m`, `off`, `mixed` |
| `shared_account` | `false` |
| `idle_before_min`, `idle_after_min`, `idle_ticks` | minutes, minutes, ticks (`null` = not recorded) |
| `prices_usd_per_mtok` | `{input, output, cacheRead, cacheWrite5m, cacheWrite1h}` |
| `prices_source` | `data/quota-weights/prices.json` |
| `site_data` | `{source: live / cache / repo / path, generatedAt}` / `null` |
| `raw` | `{url, sha256}` of the raw bundle |
| `segmenting` | `arm` (default) / `point` |
| `chain_anchors` | `true` = a run may start at the previous run's last tick (equal request sizes only) |
| `holdout` | `true` = mixed-workload session that tests the fit, not fitted |
| `seed`, `source` | public measurements encoded in this repo |
| `notes` | text |

| Row | Fields |
|---|---|
| `req` | `{t:"req", ts, arm, block?, request_id, input, output, cache_read, cache_write_5m, cache_write_1h}`; integers; `input` excludes cached and written tokens; `output` includes thinking |
| `meter` | `{t:"meter", ts, after_request_id?, bar, used_pct, resets_at}` |
| `seg` (segments/1) | `{t:"seg", arm, bar, points, anchored, boundary_points?, input, output, cache_read, cache_write_5m, cache_write_1h, ts_start, ts_end}` |

Arms: `input`, `output`, `read`, `write1h`, `write5m`, `mixed` (counted, any workload), `context` (anchoring only, never counted).

A file is rejected when: the schema is unknown; a required header field is missing; `simulated: true`; `raw.url` is missing; `shared_account` is not `false`; `idle_ticks` > 0; header prices differ from `data/quota-weights/prices.json` by more than 1%; a token field is not a non-negative integer; a meter decreases inside a window; `resets_at` changes inside an arm on the bar under test. Reasons are listed in `data/quota-weights/fit.md`.
