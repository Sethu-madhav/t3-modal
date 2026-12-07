/**
 * The per-machine proxy that T3 Code pairs with (implementation.md §10.2). It listens on
 * 127.0.0.1 at the machine's port, runs its own small auth server, and forwards every other
 * request to the machine's T3 through the connect URL with the upstream token.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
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
import { wakeTooSlowMessage } from "../messages.ts";
import { MachineAsleepError, MachineStartingError } from "../machines/index.ts";
import type { Capture, CaptureFreshness } from "./capture-store.ts";
import { headSequence } from "./replay.ts";
import { startReplaySocket, type ReplayHold, type ReplaySocket, type UpstreamLink } from "./replay-socket.ts";
import { CorruptEntryError, type ProxyTokens } from "./tokens.ts";
import { startWakeCoordinator, type WakeCoordinator, type WakeOutcome } from "./wake.ts";

/** Where the proxy reaches a machine's T3 right now. */
export type T3Upstream = {
  /** The T3 connect URL and Modal's connect token for it. */
  endpoint: Endpoint;
  /** The upstream T3 token from provisioning. */
  upstreamToken: string;
  /** Asks the controller for a new connect token, after Modal refused this one, and answers the new upstream. */
  refresh(): Promise<T3Upstream>;
  /** Asks the controller for the machine's state, after Modal answered 404 or nothing at this endpoint. */
  check(): Promise<UpstreamCheck>;
};

/** What the controller says about a machine whose endpoint Modal answered 404 or nothing for (§9.4). */
export type UpstreamCheck =
  /** Running at the URL the proxy already used, so Modal's answer stands. */
  | { state: "same" }
  /** Running at new URLs, for example after a wake from elsewhere. */
  | { state: "moved"; upstream: T3Upstream }
  | { state: "starting" }
  /** Stopping or stopped. The runtime has forgotten its URLs. */
  | { state: "asleep" };

/** Whether the machine's capture answers for it now, and the committed capture's sequence. */
export type CaptureState = { freshness: CaptureFreshness; sequence: number | null };

/**
 * The proxy's view of machine state. It throws MachineAsleepError for a machine with no running
 * sandbox, and MachineStartingError for one the controller last said is starting.
 */
export type ProxyMachines = {
  t3Upstream(machineId: string): Promise<T3Upstream>;
  /** The capture's freshness, from the controller's last answer. Without it, the proxy never answers from a capture. */
  captureState?(machineId: string): CaptureState;
  /**
   * Calls the listener each time a machine's connect URLs appear (`awake` true) or go. Answers a
   * function that stops the calls.
   */
  onAwakeChange?(listener: (machineId: string, awake: boolean) => void): () => void;
  /**
   * Wakes the machine, never forced, joining a wake that runs. With `activity` false it skips the
   * daemon's `POST /activity`, which the proxy calls itself for a call. Without it, the proxy wakes nothing.
   */
  wake?(machineId: string, opts: { activity: false }): Promise<unknown>;
  /** The daemon's `POST /activity`, after a wake for a call. */
  activity?(machineId: string): Promise<unknown>;
  /** Sleeps the machine if nobody used it since the refresh wake started and no agent runs (decision 10 on #30). */
  refreshSleep?(machineId: string, wake: { startedAt: number; endedAt: number }): Promise<unknown>;
};

/** Reads a machine's committed capture from disk, or null when it has none whole. */
export type ProxyCaptures = {
  read(machineId: string): Capture | null;
};

export type MachineProxyOptions = {
  machine: { id: string; name: string; port: number };
  machines: ProxyMachines;
  tokens: ProxyTokens;
  /** Where the proxy reads the capture it answers a sleeping machine's calls from (§10.4). */
  captures?: ProxyCaptures;
  log?: (line: string) => void;
  clock?: () => number;
  /** How long to wait before trying a request or upstream socket that gave no answer once more. Defaults to 2 s (§9.4). */
  noAnswerRetryMs?: number;
  /** How long a forwarded request may wait for the answer's headers before it counts as no answer. Defaults to 10 s. */
  answerTimeoutMs?: number;
  /** How long the controller check after an upstream socket drops may hold T3 Code's socket open. Defaults to 5 s. */
  dropCheckTimeoutMs?: number;
  /** How long the upstream ticket request, and then the upstream socket's open, may each take. Defaults to 10 s. */
  socketOpenTimeoutMs?: number;
  /** After a wake, how often the proxy asks the woken T3 for its descriptor before switching T3 Code to it. Defaults to 1 s. */
  liveCheckIntervalMs?: number;
  /** After a wake, how long the proxy waits for the woken T3 before switching T3 Code to it anyway. Defaults to 60 s. */
  liveCheckTimeoutMs?: number;
  /** How many bytes may wait to go out on one socket, either way, before it closes with 1012. Defaults to 8 MiB. */
  backpressureBytes?: number;
  /** How long a send may wait for the machine to go upstream. Defaults to 50 s. */
  sendHoldMs?: number;
  /** How long any other call may wait for the machine. Defaults to 90 s. */
  callHoldMs?: number;
  /** How long after a refresh wake ends the refresh sleep runs. Defaults to 30 s. */
  refreshSleepAfterMs?: number;
};

export type MachineProxy = {
  readonly port: number;
  /** Tickets issued and not yet expired or spent. */
  readonly openTickets: number;
  /** Ends every unspent ticket, and closes every socket T3 Code has open on this proxy with 1008. */
  revoke(): void;
  stop(): void;
};

/** Origins T3 Code's desktop app sends. A request with no Origin comes from a program, not a page. */
const ALLOWED_ORIGINS = new Set(["t3code://app", "t3code-dev://app"]);

const DESCRIPTOR_PATH = "/.well-known/t3/environment";

/** T3's HTTP shell, which the capture answers while the machine sleeps. */
const SHELL_PATH = "/api/orchestration/shell";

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

/** T3's RPC socket. Every other socket path is a media socket, such as voice or the device hub. */
const RPC_SOCKET_PATH = "/ws";

/** One socket from T3 Code, and what the proxy knows about it. */
type ClientSocketData = {
  path: string;
  query: URLSearchParams;
  /** The proxy's own socket to the machine's T3, once it opens. */
  upstream: WebSocket | null;
  /** Frames T3 Code sent before the upstream opened, in order. */
  pending: Array<string | Uint8Array>;
  /** The size of pending, in bytes. */
  pendingBytes: number;
  /** Set once T3 Code's socket closes, so a late upstream closes at once. */
  closed: boolean;
  /** The RPC methods T3 Code called on this socket, in first-seen order, for the call log. */
  methods: Set<string>;
  /** Set when the capture answers this socket, because the machine sleeps. */
  replay: ReplaySocket | null;
  /** The environment id of the capture that answers this socket. */
  replayEnvironmentId: string | null;
};

/**
 * The words of T3 v0.1.10's routes, from the paths in its contracts' `environmentHttp.ts`, plus
 * its socket and attachment paths. The call log keeps these and writes every other segment as
 * `:id`, so a word missing here only shows as `:id` and no id ever reaches the log.
 */
const ROUTE_WORDS = new Set(
  (
    ".well-known acceleration api approval approve attachments auth authorize bounded browser-session cancel client " +
    "clients cloud connect connect-devices decision devices diff download environment environment-links environments " +
    "guest health history hooks key keys link link-proof link-state mcp media mint-credential mobile model-unload-timeout " +
    "models mutate oauth oauth-authorization-server oauth-protected-resource observe openrouter orchestration " +
    "pairing-links pairing-token post-process preferences prepare projects pull-requests reachability register " +
    "relay-config remove revoke revoke-others rpc select session shell status t3 t3-connect t3chat-link " +
    "t3chat-link-requests threads token transcribe transcript tunnel unlink v1 v2 voice wake websocket-ticket ws"
  ).split(" "),
);

/** The path with every segment that isn't one of T3's route words written as `:id`. */
export function loggedPath(path: string): string {
  return path
    .split("/")
    .map((segment) => (segment === "" || ROUTE_WORDS.has(segment) ? segment : ":id"))
    .join("/");
}

/** Adds the method of each RPC request in a frame from T3 Code. Pings, acks and other frames add nothing. */
function noteMethods(frame: string, methods: Set<string>): void {
  if (!frame.includes('"Request"')) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return;
  }
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    const { _tag, tag } = (message ?? {}) as { _tag?: unknown; tag?: unknown };
    if (_tag === "Request" && typeof tag === "string") methods.add(tag);
  }
}

/** Query parameters the proxy sets itself on the upstream socket, or leaves off. */
const UPSTREAM_SOCKET_DROPPED_PARAMS = ["wsTicket", "frameParts", "_modal_connect_token"];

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
  const noAnswerRetryMs = opts.noAnswerRetryMs ?? 2_000;
  const answerTimeoutMs = opts.answerTimeoutMs ?? 10_000;
  const dropCheckTimeoutMs = opts.dropCheckTimeoutMs ?? 5_000;
  const liveCheckIntervalMs = opts.liveCheckIntervalMs ?? 1_000;
  const liveCheckTimeoutMs = opts.liveCheckTimeoutMs ?? 60_000;
  const socketOpenTimeoutMs = opts.socketOpenTimeoutMs ?? 10_000;
  const backpressureBytes = opts.backpressureBytes ?? 8 * 1024 * 1024;
  const sendHoldMs = opts.sendHoldMs ?? 50_000;
  const callHoldMs = opts.callHoldMs ?? 90_000;
  const machines = opts.machines;
  const wakeMachine = machines.wake?.bind(machines);
  /** The machine's wake, which every call that needs the machine joins (decisions 1 to 11 on #30). */
  const coordinator: WakeCoordinator | null =
    wakeMachine === undefined
      ? null
      : startWakeCoordinator({
          machineName: opts.machine.name,
          wake: () => wakeMachine(opts.machine.id, { activity: false }),
          activity: async () => machines.activity?.(opts.machine.id),
          refreshSleep: async (wake) => machines.refreshSleep?.(opts.machine.id, wake),
          log,
          clock,
          ...(opts.refreshSleepAfterMs === undefined ? {} : { refreshSleepAfterMs: opts.refreshSleepAfterMs }),
        });
  /** T3 Code's open sockets on this proxy. */
  const clients = new Set<ServerWebSocket<ClientSocketData>>();
  /** Tickets issued to T3 Code for opening a socket to this proxy. In memory only. The WebSocket route spends them. */
  const tickets = new Map<string, { use: TicketUse; expiresAt: number }>();
  /** The last capture read from disk, and the sequence it was read for. A capture is read once per sequence. */
  let loaded: { sequence: number | null; capture: Capture | null } | null = null;

  /**
   * The capture that answers for the sleeping machine, or null when there is none. A stale capture
   * answers too, while a refresh wake runs or after it was refused (decisions 9 and 11 on #30).
   * Freshness comes from the runtime's memory, so only a new sequence reads the disk.
   */
  const servableCapture = (): Capture | null => {
    const state = opts.machines.captureState?.(opts.machine.id);
    // A capture always has a sequence. One the runtime no longer knows is let go.
    if (opts.captures === undefined || state === undefined || state.freshness === "none") {
      loaded = null;
      return null;
    }
    if (loaded?.sequence !== state.sequence) {
      const read = opts.captures.read(opts.machine.id);
      loaded = { sequence: state.sequence, capture: read?.sequence === state.sequence ? read : null };
    }
    return loaded.capture;
  };

  /**
   * The capture's answer to an HTTP request for a sleeping machine: the descriptor with the machine's
   * name, and the shell. Any other request throws the error it came with, or the wake's state.
   */
  const answerFromCaptureOrThrow = (req: Request, err: Error): Response => {
    const capture = servableCapture();
    const url = new URL(req.url);
    if (capture === null || req.method !== "GET") return throwWakeState(err);
    if (url.pathname === DESCRIPTOR_PATH) {
      return jsonResponse(200, { ...capture.parts.descriptor, label: opts.machine.name });
    }
    if (url.pathname === SHELL_PATH) {
      // T3's rule: a client whose rows are at the head keeps them and resumes on the socket.
      const resumeFrom = url.searchParams.get("resumeFrom");
      return resumeFrom !== null && Number(resumeFrom) === headSequence(capture)
        ? jsonResponse(200, { resumable: true })
        : jsonResponse(200, capture.parts.shell);
    }
    return throwWakeState(err);
  };

  /**
   * Throws what a request the capture can't answer gets: machine_starting while the proxy's wake
   * runs, the refusal of the last refresh wake while its 30 minutes last, or else the error itself.
   */
  const throwWakeState = (err: Error): never => {
    if (coordinator?.waking) throw new MachineStartingError(opts.machine.name);
    const refused = coordinator?.refused;
    if (refused != null) throw new WakeRefusedError(refused.code, refused.message);
    throw err;
  };

  /** The first connect to a sleeping machine whose capture isn't fresh starts a refresh wake (decision 9 on #30). */
  const refreshIfStale = (err: unknown): void => {
    if (coordinator === null || !(err instanceof MachineAsleepError)) return;
    if (opts.machines.captureState?.(opts.machine.id).freshness === "fresh") return;
    coordinator.refresh();
  };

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

  /**
   * After Modal refused the connect token, asks for new ones. A failure is logged by its kind only,
   * and answers null. A machine the controller found asleep throws MachineAsleepError.
   */
  const renewConnectToken = async (upstream: T3Upstream, what: string): Promise<T3Upstream | null> => {
    log(`Modal refused the connection to ${opts.machine.name} for ${what}`);
    try {
      return await upstream.refresh();
    } catch (err) {
      if (err instanceof MachineAsleepError) throw err;
      log(`fetching a new connect token for ${opts.machine.name} failed: ${errorName(err)}`);
      return null;
    }
  };

  /**
   * Asks the controller about the machine after Modal answered 404 or nothing (§9.4). Answers the
   * upstream at new URLs, or null when the machine runs at the same ones. Throws MachineStartingError
   * or MachineAsleepError for a machine that isn't running, which answer 503.
   */
  const checkMachine = async (upstream: T3Upstream, what: string): Promise<T3Upstream | null> => {
    let result: UpstreamCheck;
    try {
      result = await upstream.check();
    } catch (err) {
      log(`checking on ${opts.machine.name} for ${what} failed: ${errorName(err)}`);
      throw new CheckFailedError(opts.machine.name);
    }
    switch (result.state) {
      case "same":
        return null;
      case "moved":
        log(`${opts.machine.name} moved to a new sandbox, so ${what} goes there`);
        return result.upstream;
      case "starting":
        throw new MachineStartingError(opts.machine.name);
      case "asleep":
        throw new MachineAsleepError(opts.machine.name);
    }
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
    let upstream = await opts.machines.t3Upstream(opts.machine.id);
    const url = new URL(req.url);
    const what = `${req.method} ${url.pathname}`;
    const headers = new Headers();
    for (const [name, value] of req.headers) {
      if (!DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) {
        headers.append(name, value);
      }
    }
    const body = req.method === "GET" || req.method === "HEAD" ? null : await retryableBody(req);
    const replayable = !(body instanceof ReadableStream);
    /** One try at the machine. null means no answer. */
    const send = async (to: T3Upstream): Promise<Response | null> => {
      headers.set("Authorization", `Bearer ${to.upstreamToken}`);
      const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, redirect: "manual" };
      if (body instanceof Uint8Array) {
        init.body = body;
      } else if (body !== null) {
        // A large body streams through, so it never sits whole in the service's memory.
        init.body = body;
        init.duplex = "half";
      }
      // Headers that don't come in time count as no answer. A body that streams after them has no deadline.
      // A streamed upload gets no deadline either, since sending it can take longer than 10 s and T3 may take it.
      const abort = new AbortController();
      const timer = replayable ? setTimeout(() => abort.abort(), answerTimeoutMs) : undefined;
      init.signal = abort.signal;
      try {
        // The query goes on as T3 Code sent it. A proxy ticket in it is useless to T3, T3 Code never
        // puts the proxy token in a query, and buildConnectUrl overwrites any _modal_connect_token.
        return await fetch(buildConnectUrl(to.endpoint, `${url.pathname}${url.search}`), init);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    };
    let refreshed = false;
    let retriedNoAnswer = false;
    let checked = false;
    for (;;) {
      const res = await send(upstream);
      if (res === null && !retriedNoAnswer && SAFE_METHODS.has(req.method)) {
        // Phase 0 saw a connect URL give no answer once. Only a request that can't have changed anything goes again.
        retriedNoAnswer = true;
        await Bun.sleep(noAnswerRetryMs);
        continue;
      }
      if (res === null) {
        // A fixed message, since the error's text can hold the connect URL and its token.
        log(`no answer from ${opts.machine.name} for ${what}`);
        // The sandbox may have ended. Only new URLs make sending again safe, since the old sandbox is gone.
        const moved = checked ? null : await checkMachine(upstream, what);
        checked = true;
        if (moved !== null && replayable) {
          upstream = moved;
          continue;
        }
        return jsonResponse(502, {
          error: "upstream_unreachable",
          message: `${opts.machine.name} didn't answer. Try again in a moment.`,
        });
      }
      if (res.status === 401) {
        // T3 answers a bad bearer token with its own JSON error. Any other 401 is Modal refusing the
        // connect token, which T3 Code can't fix, so the proxy asks for a new one and tries once more.
        const text = await res.text();
        if (isT3AuthError(text)) {
          return passBack(new Response(text, { status: res.status, headers: res.headers }), new URL(upstream.endpoint.url).origin);
        }
        // A streamed body is spent, so the new token serves only the next request.
        const renewed = refreshed ? null : await renewConnectToken(upstream, what);
        if (renewed === null || !replayable) {
          return jsonResponse(502, {
            error: "upstream_unavailable",
            message: `Modal refused the connection to ${opts.machine.name}. Try again in a moment.`,
          });
        }
        refreshed = true;
        upstream = renewed;
        continue;
      }
      if (res.status === 404) {
        // T3's own 404s are JSON. Any other is Modal's, which usually means the sandbox has ended.
        const text = await res.text();
        const answer = passBack(new Response(text, { status: res.status, headers: res.headers }), new URL(upstream.endpoint.url).origin);
        // A HEAD answer has no body, so T3's own 404 shows only in its JSON Content-Type.
        const fromT3 = req.method === "HEAD" ? isJsonType(res.headers.get("content-type")) : isJsonObject(text);
        if (fromT3 || checked) {
          return answer;
        }
        checked = true;
        const moved = await checkMachine(upstream, what);
        if (moved === null) {
          return answer;
        }
        if (!replayable) {
          return jsonResponse(502, {
            error: "upstream_unreachable",
            message: `${opts.machine.name} moved to a new sandbox. Try again in a moment.`,
          });
        }
        upstream = moved;
        continue;
      }
      return passBack(res, new URL(upstream.endpoint.url).origin);
    }
  };

  /** T3 Code shows the descriptor's label as the environment's name, so it becomes the machine's name. */
  const describe = async (res: Response): Promise<Response> => {
    if (!res.ok) {
      return res;
    }
    const descriptor = (await res.json()) as typeof ExecutionEnvironmentDescriptor.Encoded;
    return jsonResponse(res.status, { ...descriptor, label: opts.machine.name });
  };

  /** Spends a proxy ticket for a socket on this path. A ticket works once, and only for its use. */
  const spendTicket = (ticket: string | null, path: string): boolean => {
    const entry = ticket === null ? undefined : tickets.get(ticket);
    if (entry === undefined) {
      return false;
    }
    tickets.delete(ticket!);
    const use = path === RPC_SOCKET_PATH ? "rpc" : "media";
    return clock() <= entry.expiresAt && (entry.use === "any" || entry.use === use);
  };

  /** A ticket for the machine's own T3, through the connect URL. A T3 older than ticket uses gets the bare path. */
  const upstreamTicket = async (upstream: T3Upstream, use: "rpc" | "media"): Promise<string> => {
    // A request past its deadline aborts, and counts as no answer.
    const ask = async (path: string): Promise<{ res: Response; text: string }> => {
      const res = await fetch(buildConnectUrl(upstream.endpoint, path), {
        method: "POST",
        headers: { Authorization: `Bearer ${upstream.upstreamToken}` },
        signal: AbortSignal.timeout(socketOpenTimeoutMs),
      });
      return { res, text: await res.text() };
    };
    let answer: { res: Response; text: string };
    try {
      answer = await ask(`/api/auth/websocket-ticket/${use}`);
      // T3's own JSON 404 means a T3 without ticket uses. Modal's 404 means the sandbox has ended.
      if (answer.res.status === 404 && isJsonObject(answer.text)) {
        answer = await ask("/api/auth/websocket-ticket");
      }
    } catch {
      throw new NoAnswerError("no answer to the upstream ticket request");
    }
    const { res, text } = answer;
    if (res.status === 401 && !isT3AuthError(text)) {
      throw new ModalRefusedError("Modal refused the connect token");
    }
    if (res.status === 404 && !isJsonObject(text)) {
      throw new ModalGoneError("Modal answered 404 to the ticket request");
    }
    if (!res.ok) {
      throw new UpstreamSocketError(`T3 refused a ticket with ${res.status}`);
    }
    return (JSON.parse(text) as { ticket: string }).ticket;
  };

  /** Opens the proxy's own socket to the machine's T3 for one socket from T3 Code. */
  const openUpstream = async (client: ServerWebSocket<ClientSocketData>, upstream: T3Upstream): Promise<WebSocket> => {
    const { path, query } = client.data;
    const ticket = await upstreamTicket(upstream, path === RPC_SOCKET_PATH ? "rpc" : "media");
    const params = new URLSearchParams(query);
    for (const name of UPSTREAM_SOCKET_DROPPED_PARAMS) params.delete(name);
    // Without frameParts, T3 sends each frame whole, so the proxy can read it.
    params.set("wsTicket", ticket);
    const url = new URL(buildConnectUrl(upstream.endpoint, `${path}?${params}`));
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url.toString());
    socket.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
      /**
       * The status of a refused upgrade, from Bun's error text. The text also holds the URL, so nothing
       * else leaves it. Checked against Bun 1.4.5, which writes "Expected 101 status code: <n>". If a
       * later Bun rewords it, the fake-edge tests of a refused open in modal-answers.test.ts fail.
       */
      let refusedWith: number | null = null;
      const timer = setTimeout(() => {
        socket.close();
        reject(new NoAnswerError("the upstream socket didn't open in time"));
      }, socketOpenTimeoutMs);
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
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
          clearTimeout(timer);
          // Bun shows no body for a refused upgrade, so a 401 can't be told apart from T3's. T3 just
          // issued the ticket, so the 401 is taken as Modal's (§10.3).
          if (refusedWith === 401) {
            reject(new ModalRefusedError("Modal refused the upstream socket"));
          } else if (refusedWith === 404) {
            reject(new ModalGoneError("Modal answered 404 to the upstream socket"));
          } else if (refusedWith !== null) {
            reject(new UpstreamSocketError(`the upstream socket was refused with ${refusedWith}`));
          } else {
            reject(new NoAnswerError("the upstream socket closed before it opened"));
          }
        },
        { once: true },
      );
    });
    return socket;
  };

  /**
   * Opens the upstream socket for T3 Code's socket. A refused connect token gets new tokens once, no
   * answer gets one more try after 2 s, and an ended sandbox or a second no answer asks the controller
   * once where the machine is (§9.4, §10.3).
   */
  const openUpstreamWithRetries = async (
    client: ServerWebSocket<ClientSocketData>,
  ): Promise<{ socket: WebSocket; upstream: T3Upstream } | null> => {
    let upstream = await opts.machines.t3Upstream(opts.machine.id);
    let refreshed = false;
    let retriedNoAnswer = false;
    let checked = false;
    for (;;) {
      try {
        return { socket: await openUpstream(client, upstream), upstream };
      } catch (err) {
        if (client.data.closed) {
          return null;
        }
        if (err instanceof ModalRefusedError && !refreshed) {
          refreshed = true;
          const renewed = await renewConnectToken(upstream, "a socket");
          if (renewed === null) throw err;
          upstream = renewed;
          continue;
        }
        if (err instanceof NoAnswerError && !retriedNoAnswer) {
          // Phase 0 once saw a connect URL give no answer right after a socket closed, so try once more.
          retriedNoAnswer = true;
          await Bun.sleep(noAnswerRetryMs);
          if (client.data.closed) return null;
          // A poll meanwhile may have brought new URLs.
          upstream = await opts.machines.t3Upstream(opts.machine.id);
          continue;
        }
        if ((err instanceof ModalGoneError || err instanceof NoAnswerError) && !checked) {
          checked = true;
          const moved = await checkMachine(upstream, "a socket");
          if (moved === null) throw err;
          upstream = moved;
          continue;
        }
        throw err;
      }
    }
  };

  /** Joins T3 Code's socket to a new upstream socket, or closes it with 1012 so T3 Code reconnects. */
  const connect = async (client: ServerWebSocket<ClientSocketData>): Promise<void> => {
    let opened: { socket: WebSocket; upstream: T3Upstream } | null;
    try {
      opened = await openUpstreamWithRetries(client);
    } catch (err) {
      if (client.data.path === RPC_SOCKET_PATH) refreshIfStale(err);
      const capture = isAsleepOrStarting(err) && client.data.path === RPC_SOCKET_PATH ? servableCapture() : null;
      if (capture !== null) {
        answerSocketFromCapture(client, capture);
        return;
      }
      log(`couldn't open a socket to ${opts.machine.name}: ${errorName(err)}`);
      // 1012 makes T3 Code back off and try again.
      client.close(UPSTREAM_GONE, closeReason(err));
      return;
    }
    if (opened === null) {
      return;
    }
    const { socket, upstream } = opened;
    if (client.data.closed) {
      socket.close(1000);
      return;
    }
    socket.addEventListener("message", (event) => {
      const frame = typeof event.data === "string" ? withoutDirectEndpoints(event.data) : new Uint8Array(event.data as ArrayBuffer);
      // 0 means Bun dropped the frame, because T3 Code stopped reading. A lost frame would leave
      // T3 Code's state wrong, so it reconnects and subscribes again instead.
      if (client.send(frame) === 0) {
        client.close(UPSTREAM_GONE, "T3 Code fell behind the machine");
      }
    });
    socket.addEventListener("close", () => {
      // When T3 Code closed first, the machine only let go.
      if (!client.data.closed) {
        void closeAfterDrop(client, upstream);
      }
    });
    client.data.upstream = socket;
    for (const frame of client.data.pending.splice(0)) socket.send(frame);
    client.data.pendingBytes = 0;
  };

  /** The proxy's socket to the woken T3, for the calls a replay socket held. */
  const openLink = async (client: ServerWebSocket<ClientSocketData>): Promise<UpstreamLink> => {
    const opened = await openUpstreamWithRetries(client);
    if (opened === null) throw new UpstreamSocketError("T3 Code's socket closed");
    const { socket } = opened;
    return {
      send: (frame) => socket.send(frame),
      onFrame(listener) {
        socket.addEventListener("message", (event) => {
          if (typeof event.data === "string") listener(withoutDirectEndpoints(event.data));
        });
      },
      onClose(listener) {
        socket.addEventListener("close", () => listener());
      },
      close: () => socket.close(1000),
    };
  };

  /** Answers T3 Code's socket from the capture, starting with the frames it sent meanwhile (§10.4). */
  const answerSocketFromCapture = (client: ServerWebSocket<ClientSocketData>, capture: Capture): void => {
    const hold: ReplayHold | undefined =
      coordinator === null
        ? undefined
        : {
            wakeFor: (call) => coordinator.wakeFor(call),
            openUpstream: () => openLink(client),
            switchToLive: () => client.close(UPSTREAM_GONE, wokeReason()),
            sendDeadlineMs: sendHoldMs,
            callDeadlineMs: callHoldMs,
          };
    const replay = startReplaySocket({
      capture,
      machineName: opts.machine.name,
      send(frame) {
        // 0 means Bun dropped the frame. A lost frame would leave T3 Code's state wrong.
        if (client.send(frame) === 0) client.close(UPSTREAM_GONE, "T3 Code fell behind the capture");
      },
      ...(hold === undefined ? {} : { hold }),
    });
    client.data.replay = replay;
    client.data.replayEnvironmentId = capture.parts.descriptor.environmentId;
    for (const frame of client.data.pending.splice(0)) replay.receive(frame);
    client.data.pendingBytes = 0;
  };

  /**
   * Closes T3 Code's socket with 1012 after its upstream dropped. The controller check runs first, so
   * T3 Code's reconnect meets the machine's real state. A check that takes too long closes anyway.
   */
  const closeAfterDrop = async (client: ServerWebSocket<ClientSocketData>, upstream: T3Upstream): Promise<void> => {
    let reason = "the machine's T3 closed the socket";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), dropCheckTimeoutMs);
    });
    try {
      const result = await Promise.race([upstream.check(), timedOut]);
      if (result === "timeout") {
        log(`checking on ${opts.machine.name} after a socket dropped took too long`);
      } else if (result.state === "asleep") {
        reason = closeReason(new MachineAsleepError(opts.machine.name));
      } else if (result.state === "starting") {
        reason = closeReason(new MachineStartingError(opts.machine.name));
      }
    } catch (err) {
      log(`checking on ${opts.machine.name} after a socket dropped failed: ${errorName(err)}`);
    } finally {
      clearTimeout(timer);
    }
    client.close(UPSTREAM_GONE, reason);
  };

  /** Why T3 Code's socket closed, in words T3 Code may show. No error's own text goes in. */
  const closeReason = (err: unknown): string => {
    if (err instanceof MachineAsleepError) {
      return `Machine is asleep. Run "t3modal wake ${opts.machine.name}".`;
    }
    if (err instanceof MachineStartingError) {
      return err.message;
    }
    return "the machine's T3 isn't reachable";
  };

  /** Answers one request, checking in order: Origin, Host, a socket's ticket, the open routes, then a proxy token. */
  const handle = async (
    req: Request,
    server: Server<ClientSocketData>,
  ): Promise<Response | undefined> => {
    const port = server.port;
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
    // The call log lists what T3 Code calls (decision 12 on #29): the method and path only, ids left out.
    log(`T3 Code called ${req.method} ${loggedPath(url.pathname)} on ${opts.machine.name}`);
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      // A socket can't send headers, so its ticket stands in for the proxy token.
      if (!spendTicket(url.searchParams.get("wsTicket"), url.pathname)) {
        return authInvalid("invalid_credential");
      }
      const data: ClientSocketData = {
        path: url.pathname,
        query: url.searchParams,
        upstream: null,
        pending: [],
        pendingBytes: 0,
        closed: false,
        methods: new Set(),
        replay: null,
        replayEnvironmentId: null,
      };
      if (server.upgrade(req, { data })) {
        return undefined;
      }
      return jsonResponse(400, { error: "upgrade_failed" });
    }
    if (req.method === "GET" && url.pathname === DESCRIPTOR_PATH) {
      return describe(await forwardOrCapture(req));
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
      // A sleeping machine gets a ticket only when its capture can answer the socket.
      try {
        await opts.machines.t3Upstream(opts.machine.id);
      } catch (err) {
        if (!isAsleepOrStarting(err) || servableCapture() === null) throw err;
      }
      return issueTicket((ticketMatch[1] as TicketUse | undefined) ?? "any");
    }
    return forwardOrCapture(req);
  };

  /**
   * Forwards the request, or answers it from the capture when the machine sleeps (§10.4). The
   * descriptor may start a refresh wake, and a write outside auth waits for a wake (#30).
   */
  const forwardOrCapture = async (req: Request): Promise<Response> => {
    try {
      return await forward(req);
    } catch (err) {
      if (!isAsleepOrStarting(err)) throw err;
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === DESCRIPTOR_PATH) refreshIfStale(err);
      if (coordinator !== null && !SAFE_METHODS.has(req.method) && !url.pathname.startsWith("/api/auth/")) {
        return holdWrite(coordinator, req, url, err);
      }
      return answerFromCaptureOrThrow(req, err);
    }
  };

  /**
   * Holds a write until the machine wakes, for up to 90 s from its arrival, then forwards it
   * (decision 7 on #30). A body over 1 MiB can't be kept for the wait, so it answers as before. A
   * write whose client gave up during the wait is dropped, so nothing reaches T3 that nobody awaits.
   */
  const holdWrite = async (wake: WakeCoordinator, req: Request, url: URL, err: Error): Promise<Response> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooSlow = new Promise<WakeOutcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, code: "wake_failed", message: wakeTooSlowMessage(opts.machine.name, Math.round(callHoldMs / 1000)) }),
        callHoldMs,
      );
    });
    try {
      const body = await retryableBody(req);
      if (body instanceof ReadableStream) throw err;
      const outcome = await Promise.race([wake.wakeFor(`${req.method} ${loggedPath(url.pathname)}`), tooSlow]);
      if (req.signal.aborted) throw err;
      if (!outcome.ok) throw new WakeRefusedError(outcome.code, outcome.message);
      return await forward(new Request(req.url, { method: req.method, headers: req.headers, body }));
    } finally {
      clearTimeout(timer);
    }
  };

  /** The answer to a request that threw. No answer or log line repeats an error's own text. */
  const answerFailure = (err: unknown): Response => {
    const name = opts.machine.name;
    if (err instanceof MachineAsleepError) {
      return jsonResponse(503, { error: "machine_asleep", message: err.message });
    }
    if (err instanceof MachineStartingError) {
      return jsonResponse(503, { error: "machine_starting", message: err.message });
    }
    if (err instanceof CheckFailedError) {
      return jsonResponse(502, { error: "upstream_unavailable", message: err.message });
    }
    if (err instanceof WakeRefusedError) {
      return jsonResponse(err.code === "budget_exceeded" ? 402 : 503, { error: err.code, message: err.message });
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

  /** Whether the woken machine's T3 answers its descriptor with this environment id. */
  const t3Answers = async (environmentId: string): Promise<boolean> => {
    try {
      const upstream = await opts.machines.t3Upstream(opts.machine.id);
      const res = await fetch(buildConnectUrl(upstream.endpoint, DESCRIPTOR_PATH), { signal: AbortSignal.timeout(answerTimeoutMs) });
      // A refusal from Modal isn't JSON, and no answer of T3's but the descriptor names an environment.
      return ((await res.json()) as { environmentId?: unknown }).environmentId === environmentId;
    } catch {
      return false;
    }
  };

  /** Why a socket the capture answered closes once the machine is up. */
  const wokeReason = (): string => `${opts.machine.name} woke, so T3 Code reconnects to it`;

  /** The running wait for the woken T3. Another wake or a sleep cancels it. */
  let liveWait: { cancelled: boolean } | null = null;

  /**
   * After a wake, the capture keeps answering until the woken T3 answers its descriptor with the
   * capture's environment id, or 60 s pass. Then every socket the capture answers closes with 1012,
   * and T3 Code's reconnect about 250 ms later goes to the live machine (decision 12 on #30). The
   * controller reports the URLs before T3 may listen, and a reconnect then would only meet 1012 again.
   */
  const switchToLiveT3 = async (wait: { cancelled: boolean }, environmentId: string): Promise<void> => {
    const deadline = clock() + liveCheckTimeoutMs;
    while (!wait.cancelled && clock() < deadline && !(await t3Answers(environmentId))) {
      await Bun.sleep(liveCheckIntervalMs);
    }
    if (wait.cancelled) return;
    for (const client of clients) {
      // A socket with held calls closes itself once T3 answered them.
      if (client.data.replay !== null && !client.data.replay.holding) client.close(UPSTREAM_GONE, wokeReason());
    }
  };

  /**
   * A wake starts the wait for the woken T3, or starts it again. A sleep cancels it. A sleep under a
   * live socket needs nothing more, since the upstream drop closes that socket.
   */
  const stopWatching = opts.machines.onAwakeChange?.((machineId, awake) => {
    if (machineId !== opts.machine.id) return;
    if (liveWait !== null) liveWait.cancelled = true;
    liveWait = null;
    const environmentId = [...clients].find((client) => client.data.replay !== null)?.data.replayEnvironmentId;
    if (!awake || environmentId == null) return;
    const wait = { cancelled: false };
    liveWait = wait;
    void switchToLiveT3(wait, environmentId);
  });

  const server = Bun.serve<ClientSocketData>({
    hostname: "127.0.0.1",
    port: opts.machine.port,
    async fetch(req, self): Promise<Response | undefined> {
      let res: Response | undefined;
      try {
        res = await handle(req, self);
      } catch (err) {
        res = answerFailure(err);
      }
      // An upgraded socket has no answer to carry headers.
      return res === undefined ? undefined : withCors(res, req.headers.get("origin"));
    },
    websocket: {
      // T3 Code pings over RPC every 5 s, so protocol pings add nothing. A silent client goes after 120 s.
      sendPings: false,
      idleTimeout: 120,
      open(client: ServerWebSocket<ClientSocketData>) {
        clients.add(client);
        void connect(client);
      },
      backpressureLimit: backpressureBytes,
      message(client, message) {
        const frame = typeof message === "string" ? message : new Uint8Array(message);
        if (typeof frame === "string") noteMethods(frame, client.data.methods);
        if (client.data.replay !== null) {
          client.data.replay.receive(frame);
          return;
        }
        const upstream = client.data.upstream;
        if (upstream === null) {
          client.data.pending.push(frame);
          client.data.pendingBytes += typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
          if (client.data.pending.length > MAX_PENDING_FRAMES || client.data.pendingBytes > MAX_PENDING_BYTES) {
            client.data.pending = [];
            client.close(UPSTREAM_GONE, "too much sent before the machine answered");
          }
          return;
        }
        if (upstream.readyState !== WebSocket.OPEN) {
          // The upstream is closing, and its close event closes this socket with 1012.
          return;
        }
        upstream.send(frame);
        if (upstream.bufferedAmount > backpressureBytes) {
          client.close(UPSTREAM_GONE, "the machine fell behind T3 Code");
        }
      },
      close(client) {
        clients.delete(client);
        client.data.closed = true;
        const methods = client.data.methods.size === 0 ? "no methods" : `the methods ${[...client.data.methods].join(", ")}`;
        log(`T3 Code's socket ${loggedPath(client.data.path)} on ${opts.machine.name} closed after ${methods}`);
        // Always 1000. T3 Code's own close code means nothing to T3, which only needs to let go.
        client.data.upstream?.close(1000);
        client.data.replay?.close();
        // The capture can hold about 10 MiB, so it goes with the last socket it answers. A connect reads it again.
        if (client.data.replay !== null && ![...clients].some((other) => other.data.replay !== null)) loaded = null;
      },
    },
  });

  return {
    port: server.port ?? opts.machine.port,
    get openTickets(): number {
      return tickets.size;
    },
    revoke(): void {
      tickets.clear();
      for (const client of [...clients]) {
        client.close(REVOKED, "the pairing was revoked");
      }
    },
    stop(): void {
      stopWatching?.();
      coordinator?.stop();
      if (liveWait !== null) liveWait.cancelled = true;
      server.stop(true);
    },
  };
}

/**
 * The frame without any `directEndpoints` key, at any depth. T3 lists addresses there that T3 Code
 * would use to bypass the proxy, and they change at every wake (§10.2). A frame with no such key
 * passes byte for byte.
 */
export function withoutDirectEndpoints(frame: string): string {
  if (!frame.includes('"directEndpoints"')) {
    return frame;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return frame;
  }
  return removeDirectEndpoints(parsed) ? JSON.stringify(parsed) : frame;
}

/** Deletes every `directEndpoints` key in place. True when it deleted one. */
function removeDirectEndpoints(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  let removed = false;
  if (!Array.isArray(value) && Object.hasOwn(value, "directEndpoints")) {
    delete (value as Record<string, unknown>).directEndpoints;
    removed = true;
  }
  for (const child of Object.values(value)) {
    if (removeDirectEndpoints(child)) {
      removed = true;
    }
  }
  return removed;
}

/** T3 Code reconnects after this close code, about 250 ms later, and subscribes again (§10.3). */
const UPSTREAM_GONE = 1012;

/** Policy violation. A revoked pairing's socket closes with it. */
const REVOKED = 1008;

/** Frames from T3 Code that may wait for the upstream socket to open, and their total bytes. */
const MAX_PENDING_FRAMES = 1_000;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/** Requests that can't change anything on the machine, so the proxy may send them again after no answer. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** A request body this size or smaller is kept whole, so the proxy can send it again (§9.4). */
export const RETRY_BODY_LIMIT = 1024 * 1024;

/**
 * The request's body whole when it is at most RETRY_BODY_LIMIT bytes, so it can be sent again.
 * A larger body comes back as a stream that holds the bytes read so far and then the rest, and
 * can be sent once. A request without a body answers null.
 */
async function retryableBody(req: Request): Promise<Uint8Array | ReadableStream<Uint8Array> | null> {
  if (req.body === null) {
    return null;
  }
  // A missing or unreadable length is NaN or 0, and reads on below.
  if (Number(req.headers.get("content-length")) > RETRY_BODY_LIMIT) {
    return req.body;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= RETRY_BODY_LIMIT) {
    const { done, value } = await reader.read();
    if (done) {
      return Buffer.concat(chunks, size);
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** A wake the budget refused, failed, or that took longer than the call could wait. */
class WakeRefusedError extends Error {
  readonly code: "wake_failed" | "budget_exceeded";

  constructor(code: "wake_failed" | "budget_exceeded", message: string) {
    super(message);
    this.name = "WakeRefusedError";
    this.code = code;
  }
}

/** The machine sleeps, or is waking. A capture can answer for it in both. */
function isAsleepOrStarting(err: unknown): err is MachineAsleepError | MachineStartingError {
  return err instanceof MachineAsleepError || err instanceof MachineStartingError;
}

/** The controller couldn't say where the machine is, after Modal answered 404 or nothing. */
class CheckFailedError extends Error {
  constructor(machineName: string) {
    super(`t3modal couldn't check on ${machineName}. Try again in a moment.`);
    this.name = "CheckFailedError";
  }
}

class UpstreamSocketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamSocketError";
  }
}

/** Modal refused the connect token with a 401 that isn't T3's. */
class ModalRefusedError extends UpstreamSocketError {
  constructor(message: string) {
    super(message);
    this.name = "ModalRefusedError";
  }
}

/** Modal answered 404 with a body that isn't T3's, which usually means the sandbox has ended. */
class ModalGoneError extends UpstreamSocketError {
  constructor(message: string) {
    super(message);
    this.name = "ModalGoneError";
  }
}

/** The machine's T3 gave no answer at all, which is worth one more try. */
class NoAnswerError extends UpstreamSocketError {
  constructor(message: string) {
    super(message);
    this.name = "NoAnswerError";
  }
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

/** Whether an answer's body is a JSON object, as every error T3 itself sends is. */
export function isJsonObject(text: string): boolean {
  try {
    const body = JSON.parse(text) as unknown;
    return typeof body === "object" && body !== null;
  } catch {
    return false;
  }
}

/** Whether a Content-Type names JSON, with or without parameters such as a charset. */
function isJsonType(type: string | null): boolean {
  return type?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** Whether a 401's body is T3's own auth error, as opposed to Modal's refusal. */
export function isT3AuthError(text: string): boolean {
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
