/**
 * The capture refresh (implementation.md §10.4). While a machine drains, the proxy makes T3 Code's
 * connect calls itself, over HTTP and its own RPC socket, and writes the answers as a pending
 * capture. It never logs what T3 answered, only the machine, the parts and the sizes.
 */
import type { OrchestrationV2ShellHttpSnapshot } from "@t3tools/contracts";
import { buildConnectUrl } from "../daemon/index.ts";
import { writePendingCapture, type CapturedThread, type CaptureParts, type PendingCapture } from "./capture-store.ts";
import { isJsonObject, isT3AuthError, withoutDirectEndpoints, type T3Upstream } from "./index.ts";
import { rpcConnection, RpcStreamError, type RpcConnection } from "./rpc-client.ts";

/** How many threads a capture holds at most (decision 8 on #29). */
export const CAPTURE_THREAD_LIMIT = 10;
/** How many threads are fetched at once. */
export const CAPTURE_THREAD_CONCURRENCY = 4;
/** How long the capture has from the moment the laptop sees `draining`. */
export const CAPTURE_BUDGET_MS = 20_000;

/**
 * The flags T3 Code v0.1.10's desktop app subscribes to its config with (`apps/web/src/state/server.ts`).
 * Its RPC session adds `workspaceSnapshotsOnDemand` to every config subscription (`rpc/session.ts`).
 */
const CONFIG_FLAGS = { environmentThemes: true, usageLimitSources: true, usageLimitsCommand: true, workspaceSnapshotsOnDemand: true } as const;

/**
 * The capability T3 Code v0.1.10 puts in its socket's query (`connection/compatibility.ts`). With it,
 * T3 sends a saved secret as its reference, and empties every sensitive value either way.
 */
const CLIENT_CAPABILITIES = "settingsSecretReferences";

/**
 * The flags T3 Code v0.1.10 sends on a cold, socket-only thread open, when the server pages
 * snapshots as v0.1.10 does (`packages/client-runtime/src/state/threads.ts`).
 */
const THREAD_FLAGS = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
} as const;

export type CaptureOptions = {
  machine: { id: string; name: string };
  /** The sequence of the drain the capture is for. */
  sequence: number;
  upstream: T3Upstream;
  stateDir: string;
  /** When the capture runs out of time, on `clock`. Threads still loading then are left out. */
  deadlineAt: number;
  /** Aborts the capture, for example when the drain is cancelled or the machine is deleted. */
  signal: AbortSignal;
  clock?: () => number;
  log?: (line: string) => void;
};

/** Why a capture failed, in words that hold no payload, id, URL or token. */
export class CaptureFailedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "CaptureFailedError";
  }
}

/** The capture was aborted before it finished. */
export class CaptureAbortedError extends Error {
  constructor() {
    super("the capture was stopped");
    this.name = "CaptureAbortedError";
  }
}

/** Modal refused the connect token, which new connect tokens may fix. */
class ModalRefusedError extends Error {}

/**
 * Makes the capture's calls and writes them to `captures/<machineId>.<sequence>.tmp/` with every file fsynced.
 * The caller acks the drain, then commits or discards the pending capture. Throws CaptureFailedError
 * or CaptureAbortedError and leaves nothing on disk when it fails.
 */
export async function captureMachine(opts: CaptureOptions): Promise<PendingCapture> {
  const clock = opts.clock ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const name = opts.machine.name;
  const startedAt = clock();
  if (opts.signal.aborted) throw new CaptureAbortedError();

  /** Ends every call still running, when the capture finishes, fails or is aborted. */
  const stop = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    deadlineTimer = setTimeout(() => resolve("deadline"), opts.deadlineAt - clock());
  });
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new CaptureAbortedError());
    opts.signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  let conn: RpcConnection | null = null;

  let upstream = opts.upstream;
  let refreshing: Promise<T3Upstream> | null = null;
  /**
   * Runs one call. A Modal 401 gets new connect tokens once per capture, and the call one more try.
   * Every call starts before any refresh, so each one tries at most twice.
   */
  const attempt = async <T>(run: (to: T3Upstream) => Promise<T>): Promise<T> => {
    try {
      return await run(upstream);
    } catch (err) {
      if (!(err instanceof ModalRefusedError)) throw err;
      log(`Modal refused the capture of ${name}, so it gets new connect tokens`);
      refreshing ??= opts.upstream.refresh().then((renewed) => (upstream = renewed));
      let renewed: T3Upstream;
      try {
        renewed = await refreshing;
      } catch {
        throw new CaptureFailedError("new connect tokens for the capture couldn't be had");
      }
      try {
        return await run(renewed);
      } catch (again) {
        if (again instanceof ModalRefusedError) throw new CaptureFailedError("Modal refused the capture again after new connect tokens");
        throw again;
      }
    }
  };

  const getJson = <T>(path: string, what: string, headers: Record<string, string> = {}): Promise<T> =>
    attempt(async (to) => {
      let res: Response;
      let text: string;
      try {
        res = await fetch(buildConnectUrl(to.endpoint, path), {
          headers: { Authorization: `Bearer ${to.upstreamToken}`, ...headers },
          signal: stop.signal,
        });
        text = await res.text();
      } catch {
        throw new CaptureFailedError(`no answer from T3 for ${what}`);
      }
      if (res.status === 401 && !isT3AuthError(text)) throw new ModalRefusedError();
      if (!res.ok) throw new CaptureFailedError(`T3 answered ${res.status} for ${what}`);
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new CaptureFailedError(`T3 sent ${what} that isn't JSON`);
      }
    });

  const openSocket = (): Promise<WebSocket> =>
    attempt(async (to) => {
      let ticket = await ticketRequest(to, "/api/auth/websocket-ticket/rpc", stop.signal);
      // T3's own JSON 404 means a T3 without ticket uses, which issues tickets at the bare path.
      if (ticket.status === 404 && isJsonObject(ticket.text)) {
        ticket = await ticketRequest(to, "/api/auth/websocket-ticket", stop.signal);
      }
      if (ticket.status === 401 && !isT3AuthError(ticket.text)) throw new ModalRefusedError();
      if (ticket.status !== 200) throw new CaptureFailedError(`T3 answered ${ticket.status} for a socket ticket`);
      let value: string;
      try {
        value = (JSON.parse(ticket.text) as { ticket: string }).ticket;
      } catch {
        throw new CaptureFailedError("T3 sent a socket ticket that isn't JSON");
      }
      const params = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: value, clientCapabilities: CLIENT_CAPABILITIES });
      const url = new URL(buildConnectUrl(to.endpoint, `/ws?${params}`));
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return openWebSocket(url.toString(), stop.signal);
    });

  try {
    const base = (async () => {
      const socket = openSocket().then((opened) => {
        conn = rpcConnection(opened);
        if (stop.signal.aborted) conn.close();
        return conn;
      });
      const first = <M extends Parameters<RpcConnection["collect"]>[0]>(method: M, payload: Parameters<RpcConnection["collect"]>[1] & {}) =>
        socket.then((c) => c.collect(method, payload as never, () => true)).then((items) => items[0]!);
      const [descriptor, shell, config, lifecycle, authAccess, terminalMetadata] = await Promise.all([
        getJson<CaptureParts["descriptor"]>("/.well-known/t3/environment", "the descriptor"),
        getJson<typeof OrchestrationV2ShellHttpSnapshot.Encoded>("/api/orchestration/shell", "the shell", {
          "x-t3-orchestration-protocol": "2",
        }),
        first("subscribeServerConfig", CONFIG_FLAGS),
        socket.then((c) => c.collect("subscribeServerLifecycle", {}, (item) => item.type === "ready")),
        first("subscribeAuthAccess", {}),
        first("subscribeTerminalMetadata", {}),
      ]);
      if (config.type !== "snapshot" || authAccess.type !== "snapshot" || terminalMetadata.type !== "snapshot") {
        throw new CaptureFailedError("a stream's first item isn't a snapshot");
      }
      const parts: CaptureParts = {
        descriptor,
        config: JSON.parse(withoutDirectEndpoints(JSON.stringify(config))) as CaptureParts["config"],
        shell,
        lifecycle,
        authAccess,
        terminalMetadata,
      };
      return { parts, connection: await socket };
    })();
    base.catch(() => {});
    const baseResult = await Promise.race([base.catch(rethrowAsFailure), deadline, aborted]);
    if (baseResult === "deadline") throw new CaptureFailedError("the capture ran out of time");
    const { parts, connection } = baseResult;

    const picked = pickThreads(parts.shell, CAPTURE_THREAD_LIMIT);
    const threads: Array<CapturedThread | undefined> = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < picked.length) {
        const index = next++;
        const threadId = picked[index]!;
        try {
          const items = await connection.collect("orchestration.subscribeThread", { threadId, ...THREAD_FLAGS }, (item) => (item as { kind?: unknown }).kind === "synchronized");
          threads[index] = { threadId, items };
        } catch {
          // A thread T3 can't load now is left out. The capture holds the others.
        }
      }
    };
    const workers = Promise.all(Array.from({ length: CAPTURE_THREAD_CONCURRENCY }, worker));
    await Promise.race([workers, deadline, aborted]);
    // Threads still loading are left out. The socket closes below, which ends their calls.
    const kept = threads.filter((t): t is CapturedThread => t !== undefined);

    const pending = writePendingCapture(opts.stateDir, {
      machineId: opts.machine.id,
      sequence: opts.sequence,
      capturedAt: clock(),
      parts,
      threads: kept,
    });
    const secs = ((clock() - startedAt) / 1000).toFixed(1);
    log(`captured ${name} for sleep ${opts.sequence}: ${kept.length} threads of ${picked.length}, ${pending.bytes} bytes in ${secs} s`);
    return pending;
  } catch (err) {
    if (err instanceof CaptureAbortedError) {
      log(`the capture of ${name} for sleep ${opts.sequence} stopped`);
      throw err;
    }
    const failure = err instanceof CaptureFailedError ? err : new CaptureFailedError("the capture failed");
    log(`the capture of ${name} for sleep ${opts.sequence} failed: ${failure.message}`);
    throw failure;
  } finally {
    clearTimeout(deadlineTimer);
    opts.signal.removeEventListener("abort", onAbort);
    stop.abort();
    (conn as RpcConnection | null)?.close();
  }
}

/**
 * Gives a stream that failed before its items its own fixed reason. Any other error goes on as it
 * is, and the capture's catch turns an unknown one into a fixed reason, so no text leaks.
 */
function rethrowAsFailure(err: unknown): never {
  if (err instanceof RpcStreamError) throw new CaptureFailedError("T3 didn't send a stream's first items");
  throw err;
}

/** The ids of the most recently updated threads that aren't archived, newest first. */
function pickThreads(shell: typeof OrchestrationV2ShellHttpSnapshot.Encoded, limit: number): string[] {
  // The schema's encoded type is a DateTime, but T3's JSON carries it as an ISO string.
  const at = (value: unknown): number => {
    const ms = Date.parse(value as string);
    return Number.isNaN(ms) ? -Infinity : ms;
  };
  // The sort is stable, so threads updated at the same time keep the shell's order.
  return shell.threads
    .filter((thread) => thread.archivedAt == null)
    .sort((a, b) => at(b.updatedAt) - at(a.updatedAt))
    .slice(0, limit)
    .map((thread) => thread.id);
}

async function ticketRequest(to: T3Upstream, path: string, signal: AbortSignal): Promise<{ status: number; text: string }> {
  try {
    const res = await fetch(buildConnectUrl(to.endpoint, path), {
      method: "POST",
      headers: { Authorization: `Bearer ${to.upstreamToken}` },
      signal,
    });
    return { status: res.status, text: await res.text() };
  } catch {
    throw new CaptureFailedError("no answer from T3 for a socket ticket");
  }
}

/**
 * Opens a WebSocket. A refused upgrade shows only its status in Bun's error text, which also holds
 * the URL, so nothing else leaves it. A 401 then counts as Modal's, as in the proxy (§10.3).
 */
function openWebSocket(url: string, signal: AbortSignal): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let refusedWith: number | null = null;
    const onAbort = () => socket.close();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.addEventListener(
      "open",
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(socket);
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      (event) => {
        const match = /Expected 101 status code: (\d{3})/.exec((event as ErrorEvent).message ?? "");
        if (match !== null) refusedWith = Number(match[1]);
      },
      { once: true },
    );
    socket.addEventListener(
      "close",
      () => {
        signal.removeEventListener("abort", onAbort);
        if (refusedWith === 401) reject(new ModalRefusedError());
        else reject(new CaptureFailedError(refusedWith === null ? "the RPC socket closed before it opened" : `T3 refused the RPC socket with ${refusedWith}`));
      },
      { once: true },
    );
  });
}
