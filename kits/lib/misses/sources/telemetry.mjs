/**
 * OpenTelemetry file exports of Gemini CLI and Qwen Code (GEMINI_TELEMETRY_OUTFILE,
 * QWEN_TELEMETRY_OUTFILE): JSON records back to back, pretty-printed or one per line. Off by
 * default; read only when the user names the file.
 *
 * One call per <prefix>.api_response log record: attributes { "event.name", "event.timestamp",
 * "session.id", prompt_id, model, input_token_count (includes cached), cached_content_token_count,
 * output_token_count, thoughts_token_count, tool_token_count }. prompt_id is the user prompt the
 * call answers: the turn. Read: those attributes only (prompts are logged only with
 * *_TELEMETRY_LOG_PROMPTS, and never read here).
 */

import fs from "node:fs";
import { splitJsonStream } from "../../../harness/scripts/lib/util.mjs";
import { callOf, hasUsage, markTurns } from "../core.mjs";

const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);

/**
 * Sessions of a telemetry export. `events`: accepted event names. thoughtsInOutput: true when
 * output_token_count already holds the thoughts (Qwen Code), false when it does not (Gemini CLI).
 */
export function parseTelemetry(text, { tool, provider, events, thoughtsInOutput, file = null }) {
  const sessions = new Map();
  let ord = 0;
  const visit = (o) => {
    if (!o || typeof o !== "object") return;
    const at = o.attributes && typeof o.attributes === "object" ? o.attributes : null;
    if (at && events.includes(at["event.name"]) && at.input_token_count != null) {
      ord++;
      const input = n(at.input_token_count);
      const cached = Math.min(n(at.cached_content_token_count), input);
      const thoughts = n(at.thoughts_token_count);
      const out = n(at.output_token_count);
      const reasoning = thoughtsInOutput ? Math.min(thoughts, out) : thoughts;
      const output = thoughtsInOutput ? out - reasoning : out;
      const sid = String(at["session.id"] ?? "unknown");
      const c = callOf({ tool, provider, model: at.model ?? null, turnId: at.prompt_id ? String(at.prompt_id) : null, ts: Date.parse(at["event.timestamp"] ?? o.timestamp ?? ""), ord, cwd: null, uncached: input - cached + n(at.tool_token_count), cachedRead: cached, cacheWrite: 0, output, reasoning });
      if (!hasUsage(c)) return;
      let s = sessions.get(sid);
      if (!s) sessions.set(sid, (s = { file, sessionId: sid, cwd: null, hasTurns: false, calls: [] }));
      s.calls.push(c);
      if (c.turnId) s.hasTurns = true;
      return;
    }
    for (const v of Array.isArray(o) ? o : Object.values(o)) if (v && typeof v === "object") visit(v);
  };
  for (const v of splitJsonStream(text).values) visit(v);
  for (const s of sessions.values()) markTurns(s.calls);
  return [...sessions.values()];
}

export function loadTelemetry(files, opts) {
  const sessions = [];
  for (const f of files) sessions.push(...parseTelemetry(fs.readFileSync(f, "utf8"), { ...opts, file: f }));
  return sessions;
}
