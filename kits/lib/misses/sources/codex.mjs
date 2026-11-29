/**
 * Codex CLI rollouts (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, or $CODEX_HOME/sessions),
 * parsed by the Codex kit's rollout-fit.mjs: one call per token_count event whose total grew, its
 * turn the turn_id of the token_usage_record before it (else of the last task_started). Only
 * session_meta, turn_context, token_usage_record and token_count fields are read.
 *
 * OpenAI convention: input_tokens includes cached_input_tokens, so inputTotal = input_tokens and
 * uncached = input − cached (input when a call reports cached > input). Cache-write tokens are
 * part of the uncached input and priced with it: cacheWrite is 0 here. output_tokens includes
 * reasoning when last_usage_includes_reasoning is true.
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import * as RF from "../../../codex/scripts/rollout-fit.mjs";
import { callOf, markTurns } from "../core.mjs";

export const id = "codex";
export const sessionsDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");

/** One parsed rollout (RF.parseRolloutText) → a misses session. */
export function fromRollout(s) {
  const calls = s.events
    .filter((e) => e.kind === "call")
    .map((e) => {
      const u = e.usage;
      const over = u.cached > u.input;
      const outAll = e.includesReasoning ? u.output : u.output + u.reasoning;
      const reasoning = Math.min(u.reasoning, outAll);
      return callOf({
        tool: id,
        provider: "openai",
        model: e.model,
        effort: e.effort,
        turnId: e.turnId,
        ts: e.ts,
        ord: e.ord,
        cwd: s.cwd,
        inputTotal: u.input,
        uncached: over ? u.input : u.input - u.cached,
        cachedRead: u.cached,
        cacheWrite: 0,
        output: outAll - reasoning,
        reasoning,
        planType: e.rate?.planType ?? null,
        sessionId: e.sessionId,
        // forked rollouts repeat earlier calls (weights.mjs dedupe)
        dupKey: `${e.sessionId}|${e.ts}|call|${u.input}/${u.cached}/${u.output}/${u.reasoning}`,
      });
    });
  return { file: s.file, sessionId: s.sessionId, cwd: s.cwd, hasTurns: s.hasTurns, calls: markTurns(calls) };
}

/** Sessions of the rollouts touching [fromMs, toMs]. */
export function load({ fromMs = null, toMs = null, dir = sessionsDir() } = {}) {
  if (!fs.existsSync(dir)) return { skipped: `no Codex sessions folder: run codex once, or pass --codex-sessions <folder>` };
  const files = RF.listRolloutFiles(dir, fromMs, toMs);
  return { files: files.length, sessions: files.map((f) => fromRollout(RF.parseRolloutFile(f))) };
}
