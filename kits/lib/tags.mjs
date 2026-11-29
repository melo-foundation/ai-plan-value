/**
 * Run tags shared by the quota kits (kits/codex, kits/harness, kits/api-plan). A tag names a run's
 * work folder, its run folder (manifest, logs, rollout copies) and its result file; `run` refuses a
 * tag any of them already uses, and names the next free one. With --overwrite it deletes them first:
 * a reused folder would mix the old run's task files and rollout copies into the new run's analysis.
 * --force (start despite other processes) does not reuse a tag.
 *
 * Zero dependencies (Node ≥ 20).
 */

import fs from "node:fs";

/** Paths of tag `t` that exist; pathsOf(t) lists every path the tag would use. */
export const usedPaths = (t, pathsOf) => pathsOf(t).filter((p) => fs.existsSync(p));

/** Next free tag: a trailing number counts up (plus-A1 → plus-A2), else -2, -3, … is appended. */
export function nextTag(tag, pathsOf) {
  const m = String(tag).match(/^(.*?)(\d+)$/);
  const base = m ? m[1] : `${tag}-`;
  let n = m ? Number(m[2]) + 1 : 2;
  while (usedPaths(`${base}${n}`, pathsOf).length) n++;
  return `${base}${n}`;
}

/**
 * Before a run: returns when the tag is free. A used tag fails with the next free tag, or with
 * overwrite deletes the tag's paths and logs them.
 */
export function claimTag({ tag, pathsOf, overwrite = false, fail, log = console.log }) {
  const used = usedPaths(tag, pathsOf);
  if (!used.length) return;
  if (!overwrite) fail(`run ${tag} exists: pass --tag ${nextTag(tag, pathsOf)}, or --overwrite to delete run ${tag} and start it again`);
  for (const p of used) fs.rmSync(p, { recursive: true, force: true });
  log(`run ${tag} deleted (--overwrite): ${used.join(", ")}`);
}
