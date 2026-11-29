/**
 * Claude Code transcripts: ~/.claude/projects/<project>/<session>.jsonl, and the subagent
 * (sidechain) transcripts under <session>/subagents/**.jsonl. $CLAUDE_CONFIG_DIR moves ~/.claude.
 *
 * Shapes (Claude Code 2.x transcripts on a real machine, 2026-11, field names only):
 *   assistant line: { type: "assistant", sessionId, agentId? (sidechain), cwd, timestamp,
 *     isSidechain, isApiErrorMessage?, message: { id, model, usage: { input_tokens,
 *     cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
 *     cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens } } } }.
 *     One API response is written as one line per content block, each with the same message.id
 *     and the same usage: a call is counted once per message.id.
 *   user line: { type: "user", promptId, isMeta?, isCompactSummary?, toolUseResult?, message }.
 *     A prompt (content a string or text / image blocks, not meta, not a compaction summary)
 *     starts a turn; tool results carry the promptId of the prompt they answer. The turn of a
 *     call is the promptId of the last user line before it (a prompt without one: a new turn).
 *   model "<synthetic>" lines are not API calls.
 * Anthropic convention: input_tokens, cache_read_input_tokens and cache_creation_input_tokens
 * are disjoint; output_tokens includes thinking. A subagent transcript is a session of its own
 * (its own cache prefix), its turns grouped the same way.
 * Read from each line: type, the flags above, promptId, sessionId, agentId, cwd, timestamp,
 * message.id / model / usage, and whether message.content holds a tool_result. Prompt text and
 * tool output are never kept.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forEachJson } from "../lines.mjs";
import { callOf, hasUsage, markTurns } from "../core.mjs";

export const id = "claude-code";
export const projectsDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");

const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const WANT = (line) => line.includes('"type":"assistant"') || line.includes('"type":"user"') || line.includes('"type": "assistant"') || line.includes('"type": "user"');

/** Is this user line a prompt (starts a turn)? */
function isPrompt(o) {
  if (o.isMeta || o.isCompactSummary || o.toolUseResult !== undefined) return false;
  const c = o.message?.content;
  if (typeof c === "string") return true;
  if (Array.isArray(c)) return !c.some((x) => x && x.type === "tool_result");
  return false;
}

/** Sessions of one transcript file (usually one; a resumed file may hold more session ids). */
export function parseTranscript(file, { readLines = (fn) => forEachJson(file, fn, WANT) } = {}) {
  const sessions = new Map(); // session key → session
  const seen = new Set();
  let turn = null;
  let synthetic = 0;
  let ord = 0;
  readLines((o) => {
    ord++;
    if (o.type === "user") {
      if (isPrompt(o)) turn = o.promptId || `prompt-${++synthetic}`;
      else if (o.promptId) turn = o.promptId;
      return;
    }
    if (o.type !== "assistant" || !o.message?.usage) return;
    const m = o.message;
    if (m.model === "<synthetic>" || o.isApiErrorMessage) return;
    if (m.id) {
      if (seen.has(m.id)) return;
      seen.add(m.id);
    }
    const u = m.usage;
    const write = n(u.cache_creation_input_tokens);
    const c = callOf({
      tool: id,
      provider: "anthropic",
      model: m.model ?? null,
      turnId: turn,
      ts: Date.parse(o.timestamp),
      ord,
      cwd: o.cwd ?? null,
      uncached: n(u.input_tokens),
      cachedRead: n(u.cache_read_input_tokens),
      cacheWrite: write,
      write1h: u.cache_creation ? n(u.cache_creation.ephemeral_1h_input_tokens) : 0,
      output: n(u.output_tokens),
      reasoning: 0,
      dupKey: m.id ? `cc|${m.id}` : null,
    });
    if (!hasUsage(c)) return;
    const key = `${o.sessionId ?? file}:${o.agentId ?? (o.isSidechain ? "side" : "main")}`;
    let s = sessions.get(key);
    if (!s) sessions.set(key, (s = { file, sessionId: key, cwd: o.cwd ?? null, hasTurns: false, calls: [] }));
    if (!s.cwd && o.cwd) s.cwd = o.cwd;
    c.sessionId = key;
    s.calls.push(c);
    if (turn) s.hasTurns = true;
  });
  for (const s of sessions.values()) markTurns(s.calls);
  return [...sessions.values()];
}

/** Transcript files written to since fromMs: <project>/*.jsonl and <project>/<session>/subagents/**.jsonl. */
export function listTranscripts(dir, fromMs = null) {
  const out = [];
  const fresh = (f) => {
    if (fromMs == null) return true;
    try {
      return fs.statSync(f).mtimeMs >= fromMs - 60_000;
    } catch {
      return false;
    }
  };
  const walkSub = (d) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkSub(p);
      else if (e.isFile() && e.name.endsWith(".jsonl") && fresh(p)) out.push(p);
    }
  };
  let projects = [];
  try {
    projects = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const pr of projects) {
    if (!pr.isDirectory()) continue;
    const pd = path.join(dir, pr.name);
    let ents = [];
    try {
      ents = fs.readdirSync(pd, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(pd, e.name);
      if (e.isFile() && e.name.endsWith(".jsonl") && fresh(p)) out.push(p);
      else if (e.isDirectory()) walkSub(path.join(p, "subagents"));
    }
  }
  return out.sort();
}

export function load({ fromMs = null, dir = projectsDir() } = {}) {
  if (!fs.existsSync(dir)) return { skipped: "no Claude Code projects folder: run claude once, or pass --claude-projects <folder>" };
  const files = listTranscripts(dir, fromMs);
  return { files: files.length, sessions: files.flatMap((f) => parseTranscript(f)) };
}
