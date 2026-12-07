/**
 * A fake T3 environment behind a fake Modal connect URL, for the proxy's tests (implementation.md §17).
 * It answers T3's pairing-related routes with T3's own wire shapes from @t3tools/contracts, echoes
 * every other authorized request, and runs WebSockets on any path that brings a ticket it issued.
 * Like Modal's edge, it refuses a request without the connect token in `_modal_connect_token`, and
 * answers one that has it with a `_modal_connect_token` cookie.
 */
import type { ServerWebSocket } from "bun";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import type {
  AuthSessionState,
  AuthWebSocketTicketResult,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";

export type FakeT3Options = {
  /** Modal's connect token, which every request must carry in the query. */
  connectToken: string;
  /** The upstream bearer token that T3 accepts. */
  upstreamToken: string;
  environmentId?: string;
  label?: string;
  /** Set-Cookie values T3 itself adds to every answer, beside Modal's. */
  extraCookies?: string[];
  /** false acts as a T3 older than ticket uses, which answers 404 on /api/auth/websocket-ticket/<use>. */
  ticketUses?: boolean;
  /** Ticket answers wait for this, so a test can act while the proxy's socket is still opening. */
  ticketGate?: Promise<void>;
  /** Makes T3 refuse every ticket with its own auth error and this status. */
  ticketRefusal?: number;
  /** Answers the socket ticket with this text and status 200. */
  ticketText?: string;
  /** When set, /ws speaks Effect RPC and answers these streams. Otherwise sockets only record frames. */
  rpc?: FakeRpc;
  /** The answer to GET /api/orchestration/shell. */
  shell?: unknown;
  /** The shell's status, 200 by default. */
  shellStatus?: number;
  /** Answers the shell with this text and status 200, in place of `shell`'s JSON. */
  shellText?: string;
  /** How long the shell takes to answer. A request the client cancels meanwhile lands in `cancelled`. */
  shellDelayMs?: number;
};

/**
 * The RPC streams the fake answers on /ws, as T3 v0.1.10 does: the items go in Chunks of
 * `chunkSize` items, 1 by default, the next Chunk waits for the client's Ack, and the stream then
 * stays open until an Interrupt, or ends with a Success Exit when `endsAfterItems` says so.
 */
export type FakeRpc = {
  /**
   * The items of each stream method, by its tag, given the request's payload and the socket's
   * query. A tag not here, or an answer of undefined, fails with a defect-free Exit.
   */
  streams: Record<string, (payload: Record<string, unknown>, query: URLSearchParams) => unknown[] | undefined>;
  /** How many items go in one Chunk, by tag. */
  chunkSize?: (tag: string) => number;
  /** Whether the stream ends with a Success Exit once its items are sent, by tag. */
  endsAfterItems?: (tag: string) => boolean;
  /** Answers a request for these tags with a Defect frame, which carries no request id. */
  defectFor?: (tag: string) => boolean;
  /** How long each stream waits before its first chunk, by tag. */
  delayMs?: (tag: string, payload: Record<string, unknown>) => number;
  /** Sends every message inside a JSON array, as Effect RPC may batch them. */
  batch?: boolean;
  /** Methods that answer with one Success Exit carrying this value, as a command does. */
  exits?: Record<string, (payload: Record<string, unknown>) => unknown>;
};

/** One RPC request the fake received on /ws. */
export type FakeRpcRequest = { id: string; tag: string; payload: Record<string, unknown>; headers: unknown };

export type RecordedRequest = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
};

export type FakeSocket = {
  path: string;
  query: URLSearchParams;
  /** Text frames the socket received, in order. Binary frames are kept as bytes. */
  received: Array<string | Uint8Array>;
  send(frame: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  closed: Promise<{ code: number; reason: string }>;
};

export type FakeT3 = {
  /** The connect URL's base, without the token, as the controller reports it. */
  readonly url: string;
  readonly requests: RecordedRequest[];
  readonly sockets: FakeSocket[];
  /** The `use` of each ticket issued, with "bare" for the path without one. */
  readonly ticketUses: string[];
  /** RPC requests received on /ws when `rpc` is set, in order. */
  readonly rpcRequests: FakeRpcRequest[];
  /** RPC frames other than requests that the fake received, as `<_tag> <requestId>`. */
  readonly rpcControl: string[];
  /** Paths of requests the client cancelled before the fake answered. */
  readonly cancelled: string[];
  /** The most subscribeThread streams that were open at once. */
  readonly maxOpenThreadStreams: number;
  /** Resolves when the next socket opens. */
  nextSocket(): Promise<FakeSocket>;
  stop(): void;
};

/** The ticket answer as JSON carries it. T3's HTTP API writes `expiresAt` as an ISO string. */
type TicketWire = Omit<typeof AuthWebSocketTicketResult.Encoded, "expiresAt"> & { expiresAt: string };

type SocketData = {
  socket: FakeSocket;
  closed: (value: { code: number; reason: string }) => void;
  /** Open RPC streams on this socket, by request id. */
  streams: Map<string, FakeStream>;
};

type FakeStream = { tag: string; items: unknown[]; next: number; timer: ReturnType<typeof setTimeout> | null };

const SUBSCRIBE_THREAD = "orchestration.subscribeThread";

export const FAKE_T3_LABEL = "fake-t3-host";

/** T3's own answer to a bad bearer token, as v0.1.10 writes it. */
export const T3_AUTH_INVALID = { _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "invalid_credential", traceId: "fake-trace" };

export function startFakeT3(opts: FakeT3Options): FakeT3 {
  const requests: RecordedRequest[] = [];
  const sockets: FakeSocket[] = [];
  const ticketUses: string[] = [];
  const tickets = new Set<string>();
  const socketWaiters: Array<(socket: FakeSocket) => void> = [];
  let ticketSeq = 0;
  const environmentId = opts.environmentId ?? "env_fake";
  const rpcRequests: FakeRpcRequest[] = [];
  const cancelled: string[] = [];
  const rpcControl: string[] = [];
  let openThreadStreams = 0;
  let maxOpenThreadStreams = 0;

  const sendChunk = (ws: ServerWebSocket<SocketData>, id: string, stream: FakeStream): void => {
    if (stream.next >= stream.items.length) {
      if (opts.rpc?.endsAfterItems?.(stream.tag)) {
        endStream(ws, id);
        ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: null } }));
      }
      return;
    }
    const size = opts.rpc?.chunkSize?.(stream.tag) ?? 1;
    const chunk = { _tag: "Chunk", requestId: id, values: stream.items.slice(stream.next, stream.next + size) };
    ws.send(JSON.stringify(opts.rpc?.batch ? [chunk] : chunk));
    stream.next += size;
  };
  const endStream = (ws: ServerWebSocket<SocketData>, id: string): void => {
    const stream = ws.data.streams.get(id);
    if (stream === undefined) return;
    if (stream.timer !== null) clearTimeout(stream.timer);
    ws.data.streams.delete(id);
    if (stream.tag === SUBSCRIBE_THREAD) openThreadStreams -= 1;
  };
  /** Answers one Effect RPC message from the client. */
  const answerRpc = (ws: ServerWebSocket<SocketData>, message: Record<string, unknown>): void => {
    const rpc = opts.rpc!;
    const id = String(message.id ?? message.requestId ?? "");
    switch (message._tag) {
      case "Request": {
        const tag = String(message.tag);
        const payload = (message.payload ?? {}) as Record<string, unknown>;
        rpcRequests.push({ id, tag, payload, headers: message.headers });
        if (rpc.defectFor?.(tag)) {
          ws.send(JSON.stringify({ _tag: "Defect", defect: "fake defect" }));
          return;
        }
        const exitValue = rpc.exits?.[tag];
        if (exitValue !== undefined) {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: exitValue(payload) } }));
          return;
        }
        const items = rpc.streams[tag]?.(payload, ws.data.socket.query);
        if (items === undefined) {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "FakeNotFound" } }] } }));
          return;
        }
        const stream: FakeStream = { tag, items, next: 0, timer: null };
        ws.data.streams.set(id, stream);
        if (tag === SUBSCRIBE_THREAD) {
          openThreadStreams += 1;
          maxOpenThreadStreams = Math.max(maxOpenThreadStreams, openThreadStreams);
        }
        const delay = rpc.delayMs?.(tag, payload) ?? 0;
        stream.timer = setTimeout(() => {
          stream.timer = null;
          sendChunk(ws, id, stream);
        }, delay);
        return;
      }
      case "Ack": {
        rpcControl.push(`Ack ${id}`);
        const stream = ws.data.streams.get(id);
        if (stream !== undefined) sendChunk(ws, id, stream);
        return;
      }
      case "Interrupt": {
        rpcControl.push(`Interrupt ${id}`);
        if (!ws.data.streams.has(id)) return;
        endStream(ws, id);
        ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt" }] } }));
        return;
      }
      case "Ping":
        ws.send(JSON.stringify({ _tag: "Pong" }));
        return;
      default:
        rpcControl.push(`${String(message._tag)} ${id}`);
    }
  };

  const cookies = (): Array<[string, string]> => [
    ["Set-Cookie", `_modal_connect_token=${opts.connectToken}; Path=/; HttpOnly; Secure`],
    ...(opts.extraCookies ?? []).map((cookie): [string, string] => ["Set-Cookie", cookie]),
  ];
  const json = (status: number, body: unknown): Response => {
    // Packaged T3 lists no origins, so its CORS middleware answers every origin with "*".
    const headers = new Headers([["Content-Type", "application/json"], ["Access-Control-Allow-Origin", "*"], ...cookies()]);
    return new Response(JSON.stringify(body), { status, headers });
  };
  const authorized = (req: Request): boolean => req.headers.get("authorization") === `Bearer ${opts.upstreamToken}`;

  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, self) {
      const url = new URL(req.url);
      if (url.pathname === "/fake/first-chunk" && req.body !== null) {
        // Answers with the body's first chunk without waiting for the rest, to show the body streams.
        const first = await req.body.getReader().read();
        const text = first.value === undefined ? "" : new TextDecoder().decode(first.value);
        return json(200, { first: text });
      }
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      requests.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body });

      if (url.searchParams.get("_modal_connect_token") !== opts.connectToken) {
        return new Response("Unauthorized", { status: 401 });
      }

      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const ticket = url.searchParams.get("wsTicket");
        if (ticket === null || !tickets.delete(ticket)) {
          return json(401, { error: "invalid_ticket" });
        }
        let closed!: SocketData["closed"];
        const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
          closed = resolve;
        });
        const socket: FakeSocket = {
          path: url.pathname,
          query: url.searchParams,
          received: [],
          send: () => {},
          close: () => {},
          closed: closedPromise,
        };
        if (self.upgrade(req, { data: { socket, closed, streams: new Map() } })) {
          return undefined;
        }
        return json(400, { error: "upgrade_failed" });
      }

      if (req.method === "GET" && url.pathname === "/.well-known/t3/environment") {
        const descriptor: typeof ExecutionEnvironmentDescriptor.Encoded = {
          environmentId,
          label: opts.label ?? FAKE_T3_LABEL,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.10",
          orchestrationProtocolVersion: 2,
          capabilities: { repositoryIdentity: true },
        };
        return json(200, descriptor);
      }

      if (!authorized(req)) {
        return json(401, T3_AUTH_INVALID);
      }

      const ticketMatch = /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/.exec(url.pathname);
      if (req.method === "POST" && ticketMatch !== null && ticketMatch[1] !== undefined && opts.ticketUses === false) {
        return json(404, { error: "not_found" });
      }
      if (req.method === "POST" && ticketMatch !== null && opts.ticketText !== undefined) {
        return new Response(opts.ticketText, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (req.method === "POST" && ticketMatch !== null && opts.ticketRefusal !== undefined) {
        return json(opts.ticketRefusal, T3_AUTH_INVALID);
      }
      if (req.method === "POST" && ticketMatch !== null) {
        await opts.ticketGate;
        ticketSeq += 1;
        const ticket = `upstream-ticket-${ticketSeq}`;
        tickets.add(ticket);
        ticketUses.push(ticketMatch[1] ?? "bare");
        const result: TicketWire = {
          ticket,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        return json(200, result);
      }

      if (req.method === "GET" && url.pathname === "/api/orchestration/shell" && opts.shell !== undefined) {
        if (req.headers.get("x-t3-orchestration-protocol") !== "2") {
          return json(400, { _tag: "EnvironmentRequestInvalidError", message: "missing orchestration protocol" });
        }
        if (opts.shellDelayMs !== undefined) {
          const gone = await Promise.race([
            Bun.sleep(opts.shellDelayMs).then(() => false),
            new Promise<boolean>((resolve) => req.signal.addEventListener("abort", () => resolve(true), { once: true })),
          ]);
          if (gone) {
            cancelled.push(url.pathname);
            return new Response(null, { status: 499 });
          }
        }
        if (opts.shellText !== undefined) return new Response(opts.shellText, { status: 200, headers: { "Content-Type": "application/json" } });
        return json(opts.shellStatus ?? 200, opts.shell);
      }

      if (req.method === "GET" && url.pathname === "/api/auth/session") {
        const session: typeof AuthSessionState.Encoded = {
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          scopes: ["orchestration:read", "orchestration:operate"],
          sessionMethod: "bearer-access-token",
        };
        return json(200, session);
      }

      if (url.pathname === "/fake/reply") {
        // Answers the `status` query with `body` as it is, and `type` as its Content-Type when given,
        // for answers T3 itself never gives.
        const type = url.searchParams.get("type");
        return new Response(url.searchParams.get("body"), {
          status: Number(url.searchParams.get("status")),
          ...(type === null ? {} : { headers: { "Content-Type": type } }),
        });
      }
      if (url.pathname === "/fake/slow-body") {
        // Sends its headers and a first chunk at once, then the rest after `ms`.
        const ms = Number(url.searchParams.get("ms"));
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("first,"));
            await Bun.sleep(ms);
            controller.enqueue(new TextEncoder().encode("last"));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      if (url.pathname === "/fake/redirect") {
        // Answers 302 to the `to` query, with `cl` as Content-Location, as a redirect in T3 or Modal might.
        const headers = new Headers([["Location", url.searchParams.get("to") ?? "/"], ...cookies()]);
        const contentLocation = url.searchParams.get("cl");
        if (contentLocation !== null) headers.set("Content-Location", contentLocation);
        return new Response(null, { status: 302, headers });
      }
      const echo = { echo: { method: req.method, path: url.pathname, query: url.search, body } };
      if (url.searchParams.get("fake_gzip") === "1") {
        // T3 compresses large answers, so the proxy must not pass on an encoding fetch already undid.
        const headers = new Headers([["Content-Type", "application/json"], ["Content-Encoding", "gzip"], ...cookies()]);
        return new Response(Bun.gzipSync(JSON.stringify(echo)), { status: 200, headers });
      }
      return json(200, echo);
    },
    websocket: {
      // The proxy sends no keepalive pings upstream, and nor does this fake.
      sendPings: false,
      open(ws: ServerWebSocket<SocketData>) {
        const socket = ws.data.socket;
        socket.send = (frame) => {
          ws.send(frame);
        };
        socket.close = (code, reason) => {
          ws.close(code, reason);
        };
        sockets.push(socket);
        socketWaiters.shift()?.(socket);
      },
      message(ws, message) {
        ws.data.socket.received.push(typeof message === "string" ? message : new Uint8Array(message));
        if (opts.rpc !== undefined && ws.data.socket.path === "/ws" && typeof message === "string") {
          const parsed = JSON.parse(message) as Record<string, unknown> | Array<Record<string, unknown>>;
          for (const one of Array.isArray(parsed) ? parsed : [parsed]) answerRpc(ws, one);
        }
      },
      close(ws, code, reason) {
        for (const id of [...ws.data.streams.keys()]) endStream(ws, id);
        ws.data.closed({ code, reason });
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    sockets,
    ticketUses,
    rpcRequests,
    rpcControl,
    cancelled,
    get maxOpenThreadStreams() {
      return maxOpenThreadStreams;
    },
    nextSocket() {
      return new Promise((resolve) => socketWaiters.push(resolve));
    },
    stop() {
      server.stop(true);
    },
  };
}

export type StalledUpstream = {
  /** The connect URL's base, as for a FakeT3. */
  readonly url: string;
  stop(): void;
};

/**
 * A T3 that issues tickets but stalls its WebSocket, over raw TCP. With `accept`, it completes the
 * upgrade and then never reads, so whatever the proxy sends piles up. Without it, it never answers
 * the upgrade at all.
 */
export function startStalledUpstream(opts: { accept: boolean }): Promise<StalledUpstream> {
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", (buf) => {
      const head = buf.toString("latin1");
      if (!/^GET /.test(head)) {
        const body = JSON.stringify({ ticket: "stalled-ticket", expiresAt: new Date(Date.now() + 60_000).toISOString() });
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
        return;
      }
      if (!opts.accept) return;
      const key = /sec-websocket-key: *(.+)\r\n/i.exec(head)?.[1]?.trim() ?? "";
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.pause();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as import("node:net").AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        stop() {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
}
