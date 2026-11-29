/**
 * pi coding agent sessions: ~/.pi/agent/sessions/<cwd slug>/<time>_<id>.jsonl
 * ($PI_CODING_AGENT_DIR moves ~/.pi/agent).
 *
 * Shapes (pi sessions on a real machine, 2026-11, field names only):
 *   { type: "session", id, cwd, timestamp } first;
 *   { type: "message", id, timestamp, message: { role: "user" | "assistant" | "toolResult" |
 *     "system", provider, model, usage: { input, output, cacheRead, cacheWrite, cacheWrite1h?,
 *     reasoning?, totalTokens, cost } } };
 *   { type: "usage", kind: "cache_warm", provider, model, usage } for a cache-warming call.
 * input, cacheRead and cacheWrite are disjoint (totalTokens = input + output + cacheRead +
 * cacheWrite); reasoning is inside output; cacheWrite1h is the 1-hour part of cacheWrite.
 * A user message starts a turn: every assistant call up to the next user message is in it. A
 * cache-warming call belongs to no turn (counted in $, not in turns). Calls with no tokens
 * (aborted, errors) are dropped. Read: type, id, cwd, timestamp, role, provider, model, usage.
 * Providers: openai-codex (the ChatGPT plan), anthropic, zai, others as recorded.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forEachJson } from "../lines.mjs";
import { callOf, hasUsage, markTurns } from "../core.mjs";

export const id = "pi";
export const sessionsDir = () => path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "sessions");

const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);

function usageCall(u, { provider, model, ts, ord, cwd, turnId, nonTurn = false, dupKey = null }) {
  const out = n(u.output);
  const reasoning = Math.min(n(u.reasoning), out);
  return callOf({ tool: id, provider: provider ?? null, model: model ?? null, turnId, nonTurn, ts, ord, cwd, uncached: n(u.input), cachedRead: n(u.cacheRead), cacheWrite: n(u.cacheWrite), write1h: n(u.cacheWrite1h), output: out - reasoning, reasoning, dupKey });
}

export function parseSession(file, { readLines = (fn) => forEachJson(file, fn) } = {}) {
  const s = { file, sessionId: null, cwd: null, hasTurns: false, calls: [] };
  let turn = null;
  let users = 0;
  let ord = 0;
  readLines((o) => {
    ord++;
    const ts = Date.parse(o.timestamp);
    if (o.type === "session") {
      s.sessionId = o.id ?? s.sessionId;
      s.cwd = o.cwd ?? s.cwd;
      return;
    }
    if (o.type === "usage" && o.usage) {
      const c = usageCall(o.usage, { provider: o.provider, model: o.model, ts, ord, cwd: s.cwd, turnId: null, nonTurn: true, dupKey: o.id ? `pi|${s.sessionId}|${o.id}` : null });
      if (hasUsage(c)) s.calls.push(c);
      return;
    }
    const m = o.type === "message" ? o.message : null;
    if (!m) return;
    if (m.role === "user") {
      turn = o.id || `user-${++users}`;
      return;
    }
    if (m.role !== "assistant" || !m.usage) return;
    const c = usageCall(m.usage, { provider: m.provider, model: m.model, ts, ord, cwd: s.cwd, turnId: turn, dupKey: o.id ? `pi|${s.sessionId}|${o.id}` : null });
    if (!hasUsage(c)) return;
    s.calls.push(c);
    if (turn) s.hasTurns = true;
  });
  markTurns(s.calls);
  return s;
}

export function listSessions(dir, fromMs = null) {
  const out = [];
  let ds = [];
  try {
    ds = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of ds) {
    if (!d.isDirectory()) continue;
    let fs2 = [];
    try {
      fs2 = fs.readdirSync(path.join(dir, d.name));
    } catch {
      continue;
    }
    for (const f of fs2) {
      if (!f.endsWith(".jsonl")) continue;
      const p = path.join(dir, d.name, f);
      if (fromMs != null && fs.statSync(p).mtimeMs < fromMs - 60_000) continue;
      out.push(p);
    }
  }
  return out.sort();
}

export function load({ fromMs = null, dir = sessionsDir() } = {}) {
  if (!fs.existsSync(dir)) return { skipped: "no pi sessions folder: run pi once, or pass --pi-sessions <folder>" };
  const files = listSessions(dir, fromMs);
  return { files: files.length, sessions: files.map((f) => parseSession(f)) };
}
