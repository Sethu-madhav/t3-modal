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
};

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
  /** Resolves when the next socket opens. */
  nextSocket(): Promise<FakeSocket>;
  stop(): void;
};

/** The ticket answer as JSON carries it. T3's HTTP API writes `expiresAt` as an ISO string. */
type TicketWire = Omit<typeof AuthWebSocketTicketResult.Encoded, "expiresAt"> & { expiresAt: string };

type SocketData = { socket: FakeSocket; closed: (value: { code: number; reason: string }) => void };

export const FAKE_T3_LABEL = "fake-t3-host";

export function startFakeT3(opts: FakeT3Options): FakeT3 {
  const requests: RecordedRequest[] = [];
  const sockets: FakeSocket[] = [];
  const ticketUses: string[] = [];
  const tickets = new Set<string>();
  const socketWaiters: Array<(socket: FakeSocket) => void> = [];
  let ticketSeq = 0;
  const environmentId = opts.environmentId ?? "env_fake";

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
        if (self.upgrade(req, { data: { socket, closed } })) {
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
        // T3's own answer to a bad bearer token, as v0.1.10 writes it.
        return json(401, {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId: "fake-trace",
        });
      }

      const ticketMatch = /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/.exec(url.pathname);
      if (req.method === "POST" && ticketMatch !== null && ticketMatch[1] !== undefined && opts.ticketUses === false) {
        return json(404, { error: "not_found" });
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
      },
      close(ws, code, reason) {
        ws.data.closed({ code, reason });
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    sockets,
    ticketUses,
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
