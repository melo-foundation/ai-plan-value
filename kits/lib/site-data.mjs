/**
 * The site's data (combined.json) for every kit: API list prices, plan fees and site multiples.
 *
 * CI rebuilds combined.json every 6 hours and deploys it to Pages without committing it, so the
 * repo copy (public/data/combined.json) in a downloaded tarball can be days old. Order:
 *   1. an explicit path (--site <path>, or a kit's own env override): that file, no network;
 *   2. AIPV_SITE_OFFLINE=1: no network, the newest of the cache and the repo copy;
 *   3. the cache, when fetched less than 6 hours ago (CI's refresh interval);
 *   4. the live file from Pages (15 s timeout; a conditional request when a stale cache has an
 *      ETag / Last-Modified), written to the cache;
 *   5. on any fetch failure: the newest of the cache and the repo copy, by generatedAt.
 * One line on stderr names the data and its build time; siteData { source, generatedAt } goes into
 * every result and report file. No path goes into siteData: reports are sent in.
 *
 * Env: AIPV_SITE_OFFLINE=1 (tests, air-gapped use), AIPV_CACHE_DIR (default
 * $XDG_CACHE_HOME/ai-plan-value or ~/.cache/ai-plan-value), AIPV_SITE_URL (default SITE_URL).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SITE_URL = "https://melo-foundation.github.io/ai-plan-value/data/combined.json";
export const REPO_SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "data", "combined.json");
export const MAX_AGE_MS = 6 * 3600000;
export const TIMEOUT_MS = 15000;
export const OFFLINE_ENV = "AIPV_SITE_OFFLINE";
export const CACHE_ENV = "AIPV_CACHE_DIR";
export const URL_ENV = "AIPV_SITE_URL";
const CACHE_FILE = "combined.json";
const META_FILE = "combined.meta.json";

const truthy = (v) => v != null && v !== "" && v !== "0" && String(v).toLowerCase() !== "false";

/** The cache folder: AIPV_CACHE_DIR, else $XDG_CACHE_HOME/ai-plan-value, else ~/.cache/ai-plan-value. */
export function cacheDir(env = process.env) {
  if (env[CACHE_ENV]) return path.resolve(env[CACHE_ENV]);
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ai-plan-value");
}

/** "2026-12-03 06:16 UTC" for an ISO time; "unknown date" when absent or unparsable. */
export function builtText(iso) {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return "unknown date";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const home = (p) => (p ? p.split(os.homedir()).join("~") : p);

/** A parsed site file, or null when it is missing, unreadable or not site data. */
function readSite(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return valid(data) ? data : null;
  } catch {
    return null;
  }
}

const valid = (d) => !!d && typeof d === "object" && Array.isArray(d.entries);
const genMs = (d) => {
  const ms = Date.parse(d?.generatedAt ?? "");
  return Number.isFinite(ms) ? ms : -Infinity;
};

function readMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8"));
  } catch {
    return null;
  }
}

/** Write via a temp file and rename, so a reader never sees half a file. */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function saveCache(dir, text, meta) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (text != null) writeAtomic(path.join(dir, CACHE_FILE), text);
    writeAtomic(path.join(dir, META_FILE), JSON.stringify(meta, null, 2) + "\n");
  } catch {
    // a read-only cache folder costs a refetch next time, nothing else
  }
}

/** The newest of the cache and the repo copy, by generatedAt (the cache wins a tie); null when neither reads. */
function newestLocal(dir, repoFile) {
  const c = readSite(path.join(dir, CACHE_FILE));
  const r = readSite(repoFile);
  if (c && (!r || genMs(c) >= genMs(r))) return { data: c, source: "cache", file: path.join(dir, CACHE_FILE) };
  if (r) return { data: r, source: "repo", file: repoFile };
  return null;
}

/** The one line a kit prints about the data it used. */
export function siteLine(r) {
  const built = builtText(r.siteData.generatedAt);
  if (r.siteData.source === "path") return `site data: ${home(r.file)}, built ${built}`;
  if (r.offline) return `site data: offline${r.offline === "env" ? ` (${OFFLINE_ENV})` : ""}, using ${home(r.file)} from ${built}`;
  if (r.siteData.source === "cache") return `site data: cached, built ${built}`;
  return `site data: live, built ${built}`;
}

/**
 * Load the site data. Returns { data, siteData: { source: "live"|"cache"|"repo"|"path",
 * generatedAt }, file, offline: false | "env" | "failed", reason }; prints siteLine() with `log`
 * (stderr by default; null for none). Throws only when no copy at all can be read.
 */
export async function loadSiteData({
  site = null,
  env = process.env,
  url = env[URL_ENV] || SITE_URL,
  dir = cacheDir(env),
  repoFile = REPO_SITE,
  offline = truthy(env[OFFLINE_ENV]),
  timeoutMs = TIMEOUT_MS,
  maxAgeMs = MAX_AGE_MS,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  log = (l) => console.error(l),
} = {}) {
  const done = (r) => {
    r.siteData = { source: r.source, generatedAt: r.data.generatedAt ?? null };
    delete r.source;
    if (log) log(siteLine(r));
    return r;
  };

  if (typeof site === "string" && site) {
    const file = path.resolve(site);
    if (!fs.existsSync(file)) throw new Error(`${file} not found: pass --site <path to combined.json>`);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!valid(data)) throw new Error(`${file}: not site data (no entries[])`);
    return done({ data, source: "path", file, offline: false });
  }

  const fallback = (why, reason) => {
    const r = newestLocal(dir, repoFile);
    if (!r) throw new Error(`no site data: ${reason}, and neither ${path.join(dir, CACHE_FILE)} nor ${repoFile} reads; pass --site <path to combined.json>`);
    return done({ ...r, offline: why, reason });
  };
  if (offline) return fallback("env", `${OFFLINE_ENV} is set`);

  const cacheFile = path.join(dir, CACHE_FILE);
  const meta = readMeta(dir);
  const cached = meta ? readSite(cacheFile) : null;
  const fetchedMs = Date.parse(meta?.fetchedAt ?? "");
  if (cached && meta.url === url && Number.isFinite(fetchedMs) && now - fetchedMs >= 0 && now - fetchedMs < maxAgeMs) {
    return done({ data: cached, source: "cache", file: cacheFile, offline: false });
  }

  const headers = { "user-agent": "ai-plan-value-kits" };
  if (cached && meta.url === url) {
    if (meta.etag) headers["if-none-match"] = meta.etag;
    if (meta.lastModified) headers["if-modified-since"] = meta.lastModified;
  }
  let res;
  let text;
  try {
    if (typeof fetchImpl !== "function") throw new Error("no fetch in this Node (needs 18+)");
    res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 304 && cached) {
      saveCache(dir, null, { ...meta, fetchedAt: new Date(now).toISOString() });
      return done({ data: cached, source: "live", file: cacheFile, offline: false });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  } catch (err) {
    return fallback("failed", err?.name === "TimeoutError" ? `no answer from ${url} in ${Math.round(timeoutMs / 1000)} s` : `${url}: ${err?.message || err}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!valid(data)) return fallback("failed", `${url}: not site data`);
  saveCache(dir, text, { url, fetchedAt: new Date(now).toISOString(), etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified"), generatedAt: data.generatedAt ?? null });
  return done({ data, source: "live", file: cacheFile, offline: false });
}

/** One siteData for a result built from several runs: null when none has one, the one when all agree, else the distinct ones. */
export function mergeSiteData(list) {
  const seen = new Map();
  for (const s of list) if (s && s.source) seen.set(`${s.source}|${s.generatedAt ?? ""}`, { source: s.source, generatedAt: s.generatedAt ?? null });
  const all = [...seen.values()];
  return all.length === 0 ? null : all.length === 1 ? all[0] : all;
}
