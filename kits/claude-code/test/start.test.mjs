// node --test kits/claude-code/test/*.test.mjs
// start and status (kits/lib/detach.mjs) in the Claude Code kit: --oauth required; the job's
// environment without the Claude Code session variables, so a start from inside Claude Code
// passes the probe's CLAUDE_CODE_ENTRYPOINT check; the TUI command unsets them too, for a tmux
// server started from a Claude Code session. Fake claude and tmux binaries; no calls.
import { tmpdir } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { InteractiveBackend } from "../scripts/quota-probe.mjs";
import { SESSION_ENV } from "../../lib/detach.mjs";

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "quota-probe.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** bin/claude (prints a version) and bin/tmux (exits 0) on a PATH ahead of the real one. */
function fakes() {
  const dir = tmpdir("bin");
  fs.writeFileSync(path.join(dir, "claude"), `#!${process.execPath}\nconsole.log("2.1.332 (Claude Code)");\n`);
  fs.writeFileSync(path.join(dir, "tmux"), `#!${process.execPath}\nprocess.exit(0);\n`);
  for (const f of ["claude", "tmux"]) fs.chmodSync(path.join(dir, f), 0o755);
  return dir;
}

const envOf = (extra = {}) => ({ ...process.env, PATH: `${fakes()}${path.delimiter}${process.env.PATH}`, CLAUDE_CODE_KIT_SCRATCH: tmpdir("scratch"), AIPV_DETACH: "spawn", ...extra });

test("claude-code start: --oauth required; --dry-run chains the weekly-bar run and, with --full, the 5h-bar run, in a cleaned environment", () => {
  const env = envOf();
  const no = spawnSync(process.execPath, [PROBE, "start", "--plan", "ultra"], { encoding: "utf8", env });
  assert.equal(no.status, 1);
  assert.match(no.stderr, /start needs --oauth/);
  const guided = spawnSync(process.execPath, [PROBE, "start", "--oauth", "--drive", "guided"], { encoding: "utf8", env });
  assert.match(guided.stderr, /start drives Claude Code in tmux/);
  const r = spawnSync(process.execPath, [PROBE, "start", "--oauth", "--plan", "ultra", "--full", "--dry-run"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^step 1  run --bar 7d: node kits\/claude-code\/scripts\/quota-probe\.mjs run --bar 7d --class interactive --drive tmux --oauth --plan ultra /m);
  assert.match(r.stdout, /^step 2  run --bar 5h: .* run --bar 5h --class interactive /m);
  const envLine = r.stdout.split("\n").find((l) => l.startsWith("env "));
  for (const v of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "DISABLE_PROMPT_CACHING", "CLAUDE_CODE_PROMPT_CACHE_TTL"]) assert.ok(envLine.split(" ").includes(v), `${v} not unset: ${envLine}`);
  assert.match(envLine, /set DISABLE_AUTOUPDATER=1/);
  assert.match(r.stdout, /^tag      claude-ultra-full1$/m);
  assert.match(r.stdout, /^Do not use Claude Code or the Claude Ultra plan until it finishes\.$/m);
  assert.match(r.stdout, /^status   node kits\/claude-code\/scripts\/quota-probe\.mjs status claude-ultra-full1$/m);
});

test("claude-code start from inside a Claude Code session: the detached run passes the entrypoint check (it stops later, at the missing account id)", async () => {
  const home = tmpdir("home");
  const env = envOf({ HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "abc" });
  const r = spawnSync(process.execPath, [PROBE, "start", "--oauth", "--plan", "max", "--wait-s", "0", "--no-notify"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  const dir = path.join(env.CLAUDE_CODE_KIT_SCRATCH, "runs", "claude-max-standard1");
  const end = Date.now() + 30000;
  while (Date.now() < end && !fs.existsSync(path.join(dir, "DONE"))) await sleep(100);
  try {
    const done = JSON.parse(fs.readFileSync(path.join(dir, "DONE"), "utf8"));
    const log = fs.readFileSync(path.join(dir, "run.log"), "utf8");
    assert.equal(done.status, "failed", log);
    assert.ok(!/CLAUDE_CODE_ENTRYPOINT=.* is set/.test(log), log);
    assert.match(done.reason, /no account id found/);
    const st = spawnSync(process.execPath, [PROBE, "status", "--latest"], { encoding: "utf8", env });
    assert.match(st.stdout, /claude-max-standard1 · failed/);
  } finally {
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).pid, "SIGKILL"); // own job's runner only
    } catch {}
  }
});

test("the TUI command unsets the Claude Code session variables a tmux server may hold", () => {
  const be = new InteractiveBackend({ model: "claude-opus-5-5", effort: "low", claude: "claude" }, tmpdir("work"));
  const cmd = be.command("write1h");
  for (const v of SESSION_ENV) assert.ok(cmd.includes(`-u ${v} `), `${v} not unset in: ${cmd}`);
  assert.ok(!cmd.includes("-u CLAUDE_CODE_PROMPT_CACHE_TTL"), "the arm's own variable is set, not unset");
  assert.match(cmd, /CLAUDE_CODE_PROMPT_CACHE_TTL='1h'/);
});
