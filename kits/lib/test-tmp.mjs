/**
 * Test-only temp folders and child processes that clean up after themselves.
 *
 * `useTmp(kit)` creates one root per test file, `<tmp>/<kit>-test-<run>-XXXXXX`, and points
 * TMPDIR at it, so os.tmpdir() in the test file and in every process it starts (kit scripts,
 * fakes) lands inside the root. A node:test after() hook removes the root, kills child
 * processes registered with ownChild() (by their own PIDs only) and runs even when tests fail;
 * an exit handler removes the root if after() never ran. <run> is the PID of the `node --test`
 * runner, so tmpGuard() can find this run's roots and nothing else.
 *
 * Site data (kits/lib/site-data.mjs): importing this file sets AIPV_SITE_OFFLINE=1 and points
 * AIPV_CACHE_DIR at an empty folder inside the root, so no test fetches the live site or reads a
 * user's cache: every kit prices from the repo copy, public/data/combined.json.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";

const REAL_TMP = process.env.KIT_TEST_REAL_TMPDIR || os.tmpdir();
process.env.KIT_TEST_REAL_TMPDIR = REAL_TMP;
// Under `node --test` each file runs in a child of the runner: the runner's PID tags the run.
export const RUN_TAG = String(process.env.NODE_TEST_CONTEXT ? process.ppid : process.pid);

const roots = new Map(); // kit -> root
const children = new Set();

function removeRoot(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

function killChildren() {
  for (const c of children) {
    if (c.exitCode == null && c.signalCode == null && c.pid) {
      try {
        process.kill(c.pid, "SIGKILL"); // own child only
      } catch {}
    }
  }
  children.clear();
}

/** The per-file root for `kit` (created on first use) and a `tmpdir(name)` that makes folders inside it. */
export function useTmp(kit) {
  let root = roots.get(kit);
  if (!root) {
    root = fs.mkdtempSync(path.join(REAL_TMP, `${kit}-test-${RUN_TAG}-`));
    roots.set(kit, root);
    process.env.TMPDIR = root;
    process.env.AIPV_SITE_OFFLINE = "1";
    process.env.AIPV_CACHE_DIR = path.join(root, "site-cache");
    after(() => {
      killChildren();
      removeRoot(root);
      assert.ok(!fs.existsSync(root), `temp root left behind: ${root}`);
    });
    process.on("exit", () => {
      killChildren();
      removeRoot(root);
    });
  }
  const r = root;
  return { root: r, tmpdir: (name = "tmp") => fs.mkdtempSync(path.join(r, `${name}-`)) };
}

/** Register a spawned child: after() kills it by its PID if it is still running. */
export function ownChild(child) {
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

/** PIDs of the runner's other test-file processes (Linux /proc; [] elsewhere). */
function siblings() {
  if (!process.env.NODE_TEST_CONTEXT) return [];
  const dir = `/proc/${process.ppid}/task`;
  if (!fs.existsSync(dir)) return [];
  const pids = [];
  for (const t of fs.readdirSync(dir)) {
    try {
      for (const p of fs.readFileSync(path.join(dir, t, "children"), "utf8").trim().split(/\s+/)) if (p && Number(p) !== process.pid) pids.push(Number(p));
    } catch {}
  }
  // Other kits' guards wait too: skip them, or two guards in one run would wait for each other.
  return pids.filter((p) => {
    try {
      return !fs.readFileSync(`/proc/${p}/cmdline`, "utf8").includes("tmp-guard.test.mjs");
    } catch {
      return false; // already gone
    }
  });
}

/**
 * The guard test for a kit: every test file in `testDir` takes its temp folders from useTmp();
 * a child process inherits the redirected TMPDIR; and once the other test files of this run have
 * exited, no `<kit>-test-<run>-*` root is left in the real temp folder.
 */
export function tmpGuard({ kit, testDir, self }) {
  const { root } = useTmp(kit);

  test(`${kit}: every test file uses the self-cleaning temp root`, () => {
    for (const f of fs.readdirSync(testDir).filter((n) => n.endsWith(".mjs") && !n.startsWith("fake-"))) {
      const src = fs.readFileSync(path.join(testDir, f), "utf8");
      assert.ok(!/mkdtempSync\(\s*path\.join\(\s*os\.tmpdir\(\)/.test(src), `${f}: mkdtemp under os.tmpdir(); use tmpdir() from the kit's test helper`);
      if (f.endsWith(".test.mjs") && f !== self) assert.ok(/["']\.\/(helpers|tmp)\.mjs["']/.test(src), `${f}: does not import the kit's temp helper`);
    }
  });

  test(`${kit}: tests and their child processes never fetch the site data`, () => {
    const r = spawnSync(process.execPath, ["-e", "process.stdout.write([process.env.AIPV_SITE_OFFLINE, process.env.AIPV_CACHE_DIR].join('|'))"], { encoding: "utf8" });
    assert.equal(r.stdout, `1|${path.join(root, "site-cache")}`);
  });

  test(`${kit}: child processes put temp files under the root`, () => {
    const r = spawnSync(process.execPath, ["-e", "process.stdout.write(require('os').tmpdir())"], { encoding: "utf8" });
    assert.equal(r.stdout, root);
  });

  test(`${kit}: no temp root of this run is left once the other test files exit`, { timeout: 900000 }, async () => {
    const deadline = Date.now() + 890000;
    while (siblings().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(siblings(), [], "other test files still running");
    const left = fs.readdirSync(REAL_TMP).filter((n) => n.startsWith(`${kit}-test-${RUN_TAG}-`) && path.join(REAL_TMP, n) !== root);
    assert.deepEqual(left, [], `left in ${REAL_TMP}`);
  });
}
