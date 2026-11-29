/**
 * Kimi Code sessions: ~/.kimi-code/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl
 * ($KIMI_CODE_HOME moves ~/.kimi-code). Kimi Code writes them by default.
 *
 * Shapes (the harness adapter adapters/kimi.mjs, from MoonshotAI/kimi-code
 * packages/core/src/llm/usage.ts; not seen on this machine):
 *   { type: "context.append_loop_event", event: { type: "step.end", turnId?, model?, usage },
 *     time? } per model call; { type: "usage.record", usageScope: "turn", model, usage, time? }
 *     per turn; usage = { inputOther, output, inputCacheRead, inputCacheCreation }.
 * inputOther, inputCacheRead and inputCacheCreation are disjoint. A call's turn is its
 * event.turnId, else the turn its usage.record closes (steps since the previous turn record).
 * Each agent's wire (main, subagents) is a session of its own. A wire with turn records but no
 * step usage has no per-call usage: it counts as a session without turn ids.
 * The harness kit's own sessions are left out by their session ids, read from the kit's task
 * logs (kits/harness/results/runs/<tag>/logs/*.out, and *.out under ~/.cache/harness-quota-runs).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forEachJson } from "../lines.mjs";
import { callOf, hasUsage, markTurns } from "../core.mjs";
import { sessionIdFrom } from "../../../harness/scripts/adapters/kimi.mjs";
import { KITS_DIR } from "../exclude.mjs";

export const id = "kimi";
export const kimiHome = () => process.env.KIMI_CODE_HOME || path.join(os.homedir(), ".kimi-code");

const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
/** "kimi-code/kimi-k3" → "kimi-k3": managed models carry the CLI's alias prefix. */
const modelOf = (m) => (m == null ? null : String(m).replace(/^kimi-code\//, ""));
const tsOf = (...xs) => {
  for (const x of xs) {
    if (x == null) continue;
    const t = typeof x === "number" ? (x < 1e12 ? x * 1000 : x) : Date.parse(x);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
};

/** One wire.jsonl → a misses session. fallbackTs: the file's mtime for records without a time. */
export function parseWire(file, { sessionId = null, fallbackTs = NaN, readLines = (fn) => forEachJson(file, fn) } = {}) {
  const s = { file, sessionId, cwd: null, hasTurns: false, calls: [] };
  let turnNo = 0;
  let pending = []; // calls since the last turn record
  let ord = 0;
  let turnRecords = 0;
  readLines((r) => {
    ord++;
    if (r.type === "metadata") {
      s.cwd = r.cwd ?? r.workDir ?? r.work_dir ?? s.cwd;
      return;
    }
    if (r.type === "usage.record" && r.usageScope === "turn") {
      turnRecords++;
      turnNo++;
      for (const c of pending) {
        c.turnId ??= `turn-${turnNo}`;
        if (c.model == null && r.model) c.model = modelOf(r.model);
      }
      pending = [];
      return;
    }
    if (r.type !== "context.append_loop_event" || r.event?.type !== "step.end" || !r.event.usage) return;
    const u = r.event.usage;
    const c = callOf({ tool: id, provider: "kimi", model: modelOf(r.event.model), turnId: r.event.turnId ?? null, ts: tsOf(r.time, r.event.time, r.timestamp, fallbackTs), ord, cwd: null, uncached: n(u.inputOther), cachedRead: n(u.inputCacheRead), cacheWrite: n(u.inputCacheCreation), output: n(u.output), reasoning: 0 });
    if (!hasUsage(c)) return;
    pending.push(c);
    s.calls.push(c);
  });
  // steps after the last turn record: a turn still open
  for (const c of pending) c.turnId ??= `turn-${turnNo + 1}`;
  for (const c of s.calls) c.cwd = s.cwd;
  s.hasTurns = s.calls.length > 0 && (turnRecords > 0 || s.calls.some((c) => c.turnId != null));
  markTurns(s.calls);
  return s;
}

/** Every wire.jsonl under <home>/sessions, written to since fromMs: { file, sessionId, agent }. */
export function listWires(home = kimiHome(), fromMs = null) {
  const root = path.join(home, "sessions");
  const out = [];
  const ls = (d) => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  };
  for (const ws of ls(root))
    for (const sid of ls(path.join(root, ws)))
      for (const agent of ls(path.join(root, ws, sid, "agents"))) {
        const f = path.join(root, ws, sid, "agents", agent, "wire.jsonl");
        let st;
        try {
          st = fs.statSync(f);
        } catch {
          continue;
        }
        if (fromMs != null && st.mtimeMs < fromMs - 60_000) continue;
        out.push({ file: f, sessionId: sid, agent, mtimeMs: st.mtimeMs });
      }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** Session ids of the harness kit's own Kimi runs, from its task logs. */
export function kitSessionIds({ kitsDir = KITS_DIR, home = os.homedir(), extra = [] } = {}) {
  const ids = new Set();
  const outs = [];
  const walk = (d, depth) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth > 0) walk(p, depth - 1);
      else if (e.isFile() && e.name.endsWith(".out")) outs.push(p);
    }
  };
  walk(path.join(kitsDir, "harness", "results", "runs"), 3);
  walk(path.join(home, ".cache", "harness-quota-runs"), 3);
  for (const d of extra) walk(d, 3);
  for (const f of outs) {
    try {
      const sid = sessionIdFrom(fs.readFileSync(f, "utf8"));
      if (sid) ids.add(sid);
    } catch {}
  }
  return ids;
}

export function load({ fromMs = null, home = kimiHome(), kitLogDirs = [] } = {}) {
  if (!fs.existsSync(path.join(home, "sessions"))) return { skipped: "no Kimi Code sessions folder (~/.kimi-code/sessions): run kimi once, or set KIMI_CODE_HOME" };
  const wires = listWires(home, fromMs);
  const kitIds = kitSessionIds({ extra: kitLogDirs });
  const sessions = wires.map((w) => {
    const s = parseWire(w.file, { sessionId: `${w.sessionId}:${w.agent}`, fallbackTs: w.mtimeMs });
    s.kitRun = kitIds.has(w.sessionId);
    return s;
  });
  return { files: wires.length, sessions, isExcluded: (s) => s.kitRun };
}
