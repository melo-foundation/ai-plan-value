// node --test kits/codex/test/*.test.mjs
// Detached jobs (kits/lib/detach.mjs) and the Codex kit's start, status and launcher detection:
// the notifier per platform with fake binaries on PATH; a job that outlives the process that
// started it, writes its log and DONE marker, notifies at a pause and at the end (finished,
// failed, --no-notify); the job's environment without the AI tool session's variables, in
// detached-process and tmux mode (a private tmux socket); the launching Codex session set aside
// (launched_from_tool) while a non-ancestor session still refuses. No real codex, no network.
import { tmpdir, ownChild } from "./tmp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as DT from "../../lib/detach.mjs";
import * as RF from "../scripts/rollout-fit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "..", "scripts", "codex-quota.mjs");
const FAKE = path.join(here, "fake-codex.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** bin/<name> scripts that append their argv (JSON) to <dir>/<name>.calls and exit with `code`. */
function fakeBins(names, { code = 0 } = {}) {
  const dir = tmpdir("bin");
  for (const n of names) {
    const f = path.join(dir, n);
    fs.writeFileSync(f, `#!${process.execPath}\nrequire("fs").appendFileSync(${JSON.stringify(path.join(dir, `${n}.calls`))}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exit(${code});\n`);
    fs.chmodSync(f, 0o755);
  }
  return dir;
}
const calls = (dir, n) => (fs.existsSync(path.join(dir, `${n}.calls`)) ? fs.readFileSync(path.join(dir, `${n}.calls`), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

test("notifyCommand picks notify-send on Linux, osascript on macOS, PowerShell on Windows, and none without them", () => {
  const dir = fakeBins(["notify-send", "osascript", "powershell"]);
  const env = { PATH: dir };
  const lin = DT.notifyCommand("AI Plan Value", "done", { platform: "linux", env });
  assert.equal(path.basename(lin.bin), "notify-send");
  assert.deepEqual(lin.args.slice(-2), ["AI Plan Value", "done"]);
  const mac = DT.notifyCommand("AI Plan Value", 'say "hi"', { platform: "darwin", env });
  assert.equal(path.basename(mac.bin), "osascript");
  assert.equal(mac.args[1], 'display notification "say \\"hi\\"" with title "AI Plan Value"');
  const win = DT.notifyCommand("AI Plan Value", "it's done", { platform: "win32", env });
  assert.equal(path.basename(win.bin), "powershell");
  assert.ok(win.args.includes("-NoProfile"));
  const script = win.args[win.args.length - 1];
  assert.match(script, /BurntToast/);
  assert.match(script, /Windows\.UI\.Notifications/);
  assert.match(script, /msg \*/);
  assert.match(script, /'it''s done'/, "single quotes doubled for PowerShell");
  for (const platform of ["linux", "darwin", "win32"]) assert.equal(DT.notifyCommand("t", "b", { platform, env: { PATH: tmpdir("empty") } }), null, platform);
});

test("notify logs every message; with no working notifier it rings the bell", () => {
  const ok = fakeBins(["notify-send"]);
  const lines = [];
  assert.equal(DT.notify("Measurement finished", { platform: "linux", env: { PATH: ok }, log: (l) => lines.push(l), bell: () => assert.fail("no bell when notify-send works") }), "notify-send");
  assert.deepEqual(calls(ok, "notify-send")[0].slice(-2), ["AI Plan Value", "Measurement finished"]);
  assert.deepEqual(lines, ["notify   Measurement finished"]);
  const bad = fakeBins(["notify-send"], { code: 1 });
  let rang = "";
  const l2 = [];
  assert.equal(DT.notify("x", { platform: "linux", env: { PATH: bad }, log: (l) => l2.push(l), bell: (s) => (rang += s) }), "bell");
  assert.equal(rang, "\x07");
  assert.match(l2.join("\n"), /terminal bell/);
});

test("launcherSplit: the kit's ancestors, the PIDs start recorded and their children are the launcher; any other session is not", () => {
  // 100 → 200 (codex, the launching session) → 300 (shell) → 400 (the kit); 210 is the launcher's child; 500 another codex
  const parents = { 400: 300, 300: 200, 200: 100, 100: 1, 210: 200, 500: 90, 90: 1, 700: 1 };
  const parent = (p) => parents[p] ?? null;
  const procs = [{ pid: 200 }, { pid: 210 }, { pid: 500 }];
  const r = DT.launcherSplit(procs, { self: 400, parent, env: {} });
  assert.deepEqual(r.launcher.map((p) => p.pid), [200, 210]);
  assert.deepEqual(r.others.map((p) => p.pid), [500]);
  // inside a detached job the kit's ancestors are the runner, not the launcher: AIPV_LAUNCHER_PIDS names it
  const job = DT.launcherSplit([{ pid: process.pid }, { pid: 500 }], { self: 700, parent, env: { AIPV_LAUNCHER_PIDS: String(process.pid) } });
  assert.deepEqual(job.launcher.map((p) => p.pid), [process.pid]);
  assert.deepEqual(job.others.map((p) => p.pid), [500]);
  assert.deepEqual(DT.launcherFlag("Codex"), { code: "launched_from_tool", severity: "info", detail: "launched from Codex; keep it idle until the run ends" });
});

test("ancestors walks /proc (Linux) or ps up to init", { skip: process.platform === "win32" }, () => {
  const up = DT.ancestors(process.pid);
  assert.equal(up[0], process.ppid);
  assert.ok(!up.includes(1) && !up.includes(process.pid));
});

test("a run's result carries launched_from_tool (info) when the launching session stayed open", () => {
  const r = RF.analyse({ sessions: [], prices: { models: {} }, manifest: { launcher: [{ kind: "codex" }], idle: [] } });
  assert.deepEqual(r.flags.find((f) => f.code === "launched_from_tool"), { code: "launched_from_tool", severity: "info", detail: "launched from Codex; keep it idle until the run ends" });
  assert.ok(!RF.analyse({ sessions: [], prices: { models: {} }, manifest: { launcher: [], idle: [] } }).flags.some((f) => f.code === "launched_from_tool"));
});

/** A job folder from `job` started by a short-lived parent process, which exits at once. */
function startFromParent(job, env) {
  const runsDir = tmpdir("runs");
  const spec = path.join(tmpdir("spec"), "job.json");
  fs.writeFileSync(spec, JSON.stringify({ ...job, runsDir }));
  const src = `import(${JSON.stringify(DT.DETACH_SCRIPT)}).then((DT) => { DT.startJob(JSON.parse(require("fs").readFileSync(${JSON.stringify(spec)}, "utf8"))); })`;
  const r = spawnSync(process.execPath, ["-e", src], { encoding: "utf8", env, timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  return { runsDir, dir: path.join(runsDir, job.tag), out: r.stdout };
}

async function waitDone(dir, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !fs.existsSync(path.join(dir, "DONE"))) await sleep(100);
  assert.ok(fs.existsSync(path.join(dir, "DONE")), `no DONE in ${dir}:\n${fs.existsSync(path.join(dir, "run.log")) ? fs.readFileSync(path.join(dir, "run.log"), "utf8") : "no log"}`);
  // the runner exits right after DONE and its notification
  const st = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  while (Date.now() < end && DT.jobState(dir).status !== "finished" && fs.existsSync(`/proc/${st.pid}`)) await sleep(50);
  return JSON.parse(fs.readFileSync(path.join(dir, "DONE"), "utf8"));
}

/** Kills a job's runner by its own PID if it still runs (test cleanup). */
function killRunner(dir) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    process.kill(st.pid, "SIGKILL"); // own job's runner only
  } catch {}
}

const nodeStep = (label, code) => ({ label, args: ["-e", code] });

test("start: the job outlives its parent, writes run.log and DONE, notifies at a pause and at the end; status reads it", async () => {
  const bins = fakeBins(["notify-send"]);
  const out = tmpdir("out");
  const res = path.join(out, "plus-A1.json");
  const job = {
    kit: "codex",
    tool: "Codex",
    plan: "ChatGPT Plus",
    tag: "plus-A1",
    statusCmd: "status plus-A1",
    waitS: 0,
    steps: [
      nodeStep("run A", `console.log("5h at 95%: paused until 2026-11-30T15:05:00.000Z"); setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(res)}, "{}"); console.log("run plus-A1 · result ${res}"); }, 1500)`),
      nodeStep("compare", `console.log("env " + [process.env.CLAUDECODE, process.env.CLAUDE_CODE_ENTRYPOINT, process.env.TMUX, process.env.KEEP_ME, process.env.AIPV_DETACHED].join(","))`),
    ],
    deadlineMin: null,
    send: ["send     open the issue"],
  };
  const env = { ...process.env, PATH: `${bins}${path.delimiter}${process.env.PATH}`, AIPV_DETACH: "spawn", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", TMUX: "/tmp/x,1,0", KEEP_ME: "kept" };
  const { dir, runsDir, out: printed } = startFromParent(job, env);
  try {
    for (const want of ["tag      plus-A1", `log      ${path.join(dir, "run.log")}`, "(worst case)", "Do not use Codex or the ChatGPT Plus plan until it finishes.", "status   status plus-A1", "detached pid "]) assert.ok(printed.includes(want), `start output lacks ${want}:\n${printed}`);
    // the parent has exited; the job is still running its first step (1.5 s). Under a loaded full
    // suite the runner may not have written its state yet ("starting"): poll for "running".
    let lines = [];
    let status = null;
    for (const end = Date.now() + 15000; Date.now() < end; await sleep(50)) {
      lines = [];
      status = DT.printStatus({ runsDir, tag: null, log: (l) => lines.push(l) }).status;
      if (status !== "starting") break;
    }
    assert.equal(status, "running", lines.join("\n"));
    assert.match(lines.join("\n"), /Do not use Codex or the ChatGPT Plus plan until it finishes\./);
    const done = await waitDone(dir);
    assert.equal(done.status, "finished");
    assert.deepEqual(done.results, [path.relative(DT.REPO_ROOT, res)]);
    const log = fs.readFileSync(path.join(dir, "run.log"), "utf8");
    assert.match(log, /env ,,,kept,1/, "session variables unset, the rest kept");
    const bodies = calls(bins, "notify-send").map((a) => a[a.length - 1]);
    assert.equal(bodies.length, 2, JSON.stringify(bodies));
    assert.match(bodies[0], /^Measurement paused until \d{4}-\d\d-\d\d \d\d:\d\d for a reset: still do not use Codex or the ChatGPT Plus plan\. It resumes on its own\.$/);
    assert.equal(bodies[1], `Measurement finished: you can use Codex again. Results: ${path.relative(DT.REPO_ROOT, res)}`);
    assert.match(log, /notify   Measurement finished/);
    const fin = [];
    DT.printStatus({ runsDir, tag: "plus-A1", log: (l) => fin.push(l) });
    const t = fin.join("\n");
    assert.match(t, /plus-A1 · finished/);
    assert.match(t, /You can use Codex again\./);
    assert.match(t, /^attach   .*plus-A1\.json$/m);
    assert.match(t, /^send     open the issue$/m);
  } finally {
    killRunner(dir);
  }
});

test("start: a failed step ends the job, DONE says failed with the reason, the notification names it; status gives no send link", async () => {
  const bins = fakeBins(["notify-send"]);
  const job = { kit: "codex", tool: "Codex", plan: "ChatGPT Plus", tag: "plus-A2", statusCmd: "s", waitS: 0, send: ["send     LINK"], steps: [nodeStep("run A", 'console.error("error: close these first: codex pid 42"); process.exit(1)'), nodeStep("run B", "console.log('never')")] };
  const { dir, runsDir } = startFromParent(job, { ...process.env, PATH: `${bins}${path.delimiter}${process.env.PATH}`, AIPV_DETACH: "spawn" });
  try {
    const done = await waitDone(dir);
    assert.equal(done.status, "failed");
    assert.equal(done.reason, "run A: close these first: codex pid 42");
    assert.equal(done.exits.length, 1, "run B never started");
    const bodies = calls(bins, "notify-send").map((a) => a[a.length - 1]);
    assert.deepEqual(bodies, [`Measurement failed (run A: close these first: codex pid 42): you can use Codex again. Log: ${path.relative(DT.REPO_ROOT, path.join(dir, "run.log"))}`]);
    const lines = [];
    DT.printStatus({ runsDir, tag: "plus-A2", log: (l) => lines.push(l) });
    assert.match(lines.join("\n"), /plus-A2 · failed/);
    assert.ok(!lines.join("\n").includes("LINK"));
  } finally {
    killRunner(dir);
  }
});

test("start --no-notify: no notifier runs; the log says so", async () => {
  const bins = fakeBins(["notify-send"]);
  const job = { kit: "codex", tool: "Codex", plan: "ChatGPT Plus", tag: "plus-A3", statusCmd: "s", waitS: 0, notify: false, steps: [nodeStep("run A", "console.log('ok')")] };
  const { dir } = startFromParent(job, { ...process.env, PATH: `${bins}${path.delimiter}${process.env.PATH}`, AIPV_DETACH: "spawn" });
  try {
    assert.equal((await waitDone(dir)).status, "finished");
    assert.deepEqual(calls(bins, "notify-send"), []);
    assert.match(fs.readFileSync(path.join(dir, "run.log"), "utf8"), /notify   off \(--no-notify\): Measurement finished/);
  } finally {
    killRunner(dir);
  }
});

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

test("start in tmux: a new session on a private socket; the environment, key included, reaches the job through the FIFO and is not stored", { skip: !hasTmux && "tmux not installed" }, async () => {
  const sock = `aipv-test-${process.pid}`;
  const bins = fakeBins(["notify-send"]);
  const job = { kit: "codex", tool: "Codex", plan: "ChatGPT Plus", tag: "plus-A4", statusCmd: "s", waitS: 0, steps: [nodeStep("run A", "console.log('key ' + (String(process.env.TEST_SECRET_KEY).split('').reverse().join('') === '321-tset-ks') + ' cc ' + (process.env.CLAUDECODE ?? 'unset'))")] };
  // TMUX_TMPDIR: the private server's socket lives under the test's temp root, removed with it
  const tmuxTmp = tmpdir("tmux");
  const { dir, out } = startFromParent(job, { ...process.env, PATH: `${bins}${path.delimiter}${process.env.PATH}`, AIPV_DETACH: "tmux", AIPV_TMUX_SOCKET: sock, TMUX_TMPDIR: tmuxTmp, TEST_SECRET_KEY: "sk-test-123", CLAUDECODE: "1" });
  const serverPid = () => Number(spawnSync("tmux", ["-L", sock, "display-message", "-p", "#{pid}"], { encoding: "utf8", env: { ...process.env, TMUX_TMPDIR: tmuxTmp } }).stdout.trim()) || null;
  const pid0 = serverPid();
  try {
    assert.match(out, /detached tmux session plus-A4 \(socket aipv-test-\d+\) · watch: tmux -L aipv-test-\d+ attach -t plus-A4/);
    const done = await waitDone(dir);
    assert.equal(done.status, "finished");
    assert.match(fs.readFileSync(path.join(dir, "run.log"), "utf8"), /key true cc unset/);
    assert.ok(!fs.existsSync(path.join(dir, "env.fifo")), "FIFO removed");
    for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes("sk-test-123"), `${f} holds the key`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")).mode, "tmux");
  } finally {
    killRunner(dir);
    for (const p of [pid0, serverPid()].filter(Boolean)) {
      try {
        process.kill(p, "SIGKILL"); // the test's own tmux server (private socket)
      } catch {}
    }
  }
});

// ---------------------------------------------------------------------------------------------
// the Codex kit: start, status, launcher detection
// ---------------------------------------------------------------------------------------------

const kitEnv = (extra = {}) => {
  const scratch = tmpdir("scratch");
  return { ...process.env, CODEX_QUOTA_SCRATCH: scratch, CODEX_HOME: tmpdir("codex-home"), AIPV_DETACH: "spawn", ...extra };
};

test("codex start --dry-run: standard is run A; --full chains run A, run B and compare on the next free tags; refused options", () => {
  const env = kitEnv();
  const std = spawnSync(process.execPath, [SCRIPT, "start", "--dry-run"], { encoding: "utf8", env });
  assert.equal(std.status, 0, std.stderr);
  assert.match(std.stdout, /^step 1  run A: node kits\/codex\/scripts\/codex-quota\.mjs run --arm A --tag plus-A1 · stopped after \d+ min$/m);
  assert.ok(!/step 2/.test(std.stdout));
  assert.match(std.stdout, /^Do not use Codex or the ChatGPT Plus plan until it finishes\.$/m);
  assert.match(std.stdout, /^status   node kits\/codex\/scripts\/codex-quota\.mjs status plus-A1$/m);
  assert.match(std.stdout, /^ends by  \d{4}-\d\d-\d\d \d\d:\d\d \(worst case\)$/m);
  const full = spawnSync(process.execPath, [SCRIPT, "start", "--full", "--dry-run"], { encoding: "utf8", env });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /^step 2  run B: .* run --arm B --tag plus-B1 /m);
  assert.match(full.stdout, /^step 3  compare: .* compare \S+plus-A1\.json \S+plus-B1\.json$/m);
  const bad = spawnSync(process.execPath, [SCRIPT, "start", "--tag", "x"], { encoding: "utf8", env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /start takes no --tag/);
  const none = spawnSync(process.execPath, [SCRIPT, "status", "--latest"], { encoding: "utf8", env });
  assert.match(none.stdout, /^no job in /);
});

/**
 * A stand-in Codex session (a node script named codex) that runs the kit with `args` and relays
 * its output; the kit's argv stays off the session's own command line, as with a real session.
 */
function viaCodex(args, env) {
  const dir = tmpdir("wrap");
  const f = path.join(dir, "codex");
  fs.writeFileSync(f, `#!${process.execPath}\nconst r = require("child_process").spawnSync(process.execPath, JSON.parse(process.env.KIT_ARGS), { stdio: "inherit" });\nprocess.exit(r.status ?? 1);\n`);
  fs.chmodSync(f, 0o755);
  return spawnSync(f, [], { encoding: "utf8", env: { ...env, KIT_ARGS: JSON.stringify(args) } });
}

/** A sleeping process whose argv[1] is …/codex: another open Codex session. */
function otherSession() {
  const dir = tmpdir("other");
  const f = path.join(dir, "codex");
  fs.writeFileSync(f, "setTimeout(() => {}, 60000);\n");
  return ownChild(spawn(process.execPath, [f], { stdio: "ignore" }));
}

test("codex: the launching Codex session is set aside (launched from Codex); a non-ancestor session still refuses", { skip: !fs.existsSync("/proc") && "process listing reads /proc" }, async () => {
  const env = kitEnv();
  // other test runs on the machine may have fake codex processes open: assert on this test's PIDs only
  const alone = viaCodex([SCRIPT, "check", "--codex", FAKE], env);
  const launcherPid = /^launched from Codex; keep it idle until the run ends \(pid (\d+)\)$/m.exec(alone.stdout)?.[1];
  assert.ok(launcherPid, alone.stdout);
  assert.ok(!new RegExp(`^other codex / pi processes .*pid ${launcherPid}\\b`, "m").test(alone.stdout), alone.stdout);
  const other = otherSession();
  await sleep(300);
  try {
    const chk = viaCodex([SCRIPT, "check", "--codex", FAKE], env);
    assert.match(chk.stdout, new RegExp(`^other codex / pi processes .*codex pid ${other.pid}`, "m"));
    const run = viaCodex([SCRIPT, "run", "--arm", "A", "--codex", FAKE], env);
    assert.equal(run.status, 1);
    assert.match(run.stderr, new RegExp(`close these first \\(or pass --force\\): .*codex pid ${other.pid}\\b`));
    const st = viaCodex([SCRIPT, "start"], env);
    assert.equal(st.status, 1);
    assert.match(st.stderr, new RegExp(`close these first: .*codex pid ${other.pid}\\b`));
  } finally {
    other.kill("SIGKILL"); // own child
  }
});

test("pause time keeps AM/PM from a run's local clock line", async () => {
  const { pauseOf } = await import("../../lib/detach.mjs");
  assert.equal(pauseOf("5h at 96% (largest task +4 pp): paused until 05:59 PM"), "05:59 PM");
  assert.equal(pauseOf("5h at 96%: paused until 17:59"), "17:59");
  assert.equal(pauseOf("weekly at 90%: waiting for its reset at 07:46 AM"), "07:46 AM");
  assert.equal(pauseOf("no pause here"), null);
});
