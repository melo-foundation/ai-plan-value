/**
 * Billing check workload: short multi-turn tasks whose calls write a cache, read it back and
 * produce output (and reasoning on reasoning models).
 *
 * Direct API tasks (api driver): one conversation per task over a reference table of about
 * 5,000 tokens, unique per task (seeded), so each task's first call writes a cache and its later
 * calls read it. TURNS turns per task; the last asks for a sum, which reasoning models think about.
 * Anthropic: the table carries a 1-hour cache_control and the newest user message a 5-minute one,
 * so a task writes both lifetimes (1-hour entries before 5-minute ones, as the API requires).
 *
 * Tool tasks (claude-code, gemini, qwen drivers): TOOL_TURNS short prompts per task in a folder
 * holding notes.txt; the tool's own system prompt and tool list are the cached prefix.
 */

export const TASKS_VERSION = "billing-tasks/1";
export const TURNS = 4;
export const ROWS = 420;
/** max_tokens of a direct call: room for a short answer and some reasoning. */
export const MAX_TOKENS = 1024;
/** Default stop: tasks run until the logged $ at list prices reaches this (always under --max-usd). */
export const DEFAULT_TARGET_USD = 0.5;
export const MAX_TASKS = 40;

/** Deterministic 32-bit PRNG (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kelp", "lumen", "mesa", "nectar", "onyx", "prairie", "quartz", "river", "sable", "tundra", "umber"];
const SIDES = ["north", "south", "east", "west"];

/** The task's reference table: ROWS rows `R-0001 | word | value | side`, and the values by row id. */
export function reference(seed) {
  const r = rng(1000 + seed);
  const rows = [];
  const values = {};
  for (let i = 1; i <= ROWS; i++) {
    const id = `R-${String(i).padStart(4, "0")}`;
    const v = 100 + Math.floor(r() * 9000);
    values[id] = v;
    rows.push(`${id} | ${WORDS[Math.floor(r() * WORDS.length)]} | ${v} | ${SIDES[Math.floor(r() * SIDES.length)]}`);
  }
  const text = `Reference table ${seed} (id | material | value | side). Answer from this table only.\n${rows.join("\n")}`;
  return { text, values };
}

/** The user prompts of a direct task: TURNS questions over its table, with their answers (tests only). */
export function questions(seed) {
  const { values } = reference(seed);
  const r = rng(77 + seed);
  const pick = () => `R-${String(1 + Math.floor(r() * ROWS)).padStart(4, "0")}`;
  const out = [];
  for (let i = 0; i < TURNS - 1; i++) {
    const id = pick();
    out.push({ text: `What is the value in row ${id}? Reply with the number only.`, answer: String(values[id]) });
  }
  const a = pick();
  const b = pick();
  out.push({ text: `Add the values in rows ${a} and ${b}, then subtract 17. Reply with the result only.`, answer: String(values[a] + values[b] - 17) });
  return out;
}

/** A direct task: { seed, system, turns: [user text] }. */
export function directTask(seed) {
  return { seed, system: reference(seed).text, turns: questions(seed).map((q) => q.text) };
}

export const TOOL_TURNS = 3;
/** A tool task: notes.txt in its folder and TOOL_TURNS prompts; the first reads the file. */
export function toolTask(seed) {
  const { text, values } = reference(seed);
  const ids = Object.keys(values).slice(0, 59); // the rows notes.txt holds
  const a = ids[(seed * 37) % ids.length];
  const b = ids[(seed * 53 + 11) % ids.length];
  return {
    seed,
    files: { "notes.txt": text.split("\n").slice(0, 60).join("\n") + "\n" },
    turns: [`Read notes.txt and reply with the value in row ${a}, the number only.`, `Reply with the value in row ${b} of notes.txt, the number only.`, `Add the two numbers you replied with and reply with the sum only.`],
  };
}

/** Rough token count of text (4 characters a token), for the a-priori cost ceiling. */
export const approxTokens = (s) => Math.ceil(String(s).length / 4);
