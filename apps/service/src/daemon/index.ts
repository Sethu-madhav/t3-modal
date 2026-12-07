/**
 * HTTP client for a machine's daemon (port 3774) and T3 environment (port 3773)
 * through Modal connect-token URLs (implementation.md §7.3, §7.4, §9.4, ADR 0003).
 */
import type { DaemonStatus, Endpoint, ProvisionAnswer, T3EnvironmentDescriptor } from "@t3modal/shared";
import { redactSecrets } from "../cloud/index.ts";
import { envSecrets } from "../projects/env.ts";

export type DaemonTarget = {
  endpoint: Endpoint;
  machineSecret: string;
  onTokenExpired?: () => Promise<Endpoint>;
};

export type T3Target = {
  endpoint: Endpoint;
  onTokenExpired?: () => Promise<Endpoint>;
};

export type ProvisionOptions = {
  t3Version: string;
  mintUpstream?: boolean;
};

export type DrainOptions = {
  wakeAfter?: boolean;
};

/** Boundary for talking to a running machine's daemon and T3 environment. */
export type DaemonClient = {
  status(target: DaemonTarget): Promise<DaemonStatus>;
  provision(target: DaemonTarget, req: ProvisionOptions): Promise<ProvisionAnswer>;
  activity(target: DaemonTarget): Promise<DaemonStatus>;
  drain(target: DaemonTarget, opts?: DrainOptions): Promise<DaemonStatus>;
  /**
   * Acks the capture of a drain with POST /sleep-ack, which ends the daemon's wait. Answers
   * "stale" when the daemon says the drain with that sequence is over (409 `stale_sequence`).
   */
  sleepAck(target: DaemonTarget, sequence: number): Promise<"acked" | "stale">;
  t3Environment(target: T3Target): Promise<T3EnvironmentDescriptor>;
};

/** The daemon's answer to POST /projects: a clone it started, or the project already there. */
export type AddProjectAnswer =
  | { cloneId: string; projectId: string; path: string }
  | { existing: true; projectId: string; path: string };

export type CloneState = { state: "running" | "done" | "failed"; error: string | null };

export type EnvWriteAnswer = { path: string; bytes: number };

/** The daemon's project routes (implementation.md §7.3). */
export type ProjectsDaemon = {
  addProject(target: DaemonTarget, repo: string): Promise<AddProjectAnswer>;
  cloneStatus(target: DaemonTarget, cloneId: string): Promise<CloneState>;
  /** The contents never reach the error this throws. */
  writeProjectEnv(target: DaemonTarget, projectPath: string, contents: string): Promise<EnvWriteAnswer>;
};

export class DaemonError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DaemonError";
    this.status = status;
    this.code = code;
  }
}

export class ModalConnectAuthError extends DaemonError {
  constructor(message: string) {
    super(401, "modal_unauthorized", message);
    this.name = "ModalConnectAuthError";
  }
}

export class DaemonUnauthorizedError extends DaemonError {
  constructor(message: string) {
    super(401, "unauthorized", message);
    this.name = "DaemonUnauthorizedError";
  }
}

export class SandboxEndedError extends DaemonError {
  constructor(message: string) {
    super(404, "sandbox_ended", message);
    this.name = "SandboxEndedError";
  }
}

export class DaemonLockedOutError extends DaemonError {
  readonly retryAfterSecs: number;

  constructor(retryAfterSecs: number, message: string) {
    super(429, "locked_out", message);
    this.name = "DaemonLockedOutError";
    this.retryAfterSecs = retryAfterSecs;
  }
}

export class DaemonRestartingError extends DaemonError {
  constructor(message: string) {
    super(503, "restarting", message);
    this.name = "DaemonRestartingError";
  }
}

export class DaemonBusyError extends DaemonError {
  constructor(message: string) {
    super(409, "busy", message);
    this.name = "DaemonBusyError";
  }
}

export type HttpDaemonClientOptions = {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  provisionTimeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PROVISION_TIMEOUT_MS = 5 * 60_000;
/** The daemon answers POST /projects once T3 starts the clone, within 60 s. */
const ADD_PROJECT_TIMEOUT_MS = 90_000;

export class HttpDaemonClient implements DaemonClient, ProjectsDaemon {
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly provisionTimeoutMs: number;

  constructor(opts: HttpDaemonClientOptions = {}) {
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.provisionTimeoutMs = opts.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
  }

  async status(target: DaemonTarget): Promise<DaemonStatus> {
    return this.requestJson<DaemonStatus>({
      method: "GET",
      path: "/status",
      endpoint: target.endpoint,
      machineSecret: target.machineSecret,
      onTokenExpired: target.onTokenExpired,
      timeoutMs: this.timeoutMs,
    });
  }

  async provision(target: DaemonTarget, req: ProvisionOptions): Promise<ProvisionAnswer> {
    return this.requestJson<ProvisionAnswer>({
      method: "POST",
      path: "/provision",
      endpoint: target.endpoint,
      machineSecret: target.machineSecret,
      onTokenExpired: target.onTokenExpired,
      body: { t3Version: req.t3Version, mintUpstream: Boolean(req.mintUpstream) },
      timeoutMs: this.provisionTimeoutMs,
    });
  }

  async activity(target: DaemonTarget): Promise<DaemonStatus> {
    return this.requestJson<DaemonStatus>({
      method: "POST",
      path: "/activity",
      endpoint: target.endpoint,
      machineSecret: target.machineSecret,
      onTokenExpired: target.onTokenExpired,
      timeoutMs: this.timeoutMs,
    });
  }

  async drain(target: DaemonTarget, opts: DrainOptions = {}): Promise<DaemonStatus> {
    return this.requestJson<DaemonStatus>({
      method: "POST",
      path: "/drain",
      endpoint: target.endpoint,
      machineSecret: target.machineSecret,
      onTokenExpired: target.onTokenExpired,
      body: { wakeAfter: Boolean(opts.wakeAfter) },
      timeoutMs: this.timeoutMs,
    });
  }

  async sleepAck(target: DaemonTarget, sequence: number): Promise<"acked" | "stale"> {
    try {
      await this.requestJson<{ ok: true }>({
        method: "POST",
        path: "/sleep-ack",
        endpoint: target.endpoint,
        machineSecret: target.machineSecret,
        onTokenExpired: target.onTokenExpired,
        body: { sequence },
        timeoutMs: this.timeoutMs,
      });
      return "acked";
    } catch (err) {
      if (err instanceof DaemonError && err.status === 409 && err.code === "stale_sequence") return "stale";
      throw err;
    }
  }

  async t3Environment(target: T3Target): Promise<T3EnvironmentDescriptor> {
    const body = await this.requestJson<Record<string, unknown>>({
      method: "GET",
      path: "/.well-known/t3/environment",
      endpoint: target.endpoint,
      onTokenExpired: target.onTokenExpired,
      timeoutMs: this.timeoutMs,
    });
    if (typeof body.environmentId !== "string" || body.environmentId.trim() === "") {
      throw new DaemonError(502, "invalid_environment", "T3 environment descriptor is missing environmentId");
    }
    return { environmentId: body.environmentId };
  }

  async addProject(target: DaemonTarget, repo: string): Promise<AddProjectAnswer> {
    const body = await this.requestJson<Record<string, unknown>>({
      method: "POST",
      path: "/projects",
      endpoint: target.endpoint,
      machineSecret: target.machineSecret,
      onTokenExpired: target.onTokenExpired,
      body: { repo },
      timeoutMs: ADD_PROJECT_TIMEOUT_MS,
    });
    const { cloneId, projectId, path } = body;
    if (typeof projectId !== "string" || typeof path !== "string") {
      throw new DaemonError(502, "invalid_answer", "POST /projects answered without a projectId and path");
    }
    if (body.existing === true) {
      return { existing: true, projectId, path };
    }
    if (typeof cloneId !== "string") {
      throw new DaemonError(502, "invalid_answer", "POST /projects answered without a cloneId");
    }
    return { cloneId, projectId, path };
  }

  async cloneStatus(target: DaemonTarget, cloneId: string): Promise<CloneState> {
    let body: Record<string, unknown>;
    try {
      body = await this.requestJson<Record<string, unknown>>({
        method: "GET",
        path: `/projects/clones/${encodeURIComponent(cloneId)}`,
        endpoint: target.endpoint,
        machineSecret: target.machineSecret,
        onTokenExpired: target.onTokenExpired,
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      if (err instanceof DaemonError && err.code === "unknown_clone") {
        throw new DaemonError(404, "unknown_clone", "the daemon has no record of the clone. It may have restarted");
      }
      throw err;
    }
    const state = body.state;
    if (state !== "running" && state !== "done" && state !== "failed") {
      throw new DaemonError(502, "invalid_answer", "GET /projects/clones answered without a known state");
    }
    return { state, error: typeof body.error === "string" ? body.error : null };
  }

  async writeProjectEnv(target: DaemonTarget, projectPath: string, contents: string): Promise<EnvWriteAnswer> {
    const body = await this.requestJson<Record<string, unknown>>({
      method: "POST",
      path: "/projects/env",
      endpoint: target.endpoint,
      machineSecret: target.machineSecret,
      onTokenExpired: target.onTokenExpired,
      body: { projectPath, contents },
      secrets: envSecrets(contents),
      timeoutMs: this.timeoutMs,
    });
    if (typeof body.path !== "string" || typeof body.bytes !== "number") {
      throw new DaemonError(502, "invalid_answer", "POST /projects/env answered without a path and byte count");
    }
    return { path: body.path, bytes: body.bytes };
  }

  private async requestJson<T>(req: {
    method: string;
    path: string;
    endpoint: Endpoint;
    machineSecret?: string;
    onTokenExpired?: () => Promise<Endpoint>;
    body?: unknown;
    /** Values the body carries, removed from any error along with the tokens. */
    secrets?: readonly string[];
    timeoutMs: number;
  }): Promise<T> {
    let currentEndpoint = req.endpoint;
    const secretsToRedact: string[] = [...(req.secrets ?? []), currentEndpoint.token];
    if (req.machineSecret) {
      secretsToRedact.push(req.machineSecret);
    }

    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      let text: string;
      try {
        const url = buildConnectUrl(currentEndpoint, req.path);
        const headers: Record<string, string> = {};
        if (req.machineSecret !== undefined) {
          headers.Authorization = `Bearer ${req.machineSecret}`;
        }
        const init: RequestInit = {
          method: req.method,
          headers,
          signal: AbortSignal.timeout(req.timeoutMs),
        };
        if (req.body !== undefined) {
          headers["Content-Type"] = "application/json";
          init.body = JSON.stringify(req.body);
        }
        res = await this.fetchFn(url, init);
        text = await res.text();
      } catch (e) {
        const detail = redactSecrets(e instanceof Error ? e.message : String(e), secretsToRedact);
        throw new Error(`request ${req.method} ${req.path} failed: ${detail}`);
      }

      const parsed = tryParseJson(text);

      if (res.status === 401) {
        if (req.machineSecret !== undefined && isDaemonJsonError(res, parsed, "unauthorized")) {
          throw new DaemonUnauthorizedError("daemon rejected the machine secret");
        }
        if (attempt === 0 && req.onTokenExpired !== undefined) {
          currentEndpoint = await req.onTokenExpired();
          secretsToRedact.push(currentEndpoint.token);
          continue;
        }
        throw new ModalConnectAuthError(redactSecrets(text || "Modal connect token rejected", secretsToRedact));
      }

      if (res.status === 404) {
        if (isModalSandboxNotFound(text, res, parsed, req.machineSecret !== undefined)) {
          throw new SandboxEndedError("sandbox has ended");
        }
        const answered = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).error : undefined;
        const code = typeof answered === "string" ? answered : "not_found";
        throw new DaemonError(404, code, redactSecrets(text || "daemon route not found", secretsToRedact));
      }

      if (!res.ok) {
        throw mapDaemonError(res, parsed, text, secretsToRedact);
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new DaemonError(res.status, "invalid_json", `non-JSON response from ${req.path} (${res.status})`);
      }
      return parsed as T;
    }
  }
}

export function buildConnectUrl(endpoint: Endpoint, path: string): string {
  const url = new URL(endpoint.url.trim());
  const qIndex = path.indexOf("?");
  const rawPath = qIndex === -1 ? path : path.slice(0, qIndex);
  const pathQuery = qIndex === -1 ? "" : path.slice(qIndex + 1);
  const basePath = url.pathname.replace(/\/+$/, "");
  const suffix = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  url.pathname = `${basePath}${suffix}`;
  if (pathQuery !== "") {
    for (const [k, v] of new URLSearchParams(pathQuery).entries()) {
      url.searchParams.append(k, v);
    }
  }
  url.hash = "";
  url.searchParams.set("_modal_connect_token", endpoint.token);
  return url.toString();
}

function tryParseJson(text: string): unknown {
  if (text === "") {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isDaemonJsonError(res: Response, parsed: unknown, expectedCode: string): boolean {
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  return (parsed as Record<string, unknown>).error === expectedCode;
}

function isModalSandboxNotFound(text: string, res: Response, parsed: unknown, isDaemonRequest: boolean): boolean {
  if (/sandbox not found/i.test(text)) {
    return true;
  }
  if (!isDaemonRequest) {
    return false;
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (
    contentType.toLowerCase().includes("application/json") ||
    (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
  ) {
    return false;
  }
  return true;
}

function mapDaemonError(res: Response, parsed: unknown, text: string, secrets: readonly string[]): DaemonError {
  const obj = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  const code = typeof obj.error === "string" ? obj.error : `http_${res.status}`;
  const rawMessage = typeof obj.message === "string" ? obj.message : text || `daemon error ${res.status}`;
  const message = redactSecrets(rawMessage, secrets);

  if (res.status === 409 && code === "busy") {
    return new DaemonBusyError(message);
  }
  if (res.status === 429) {
    const header = res.headers.get("retry-after");
    const parsedRetry = header !== null ? Number(header) : Number.NaN;
    const retryAfterSecs = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : 60;
    return new DaemonLockedOutError(retryAfterSecs, message);
  }
  if (res.status === 503 && code === "restarting") {
    return new DaemonRestartingError(message);
  }
  return new DaemonError(res.status, code, message);
}
