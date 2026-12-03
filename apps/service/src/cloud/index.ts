/**
 * The Cloud interface and its real controller HTTP client (implementation.md §4.3, §6.3).
 */
import type {
  BudgetReport,
  ControllerMachine,
  ControllerOp,
  ControllerVersion,
  CreateMachineResponse,
  Size,
  UsageReport,
  WakeMachineResponse,
} from "@t3modal/shared";

export type CreateMachineRequest = {
  name: string;
  size: Size;
  t3Version: string;
  force?: boolean;
};

export type ListMachinesResult = {
  machines: ControllerMachine[];
  missingIds: string[];
};

export type WaitOpOptions = {
  intervalMs?: number;
  timeoutMs?: number;
};

/**
 * The boundary between the laptop service's machine runtime and Modal (implementation.md §4.3).
 * The real version calls the deployed controller over HTTPS. Tests substitute a fake Cloud.
 */
export type Cloud = {
  version(): Promise<ControllerVersion>;
  create(req: CreateMachineRequest): Promise<CreateMachineResponse>;
  wake(machineId: string, opts?: { force?: boolean }): Promise<WakeMachineResponse>;
  checkpoint(machineId: string): Promise<{ opId: string }>;
  endpoints(machineId: string): Promise<ControllerMachine>;
  terminate(machineId: string): Promise<ControllerMachine>;
  delete(machineId: string): Promise<void>;
  status(machineId: string): Promise<ControllerMachine>;
  list(knownIds?: readonly string[]): Promise<ListMachinesResult>;
  op(opId: string): Promise<ControllerOp>;
  waitOp(opId: string, opts?: WaitOpOptions): Promise<ControllerOp>;
  usage(sinceUnixSec?: number): Promise<UsageReport>;
  budget(): Promise<BudgetReport>;
};

export class CloudError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CloudError";
    this.status = status;
    this.code = code;
  }
}

export class ValidationError extends CloudError {
  constructor(code: string, message: string) {
    super(400, code, message);
    this.name = "ValidationError";
  }
}

export class UnauthorizedError extends CloudError {
  constructor(message: string) {
    super(401, "unauthorized", message);
    this.name = "UnauthorizedError";
  }
}

export class BudgetExceededError extends CloudError {
  readonly spentUsd: number;
  readonly monthlyUsd: number;

  constructor(spentUsd: number, monthlyUsd: number, message: string) {
    super(402, "budget_exceeded", message);
    this.name = "BudgetExceededError";
    this.spentUsd = spentUsd;
    this.monthlyUsd = monthlyUsd;
  }
}

export class NotFoundError extends CloudError {
  constructor(message: string) {
    super(404, "not_found", message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends CloudError {
  constructor(code: string, message: string) {
    super(409, code, message);
    this.name = "ConflictError";
  }
}

export class BadGatewayError extends CloudError {
  constructor(code: string, message: string) {
    super(502, code, message);
    this.name = "BadGatewayError";
  }
}

export class StateLockedError extends CloudError {
  readonly retryAfterSecs: number;

  constructor(retryAfterSecs: number, message: string) {
    super(503, "state_locked", message);
    this.name = "StateLockedError";
    this.retryAfterSecs = retryAfterSecs;
  }
}

export class OpFailedError extends Error {
  readonly opId: string;
  readonly op: ControllerOp;

  constructor(opId: string, message: string, op: ControllerOp) {
    super(message);
    this.name = "OpFailedError";
    this.opId = opId;
    this.op = op;
  }
}

export class OpTimeoutError extends Error {
  readonly opId: string;
  readonly timeoutMs: number;

  constructor(opId: string, timeoutMs: number) {
    super(`operation ${opId} did not finish within ${timeoutMs} ms`);
    this.name = "OpTimeoutError";
    this.opId = opId;
    this.timeoutMs = timeoutMs;
  }
}

export type ControllerCloudOptions = {
  baseUrl: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  requestTimeoutMs?: number;
};

const DEFAULT_OP_POLL_MS = 2_000;
const DEFAULT_OP_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** Removes known secret literals, Bearer credentials and Modal connect tokens from text. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== "") {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  out = out.replace(/(_modal_connect_token=)[^&\s"']+/gi, "$1[REDACTED]");
  return out;
}

export class ControllerCloud implements Cloud {
  private readonly baseUrl: string;
  private readonly adminToken: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly clock: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly requestTimeoutMs: number;

  constructor(opts: ControllerCloudOptions) {
    if (opts.baseUrl.trim() === "") {
      throw new Error("controller baseUrl must not be empty");
    }
    if (opts.adminToken.trim() === "") {
      throw new Error("controller adminToken must not be empty");
    }
    this.baseUrl = opts.baseUrl.trim().replace(/\/+$/, "");
    this.adminToken = opts.adminToken;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.clock = opts.clock ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async version(): Promise<ControllerVersion> {
    const { body } = await this.requestJson<ControllerVersion>("GET", "/version");
    return body;
  }

  async create(req: CreateMachineRequest): Promise<CreateMachineResponse> {
    const payload: Record<string, unknown> = {
      name: req.name,
      size: req.size,
      t3Version: req.t3Version,
    };
    if (req.force !== undefined) {
      payload.force = req.force;
    }
    const { body } = await this.requestJson<CreateMachineResponse>("POST", "/machines", payload);
    return body;
  }

  async wake(machineId: string, opts: { force?: boolean } = {}): Promise<WakeMachineResponse> {
    const { status, body } = await this.requestJson<ControllerMachine | { opId: string }>(
      "POST",
      `/machines/${encodeURIComponent(machineId)}/wake`,
      { force: Boolean(opts.force) },
    );
    if (status === 200) {
      return { status: "running", machine: body as ControllerMachine };
    }
    return { status: "starting", opId: (body as { opId: string }).opId };
  }

  async checkpoint(machineId: string): Promise<{ opId: string }> {
    const { body } = await this.requestJson<{ opId: string }>(
      "POST",
      `/machines/${encodeURIComponent(machineId)}/checkpoint`,
    );
    return body;
  }

  async endpoints(machineId: string): Promise<ControllerMachine> {
    const { body } = await this.requestJson<ControllerMachine>(
      "POST",
      `/machines/${encodeURIComponent(machineId)}/endpoints`,
    );
    return body;
  }

  async terminate(machineId: string): Promise<ControllerMachine> {
    const { body } = await this.requestJson<ControllerMachine>(
      "POST",
      `/machines/${encodeURIComponent(machineId)}/terminate`,
    );
    return body;
  }

  async delete(machineId: string): Promise<void> {
    await this.requestJson<Record<string, never>>("DELETE", `/machines/${encodeURIComponent(machineId)}`);
  }

  async status(machineId: string): Promise<ControllerMachine> {
    const { body } = await this.requestJson<ControllerMachine>("GET", `/machines/${encodeURIComponent(machineId)}`);
    return body;
  }

  async list(knownIds: readonly string[] = []): Promise<ListMachinesResult> {
    const res = await this.rawRequest("GET", "/machines");
    if (res.status === 405 || res.status === 404) {
      return this.listByIds(knownIds);
    }
    const parsed = await this.parseJsonOrThrow<ControllerMachine[] | { machines: ControllerMachine[] }>(res);
    const machines = Array.isArray(parsed) ? parsed : parsed.machines;
    const present = new Set(machines.map((m) => m.id));
    const missingIds = [...new Set(knownIds)].filter((id) => !present.has(id));
    return { machines, missingIds };
  }

  async op(opId: string): Promise<ControllerOp> {
    const { body } = await this.requestJson<ControllerOp>("GET", `/ops/${encodeURIComponent(opId)}`);
    return body;
  }

  async waitOp(opId: string, opts: WaitOpOptions = {}): Promise<ControllerOp> {
    const intervalMs = opts.intervalMs ?? DEFAULT_OP_POLL_MS;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
    const startedAt = this.clock();

    for (;;) {
      const current = await this.op(opId);
      if (current.status === "done") {
        return current;
      }
      if (current.status === "failed") {
        const reason = this.redact(current.error ?? `operation ${opId} failed`);
        throw new OpFailedError(opId, reason, current);
      }
      const elapsed = this.clock() - startedAt;
      if (elapsed >= timeoutMs) {
        throw new OpTimeoutError(opId, timeoutMs);
      }
      await this.sleepFn(Math.min(intervalMs, timeoutMs - elapsed));
    }
  }

  async usage(sinceUnixSec?: number): Promise<UsageReport> {
    const path = sinceUnixSec === undefined ? "/usage" : `/usage?since=${encodeURIComponent(String(sinceUnixSec))}`;
    const { body } = await this.requestJson<UsageReport>("GET", path);
    return body;
  }

  async budget(): Promise<BudgetReport> {
    const { body } = await this.requestJson<BudgetReport>("GET", "/budget");
    return body;
  }

  private async listByIds(knownIds: readonly string[]): Promise<ListMachinesResult> {
    const machines: ControllerMachine[] = [];
    const missingIds: string[] = [];
    for (const id of new Set(knownIds)) {
      try {
        machines.push(await this.status(id));
      } catch (e) {
        if (e instanceof NotFoundError) {
          missingIds.push(id);
        } else {
          throw e;
        }
      }
    }
    return { machines, missingIds };
  }

  private async rawRequest(method: string, path: string, payload?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.adminToken}`,
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    try {
      return await this.fetchFn(`${this.baseUrl}${path}`, init);
    } catch (e) {
      const detail = this.redact(e instanceof Error ? e.message : String(e));
      throw new Error(`controller request ${method} ${path} failed: ${detail}`);
    }
  }

  private async requestJson<T>(method: string, path: string, payload?: unknown): Promise<{ status: number; body: T }> {
    const res = await this.rawRequest(method, path, payload);
    const body = await this.parseJsonOrThrow<T>(res);
    return { status: res.status, body };
  }

  private async parseJsonOrThrow<T>(res: Response): Promise<T> {
    const text = await res.text();
    let parsed: unknown = null;
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      throw this.mapError(res, parsed, text);
    }
    if (parsed === null) {
      throw new CloudError(res.status, "invalid_json", `controller returned non-JSON response (${res.status})`);
    }
    return parsed as T;
  }

  private mapError(res: Response, parsed: unknown, rawText: string): CloudError {
    const obj = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const code = typeof obj.error === "string" ? obj.error : `http_${res.status}`;
    const rawMessage = typeof obj.message === "string" ? obj.message : rawText || `controller error ${res.status}`;
    const message = this.redact(rawMessage);

    if (res.status === 400) {
      return new ValidationError(code, message);
    }
    if (res.status === 401) {
      return new UnauthorizedError(message);
    }
    if (res.status === 402 && code === "budget_exceeded") {
      const spentUsd = typeof obj.spentUsd === "number" ? obj.spentUsd : Number.NaN;
      const monthlyUsd = typeof obj.monthlyUsd === "number" ? obj.monthlyUsd : Number.NaN;
      return new BudgetExceededError(spentUsd, monthlyUsd, message);
    }
    if (res.status === 404) {
      return new NotFoundError(message);
    }
    if (res.status === 409) {
      return new ConflictError(code, message);
    }
    if (res.status === 502) {
      return new BadGatewayError(code, message);
    }
    if (res.status === 503 && code === "state_locked") {
      const header = res.headers.get("retry-after");
      const parsedRetry = header !== null ? Number(header) : Number.NaN;
      const retryAfterSecs = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : 2;
      return new StateLockedError(retryAfterSecs, message);
    }
    return new CloudError(res.status, code, message);
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.adminToken]);
  }
}
