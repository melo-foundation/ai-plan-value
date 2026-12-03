// Codex kit prices: the site data (kits/lib/site-data.mjs) through pricesFromSite(), --site <file>
// wins, and `prices` writes the prices.json fallback from it. No CODEX_QUOTA_SCRATCH here: that
// switches to the fixed test prices. Offline (tmp.mjs): the default site data is the repo copy.
import { tmpdir } from "./tmp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pricesFromSite, PRICED_MODELS } from "../scripts/codex-quota.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const REPO = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "..", "public", "data", "combined.json"), "utf8"));

function cli(args, extra = {}) {
  const home = tmpdir("codex-home");
  const env = { ...process.env, CODEX_HOME: home, ...extra };
  delete env.CODEX_QUOTA_SCRATCH;
  if (!("CODEX_QUOTA_PRICES" in extra)) delete env.CODEX_QUOTA_PRICES;
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60000, env });
}
const priceLine = (out, m) => new RegExp(`^prices ${m.replace(/\./g, "\\.")} (.*)$`, "m").exec(out)?.[1];

test("check: prices from the site data (offline: the repo copy), labelled, with the site data line", () => {
  const r = cli(["check", "--codex", path.join(tmpdir("x"), "no-codex")]);
  const want = pricesFromSite(REPO, PRICED_MODELS);
  for (const m of PRICED_MODELS) {
    const p = want.models[m];
    assert.equal(priceLine(r.stdout, m), `$${p.input} / $${p.cachedInput} / $${p.output} per 1M (input / cached / output), as of ${p.asOf} · site data combined.json aaPricing`, r.stdout);
  }
  assert.match(r.stderr, /^site data: offline \(AIPV_SITE_OFFLINE\), using .*combined\.json from /m);
});

test("--site <file>: that file's prices; a file without the models fails; `prices` writes the fallback from it", () => {
  const dir = tmpdir("site");
  const site = structuredClone(REPO);
  for (const e of site.entries) if (e.baseModelId === "gpt-6-2-sol" && e.aaPricing) e.aaPricing = { ...e.aaPricing, inputPer1M: 7.77 };
  const file = path.join(dir, "combined.json");
  fs.writeFileSync(file, JSON.stringify(site));
  const r = cli(["check", "--codex", path.join(dir, "no-codex"), "--site", file]);
  assert.match(priceLine(r.stdout, "gpt-6.2-sol"), /^\$7\.77 \/ /, r.stdout + r.stderr);
  assert.match(r.stderr, /^site data: .*combined\.json, built /m);
  assert.doesNotMatch(r.stderr, /offline/);

  const bare = path.join(dir, "bare.json");
  fs.writeFileSync(bare, JSON.stringify({ generatedAt: REPO.generatedAt, entries: [] }));
  const b = cli(["check", "--codex", path.join(dir, "no-codex"), "--site", bare]);
  assert.equal(b.status, 1);
  assert.match(b.stderr, /^error: no aaPricing .* in site data for gpt-6\.2-sol/m);

  const out = path.join(dir, "prices.json");
  const w = cli(["prices", "--site", file], { CODEX_QUOTA_PRICES: out });
  assert.equal(w.status, 0, w.stderr);
  const p = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(p.models["gpt-6.2-sol"].input, 7.77);
  assert.equal(p.siteGeneratedAt, REPO.generatedAt);
  assert.match(p.source, /^AI Plan Value site data \(combined\.json\)/);
});
