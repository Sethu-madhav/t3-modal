/**
 * The session core every daemon call into T3 shares (implementation.md §7.3). Each call mints a T3
 * token with only the scopes it needs, uses it over T3's HTTP API or WebSocket RPC, and revokes it
 * when it ends, so no write token stays on the machine. Tokens and tickets never reach a log line or
 * an error.
 */
import { execFile } from "node:child_process";

export type T3SessionOptions = {
  /** T3 on this machine, http://127.0.0.1:3773. */
  t3Url: string;
  /** T3's program, ~/.local/bin/t3, which mints and revokes tokens. */
  t3Bin: string;
  /** The user t3's home. */
  home: string;
  /** The label on every token this core mints, which revokeLeftovers looks for. */
  label: string;
  /** How long a minted token lives if its revoke fails, such as "75m". */
  ttl: string;
  /** Says what the leftover tokens came from, in the log line revokeLeftovers writes. */
  leftoverFrom: string;
  log: (line: string) => void;
};

export type Session = { sessionId: string; token: string };

/** One RPC exit from T3's WebSocket. */
export type RpcExit = { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };

/** T3's orchestration protocol, which /ws checks before it upgrades. T3 0.1.10 speaks 2. */
const ORCHESTRATION_PROTOCOL = "2";

export type T3Session = ReturnType<typeof createT3Session>;

export function createT3Session(opts: T3SessionOptions) {
  const env = () => ({ HOME: opts.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" });
  /** The sessions this core minted and hasn't revoked, which revokeLeftovers keeps. */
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
    const out = await t3(["auth", "session", "issue", ...scopeArgs, "--ttl", opts.ttl, "--label", opts.label, "--json"]);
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

  /** Revokes every token with this core's label that no call of this daemon still uses. Never throws. */
  async function revokeLeftovers(): Promise<void> {
    let sessions: unknown;
    try {
      sessions = JSON.parse(await t3(["auth", "session", "list", "--json"]));
    } catch (e) {
      return opts.log(`listing T3's tokens failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!Array.isArray(sessions)) return opts.log("t3 auth session list printed no list");
    for (const s of sessions as { sessionId?: unknown; client?: { label?: unknown } }[]) {
      if (s?.client?.label !== opts.label || typeof s.sessionId !== "string" || live.has(s.sessionId)) continue;
      opts.log(`revoking a leftover T3 token from an earlier ${opts.leftoverFrom}`);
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

  return { mint, revoke, revokeLeftovers, withSession, http, openSocket };
}

/** The detail T3 gave in a failed RPC exit, as in {cause: [{_tag: "Fail", error: {detail}}]}. */
export function failureDetail(exit: RpcExit | undefined): string {
  const cause = exit && exit._tag === "Failure" && Array.isArray(exit.cause) ? (exit.cause[0] as { error?: { detail?: unknown; message?: unknown; _tag?: unknown } }) : undefined;
  const error = cause?.error;
  if (typeof error?.detail === "string") return error.detail;
  if (typeof error?.message === "string") return error.message;
  return typeof error?._tag === "string" ? error._tag : "unknown error";
}

/**
 * The tag of the error in a failed RPC exit, such as TerminalCwdNotFoundError, or of the cause when
 * the error has none. A log line may hold it, since unlike a message it never holds a path or an
 * argument. Anything but a plain identifier reads as UnknownError.
 */
export function failureTag(exit: RpcExit | undefined): string {
  const cause = exit && exit._tag === "Failure" && Array.isArray(exit.cause) ? (exit.cause[0] as { _tag?: unknown; error?: { _tag?: unknown } }) : undefined;
  const tag = cause?.error?._tag ?? cause?._tag;
  return typeof tag === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(tag) ? tag : "UnknownError";
}
