/**
 * Non-secret local service state (~/.t3modal/state.json) and the local API bearer token
 * (~/.t3modal/api-token, mode 0600) (implementation.md §8.1, §8.2, §9.1, §9.8).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImageRecord, Size } from "@t3modal/shared";

export const DEFAULT_API_PORT = 3775;
export const DEFAULT_PROXY_BASE_PORT = 4773;
export const DEFAULT_T3_VERSION = "0.1.10";

const MAX_PORT = 65535;
const SAFE_MACHINE_ID = /^[A-Za-z0-9_-]+$/;

/** Keys that hold secrets or connect tokens and must never be written to state.json (§8.5). */
const FORBIDDEN_STATE_KEYS = new Set([
  "endpoints",
  "token",
  "machineSecret",
  "upstreamToken",
  "adminToken",
  "_modal_connect_token",
]);

/** Non-secret metadata the laptop keeps for one machine. */
export type LocalMachineRecord = {
  id: string;
  name: string;
  size: Size;
  t3Version: string;
  port: number;
  environmentId?: string;
  images: ImageRecord[];
  createdAt: number;
};

/** Full contents of state.json. Never holds secrets or connect tokens. */
export type ServiceState = {
  controllerUrl?: string;
  t3Version?: string;
  apiPort?: number;
  /** When the stored GitHub token expires, in ms since epoch. Absent if it has no expiry (§12.2). */
  githubTokenExpiresAt?: number;
  machines: LocalMachineRecord[];
  retiredPorts: number[];
};

export type ResolvedServiceConfig = {
  controllerUrl: string | null;
  t3Version: string;
  apiPort: number;
};

export type StateStoreOptions = {
  proxyBasePort?: number;
};

export class StateStore {
  readonly stateDir: string;
  readonly statePath: string;
  private readonly proxyBasePort: number;

  constructor(stateDir: string, opts: StateStoreOptions = {}) {
    if (stateDir.trim() === "") {
      throw new Error("stateDir must not be empty");
    }
    const basePort = opts.proxyBasePort ?? DEFAULT_PROXY_BASE_PORT;
    if (!Number.isInteger(basePort) || basePort < 1 || basePort > MAX_PORT) {
      throw new Error(`proxyBasePort must be an integer from 1 to ${MAX_PORT}`);
    }
    this.stateDir = stateDir;
    this.statePath = join(stateDir, "state.json");
    this.proxyBasePort = basePort;
  }

  load(): ServiceState {
    if (!existsSync(this.statePath)) {
      return { machines: [], retiredPorts: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
    } catch (e) {
      throw new Error(`failed to parse ${this.statePath}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${this.statePath} must contain a JSON object`);
    }
    const obj = parsed as Record<string, unknown>;
    if ("machines" in obj && obj.machines !== undefined && !Array.isArray(obj.machines)) {
      throw new Error(`${this.statePath} has a corrupt machines field`);
    }
    if ("retiredPorts" in obj && obj.retiredPorts !== undefined && !Array.isArray(obj.retiredPorts)) {
      throw new Error(`${this.statePath} has a corrupt retiredPorts field`);
    }
    const machines = obj.machines === undefined ? [] : (obj.machines as LocalMachineRecord[]);
    const retiredPorts =
      obj.retiredPorts === undefined
        ? []
        : (obj.retiredPorts as unknown[]).filter((p): p is number => typeof p === "number" && Number.isInteger(p));
    const state: ServiceState = { machines, retiredPorts };
    if (typeof obj.controllerUrl === "string" && obj.controllerUrl.trim() !== "") {
      state.controllerUrl = obj.controllerUrl;
    }
    if (typeof obj.t3Version === "string" && obj.t3Version.trim() !== "") {
      state.t3Version = obj.t3Version;
    }
    if ("apiPort" in obj && obj.apiPort !== undefined) {
      if (typeof obj.apiPort !== "number" || !Number.isInteger(obj.apiPort) || obj.apiPort < 0 || obj.apiPort > MAX_PORT) {
        throw new Error(`${this.statePath} has an invalid apiPort`);
      }
      state.apiPort = obj.apiPort;
    }
    if (typeof obj.githubTokenExpiresAt === "number" && Number.isFinite(obj.githubTokenExpiresAt)) {
      state.githubTokenExpiresAt = obj.githubTokenExpiresAt;
    }
    return state;
  }

  save(state: ServiceState): void {
    assertNoForbiddenKeys(state);
    writeAtomic(this.statePath, JSON.stringify(state, null, 2) + "\n", 0o600);
  }

  allocatePort(state?: ServiceState): number {
    const current = state ?? this.load();
    const used = new Set<number>([...current.retiredPorts, ...current.machines.map((m) => m.port)]);
    for (let port = this.proxyBasePort; port <= MAX_PORT; port += 1) {
      if (!used.has(port)) {
        return port;
      }
    }
    throw new Error("no free localhost ports remain");
  }

  upsertMachine(record: LocalMachineRecord): ServiceState {
    if (!Number.isInteger(record.port) || record.port < 1 || record.port > MAX_PORT) {
      throw new Error(`machine port must be an integer from 1 to ${MAX_PORT}`);
    }
    const state = this.load();
    if (state.retiredPorts.includes(record.port)) {
      throw new Error(`port ${record.port} is retired and cannot be reused`);
    }
    const collision = state.machines.find((m) => m.id !== record.id && m.port === record.port);
    if (collision !== undefined) {
      throw new Error(`port ${record.port} is already assigned to machine ${collision.id}`);
    }
    const index = state.machines.findIndex((m) => m.id === record.id);
    const machines =
      index === -1
        ? [...state.machines, record]
        : state.machines.map((m, i) => (i === index ? record : m));
    const next: ServiceState = { ...state, machines };
    this.save(next);
    return next;
  }

  deleteMachine(machineId: string): { state: ServiceState; removed: LocalMachineRecord | null } {
    const state = this.load();
    const removed = state.machines.find((m) => m.id === machineId) ?? null;
    if (removed === null) {
      return { state, removed: null };
    }
    const machines = state.machines.filter((m) => m.id !== machineId);
    const retiredPorts = state.retiredPorts.includes(removed.port)
      ? state.retiredPorts
      : [...state.retiredPorts, removed.port];
    const next: ServiceState = { ...state, machines, retiredPorts };
    this.save(next);
    rmSync(this.capturePath(machineId), { recursive: true, force: true });
    return { state: next, removed };
  }

  capturePath(machineId: string): string {
    if (!SAFE_MACHINE_ID.test(machineId)) {
      throw new Error(`unsafe machine id for capture path: ${machineId}`);
    }
    return join(this.stateDir, "captures", machineId);
  }
}

/**
 * Ensures <stateDir>/api-token exists with mode 0600 and a non-empty 32-byte random token.
 * Tightens loose permissions on an existing token file back to 0600 (§8.2).
 */
export function ensureApiToken(stateDir: string): string {
  const tokenPath = join(stateDir, "api-token");
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing !== "") {
      if ((statSync(tokenPath).mode & 0o777) !== 0o600) {
        chmodSync(tokenPath, 0o600);
      }
      return existing;
    }
  }
  const token = randomBytes(32).toString("hex");
  writeAtomic(tokenPath, token + "\n", 0o600);
  return token;
}

/** Reads the existing local API token for CLI clients. Throws if missing or empty. */
export function readApiToken(stateDir: string): string {
  const tokenPath = join(stateDir, "api-token");
  if (!existsSync(tokenPath)) {
    throw new Error(`API token file not found at ${tokenPath}`);
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  if (token === "") {
    throw new Error(`API token file at ${tokenPath} is empty`);
  }
  return token;
}

/** Resolves controllerUrl, t3Version and apiPort from state.json, env overrides and defaults. */
export function resolveServiceConfig(
  state: ServiceState,
  env: Record<string, string | undefined> = process.env,
): ResolvedServiceConfig {
  const rawUrl = env.T3MODAL_CONTROLLER_URL?.trim() || state.controllerUrl?.trim() || "";
  const controllerUrl = rawUrl === "" ? null : rawUrl.replace(/\/+$/, "");
  const t3Version = env.T3MODAL_T3_VERSION?.trim() || state.t3Version?.trim() || DEFAULT_T3_VERSION;
  const apiPort = resolvePort(env.T3MODAL_API_PORT, state.apiPort ?? DEFAULT_API_PORT);
  return { controllerUrl, t3Version, apiPort };
}

function resolvePort(envValue: string | undefined, fallback: number): number {
  if (envValue === undefined || envValue.trim() === "") {
    if (!Number.isInteger(fallback) || fallback < 0 || fallback > MAX_PORT) {
      throw new Error(`apiPort must be an integer from 0 to ${MAX_PORT}`);
    }
    return fallback;
  }
  if (!/^[0-9]+$/.test(envValue.trim())) {
    throw new Error(`T3MODAL_API_PORT must be an integer from 0 to ${MAX_PORT}`);
  }
  const parsed = Number(envValue.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_PORT) {
    throw new Error(`T3MODAL_API_PORT must be an integer from 0 to ${MAX_PORT}`);
  }
  return parsed;
}

function assertNoForbiddenKeys(value: unknown): void {
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeys(item);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_STATE_KEYS.has(key)) {
      throw new Error(`refusing to persist forbidden secret or token key ${key} in state.json`);
    }
    assertNoForbiddenKeys(nested);
  }
}

export function writeAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, { mode, flag: "wx" });
    if ((statSync(tmp).mode & 0o777) !== mode) {
      chmodSync(tmp, mode);
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Never mask the original write or rename error.
    }
    throw e;
  }
}
