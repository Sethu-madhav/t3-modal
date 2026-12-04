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
  /** Starts T3's projectClone.start, which adds the project at once and clones in T3's process. */
  startClone(req: { remoteUrl: string; destinationPath: string; title: string }): Promise<CloneStarted>;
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
};

/** How long T3 may take to start a clone. The clone itself may run as long as it needs. */
export const START_TIMEOUT_MS = 60_000;
/** How long a minted token lives if its revoke fails. Every call revokes its token when it ends. */
const SESSION_TTL = "1h";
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
    const out = await t3(["auth", "session", "issue", ...scopeArgs, "--ttl", SESSION_TTL, "--label", "t3modal-projects", "--json"]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error("t3 auth session issue printed no JSON");
    }
    const { sessionId, token } = (parsed ?? {}) as { sessionId?: unknown; token?: unknown };
    if (typeof sessionId !== "string" || typeof token !== "string") throw new Error("t3 auth session issue printed no session");
    return { sessionId, token };
  }

  function revoke(session: Session): Promise<void> {
    return t3(["auth", "session", "revoke", session.sessionId]).then(
      () => {},
      (e: unknown) => opts.log(`revoking a T3 token failed: ${e instanceof Error ? e.message : String(e)}`),
    );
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

  async function startClone(req: { remoteUrl: string; destinationPath: string; title: string }): Promise<CloneStarted> {
    const session = await mint(["orchestration:read", "source-control:write"]);
    try {
      const ticketRes = await fetch(new URL("/api/auth/websocket-ticket", opts.t3Url), {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
        signal: AbortSignal.timeout(30_000),
      });
      const ticketBody = (await ticketRes.json().catch(() => ({}))) as { ticket?: unknown };
      if (!ticketRes.ok || typeof ticketBody.ticket !== "string") throw new Error(`T3's websocket ticket request answered ${ticketRes.status}`);
      const url = new URL("/ws", opts.t3Url);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL);
      url.searchParams.set("wsTicket", ticketBody.ticket);
      // followClone closes the socket whenever it rejects.
      return await followClone(new WebSocket(url), req, () => void revoke(session));
    } catch (e) {
      await revoke(session);
      throw e;
    }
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
        settle!(outcome);
        ws.close();
        onEnd();
      };
      const timer = setTimeout(() => fail(new Error(`T3 timed out starting the clone after ${(opts.startTimeoutMs ?? START_TIMEOUT_MS) / 1000} s`)), opts.startTimeoutMs ?? START_TIMEOUT_MS);
      const fail = (error: Error) => {
        if (projectId !== null) return finish({ phase: "failed", error: error.message });
        done = true;
        clearTimeout(timer);
        ws.close();
        rejectStart(error);
      };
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
            resolveStart({ projectId: id, finished });
            return check();
          }
          return fail(new Error(`T3 refused the clone: ${failureDetail(exit)}`));
        }
        if (message._tag === "Exit" && message.requestId === "1") fail(new Error("T3 ended the clone events"));
      };
      ws.onclose = () => fail(new Error("the connection to T3 closed before the clone ended"));
      ws.onerror = () => fail(new Error("the connection to T3 failed"));
    });
  }

  return {
    startClone,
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
