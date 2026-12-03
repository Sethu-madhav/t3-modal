/**
 * The daemon's automatic disk sleep state machine (implementation.md §4.4, §6.6, §7.3, §9.3).
 *
 * Phases: active -> standby -> draining -> quiescing -> stopping.
 * Use during standby or draining cancels back to active. Use during quiescing restarts T3 and
 * returns to active. Use during stopping is too late. A failed snapshot or stalled stop restarts T3,
 * resets the idle clock, and returns to active.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { IdleStatus } from "./idle.ts";
import { sign } from "./signing.ts";

export type SleepPhase = "active" | "standby" | "draining" | "quiescing" | "stopping";

export type DrainManifest = {
  sequence: number;
  mode: "disk";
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

export type SleepIdle = {
  tick: () => Promise<void>;
  status: () => IdleStatus;
  idleMs: () => number;
  activitySeq: () => number;
  resetIdle: () => void;
};

export type SleepOptions = {
  controllerUrl: string;
  machineId: string;
  sandboxId: string;
  secret: string;
  clock: () => number;
  monotonic: () => number;
  configPath: string;
  sequencePath: string;
  dbPath: string;
  idle: SleepIdle;
  stopAndHold: (signal?: AbortSignal) => Promise<void>;
  releaseAndStart: () => Promise<number>;
  sync?: () => Promise<void>;
  walCheckpoint?: (dbPath: string) => void;
  timers?: Partial<SleepTimers>;
  opPollMs?: number;
  opTimeoutMs?: number;
  stoppingRecoveryMs?: number;
  postRetryDelaysMs?: number[];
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
  const syncDisk = opts.sync ?? defaultSync;
  const checkpointWal = opts.walCheckpoint ?? ((path: string) => defaultWalCheckpoint(path, opts.log));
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
  let lastSequence = 0;
  let maintenanceDepth = 0;
  let runId = 0;
  let quiesceCancelled = false;
  let cancelController: AbortController | null = null;
  let wakeDrain: (() => void) | null = null;
  let inFlightIdleTick: Promise<void> = Promise.resolve();
  let closed = false;
  const closeController = new AbortController();

  /** Reads optional timer overrides from config.json, falling back to defaults for any invalid field. */
  function readTimers(): SleepTimers {
    let idleBeforeStandbyMs = opts.timers?.idleBeforeStandbyMs ?? DEFAULT_IDLE_BEFORE_STANDBY_MS;
    let standbyMs = opts.timers?.standbyMs ?? DEFAULT_STANDBY_MS;
    let drainTimeoutMs = opts.timers?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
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
      }
    } catch {
      // Missing or unreadable config uses defaults.
    }
    return { idleBeforeStandbyMs, standbyMs, drainTimeoutMs };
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

  async function signedFetch(method: "GET" | "POST", path: string, payload?: object): Promise<Response> {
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
    return fetch(new URL(path, opts.controllerUrl), {
      method,
      body: payload === undefined ? undefined : body,
      headers,
      signal: AbortSignal.any([AbortSignal.timeout(30_000), closeController.signal]),
    });
  }

  /** Cancels standby, draining, or quiescing. Never cancels stopping. */
  function cancelToActive(reason: string): void {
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
      const seq = opts.idle.activitySeq();
      if (maintenanceDepth > 0 || opts.idle.status().busy || seq !== drainActivitySeq) {
        cancelToActive("machine became active");
      }
    }
  }

  async function recoverToActive(myRun: number, resetIdle: boolean): Promise<void> {
    try {
      await opts.releaseAndStart();
    } catch (e) {
      opts.log(`failed to restart T3 after sleep recovery: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (myRun !== runId || closed) return;
    if (resetIdle) opts.idle.resetIdle();
    cancelController = null;
    activeDrain = null;
    quiesceCancelled = false;
    phase = "active";
  }

  async function requestSleep(manifest: DrainManifest, myRun: number): Promise<string | null> {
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
        const res = await signedFetch("POST", path, payload);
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
        opts.log(`controller sleep request failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (attempt < postRetryDelaysMs.length) {
        await waitMs(postRetryDelaysMs[attempt]!);
      }
    }
    return null;
  }

  async function waitForSleepOp(opId: string, myRun: number): Promise<void> {
    const stoppingSince = opts.monotonic();
    let doneSince: number | null = null;
    const path = `/ops/${opId}`;
    while (myRun === runId && !closed) {
      try {
        const res = await signedFetch("GET", path);
        if (res.ok) {
          const op = (await res.json().catch(() => null)) as { status?: unknown; error?: unknown } | null;
          if (op?.status === "failed") {
            opts.log(`sleep operation ${opId} failed: ${typeof op.error === "string" ? op.error : "unknown error"}`);
            await recoverToActive(myRun, true);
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
        if (closed) return;
        opts.log(`sleep operation poll failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (doneSince !== null && opts.monotonic() - doneSince >= stoppingRecoveryMs) {
        opts.log(`sandbox still running ${stoppingRecoveryMs / 1000} s after sleep ${opId} finished, returning to active`);
        await recoverToActive(myRun, true);
        return;
      }
      if (opts.monotonic() - stoppingSince >= opTimeoutMs) {
        opts.log(`sleep operation ${opId} timed out after ${opTimeoutMs / 1000} s, returning to active`);
        await recoverToActive(myRun, true);
        return;
      }
      await waitMs(opPollMs);
    }
  }

  function startDrain(wakeAfter: boolean): void {
    const myRun = ++runId;
    const timers = readTimers();
    const now = opts.clock();
    const sequence = nextSequence();
    const ac = new AbortController();
    cancelController = ac;
    quiesceCancelled = false;
    phase = "draining";
    drainActivitySeq = opts.idle.activitySeq();
    activeDrain = {
      sequence,
      mode: "disk",
      wakeAfter,
      startedAt: now,
      deadlineAt: now + timers.drainTimeoutMs,
      acked: false,
    };
    opts.log(`draining for disk sleep sequence ${sequence}${wakeAfter ? " with wakeAfter" : ""}`);
    void runDrainAndSleep(myRun, timers.drainTimeoutMs, ac);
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

    // 2. Quiesce: create t3.hold, stop T3 by PID, checkpoint WAL, and sync.
    phase = "quiescing";
    opts.log(`quiescing for disk sleep sequence ${activeDrain.sequence} (acked=${activeDrain.acked})`);
    try {
      await opts.stopAndHold(ac.signal);
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false);
        return;
      }
      checkpointWal(opts.dbPath);
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false);
        return;
      }
      await syncDisk();
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false);
        return;
      }
    } catch (e) {
      if (!quiesceCancelled && !closed) {
        opts.log(`quiescing failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await recoverToActive(myRun, !quiesceCancelled);
      return;
    }

    // 3. Stopping: point of no return. Ask the controller for a disk sleep and poll the op.
    const manifest = { ...activeDrain };
    phase = "stopping";
    cancelController = null;
    opts.log(`requesting disk sleep sequence ${manifest.sequence} from controller`);
    const opId = await requestSleep(manifest, myRun);
    if (myRun !== runId || closed) return;
    if (opId === null) {
      await recoverToActive(myRun, true);
      return;
    }
    await waitForSleepOp(opId, myRun);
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
    const timers = readTimers();
    if (phase === "active") {
      if (maintenanceDepth === 0 && !idleStatus.busy && idleMs >= timers.idleBeforeStandbyMs) {
        if (timers.standbyMs > 0) {
          phase = "standby";
          standbySince = opts.monotonic();
          standbyActivitySeq = seq;
          opts.log("entered standby");
        } else {
          startDrain(false);
        }
      }
    } else if (phase === "standby") {
      if (maintenanceDepth > 0 || idleStatus.busy || seq !== standbyActivitySeq) {
        cancelToActive("machine became active");
      } else if (opts.monotonic() - standbySince! >= timers.standbyMs) {
        standbySince = null;
        startDrain(false);
      }
    } else if (phase === "draining") {
      if (maintenanceDepth > 0 || idleStatus.busy || seq !== drainActivitySeq) {
        cancelToActive("machine became active");
      }
    }
  }

  function drain(req: { wakeAfter?: boolean } = {}): { ok: true } | { ok: false; error: "busy" } {
    const wakeAfter = req.wakeAfter === true;
    syncCancellation();
    if (maintenanceDepth > 0 || phase === "quiescing" || phase === "stopping") {
      return { ok: false, error: "busy" };
    }
    if (phase === "draining") {
      if (wakeAfter && activeDrain && !activeDrain.wakeAfter) {
        activeDrain = { ...activeDrain, wakeAfter: true };
      }
      return { ok: true };
    }
    if (opts.idle.status().busy) {
      return { ok: false, error: "busy" };
    }
    standbySince = null;
    startDrain(wakeAfter);
    return { ok: true };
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
    if (phase === "standby" || phase === "draining") cancelToActive("maintenance");
    maintenanceDepth++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      maintenanceDepth = Math.max(0, maintenanceDepth - 1);
    };
  }

  function restored(newSandboxId: string): void {
    sandboxId = newSandboxId;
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
    runId++;
    closeController.abort();
    cancelController?.abort();
    const wake = wakeDrain;
    wakeDrain = null;
    wake?.();
  }

  return { tick, drain, sleepAck, notifyUse, beginMaintenance, restored, status, close };
}
