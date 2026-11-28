/**
 * Artificial Analysis free API: committed snapshot and fetch policy.
 *
 * The key's scope allows 100 requests per fixed 24-hour window and one build costs one request per
 * page (4 pages for ~766 models). CI builds on every push to main and every 6 hours, which used to
 * exhaust the window (issue #10). The build now reads data/aa-api/models-free.json.gz and fetches live
 * only on the scheduled run, when the snapshot is older than FETCH_AFTER_HOURS, or with --refresh-aa;
 * the CI job commits the snapshot back to main after a live fetch. The last rate-limit headers go to
 * data/aa-api/rate.json so a later build can skip a fetch the window cannot cover.
 *
 * Zero external dependencies. The API key never reaches this module's logs, files or errors.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SNAPSHOT_PATH = path.join(ROOT_DIR, "data", "aa-api", "models-free.json.gz");
export const RATE_PATH = path.join(ROOT_DIR, "data", "aa-api", "rate.json");

export const FETCH_AFTER_HOURS = 6; // snapshot older than this → fetch live
export const STALE_ALERT_HOURS = 48; // snapshot older than this → data alert
export const RATE_MARGIN = 4; // requests kept in reserve beyond the pages a fetch needs
export const DEFAULT_PAGES = 4;

const HOUR = 3600 * 1000;

export function readSnapshot(file = SNAPSHOT_PATH) {
  if (!fs.existsSync(file)) return null;
  try {
    const json = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
    if (!Array.isArray(json?.data) || !json.data.length || Number.isNaN(Date.parse(json.fetchedAt))) return null;
    return json;
  } catch {
    return null;
  }
}

/** Snapshot body: the API response with all pages merged. Key order fixed so unchanged data diffs only in fetchedAt. */
export function snapshotBody(apiJson, fetchedAt) {
  return {
    fetchedAt,
    tier: apiJson.tier ?? null,
    intelligenceIndexVersion: apiJson.intelligence_index_version ?? apiJson.intelligenceIndexVersion ?? null,
    pages: apiJson.pages ?? null,
    data: apiJson.data,
  };
}

export function writeSnapshot(apiJson, fetchedAt, file = SNAPSHOT_PATH) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const buf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshotBody(apiJson, fetchedAt))), { level: 9 });
  fs.writeFileSync(`${file}.tmp`, buf);
  fs.renameSync(`${file}.tmp`, file);
}

/** Snapshot → the shape fetchAaApiModels returns (parseAaApiModels reads `data`). */
export function snapshotAsApiJson(snap) {
  return { tier: snap.tier, intelligence_index_version: snap.intelligenceIndexVersion, pages: snap.pages, data: snap.data };
}

export function readRate(file = RATE_PATH) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function writeRate(rate, file = RATE_PATH) {
  if (!rate) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(rate, null, 2)}\n`);
}

/**
 * Rate-limit state from response headers. X-RateLimit-Reset may be epoch seconds, epoch ms,
 * seconds from now, or a date; Retry-After is seconds or a date.
 */
export function rateFromHeaders(headers, status, now = new Date()) {
  const get = (k) => headers?.get?.(k) ?? null;
  const num = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
  const at = (v) => {
    if (v == null || v === "") return null;
    const n = num(v);
    if (n == null) return Number.isNaN(Date.parse(v)) ? null : new Date(Date.parse(v)).toISOString();
    if (n > 1e12) return new Date(n).toISOString();
    if (n > 1e9) return new Date(n * 1000).toISOString();
    return new Date(now.getTime() + n * 1000).toISOString();
  };
  const limit = num(get("x-ratelimit-limit"));
  const remaining = num(get("x-ratelimit-remaining"));
  const resetAt = at(get("x-ratelimit-reset"));
  const retryRaw = get("retry-after");
  const retryAfterAt = retryRaw != null && num(retryRaw) != null ? new Date(now.getTime() + num(retryRaw) * 1000).toISOString() : at(retryRaw);
  if (limit == null && remaining == null && resetAt == null && retryAfterAt == null) return null;
  return { checkedAt: now.toISOString(), status, limit, remaining, resetAt: resetAt || retryAfterAt };
}

export const ageHoursOf = (snap, now = new Date()) =>
  snap ? Math.max(0, (now.getTime() - Date.parse(snap.fetchedAt)) / HOUR) : null;

/**
 * Whether this build fetches live. Returns { fetch, reason }.
 * reason: no-key | scheduled | forced | stale | no-snapshot | fresh | rate-limit | no-fetch
 */
export function decideAaFetch({ snapshot, rate, hasKey, eventName = "", forceRefresh = false, noFetch = false, now = new Date() }) {
  const age = ageHoursOf(snapshot, now);
  if (noFetch) return { fetch: false, reason: "no-fetch" };
  let want = null;
  if (forceRefresh) want = "forced";
  else if (eventName === "schedule") want = "scheduled";
  else if (!snapshot) want = "no-snapshot";
  else if (age > FETCH_AFTER_HOURS) want = "stale";
  if (!want) return { fetch: false, reason: "fresh" };
  if (!hasKey) return { fetch: false, reason: "no-key", wanted: want };
  const needed = (snapshot?.pages || DEFAULT_PAGES) + RATE_MARGIN;
  const resetMs = Date.parse(rate?.resetAt);
  if (rate && Number.isFinite(rate.remaining) && rate.remaining < needed && resetMs > now.getTime()) {
    return { fetch: false, reason: "rate-limit", wanted: want, needed };
  }
  return { fetch: true, reason: want };
}

/**
 * Snapshot-or-live AA API data for one build.
 * Returns { json, status } where json has the fetchAaApiModels shape (or null) and status holds the
 * sources.aaApi fields this module owns: fetchedAt, cached, ageHours, rateLimit, error, fetchReason.
 * On a live success the snapshot is rewritten; the rate state is written whenever a response carried it.
 */
export async function loadAaApi({
  apiKey,
  fetchModels, // (apiKey, opts) => fetchAaApiModels result; errors carry .rate
  fetchOpts = {},
  eventName = process.env.GITHUB_EVENT_NAME || "",
  forceRefresh = false,
  noFetch = false,
  now = new Date(),
  snapshotPath = SNAPSHOT_PATH,
  ratePath = RATE_PATH,
  log = () => {},
} = {}) {
  const snapshot = readSnapshot(snapshotPath);
  const rate = readRate(ratePath);
  const decision = decideAaFetch({ snapshot, rate, hasKey: Boolean(apiKey), eventName, forceRefresh, noFetch, now });
  const fromSnapshot = (error) => {
    if (!snapshot) return { json: null, status: { cached: false, ageHours: null, fetchReason: decision.reason, rateLimit: rate, error: error || "No AA API snapshot" } };
    const ageHours = Math.round(ageHoursOf(snapshot, now) * 10) / 10;
    return {
      json: snapshotAsApiJson(snapshot),
      status: { cached: true, fetchedAt: snapshot.fetchedAt, ageHours, fetchReason: decision.reason, rateLimit: rate, error: error || null },
    };
  };

  if (!decision.fetch) {
    let error = null;
    if (decision.reason === "no-key") error = "AA_API_KEY not set";
    if (decision.reason === "rate-limit") {
      error = `Rate limit: ${rate.remaining} of ${rate.limit ?? "?"} requests left, ${decision.needed} needed; resets ${rate.resetAt}`;
    }
    log(`AA API: using snapshot (${decision.reason}${decision.wanted ? `, wanted ${decision.wanted}` : ""})`);
    return fromSnapshot(error);
  }

  log(`AA API: fetching live (${decision.reason})`);
  try {
    const json = await fetchModels(apiKey, { ...fetchOpts, onRate: (r) => writeRate(r, ratePath) });
    if (!Array.isArray(json?.data) || !json.data.length) throw new Error("API returned 0 models");
    const fetchedAt = now.toISOString();
    writeSnapshot(json, fetchedAt, snapshotPath);
    return {
      json,
      status: { cached: false, fetchedAt, ageHours: 0, fetchReason: decision.reason, rateLimit: readRate(ratePath), error: null },
    };
  } catch (err) {
    const msg = String(err?.message || err);
    log(`AA API live fetch failed (${msg}); using snapshot`);
    const out = fromSnapshot(msg);
    out.status.rateLimit = readRate(ratePath);
    return out;
  }
}

/** For scripts/check-alerts.mjs: null when the AA source is fine, else the alert error. */
export function aaApiAlert(src, staleHours = STALE_ALERT_HOURS) {
  if (!src?.ok || !src.modelCount) return src?.error || "Returned 0 records";
  if (src.cached && !(src.ageHours <= staleHours)) {
    return `Snapshot is ${src.ageHours ?? "?"} h old (limit ${staleHours} h)${src.error ? `; last fetch: ${src.error}` : ""}`;
  }
  return null;
}
