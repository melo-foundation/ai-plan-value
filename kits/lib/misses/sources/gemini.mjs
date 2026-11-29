/**
 * Gemini CLI: two local sources.
 *   1. Telemetry export (telemetry.mjs): off by default; read when --gemini-telemetry <file> or
 *      $GEMINI_TELEMETRY_OUTFILE names it. Event gemini_cli.api_response; output_token_count
 *      excludes the thoughts; tool_token_count is input (harness adapters/gemini.mjs).
 *   2. Chat recordings, written by default: ~/.gemini/tmp/<project hash>/chats/session-*.json
 *      (gemini-cli chatRecordingService; not seen on this machine, shape from the gemini-cli
 *      source): { sessionId, projectHash, messages: [{ type: "user" | "gemini" | "info" |
 *      "error", timestamp, model?, tokens?: { input (includes cached), output, cached,
 *      thoughts, tool, total } }] }. A "user" message starts a turn; each "gemini" message with
 *      tokens is a call. Read: those fields only; message text is never kept.
 * projectHash is the SHA-256 of the project folder: the kit's own task folders are left out by
 * hashing every folder under the kit work roots (three levels deep).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callOf, hasUsage, markTurns } from "../core.mjs";
import { loadTelemetry } from "./telemetry.mjs";

export const id = "gemini";
export const geminiHome = () => path.join(os.homedir(), ".gemini");
const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
export const TELEMETRY = { tool: id, provider: "google", events: ["gemini_cli.api_response"], thoughtsInOutput: false };
export const projectHash = (dir) => crypto.createHash("sha256").update(dir).digest("hex");

export function parseChat(record, file = null) {
  const s = { file, sessionId: record?.sessionId ?? null, cwd: null, projectHash: record?.projectHash ?? null, hasTurns: false, calls: [] };
  let turn = null;
  let users = 0;
  let ord = 0;
  for (const m of Array.isArray(record?.messages) ? record.messages : []) {
    ord++;
    if (m?.type === "user") {
      turn = m.id || `user-${++users}`;
      continue;
    }
    const t = m?.tokens;
    if (m?.type !== "gemini" || !t) continue;
    const input = n(t.input);
    const cached = Math.min(n(t.cached), input);
    const c = callOf({ tool: id, provider: "google", model: m.model ?? null, turnId: turn, ts: Date.parse(m.timestamp), ord, cwd: null, uncached: input - cached + n(t.tool), cachedRead: cached, cacheWrite: 0, output: n(t.output), reasoning: n(t.thoughts), dupKey: m.id && s.sessionId ? `gemini|${s.sessionId}|${m.id}` : null });
    if (!hasUsage(c)) continue;
    s.calls.push(c);
    if (turn) s.hasTurns = true;
  }
  markTurns(s.calls);
  return s;
}

export function listChats(home = geminiHome(), fromMs = null) {
  const root = path.join(home, "tmp");
  const out = [];
  const ls = (d) => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const h of ls(root))
    for (const f of ls(path.join(root, h, "chats"))) {
      if (!/^session-.*\.json$/.test(f)) continue;
      const file = path.join(root, h, "chats", f);
      if (fromMs != null && fs.statSync(file).mtimeMs < fromMs - 60_000) continue;
      out.push(file);
    }
  return out.sort();
}

/** SHA-256 of every folder under `roots`, three levels deep (the kit's task folders). */
export function kitHashes(roots) {
  const out = new Set();
  const walk = (d, depth) => {
    out.add(projectHash(d));
    if (depth <= 0) return;
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) if (e.isDirectory()) walk(path.join(d, e.name), depth - 1);
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r, 3);
  return out;
}

export function load({ fromMs = null, home = geminiHome(), telemetry = process.env.GEMINI_TELEMETRY_OUTFILE || null, roots = [] } = {}) {
  const tele = telemetry && fs.existsSync(telemetry) ? [telemetry] : [];
  const chats = listChats(home, fromMs);
  if (!tele.length && !chats.length) return { skipped: "no Gemini CLI chats (~/.gemini/tmp/*/chats) and no telemetry file: run gemini once, or pass --gemini-telemetry <file>" };
  const sessions = [...loadTelemetry(tele, TELEMETRY)];
  for (const f of chats) {
    try {
      sessions.push(parseChat(JSON.parse(fs.readFileSync(f, "utf8")), f));
    } catch {
      // a chat being written
    }
  }
  const kit = kitHashes(roots);
  return { files: tele.length + chats.length, sessions, isExcluded: (s) => !!s.projectHash && kit.has(s.projectHash) };
}
