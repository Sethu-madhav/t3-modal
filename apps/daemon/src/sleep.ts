/**
 * The daemon's automatic sleep state machine (implementation.md §4.4, §6.6, §7.3, §9.3).
 *
 * Phases: active -> standby -> draining -> quiescing -> stopping.
 * Automatic sleeps use memory mode by default (or disk mode when config.json sets memorySleep to
 * false). Memory sleep keeps T3 running while copying statev2.sqlite with SQLite's online backup
 * and writing db-backup.marker before sync. Disk sleep stops T3 under t3.hold, checkpoints the
 * WAL, clears any stale backup files, and syncs.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { backupDatabase, clearDatabaseBackup, type BackupResult } from "./backup.ts";
import type { IdleStatus } from "./idle.ts";
import { sign } from "./signing.ts";

export type SleepPhase = "active" | "standby" | "draining" | "quiescing" | "stopping";
export type SleepMode = "memory" | "disk";

export type DrainManifest = {
  sequence: number;
  mode: SleepMode;
  wakeAfter: boolean;
  startedAt: number;
  deadlineAt: number;
  acked: boolean;
};

export type SleepTimers = {
  idleBeforeStandbyMs: number;
  standbyMs: number;
  drainTimeoutMs: number;
};

type SleepConfig = SleepTimers & { memorySleep: boolean };

export type SleepIdle = {
  tick: () => Promise<void>;
  status: () => IdleStatus;
  idleMs: () => number;
  activitySeq: () => number;
  resetIdle: () => void;
  /** When this sandbox started, ms since epoch. A memory restore moves it (§4.4, §9.6). */
  startedAt: () => number;
  personIdleMs: () => number;
};

export type SleepOptions = {
  controllerUrl: string;
  machineId: string;
  sandboxId: string;
  secret: string;
  clock: () => number;
  monotonic: () => number;
  configPath: string;
  stateDir?: string;
  sequencePath: string;
  dbPath: string;
  idle: SleepIdle;
  stopAndHold: (signal?: AbortSignal) => Promise<void>;
  releaseAndStart: () => Promise<number>;
  sync?: () => Promise<void>;
  walCheckpoint?: (dbPath: string) => void;
  backupDb?: () => Promise<BackupResult | void>;
  clearBackup?: () => void;
  memorySleep?: boolean;
  timers?: Partial<SleepTimers>;
  opPollMs?: number;
  opTimeoutMs?: number;
  stoppingRecoveryMs?: number;
  postRetryDelaysMs?: number[];
  /** How long a checkpoint backup holds off sleeps if the controller never says its snapshot ended. */
  checkpointHoldMs?: number;
  /** Records the commands in T3's terminals before each sleep, for a fresh boot to rerun (§4.4). */
  terminals?: { record: (signal: AbortSignal) => Promise<void>; discard: () => void };
  /** How long a sleep waits for the terminal recording. Defaults to DEFAULT_RECORD_TIMEOUT_MS. */
  recordTimeoutMs?: number;
  log: (line: string) => void;
};

export type Sleeper = ReturnType<typeof createSleeper>;

/** Idle time before entering standby (§4.4, §9.3). */
export const DEFAULT_IDLE_BEFORE_STANDBY_MS = 5 * 60_000;
/** Time in standby before draining (§4.4). 0 turns standby off. */
export const DEFAULT_STANDBY_MS = 60 * 60_000;
/** How long draining waits for POST /sleep-ack when the laptop may be offline. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
/** Largest drainTimeoutSecs that fits in a 32-bit signed setTimeout delay (2^31 - 1 ms). */
export const MAX_DRAIN_TIMEOUT_SECS = 2_147_483;
/** How often the daemon polls GET /ops/{opId} while stopping. */
export const DEFAULT_OP_POLL_MS = 2_000;
/** Matches the controller's 20-minute stuck operation limit (§6.2, §6.6). */
export const DEFAULT_OP_TIMEOUT_MS = 20 * 60_000;
/** If a sandbox stays alive this long after the sleep op finishes, restart T3 (§6.6). */
export const DEFAULT_STOPPING_RECOVERY_MS = 5 * 60_000;
/** A checkpoint backup holds off sleeps until the controller's snapshot ends, or this long (§9.7). */
export const DEFAULT_CHECKPOINT_HOLD_MS = 10 * 60_000;
/** From this sandbox age, the next idle moment sleeps the machine (§9.6). */
export const ROLLOVER_SOFT_MS = 23 * 60 * 60_000;
/** At this sandbox age, the machine rolls over even if an agent is working (§9.6). */
export const ROLLOVER_FORCED_MS = (23 * 60 + 40) * 60_000;
/** How long a sleep waits for the terminal recording, which starts with the drain (§4.4). */
export const DEFAULT_RECORD_TIMEOUT_MS = 10_000;
/** Brief retry delays for transient 5xx or network errors on POST /machines/{id}/sleep. */
export const DEFAULT_POST_RETRY_DELAYS_MS = [2_000, 4_000];

function defaultSync(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("sync", [], { timeout: 60_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function defaultWalCheckpoint(dbPath: string, log: (line: string) => void): void {
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath, { timeout: 5_000 });
  try {
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
    if (row && row.busy !== 0) log(`WAL checkpoint left busy=${row.busy}`);
  } finally {
    db.close();
  }
}

export function createSleeper(opts: SleepOptions) {
  const stateDir = opts.stateDir ?? dirname(opts.sequencePath);
  const syncDisk = opts.sync ?? defaultSync;
  const checkpointWal = opts.walCheckpoint ?? ((path: string) => defaultWalCheckpoint(path, opts.log));
  const backupDb = opts.backupDb ?? (() => backupDatabase({ dbPath: opts.dbPath, stateDir }));
  const clearBackup = opts.clearBackup ?? (() => clearDatabaseBackup(stateDir));
  const opPollMs = opts.opPollMs ?? DEFAULT_OP_POLL_MS;
  const opTimeoutMs = opts.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  const stoppingRecoveryMs = opts.stoppingRecoveryMs ?? DEFAULT_STOPPING_RECOVERY_MS;
  const postRetryDelaysMs = opts.postRetryDelaysMs ?? DEFAULT_POST_RETRY_DELAYS_MS;

  let phase: SleepPhase = "active";
  let sandboxId = opts.sandboxId;
  let standbySince: number | null = null;
  let standbyActivitySeq = 0;
  let activeDrain: DrainManifest | null = null;
  let drainActivitySeq = 0;
  /**
   * What started the active drain. A rollover's drain from 23 hours isn't cancelled by a keep-awake
   * or due work, since they only decide wakeAfter. Only an agent or a person cancels it. Nothing
   * cancels a forced rollover's drain (§9.6).
   */
  let drainKind: "sleep" | "rollover" | "forced" = "sleep";
  /** When the active drain began, on the monotonic clock. */
  let drainStartedMono = 0;
  let lastSequence = 0;
  let maintenanceDepth = 0;
  /** Monotonic time the checkpoint hold ends, or null with no hold (§9.7). */
  let checkpointHoldUntil: number | null = null;
  const checkpointHoldMs = opts.checkpointHoldMs ?? DEFAULT_CHECKPOINT_HOLD_MS;
  let runId = 0;
  let quiesceCancelled = false;
  let cancelController: AbortController | null = null;
  let wakeDrain: (() => void) | null = null;
  let inFlightIdleTick: Promise<void> = Promise.resolve();
  let closed = false;
  const closeController = new AbortController();
  const recordTimeoutMs = opts.recordTimeoutMs ?? DEFAULT_RECORD_TIMEOUT_MS;
  /** The terminal recording the active drain started, or null. */
  let recording: { ac: AbortController; done: Promise<void>; timedOut: boolean; timer: ReturnType<typeof setTimeout> } | null = null;

  /** Starts recording T3's terminal commands. It runs while the drain waits for the laptop. */
  function startRecording(): void {
    dropRecording(false);
    if (!opts.terminals) return;
    const ac = new AbortController();
    const r = {
      ac,
      done: opts.terminals.record(ac.signal).catch(() => {}),
      timedOut: false,
      timer: setTimeout(() => {
        r.timedOut = true;
        ac.abort();
      }, recordTimeoutMs),
    };
    // A recording that ends in time keeps its record, however long the drain waits after it.
    void r.done.then(() => clearTimeout(r.timer));
    recording = r;
  }

  /**
   * Waits for the recording, up to recordTimeoutMs after it started. One that runs over is aborted
   * and its record removed, so the sleep never waits on it longer.
   */
  async function finishRecording(): Promise<void> {
    const r = recording;
    if (!r) return;
    await Promise.race([r.done, new Promise<void>((resolve) => r.ac.signal.addEventListener("abort", () => resolve(), { once: true }))]);
    clearTimeout(r.timer);
    if (r.timedOut) {
      opts.log(`recording terminal commands took over ${recordTimeoutMs / 1000} s, so the sleep goes on without them`);
      safeDiscard();
    }
  }

  /** Stops the recording. With discard, removes the record it wrote, since no sleep follows it. */
  function dropRecording(discard: boolean): void {
    const r = recording;
    recording = null;
    if (r) {
      clearTimeout(r.timer);
      r.ac.abort();
    }
    if (discard && r) safeDiscard();
  }

  function safeDiscard(): void {
    try {
      opts.terminals?.discard();
    } catch (e) {
      opts.log(`removing the terminal record failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function safeClearBackup(): void {
    try {
      clearBackup();
    } catch (e) {
      opts.log(`failed to clear database backup: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Reads optional timer and mode overrides from config.json, falling back to defaults for any invalid field. */
  function readConfig(): SleepConfig {
    let idleBeforeStandbyMs = opts.timers?.idleBeforeStandbyMs ?? DEFAULT_IDLE_BEFORE_STANDBY_MS;
    let standbyMs = opts.timers?.standbyMs ?? DEFAULT_STANDBY_MS;
    let drainTimeoutMs = opts.timers?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    let memorySleep = opts.memorySleep ?? true;
    try {
      const parsed: unknown = JSON.parse(readFileSync(opts.configPath, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const cfg = parsed as Record<string, unknown>;
        if (typeof cfg.idleBeforeStandbySecs === "number" && Number.isFinite(cfg.idleBeforeStandbySecs) && cfg.idleBeforeStandbySecs > 0) {
          idleBeforeStandbyMs = cfg.idleBeforeStandbySecs * 1000;
        }
        if (typeof cfg.standbySecs === "number" && Number.isFinite(cfg.standbySecs) && cfg.standbySecs >= 0) {
          standbyMs = cfg.standbySecs * 1000;
        }
        if (
          typeof cfg.drainTimeoutSecs === "number" &&
          Number.isFinite(cfg.drainTimeoutSecs) &&
          cfg.drainTimeoutSecs >= 0 &&
          cfg.drainTimeoutSecs <= MAX_DRAIN_TIMEOUT_SECS
        ) {
          drainTimeoutMs = cfg.drainTimeoutSecs * 1000;
        }
        if (typeof cfg.memorySleep === "boolean") {
          memorySleep = cfg.memorySleep;
        }
      }
    } catch {
      // Missing or unreadable config uses defaults.
    }
    return { idleBeforeStandbyMs, standbyMs, drainTimeoutMs, memorySleep };
  }

  /** Allocates and atomically persists the next monotonic sleep sequence number. */
  function nextSequence(): number {
    let stored = 0;
    try {
      const text = readFileSync(opts.sequencePath, "utf8").trim();
      if (/^[1-9][0-9]*$/.test(text)) {
        const parsed = Number(text);
        if (Number.isSafeInteger(parsed)) stored = parsed;
      }
    } catch {
      // Missing file starts at 0.
    }
    const next = Math.max(stored, lastSequence) + 1;
    lastSequence = next;
    try {
      mkdirSync(dirname(opts.sequencePath), { recursive: true });
      const tmp = `${opts.sequencePath}.${process.pid}.tmp`;
      rmSync(tmp, { force: true });
      writeFileSync(tmp, `${next}\n`, { mode: 0o600 });
      renameSync(tmp, opts.sequencePath);
    } catch (e) {
      opts.log(`sleep sequence not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
    return next;
  }

  async function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    const signals = signal ? [closeController.signal, signal] : [closeController.signal];
    const combined = AbortSignal.any(signals);
    if (combined.aborted) return;
    try {
      await delay(ms, undefined, { signal: combined });
    } catch {
      // Aborted wait ends early.
    }
  }

  async function signedFetch(method: "GET" | "POST", path: string, payload?: object, signal?: AbortSignal): Promise<Response> {
    const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
    const timestamp = Math.floor(opts.clock() / 1000);
    const nonce = randomBytes(16).toString("hex");
    const headers: Record<string, string> = {
      "x-t3modal-machine": opts.machineId,
      "x-t3modal-timestamp": String(timestamp),
      "x-t3modal-nonce": nonce,
      "x-t3modal-signature": sign(opts.secret, { method, path, timestamp, nonce, body }),
    };
    if (payload !== undefined) headers["content-type"] = "application/json";
    const signals = signal ? [AbortSignal.timeout(30_000), closeController.signal, signal] : [AbortSignal.timeout(30_000), closeController.signal];
    return fetch(new URL(path, opts.controllerUrl), {
      method,
      body: payload === undefined ? undefined : body,
      headers,
      signal: AbortSignal.any(signals),
    });
  }

  /** Cancels standby, draining, or quiescing. Never cancels stopping or a forced rollover. */
  function cancelToActive(reason: string): void {
    if (drainKind === "forced" && (phase === "draining" || phase === "quiescing")) return;
    if (phase === "standby") {
      phase = "active";
      standbySince = null;
      opts.log(`cancelled standby: ${reason}`);
    } else if (phase === "draining") {
      runId++;
      cancelController?.abort();
      cancelController = null;
      const wake = wakeDrain;
      wakeDrain = null;
      wake?.();
      phase = "active";
      activeDrain = null;
      dropRecording(true);
      opts.log(`cancelled draining: ${reason}`);
    } else if (phase === "quiescing") {
      if (!quiesceCancelled) {
        quiesceCancelled = true;
        cancelController?.abort();
        opts.log(`cancelling quiescing: ${reason}`);
      }
    }
  }

  /** Checks whether idle state has recorded use since entering standby or draining. */
  function syncCancellation(): void {
    if (phase === "standby") {
      const seq = opts.idle.activitySeq();
      if (maintenanceDepth > 0 || opts.idle.status().busy || seq !== standbyActivitySeq) {
        cancelToActive("machine became active");
      }
    } else if (phase === "draining") {
      if (drainCancelled(opts.idle.status(), opts.idle.activitySeq())) cancelToActive("machine became active");
    }
  }

  /** Whether an agent holds the machine. A keep-awake or due work doesn't count (§9.6). */
  function agentsHold(idleStatus: IdleStatus): boolean {
    return idleStatus.workingThreads + idleStatus.workingSubagents > 0 || idleStatus.agentsUnknown || idleStatus.cpuBusy;
  }

  /**
   * Whether use since the drain began cancels it. cancelToActive ignores the answer for a forced
   * rollover, and startDrain sets drainKind, so it never outlives its drain.
   */
  function drainCancelled(idleStatus: IdleStatus, seq: number): boolean {
    if (maintenanceDepth > 0) return true;
    if (drainKind === "rollover") return agentsHold(idleStatus) || opts.idle.personIdleMs() <= opts.monotonic() - drainStartedMono;
    return idleStatus.busy || seq !== drainActivitySeq;
  }

  async function recoverToActive(myRun: number, resetIdle: boolean, mode: SleepMode): Promise<void> {
    if (mode === "disk") {
      try {
        await opts.releaseAndStart();
      } catch (e) {
        opts.log(`failed to restart T3 after sleep recovery: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      safeClearBackup();
    }
    if (myRun !== runId || closed) return;
    dropRecording(true);
    if (resetIdle) opts.idle.resetIdle();
    cancelController = null;
    activeDrain = null;
    quiesceCancelled = false;
    phase = "active";
  }

  async function requestSleep(manifest: DrainManifest, myRun: number, stopSignal: AbortSignal): Promise<string | null> {
    const path = `/machines/${opts.machineId}/sleep`;
    const payload = {
      sandboxId,
      sequence: manifest.sequence,
      acked: manifest.acked,
      mode: manifest.mode,
      wakeAfter: manifest.wakeAfter,
    };
    const attempts = postRetryDelaysMs.length + 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (myRun !== runId || closed) return null;
      try {
        const res = await signedFetch("POST", path, payload, stopSignal);
        if (res.status === 202) {
          const data = (await res.json().catch(() => null)) as { opId?: unknown } | null;
          if (typeof data?.opId === "string" && data.opId !== "") return data.opId;
          opts.log("controller sleep answer had no opId");
          return null;
        }
        const text = (await res.text().catch(() => "")).slice(0, 200);
        opts.log(`controller sleep answered ${res.status}: ${text}`);
        if (res.status < 500 && res.status !== 429) return null;
      } catch (e) {
        if (myRun !== runId || closed) return null;
        opts.log(`controller sleep request failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (attempt < postRetryDelaysMs.length) {
        await waitMs(postRetryDelaysMs[attempt]!, stopSignal);
      }
    }
    return null;
  }

  async function waitForSleepOp(opId: string, myRun: number, mode: SleepMode, stopSignal: AbortSignal): Promise<void> {
    const stoppingSince = opts.monotonic();
    let doneSince: number | null = null;
    const path = `/ops/${opId}`;
    while (myRun === runId && !closed) {
      try {
        const res = await signedFetch("GET", path, undefined, stopSignal);
        if (res.ok) {
          const op = (await res.json().catch(() => null)) as { status?: unknown; error?: unknown } | null;
          if (op?.status === "failed") {
            opts.log(`sleep operation ${opId} failed: ${typeof op.error === "string" ? op.error : "unknown error"}`);
            await recoverToActive(myRun, true, mode);
            return;
          }
          if (op?.status === "done") {
            doneSince ??= opts.monotonic();
          }
        } else {
          const text = (await res.text().catch(() => "")).slice(0, 200);
          opts.log(`sleep operation ${opId} poll answered ${res.status}: ${text}`);
        }
      } catch (e) {
        if (myRun !== runId || closed) return;
        opts.log(`sleep operation poll failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (myRun !== runId || closed) return;
      if (doneSince !== null && opts.monotonic() - doneSince >= stoppingRecoveryMs) {
        opts.log(`sandbox still running ${stoppingRecoveryMs / 1000} s after sleep ${opId} finished, returning to active`);
        await recoverToActive(myRun, true, mode);
        return;
      }
      if (opts.monotonic() - stoppingSince >= opTimeoutMs) {
        opts.log(`sleep operation ${opId} timed out after ${opTimeoutMs / 1000} s, returning to active`);
        await recoverToActive(myRun, true, mode);
        return;
      }
      await waitMs(opPollMs, stopSignal);
    }
  }

  function startDrain(wakeAfter: boolean, mode: SleepMode, kind: typeof drainKind = "sleep"): void {
    const myRun = ++runId;
    drainKind = kind;
    drainStartedMono = opts.monotonic();
    const cfg = readConfig();
    const now = opts.clock();
    const sequence = nextSequence();
    const ac = new AbortController();
    cancelController = ac;
    quiesceCancelled = false;
    phase = "draining";
    drainActivitySeq = opts.idle.activitySeq();
    activeDrain = {
      sequence,
      mode,
      wakeAfter,
      startedAt: now,
      deadlineAt: now + cfg.drainTimeoutMs,
      acked: false,
    };
    opts.log(`draining for ${mode} sleep sequence ${sequence}${wakeAfter ? " with wakeAfter" : ""}`);
    startRecording();
    void runDrainAndSleep(myRun, cfg.drainTimeoutMs, ac);
  }

  async function runDrainAndSleep(myRun: number, drainTimeoutMs: number, ac: AbortController): Promise<void> {
    // 1. Wait in draining for POST /sleep-ack, cancellation, or drainTimeoutMs.
    if (drainTimeoutMs > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const onAbort = () => done();
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", onAbort);
          closeController.signal.removeEventListener("abort", onAbort);
          if (wakeDrain === done) wakeDrain = null;
          resolve();
        };
        wakeDrain = done;
        const timer = setTimeout(done, drainTimeoutMs);
        ac.signal.addEventListener("abort", onAbort, { once: true });
        closeController.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (myRun !== runId || closed) return;
    // Let any overlapping idle.tick() finish so activity it detects cancels before quiescing.
    await inFlightIdleTick;
    if (myRun !== runId || closed) return;
    syncCancellation();
    if (myRun !== runId || phase !== "draining" || activeDrain === null) return;

    // 2. Quiesce. Disk sleep stops T3, checkpoints WAL, clears stale backups, and syncs.
    // Memory sleep keeps T3 running, runs SQLite online backup + marker, and syncs.
    let mode = activeDrain.mode;
    phase = "quiescing";
    opts.log(`quiescing for ${mode} sleep sequence ${activeDrain.sequence} (acked=${activeDrain.acked})`);
    try {
      await finishRecording();
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false, mode);
        return;
      }
      if (mode === "memory") {
        try {
          await backupDb();
        } catch (e) {
          // A forced rollover can't wait for the next try, so it saves the disk with T3 stopped (§9.6).
          if (drainKind !== "forced" || quiesceCancelled || myRun !== runId || closed) throw e;
          opts.log(`database backup failed, so the rollover sleeps to disk: ${e instanceof Error ? e.message : String(e)}`);
          mode = "disk";
          activeDrain = { ...activeDrain!, mode };
        }
        if (quiesceCancelled || myRun !== runId || closed) {
          await recoverToActive(myRun, false, mode);
          return;
        }
      }
      if (mode === "disk") {
        await opts.stopAndHold(ac.signal);
        if (quiesceCancelled || myRun !== runId || closed) {
          await recoverToActive(myRun, false, mode);
          return;
        }
        checkpointWal(opts.dbPath);
        safeClearBackup();
        if (quiesceCancelled || myRun !== runId || closed) {
          await recoverToActive(myRun, false, mode);
          return;
        }
      }
      await syncDisk();
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false, mode);
        return;
      }
    } catch (e) {
      if (!quiesceCancelled && !closed) {
        opts.log(`quiescing failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await recoverToActive(myRun, !quiesceCancelled, mode);
      return;
    }

    const manifest = { ...activeDrain! };
    // 3. Stopping: point of no return. Ask the controller for a sleep and poll the op.
    const stopAc = new AbortController();
    phase = "stopping";
    cancelController = stopAc;
    opts.log(`requesting ${manifest.mode} sleep sequence ${manifest.sequence} from controller`);
    const opId = await requestSleep(manifest, myRun, stopAc.signal);
    if (myRun !== runId || closed) return;
    if (opId === null) {
      await recoverToActive(myRun, true, manifest.mode);
      return;
    }
    await waitForSleepOp(opId, myRun, manifest.mode, stopAc.signal);
  }

  const isT3Paused = (): boolean => phase === "quiescing" || phase === "stopping";

  /** Runs one daemon tick: checks T3 and CPU unless quiescing or stopping, then advances phase. */
  async function tick(): Promise<void> {
    if (closed || isT3Paused()) return;
    const run = opts.idle.tick();
    inFlightIdleTick = run.catch(() => {});
    await run;
    if (closed || isT3Paused()) return;
    const idleStatus = opts.idle.status();
    const seq = opts.idle.activitySeq();
    const idleMs = opts.idle.idleMs();
    const cfg = readConfig();
    const defaultMode: SleepMode = cfg.memorySleep ? "memory" : "disk";
    const age = opts.clock() - opts.idle.startedAt();
    if (age >= ROLLOVER_FORCED_MS && maintenanceDepth === 0 && !checkpointHeld()) {
      if (phase === "draining" && drainKind === "rollover") {
        forceDrain();
        return;
      }
      if (phase === "draining" && drainKind === "sleep" && activeDrain !== null) {
        // A person's sleep keeps its wakeAfter. It ends the sandbox anyway, so nothing may cancel it.
        drainKind = "forced";
        opts.log(`keeping sleep sequence ${activeDrain.sequence} going even if the machine gets busy, since the sandbox is near its limit`);
        return;
      }
      if (phase === "active" || phase === "standby") {
        standbySince = null;
        opts.log("rolling over even if the machine is busy");
        startDrain(true, defaultMode, "forced");
        return;
      }
    }
    if ((phase === "active" || phase === "standby") && rolloverIsDue(idleStatus, cfg)) {
      standbySince = null;
      startDrain(idleStatus.keepAwakeForever || idleStatus.keepAwakeSecs > 0 || idleStatus.workDue, defaultMode, "rollover");
      return;
    }
    if (phase === "active") {
      if (maintenanceDepth === 0 && !idleStatus.busy && idleMs >= cfg.idleBeforeStandbyMs) {
        // A checkpoint's snapshot is running. The sleep waits for it, and the next tick tries again.
        if (cfg.standbyMs > 0) {
          phase = "standby";
          standbySince = opts.monotonic();
          standbyActivitySeq = seq;
          opts.log("entered standby");
        } else if (!checkpointHeld()) {
          startDrain(false, defaultMode);
        }
      }
    } else if (phase === "standby") {
      if (maintenanceDepth > 0 || idleStatus.busy || seq !== standbyActivitySeq) {
        cancelToActive("machine became active");
      } else if (opts.monotonic() - standbySince! >= cfg.standbyMs && !checkpointHeld()) {
        standbySince = null;
        startDrain(false, defaultMode);
      }
    } else if (phase === "draining") {
      if (drainCancelled(idleStatus, seq)) cancelToActive("machine became active");
    }
  }

  /**
   * From 23 hours, a machine that no agent holds sleeps once its idle period has passed, without
   * waiting for standby (§9.6).
   */
  function rolloverIsDue(idleStatus: IdleStatus, cfg: SleepConfig): boolean {
    if (opts.clock() - opts.idle.startedAt() < ROLLOVER_SOFT_MS) return false;
    if (maintenanceDepth > 0 || checkpointHeld()) return false;
    return !agentsHold(idleStatus) && opts.idle.personIdleMs() >= cfg.idleBeforeStandbyMs;
  }

  function drain(req: { wakeAfter?: boolean; mode?: SleepMode } = {}): { ok: true } | { ok: false; error: "busy" } {
    const wakeAfter = req.wakeAfter === true;
    syncCancellation();
    if (maintenanceDepth > 0 || checkpointHeld() || phase === "quiescing" || phase === "stopping") {
      return { ok: false, error: "busy" };
    }
    if (phase === "draining") {
      if (activeDrain) {
        const nextWakeAfter = wakeAfter ? true : activeDrain.wakeAfter;
        const nextMode: SleepMode = req.mode === "disk" ? "disk" : activeDrain.mode;
        if (nextWakeAfter !== activeDrain.wakeAfter || nextMode !== activeDrain.mode) {
          activeDrain = { ...activeDrain, wakeAfter: nextWakeAfter, mode: nextMode };
        }
      }
      return { ok: true };
    }
    if (opts.idle.status().busy) {
      return { ok: false, error: "busy" };
    }
    standbySince = null;
    const mode: SleepMode = req.mode ?? (readConfig().memorySleep ? "memory" : "disk");
    startDrain(wakeAfter, mode);
    return { ok: true };
  }

  /** Turns the drain under way into a forced rollover, which nothing cancels and which wakes after. */
  function forceDrain(): void {
    if (activeDrain === null) return;
    drainKind = "forced";
    activeDrain = { ...activeDrain, wakeAfter: true };
    opts.log(`rolling over sequence ${activeDrain.sequence} even if the machine is busy`);
  }

  /**
   * POST /rollover: the controller's timer asks for a rollover, in case the daemon missed its own
   * (§9.6). It rolls over now, even if the machine is busy, and joins a sleep already under way.
   */
  function rollover(): { ok: true; rollover: "started" | "joined" } | { ok: false; error: "busy" } {
    if (phase === "quiescing" || phase === "stopping") return { ok: true, rollover: "joined" };
    if (phase === "draining") {
      if (drainKind !== "forced") forceDrain();
      return { ok: true, rollover: "joined" };
    }
    if (maintenanceDepth > 0 || checkpointHeld()) return { ok: false, error: "busy" };
    standbySince = null;
    opts.log("rolling over at the controller's request, even if the machine is busy");
    startDrain(true, readConfig().memorySleep ? "memory" : "disk", "forced");
    return { ok: true, rollover: "started" };
  }

  function sleepAck(sequence: number): { ok: true } | { ok: false; error: "stale_sequence" } {
    syncCancellation();
    if (phase !== "draining" || activeDrain === null || activeDrain.sequence !== sequence) {
      return { ok: false, error: "stale_sequence" };
    }
    activeDrain = { ...activeDrain, acked: true };
    const wake = wakeDrain;
    wakeDrain = null;
    wake?.();
    return { ok: true };
  }

  function notifyUse(): void {
    cancelToActive("activity");
  }

  /** Guards /provision and /restart-t3 against overlapping quiescing or stopping. */
  function beginMaintenance(): (() => void) | null {
    if (phase === "quiescing" || phase === "stopping") return null;
    if (phase === "draining" && drainKind === "forced") return null;
    if (phase === "standby" || phase === "draining") cancelToActive("maintenance");
    maintenanceDepth++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      maintenanceDepth = Math.max(0, maintenanceDepth - 1);
    };
  }

  /** Whether a checkpoint's snapshot may still be running. A hold past its time ends here. */
  function checkpointHeld(): boolean {
    if (checkpointHoldUntil !== null && opts.monotonic() >= checkpointHoldUntil) checkpointHoldUntil = null;
    return checkpointHoldUntil !== null;
  }

  /**
   * Writes the database backup and marker for a checkpoint, which saves the disk while T3 keeps
   * running (§9.7). A sleep in progress writes or clears the same files, so the backup refuses with
   * busy instead. A backup that succeeds holds off every sleep until checkpointDone, or until
   * checkpointHoldMs pass, so no sleep changes the disk while the controller snapshots it.
   */
  async function checkpointBackup(): Promise<BackupResult | "busy"> {
    syncCancellation();
    if (checkpointHeld() || (phase !== "active" && phase !== "standby")) return "busy";
    checkpointHoldUntil = opts.monotonic() + checkpointHoldMs;
    try {
      return (await backupDb()) ?? "backed_up";
    } catch (e) {
      checkpointHoldUntil = null;
      throw e;
    }
  }

  /** The controller's snapshot ended. Returns whether a hold was in force. */
  function checkpointDone(): boolean {
    const held = checkpointHeld();
    checkpointHoldUntil = null;
    return held;
  }

  function restored(newSandboxId: string): void {
    sandboxId = newSandboxId;
    safeClearBackup();
    dropRecording(false);
    safeDiscard();
    if (phase === "stopping") {
      runId++;
      cancelController?.abort();
      cancelController = null;
      phase = "active";
      activeDrain = null;
      return;
    }
    cancelToActive("restored");
  }

  function status(): { phase: SleepPhase; drain: DrainManifest | null } {
    syncCancellation();
    return { phase, drain: activeDrain ? { ...activeDrain } : null };
  }

  function close(): void {
    closed = true;
    dropRecording(false);
    runId++;
    closeController.abort();
    cancelController?.abort();
    const wake = wakeDrain;
    wakeDrain = null;
    wake?.();
  }

  return { tick, drain, rollover, sleepAck, notifyUse, beginMaintenance, checkpointBackup, checkpointDone, restored, status, close };
}
