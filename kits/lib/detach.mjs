/**
 * Detached measurement jobs shared by the quota kits (kits/codex, kits/harness, kits/api-plan,
 * kits/claude-code): `start` launches the standard or full measurement as one background job that
 * outlives the AI tool session that launched it, and `status` reads its log and DONE marker.
 *
 * Why: an AI tool running on the very subscription being measured cannot run the measurement in
 * the foreground: every message it sends while it watches lands on the meter. It can launch a
 * detached job and then stay idle, which uses nothing. The job waits START_WAIT_S first, so the
 * tool's last reply is metered before the run's first idle check.
 *
 * A job is a folder `<runs>/<tag>/` holding job.json (what to run), state.json (runner pid, the
 * step it is on), run.log (every step's output) and, at the end, DONE (outcome and result files).
 * The runner is `node kits/lib/detach.mjs run-job <folder>`, started in `tmux new -d` when tmux
 * exists (the user can attach and watch), else as a detached process in its own session (setsid,
 * the same as `setsid nohup … &`). Its steps run one after another; a failed step ends the job.
 *
 * Environment: the steps get the launching shell's environment minus SESSION_ENV (the variables an
 * AI tool session sets for its own children) and the kit's own `unset` list. A tmux pane would get
 * the tmux server's environment instead, so in tmux mode the runner reads its environment from a
 * FIFO that `start` writes once and removes: API keys reach the job without touching the disk or
 * any command line.
 *
 * Launcher processes: the kits refuse to run while another session of the measured tool is open.
 * The session that launched the kit is not another session: launcherSplit() sets aside the kit's
 * own ancestors (and, inside a job, the ancestors `start` recorded in AIPV_LAUNCHER_PIDS) and
 * their descendants. The run then flags `launched_from_tool` (info); its idle checks and
 * meter-jump detection catch the launcher being used during the run.
 *
 * Notifications: at the end (finished, failed or stopped) and at a long pause the runner sends a
 * desktop notification (notify-send, osascript, a PowerShell toast; else a terminal bell), and
 * always writes the line to run.log. No AI and no network.
 *
 * Zero dependencies (Node ≥ 20).
 */

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
export const DETACH_SCRIPT = __filename;
export const REPO_ROOT = path.resolve(path.dirname(__filename), "..", "..");
export const TITLE = "AI Plan Value";
/** Seconds the job waits before its first step: the launching tool's last reply lands first. */
export const START_WAIT_S = 60;
/** Files a job puts in its folder; a run folder holding only these is still free for the job's own run (kits/lib/tags.mjs). */
export const JOB_FILES = ["job.json", "state.json", "run.log", "DONE", "env.fifo"];
export const ISSUE_URL = "https://github.com/melo-foundation/ai-plan-value/issues/new?template=quota-measurement.yml";

/**
 * Variables an AI tool session sets for the processes it starts (Claude Code, Codex, tmux). A job
 * started from inside one of them must not carry them: Claude Code reads CLAUDE_CODE_ENTRYPOINT
 * and CLAUDECODE as "launched by Claude Code", and TMUX would point the job's own tmux calls at
 * the pane it was started from.
 */
export const SESSION_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "AI_AGENT",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "TMUX",
  "TMUX_PANE",
];

/** `env` minus SESSION_ENV and `unset`, plus `set`. */
export function cleanEnv(env = process.env, { unset = [], set = {} } = {}) {
  const out = { ...env };
  for (const k of [...SESSION_ENV, ...unset]) delete out[k];
  return { ...out, ...set };
}

// ---------------------------------------------------------------------------------------------
// processes
// ---------------------------------------------------------------------------------------------

/** Parent PID of `pid`: /proc/<pid>/stat on Linux, `ps -o ppid=` elsewhere; null when unknown. */
export function parentOf(pid, { platform = process.platform } = {}) {
  if (platform === "linux" && fs.existsSync("/proc")) {
    try {
      const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // pid (comm) state ppid …: comm may hold spaces and parentheses, so read after the last ")"
      const ppid = Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]);
      return Number.isInteger(ppid) ? ppid : null;
    } catch {
      return null;
    }
  }
  if (platform === "win32") return null;
  const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  const ppid = Number(String(r.stdout || "").trim());
  return r.status === 0 && Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

/** Ancestors of `pid`, nearest first, init (1) and the idle task (0) left out. */
export function ancestors(pid = process.pid, opts = {}) {
  const out = [];
  const seen = new Set([pid]);
  for (let p = parentOf(pid, opts); p != null && p > 1 && !seen.has(p) && out.length < 256; p = parentOf(p, opts)) {
    out.push(p);
    seen.add(p);
  }
  return out;
}

/** Command line of `pid` (Linux /proc, else `ps -o command=`), or null. */
export function cmdlineOf(pid) {
  if (fs.existsSync("/proc")) {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ") || null;
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") return null;
  const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? String(r.stdout).trim() || null : null;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0); // signal 0: existence check only, nothing is sent
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** PIDs `start` recorded as the launcher (AIPV_LAUNCHER_PIDS, comma-separated) that still run. */
export function recordedLaunchers(env = process.env) {
  return String(env.AIPV_LAUNCHER_PIDS || "")
    .split(",")
    .map(Number)
    .filter((p) => Number.isInteger(p) && p > 1 && alive(p));
}

/**
 * Splits `procs` ({pid, …}[], the tool's processes the kit found) into the launcher (the kit's own
 * ancestors, the PIDs `start` recorded, and every descendant of either) and the others, which
 * still block a run. `parent` and `self` are for tests.
 */
export function launcherSplit(procs, { self = process.pid, env = process.env, parent = (p) => parentOf(p) } = {}) {
  const up = (pid) => {
    const out = [];
    const seen = new Set([pid]);
    for (let p = parent(pid); p != null && p > 1 && !seen.has(p) && out.length < 256; p = parent(p)) {
      out.push(p);
      seen.add(p);
    }
    return out;
  };
  // the launcher is the tool's own processes among the ancestors, not every ancestor (a terminal or
  // the init of a user session is everybody's ancestor)
  const pids = new Set(procs.map((p) => p.pid));
  const mine = new Set([...up(self).filter((p) => pids.has(p)), ...recordedLaunchers(env)]);
  const launcher = [];
  const others = [];
  for (const p of procs) (mine.has(p.pid) || up(p.pid).some((a) => mine.has(a)) ? launcher : others).push(p);
  return { launcher, others };
}

/** The flag a run records when the launching tool session stays open: info only. */
export const launcherFlag = (tool) => ({ code: "launched_from_tool", severity: "info", detail: `launched from ${tool}; keep it idle until the run ends` });
export const launcherLine = (tool) => `launched from ${tool}; keep it idle until the run ends`;

// ---------------------------------------------------------------------------------------------
// notifications
// ---------------------------------------------------------------------------------------------

/** First executable `bin` on PATH (env.PATH), or null. */
export function whichOn(bin, env = process.env, platform = process.platform) {
  const exts = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        if (fs.statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const asq = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
// The AppID of Windows PowerShell: toasts from an unregistered AppID are dropped on Windows 10/11.
const PS_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * The notification command for `platform`: { bin, args } or null when none is installed.
 * Linux notify-send; macOS osascript; Windows PowerShell (BurntToast when installed, else the
 * built-in Windows.UI.Notifications toast, else `msg *`).
 */
export function notifyCommand(title, body, { platform = process.platform, env = process.env } = {}) {
  if (platform === "darwin") {
    const bin = whichOn("osascript", env, platform);
    return bin ? { bin, args: ["-e", `display notification "${asq(body)}" with title "${asq(title)}"`] } : null;
  }
  if (platform === "win32") {
    const bin = whichOn("powershell", env, platform) || whichOn("pwsh", env, platform);
    if (!bin) return null;
    const script = [
      `$t=${psq(title)}; $b=${psq(body)}`,
      "if (Get-Module -ListAvailable -Name BurntToast) { Import-Module BurntToast; New-BurntToastNotification -Text $t,$b }",
      "else { try {",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
      "$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      "$n = $x.GetElementsByTagName('text'); $n.Item(0).AppendChild($x.CreateTextNode($t)) > $null; $n.Item(1).AppendChild($x.CreateTextNode($b)) > $null",
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${psq(PS_APP_ID)}).Show([Windows.UI.Notifications.ToastNotification]::new($x))`,
      '} catch { msg * "$t`n$b" } }',
    ].join("; ");
    return { bin, args: ["-NoProfile", "-NonInteractive", "-Command", script] };
  }
  const bin = whichOn("notify-send", env, platform);
  return bin ? { bin, args: ["--app-name", title, title, body] } : null;
}

/**
 * Sends one notification. Always writes `notify   <body>` through `log`; when no notifier is
 * installed or it fails, also rings the terminal bell on `bell`. Returns the notifier used, or
 * "bell".
 */
export function notify(body, { title = TITLE, platform = process.platform, env = process.env, log = () => {}, bell = (s) => process.stdout.write(s) } = {}) {
  log(`notify   ${body}`);
  const c = notifyCommand(title, body, { platform, env });
  if (c) {
    const r = spawnSync(c.bin, c.args, { env, stdio: "ignore", timeout: 20000 });
    if (r.status === 0) return path.basename(c.bin);
  }
  try {
    bell("\x07");
  } catch {}
  log("notify   no desktop notifier worked: terminal bell");
  return "bell";
}

// ---------------------------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------------------------

const pad = (s) => String(s).padEnd(9);
export const localTime = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** "3 h 15 min" → 195, "45 min" → 45, "2 h" → 120; null when it does not parse. */
export function minutesOf(text) {
  const m = /^(?:(\d+) h)?\s*(?:(\d+) min)?$/.exec(String(text || "").trim());
  if (!m || (m[1] == null && m[2] == null)) return null;
  return Number(m[1] || 0) * 60 + Number(m[2] || 0);
}

/** Shell-quoted argv for printing. */
const sq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
const rel = (p) => (path.isAbsolute(p) && p.startsWith(REPO_ROOT + path.sep) ? path.relative(REPO_ROOT, p) : p);
export const showCmd = (args) => ["node", ...args.map((a) => (path.isAbsolute(a) ? rel(a) : a))].map(sq).join(" ");

/** Options a kit's `start` passes on to every `run` step: every option but the ones `start` itself takes. */
export function passArgs(a, drop = []) {
  const own = new Set(["_", "full", "no-notify", "wait-s", "dry-run", "max-hours-job", ...drop]);
  const out = [];
  for (const [k, v] of Object.entries(a)) {
    if (own.has(k)) continue;
    if (v === true) out.push(`--${k}`);
    else out.push(`--${k}`, String(v));
  }
  return out;
}

/** Runs `node <args>` and returns its stdout and status (dry runs, no quota). */
export function nodeOut(args, { env = process.env } = {}) {
  const r = spawnSync(process.execPath, args, { encoding: "utf8", env, cwd: REPO_ROOT, timeout: 120000 });
  return { status: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

/** The `tag  <tag> (free)` line of a dry run: the tag, or null when the tag is used. */
export const freeTagOf = (out) => /^tag\s+(\S+) \(free\)/m.exec(out)?.[1] ?? null;

/**
 * Writes the job folder and launches the runner detached, then prints the tag, the log, the
 * worst-case end, the do-not-use line and the status command, and returns. With dryRun it prints
 * the same and the steps, and launches nothing.
 *
 * job: { kit, tool, plan, tag, runsDir, statusCmd, steps: [{ label, args, deadlineMin?, tailMin? }],
 *        unset?, set?, expected?, send?, waitS?, notify?, launcher? }
 *   deadlineMin: minutes after which the runner sends the step SIGINT once (the kits stop after the
 *   current task and analyse); tailMin: minutes a stopped step may still take. The worst-case end
 *   is now + waitS + Σ(deadlineMin + tailMin).
 */
export function startJob(job, { dryRun = false, log = console.log, env = process.env, mode = env.AIPV_DETACH || null } = {}) {
  const waitS = job.waitS ?? START_WAIT_S;
  const totalMin = job.steps.reduce((s, x) => s + (x.deadlineMin ?? 0) + (x.tailMin ?? 0), 0);
  const createdMs = Date.now();
  const endMs = createdMs + waitS * 1000 + totalMin * 60000;
  const dir = path.join(job.runsDir, job.tag);
  const logFile = path.join(dir, "run.log");
  const tmux = mode === "spawn" ? null : whichOn("tmux", env) ? "tmux" : null;
  if (mode === "tmux" && !tmux) throw new Error("AIPV_DETACH=tmux: tmux not found");
  const record = {
    schema: "aipv.job/1",
    kit: job.kit,
    tool: job.tool,
    plan: job.plan,
    tag: job.tag,
    root: REPO_ROOT,
    createdAt: new Date(createdMs).toISOString(),
    endBy: new Date(endMs).toISOString(),
    waitS,
    notify: job.notify !== false,
    statusCmd: job.statusCmd,
    steps: job.steps.map((s) => ({ label: s.label, args: s.args, deadlineMin: s.deadlineMin ?? null, tailMin: s.tailMin ?? null })),
    expected: job.expected || [],
    send: job.send || [],
    attach: job.attach || null,
    launcher: job.launcher || [],
    mode: tmux ? "tmux" : "detached",
    tmuxSession: tmux ? job.tag.replace(/[^\w-]/g, "-") : null,
  };
  if (dryRun) {
    log(`dry run · start ${job.kit} · no job launched`);
    job.steps.forEach((s, i) => log(`step ${i + 1}  ${s.label}: ${showCmd(s.args)}${s.deadlineMin ? ` · stopped after ${s.deadlineMin} min` : ""}`));
    log(`env      unset ${[...new Set([...SESSION_ENV, ...(job.unset || [])])].join(" ")}${Object.keys(job.set || {}).length ? ` · set ${Object.entries(job.set).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}`);
    log(`detach   ${record.mode}${tmux ? ` (tmux session ${record.tmuxSession})` : ""} · waits ${waitS} s before step 1`);
  }
  log(`${pad("tag")}${job.tag}`);
  log(`${pad("log")}${logFile}`);
  log(`${pad("ends by")}${localTime(endMs)} (worst case)`);
  log(`Do not use ${job.tool} or the ${job.plan} plan until it finishes.`);
  log(`${pad("status")}${job.statusCmd}`);
  if (dryRun) return { record, dir, logFile, endMs };

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(record, null, 2) + "\n");
  fs.writeFileSync(logFile, `${new Date().toISOString()} job ${job.tag} · ${record.mode} · ${job.steps.length} step(s) · ends by ${localTime(endMs)} (worst case)\n`);
  const childEnv = cleanEnv(env, { unset: job.unset, set: { ...(job.set || {}), AIPV_LAUNCHER_PIDS: (job.launcher || []).map((p) => p.pid ?? p).join(",") } });
  let launched = null;
  if (tmux) launched = launchTmux(record, dir, childEnv, env);
  if (!launched) launched = launchSpawn(dir, childEnv);
  log(`${pad("detached")}${launched}`);
  return { record, dir, logFile, endMs };
}

const tmuxArgs = (env) => (env.AIPV_TMUX_SOCKET ? ["-L", env.AIPV_TMUX_SOCKET] : []);

function launchSpawn(dir, childEnv) {
  const c = spawn(process.execPath, [DETACH_SCRIPT, "run-job", dir], { cwd: REPO_ROOT, env: childEnv, detached: true, stdio: "ignore" });
  c.unref();
  return `pid ${c.pid}`;
}

/** tmux new -d running the runner; its environment goes through a FIFO. Null when tmux fails. */
function launchTmux(record, dir, childEnv, env) {
  const fifo = path.join(dir, "env.fifo");
  if (spawnSync("mkfifo", ["-m", "600", fifo]).status !== 0) return null;
  const base = record.tmuxSession;
  let name = base;
  for (let n = 2; spawnSync("tmux", [...tmuxArgs(env), "has-session", "-t", `=${name}`], { stdio: "ignore", env }).status === 0; n++) name = `${base}-${n}`;
  record.tmuxSession = name;
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(record, null, 2) + "\n");
  // the tmux client gets the launching shell's environment minus the session variables, so a new
  // tmux server does not keep them either
  const shellCmd = `exec ${sq(process.execPath)} ${sq(DETACH_SCRIPT)} run-job ${sq(dir)} --env-fifo`;
  const r = spawnSync("tmux", [...tmuxArgs(env), "new-session", "-d", "-s", name, "-c", REPO_ROOT, "-x", "200", "-y", "50", shellCmd], { env: cleanEnv(env), stdio: "ignore" });
  if (r.status !== 0) {
    fs.rmSync(fifo, { force: true });
    return null;
  }
  // the runner opens the FIFO for reading; open for writing without blocking until it does
  const deadline = Date.now() + 15000;
  let fd = null;
  while (fd == null && Date.now() < deadline) {
    try {
      fd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (e) {
      if (e.code !== "ENXIO") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  if (fd == null) {
    fs.rmSync(fifo, { force: true });
    spawnSync("tmux", [...tmuxArgs(env), "kill-session", "-t", `=${name}`], { stdio: "ignore", env });
    return null;
  }
  const buf = Buffer.from(JSON.stringify(childEnv));
  for (let off = 0; off < buf.length; ) {
    try {
      off += fs.writeSync(fd, buf, off);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
    }
  }
  fs.closeSync(fd);
  fs.rmSync(fifo, { force: true });
  return `tmux session ${name}${env.AIPV_TMUX_SOCKET ? ` (socket ${env.AIPV_TMUX_SOCKET})` : ""} · watch: tmux${env.AIPV_TMUX_SOCKET ? ` -L ${env.AIPV_TMUX_SOCKET}` : ""} attach -t ${name}`;
}

// ---------------------------------------------------------------------------------------------
// the runner
// ---------------------------------------------------------------------------------------------

/** A step's output line that announces a pause until a reset: the resume time, or null. */
export function pauseOf(line) {
  // the kits print an ISO time or a local clock time with AM/PM ("05:59 PM"): keep the AM/PM
  const m = /paused until (\d{1,2}:\d{2}(?:\s?[AaPp][Mm])?|\S+)|waiting for its reset at (\d{1,2}:\d{2}(?:\s?[AaPp][Mm])?|\S+)/.exec(line);
  if (!m) return null;
  const t = m[1] || m[2];
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? localTime(ms) : t;
}

/** Result files a step's output names (`result <file>`, `wrote <file>`) that exist, relative to the repo. */
export function resultsIn(text, root = REPO_ROOT) {
  const out = [];
  for (const m of String(text).matchAll(/(?:^|[\s·])(?:result|wrote)\s+(\S+\.jsonl?)\b/gm)) {
    const p = path.resolve(root, m[1]);
    if (fs.existsSync(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

/** The last `error: …` (or `quota-probe: …`) line of a step's output, or null. */
const errorIn = (text) => {
  const lines = String(text).split("\n").filter((l) => /^(error|Error|quota-probe):/.test(l.trim()));
  return lines.length ? lines[lines.length - 1].trim().replace(/^(error|quota-probe):\s*/i, "") : null;
};

export async function runJob(dir, { envFifo = false } = {}) {
  const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  let env = process.env;
  if (envFifo) env = JSON.parse(fs.readFileSync(path.join(dir, "env.fifo"), "utf8"));
  const logFile = path.join(dir, "run.log");
  const fd = fs.openSync(logFile, "a");
  const write = (s) => {
    fs.writeSync(fd, s);
    try {
      process.stdout.write(s);
    } catch {}
  };
  const log = (s) => write(`${new Date().toISOString()} ${s}\n`);
  const say = (body) => (job.notify ? notify(body, { env, log }) : log(`notify   off (--no-notify): ${body}`));
  const state = { pid: process.pid, startedAt: new Date().toISOString(), step: 0, exits: [] };
  const saveState = () => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state, null, 2) + "\n");
  saveState();
  let stopped = false;
  let child = null;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      if (!stopped) log(`${sig}: stopping after the current task`);
      stopped = true;
      try {
        child?.kill("SIGINT"); // own child only
      } catch {}
    });
  }
  log(`waiting ${job.waitS} s before step 1`);
  await new Promise((r) => setTimeout(r, job.waitS * 1000));
  let failed = null;
  let allText = "";
  for (let i = 0; i < job.steps.length && !stopped && !failed; i++) {
    const s = job.steps[i];
    state.step = i + 1;
    saveState();
    log(`step ${i + 1}/${job.steps.length} ${s.label}: ${showCmd(s.args)}`);
    let text = "";
    let partial = "";
    const onData = (b) => {
      const str = b.toString();
      write(str);
      text += str;
      partial += str;
      const lines = partial.split("\n");
      partial = lines.pop();
      for (const l of lines) {
        const until = pauseOf(l);
        if (until) say(`Measurement paused until ${until} for a reset: still do not use ${job.tool} or the ${job.plan} plan. It resumes on its own.`);
      }
    };
    const code = await new Promise((resolve) => {
      child = spawn(process.execPath, s.args, { cwd: job.root, env: { ...env, AIPV_DETACHED: "1", AIPV_JOB_DIR: dir }, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      let timer = null;
      if (s.deadlineMin) {
        timer = setTimeout(() => {
          log(`step ${i + 1}: ${s.deadlineMin} min reached: stopping after the current task`);
          try {
            child.kill("SIGINT"); // own child only
          } catch {}
        }, s.deadlineMin * 60000);
      }
      child.on("error", (e) => {
        text += `\nerror: ${e.message}\n`;
      });
      child.on("close", (c, sig) => {
        if (timer) clearTimeout(timer);
        resolve(c ?? (sig ? 128 : 1));
      });
    });
    child = null;
    allText += text;
    state.exits.push({ step: i + 1, label: s.label, code });
    saveState();
    log(`step ${i + 1}/${job.steps.length} ${s.label}: exit ${code}`);
    if (code !== 0 && !stopped) failed = `${s.label}: ${errorIn(text) || `exit ${code}`}`;
  }
  const results = [...new Set([...resultsIn(allText, job.root), ...job.expected.map((p) => path.resolve(job.root, p)).filter((p) => fs.existsSync(p))])];
  const status = failed ? "failed" : stopped ? "stopped" : "finished";
  const done = { status, reason: failed, endedAt: new Date().toISOString(), exits: state.exits, results: results.map((p) => path.relative(job.root, p)) };
  log(`${status}${failed ? `: ${failed}` : ""}`);
  const first = done.results[0];
  if (status === "finished") say(`Measurement finished: you can use ${job.tool} again.${first ? ` Results: ${first}` : ""}`);
  else if (status === "stopped") say(`Measurement stopped: you can use ${job.tool} again.${first ? ` Results so far: ${first}` : ""}`);
  else say(`Measurement failed (${failed}): you can use ${job.tool} again. Log: ${path.relative(job.root, logFile)}`);
  // DONE last: once it exists the job has also notified
  fs.writeFileSync(path.join(dir, "DONE"), JSON.stringify(done, null, 2) + "\n");
  fs.closeSync(fd);
}

// ---------------------------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------------------------

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

/** The newest job folder under runsDir (by job.json createdAt), or null. */
export function latestJob(runsDir) {
  if (!fs.existsSync(runsDir)) return null;
  let best = null;
  for (const d of fs.readdirSync(runsDir)) {
    const j = readJson(path.join(runsDir, d, "job.json"));
    if (j && (!best || j.createdAt > best.job.createdAt)) best = { dir: path.join(runsDir, d), job: j };
  }
  return best?.dir ?? null;
}

/** A job's state from its files only: no meter read, no call. */
export function jobState(dir) {
  const job = readJson(path.join(dir, "job.json"));
  if (!job) return null;
  const state = readJson(path.join(dir, "state.json"));
  const done = readJson(path.join(dir, "DONE"));
  const logText = fs.existsSync(path.join(dir, "run.log")) ? fs.readFileSync(path.join(dir, "run.log"), "utf8") : "";
  let status = done?.status ?? "starting";
  if (!done && state?.pid) status = alive(state.pid) ? "running" : "ended";
  else if (!done && !state && Date.now() - Date.parse(job.createdAt) > 60000) status = "ended";
  return { job, state, done, status, logText };
}

/**
 * Prints a job's state: running or finished, the step, the last log line; once finished, the
 * result files and how to send them. Returns the state (null: no job).
 */
export function printStatus({ runsDir, tag = null, log = console.log }) {
  const dir = tag ? path.join(runsDir, tag) : latestJob(runsDir);
  const st = dir ? jobState(dir) : null;
  if (!st) {
    log(tag ? `no job ${tag} in ${runsDir}` : `no job in ${runsDir}`);
    process.exitCode = 1;
    return null;
  }
  const { job, state, done, status, logText } = st;
  const lines = logText.split("\n").filter((l) => l.trim());
  log(`${pad("job")}${job.tag} · ${status}`);
  log(`${pad("log")}${path.join(dir, "run.log")}`);
  log(`${pad("step")}${state?.step ? `${state.step}/${job.steps.length} ${job.steps[state.step - 1]?.label ?? ""}` : `0/${job.steps.length}`}`);
  log(`${pad("started")}${localTime(Date.parse(job.createdAt))} · ends by ${localTime(Date.parse(job.endBy))} (worst case)`);
  if (lines.length) log(`${pad("last")}${lines[lines.length - 1]}`);
  if (status === "running" || status === "starting") {
    log(`Do not use ${job.tool} or the ${job.plan} plan until it finishes.`);
    if (job.tmuxSession) log(`${pad("watch")}tmux attach -t ${job.tmuxSession}`);
    return st;
  }
  if (status === "ended") {
    log(`${pad("ended")}the job stopped without a DONE marker: read the log`);
    log(`You can use ${job.tool} again.`);
    return st;
  }
  log(`${pad("ended")}${localTime(Date.parse(done.endedAt))}${done.reason ? ` · ${done.reason}` : ""}`);
  log(`You can use ${job.tool} again.`);
  for (const r of done.results) log(`${pad("result")}${r}`);
  if (status === "finished" && done.results.length) {
    // attach: the result files to send (regex sources); every result file when the kit names none
    const send = job.attach ? done.results.filter((r) => job.attach.some((re) => new RegExp(re).test(r))) : done.results;
    for (const r of send) log(`${pad("attach")}${r}`);
    for (const s of job.send) log(s);
  }
  else if (status === "failed") log("Look the reason up in the kit page's \"When it fails\" or \"Failures\" table.");
  return st;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename && process.argv[2] === "run-job") {
  runJob(path.resolve(process.argv[3]), { envFifo: process.argv.includes("--env-fifo") }).catch((e) => {
    try {
      fs.appendFileSync(path.join(path.resolve(process.argv[3]), "run.log"), `${new Date().toISOString()} runner error: ${e?.stack || e}\n`);
      fs.writeFileSync(path.join(path.resolve(process.argv[3]), "DONE"), JSON.stringify({ status: "failed", reason: `runner error: ${e?.message || e}`, endedAt: new Date().toISOString(), exits: [], results: [] }, null, 2) + "\n");
    } catch {}
    process.exit(1);
  });
}
