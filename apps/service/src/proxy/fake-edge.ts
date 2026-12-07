/**
 * A fake Modal edge in front of a fake T3, for the proxy's tests of Modal's answers (implementation.md §9.4).
 * Each edge stands for one sandbox's connect URL. It holds the connect tokens Modal would accept, and
 * can answer as Modal does when a token is refused, when the sandbox has ended, or when nothing
 * answers. Every other request and socket goes on to the fake T3 with the T3's own connect token.
 * A new sandbox after a wake is a second edge in front of the same T3.
 * Not a test file, so bun test doesn't run it.
 */
import type { ServerWebSocket } from "bun";
import type { FakeT3 } from "./fake-t3.ts";

/** What the edge does with the next request, instead of passing it to T3. */
export type EdgeAnswer =
  /** Modal refuses the connect token, with a body that isn't T3's. */
  | "modal401"
  /** Modal's answer once the sandbox has ended. */
  | "modal404"
  /** No headers ever come back. */
  | "stall"
  /** A Modal error that is neither a refusal nor an ended sandbox. */
  | "modal502"
  /** Modal's 401, 100 ms late. */
  | "slow401"
  /** Passes to T3, but reads the whole request body first and then waits 300 ms, as a slow upload does. */
  | "slowRead"
  /** Handled as without a script, so a later answer can target a later request. */
  | "pass";

export type FakeEdge = {
  /** The connect URL's base, without the token. */
  readonly url: string;
  /** Makes a new connect token this edge accepts. */
  issueToken(): string;
  /** Stops accepting one connect token, as when Modal no longer trusts it. */
  expire(token: string): void;
  /** Answers every later request and socket open as an ended sandbox does. */
  end(): void;
  /** Answers the next requests or socket opens in order, each with one of these. */
  script(...answers: EdgeAnswer[]): void;
  /** Requests and socket opens that reached the edge, with the path of each. */
  readonly seen: string[];
  /** How many requests and socket opens the edge passed to T3. */
  readonly passed: number;
  /** Drops every open socket between the edge and T3, as Modal does when a sandbox ends. */
  dropSockets(): void;
  stop(): void;
};

type EdgeSocketData = {
  /** The edge's socket to the fake T3. */
  upstream: WebSocket;
  /** Frames from the proxy that arrived before the socket to T3 opened. */
  pending: Array<string | Uint8Array>;
};

/** Modal's 404 body for a connect URL whose sandbox has ended, as Phase 0 saw it. */
const SANDBOX_NOT_FOUND = "Sandbox not found";

export function startFakeEdge(opts: { t3: FakeT3; t3ConnectToken: string }): FakeEdge {
  const tokens = new Set<string>();
  const answers: EdgeAnswer[] = [];
  const seen: string[] = [];
  const sockets = new Set<ServerWebSocket<EdgeSocketData>>();
  let tokenSeq = 0;
  let ended = false;
  let passed = 0;

  /** The answer Modal gives instead of T3's, or null when the request goes on to T3. */
  const modalAnswer = async (url: URL, scripted: EdgeAnswer | undefined): Promise<Response | null> => {
    // A scripted stall wins even after the end, as a connect URL can give no answer before its 404s start.
    if (scripted === "stall") {
      return new Promise<Response>(() => {});
    }
    if (ended || scripted === "modal404") {
      return new Response(SANDBOX_NOT_FOUND, { status: 404, headers: { "Content-Type": "text/plain" } });
    }
    if (scripted === "modal502") {
      return new Response("Bad Gateway", { status: 502, headers: { "Content-Type": "text/plain" } });
    }
    if (scripted === "slow401") {
      await Bun.sleep(100);
      return new Response("Unauthorized", { status: 401, headers: { "Content-Type": "text/plain" } });
    }
    if (scripted === "modal401" || !tokens.has(url.searchParams.get("_modal_connect_token") ?? "")) {
      return new Response("Unauthorized", { status: 401, headers: { "Content-Type": "text/plain" } });
    }
    return null;
  };

  /** The URL on the fake T3 for a request to the edge, with the T3's own connect token. */
  const toT3 = (url: URL, protocol: "http:" | "ws:"): string => {
    const target = new URL(`${url.pathname}${url.search}`, opts.t3.url);
    target.searchParams.set("_modal_connect_token", opts.t3ConnectToken);
    target.protocol = protocol;
    return target.toString();
  };

  const server = Bun.serve<EdgeSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, self) {
      const url = new URL(req.url);
      seen.push(url.pathname);
      const scripted = answers.shift();
      const refused = await modalAnswer(url, scripted);
      if (refused !== null) {
        return refused;
      }
      passed += 1;
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const upstream = new WebSocket(toT3(url, "ws:"));
        upstream.binaryType = "arraybuffer";
        if (self.upgrade(req, { data: { upstream, pending: [] } })) {
          return undefined;
        }
        upstream.close();
        return new Response("upgrade failed", { status: 400 });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, redirect: "manual" };
      if (scripted === "slowRead") {
        init.body = await req.arrayBuffer();
        await Bun.sleep(300);
      } else if (req.body !== null && req.method !== "GET" && req.method !== "HEAD") {
        init.body = req.body;
        init.duplex = "half";
      }
      const res = await fetch(toT3(url, "http:"), init);
      // fetch already decoded the body, so its encoding and length no longer apply.
      const out = new Headers(res.headers);
      out.delete("content-encoding");
      out.delete("content-length");
      return new Response(res.body, { status: res.status, headers: out });
    },
    websocket: {
      sendPings: false,
      open(ws) {
        sockets.add(ws);
        const { upstream } = ws.data;
        upstream.addEventListener("open", () => {
          for (const frame of ws.data.pending.splice(0)) upstream.send(frame);
        });
        upstream.addEventListener("message", (event) => {
          ws.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
        });
        upstream.addEventListener("close", (event) => {
          ws.close(event.code === 1005 ? 1000 : event.code, event.reason);
        });
      },
      message(ws, message) {
        const frame = typeof message === "string" ? message : new Uint8Array(message);
        if (ws.data.upstream.readyState === WebSocket.OPEN) {
          ws.data.upstream.send(frame);
        } else {
          ws.data.pending.push(frame);
        }
      },
      close(ws) {
        sockets.delete(ws);
        ws.data.upstream.close(1000);
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    issueToken() {
      tokenSeq += 1;
      const token = `edge-${server.port}-connect-token-${tokenSeq}`;
      tokens.add(token);
      return token;
    },
    expire(token) {
      tokens.delete(token);
    },
    end() {
      ended = true;
    },
    script(...more) {
      answers.push(...more);
    },
    seen,
    get passed() {
      return passed;
    },
    dropSockets() {
      // 1006 can't be sent, so a drop shows as 1011 from the edge.
      for (const ws of [...sockets]) ws.close(1011, "sandbox ended");
    },
    stop() {
      server.stop(true);
    },
  };
}
