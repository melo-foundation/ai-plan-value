/**
 * Qwen Code: two local sources.
 *   1. Telemetry export (telemetry.mjs): off by default; read when --qwen-telemetry <file> or
 *      $QWEN_TELEMETRY_OUTFILE names it. Event qwen-code.api_response; output_token_count holds
 *      the thoughts (harness adapters/qwen.mjs, converter.ts).
 *   2. Chat recordings, written by default: ~/.qwen/projects/<project>/chats/<session>.jsonl
 *      (Qwen Code chatRecordingService; not seen on this machine, shape from the Qwen Code
 *      source). Records { type: "user" | "assistant" | "tool_result" | "system", sessionId, cwd,
 *      timestamp, model?, usageMetadata?: { promptTokenCount (includes cached),
 *      cachedContentTokenCount, candidatesTokenCount (includes thoughts), thoughtsTokenCount,
 *      toolUsePromptTokenCount } }. A "user" record starts a turn; each "assistant" record
 *      with usageMetadata is a call. Read: those fields only; message text is never kept.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forEachJson } from "../lines.mjs";
import { callOf, hasUsage, markTurns } from "../core.mjs";
import { loadTelemetry } from "./telemetry.mjs";

export const id = "qwen";
export const qwenHome = () => path.join(os.homedir(), ".qwen");
const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
export const TELEMETRY = { tool: id, provider: "qwen", events: ["qwen-code.api_response"], thoughtsInOutput: true };

export function parseChat(file, { readLines = (fn) => forEachJson(file, fn) } = {}) {
  const s = { file, sessionId: null, cwd: null, hasTurns: false, calls: [] };
  let turn = null;
  let users = 0;
  let ord = 0;
  readLines((r) => {
    ord++;
    s.sessionId ||= r.sessionId ?? null;
    s.cwd ||= r.cwd ?? null;
    if (r.type === "user") {
      turn = r.uuid || `user-${++users}`;
      return;
    }
    const u = r.usageMetadata;
    if (r.type !== "assistant" || !u) return;
    const input = n(u.promptTokenCount);
    const cached = Math.min(n(u.cachedContentTokenCount), input);
    const out = n(u.candidatesTokenCount);
    const reasoning = Math.min(n(u.thoughtsTokenCount), out);
    const c = callOf({ tool: id, provider: "qwen", model: r.model ?? null, turnId: turn, ts: Date.parse(r.timestamp), ord, cwd: r.cwd ?? s.cwd, uncached: input - cached + n(u.toolUsePromptTokenCount), cachedRead: cached, cacheWrite: 0, output: out - reasoning, reasoning, dupKey: r.uuid ? `qwen|${r.uuid}` : null });
    if (!hasUsage(c)) return;
    s.calls.push(c);
    if (turn) s.hasTurns = true;
  });
  markTurns(s.calls);
  return s;
}

export function listChats(home = qwenHome(), fromMs = null) {
  const root = path.join(home, "projects");
  const out = [];
  const ls = (d) => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const p of ls(root))
    for (const f of ls(path.join(root, p, "chats"))) {
      if (!f.endsWith(".jsonl")) continue;
      const file = path.join(root, p, "chats", f);
      if (fromMs != null && fs.statSync(file).mtimeMs < fromMs - 60_000) continue;
      out.push(file);
    }
  return out.sort();
}

export function load({ fromMs = null, home = qwenHome(), telemetry = process.env.QWEN_TELEMETRY_OUTFILE || null } = {}) {
  const tele = telemetry && fs.existsSync(telemetry) ? [telemetry] : [];
  const chats = fs.existsSync(path.join(home, "projects")) ? listChats(home, fromMs) : [];
  if (!tele.length && !chats.length) return { skipped: "no Qwen Code chats (~/.qwen/projects/*/chats) and no telemetry file: run qwen once, or pass --qwen-telemetry <file>" };
  return { files: tele.length + chats.length, sessions: [...loadTelemetry(tele, TELEMETRY), ...chats.map((f) => parseChat(f))] };
}
