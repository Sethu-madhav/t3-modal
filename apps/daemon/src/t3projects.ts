/**
 * T3's project calls that the daemon's project routes use (implementation.md §7.3). T3 runs the
 * clone, because T3 has GH_TOKEN and the daemon never does.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";

/** How a clone ended, as T3's subscribeProjectClones reports it. */
export type CloneOutcome = { phase: "done" } | { phase: "failed"; error: string };

/** A clone T3 has started. finished settles when T3 reports the clone done, failed or cancelled. */
export type CloneStarted = { projectId: string; finished: Promise<CloneOutcome> };

export type T3Projects = {
  /**
   * Starts T3's projectClone.start, which adds the project at once and clones in T3's process. A
   * clone still running at the deadline is cancelled in T3 and ends failed.
   */
  startClone(req: { remoteUrl: string; destinationPath: string; title: string }): Promise<CloneStarted>;
  /** Whether T3 runs a clone into destinationPath now. Throws when T3 can't say. */
  cloneRunning(destinationPath: string): Promise<boolean>;
  /** Revokes every token a project call minted that no call of this daemon still uses. Never throws. */
  revokeLeftovers(): Promise<void>;
  /** The id of T3's active project at workspaceRoot, or null. */
  findProject(workspaceRoot: string): Promise<string | null>;
  /** Removes a project from T3, as after a failed clone. */
  deleteProject(projectId: string): Promise<void>;
};

export type T3ProjectsOptions = {
  /** T3 on this machine, http://127.0.0.1:3773. */
  t3Url: string;
  /** T3's program, ~/.local/bin/t3, which mints and revokes tokens. */
  t3Bin: string;
  /** The user t3's home. */
  home: string;
  log: (line: string) => void;
  /** How long T3 may take to answer projectClone.start. Defaults to START_TIMEOUT_MS. */
  startTimeoutMs?: number;
  /** How long a clone may run. Defaults to CLONE_DEADLINE_MS. */
  cloneDeadlineMs?: number;
  /** How long T3 may take to answer the cancel of a clone past its deadline. Defaults to CANCEL_WAIT_MS. */
  cancelWaitMs?: number;
};

/** How long T3 may take to start a clone. */
export const START_TIMEOUT_MS = 60_000;
/** How long a clone may run before the daemon cancels it. */
export const CLONE_DEADLINE_MS = 60 * 60_000;
/**
 * How long a minted token lives if its revoke fails. It outlives the clone deadline, so a clone's
 * token never expires under it. Every call revokes its token when it ends.
 */
const SESSION_TTL = "75m";
/** The label on every token a project call mints, which revokeLeftovers looks for. */
const SESSION_LABEL = "t3modal-projects";
/** How long the cancel of a clone past its deadline may take before the socket closes anyway. */
const CANCEL_WAIT_MS = 10_000;
/** T3's orchestration protocol, which /ws checks before it upgrades. T3 0.1.10 speaks 2. */
const ORCHESTRATION_PROTOCOL = "2";

type Session = { sessionId: string; token: string };
type RpcExit = { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };

/**
 * T3's project calls over its HTTP API and its WebSocket RPC, in the JSON wire format T3 0.1.10
 * speaks. Each call mints a token with only the scopes it needs and revokes it in a finally, so no
 * write token stays on the machine. Tokens and tickets never reach a log line or an error.
 */
export function createT3Projects(opts: T3ProjectsOptions): T3Projects {
  const env = () => ({ HOME: opts.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" });
  /** The sessions this daemon minted and hasn't revoked, which revokeLeftovers keeps. */
  const live = new Set<string>();

  /** Runs T3's program and returns its stdout. The error names the subcommand and the exit code only. */
  function t3(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(opts.t3Bin, args, { env: env(), timeout: 60_000 }, (error, stdout) => {
        if (error) reject(new Error(`t3 ${args.slice(0, 3).join(" ")} failed: ${error.code ?? error.signal}`));
        else resolve(stdout);
      });
    });
  }

  async function mint(scopes: string[]): Promise<Session> {
    const scopeArgs = scopes.flatMap((s) => ["--scope", s]);
    const out = await t3(["auth", "session", "issue", ...scopeArgs, "--ttl", SESSION_TTL, "--label", SESSION_LABEL, "--json"]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error("t3 auth session issue printed no JSON");
    }
    const { sessionId, token } = (parsed ?? {}) as { sessionId?: unknown; token?: unknown };
    if (typeof sessionId !== "string" || typeof token !== "string") throw new Error("t3 auth session issue printed no session");
    live.add(sessionId);
    return { sessionId, token };
  }

  function revoke(session: Session): Promise<void> {
    return revokeId(session.sessionId).then(() => void live.delete(session.sessionId));
  }

  function revokeId(sessionId: string): Promise<void> {
    return t3(["auth", "session", "revoke", sessionId]).then(
      () => {},
      (e: unknown) => opts.log(`revoking a T3 token failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  async function revokeLeftovers(): Promise<void> {
    let sessions: unknown;
    try {
      sessions = JSON.parse(await t3(["auth", "session", "list", "--json"]));
    } catch (e) {
      return opts.log(`listing T3's tokens failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!Array.isArray(sessions)) return opts.log("t3 auth session list printed no list");
    for (const s of sessions as { sessionId?: unknown; client?: { label?: unknown } }[]) {
      if (s?.client?.label !== SESSION_LABEL || typeof s.sessionId !== "string" || live.has(s.sessionId)) continue;
      opts.log("revoking a leftover T3 token from an earlier project call");
      await revokeId(s.sessionId);
    }
  }

  /** Runs fn with a token holding scopes, and revokes the token once the promise fn returns settles. */
  async function withSession<T>(scopes: string[], fn: (token: string) => Promise<T>): Promise<T> {
    const session = await mint(scopes);
    try {
      return await fn(session.token);
    } finally {
      await revoke(session);
    }
  }

  async function http(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(new URL(path, opts.t3Url), {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`T3 ${method} ${path} answered ${res.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`T3 ${method} ${path} answered with no JSON`);
    }
  }

  /** Opens T3's WebSocket with a ticket for token. */
  async function openSocket(token: string): Promise<WebSocket> {
    const ticketRes = await fetch(new URL("/api/auth/websocket-ticket", opts.t3Url), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    const ticketBody = (await ticketRes.json().catch(() => ({}))) as { ticket?: unknown };
    if (!ticketRes.ok || typeof ticketBody.ticket !== "string") throw new Error(`T3's websocket ticket request answered ${ticketRes.status}`);
    const url = new URL("/ws", opts.t3Url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL);
    url.searchParams.set("wsTicket", ticketBody.ticket);
    return new WebSocket(url);
  }

  async function startClone(req: { remoteUrl: string; destinationPath: string; title: string }): Promise<CloneStarted> {
    const session = await mint(["orchestration:read", "source-control:write"]);
    try {
      // followClone closes the socket whenever it rejects.
      return await followClone(await openSocket(session.token), req, () => void revoke(session));
    } catch (e) {
      await revoke(session);
      throw e;
    }
  }

  /** Reads T3's clone list once, from the first event of subscribeProjectClones. */
  function cloneRunning(destinationPath: string): Promise<boolean> {
    return withSession(["orchestration:read"], async (token) => {
      const ws = await openSocket(token);
      return await new Promise<boolean>((resolve, reject) => {
        const end = (error: Error | null, running = false) => {
          clearTimeout(timer);
          ws.onclose = ws.onerror = ws.onmessage = null;
          ws.close();
          if (error) reject(error);
          else resolve(running);
        };
        const timer = setTimeout(() => end(new Error("T3 timed out listing its clones")), 30_000);
        ws.onopen = () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeProjectClones", payload: {}, headers: [] }));
        ws.onmessage = (event) => {
          let message: { _tag?: unknown; requestId?: unknown; values?: unknown };
          try {
            message = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (message._tag === "Ping") return ws.send(JSON.stringify({ _tag: "Pong" }));
          if (message._tag !== "Chunk" || message.requestId !== "1") return;
          const values = Array.isArray(message.values) ? message.values : [];
          const list = values.at(-1);
          if (!Array.isArray(list)) return;
          end(null, (list as Record<string, unknown>[]).some((s) => s.destinationPath === destinationPath && s.phase === "running"));
        };
        ws.onclose = () => end(new Error("the connection to T3 closed before it listed its clones"));
        ws.onerror = () => end(new Error("the connection to T3 failed"));
      });
    });
  }

  /**
   * Subscribes to T3's clone events, then starts the clone. Resolves once T3 answers the start, with
   * finished settling when T3 reports the clone done, failed or cancelled, or the socket closes.
   * onEnd runs once, after finished settles.
   */
  function followClone(
    ws: WebSocket,
    req: { remoteUrl: string; destinationPath: string; title: string },
    onEnd: () => void,
  ): Promise<CloneStarted> {
    return new Promise((resolveStart, rejectStart) => {
      let projectId: string | null = null;
      let latest: Record<string, unknown>[] = [];
      let settle: ((o: CloneOutcome) => void) | null = null;
      const finished = new Promise<CloneOutcome>((resolve) => (settle = resolve));
      let done = false;
      const finish = (outcome: CloneOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (deadline !== null) clearTimeout(deadline);
        settle!(outcome);
        ws.close();
        onEnd();
      };
      const timer = setTimeout(() => fail(new Error(`T3 timed out starting the clone after ${(opts.startTimeoutMs ?? START_TIMEOUT_MS) / 1000} s`)), opts.startTimeoutMs ?? START_TIMEOUT_MS);
      const deadlineMs = opts.cloneDeadlineMs ?? CLONE_DEADLINE_MS;
      let deadline: ReturnType<typeof setTimeout> | null = null;
      const fail = (error: Error) => {
        if (projectId !== null) return finish({ phase: "failed", error: error.message });
        done = true;
        clearTimeout(timer);
        ws.close();
        rejectStart(error);
      };
      /**
       * Cancels the clone in T3, then ends it failed once T3 answers the cancel or CANCEL_WAIT_MS
       * passes. A done event that comes first still ends it done.
       */
      const pastDeadline = () => {
        const error = new Error(`the clone ran past its ${deadlineMs / 60_000} min deadline, so it was cancelled`);
        cancelling = () => fail(error);
        ws.send(JSON.stringify({ _tag: "Request", id: "3", tag: "projectClone.cancel", payload: { projectId }, headers: [] }));
        setTimeout(() => fail(error), opts.cancelWaitMs ?? CANCEL_WAIT_MS).unref();
      };
      let cancelling: (() => void) | null = null;
      const check = () => {
        const snapshot = latest.find((s) => s.projectId === projectId);
        if (snapshot?.phase === "done") finish({ phase: "done" });
        else if (snapshot?.phase === "failed") finish({ phase: "failed", error: typeof snapshot.error === "string" ? snapshot.error : "the clone failed" });
        else if (snapshot?.phase === "cancelled") finish({ phase: "failed", error: "the clone was cancelled in T3" });
      };
      ws.onopen = () => {
        ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeProjectClones", payload: {}, headers: [] }));
        ws.send(
          JSON.stringify({
            _tag: "Request",
            id: "2",
            tag: "projectClone.start",
            payload: { projectId: randomUUID(), title: req.title, createdAt: new Date().toISOString(), remoteUrl: req.remoteUrl, destinationPath: req.destinationPath },
            headers: [],
          }),
        );
      };
      ws.onmessage = (event) => {
        let message: { _tag?: unknown; requestId?: unknown; values?: unknown; exit?: RpcExit };
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message._tag === "Ping") return ws.send(JSON.stringify({ _tag: "Pong" }));
        if (message._tag === "Chunk" && message.requestId === "1") {
          ws.send(JSON.stringify({ _tag: "Ack", requestId: "1" }));
          const values = Array.isArray(message.values) ? message.values : [];
          const last = values.at(-1);
          if (Array.isArray(last)) latest = last as Record<string, unknown>[];
          return check();
        }
        if (message._tag === "Exit" && message.requestId === "2") {
          const exit = message.exit;
          if (exit?._tag === "Success") {
            const id = (exit.value as { projectId?: unknown } | null)?.projectId;
            if (typeof id !== "string") return fail(new Error("T3 started the clone without a project id"));
            projectId = id;
            clearTimeout(timer);
            deadline = setTimeout(pastDeadline, deadlineMs);
            deadline.unref();
            resolveStart({ projectId: id, finished });
            return check();
          }
          return fail(new Error(`T3 refused the clone: ${failureDetail(exit)}`));
        }
        if (message._tag === "Exit" && message.requestId === "3") return cancelling?.();
        if (message._tag === "Exit" && message.requestId === "1") fail(new Error("T3 ended the clone events"));
      };
      ws.onclose = () => fail(new Error("the connection to T3 closed before the clone ended"));
      ws.onerror = () => fail(new Error("the connection to T3 failed"));
    });
  }

  return {
    startClone,
    cloneRunning,
    revokeLeftovers,
    findProject: (workspaceRoot) =>
      withSession(["orchestration:read"], async (token) => {
        const body = (await http(token, "GET", "/api/projects")) as { projects?: { id?: unknown; workspaceRoot?: unknown; deletedAt?: unknown }[] };
        const found = (body.projects ?? []).find((p) => p.workspaceRoot === workspaceRoot && p.deletedAt == null && typeof p.id === "string");
        return (found?.id as string | undefined) ?? null;
      }),
    deleteProject: (projectId) =>
      withSession(["orchestration:read", "orchestration:operate"], async (token) => {
        await http(token, "POST", "/api/projects/mutate", { type: "project.delete", commandId: randomUUID(), projectId });
      }),
  };
}

/** The detail T3 gave in a failed RPC exit, as in {cause: [{_tag: "Fail", error: {detail}}]}. */
function failureDetail(exit: RpcExit | undefined): string {
  const cause = exit && exit._tag === "Failure" && Array.isArray(exit.cause) ? (exit.cause[0] as { error?: { detail?: unknown; message?: unknown; _tag?: unknown } }) : undefined;
  const error = cause?.error;
  if (typeof error?.detail === "string") return error.detail;
  if (typeof error?.message === "string") return error.message;
  return typeof error?._tag === "string" ? error._tag : "unknown error";
}
