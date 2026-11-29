/**
 * The kits' own sessions, left out of every misses scan:
 *   - cwd under any ~/.cache/<kit>-quota-runs folder (codex, harness, …),
 *   - cwd under a run manifest's root (kits/<kit>/results/runs/<tag>/manifest.json, and the Codex
 *     kit's kits/codex/results/runs),
 *   - cwd in the temp folder under a quota-probe-* folder (the Claude Code kit's arm folders) or
 *     a <kit>-test-<run>-* folder (this repo's kit tests, kits/lib/test-tmp.mjs),
 * each also by its real path (a tool may record a symlinked folder resolved).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isUnder } from "./core.mjs";

export const KITS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const KIT_NAMES = ["codex", "harness", "api-plan", "claude-code"];
const TMP_RUN_RE = /^(?:quota-probe-|[a-z][a-z0-9-]*-test-\d+-)/;

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** Roots of the run manifests in `runsDir`/<tag>/manifest.json. */
export function manifestRoots(runsDir) {
  const out = [];
  let tags = [];
  try {
    tags = fs.readdirSync(runsDir);
  } catch {
    return out;
  }
  for (const d of tags) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(runsDir, d, "manifest.json"), "utf8"));
      if (typeof m.root === "string" && m.root) out.push(m.root);
    } catch {
      // not a run folder
    }
  }
  return out;
}

/** Every kit work root and manifest root on this machine, plus `extra` folders, with real paths. */
export function kitRoots({ home = os.homedir(), kitsDir = KITS_DIR, extra = [] } = {}) {
  const roots = [...extra];
  try {
    for (const d of fs.readdirSync(path.join(home, ".cache"))) if (/-quota-runs$/.test(d)) roots.push(path.join(home, ".cache", d));
  } catch {
    // no ~/.cache
  }
  for (const k of KIT_NAMES) roots.push(...manifestRoots(path.join(kitsDir, k, "results", "runs")));
  return [...new Set([...roots, ...roots.map(real).filter(Boolean)])];
}

/** True for a cwd inside a temp-folder run of a kit (quota-probe-*, <kit>-test-<run>-*). */
export function isKitTempPath(p, tmps = [os.tmpdir(), process.env.KIT_TEST_REAL_TMPDIR, "/tmp"]) {
  if (!p) return false;
  for (const t of [...new Set(tmps.filter(Boolean).flatMap((x) => [x, real(x)]).filter(Boolean))]) {
    if (!isUnder(p, t)) continue;
    const first = path.relative(path.resolve(t), path.resolve(p)).split(path.sep)[0];
    if (first && TMP_RUN_RE.test(first)) return true;
  }
  return false;
}

/** isExcluded(session) for the core scan: a kit temp-folder cwd, or `more(session)`. */
export const excluder = (more = null) => (s) => isKitTempPath(s.cwd) || (more ? !!more(s) : false);
