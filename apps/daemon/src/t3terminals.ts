/**
 * T3's terminal calls that recording and rerunning commands use (implementation.md §4.4, mechanism
 * 3). subscribeTerminalMetadata needs the terminal:read scope, and terminal.open and terminal.write
 * need terminal:operate, as T3 0.1.10 checks them.
 */
import { createT3Session, failureDetail, failureTag, type RpcExit } from "./t3session.ts";

/** One of T3's terminals, as subscribeTerminalMetadata reports it. pid is the terminal's shell. */
export type TerminalSummary = {
  threadId: string;
  terminalId: string;
  cwd: string;
  status: string;
  pid: number | null;
  hasRunningSubprocess: boolean;
};

export type TerminalId = { threadId: string; terminalId: string };

/** The calls one operate session makes over one WebSocket. */
export type TerminalOps = {
  /** T3's terminals now, kept up to date from the subscription's events. */
  list(): Promise<TerminalSummary[]>;
  /** Opens the terminal in cwd, or answers with it if it is open already. */
  open(req: TerminalId & { cwd: string }): Promise<void>;
  /** Writes data to the terminal, as a person typing it. */
  write(req: TerminalId & { data: string }): Promise<void>;
};

export type T3Terminals = {
  /** T3's terminals, read with a terminal:read token. */
  list(): Promise<TerminalSummary[]>;
  /**
   * Runs fn with a terminal:read and terminal:operate token on one WebSocket, and revokes the token
   * once fn settles. It throws before fn runs when T3 can't be reached.
   */
  operate<T>(fn: (ops: TerminalOps) => Promise<T>): Promise<T>;
  /** Revokes every terminal token no call of this daemon still uses. Never throws. */
  revokeLeftovers(): Promise<void>;
};

export type T3TerminalsOptions = {
  t3Url: string;
  t3Bin: string;
  home: string;
  log: (line: string) => void;
  /** How long T3 may take to answer one call. Defaults to CALL_TIMEOUT_MS. */
  callTimeoutMs?: number;
};

/**
 * A call T3 refused or didn't answer in time. tag is T3's error tag, or TimeoutError, and is the
 * only part a log line may hold, since the message may hold a path or an argument.
 */
export class T3CallError extends Error {
  readonly tag: string;
  constructor(tag: string, message: string) {
    super(message);
    this.tag = tag;
  }
}

/** How long T3 may take to answer one call. */
export const CALL_TIMEOUT_MS = 15_000;
/** How long a minted token lives if its revoke fails. Every call revokes its token when it ends. */
const SESSION_TTL = "15m";
const READ = "terminal:read";
const OPERATE = "terminal:operate";

export function createT3Terminals(opts: T3TerminalsOptions): T3Terminals {
  const session = createT3Session({
    t3Url: opts.t3Url,
    t3Bin: opts.t3Bin,
    home: opts.home,
    label: "t3modal-terminals",
    ttl: SESSION_TTL,
    leftoverFrom: "terminal call",
    log: opts.log,
  });
  const timeoutMs = opts.callTimeoutMs ?? CALL_TIMEOUT_MS;

  /** Rejects with what timed out once timeoutMs pass, unless p settles first. */
  function timed<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new T3CallError("TimeoutError", `T3 timed out ${what}`)), timeoutMs)));
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  /** Opens the WebSocket and subscribes to the terminal list, which the session keeps current. */
  async function connect(token: string): Promise<TerminalOps & { close(): void }> {
    const ws = await session.openSocket(token);
    const terminals = new Map<string, TerminalSummary>();
    const key = (t: TerminalId) => `${t.threadId}\u0000${t.terminalId}`;
    let firstSnapshot: (() => void) | null = null;
    let noSnapshot: ((e: Error) => void) | null = null;
    /** Settles with the first snapshot, or rejects when the socket ends before it. */
    const listed = new Promise<void>((resolve, reject) => {
      firstSnapshot = resolve;
      noSnapshot = reject;
    });
    listed.catch(() => {});
    const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    let closedError: Error | null = null;
    let nextId = 1;
    const fail = (error: Error) => {
      closedError ??= error;
      noSnapshot?.(error);
      for (const p of pending.values()) p.reject(error);
      pending.clear();
    };
    const opened = new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => {
        reject(new Error("the connection to T3 failed"));
        fail(new Error("the connection to T3 failed"));
      };
      ws.onclose = () => {
        reject(new Error("the connection to T3 closed"));
        fail(new Error("the connection to T3 closed"));
      };
    });
    const send = (message: unknown) => ws.send(JSON.stringify(message));
    ws.onmessage = (event) => {
      let message: { _tag?: unknown; requestId?: unknown; values?: unknown; exit?: RpcExit };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message._tag === "Ping") return send({ _tag: "Pong" });
      if (message._tag === "Chunk" && message.requestId === "0") {
        send({ _tag: "Ack", requestId: "0" });
        for (const value of Array.isArray(message.values) ? message.values : []) apply(value);
        return;
      }
      if (message._tag === "Exit" && typeof message.requestId === "string") {
        const p = pending.get(message.requestId);
        if (!p) return;
        pending.delete(message.requestId);
        if (message.exit?._tag === "Success") p.resolve(message.exit.value);
        else p.reject(new T3CallError(failureTag(message.exit), failureDetail(message.exit)));
      }
    };
    /** Applies one subscribeTerminalMetadata event. */
    function apply(value: unknown): void {
      const event = (value ?? {}) as { type?: unknown; terminals?: unknown; terminal?: unknown; threadId?: unknown; terminalId?: unknown };
      if (event.type === "snapshot" && Array.isArray(event.terminals)) {
        terminals.clear();
        for (const t of event.terminals) {
          const summary = toSummary(t);
          if (summary) terminals.set(key(summary), summary);
        }
        firstSnapshot?.();
      } else if (event.type === "upsert") {
        const summary = toSummary(event.terminal);
        if (summary) terminals.set(key(summary), summary);
      } else if (event.type === "remove" && typeof event.threadId === "string" && typeof event.terminalId === "string") {
        terminals.delete(key({ threadId: event.threadId, terminalId: event.terminalId }));
      }
    }
    function call(tag: string, payload: unknown): Promise<unknown> {
      if (closedError) return Promise.reject(closedError);
      const id = String(nextId++);
      const answered = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
      send({ _tag: "Request", id, tag, payload, headers: [] });
      return timed(answered, `answering ${tag}`).finally(() => pending.delete(id));
    }
    try {
      await timed(opened, "opening its WebSocket");
      send({ _tag: "Request", id: "0", tag: "subscribeTerminalMetadata", payload: {}, headers: [] });
    } catch (e) {
      ws.close();
      throw e;
    }
    return {
      async list() {
        await timed(listed, "listing its terminals");
        return [...terminals.values()];
      },
      async open(req) {
        await call("terminal.open", { threadId: req.threadId, terminalId: req.terminalId, cwd: req.cwd });
      },
      async write(req) {
        await call("terminal.write", { threadId: req.threadId, terminalId: req.terminalId, data: req.data });
      },
      close() {
        ws.onclose = ws.onerror = ws.onmessage = null;
        ws.close();
      },
    };
  }

  /** Mints a token with scopes, connects, runs fn, and closes the socket and revokes the token after. */
  async function withOps<T>(scopes: string[], fn: (ops: TerminalOps) => Promise<T>): Promise<T> {
    return session.withSession(scopes, async (token) => {
      const ops = await connect(token);
      try {
        return await fn(ops);
      } finally {
        ops.close();
      }
    });
  }

  return {
    list: () => withOps([READ], (ops) => ops.list()),
    operate: (fn) => withOps([READ, OPERATE], fn),
    revokeLeftovers: session.revokeLeftovers,
  };
}

function toSummary(value: unknown): TerminalSummary | null {
  const t = (value ?? {}) as Record<string, unknown>;
  if (typeof t.threadId !== "string" || typeof t.terminalId !== "string" || typeof t.cwd !== "string" || typeof t.status !== "string") return null;
  return {
    threadId: t.threadId,
    terminalId: t.terminalId,
    cwd: t.cwd,
    status: t.status,
    pid: Number.isSafeInteger(t.pid) && (t.pid as number) > 0 ? (t.pid as number) : null,
    hasRunningSubprocess: t.hasRunningSubprocess === true,
  };
}
