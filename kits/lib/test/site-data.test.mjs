import { tmpdir } from "./tmp.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { loadSiteData, siteLine, cacheDir, MAX_AGE_MS, REPO_SITE } from "../site-data.mjs";

// A fake Pages server on a free port the OS picks (port 0), closed by this file: no real network.
const state = { body: null, status: 200, etag: '"v1"', hits: [], hang: false };
const server = http.createServer((req, res) => {
  state.hits.push({ url: req.url, inm: req.headers["if-none-match"] ?? null, ims: req.headers["if-modified-since"] ?? null });
  if (state.hang) return; // never answers: the loader's timeout fires
  if (state.status !== 200) {
    res.writeHead(state.status);
    return res.end("nope");
  }
  if (req.headers["if-none-match"] && req.headers["if-none-match"] === state.etag) {
    res.writeHead(304);
    return res.end();
  }
  res.writeHead(200, { "content-type": "application/json", etag: state.etag, "last-modified": "Wed, 03 Dec 2026 06:16:00 GMT" });
  res.end(state.body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${server.address().port}/data/combined.json`;
after(() => {
  server.closeAllConnections?.();
  server.close();
});

const site = (generatedAt, extra = {}) => ({ generatedAt, entries: [{ id: "x", plan: "P", baseModelId: "m", aaPricing: { inputPer1M: 1, cacheHitPer1M: 0.1, outputPer1M: 5 } }], ...extra });
const write = (file, d) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, JSON.stringify(d)));

/** A fresh case: cache dir, repo copy, captured log lines. Online unless `offline`. */
function setup({ repoAt = "2026-11-29T18:56:52.574Z", liveAt = "2026-12-03T06:16:00.000Z" } = {}) {
  const dir = tmpdir("site");
  const repoFile = path.join(dir, "repo", "combined.json");
  write(repoFile, site(repoAt, { from: "repo" }));
  state.body = JSON.stringify(site(liveAt, { from: "live" }));
  state.status = 200;
  state.hang = false;
  state.etag = '"v1"';
  state.hits = [];
  const lines = [];
  const opts = { env: {}, url: URL_, dir: path.join(dir, "cache"), repoFile, log: (l) => lines.push(l), timeoutMs: 2000 };
  return { dir, repoFile, lines, opts };
}

test("live: fetches the file, caches it with its etag and prints the build time", async () => {
  const { opts, lines } = setup();
  const r = await loadSiteData(opts);
  assert.equal(r.data.from, "live");
  assert.deepEqual(r.siteData, { source: "live", generatedAt: "2026-12-03T06:16:00.000Z" });
  assert.deepEqual(lines, ["site data: live, built 2026-12-03 06:16 UTC"]);
  assert.equal(state.hits.length, 1);
  const meta = JSON.parse(fs.readFileSync(path.join(opts.dir, "combined.meta.json"), "utf8"));
  assert.equal(meta.etag, '"v1"');
  assert.equal(meta.url, URL_);
  assert.equal(JSON.parse(fs.readFileSync(path.join(opts.dir, "combined.json"), "utf8")).from, "live");
});

test("cache hit within 6 h: no request", async () => {
  const { opts, lines } = setup();
  const t0 = Date.parse("2026-12-03T07:00:00Z");
  await loadSiteData({ ...opts, now: t0 });
  state.body = JSON.stringify(site("2026-12-03T12:00:00.000Z", { from: "newer" }));
  const r = await loadSiteData({ ...opts, now: t0 + MAX_AGE_MS - 60000 });
  assert.equal(state.hits.length, 1, "second load made a request");
  assert.equal(r.data.from, "live");
  assert.equal(r.siteData.source, "cache");
  assert.equal(lines[1], "site data: cached, built 2026-12-03 06:16 UTC");
});

test("stale cache: refetches with If-None-Match; a 304 keeps the cached copy, a 200 replaces it", async () => {
  const { opts } = setup();
  const t0 = Date.parse("2026-12-03T07:00:00Z");
  await loadSiteData({ ...opts, now: t0 });
  // unchanged on the server: 304
  const r304 = await loadSiteData({ ...opts, now: t0 + MAX_AGE_MS + 1000 });
  assert.equal(state.hits.length, 2);
  assert.equal(state.hits[1].inm, '"v1"');
  assert.equal(state.hits[1].ims, "Wed, 03 Dec 2026 06:16:00 GMT");
  assert.equal(r304.siteData.source, "live");
  assert.equal(r304.data.from, "live");
  // the 304 renewed the cache: within 6 h of it, no request
  await loadSiteData({ ...opts, now: t0 + MAX_AGE_MS + 2000 });
  assert.equal(state.hits.length, 2);
  // a new build: 200 with a new etag
  state.etag = '"v2"';
  state.body = JSON.stringify(site("2026-12-03T12:16:00.000Z", { from: "rebuilt" }));
  const r = await loadSiteData({ ...opts, now: t0 + 3 * MAX_AGE_MS });
  assert.equal(state.hits.length, 3);
  assert.equal(r.data.from, "rebuilt");
  assert.deepEqual(r.siteData, { source: "live", generatedAt: "2026-12-03T12:16:00.000Z" });
  assert.equal(JSON.parse(fs.readFileSync(path.join(opts.dir, "combined.meta.json"), "utf8")).etag, '"v2"');
});

test("fetch failure: the newest of the cache and the repo copy, with one offline line", async () => {
  // a cache newer than the repo copy wins
  {
    const { opts, lines } = setup();
    const t0 = Date.parse("2026-12-03T07:00:00Z");
    await loadSiteData({ ...opts, now: t0 });
    state.status = 500;
    const r = await loadSiteData({ ...opts, now: t0 + MAX_AGE_MS + 1 });
    assert.equal(r.data.from, "live");
    assert.equal(r.siteData.source, "cache");
    assert.equal(r.offline, "failed");
    assert.match(r.reason, /HTTP 500/);
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^site data: offline, using .*combined\.json from 2026-12-03 06:16 UTC$/);
  }
  // a repo copy newer than the cache wins (a pulled refresh after an old fetch)
  {
    const { opts, repoFile, lines } = setup({ liveAt: "2026-11-20T00:00:00.000Z", repoAt: "2026-12-01T00:00:00.000Z" });
    const t0 = Date.parse("2026-12-03T07:00:00Z");
    await loadSiteData({ ...opts, now: t0 });
    state.hang = true;
    const r = await loadSiteData({ ...opts, now: t0 + MAX_AGE_MS + 1, timeoutMs: 200 });
    assert.equal(r.data.from, "repo");
    assert.deepEqual(r.siteData, { source: "repo", generatedAt: "2026-12-01T00:00:00.000Z" });
    assert.match(r.reason, /no answer .* in 0 s/);
    assert.equal(lines[1], `site data: offline, using ${repoFile.split(process.env.HOME).join("~")} from 2026-12-01 00:00 UTC`);
  }
  // no cache, and the server sends something that is not site data: the repo copy
  {
    const { opts } = setup();
    state.body = "<html>404</html>";
    const r = await loadSiteData(opts);
    assert.equal(r.siteData.source, "repo");
    assert.match(r.reason, /not site data/);
    assert.ok(!fs.existsSync(path.join(opts.dir, "combined.json")), "cached a bad body");
  }
  // nothing reads at all: a clear error
  {
    const { opts } = setup();
    state.status = 503;
    await assert.rejects(loadSiteData({ ...opts, repoFile: path.join(opts.dir, "none.json") }), /no site data: .*HTTP 503.*--site/);
  }
});

test("--site <path> wins: no request, source path", async () => {
  const { opts, dir, lines } = setup();
  const file = path.join(dir, "mine.json");
  write(file, site("2026-10-01T00:00:00.000Z", { from: "mine" }));
  const r = await loadSiteData({ ...opts, site: file, env: { AIPV_SITE_OFFLINE: "1" } });
  assert.equal(state.hits.length, 0);
  assert.equal(r.data.from, "mine");
  assert.deepEqual(r.siteData, { source: "path", generatedAt: "2026-10-01T00:00:00.000Z" });
  assert.match(lines[0], /^site data: .*mine\.json, built 2026-10-01 00:00 UTC$/);
  await assert.rejects(loadSiteData({ ...opts, site: path.join(dir, "missing.json") }), /not found/);
  assert.equal(state.hits.length, 0);
});

test("AIPV_SITE_OFFLINE=1: no request, the newest local copy", async () => {
  const { opts, repoFile, lines } = setup();
  const r = await loadSiteData({ ...opts, env: { AIPV_SITE_OFFLINE: "1" }, offline: undefined });
  assert.equal(state.hits.length, 0);
  assert.equal(r.siteData.source, "repo");
  assert.equal(r.offline, "env");
  assert.equal(lines[0], `site data: offline (AIPV_SITE_OFFLINE), using ${repoFile.split(process.env.HOME).join("~")} from 2026-11-29 18:56 UTC`);
  // "0" and "false" leave it online
  for (const v of ["0", "false"]) {
    const s = setup();
    const r2 = await loadSiteData({ ...s.opts, env: { AIPV_SITE_OFFLINE: v }, offline: undefined });
    assert.equal(r2.siteData.source, "live");
  }
});

test("this test process is offline, with an empty cache: the default load is the repo copy", async () => {
  assert.equal(process.env.AIPV_SITE_OFFLINE, "1");
  assert.ok(cacheDir().startsWith(path.dirname(tmpdir("x"))), "AIPV_CACHE_DIR outside the test root");
  const hits = state.hits.length;
  const r = await loadSiteData({ log: null });
  assert.equal(state.hits.length, hits);
  assert.equal(r.siteData.source, "repo");
  assert.equal(r.file, REPO_SITE);
  assert.match(siteLine(r), /^site data: offline \(AIPV_SITE_OFFLINE\), using /);
});
