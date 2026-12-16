/**
 * Arena (arena.ai, formerly LMArena) leaderboards, read from Arena's own published dataset
 * (huggingface.co/datasets/lmarena-ai/leaderboard-dataset, CC BY 4.0) through the Hugging Face
 * dataset viewer API, which serves it as JSON. arena.ai's pages have no download link; the dataset is
 * Arena's official machine-readable copy of the same boards ("latest" split = the published board).
 *
 * Boards read, per model and reasoning level:
 *   agent             Agent Arena: median (p50) API cost and output tokens per task from real Agent Mode
 *                     sessions (at most the first three tasks a session), plus sessions. A "code" category
 *                     is used when the dataset publishes one; otherwise all categories (overall).
 *   agent_capability  Agent Arena index score, overall and Code category (the arena.ai "Coding Index").
 *   webdev            Code Arena (WebDev) rating.
 *   text              Text Arena rating, overall and Coding category.
 * Left out: vision, search, document, the image and video arenas (not coding work), the *_style_control
 * and *_factuality variants, and Agent Arena's per-signal subsets other than capability (bash, steerability,
 * tool use and so on: parts of the agent score, not boards of their own).
 *
 * Arena scores are votes and preferences (Bradley-Terry ratings; Agent Arena: session outcomes), not task
 * success rates, so they are separate benchmarks beside Artificial Analysis, never mixed into its indices.
 * docs/RELIABILITY.md § Sources, "Arena".
 *
 * Zero external dependencies. The last good read is kept in data/arena/leaderboard.json; a failed read
 * falls back to it and raises a data alert.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ARENA_SNAPSHOT_PATH = path.join(ROOT_DIR, "data", "arena", "leaderboard.json");
export const ARENA_SCHEMA = "ai-plan-value.arena/1";
export const ARENA_DATASET = "lmarena-ai/leaderboard-dataset";
export const ARENA_DATASET_URL = `https://huggingface.co/datasets/${ARENA_DATASET}`;
export const ARENA_API = "https://datasets-server.huggingface.co";
export const ARENA_PAGE_URL = "https://arena.ai/leaderboard";
export const ARENA_AGENT_URL = "https://arena.ai/leaderboard/agent";
export const ARENA_STALE_DAYS = 45; // a board published longer ago than this → data alert (boards are republished every few weeks)

/** Boards: dataset config, categories read, and the columns kept per row. */
export const ARENA_BOARDS = [
  { key: "agent", config: "agent", categories: ["overall", "code"], cols: ["score", "score_ci_lower", "score_ci_upper", "session_count", "cost_per_task_p50", "output_tokens_per_task_p50"] },
  { key: "agentIndex", config: "agent_capability", categories: ["overall", "code"], cols: ["index_score", "index_score_ci_lower", "index_score_ci_upper", "session_count"] },
  { key: "webdev", config: "webdev", categories: ["overall"], cols: ["rating", "rating_lower", "rating_upper", "vote_count"] },
  { key: "text", config: "text", categories: ["overall", "coding"], cols: ["rating", "rating_lower", "rating_upper", "vote_count"] },
];
const PAGE = 100; // the viewer API's largest page
const MAX_PAGES = 20;

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export function filterUrl(config, category, offset) {
  const where = encodeURIComponent(`"category"='${category}'`);
  return `${ARENA_API}/filter?dataset=${encodeURIComponent(ARENA_DATASET)}&config=${config}&split=latest&where=${where}&offset=${offset}&length=${PAGE}`;
}

/**
 * The viewer API can take longer than other sources' 30 s on its first filter of a split, and answers 5xx
 * while it builds the index; so its own fetch: 90 s per request and three tries, 5 s and 15 s apart.
 */
export async function arenaFetchText(url, { timeoutMs = 90000, tries = 3, userAgent = "ai-plan-value-refresh" } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, i === 1 ? 5000 : 15000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: { "user-agent": userAgent, accept: "application/json" }, signal: controller.signal });
      if (res.ok) return await res.text();
      last = new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      last = new Error(`${err.name === "AbortError" ? `no answer in ${timeoutMs / 1000} s` : err.message} for ${url}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}

/** One board × category, every page. Rows keep model_name, organization, rank, the publish date and `cols`. */
async function fetchCategory(fetchText, board, category) {
  const rows = [];
  let total = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const json = JSON.parse(await fetchText(filterUrl(board.config, category, page * PAGE)));
    if (!Array.isArray(json?.rows)) throw new Error(`Arena ${board.config}/${category}: no rows in the viewer API answer`);
    total = num(json.num_rows_total) ?? total;
    for (const { row } of json.rows) {
      if (!row?.model_name) continue;
      const r = { model: String(row.model_name), org: row.organization ?? null, rank: num(row.rank), date: row.leaderboard_publish_date ?? null };
      for (const c of board.cols) r[c] = num(row[c]);
      rows.push(r);
    }
    if (json.rows.length < PAGE || (total != null && rows.length >= total)) break;
  }
  return rows;
}

/** Live read of every board: { fetchedAt, dataset, boards: { key: { config, categories: { cat: { date, rows } } } } }. */
export async function fetchArena(fetchText, nowIso = new Date().toISOString()) {
  const boards = {};
  await Promise.all(
    ARENA_BOARDS.flatMap((b) =>
      b.categories.map(async (cat) => {
        const rows = await fetchCategory(fetchText, b, cat);
        boards[b.key] ||= { config: b.config, categories: {} };
        const dates = rows.map((r) => r.date).filter(Boolean).sort();
        boards[b.key].categories[cat] = { date: dates.at(-1) || null, rows: rows.map(({ date, ...r }) => r) };
      })
    )
  );
  for (const b of ARENA_BOARDS) {
    const overall = boards[b.key]?.categories?.overall;
    if (!overall?.rows?.length) throw new Error(`Arena ${b.config}: no overall rows`);
  }
  // Fixed key order so an unchanged board diffs only in fetchedAt.
  const ordered = {};
  for (const b of ARENA_BOARDS) {
    ordered[b.key] = { config: b.config, categories: {} };
    for (const c of b.categories) ordered[b.key].categories[c] = boards[b.key].categories[c];
  }
  return { schema: ARENA_SCHEMA, fetchedAt: nowIso, dataset: ARENA_DATASET, boards: ordered };
}

export function readArenaSnapshot(file = ARENA_SNAPSHOT_PATH) {
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    return json?.schema === ARENA_SCHEMA && json.boards ? json : null;
  } catch {
    return null;
  }
}

/** Writes the snapshot only when a board changed (fetchedAt alone is no change). Returns true when written. */
export function writeArenaSnapshot(snap, file = ARENA_SNAPSHOT_PATH) {
  const prev = readArenaSnapshot(file);
  if (prev && JSON.stringify(prev.boards) === JSON.stringify(snap.boards)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(snap, null, 1)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return true;
}

// ---------- names ----------
const EFFORT_WORDS = {
  none: "none",
  "non-reasoning": "none",
  "no thinking": "none",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  "x-high": "xhigh",
  "extra high": "xhigh",
  max: "max",
};

/**
 * "Claude Opus 5.5 (Max)" → { base: "Claude Opus 5.5", effort: "max" }.
 * "DeepSeek-V4-Pro (High, 20260813)" → { base, effort: "high", date: "20260813" }.
 * "Qwen3.8-Max (0902)" → { base, date: "0902" }. Older text-board slugs: "claude-opus-5.5-high" → `alt` reading
 * { base: "claude-opus-5.5", effort: "high" }.
 * Any other bracketed word ("Codex Harness", "NVFP4", "32K") is a different setup: `other` lists it.
 */
export function parseArenaName(name) {
  let base = String(name || "").trim();
  let effort = null;
  let date = null;
  const other = [];
  const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(base);
  if (m) {
    base = m[1].trim();
    for (const tok of m[2].split(",").map((t) => t.trim()).filter(Boolean)) {
      const t = tok.toLowerCase();
      if (EFFORT_WORDS[t]) effort = EFFORT_WORDS[t];
      else if (/^(?:\d{8}|\d{4})$/.test(t)) date = t;
      else other.push(tok);
    }
  }
  // Older slug-style names ("claude-opus-5.5-high"): the level is a trailing word, but so is part of some
  // model names ("Qwen3.8-Max"). Kept as a second reading, tried only when the whole name is no site model.
  const tail = !m && /^[a-z0-9.-]+$/.test(base) ? /^(.+?)-(low|medium|high|xhigh|max)$/.exec(base) : null;
  const alt = tail ? { base: tail[1], effort: tail[2], date: null, other: [] } : null;
  return { base, effort, date, other, alt };
}

const slug = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Arena names whose plain slug is not a site model id or a MODEL_ALIASES key (checked 2026-12-16 against
 * the dataset's agent, agent_capability, webdev and text boards). Each is the same model: same vendor,
 * same version; the site id carries a vendor prefix or a release date Arena writes differently.
 */
export const ARENA_ALIASES = {
  ergo: "amazon-ergo",
  "solar-pro-4": "aa-solar-pro4",
  "beam-1-0-501b-a23b": "reflection-beam",
  "deepseek-v4-1-flash-20261017": "deepseek-v4-1-flash-1017",
  "nemotron-3-5-super-vl-120b-a12b": "nemotron-3-5-super-vl",
  "nvidia-nemotron-3-5-super-vl-120b-a12b": "nemotron-3-5-super-vl",
  "nvidia-nemotron-3-ultra": "nemotron-3-ultra",
  "muse-spark-open": "aa-muse-spark-open",
  "muse-glimmer": "aa-muse-glimmer",
};

/**
 * Site model id for an Arena name, or null. `canonical(slug)` is the refresh's own resolver
 * (AA slugs + MODEL_ALIASES); `siteBases` the model ids that have rows on the site.
 */
export function arenaBase(parsed, canonical, siteBases) {
  const s = slug(parsed.base);
  const tries = [];
  if (parsed.date) tries.push(`${s}-${parsed.date.slice(-4)}`, `${s}-${parsed.date}`);
  tries.push(s, ARENA_ALIASES[s]);
  for (const t of tries.filter(Boolean)) {
    const c = canonical(ARENA_ALIASES[t] || t);
    if (siteBases.has(c)) return c;
  }
  return null;
}

/**
 * Site variant for an Arena row: { key: "base|effort" } or { reason } when it can't be placed.
 * A name with no reasoning level maps to the model's default row, or to its one level when the site
 * lists only one; with several levels and no default, Arena's level is unknown and the row is skipped.
 */
export function arenaVariant(name, canonical, siteEfforts) {
  let p = parseArenaName(name);
  if (p.other.length) return { reason: `setup "${p.other.join(", ")}" is not the plain model` };
  let base = arenaBase(p, canonical, siteEfforts);
  if (!base && p.alt) {
    base = arenaBase(p.alt, canonical, siteEfforts);
    if (base) p = p.alt;
  }
  if (!base) return { reason: "model not on the site" };
  const efforts = siteEfforts.get(base);
  if (p.effort) {
    return efforts.has(p.effort) ? { key: `${base}|${p.effort}` } : { reason: `${p.effort} level not on the site (site: ${[...efforts].join(", ")})` };
  }
  if (efforts.has("default")) return { key: `${base}|default` };
  if (efforts.size === 1) return { key: `${base}|${[...efforts][0]}` };
  return { reason: `no reasoning level given; the site lists ${[...efforts].join(", ")}` };
}

const r1 = (v) => (v == null ? null : Number(v.toFixed(1)));
const r4 = (v) => (v == null ? null : Number(v.toFixed(4)));

/**
 * Arena data per site variant. `entries` are the site rows (baseModelId, effort). Returns
 * { index: Map(variantKey → arena record), unmapped: [{ board, name, reason }], dates, counts }.
 * When two Arena rows land on one variant (an undated name and a dated release of the same model), the
 * one with more sessions or votes is kept and the other listed as unmapped.
 */
export function buildArenaIndex(snap, entries, canonical) {
  const siteEfforts = new Map();
  for (const e of entries) {
    if (!e.baseModelId) continue;
    const b = String(e.baseModelId);
    if (!siteEfforts.has(b)) siteEfforts.set(b, new Set());
    siteEfforts.get(b).add(e.effort || "default");
  }
  const index = new Map();
  const unmapped = [];
  const dates = {};
  const weight = new Map(); // `${key}|${field}` → { w: sessions/votes, name } of the kept row
  const put = (board, name, field, value, w, extra) => {
    if (value == null) return;
    const v = arenaVariant(name, canonical, siteEfforts);
    if (!v.key) {
      unmapped.push({ board, name, reason: v.reason });
      return;
    }
    const wk = `${v.key}|${field}`;
    const dupReason = `another Arena row of the same model and level has more ${board === "agent" || board === "agentIndex" ? "sessions" : "votes"}`;
    const prev = weight.get(wk);
    if (prev && prev.w >= (w ?? 0)) {
      unmapped.push({ board, name, reason: dupReason });
      return;
    }
    if (prev) unmapped.push({ board, name: prev.name, reason: dupReason });
    weight.set(wk, { w: w ?? 0, name });
    const rec = index.get(v.key) || {};
    rec[field] = value;
    Object.assign(rec, extra);
    index.set(v.key, rec);
  };
  const cat = (key, c) => snap?.boards?.[key]?.categories?.[c] || null;
  for (const b of ARENA_BOARDS) for (const c of b.categories) dates[`${b.key}.${c}`] = cat(b.key, c)?.date ?? null;

  // Agent Arena cost per task: the Code category when published, else all categories.
  const agentCode = cat("agent", "code");
  const costCat = agentCode?.rows?.some((r) => r.cost_per_task_p50 > 0) ? "code" : "overall";
  for (const r of cat("agent", costCat)?.rows || []) {
    if (!(r.cost_per_task_p50 > 0)) continue;
    put("agent", r.model, "costPerTaskUsd", r4(r.cost_per_task_p50), r.session_count, {
      costCategory: costCat,
      outputTokensPerTask: r.output_tokens_per_task_p50 > 0 ? Math.round(r.output_tokens_per_task_p50) : null,
      agentSessions: r.session_count ?? null,
    });
  }
  for (const [c, field] of [["overall", "agentIndex"], ["code", "agentCodeIndex"]]) {
    for (const r of cat("agentIndex", c)?.rows || []) put("agentIndex", r.model, field, r1(r.index_score), r.session_count);
  }
  for (const r of cat("webdev", "overall")?.rows || []) put("webdev", r.model, "webdev", r1(r.rating), r.vote_count);
  for (const [c, field] of [["overall", "text"], ["coding", "textCoding"]]) {
    for (const r of cat("text", c)?.rows || []) put("text", r.model, field, r1(r.rating), r.vote_count);
  }
  // One line per Arena name and board (a name skipped on two categories is listed once).
  const seen = new Set();
  const uniq = unmapped.filter((u) => {
    const k = `${u.board}|${u.name}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const counts = {};
  for (const f of ["costPerTaskUsd", "agentIndex", "agentCodeIndex", "webdev", "text", "textCoding"]) counts[f] = [...index.values()].filter((r) => r[f] != null).length;
  return { index, unmapped: uniq, dates, counts, costCategory: costCat };
}

/** Oldest board date, for the stale check: the board publish dates are Arena's, not the fetch time. */
export function arenaOldestDate(dates) {
  const ds = Object.entries(dates)
    .filter(([k, v]) => v && /\.overall$/.test(k))
    .map(([, v]) => v)
    .sort();
  return ds[0] || null;
}
