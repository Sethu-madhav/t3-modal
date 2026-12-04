/**
 * The daemon's HTTP server on port 3774 (implementation.md §7.3). Modal's proxy checks the connect
 * token, then every request must carry the machine secret as a bearer token.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ProjectsHandler } from "./projects.ts";
import type { ProvisionRequest, ProvisionResult, Provisioned } from "./provision.ts";
import { SANDBOX_ID, saveRestored } from "./restored.ts";
import type { DrainManifest, SleepMode, SleepPhase } from "./sleep.ts";

/** The part of the idle tracker the routes use. */
export type IdleRoutes = {
  status: () => object;
  activity: () => void;
  keepAwake: (minutes: number | null) => void;
  restored?: (startedAt: number) => void;
};

/** The part of the sleep state machine the routes use. */
export type SleepRoutes = {
  status: () => { phase: SleepPhase; drain: DrainManifest | null };
  drain: (req: { wakeAfter?: boolean; mode?: SleepMode }) => { ok: true } | { ok: false; error: "busy" };
  rollover: () => { ok: true; rollover: "started" | "joined" } | { ok: false; error: "busy" };
  sleepAck: (sequence: number) => { ok: true } | { ok: false; error: "stale_sequence" };
  notifyUse: () => void;
  beginMaintenance: () => (() => void) | null;
  checkpointBackup: () => Promise<"backed_up" | "missing" | "busy">;
  checkpointDone: () => boolean;
  restored: (sandboxId: string) => void;
};

/** The part of the provisioner the routes use. */
export type ProvisionRoutes = {
  provision: (req: ProvisionRequest) => Promise<ProvisionResult>;
  provisioned: () => Provisioned | null;
};

export type DaemonOptions = {
  secret: string;
  machineId: string;
  sandboxId: string;
  startedAt: number;
  clock: () => number;
  log: (line: string) => void;
  idle: IdleRoutes;
  sleeper?: SleepRoutes;
  provisioner: ProvisionRoutes;
  /** Restarts T3 through init.sh's hold file and returns its new PID. */
  restartT3: () => Promise<number>;
  /** Ends this process, so init.sh starts it again from the bundle provisioning installed. */
  restartSelf: () => void;
  /** A memory restore moved the machine to a new sandbox, with a new start time (§4.4). */
  onRestored?: (sandboxId: string, startedAt: number) => void;
  /** Where to persist {sandboxId, startedAt, bootId} across daemon restarts on the same boot. */
  restoredPath?: string;
  bootId?: string;
  /** POST /projects, GET /projects/clones/:id and POST /projects/env (projects.ts). */
  projects?: ProjectsHandler;
};

/** After MAX_FAILURES failed requests within FAILURE_WINDOW_MS, every request gets 429 for LOCKOUT_MS. */
export const MAX_FAILURES = 20;
export const FAILURE_WINDOW_MS = 60_000;
export const LOCKOUT_MS = 5 * 60_000;
/** The largest request body the daemon reads. */
export const MAX_BODY_BYTES = 64 * 1024;
/**
 * A T3 version, as the controller checks it: 0.1.10, or with a pre-release part. [0-9], because \d
 * also matches other scripts' digits.
 */
const T3_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
/** The longest keep-awake, in minutes. */
export const MAX_KEEP_AWAKE_MINUTES = 24 * 60;

const PASSIVE_SLEEPER: SleepRoutes = {
  status: () => ({ phase: "active", drain: null }),
  drain: () => ({ ok: false, error: "busy" }),
  rollover: () => ({ ok: false, error: "busy" }),
  sleepAck: () => ({ ok: false, error: "stale_sequence" }),
  notifyUse: () => {},
  beginMaintenance: () => () => {},
  checkpointBackup: async () => "busy",
  checkpointDone: () => false,
  restored: () => {},
};

export function createDaemon(opts: DaemonOptions): Server {
  if (!opts.secret) throw new Error("createDaemon needs a machine secret");
  const sleeper = opts.sleeper ?? PASSIVE_SLEEPER;
  const expected = digest(`Bearer ${opts.secret}`);
  let failures: number[] = [];
  let lockedUntil = 0;
  const provisionRoute = provisionHandler(opts, sleeper);
  return createServer((req, res) => {
    const now = opts.clock();
    if (now < lockedUntil) {
      return send(res, 429, { error: "locked_out" }, { "retry-after": String(Math.ceil((lockedUntil - now) / 1000)) });
    }
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      failures = [...failures.filter((t) => t > now - FAILURE_WINDOW_MS), now];
      if (failures.length >= MAX_FAILURES) {
        lockedUntil = now + LOCKOUT_MS;
        opts.log(`${MAX_FAILURES} failed requests in ${FAILURE_WINDOW_MS / 1000} s, locked out for ${LOCKOUT_MS / 1000} s`);
      }
      return send(res, 401, { error: "unauthorized" });
    }
    // Modal's proxy may pass query parameters through, so routes match on the path alone.
    const path = pathOf(req.url ?? "/");
    if (path === null) return send(res, 400, { error: "bad_request" });
    const status = () => ({
      machineId: opts.machineId,
      sandboxId: opts.sandboxId,
      ...sleeper.status(),
      startedAt: opts.startedAt,
      ...opts.idle.status(),
      provisioned: opts.provisioner.provisioned(),
    });
    if (req.method === "GET" && path === "/status") return send(res, 200, status());
    if (req.method === "POST" && path === "/activity") {
      opts.idle.activity();
      sleeper.notifyUse();
      return send(res, 200, status());
    }
    if (req.method === "POST" && path === "/keep-awake") {
      return void readJson(req).then((body) => {
        // The rest of a body too large may still be coming, so the connection closes after the answer.
        if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
        // Minutes count on this machine's clock, never the laptop's. null holds it until the sandbox ends.
        const minutes = typeof body === "object" && body !== null ? (body as { minutes?: unknown }).minutes : undefined;
        const valid = minutes === null || (Number.isInteger(minutes) && (minutes as number) >= 0 && (minutes as number) <= MAX_KEEP_AWAKE_MINUTES);
        if (!valid) return send(res, 400, { error: "invalid_minutes" });
        opts.idle.keepAwake(minutes as number | null);
        if (minutes !== 0) sleeper.notifyUse();
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/drain") {
      return void readJson(req).then((body) => {
        if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
        const request = drainRequest(body);
        if (request === null) return send(res, 400, { error: "invalid_drain" });
        const result = sleeper.drain(request);
        if (!result.ok) return send(res, 409, { error: result.error });
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/sleep-ack") {
      return void readJson(req).then((body) => {
        if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
        const sequence = sleepAckSequence(body);
        if (sequence === null) return send(res, 400, { error: "invalid_sequence" });
        const result = sleeper.sleepAck(sequence);
        if (!result.ok) return send(res, 409, { error: result.error });
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/provision") return provisionRoute.provision(req, res);
    if (req.method === "POST" && path === "/restored") return void restored(req, res, opts, sleeper, status);
    if (req.method === "POST" && path === "/restart-t3") return provisionRoute.restartT3(res);
    if (req.method === "POST" && path === "/backup") return void checkpointBackup(res, opts, sleeper);
    if (req.method === "POST" && path === "/rollover") {
      const result = sleeper.rollover();
      return result.ok ? send(res, 200, { rollover: result.rollover }) : send(res, 409, { error: result.error });
    }
    if (req.method === "POST" && path === "/backup/done") return send(res, 200, { released: sleeper.checkpointDone() });
    if (opts.projects && (path === "/projects" || path.startsWith("/projects/"))) return opts.projects(req, res, path);
    return send(res, 404, { error: "not_found" });
  });
}

/**
 * POST /restored {sandboxId, startedAt}: the controller restored this machine from a memory
 * snapshot into a new sandbox (§4.4). The process kept the old sandbox's id and start time, so the
 * controller would refuse every heartbeat and sleep without the new id.
 */
async function restored(
  req: IncomingMessage,
  res: ServerResponse,
  opts: DaemonOptions,
  sleeper: SleepRoutes,
  status: () => object,
): Promise<void> {
  const body = await readJson(req);
  if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
  const { sandboxId, startedAt } = (typeof body === "object" && body !== null ? body : {}) as { sandboxId?: unknown; startedAt?: unknown };
  if (typeof sandboxId !== "string" || !SANDBOX_ID.test(sandboxId) || !Number.isSafeInteger(startedAt) || (startedAt as number) <= 0) {
    return send(res, 400, { error: "invalid_restore" });
  }
  if (opts.restoredPath && opts.bootId) {
    try {
      saveRestored(opts.restoredPath, { sandboxId, startedAt: startedAt as number, bootId: opts.bootId });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.log(`restored state not saved: ${message}`);
      return send(res, 500, { error: "restore_save_failed", message });
    }
  }
  opts.sandboxId = sandboxId;
  opts.startedAt = startedAt as number;
  opts.idle.restored?.(startedAt as number);
  sleeper.restored(sandboxId);
  // Send the 200 before firing the post-restore heartbeat, so the controller can commit started() first.
  let notified = false;
  const notify = () => {
    if (notified) return;
    notified = true;
    opts.onRestored?.(sandboxId, startedAt as number);
  };
  res.once("finish", notify);
  res.once("close", notify);
  send(res, 200, status());
}

/**
 * POST /backup: the controller is about to checkpoint this machine (§9.7). The daemon copies T3's
 * database with SQLite's online backup and writes the marker, so a fresh boot from the checkpoint
 * restores a consistent copy. A sleep in progress gets 409 busy, and the checkpoint takes no snapshot.
 */
async function checkpointBackup(res: ServerResponse, opts: DaemonOptions, sleeper: SleepRoutes): Promise<void> {
  try {
    const result = await sleeper.checkpointBackup();
    if (result === "busy") return send(res, 409, { error: "busy" });
    send(res, 200, { backup: result });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    opts.log(`checkpoint backup failed: ${message}`);
    send(res, 500, { error: "backup_failed", message });
  }
}

/**
 * POST /provision and POST /restart-t3 (§7.4). Both share one queue, so a daemon upgrade exit can
 * never overlap an in-flight /restart-t3 and orphan t3.hold, and a second /provision finds the
 * first one's work done. The daemon restarts only once the answer, which may hold the upstream
 * token, has gone out.
 */
function provisionHandler(
  opts: DaemonOptions,
  sleeper: SleepRoutes,
): {
  provision: (req: IncomingMessage, res: ServerResponse) => void;
  restartT3: (res: ServerResponse) => void;
} {
  let provisioning: Promise<unknown> = Promise.resolve();
  let restarting = false;
  let exited = false;
  const restartOnce = () => {
    if (exited) return;
    exited = true;
    opts.restartSelf();
  };
  const provision = (req: IncomingMessage, res: ServerResponse) =>
    void readJson(req).then((body) => {
      if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
      const request = provisionRequest(body);
      if (request === null) return send(res, 400, { error: "invalid_provision" });
      const release = sleeper.beginMaintenance();
      if (release === null) return send(res, 409, { error: "busy" });
      opts.idle.activity();
      const run = provisioning
        .then(() => {
          if (restarting) return null;
          return opts.provisioner.provision(request).then((result) => {
            if (result.restartDaemon) restarting = true;
            return result;
          });
        })
        .finally(() => {
          // Keep maintenance held once upgrading the daemon so no sleep can race before exit.
          if (!restarting) release();
        });
      provisioning = run.catch(() => {});
      run.then(
        (result) => {
          if (result === null) return send(res, 503, { error: "restarting" }, { connection: "close" });
          const { answer, restartDaemon } = result;
          opts.log(`provisioned${answer.upstreamToken === undefined ? "" : " with a new upstream token"}${restartDaemon ? ", restarting for the new daemon" : ""}`);
          if (restartDaemon) {
            if (res.destroyed) {
              restartOnce();
              return;
            }
            res.once("finish", restartOnce);
            res.once("close", restartOnce);
            send(res, 200, answer, { connection: "close" });
            return;
          }
          send(res, 200, answer);
        },
        (e: unknown) => {
          const message = e instanceof Error ? e.message : String(e);
          opts.log(`provision failed: ${message}`);
          send(res, 500, { error: "provision_failed", message });
        },
      );
    });
  const restartT3 = (res: ServerResponse) => {
    const release = sleeper.beginMaintenance();
    if (release === null) return send(res, 409, { error: "busy" });
    opts.idle.activity();
    const run = provisioning.then(() => (restarting ? null : opts.restartT3())).finally(release);
    provisioning = run.catch(() => {});
    run.then(
      (pid) => {
        if (pid === null) return send(res, 503, { error: "restarting" }, { connection: "close" });
        send(res, 200, { pid });
      },
      (e: unknown) => {
        const message = e instanceof Error ? e.message : String(e);
        opts.log(`restart-t3 failed: ${message}`);
        send(res, 500, { error: "restart_failed", message });
      },
    );
  };
  return { provision, restartT3 };
}

/** A /drain body as { wakeAfter, mode? }, or null if invalid. Empty body defaults to wakeAfter: false. */
function drainRequest(body: unknown): { wakeAfter: boolean; mode?: SleepMode } | null {
  if (body === null) return { wakeAfter: false };
  if (typeof body !== "object" || Array.isArray(body)) return null;
  const { wakeAfter = false, mode } = body as { wakeAfter?: unknown; mode?: unknown };
  if (typeof wakeAfter !== "boolean") return null;
  if (mode !== undefined && mode !== "disk" && mode !== "memory") return null;
  return mode === undefined ? { wakeAfter } : { wakeAfter, mode };
}

/** A /sleep-ack body's positive safe integer sequence, or null if invalid. */
function sleepAckSequence(body: unknown): number | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const { sequence } = body as { sequence?: unknown };
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

/** A /provision body as a request, or null if it isn't one. Other keys, such as the machine's name, are ignored. */
function provisionRequest(body: unknown): ProvisionRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const { t3Version, mintUpstream = false } = body as { t3Version?: unknown; mintUpstream?: unknown };
  if (typeof t3Version !== "string" || !T3_VERSION.test(t3Version) || typeof mintUpstream !== "boolean") return null;
  return { t3Version, mintUpstream };
}

/**
 * The request's body parsed as JSON, or undefined if it isn't JSON or is over MAX_BODY_BYTES. An
 * empty body is null. A body within the limit is read to its end, so the answer never races the
 * upload. One over the limit resolves as soon as it passes it, and the rest is never kept.
 */
export function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return resolve(undefined);
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text === "" ? null : JSON.parse(text));
      } catch {
        resolve(undefined);
      }
    });
    req.on("error", () => resolve(undefined));
  });
}

/** The path of a request target, or null if it isn't a URL. A throw here would end the process. */
function pathOf(target: string): string | null {
  try {
    return new URL(target, "http://daemon").pathname;
  } catch {
    return null;
  }
}

/** Comparing digests keeps the lengths equal, so timingSafeEqual never throws and the time doesn't depend on the input. */
function digest(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

export function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}
