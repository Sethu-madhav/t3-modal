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
    const match = /^Bearer (.+)$/.exec(header);
    if (match === null) {
      return authInvalid("missing_credential");
    }
    return (await opts.tokens.verify(opts.machine.id, match[1]!)) ? null : authInvalid("invalid_credential");
  };

  const issueTicket = (use: TicketUse): Response => {
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = clock() + PROXY_TICKET_TTL_MS;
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
    const init: RequestInit = { method: req.method, headers, redirect: "manual" };
    if (req.method !== "GET" && req.method !== "HEAD") {
      init.body = await req.arrayBuffer();
    }
    let res: Response;
    try {
      res = await fetch(buildConnectUrl(upstream.endpoint, `${url.pathname}${url.search}`), init);
    } catch {
      // A fixed message, since the error's text can hold the connect URL and its token.
      log(`no answer from ${opts.machine.name} for ${req.method} ${url.pathname}`);
      return jsonResponse(502, {
        error: "upstream_unreachable",
        message: `${opts.machine.name} didn't answer. Try again in a moment.`,
      });
    }
    return passBack(res);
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
    // Only the error's kind is logged. Its message can hold a URL or a token.
    log(`the proxy for ${name} failed with ${err instanceof Error ? err.name : typeof err}`);
    return jsonResponse(500, { error: "internal_error", message: `The t3modal proxy for ${name} failed. See the service log.` });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.machine.port,
    async fetch(req, self): Promise<Response> {
      try {
        return await handle(req, self.port);
      } catch (err) {
        return answerFailure(err);
      }
    },
  });

  return {
    port: server.port ?? opts.machine.port,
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

/** T3's answer as T3 Code should see it, without Modal's cookie. */
function passBack(res: Response): Response {
  const headers = new Headers();
  for (const [name, value] of res.headers) {
    if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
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
