// node --test kits/claude-code/test/*.test.mjs
// The probe prices at data/quota-weights/prices.json (the fitter checks submissions against it);
// the site data (kits/lib/site-data.mjs) only flags a stale prices.json and is recorded.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as QW from "../../../scripts/fit-quota-weights.mjs";
import { sitePriceCheck } from "../scripts/quota-probe.mjs";

const REPO_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "public", "data", "combined.json");

async function capture(fn) {
  const lines = [];
  const saved = [console.log, console.error];
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  try {
    return { value: await fn(), lines };
  } finally {
    [console.log, console.error] = saved;
  }
}

test("sitePriceCheck: the site data's { source, generatedAt }; a warning when prices.json differs from it", async () => {
  const price = QW.priceFor(QW.loadPrices(), "claude-opus-5-5");
  const site = { generatedAt: "2026-12-03T06:16:00.000Z", entries: [{ id: "x", plan: "Claude Max", baseModelId: "claude-opus-5-5", aaPricing: { inputPer1M: price.input * 1e6, cacheHitPer1M: price.cacheRead * 1e6, outputPer1M: price.output * 1e6 } }] };
  const dir = tmpdir("site");
  const same = path.join(dir, "same.json");
  fs.writeFileSync(same, JSON.stringify(site));
  const a = await capture(() => sitePriceCheck("claude-opus-5-5", price, same));
  assert.deepEqual(a.value, { source: "path", generatedAt: "2026-12-03T06:16:00.000Z" });
  assert.equal(a.lines.length, 1, a.lines.join("\n"));
  assert.match(a.lines[0], /^site data: .*same\.json, built 2026-12-03 06:16 UTC$/);

  const moved = path.join(dir, "moved.json");
  site.entries[0].aaPricing.outputPer1M = price.output * 1e6 * 1.5;
  fs.writeFileSync(moved, JSON.stringify(site));
  const b = await capture(() => sitePriceCheck("claude-opus-5-5[1m]", price, moved));
  assert.equal(b.value.source, "path");
  assert.match(b.lines[1], /^warning: data\/quota-weights\/prices\.json differs from the site data for claude-opus-5-5\[1m\] \(output \$\d+(\.\d+)? vs \$\d+(\.\d+)?\): the probe keeps prices\.json, which the fitter checks$/);

  // offline under test: the repo copy
  const c = await capture(() => sitePriceCheck("claude-opus-5-5", price));
  assert.equal(c.value.source, "repo");
  assert.equal(c.value.generatedAt, JSON.parse(fs.readFileSync(REPO_FILE, "utf8")).generatedAt);
});
