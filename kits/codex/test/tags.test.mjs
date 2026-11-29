// node --test kits/codex/test/*.test.mjs
// Tag reuse (kits/lib/tags.mjs): `run` refuses a tag its work folder, run folder or result file
// already uses and names the next free tag, even with --force; --overwrite deletes them and starts the tag again.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claimTag, nextTag } from "../../lib/tags.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");

test("nextTag: a trailing number counts up past every used tag; no number → -2", () => {
  const dir = tmpdir("tags");
  try {
    const pathsOf = (t) => [path.join(dir, t)];
    fs.mkdirSync(path.join(dir, "plus-A2"));
    assert.equal(nextTag("plus-A1", pathsOf), "plus-A3");
    assert.equal(nextTag("pro20-B1", pathsOf), "pro20-B2");
    assert.equal(nextTag("2026-11-29-A", pathsOf), "2026-11-29-A-2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claimTag: a free tag passes; a used one fails with the free tag; --force deletes its paths", () => {
  const dir = tmpdir("tags");
  try {
    const pathsOf = (t) => [path.join(dir, "runs", t), path.join(dir, `${t}.json`)];
    const fail = (msg) => {
      throw new Error(msg);
    };
    const logs = [];
    claimTag({ tag: "plus-A1", pathsOf, fail, log: (l) => logs.push(l) });
    assert.equal(logs.length, 0);
    fs.mkdirSync(path.join(dir, "runs", "plus-A1"), { recursive: true });
    fs.writeFileSync(path.join(dir, "plus-A1.json"), "{}");
    assert.throws(() => claimTag({ tag: "plus-A1", pathsOf, fail }), /^Error: run plus-A1 exists: pass --tag plus-A2, or --overwrite to delete run plus-A1 and start it again$/);
    assert.ok(pathsOf("plus-A1").every((p) => fs.existsSync(p)), "nothing deleted without overwrite");
    claimTag({ tag: "plus-A1", pathsOf, overwrite: true, fail, log: (l) => logs.push(l) });
    assert.ok(pathsOf("plus-A1").every((p) => !fs.existsSync(p)));
    assert.match(logs.join("\n"), /^run plus-A1 deleted \(--overwrite\): /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("codex run: a tag with a result file, a run folder or a work folder is refused before any call, with or without --force; --overwrite deletes it", () => {
  for (const where of [["results", "plus-A1.json"], ["runs", "plus-A1"], ["work", "plus-A1"]]) {
    const dir = tmpdir("tags-run");
    try {
      const scratch = path.join(dir, "scratch");
      const p = path.join(scratch, ...where);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (p.endsWith(".json")) fs.writeFileSync(p, "{}");
      else fs.mkdirSync(p);
      const run = (...extra) => spawnSync(process.execPath, [SCRIPT, "run", "--arm", "A", "--tag", "plus-A1", "--codex", path.join(dir, "no-codex"), ...extra], { encoding: "utf8", timeout: 60000, env: { ...process.env, CODEX_HOME: path.join(dir, "home"), CODEX_QUOTA_SCRATCH: scratch } });
      for (const extra of [[], ["--force"]]) {
        const r = run(...extra);
        assert.equal(r.status, 1, where.join("/"));
        assert.match(r.stderr, /run plus-A1 exists: pass --tag plus-A2, or --overwrite to delete run plus-A1 and start it again/, `${where.join("/")} ${extra}`);
        assert.ok(fs.existsSync(p), "nothing deleted without --overwrite");
      }
      // --overwrite deletes and logs; the run then stops at the missing codex binary, before any call
      const o = run("--overwrite");
      assert.match(o.stdout, new RegExp(`run plus-A1 deleted \\(--overwrite\\): .*${where[where.length - 1].replace(".", "\\.")}`), o.stdout + o.stderr);
      assert.match(o.stderr, /codex not found/);
      assert.ok(!fs.existsSync(p), "--overwrite deleted it");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
