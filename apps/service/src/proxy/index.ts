/**
 * The per-machine proxy that T3 Code pairs with (implementation.md §10.2). It listens on
 * 127.0.0.1 at the machine's port, runs its own small auth server, and forwards every other
 * request to the machine's T3 through the connect URL with the upstream token.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type {
  AuthAccessTokenResult,
  AuthGrantScope,
  EnvironmentAuthInvalidError,
  EnvironmentAuthInvalidReason,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import type { Endpoint } from "@t3modal/shared";
import { readBodyText } from "../api/body.ts";
import { buildConnectUrl } from "../daemon/index.ts";
import { MachineAsleepError } from "../machines/index.ts";
import { CorruptEntryError, type ProxyTokens } from "./tokens.ts";

/** Where the proxy reaches a machine's T3 right now. */
export type T3Upstream = {
  /** The T3 connect URL and Modal's connect token for it. */
  endpoint: Endpoint;
  /** The upstream T3 token from provisioning. */
  upstreamToken: string;
  /** Asks the controller for a new connect token, after Modal refused this one. */
  refresh(): Promise<void>;
};

/**
 * The proxy's view of machine state. It throws MachineAsleepError for a machine with no running
 * sandbox. #28 changes this one call to wake the machine instead.
 */
export type ProxyMachines = {
  t3Upstream(machineId: string): Promise<T3Upstream>;
};

export type MachineProxyOptions = {
  machine: { id: string; name: string; port: number };
  machines: ProxyMachines;
  tokens: ProxyTokens;
  log?: (line: string) => void;
  clock?: () => number;
};

export type MachineProxy = {
  readonly port: number;
  /** Tickets issued and not yet expired or spent. */
  readonly openTickets: number;
  stop(): void;
};

/** Origins T3 Code's desktop app sends. A request with no Origin comes from a program, not a page. */
const ALLOWED_ORIGINS = new Set(["t3code://app", "t3code-dev://app"]);

const DESCRIPTOR_PATH = "/.well-known/t3/environment";

/** Proxy tokens never expire on their own, so the exchange reports 10 years (§10.2). */
const PROXY_TOKEN_EXPIRES_IN_SECS = 10 * 365 * 24 * 60 * 60;

/** T3's standard client scopes at v0.1.10 (`AuthStandardClientScopes`). The upstream token decides what really works. */
const PROXY_TOKEN_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
] as const satisfies readonly AuthGrantScope[];

/** How long a WebSocket ticket the proxy issues stays valid. It works once. */
export const PROXY_TICKET_TTL_MS = 60_000;

/** A ticket from the bare path works for either use, as T3's own bare-path tickets do. */
type TicketUse = "rpc" | "media" | "any";

const TICKET_PATH = /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/;

/** The OAuth token-exchange form T3 Code sends to pair (T3's `AuthTokenExchangeRequest`). */
const EXCHANGE_FIELDS = {
  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
  subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
  requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
} as const;

export function startMachineProxy(opts: MachineProxyOptions): MachineProxy {
  const log = opts.log ?? (() => {});
  const clock = opts.clock ?? (() => Date.now());
  /** Tickets issued to T3 Code for opening a socket to this proxy. In memory only. The WebSocket route spends them. */
  const tickets = new Map<string, { use: TicketUse; expiresAt: number }>();

  /** null when the request carries one of the machine's proxy tokens, else T3's own 401 answer. */
  const refuseUnpaired = async (req: Request): Promise<Response | null> => {
    const header = req.headers.get("authorization") ?? "";
    const match = /^Bearer (.+)$/i.exec(header);
    if (match === null) {
      return authInvalid("missing_credential");
    }
    return (await opts.tokens.verify(opts.machine.id, match[1]!)) ? null : authInvalid("invalid_credential");
  };

  const issueTicket = (use: TicketUse): Response => {
    const now = clock();
    // Tickets T3 Code never spent would otherwise stay in memory for the proxy's whole life.
    for (const [old, entry] of tickets) {
      if (now > entry.expiresAt) tickets.delete(old);
    }
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = now + PROXY_TICKET_TTL_MS;
    tickets.set(ticket, { use, expiresAt });
    return jsonResponse(200, { ticket, expiresAt: new Date(expiresAt).toISOString() });
  };

  /** Pairs a T3 Code install: spends a pairing code and answers a new proxy token. */
  const exchangeToken = async (req: Request): Promise<Response> => {
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await readBodyText(req));
    } catch {
      return jsonResponse(400, { error: "invalid_request", message: "the token exchange body is unreadable" });
    }
    const code = form.get("subject_token")?.trim() ?? "";
    const wrongField = Object.entries(EXCHANGE_FIELDS).find(([field, value]) => form.get(field) !== value);
    if (wrongField !== undefined || code === "") {
      const field = wrongField?.[0] ?? "subject_token";
      return jsonResponse(400, { error: "invalid_request", message: `${field} is missing or not supported` });
    }
    const token = await opts.tokens.redeem(opts.machine.id, code);
    if (token === null) {
      // The code itself never reaches the log.
      log(`pairing with ${opts.machine.name} failed: the pairing link is unknown, used or older than 15 minutes`);
      return authInvalid("invalid_credential");
    }
    log(`paired a T3 Code install with ${opts.machine.name}`);
    const result: typeof AuthAccessTokenResult.Encoded = {
      access_token: token,
      issued_token_type: EXCHANGE_FIELDS.requested_token_type,
      token_type: "Bearer",
      expires_in: PROXY_TOKEN_EXPIRES_IN_SECS,
      scope: PROXY_TOKEN_SCOPES.join(" "),
    };
    return jsonResponse(200, result);
  };

  /** Sends the request on to the machine's T3 with the upstream token and Modal's connect token. */
  const forward = async (req: Request): Promise<Response> => {
    const upstream = await opts.machines.t3Upstream(opts.machine.id);
    const url = new URL(req.url);
    const headers = new Headers();
    for (const [name, value] of req.headers) {
      if (!DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) {
        headers.append(name, value);
      }
    }
    headers.set("Authorization", `Bearer ${upstream.upstreamToken}`);
    const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, redirect: "manual" };
    if (req.body !== null && req.method !== "GET" && req.method !== "HEAD") {
      // The body streams through, so a large upload never sits whole in the service's memory.
      init.body = req.body;
      init.duplex = "half";
    }
    let res: Response;
    try {
      // The query goes on as T3 Code sent it. A proxy ticket in it is useless to T3, T3 Code never
      // puts the proxy token in a query, and buildConnectUrl overwrites any _modal_connect_token.
      res = await fetch(buildConnectUrl(upstream.endpoint, `${url.pathname}${url.search}`), init);
    } catch {
      // A fixed message, since the error's text can hold the connect URL and its token.
      log(`no answer from ${opts.machine.name} for ${req.method} ${url.pathname}`);
      return jsonResponse(502, {
        error: "upstream_unreachable",
        message: `${opts.machine.name} didn't answer. Try again in a moment.`,
      });
    }
    if (res.status === 401) {
      // T3 answers a bad bearer token with its own JSON error. Any other 401 is Modal refusing the
      // connect token, which T3 Code can't fix, so the proxy asks for a new one. #28 adds the retry.
      const text = await res.text();
      if (isT3AuthError(text)) {
        return passBack(new Response(text, { status: res.status, headers: res.headers }), new URL(upstream.endpoint.url).origin);
      }
      log(`Modal refused the connection to ${opts.machine.name} for ${req.method} ${url.pathname}`);
      try {
        await upstream.refresh();
      } catch (err) {
        log(`fetching a new connect token for ${opts.machine.name} failed: ${errorName(err)}`);
      }
      return jsonResponse(502, {
        error: "upstream_unavailable",
        message: `Modal refused the connection to ${opts.machine.name}. Try again in a moment.`,
      });
    }
    return passBack(res, new URL(upstream.endpoint.url).origin);
  };

  /** T3 Code shows the descriptor's label as the environment's name, so it becomes the machine's name. */
  const describe = async (res: Response): Promise<Response> => {
    if (!res.ok) {
      return res;
    }
    const descriptor = (await res.json()) as typeof ExecutionEnvironmentDescriptor.Encoded;
    return jsonResponse(res.status, { ...descriptor, label: opts.machine.name });
  };

  /** Answers one request, checking in order: Origin, Host, then the open routes, then a proxy token. */
  const handle = async (req: Request, port: number | undefined): Promise<Response> => {
    const origin = req.headers.get("origin");
    if (origin !== null && !ALLOWED_ORIGINS.has(origin)) {
      return jsonResponse(403, { error: "forbidden_origin" });
    }
    // A page that rebinds its own DNS name to 127.0.0.1 still sends its name as the Host.
    const host = req.headers.get("host");
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      return jsonResponse(403, { error: "forbidden_host" });
    }
    if (req.method === "OPTIONS") {
      // A preflight carries no token, and T3 answers every one the same way, so it never goes upstream.
      return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
    }
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === DESCRIPTOR_PATH) {
      return describe(await forward(req));
    }
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      return exchangeToken(req);
    }
    const refused = await refuseUnpaired(req);
    if (refused !== null) {
      return refused;
    }
    const ticketMatch = TICKET_PATH.exec(url.pathname);
    if (req.method === "POST" && ticketMatch !== null) {
      // A sleeping machine gets no ticket, so T3 Code never opens a socket to it.
      await opts.machines.t3Upstream(opts.machine.id);
      return issueTicket((ticketMatch[1] as TicketUse | undefined) ?? "any");
    }
    return forward(req);
  };

  /** The answer to a request that threw. No answer or log line repeats an error's own text. */
  const answerFailure = (err: unknown): Response => {
    const name = opts.machine.name;
    if (err instanceof MachineAsleepError) {
      return jsonResponse(503, { error: "machine_asleep", message: err.message });
    }
    if (err instanceof CorruptEntryError) {
      log(`the Keychain entry with ${name}'s pairings is corrupt`);
      return jsonResponse(500, {
        error: "proxy_tokens_corrupt",
        message: `The saved pairings for ${name} are corrupt. Run "t3modal pair ${name} --revoke", then pair again.`,
      });
    }
    log(`the proxy for ${name} failed with ${errorName(err)}`);
    return jsonResponse(500, { error: "internal_error", message: `The t3modal proxy for ${name} failed. See the service log.` });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.machine.port,
    async fetch(req, self): Promise<Response> {
      let res: Response;
      try {
        res = await handle(req, self.port);
      } catch (err) {
        res = answerFailure(err);
      }
      return withCors(res, req.headers.get("origin"));
    },
  });

  return {
    port: server.port ?? opts.machine.port,
    get openTickets(): number {
      return tickets.size;
    },
    stop(): void {
      server.stop(true);
    },
  };
}

/**
 * Request headers the proxy never sends on. T3 Code's own credentials and cookies stay here, the
 * connect URL sets its own Host, and fetch sets the framing and encoding headers itself.
 */
const DROPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "origin",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

/**
 * Answer headers the proxy never passes back. fetch has already decoded the body, so its
 * encoding and length no longer apply. Set-Cookie is filtered on its own.
 */
const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

/** Modal's cookie, set on answers to requests that carry its token in the query. T3 Code must never hold it. */
const MODAL_COOKIE = /^\s*_modal_connect_token=/i;

/** An error's kind for the log. Its message can hold a URL or a token, so it never goes there. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/** T3's preflight answer at v0.1.10, from apps/server/src/httpCors.ts and http.ts. */
const PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization,b3,traceparent,content-type,dpop,x-t3-orchestration-protocol",
  "Access-Control-Max-Age": "600",
};

/**
 * The answer with CORS headers for T3 Code's origin. T3's own `*` is replaced, so the renderer sees
 * one allowed origin. A request without an Origin, or a refused one, gets none.
 */
function withCors(res: Response, origin: string | null): Response {
  if (origin === null || !ALLOWED_ORIGINS.has(origin)) {
    return res;
  }
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Whether a 401's body is T3's own auth error, as opposed to Modal's refusal. */
function isT3AuthError(text: string): boolean {
  try {
    const body = JSON.parse(text) as unknown;
    return typeof body === "object" && body !== null && (body as { _tag?: unknown })._tag === "EnvironmentAuthInvalidError";
  } catch {
    return false;
  }
}

/** Answer headers that can hold a URL, so they can carry the connect URL and its token. */
const URL_RESPONSE_HEADERS = new Set(["location", "content-location"]);

/**
 * A URL from an answer header, without Modal's token. A URL on the machine's own origin becomes
 * relative, so T3 Code follows it to the proxy. Any other URL keeps its host and loses only the token.
 */
export function withoutConnectToken(value: string, upstreamOrigin: string): string {
  let url: URL;
  try {
    url = new URL(value, upstreamOrigin);
  } catch {
    return value;
  }
  const hadToken = url.searchParams.has("_modal_connect_token");
  url.searchParams.delete("_modal_connect_token");
  if (url.origin === upstreamOrigin) {
    return `${url.pathname}${url.search}${url.hash}`;
  }
  return hadToken ? url.toString() : value;
}

/** T3's answer as T3 Code should see it, without Modal's cookie or token. */
function passBack(res: Response, upstreamOrigin: string): Response {
  const headers = new Headers();
  for (const [name, value] of res.headers) {
    const lower = name.toLowerCase();
    if (URL_RESPONSE_HEADERS.has(lower)) {
      headers.append(name, withoutConnectToken(value, upstreamOrigin));
    } else if (!DROPPED_RESPONSE_HEADERS.has(lower)) {
      headers.append(name, value);
    }
  }
  for (const cookie of res.headers.getSetCookie()) {
    if (!MODAL_COOKIE.test(cookie)) {
      headers.append("Set-Cookie", cookie);
    }
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** T3's own answer to a missing or wrong bearer token, so T3 Code treats it as T3 would. */
function authInvalid(reason: EnvironmentAuthInvalidReason): Response {
  const body: typeof EnvironmentAuthInvalidError.Encoded = {
    _tag: "EnvironmentAuthInvalidError",
    code: "auth_invalid",
    reason,
    traceId: randomUUID(),
  };
  return jsonResponse(401, body);
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
