/**
 * Fakes for the daemon's tests: T3's shell endpoint, a T3 database with the columns the idle
 * tracker reads, /proc/stat text and clocks. The table definitions follow T3's own migrations
 * (apps/server/src/persistence/Migrations in T3 at 315b06c5ec), trimmed to the columns used here.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { createIdle, type IdleOptions } from "./idle.ts";

export const T0 = 1_763_600_000_000;
export const T3_TOKEN = "t3-token-for-tests";

const cleanups: (() => void)[] = [];
/** Ends every fake made since the last call. Each test file passes it to after(). */
export function cleanUp(): void {
  for (const c of cleanups.splice(0)) c();
}

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3modal-daemon-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type ShellThread = Record<string, unknown>;

/**
 * T3's GET /api/orchestration/shell. Answers with `threads`, with `status` when it isn't 200, or
 * with `body` when it is set. `hold()` keeps answers back until the function it returns is called.
 */
export async function fakeT3() {
  let gate: Promise<void> = Promise.resolve();
  const state = { threads: [] as ShellThread[], status: 200, body: undefined as unknown, seen: [] as IncomingHttpHeaders[] };
  const server = createServer(async (req, res) => {
    state.seen.push(req.headers);
    await gate;
    if (req.url !== "/api/orchestration/shell") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(state.status, { "content-type": "application/json" });
    res.end(JSON.stringify(state.status !== 200 ? { error: "nope" } : state.body !== undefined ? state.body : { threads: state.threads }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const hold = () => {
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    return release;
  };
  return Object.assign(state, { hold, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
}

/** A thread with a turn in progress. */
export function runningThread(id: string, extra: ShellThread = {}): ShellThread {
  return { id, status: "running", activeRunId: `run-${id}`, activityRunStatus: "running", creationSource: "user", lineage: { relationshipToParent: null }, ...extra };
}

/** A thread whose active run shows a pending request, such as an approval, in T3's shell. */
export function waitingThread(id: string, request: ShellThread, extra: ShellThread = {}): ShellThread {
  return runningThread(id, {
    status: "waiting",
    activityRunStatus: "waiting",
    activeProviderThreadId: `pt-${id}`,
    pendingRuntimeRequest: { createdAt: "2026-12-02T00:00:00.000Z", ...request },
    ...extra,
  });
}

/** A thread with nothing in progress. */
export function idleThread(id: string, extra: ShellThread = {}): ShellThread {
  return { id, status: "idle", activeRunId: null, activityRunStatus: null, creationSource: "user", lineage: { relationshipToParent: null }, ...extra };
}

/** An uncommitted write that keeps the database locked, even for readers in WAL mode, until it ends. */
const LOCK = "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE lock_holder (x)";

/** A T3 database in WAL mode, as T3 keeps it, with the tables the idle tracker reads. */
export function fakeDatabase(dir: string, tables: { scheduled?: boolean; webhooks?: boolean; threads?: boolean; work?: boolean } = {}) {
  const path = join(dir, "statev2.sqlite");
  let db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`CREATE TABLE orchestration_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, aggregate_kind TEXT NOT NULL,
    stream_id TEXT NOT NULL, stream_version INTEGER NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL,
    actor_kind TEXT NOT NULL, payload_json TEXT NOT NULL, metadata_json TEXT NOT NULL)`);
  if (tables.scheduled !== false) {
    db.exec(`CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, next_run_at TEXT, last_run_status TEXT NOT NULL)`);
  }
  if (tables.webhooks !== false) {
    db.exec(`CREATE TABLE scheduled_task_webhook_pending (
      delivery_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending')`);
  }
  if (tables.threads !== false) {
    db.exec(`CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL)`);
  }
  if (tables.work !== false) {
    db.exec(`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL)`);
    db.exec(`CREATE TABLE orchestration_v2_projection_nodes (
      node_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, parent_node_id TEXT)`);
    db.exec(`CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, node_id TEXT NOT NULL, provider_turn_id TEXT,
      kind TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL)`);
    db.exec(`CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, provider_turn_id TEXT,
      type TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL)`);
    db.exec(`CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT NOT NULL)`);
  }
  let n = 0;
  const handle = {
    path,
    /** Appends an orchestration event of this type. A string payload goes in as written. */
    event(type: string, payload: unknown = {}) {
      n++;
      db.prepare(
        `INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
         VALUES (?, 'thread', 'thread-1', ?, ?, '2026-12-02T00:00:00.000Z', 'client', ?, '{}')`,
      ).run(`event-${n}`, n, type, typeof payload === "string" ? payload : JSON.stringify(payload));
    },
    task(id: string, nextRunAt: string | null, opts: { enabled?: boolean; status?: string } = {}) {
      db.prepare("INSERT INTO scheduled_tasks (task_id, enabled, next_run_at, last_run_status) VALUES (?, ?, ?, ?)").run(
        id,
        opts.enabled === false ? 0 : 1,
        nextRunAt,
        opts.status ?? "succeeded",
      );
    },
    webhook(id: string, dueAt: number, state = "pending") {
      db.prepare("INSERT INTO scheduled_task_webhook_pending (delivery_id, task_id, due_at, state) VALUES (?, 'task-1', ?, ?)").run(id, dueAt, state);
    },
    thread(id: string, payload: unknown, deletedAt: string | null = null) {
      db.prepare("INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at, payload_json) VALUES (?, ?, ?)").run(id, deletedAt, JSON.stringify(payload));
    },
    run(runId: string, threadId: string, status = "running") {
      db.prepare("INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status) VALUES (?, ?, ?)").run(runId, threadId, status);
    },
    node(nodeId: string, threadId: string, runId: string | null, parentNodeId: string | null = null) {
      db.prepare("INSERT INTO orchestration_v2_projection_nodes (node_id, thread_id, run_id, parent_node_id) VALUES (?, ?, ?, ?)").run(
        nodeId,
        threadId,
        runId,
        parentNodeId,
      );
    },
    /**
     * A runtime request, such as an approval, under the node `nodeId`. Its response capability is
     * "live" unless given, and null leaves it out.
     */
    request(
      id: string,
      threadId: string,
      nodeId: string,
      opts: { kind?: string; status?: string; providerTurnId?: string; nativeId?: string; capability?: string | null } = {},
    ) {
      const capability = opts.capability === undefined ? "live" : opts.capability;
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, provider_turn_id, kind, status, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        id,
        threadId,
        nodeId,
        opts.providerTurnId ?? null,
        opts.kind ?? "command",
        opts.status ?? "pending",
        JSON.stringify({
          nativeRequestRef: opts.nativeId === undefined ? null : { nativeId: opts.nativeId },
          ...(capability === null ? {} : { responseCapability: { type: capability } }),
        }),
      );
    },
    /** Sets a runtime request's status, as when a person answers it. */
    settle(id: string, status: string) {
      db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET status = ? WHERE runtime_request_id = ?").run(status, id);
    },
    /** Makes a row's payload_json something that isn't JSON. */
    corrupt(table: "runtime_requests" | "turn_items" | "provider_threads", id: string) {
      const key = { runtime_requests: "runtime_request_id", turn_items: "turn_item_id", provider_threads: "provider_thread_id" }[table];
      db.prepare(`UPDATE orchestration_v2_projection_${table} SET payload_json = 'not json' WHERE ${key} = ?`).run(id);
    },
    /** A turn item, such as a command, in a thread. */
    item(
      id: string,
      threadId: string,
      opts: { type?: string; status?: string; runId?: string; nodeId?: string; providerTurnId?: string; nativeId?: string; persistent?: boolean; childThreadId?: string } = {},
    ) {
      const payload = {
        nativeItemRef: opts.nativeId === undefined ? null : { nativeId: opts.nativeId },
        input: opts.persistent === undefined ? {} : { persistent: opts.persistent },
        ...(opts.childThreadId === undefined ? {} : { childThreadId: opts.childThreadId }),
      };
      db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_turn_id, type, status, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, threadId, opts.runId ?? null, opts.nodeId ?? null, opts.providerTurnId ?? null, opts.type ?? "command_execution", opts.status ?? "running", JSON.stringify(payload));
    },
    /**
     * A provider thread whose roster lists background tasks, as Claude's background commands. Any
     * other value goes in as the roster's pendingBackgroundTasks.
     */
    roster(providerThreadId: string, threadId: string, tasks: { taskId: string; kind?: string; childThreadId?: string; awaited?: boolean }[] | unknown) {
      db.prepare("INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, payload_json) VALUES (?, ?, ?)").run(
        providerThreadId,
        threadId,
        JSON.stringify({ pendingBackgroundTasks: tasks }),
      );
    },
    /**
     * A run of thread `id` stopped at a pending request under the node gate-<id>. Returns the shell's
     * view of the thread.
     */
    approval(id: string, opts: { kind?: string; gates?: string; extra?: ShellThread } = {}) {
      handle.run(`run-${id}`, id);
      handle.node(`gate-${id}`, id, `run-${id}`, opts.gates ?? null);
      handle.request(`req-${id}`, id, `gate-${id}`, { kind: opts.kind });
      return waitingThread(id, { id: `req-${id}`, kind: opts.kind ?? "command" }, opts.extra);
    },
    /** A thread row whose payload isn't JSON, so json_extract on it fails. */
    brokenThread(id: string) {
      db.prepare("INSERT INTO orchestration_v2_projection_threads (thread_id, deleted_at, payload_json) VALUES (?, NULL, 'not json')").run(id);
    },
    /**
     * Locks the database as T3 can, so a reader meets "database is locked". Returns the function
     * that unlocks it.
     */
    lock() {
      db.exec(LOCK);
      return () => {
        db.exec("ROLLBACK; PRAGMA locking_mode = NORMAL");
        // The connection gives up the lock on its next read.
        db.prepare("SELECT 1 FROM orchestration_events").get();
      };
    },
    /**
     * Locks the database from another thread for ms, and resolves once it is locked. The lock needs
     * the only connection, so this one closes until the other thread is done.
     */
    lockFor(ms: number) {
      db.close();
      const worker = new Worker(
        `const { DatabaseSync } = require("node:sqlite");
         const { parentPort, workerData } = require("node:worker_threads");
         const locker = new DatabaseSync(workerData.path);
         locker.exec(workerData.lock);
         parentPort.postMessage("locked");
         setTimeout(() => locker.close(), workerData.ms);`,
        { eval: true, workerData: { path, ms, lock: LOCK } },
      );
      cleanups.push(() => void worker.terminate());
      worker.once("exit", () => (db = new DatabaseSync(path)));
      return new Promise<void>((resolve, reject) => {
        worker.once("message", () => resolve());
        worker.once("error", reject);
      });
    },
    close() {
      if (db.isOpen) db.close();
    },
  };
  cleanups.push(() => handle.close());
  return handle;
}

/**
 * /proc/stat after `busy` and `idle` jiffies across all cores. Busy time is split between user and
 * system, and idle time between idle and iowait, as Linux reports them.
 */
export function procStat(busy: number, idle: number): string {
  const user = Math.floor(busy / 2);
  const wait = Math.floor(idle / 2);
  const line = `${user} 0 ${busy - user} ${idle - wait} ${wait} 0 0 0 0 0`;
  return `cpu  ${line}\ncpu0 ${line}\n`;
}

/** A tracker on fakes, with clocks and /proc/stat the test moves. */
export async function tracker(overrides: Partial<IdleOptions> = {}, opts: { token?: string | null } = {}) {
  const dir = tempDir();
  const t3 = await fakeT3();
  const db = fakeDatabase(dir);
  const configPath = join(dir, "config.json");
  if (opts.token !== null) writeFileSync(configPath, JSON.stringify({ t3Token: opts.token ?? T3_TOKEN }));
  const clock = { wall: T0, mono: 1_000 };
  const cpu = { cores: 0, busy: 0, total: 0 };
  const logs: string[] = [];
  const options: IdleOptions = {
    clock: () => clock.wall,
    monotonic: () => clock.mono,
    t3Url: t3.url,
    configPath,
    dbPath: db.path,
    readProcStat: () => procStat(cpu.busy, cpu.total - cpu.busy),
    cpuCount: 4,
    keepAwakePath: join(dir, "keep-awake-until"),
    bootId: "boot-1",
    startedAt: T0,
    log: (line) => logs.push(line),
    ...overrides,
  };
  const idle = createIdle(options);
  /**
   * Lets ms pass with a tick every 5 s at most, as the daemon ticks, and a tick at the end. Both
   * clocks move, and CPU time grows by `cpu.cores` busy cores out of 4.
   */
  const after = async (ms: number) => {
    let left = ms;
    do {
      const step = Math.min(left, 5_000);
      clock.wall += step;
      clock.mono += step;
      cpu.total += step * 4;
      cpu.busy += step * cpu.cores;
      left -= step;
      await idle.tick();
    } while (left > 0);
  };
  return { idle, t3, db, dir, clock, cpu, logs, options, after };
}

/**
 * A machine's files for the provisioner: the user t3's home, the image's /opt/t3modal holding the
 * daemon bundle and the controller's revision, and a stand-in `t3` program. The stand-in records
 * each call's arguments, prints `version` for --version, and prints a new random token for
 * `auth session issue`, or what the file `issue-output` holds. It writes its environment's names to `env.json`. It fails that call while `fail-issue` exists.
 */
export function machineFiles() {
  const dir = tempDir();
  const home = join(dir, "home");
  const userdata = join(home, ".t3", "userdata");
  const source = join(dir, "opt");
  const cli = join(dir, "cli");
  for (const d of [userdata, join(home, ".t3modal"), source, cli]) mkdirSync(d, { recursive: true });
  writeFileSync(join(userdata, "environment-id"), "env-1\n");
  writeFileSync(join(source, "daemon.mjs"), "// daemon v1\n");
  writeFileSync(join(source, "revision"), "18\n");
  writeFileSync(join(cli, "version"), "0.1.10\n");
  const t3Bin = join(cli, "t3");
  writeFileSync(
    t3Bin,
    `#!${process.execPath}
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const dir = ${JSON.stringify(cli)};
const args = process.argv.slice(2);
fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify(args) + "\\n");
fs.writeFileSync(dir + "/env.json", JSON.stringify(Object.keys(process.env).sort()));
if (args[0] === "--version") process.stdout.write(fs.readFileSync(dir + "/version", "utf8"));
else if (args.slice(0, 3).join(" ") === "auth session issue") {
  if (fs.existsSync(dir + "/fail-issue")) process.exit(3);
  if (fs.existsSync(dir + "/issue-output")) process.stdout.write(fs.readFileSync(dir + "/issue-output", "utf8"));
  else process.stdout.write("t3tok-" + randomBytes(16).toString("hex") + "\\n");
} else process.exit(2);
`,
    { mode: 0o755 },
  );
  /** Every call the stand-in got, as argument lists. */
  const calls = (): string[][] => {
    try {
      return readFileSync(join(cli, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
    } catch {
      return [];
    }
  };
  return {
    dir,
    home,
    source,
    cli,
    t3Bin,
    calls,
    settingsPath: join(userdata, "settings.json"),
    configPath: join(home, ".t3modal", "config.json"),
    daemonPath: join(home, ".t3modal", "daemon.mjs"),
  };
}

/**
 * init.sh's T3 loop on a temporary state folder: it starts a stand-in T3, a real child process,
 * records its PID in t3.pid once it runs, removes the file when it exits, and starts no process
 * while t3.hold exists. It checks the hold every 20 ms, where init.sh checks every 2 s.
 * - `ignoreTerm`: the processes it starts ignore SIGTERM. The option sets it for the first one.
 * - `raceNextStart()`: its next start skips the hold check, as a loop that checked just before the
 *   hold was made.
 * - `keepPidFile()`: it no longer removes t3.pid when a process exits.
 */
export function fakeSupervisor(opts: { ignoreTerm?: boolean } = {}) {
  const stateDir = tempDir();
  const pidPath = join(stateDir, "t3.pid");
  const holdPath = join(stateDir, "t3.hold");
  const children = new Set<ChildProcess>();
  const s = { stateDir, pidPath, holdPath, started: [] as number[], ignoreTerm: opts.ignoreTerm ?? false, race: false, keepPid: false, running: true };
  cleanups.push(() => {
    s.running = false;
    for (const c of children) c.kill("SIGKILL");
  });

  /** Starts a stand-in T3 and resolves once it runs, with its SIGTERM handler in place if it ignores SIGTERM. */
  function start(): Promise<ChildProcess> {
    const code = `${s.ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""} setInterval(() => {}, 1e6); process.send("ready");`;
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    children.add(child);
    child.on("exit", () => children.delete(child));
    return new Promise((resolve) => child.once("message", () => resolve(child)));
  }

  void (async () => {
    while (s.running) {
      if (existsSync(holdPath) && !s.race) {
        await sleep(20);
        continue;
      }
      s.race = false;
      const child = await start();
      if (!s.running) return void child.kill("SIGKILL");
      const exited = new Promise((resolve) => child.once("exit", resolve));
      if (child.exitCode === null && child.signalCode === null) {
        writeFileSync(pidPath, `${child.pid}\n`);
        s.started.push(child.pid!);
        await exited;
      }
      if (!s.keepPid) rmSync(pidPath, { force: true });
      if (!existsSync(holdPath)) await sleep(50); // the backoff after a crash
    }
  })().catch(() => {}); // cleanUp may remove the folder under a running loop

  /** Resolves once the loop has started n processes. */
  async function startedCount(n: number): Promise<number[]> {
    while (s.started.length < n) await sleep(10);
    return s.started.slice();
  }

  return Object.assign(s, {
    startedCount,
    raceNextStart: () => void (s.race = true),
    keepPidFile: () => void (s.keepPid = true),
  });
}

/** Whether a process with this PID still runs. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A stand-in for https://t3.codes/install.sh, served over HTTP, for machineFiles' stand-in t3. The
 * script finds that t3's folder from $HOME. It appends $T3CODE_VERSION to `installs` there, writes
 * its environment's names to `install-env`, and makes the stand-in t3 report that version. It exits
 * 1 without installing while `fail-install` exists, and installs nothing, yet exits 0, while
 * `install-nothing` exists. `status` other than 200 makes the server answer with it.
 */
export async function fakeInstallSite(opts: { body?: string } = {}) {
  const script =
    opts.body ??
    `#!/bin/sh
cli="$HOME/../cli"
env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | sort >"$cli/install-env"
printf '%s\\n' "$T3CODE_VERSION" >>"$cli/installs"
[ -e "$cli/fail-install" ] && exit 1
[ -e "$cli/install-nothing" ] && exit 0
printf '%s\\n' "$T3CODE_VERSION" >"$cli/version"
`;
  const state = { status: 200 };
  const server = createServer((req, res) => {
    if (state.status !== 200 || req.url !== "/install.sh") return void res.writeHead(state.status === 200 ? 404 : state.status).end();
    res.writeHead(200, { "content-type": "text/x-sh" }).end(script);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return Object.assign(state, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/install.sh` });
}

/** Each version the stand-in install.sh ran for, from machineFiles' stand-in t3 folder. */
export function installs(cli: string): string[] {
  try {
    return readFileSync(join(cli, "installs"), "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}
