/**
 * Run tags shared by the quota kits (kits/codex, kits/harness, kits/api-plan). A tag names a run's
 * work folder, its run folder (manifest, logs, rollout copies) and its result file; `run` refuses a
 * tag any of them already uses, and names the next free one. With --overwrite it deletes them first:
 * a reused folder would mix the old run's task files and rollout copies into the new run's analysis.
 * --force (start despite other processes) does not reuse a tag. Without --tag, `run` takes the
 * first free tag of its plan and arm (freeTag: plus-A1, plus-A2, …), and --dry-run reports the
 * tag the run would use (tagLine), so a used one shows before any quota is spent.
 *
 * Zero dependencies (Node ≥ 20).
 */

import fs from "node:fs";
import path from "node:path";

// The files a detached job (kits/lib/detach.mjs) puts in the run folder of its first run.
const JOB_FILES = new Set(["job.json", "state.json", "run.log", "DONE", "env.fifo"]);

/**
 * True for the run folder of the job this process runs in (AIPV_JOB_DIR) while it holds only the
 * job's own files: `start` creates it for its log before the job's first run claims the tag.
 */
function ownJobDir(p) {
  const d = process.env.AIPV_JOB_DIR;
  if (!d || path.resolve(p) !== path.resolve(d)) return false;
  try {
    return fs.readdirSync(p).every((f) => JOB_FILES.has(f));
  } catch {
    return false;
  }
}

/** Paths of tag `t` that exist; pathsOf(t) lists every path the tag would use. */
export const usedPaths = (t, pathsOf) => pathsOf(t).filter((p) => fs.existsSync(p) && !ownJobDir(p));

/** Next free tag: a trailing number counts up (plus-A1 → plus-A2), else -2, -3, … is appended. */
export function nextTag(tag, pathsOf) {
  const m = String(tag).match(/^(.*?)(\d+)$/);
  const base = m ? m[1] : `${tag}-`;
  let n = m ? Number(m[2]) + 1 : 2;
  while (usedPaths(`${base}${n}`, pathsOf).length) n++;
  return `${base}${n}`;
}

/** First free tag `${base}N`, N = 1, 2, …: the default tag of a run without --tag. */
export function freeTag(base, pathsOf) {
  let n = 1;
  while (usedPaths(`${base}${n}`, pathsOf).length) n++;
  return `${base}${n}`;
}

/** Tag text for a plan id or plan name: lower case, runs of other characters as one "-". */
export const tagPart = (s) => String(s).toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Default tag base of a tool, plan and arm: "grok-supergrok-A" ("grok" + "SuperGrok" + "A"); a
 * plan name that starts with the tool id drops the repeat ("glm" + "GLM Coding Lite" →
 * "glm-coding-lite-"). freeTag appends the number.
 */
export function tagBase(tool, plan, arm) {
  const t = tagPart(tool);
  let p = plan ? tagPart(plan) : "";
  if (p === t || p.startsWith(`${t}-`)) p = p.slice(t.length).replace(/^-/, "");
  return `${[t, p].filter(Boolean).join("-")}-${arm}`;
}

/** The message `run` refuses a used tag with (null when the tag is free). */
export function tagRefusal(tag, pathsOf) {
  if (!usedPaths(tag, pathsOf).length) return null;
  return `run ${tag} exists: pass --tag ${nextTag(tag, pathsOf)}, or --overwrite to delete run ${tag} and start it again`;
}

/** The dry run's tag line: the tag, and whether `run` would refuse it or --overwrite delete it. */
export function tagLine(tag, pathsOf, overwrite = false) {
  const refusal = tagRefusal(tag, pathsOf);
  if (!refusal) return `${tag} (free)`;
  return overwrite ? `${tag} (used: --overwrite deletes ${usedPaths(tag, pathsOf).join(", ")})` : `${tag} (used) · ${refusal}`;
}

/**
 * Before a run: returns when the tag is free. A used tag fails with the next free tag, or with
 * overwrite deletes the tag's paths and logs them.
 */
export function claimTag({ tag, pathsOf, overwrite = false, fail, log = console.log }) {
  const used = usedPaths(tag, pathsOf);
  if (!used.length) return;
  if (!overwrite) fail(tagRefusal(tag, pathsOf));
  for (const p of used) fs.rmSync(p, { recursive: true, force: true });
  log(`run ${tag} deleted (--overwrite): ${used.join(", ")}`);
}
