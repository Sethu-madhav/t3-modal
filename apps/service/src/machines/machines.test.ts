import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BudgetReport,
  ControllerMachine,
  ControllerOp,
  ControllerVersion,
  CreateMachineResponse,
  DaemonStatus,
  Endpoint,
  MachineEndpoints,
  ProvisionAnswer,
  Size,
  T3EnvironmentDescriptor,
  UsageReport,
  WakeMachineResponse,
} from "@t3modal/shared";
import {
  BadGatewayError,
  BudgetExceededError,
  CloudError,
  ConflictError,
  ControllerTransportError,
  NotFoundError,
  OpFailedError,
  type Cloud,
  type CreateMachineRequest,
  type ListMachinesResult,
  type WaitOpOptions,
} from "../cloud/index.ts";
import {
  DaemonBusyError,
  DaemonError,
  DaemonRestartingError,
  SandboxEndedError,
  type DaemonClient,
  type DaemonTarget,
  type DrainOptions,
  type ProvisionOptions,
  type T3Target,
} from "../daemon/index.ts";
import { secretKeys, type SecretStore } from "../keychain/index.ts";
import { StateStore } from "../state/index.ts";
import {
  AgentWorkingError,
  DAEMON_POLL_MS,
  MachineAsleepError,
  MachineNotFoundError,
  MachineRuntime,
  MachineStartingError,
  MachineValidationError,
  ResizeQueuedError,
  type CaptureRequest,
  type RuntimeCaptures,
  SETTLED_POLL_MS,
  TRANSITION_POLL_MS,
  stripConnectUrl,
} from "./index.ts";

class MemorySecretStore implements SecretStore {
  readonly items = new Map<string, string>();

  async get(name: string): Promise<string | null> {
    return this.items.get(name) ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    this.items.set(name, value);
  }

  async delete(name: string): Promise<boolean> {
    return this.items.delete(name);
  }
}

function makeEndpoints(suffix: string): MachineEndpoints {
  return {
    t3: { url: `https://t3-${suffix}.modal.host`, token: `tok-t3-${suffix}` },
    daemon: { url: `https://daemon-${suffix}.modal.host`, token: `tok-daemon-${suffix}` },
  };
}

function makeControllerMachine(overrides: Partial<ControllerMachine> = {}): ControllerMachine {
  return {
    id: "m_1",
    name: "dev",
    size: "default",
    power: "running",
    sandboxId: "sb-1",
    endpoints: makeEndpoints("1"),
    images: [],
    failedImages: [],
    restoredFromPrevious: false,
    stoppedAt: 0,
    error: null,
    lastHeartbeatAt: 1_700_000_000_000,
    nextDueAt: null,
    keepAwakeUntil: 0,
    memoryFallbacks: 0,
    ...overrides,
  };
}

function makeDaemonStatus(overrides: Partial<DaemonStatus> = {}): DaemonStatus {
  return {
    machineId: "m_1",
    sandboxId: "sb-1",
    phase: "active",
    startedAt: 1_700_000_000_000,
    busy: false,
    cpuBusy: false,
    agentsUnknown: false,
    workingThreads: 0,
    workingSubagents: 0,
    waitingThreads: 0,
    keepAwakeForever: false,
    keepAwakeSecs: 0,
    idleSecs: 5,
    nextDueAt: null,
    workDue: false,
    provisioned: { t3Version: "0.1.10", revision: "20" },
    ...overrides,
  };
}

class FakeCloud implements Cloud {
  machines = new Map<string, ControllerMachine>();
  ops = new Map<string, ControllerOp>();
  versionInfo: ControllerVersion = { revision: "20", modal: "1.6.4" };
  budgetInfo: BudgetReport = { monthlyUsd: 20, spentUsd: 1, blockedAt: null };
  usageInfo: UsageReport = { statsUntil: null, machines: [], totalUsd: 0 };

  createCalls: CreateMachineRequest[] = [];
  wakeCalls: Array<{ machineId: string; force: boolean }> = [];
  resizeCalls: Array<{ machineId: string; size: Size }> = [];
  checkpointCalls: string[] = [];
  deleteCalls: string[] = [];
  endpointsCalls: string[] = [];
  listCalls = 0;
  statusCalls = 0;

  onCreate?: (req: CreateMachineRequest) => Promise<CreateMachineResponse>;
  onWake?: (machineId: string, force: boolean) => Promise<WakeMachineResponse>;
  onResize?: (machineId: string, size: Size) => Promise<ControllerMachine>;
  onWaitOp?: (opId: string) => Promise<ControllerOp>;
  onOp?: (opId: string) => Promise<ControllerOp>;
  onDelete?: (machineId: string) => Promise<void>;
  onStatus?: (machineId: string) => Promise<ControllerMachine>;
  onEndpoints?: (machineId: string) => Promise<ControllerMachine>;

  private seq = 0;

  async version(): Promise<ControllerVersion> {
    return this.versionInfo;
  }

  async create(req: CreateMachineRequest): Promise<CreateMachineResponse> {
    this.createCalls.push(req);
    if (this.onCreate) {
      return this.onCreate(req);
    }
    this.seq += 1;
    const id = `m_${this.seq}`;
    const opId = `op_create_${this.seq}`;
    const m = makeControllerMachine({
      id,
      name: req.name,
      size: req.size,
      power: "running",
      sandboxId: `sb-${this.seq}`,
      endpoints: makeEndpoints(String(this.seq)),
    });
    this.machines.set(id, m);
    this.ops.set(opId, { id: opId, kind: "create", machineId: id, status: "done", error: null });
    return { id, opId, machineSecret: `secret-${id}` };
  }

  async wake(machineId: string, opts: { force?: boolean } = {}): Promise<WakeMachineResponse> {
    const force = Boolean(opts.force);
    this.wakeCalls.push({ machineId, force });
    if (this.onWake) {
      return this.onWake(machineId, force);
    }
    const m = this.machines.get(machineId);
    if (!m) {
      throw new NotFoundError("not found");
    }
    if (m.power === "running") {
      return { status: "running", machine: m };
    }
    if (m.power === "stopping") {
      throw new ConflictError("busy", "machine is stopping");
    }
    this.seq += 1;
    const opId = `op_wake_${this.seq}`;
    const updated = {
      ...m,
      power: "running" as const,
      sandboxId: `sb-wake-${this.seq}`,
      endpoints: makeEndpoints(`wake-${this.seq}`),
    };
    this.machines.set(machineId, updated);
    this.ops.set(opId, { id: opId, kind: "wake", machineId, status: "done", error: null });
    return { status: "starting", opId };
  }

  async checkpoint(machineId: string): Promise<{ opId: string }> {
    this.checkpointCalls.push(machineId);
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    this.seq += 1;
    const opId = `op_cp_${this.seq}`;
    const image = { id: `im-${this.seq}`, kind: "checkpoint" as const, takenAt: 1_700_000_005_000 };
    this.machines.set(machineId, { ...m, images: [image, ...m.images] });
    this.ops.set(opId, { id: opId, kind: "checkpoint", machineId, status: "done", error: null });
    return { opId };
  }

  async endpoints(machineId: string): Promise<ControllerMachine> {
    this.endpointsCalls.push(machineId);
    if (this.onEndpoints) {
      return this.onEndpoints(machineId);
    }
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    this.seq += 1;
    const refreshed = { ...m, endpoints: makeEndpoints(`refreshed-${this.seq}`) };
    this.machines.set(machineId, refreshed);
    return refreshed;
  }

  async resize(machineId: string, size: Size): Promise<ControllerMachine> {
    this.resizeCalls.push({ machineId, size });
    if (this.onResize) {
      return this.onResize(machineId, size);
    }
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    const pendingSize = size === m.size && !(m.power === "starting" && m.pendingSize) ? null : size;
    const updated: ControllerMachine = { ...m, pendingSize };
    this.machines.set(machineId, updated);
    return updated;
  }

  async terminate(machineId: string): Promise<ControllerMachine> {
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    const stopped = { ...m, power: "stopped" as const, sandboxId: null, endpoints: null, stoppedAt: 1_700_000_010_000 };
    this.machines.set(machineId, stopped);
    return stopped;
  }

  async delete(machineId: string): Promise<void> {
    this.deleteCalls.push(machineId);
    if (this.onDelete) {
      return this.onDelete(machineId);
    }
    if (!this.machines.delete(machineId)) {
      throw new NotFoundError("not found");
    }
  }

  async status(machineId: string): Promise<ControllerMachine> {
    this.statusCalls += 1;
    if (this.onStatus) {
      return this.onStatus(machineId);
    }
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    return m;
  }

  async list(knownIds: readonly string[] = []): Promise<ListMachinesResult> {
    this.listCalls += 1;
    const machines = [...this.machines.values()];
    const present = new Set(machines.map((m) => m.id));
    const missingIds = [...new Set(knownIds)].filter((id) => !present.has(id));
    return { machines, missingIds };
  }

  async op(opId: string): Promise<ControllerOp> {
    if (this.onOp) {
      return this.onOp(opId);
    }
    const o = this.ops.get(opId);
    if (!o) throw new NotFoundError("op not found");
    return o;
  }

  async waitOp(opId: string, _opts?: WaitOpOptions): Promise<ControllerOp> {
    if (this.onWaitOp) {
      return this.onWaitOp(opId);
    }
    const op = await this.op(opId);
    if (op.status === "failed") {
      throw new OpFailedError(opId, op.error ?? "failed", op);
    }
    return op;
  }

  async usage(): Promise<UsageReport> {
    return this.usageInfo;
  }

  async budget(): Promise<BudgetReport> {
    return this.budgetInfo;
  }
  async setBudget(monthlyUsd: number): Promise<BudgetReport> {
    this.budgetInfo = { ...this.budgetInfo, monthlyUsd };
    return this.budgetInfo;
  }
  async putCredential(): Promise<void> {}
  async setSettings(machineId: string, settings: { rerunCommands: boolean }): Promise<ControllerMachine> {
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    const updated: ControllerMachine = { ...m, rerunCommands: settings.rerunCommands };
    this.machines.set(machineId, updated);
    return updated;
  }
}

class FakeDaemon implements DaemonClient {
  statusHandler?: (target: DaemonTarget) => Promise<DaemonStatus>;
  provisionHandler?: (target: DaemonTarget, req: ProvisionOptions) => Promise<ProvisionAnswer>;
  activityHandler?: (target: DaemonTarget) => Promise<DaemonStatus>;
  drainHandler?: (target: DaemonTarget, opts: DrainOptions) => Promise<DaemonStatus>;
  sleepAckHandler?: (target: DaemonTarget, sequence: number) => Promise<"acked" | "stale">;
  sleepAckCalls: number[] = [];
  t3EnvHandler?: (target: T3Target) => Promise<T3EnvironmentDescriptor>;

  provisionCalls: ProvisionOptions[] = [];
  drainCalls: DrainOptions[] = [];
  activityCalls = 0;
  statusCalls = 0;

  async status(target: DaemonTarget): Promise<DaemonStatus> {
    this.statusCalls += 1;
    if (this.statusHandler) return this.statusHandler(target);
    return makeDaemonStatus();
  }

  async provision(target: DaemonTarget, req: ProvisionOptions): Promise<ProvisionAnswer> {
    this.provisionCalls.push(req);
    if (this.provisionHandler) return this.provisionHandler(target, req);
    return {
      environmentId: "env_1",
      ...(req.mintUpstream ? { upstreamToken: "upstream-tok-1" } : {}),
    };
  }

  async activity(target: DaemonTarget): Promise<DaemonStatus> {
    this.activityCalls += 1;
    if (this.activityHandler) return this.activityHandler(target);
    return makeDaemonStatus();
  }

  async drain(target: DaemonTarget, opts: DrainOptions = {}): Promise<DaemonStatus> {
    this.drainCalls.push(opts);
    if (this.drainHandler) return this.drainHandler(target, opts);
    return makeDaemonStatus({ phase: "draining" });
  }

  async sleepAck(target: DaemonTarget, sequence: number): Promise<"acked" | "stale"> {
    this.sleepAckCalls.push(sequence);
    if (this.sleepAckHandler) return this.sleepAckHandler(target, sequence);
    return "acked";
  }

  async t3Environment(target: T3Target): Promise<T3EnvironmentDescriptor> {
    if (this.t3EnvHandler) return this.t3EnvHandler(target);
    return { environmentId: "env_1" };
  }
}

/** One capture the runtime started, which the test finishes by hand. */
type FakeCaptureRun = CaptureRequest & {
  finish(): void;
  fail(err?: Error): void;
};

/** Captures that run until the test finishes them, and record what happened in order. */
class FakeCaptures implements RuntimeCaptures {
  runs: FakeCaptureRun[] = [];
  events: string[] = [];
  committed = new Map<string, number>();
  removed: string[] = [];

  private resolvers: Array<(pending: { bytes: number; commit(): void; discard(): void }) => void> = [];

  /** Ends run `index` with this pending capture. */
  resolveWith(index: number, pending: { bytes: number; commit(): void; discard(): void }): void {
    this.resolvers[index]!(pending);
  }

  run(req: CaptureRequest) {
    return new Promise<{ bytes: number; commit(): void; discard(): void }>((resolve, reject) => {
      this.resolvers.push(resolve);
      this.runs.push({
        ...req,
        finish: () =>
          resolve({
            bytes: 10,
            commit: () => {
              this.events.push(`commit ${req.sequence}`);
              this.committed.set(req.machine.id, req.sequence);
            },
            discard: () => this.events.push(`discard ${req.sequence}`),
          }),
        fail: (err = new Error("capture failed")) => reject(err),
      });
    });
  }

  sequenceCalls: string[] = [];

  sequence(machineId: string): number | null {
    this.sequenceCalls.push(machineId);
    return this.committed.get(machineId) ?? null;
  }

  remove(machineId: string): void {
    this.removed.push(machineId);
    this.committed.delete(machineId);
  }
}

/** Lets the runtime's background capture work run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Bun.sleep(0);
}

type FakeTimer = { id: number; delayMs: number; fn: () => void; cleared: boolean };

function createFakeScheduler() {
  let nextId = 1;
  const timers: FakeTimer[] = [];
  return {
    timers,
    setTimer(fn: () => void, delayMs: number): unknown {
      const t: FakeTimer = { id: nextId++, delayMs, fn, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer(handle: unknown): void {
      (handle as FakeTimer).cleared = true;
    },
    activeTimers(): FakeTimer[] {
      return timers.filter((t) => !t.cleared);
    },
  };
}

describe("MachineRuntime", () => {
  let dir: string;
  let stateStore: StateStore;
  let secrets: MemorySecretStore;
  let cloud: FakeCloud;
  let daemon: FakeDaemon;
  let now: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-runtime-"));
    stateStore = new StateStore(dir);
    secrets = new MemorySecretStore();
    cloud = new FakeCloud();
    daemon = new FakeDaemon();
    now = 1_700_000_000_000;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeRuntime(overrides: Partial<ConstructorParameters<typeof MachineRuntime>[0]> = {}): MachineRuntime {
    return new MachineRuntime({
      cloud,
      daemon,
      secrets,
      stateStore,
      defaultT3Version: "0.1.10",
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      bootPollMs: 10,
      bootTimeoutMs: 500,
      stopWaitPollMs: 10,
      stopWaitTimeoutMs: 500,
      ...overrides,
    });
  }

  test("create provisions, checkpoints, stores secrets in Keychain only, keeps connect tokens in memory only", async () => {
    const runtime = makeRuntime();
    const view = await runtime.create({ name: "dev", size: "small" });

    expect(view.name).toBe("dev");
    expect(view.size).toBe("small");
    expect(view.power).toBe("running");
    expect(view.port).toBe(4773);
    expect(view.localUrl).toBe("http://127.0.0.1:4773");
    expect(view.t3Url).toBe("https://t3-1.modal.host");
    expect(view.environmentId).toBe("env_1");
    expect(view.imageCount).toBe(1);

    // Secrets live in Keychain.
    expect(await secrets.get(secretKeys.machineSecret(view.id))).toBe(`secret-${view.id}`);
    expect(await secrets.get(secretKeys.upstreamToken(view.id))).toBe("upstream-tok-1");

    // Connect tokens never enter Keychain, state.json, or MachineView.
    const stateText = readFileSync(stateStore.statePath, "utf8");
    expect(stateText).not.toContain("tok-t3-1");
    expect(stateText).not.toContain("tok-daemon-1");
    expect(stateText).not.toContain(`secret-${view.id}`);
    expect(stateText).not.toContain("upstream-tok-1");
    expect(JSON.stringify(view)).not.toContain("tok-t3-1");
    expect(JSON.stringify(view)).not.toContain("tok-daemon-1");
    expect(JSON.stringify([...secrets.items.values()])).not.toContain("tok-t3-1");

    // Checkpoint ran and image metadata mirrored locally.
    expect(cloud.checkpointCalls).toEqual([view.id]);
    expect(stateStore.load().machines[0]?.images).toHaveLength(1);
    expect(daemon.provisionCalls).toEqual([{ t3Version: "0.1.10", mintUpstream: true }]);
  });

  test("create persists machineSecret and local record immediately so a provision failure never orphans a sandbox", async () => {
    daemon.provisionHandler = async () => {
      throw new Error("provision exploded");
    };
    const runtime = makeRuntime();

    await expect(runtime.create({ name: "dev" })).rejects.toThrow(/provision exploded/);

    const saved = stateStore.load().machines;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe("dev");
    expect(await secrets.get(secretKeys.machineSecret(saved[0]!.id))).toBe(`secret-${saved[0]!.id}`);
  });

  test("create calls /provision a second time without mintUpstream when the first run triggers a daemon restart", async () => {
    let provCalls = 0;
    let statusCalls = 0;
    daemon.provisionHandler = async (_target, req) => {
      provCalls += 1;
      return req.mintUpstream ? { environmentId: "env_1", upstreamToken: "up-1" } : { environmentId: "env_1" };
    };
    daemon.statusHandler = async () => {
      statusCalls += 1;
      if (statusCalls === 1) {
        return makeDaemonStatus({ provisioned: null });
      }
      if (statusCalls === 2) {
        throw new DaemonRestartingError("restarting");
      }
      if (statusCalls === 3) {
        return makeDaemonStatus({ provisioned: null });
      }
      return makeDaemonStatus({ provisioned: { t3Version: "0.1.10", revision: "20" } });
    };

    const runtime = makeRuntime();
    await runtime.create({ name: "dev" });

    expect(provCalls).toBe(2);
    expect(daemon.provisionCalls).toEqual([
      { t3Version: "0.1.10", mintUpstream: true },
      { t3Version: "0.1.10", mintUpstream: false },
    ]);
  });

  test("create validates name and duplicate names, and propagates BudgetExceededError without writing local state", async () => {
    const runtime = makeRuntime();
    await expect(runtime.create({ name: "-bad" })).rejects.toThrow(MachineValidationError);
    await expect(runtime.create({ name: "UPPER" })).rejects.toThrow(MachineValidationError);
    await expect(runtime.create({ name: "dev", size: "giant" as Size })).rejects.toThrow(MachineValidationError);
    await expect(runtime.create({ name: "dev", t3Version: "not-a-version" })).rejects.toThrow(MachineValidationError);
    expect(stripConnectUrl("https://t3.modal.host/path/?_modal_connect_token=secret#frag")).toBe(
      "https://t3.modal.host/path",
    );

    cloud.onCreate = async () => {
      throw new BudgetExceededError(21, 20, "over budget");
    };
    await expect(runtime.create({ name: "dev" })).rejects.toThrow(BudgetExceededError);
    expect(stateStore.load().machines).toEqual([]);
    expect(secrets.items.size).toBe(0);

    cloud.onCreate = undefined;
    await runtime.create({ name: "dev" });
    await expect(runtime.create({ name: "dev" })).rejects.toThrow(MachineValidationError);
  });

  test("wake wakes a sleeping machine, verifies T3 environment id, keeps connect tokens in memory, and posts /activity", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);
    daemon.activityCalls = 0;

    const woken = await runtime.wake("dev");
    expect(woken.power).toBe("running");
    expect(woken.t3Url).toMatch(/^https:\/\/t3-wake-/);
    expect(daemon.activityCalls).toBe(1);
    expect(readFileSync(stateStore.statePath, "utf8")).not.toContain("tok-t3-wake");
  });

  test("wake reprovisions without mintUpstream when daemon provisioned version or revision is stale", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);
    daemon.provisionCalls = [];

    let statusCall = 0;
    daemon.statusHandler = async () => {
      statusCall += 1;
      if (statusCall === 1) {
        return makeDaemonStatus({ provisioned: { t3Version: "0.1.10", revision: "19" } });
      }
      return makeDaemonStatus({ provisioned: { t3Version: "0.1.10", revision: "20" } });
    };

    await runtime.wake("dev");
    expect(daemon.provisionCalls).toEqual([{ t3Version: "0.1.10", mintUpstream: false }]);
  });

  test("wake coalesces 2 concurrent wakes for the same machine into 1 shared operation", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);

    let releaseOp!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseOp = resolve;
    });
    cloud.onWaitOp = async (opId) => {
      await gate;
      return cloud.op(opId);
    };

    const p1 = runtime.wake("dev");
    const p2 = runtime.wake("dev");
    releaseOp();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(cloud.wakeCalls).toHaveLength(1);
    expect(r1.sandboxId).toBe(r2.sandboxId);
    expect(r1.power).toBe("running");
  });

  test("wake lets a concurrent force wake proceed when an in-flight non-forced wake fails with BudgetExceededError", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);

    let rejectBudget!: () => void;
    const budgetGate = new Promise<void>((resolve) => {
      rejectBudget = resolve;
    });
    cloud.onWake = async (machineId, force) => {
      if (!force) {
        await budgetGate;
        throw new BudgetExceededError(22, 20, "over budget");
      }
      const m = cloud.machines.get(machineId)!;
      const running = { ...m, power: "running" as const, sandboxId: "sb-forced", endpoints: makeEndpoints("forced") };
      cloud.machines.set(machineId, running);
      return { status: "running", machine: running };
    };

    const nonForced = runtime.wake("dev", { force: false });
    const forced = runtime.wake("dev", { force: true });
    rejectBudget();

    await expect(nonForced).rejects.toThrow(BudgetExceededError);
    const woken = await forced;
    expect(woken.power).toBe("running");
    expect(woken.sandboxId).toBe("sb-forced");
  });

  test("wake never escalates a second non-forced wake to force when an in-flight wake hits BudgetExceededError", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cloud.onWake = async (_machineId, force) => {
      expect(force).toBe(false);
      await gate;
      throw new BudgetExceededError(22, 20, "over budget");
    };

    const p1 = runtime.wake("dev", { force: false });
    const p2 = runtime.wake("dev", { force: false });
    const settled = Promise.allSettled([p1, p2]);
    release();
    const [r1, r2] = await settled;
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect((r1 as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceededError);
    expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceededError);
    expect(cloud.wakeCalls).toEqual([{ machineId: created.id, force: false }]);
  });

  test("wake waits for a stopping machine to reach stopped on 409 busy, then starts a fresh wake", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const m = cloud.machines.get(created.id)!;
    cloud.machines.set(created.id, { ...m, power: "stopping" });

    let statusReads = 0;
    cloud.onStatus = async (id) => {
      statusReads += 1;
      const cur = cloud.machines.get(id)!;
      if (statusReads >= 2 && cur.power === "stopping") {
        const stopped = { ...cur, power: "stopped" as const, sandboxId: null, endpoints: null };
        cloud.machines.set(id, stopped);
        return stopped;
      }
      return cur;
    };

    const woken = await runtime.wake("dev");
    expect(woken.power).toBe("running");
    expect(cloud.wakeCalls).toHaveLength(2);
  });

  test("wake returns immediately without a second wake op when a stopping machine returns to running", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const m = cloud.machines.get(created.id)!;
    cloud.machines.set(created.id, { ...m, power: "stopping" });

    let statusReads = 0;
    cloud.onStatus = async (id) => {
      statusReads += 1;
      const cur = cloud.machines.get(id)!;
      if (statusReads >= 2 && cur.power === "stopping") {
        const backRunning = { ...cur, power: "running" as const };
        cloud.machines.set(id, backRunning);
        return backRunning;
      }
      return cur;
    };

    const woken = await runtime.wake("dev");
    expect(woken.power).toBe("running");
    expect(cloud.wakeCalls).toHaveLength(1);
  });

  test("wake recovers when a sleep starts mid-wake and ends the sandbox before T3 answers", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);

    let envAttempts = 0;
    daemon.t3EnvHandler = async () => {
      envAttempts += 1;
      if (envAttempts === 1) {
        const cur = cloud.machines.get(created.id)!;
        cloud.machines.set(created.id, { ...cur, power: "stopped", sandboxId: null, endpoints: null });
        throw new SandboxEndedError("sandbox ended mid-wake");
      }
      return { environmentId: "env_1" };
    };

    const woken = await runtime.wake("dev");
    expect(woken.power).toBe("running");
    expect(cloud.wakeCalls).toHaveLength(2);
  });

  test("delete refuses while an agent works or daemon is unreachable unless anyway is true, and allows waiting-on-person threads", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });

    // Working thread blocks delete.
    daemon.statusHandler = async () => makeDaemonStatus({ workingThreads: 1, busy: true });
    await expect(runtime.delete("dev")).rejects.toThrow(AgentWorkingError);
    expect(cloud.deleteCalls).toEqual([]);

    // Working subagent blocks delete.
    daemon.statusHandler = async () => makeDaemonStatus({ workingSubagents: 1, busy: true });
    await expect(runtime.delete("dev")).rejects.toThrow(AgentWorkingError);

    // agentsUnknown blocks delete.
    daemon.statusHandler = async () => makeDaemonStatus({ agentsUnknown: true, busy: true });
    await expect(runtime.delete("dev")).rejects.toThrow(AgentWorkingError);

    // Unreachable daemon blocks delete without --anyway.
    daemon.statusHandler = async () => {
      throw new Error("connection refused");
    };
    await expect(runtime.delete("dev")).rejects.toThrow(AgentWorkingError);

    // Waiting on person (0 working threads/subagents, agentsUnknown false) allows delete without --anyway.
    daemon.statusHandler = async () => makeDaemonStatus({ waitingThreads: 2, workingThreads: 0, workingSubagents: 0 });
    await runtime.delete("dev");
    expect(cloud.deleteCalls).toEqual([created.id]);
  });

  test("delete with anyway removes controller machine, Keychain secrets and proxy tokens, capture dir and retires localhost port", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const capDir = stateStore.capturePath(created.id);
    mkdirSync(capDir, { recursive: true });
    writeFileSync(join(capDir, "snap.json"), "{}");

    await secrets.set(secretKeys.proxyTokens(created.id), JSON.stringify(["a".repeat(64)]));
    daemon.statusHandler = async () => makeDaemonStatus({ workingThreads: 2, busy: true });

    await runtime.delete("dev", { anyway: true });

    expect(cloud.deleteCalls).toEqual([created.id]);
    expect(await secrets.get(secretKeys.machineSecret(created.id))).toBeNull();
    expect(await secrets.get(secretKeys.upstreamToken(created.id))).toBeNull();
    expect(await secrets.get(secretKeys.proxyTokens(created.id))).toBeNull();
    expect(existsSync(capDir)).toBe(false);
    expect(stateStore.load().machines).toEqual([]);
    expect(stateStore.load().retiredPorts).toEqual([4773]);
  });

  test("delete preserves local state and Keychain if controller delete fails, and cleans up if controller returns 404", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await cloud.terminate(created.id);

    cloud.onDelete = async () => {
      throw new BadGatewayError("delete_failed", "sandbox stuck");
    };
    await expect(runtime.delete("dev")).rejects.toThrow(BadGatewayError);
    expect(stateStore.load().machines).toHaveLength(1);
    expect(await secrets.get(secretKeys.machineSecret(created.id))).not.toBeNull();

    // If controller says 404 not_found, local state and secrets are cleaned up.
    cloud.onDelete = async () => {
      throw new NotFoundError("already gone");
    };
    await runtime.delete("dev");
    expect(stateStore.load().machines).toEqual([]);
    expect(await secrets.get(secretKeys.machineSecret(created.id))).toBeNull();
    expect(stateStore.load().retiredPorts).toEqual([4773]);
  });

  test("polling uses 60 s when settled, 5 s when changing state, polls running daemons every 5 s, refreshes on 401 and refreshes controller on 404", async () => {
    const scheduler = createFakeScheduler();
    const runtime = makeRuntime({
      setTimer: scheduler.setTimer,
      clearTimer: scheduler.clearTimer,
    });
    const created = await runtime.create({ name: "dev" });

    // Start polling while settled (running).
    runtime.startPolling();
    await runtime.pollControllerOnce();
    expect(scheduler.activeTimers().map((t) => t.delayMs)).toContain(SETTLED_POLL_MS);
    expect(scheduler.activeTimers().map((t) => t.delayMs)).toContain(DAEMON_POLL_MS);

    // Move machine to starting -> next controller poll switches to 5 s.
    const cur = cloud.machines.get(created.id)!;
    cloud.machines.set(created.id, { ...cur, power: "starting" });
    await runtime.pollControllerOnce();
    expect(scheduler.activeTimers().map((t) => t.delayMs)).toContain(TRANSITION_POLL_MS);
    expect(scheduler.activeTimers().map((t) => t.delayMs)).not.toContain(SETTLED_POLL_MS);

    // Back to running -> daemon poll derives standby and refreshes tokens on Modal 401.
    cloud.machines.set(created.id, { ...cur, power: "running" });
    await runtime.pollControllerOnce();
    daemon.statusHandler = async (target) => {
      if (target.onTokenExpired && cloud.endpointsCalls.length === 0) {
        await target.onTokenExpired();
      }
      return makeDaemonStatus({ phase: "standby" });
    };
    await runtime.pollDaemonsOnce();
    expect(cloud.endpointsCalls).toEqual([created.id]);
    expect(runtime.get("dev").power).toBe("standby");

    // Modal 404 during daemon poll triggers an immediate controller poll.
    const listBefore = cloud.listCalls;
    daemon.statusHandler = async () => {
      throw new SandboxEndedError("Sandbox not found");
    };
    await runtime.pollDaemonsOnce();
    expect(cloud.listCalls).toBe(listBefore + 1);

    // Controller dropping a locally known machine marks it missing.
    cloud.machines.delete(created.id);
    await runtime.pollControllerOnce();
    expect(runtime.get("dev").power).toBe("missing");

    runtime.stopPolling();
    expect(scheduler.activeTimers()).toEqual([]);
  });

  test("resolves machines by name or id and throws MachineNotFoundError for unknown machines", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    expect(runtime.get("dev").id).toBe(created.id);
    expect(runtime.get(created.id).name).toBe("dev");
    expect(() => runtime.get("nope")).toThrow(MachineNotFoundError);
  });

  test("daemonTarget gives a machine's daemon endpoint and Keychain secret, and refuses a machine it can't reach", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const target = await runtime.daemonTarget("dev");
    expect(target.endpoint.url).toMatch(/^https:\/\/daemon-/);
    expect(target.machineSecret).toBe(`secret-${created.id}`);
    expect((await runtime.daemonTarget(created.id)).machineSecret).toBe(`secret-${created.id}`);
    await expect(runtime.daemonTarget("nope")).rejects.toThrow(MachineNotFoundError);

    // A runtime that never saw the machine running holds no endpoint for it.
    await expect(makeRuntime().daemonTarget("dev")).rejects.toThrow(/no in-memory daemon endpoint/);
    await secrets.delete(secretKeys.machineSecret(created.id));
    await expect(runtime.daemonTarget("dev")).rejects.toThrow(/machine secret .* is missing/);
  });

  test("t3Upstream gives a running machine's T3 endpoint and upstream token, and calls any other machine asleep", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });

    const upstream = await runtime.t3Upstream(created.id);
    expect(upstream.endpoint.url).toMatch(/^https:\/\/t3-/);
    expect(upstream.endpoint.token).not.toBe("");
    expect(upstream.upstreamToken).toBe((await secrets.get(secretKeys.upstreamToken(created.id)))!);
    await expect(runtime.t3Upstream("nope")).rejects.toThrow(MachineNotFoundError);

    // A runtime that never saw the machine running can't reach it either.
    const fresh = makeRuntime().t3Upstream(created.id);
    await expect(fresh).rejects.toThrow(MachineAsleepError);
    await expect(fresh).rejects.toThrow('dev is asleep. Run "t3modal wake dev", then try again.');

    await cloud.terminate(created.id);
    await runtime.pollControllerOnce();
    await expect(runtime.t3Upstream(created.id)).rejects.toThrow(MachineAsleepError);
  });

  test("t3Upstream's refresh fetches a new connect token that the next t3Upstream gives", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const before = await runtime.t3Upstream(created.id);
    cloud.endpointsCalls = [];

    const refreshed = await before.refresh();

    expect(cloud.endpointsCalls).toEqual([created.id]);
    expect(refreshed.endpoint).toEqual(cloud.machines.get(created.id)!.endpoints!.t3);
    expect(refreshed.endpoint.token).not.toBe(before.endpoint.token);
    expect(refreshed.upstreamToken).toBe(before.upstreamToken);
    const after = await runtime.t3Upstream(created.id);
    expect(after.endpoint).toEqual(refreshed.endpoint);
  });

  test("3 refreshes that arrive together make 1 call to the controller's endpoints route", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const stale = await runtime.t3Upstream(created.id);
    cloud.endpointsCalls = [];

    const refreshed = await Promise.all([stale.refresh(), stale.refresh(), stale.refresh()]);

    expect(cloud.endpointsCalls).toEqual([created.id]);
    const tokens = new Set(refreshed.map((upstream) => upstream.endpoint.token));
    expect([...tokens]).toEqual([cloud.machines.get(created.id)!.endpoints!.t3.token]);
    // A refresh that starts after the shared one ended asks the controller again.
    await refreshed[0]!.refresh();
    expect(cloud.endpointsCalls).toEqual([created.id, created.id]);
  });

  test("a refresh holding a token the runtime already replaced answers the current endpoint without calling the controller", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const stale = await runtime.t3Upstream(created.id);
    const first = await stale.refresh();
    cloud.endpointsCalls = [];

    const late = await stale.refresh();

    expect(cloud.endpointsCalls).toEqual([]);
    expect(late.endpoint).toEqual(first.endpoint);
  });

  test("a check against a machine running at the same URLs answers same", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const upstream = await runtime.t3Upstream(created.id);
    cloud.statusCalls = 0;

    expect(await upstream.check()).toEqual({ state: "same" });
    expect(cloud.statusCalls).toBe(1);
  });

  test("a check after a wake from elsewhere answers moved with the new URLs, and the next t3Upstream gives them", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const old = await runtime.t3Upstream(created.id);
    // Another laptop or the timer slept and woke the machine, so this runtime still holds the old URLs.
    const woken = makeEndpoints("woken");
    cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, sandboxId: "sb-woken", endpoints: woken });

    const result = await old.check();

    expect(result.state).toBe("moved");
    const moved = result.state === "moved" ? result.upstream : null;
    expect(moved?.endpoint).toEqual(woken.t3);
    expect(moved?.upstreamToken).toBe(old.upstreamToken);
    expect((await runtime.t3Upstream(created.id)).endpoint).toEqual(woken.t3);
  });

  test("a check against a starting machine answers starting, and the next t3Upstream throws MachineStartingError from memory", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const old = await runtime.t3Upstream(created.id);
    cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "starting", sandboxId: null, endpoints: null });

    expect(await old.check()).toEqual({ state: "starting" });

    cloud.statusCalls = 0;
    const next = runtime.t3Upstream(created.id);
    await expect(next).rejects.toThrow(MachineStartingError);
    await expect(next).rejects.toThrow("dev is waking. Try again in a moment.");
    expect(cloud.statusCalls).toBe(0);
  });

  test.each([["stopping"], ["stopped"]] as const)(
    "a check against a %s machine answers asleep, forgets the URLs, and the next t3Upstream throws MachineAsleepError from memory",
    async (power) => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });
      const old = await runtime.t3Upstream(created.id);
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power, endpoints: null });

      expect(await old.check()).toEqual({ state: "asleep" });

      cloud.statusCalls = 0;
      await expect(runtime.t3Upstream(created.id)).rejects.toThrow(MachineAsleepError);
      expect(cloud.statusCalls).toBe(0);
      expect(cloud.endpointsCalls).toEqual([]);
    },
  );

  test("a refresh that keeps the URL and changes only the token still counts as replaced for a late refresh", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const stale = await runtime.t3Upstream(created.id);
    let seq = 0;
    cloud.onEndpoints = async (machineId) => {
      const m = cloud.machines.get(machineId)!;
      seq += 1;
      const t3 = { url: m.endpoints!.t3.url, token: `same-url-token-${seq}` };
      const refreshed = { ...m, endpoints: { ...m.endpoints!, t3 } };
      cloud.machines.set(machineId, refreshed);
      return refreshed;
    };

    const first = await stale.refresh();
    const late = await stale.refresh();

    expect(first.endpoint).toEqual({ url: stale.endpoint.url, token: "same-url-token-1" });
    expect(late.endpoint).toEqual(first.endpoint);
    expect(cloud.endpointsCalls).toEqual([created.id]);
  });

  test("3 checks that arrive together make 1 call to the controller's status route", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const old = await runtime.t3Upstream(created.id);
    cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, endpoints: makeEndpoints("woken") });
    cloud.statusCalls = 0;

    const results = await Promise.all([old.check(), old.check(), old.check()]);

    expect(cloud.statusCalls).toBe(1);
    expect(results.map((r) => r.state)).toEqual(["moved", "moved", "moved"]);
    // A check that starts after the shared one ended asks the controller again.
    await old.check();
    expect(cloud.statusCalls).toBe(2);
  });

  test("a refresh the controller answers 409 not_running forgets the URLs, and the next t3Upstream throws MachineAsleepError", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const old = await runtime.t3Upstream(created.id);
    cloud.onEndpoints = async () => {
      throw new ConflictError("not_running", "machine is stopped");
    };

    await expect(old.refresh()).rejects.toThrow(MachineAsleepError);
    await expect(runtime.t3Upstream(created.id)).rejects.toThrow(MachineAsleepError);
  });

  test("a refresh the controller answers 409 busy keeps the URLs and passes the error on", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const old = await runtime.t3Upstream(created.id);
    cloud.onEndpoints = async () => {
      throw new ConflictError("busy", "machine is starting");
    };

    await expect(old.refresh()).rejects.toThrow(ConflictError);
    expect((await runtime.t3Upstream(created.id)).endpoint).toEqual(old.endpoint);
  });

  test("replaceT3TokenForTest makes the runtime hold the given connect token until a refresh", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const before = await runtime.t3Upstream(created.id);

    runtime.replaceT3TokenForTest(created.id, "stale-token");

    const stale = await runtime.t3Upstream(created.id);
    expect(stale.endpoint).toEqual({ url: before.endpoint.url, token: "stale-token" });
    cloud.endpointsCalls = [];
    await stale.refresh();
    expect(cloud.endpointsCalls).toEqual([created.id]);
    expect(() => makeRuntime().replaceT3TokenForTest(created.id, "x")).toThrow(/no in-memory T3 endpoint/);
  });

  test("t3Upstream refuses a running machine whose upstream token is missing", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    await secrets.delete(secretKeys.upstreamToken(created.id));

    await expect(runtime.t3Upstream(created.id)).rejects.toThrow(/upstream T3 token for dev is missing/);
  });

  test("60 s controller polling is not starved by 5 s daemon polling and overlapping polls serialize", async () => {
    type Scheduled = { fireAt: number; delayMs: number; fn: () => void; cleared: boolean };
    const queue: Scheduled[] = [];
    const runtime = makeRuntime({
      setTimer: (fn, delayMs) => {
        const entry: Scheduled = { fireAt: now + delayMs, delayMs, fn, cleared: false };
        queue.push(entry);
        return entry;
      },
      clearTimer: (handle) => {
        (handle as Scheduled).cleared = true;
      },
    });
    await runtime.create({ name: "dev" });
    cloud.listCalls = 0;
    daemon.statusCalls = 0;

    runtime.startPolling();

    // Advance virtual clock across 60 s in 5 s steps, firing due timers and flushing microtasks.
    for (let step = 0; step < 12; step += 1) {
      now += DAEMON_POLL_MS;
      const due = queue.filter((t) => !t.cleared && t.fireAt <= now);
      for (const t of due) {
        t.cleared = true;
        t.fn();
      }
      await Bun.sleep(0);
      await Bun.sleep(0);
    }

    expect(daemon.statusCalls).toBe(12);
    expect(cloud.listCalls).toBe(1);

    // When daemon reports draining, controller timer switches to 5 s cadence.
    daemon.statusHandler = async () => makeDaemonStatus({ phase: "draining" });
    await runtime.pollDaemonsOnce();
    const activeControllerDelays = queue.filter((t) => !t.cleared).map((t) => t.delayMs);
    expect(activeControllerDelays).toEqual([TRANSITION_POLL_MS, DAEMON_POLL_MS]);

    runtime.stopPolling();

    // Overlapping pollControllerOnce calls serialize into 1 cloud.list call.
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const origList = cloud.list.bind(cloud);
    let gatedListCalls = 0;
    cloud.list = async (knownIds) => {
      gatedListCalls += 1;
      await listGate;
      return origList(knownIds);
    };
    const p1 = runtime.pollControllerOnce();
    const p2 = runtime.pollControllerOnce();
    releaseList();
    await Promise.all([p1, p2]);
    expect(gatedListCalls).toBe(1);

    // Overlapping pollDaemonsOnce calls serialize into 1 daemon.status call.
    let releaseDaemon!: () => void;
    const daemonGate = new Promise<void>((resolve) => {
      releaseDaemon = resolve;
    });
    let gatedDaemonCalls = 0;
    daemon.statusHandler = async () => {
      gatedDaemonCalls += 1;
      await daemonGate;
      return makeDaemonStatus();
    };
    const d1 = runtime.pollDaemonsOnce();
    const d2 = runtime.pollDaemonsOnce();
    releaseDaemon();
    await Promise.all([d1, d2]);
    expect(gatedDaemonCalls).toBe(1);
  });

  test("create and wake retry follow-up POST /provision on DaemonRestartingError and transient transport errors", async () => {
    let provAttempt = 0;
    let statusAttempt = 0;
    daemon.provisionHandler = async (_target, req) => {
      provAttempt += 1;
      if (req.mintUpstream) {
        return { environmentId: "env_1", upstreamToken: "up-1" };
      }
      if (provAttempt === 2) {
        throw new DaemonRestartingError("daemon restarting for new bundle");
      }
      if (provAttempt === 3) {
        throw new Error("connection reset while daemon restarted");
      }
      return { environmentId: "env_1" };
    };
    daemon.statusHandler = async () => {
      statusAttempt += 1;
      if (statusAttempt <= 4) {
        return makeDaemonStatus({ provisioned: null });
      }
      return makeDaemonStatus({ provisioned: { t3Version: "0.1.10", revision: "20" } });
    };

    const runtime = makeRuntime({ bootTimeoutMs: 500, bootPollMs: 10 });
    const created = await runtime.create({ name: "dev" });
    expect(created.power).toBe("running");
    expect(provAttempt).toBe(4);

    // Same resilience on wake when daemon reports stale revision and returns 503 restarting once.
    await cloud.terminate(created.id);
    let wakeProv = 0;
    let wakeStatus = 0;
    daemon.provisionHandler = async () => {
      wakeProv += 1;
      if (wakeProv === 1) {
        throw new DaemonRestartingError("restarting");
      }
      return { environmentId: "env_1" };
    };
    daemon.statusHandler = async () => {
      wakeStatus += 1;
      if (wakeStatus <= 2) {
        return makeDaemonStatus({ provisioned: { t3Version: "0.1.10", revision: "19" } });
      }
      return makeDaemonStatus({ provisioned: { t3Version: "0.1.10", revision: "20" } });
    };

    const woken = await runtime.wake("dev");
    expect(woken.power).toBe("running");
    expect(wakeProv).toBe(2);
  });

  test("concurrent create calls with the same name reject the duplicate synchronously and release on failure", async () => {
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let failFirst = false;
    let rawCalls = 0;
    cloud.onCreate = async (req) => {
      rawCalls += 1;
      await gate;
      if (failFirst) {
        throw new Error("boom");
      }
      const id = `m_${rawCalls}`;
      const opId = `op_${rawCalls}`;
      cloud.machines.set(id, makeControllerMachine({ id, name: req.name, size: req.size }));
      cloud.ops.set(opId, { id: opId, kind: "create", machineId: id, status: "done", error: null });
      return { id, opId, machineSecret: `sec-${id}` };
    };

    const runtime = makeRuntime();
    const first = runtime.create({ name: "dev" });
    await expect(runtime.create({ name: "dev" })).rejects.toThrow(MachineValidationError);
    expect(rawCalls).toBe(1);

    failFirst = true;
    releaseCreate();
    await expect(first).rejects.toThrow(/boom/);

    // Name reservation was released after failure, so a new create succeeds.
    cloud.onCreate = undefined;
    const created = await runtime.create({ name: "dev" });
    expect(created.name).toBe("dev");
  });

  test("lifecycle races: delete during create/poll never orphans secrets or resurrects state, and wake rejects during active create", async () => {
    let releaseProvision!: () => void;
    const provGate = new Promise<void>((resolve) => {
      releaseProvision = resolve;
    });
    let provisionStarted!: () => void;
    const provEntered = new Promise<void>((resolve) => {
      provisionStarted = resolve;
    });
    daemon.provisionHandler = async () => {
      provisionStarted();
      await provGate;
      return { environmentId: "env_late", upstreamToken: "late-upstream-secret" };
    };

    const runtime = makeRuntime();
    const creating = runtime.create({ name: "dev" });
    await provEntered;

    // Wake while create is still active gets ConflictError("busy").
    await expect(runtime.wake("dev")).rejects.toThrow(ConflictError);

    // Delete runs with anyway while create is mid-provision.
    const savedId = stateStore.load().machines[0]!.id;
    await runtime.delete("dev", { anyway: true });

    // Now provision resolves; create must abort without writing upstreamToken or resurrecting state.json.
    releaseProvision();
    await expect(creating).rejects.toThrow(MachineNotFoundError);
    expect(await secrets.get(secretKeys.upstreamToken(savedId))).toBeNull();
    expect(await secrets.get(secretKeys.machineSecret(savedId))).toBeNull();
    expect(stateStore.load().machines).toEqual([]);

    // Delete racing with an in-flight pollControllerOnce must not repopulate deleted machine endpoints or state.
    daemon.provisionHandler = undefined;
    const m2 = await runtime.create({ name: "two" });
    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let listEntered!: () => void;
    const listStarted = new Promise<void>((resolve) => {
      listEntered = resolve;
    });
    const staleSnapshot = makeControllerMachine({ id: m2.id, name: "two", power: "stopping" });
    cloud.list = async () => {
      listEntered();
      await listGate;
      return { machines: [staleSnapshot], missingIds: [] };
    };

    const polling = runtime.pollControllerOnce();
    await listStarted;
    // Pause delete while deleting Keychain secrets (before stateStore.deleteMachine runs) to prove deletedIds guards the async gap.
    let releaseSecretDel!: () => void;
    const secretDelGate = new Promise<void>((resolve) => {
      releaseSecretDel = resolve;
    });
    const origSecretDelete = secrets.delete.bind(secrets);
    let secretDelHit = false;
    let secretDelStarted!: () => void;
    const secretDelEntered = new Promise<void>((resolve) => {
      secretDelStarted = resolve;
    });
    secrets.delete = async (key: string) => {
      if (!secretDelHit) {
        secretDelHit = true;
        secretDelStarted();
        await secretDelGate;
      }
      return origSecretDelete(key);
    };
    const deleting = runtime.delete("two", { anyway: true });
    await secretDelEntered;
    releaseList();
    await polling;
    // Even before delete finishes secret/state cleanup, deletedIds blocks stale polling from marking it stopping.
    expect(runtime.controllerPollIntervalMs()).toBe(SETTLED_POLL_MS);
    releaseSecretDel();
    await deleting;
    secrets.delete = origSecretDelete;

    // A stale poll arriving after delete completes also must not repopulate controllerStates.
    cloud.list = async () => ({ machines: [staleSnapshot], missingIds: [] });
    await runtime.pollControllerOnce();

    expect(stateStore.load().machines).toEqual([]);
    expect(() => runtime.get("two")).toThrow(MachineNotFoundError);
    // Deleted stopping snapshot must not remain in controllerStates or keep polling at 5 s.
    expect(runtime.controllerPollIntervalMs()).toBe(SETTLED_POLL_MS);

    // Delete racing with an in-flight wake aborts wake cleanly without repopulating state or endpoints.
    cloud.list = async (knownIds = []) => {
      const list = [...cloud.machines.values()];
      const ids = new Set(list.map((m) => m.id));
      return { machines: list, missingIds: [...new Set(knownIds)].filter((id) => !ids.has(id)) };
    };
    const m3 = await runtime.create({ name: "three" });
    await cloud.terminate(m3.id);
    let releaseWake!: () => void;
    const wakeGate = new Promise<void>((resolve) => {
      releaseWake = resolve;
    });
    let wakeEntered!: () => void;
    const wakeStarted = new Promise<void>((resolve) => {
      wakeEntered = resolve;
    });
    cloud.onWake = async (id) => {
      wakeEntered();
      await wakeGate;
      return { status: "running", machine: makeControllerMachine({ id, name: "three" }) };
    };

    const waking = runtime.wake("three");
    await wakeStarted;
    await runtime.delete("three", { anyway: true });
    releaseWake();
    await expect(waking).rejects.toThrow(MachineNotFoundError);
    expect(stateStore.load().machines).toEqual([]);
  });

  test("updating environmentId reloads the latest LocalMachineRecord so concurrent image updates are preserved", async () => {
    const runtime = makeRuntime();
    daemon.provisionHandler = async () => {
      // Simulate a concurrent controller poll saving an image to state.json while /provision ran.
      const current = stateStore.load().machines[0]!;
      stateStore.upsertMachine({
        ...current,
        images: [{ id: "im-concurrent", kind: "checkpoint", takenAt: 1_700_000_000_500 }],
      });
      return { environmentId: "env_fresh", upstreamToken: "up-1" };
    };
    // Skip adding another image in fake checkpoint so we can verify im-concurrent survived.
    cloud.checkpoint = async (machineId: string) => {
      const opId = "op_cp_noop";
      cloud.ops.set(opId, { id: opId, kind: "checkpoint", machineId, status: "done", error: null });
      return { opId };
    };
    cloud.onStatus = async (machineId: string) => {
      const m = cloud.machines.get(machineId)!;
      const localImages = stateStore.load().machines.find((x) => x.id === machineId)?.images ?? [];
      return { ...m, images: localImages };
    };

    await runtime.create({ name: "dev" });
    const record = stateStore.load().machines[0]!;
    expect(record.environmentId).toBe("env_fresh");
    expect(record.images.map((i) => i.id)).toEqual(["im-concurrent"]);
  });

  describe("sleep", () => {
    test("sleeps an idle running machine by draining with wakeAfter false and waiting until stopped", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });

      let polls = 0;
      cloud.onStatus = async (id) => {
        polls += 1;
        const m = cloud.machines.get(id)!;
        if (polls === 1) return m;
        if (polls === 2) return { ...m, power: "running" };
        if (polls === 3) return { ...m, power: "stopping" };
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "draining" });

      const slept = await runtime.sleep("dev");
      expect(slept.power).toBe("stopped");
      expect(slept.sandboxId).toBeNull();
      expect(daemon.drainCalls).toEqual([{ wakeAfter: false }]);
      expect(polls).toBe(4);
    });

    test("sleeping an already stopped machine returns stopped without calling the daemon", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });
      await cloud.terminate(created.id);

      const slept = await runtime.sleep("dev");
      expect(slept.power).toBe("stopped");
      expect(daemon.drainCalls).toEqual([]);
    });

    test("sleeping a machine that is already stopping on controller or quiescing on daemon joins and waits until stopped", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });

      let polls = 0;
      cloud.onStatus = async (id) => {
        polls += 1;
        const m = cloud.machines.get(id)!;
        if (polls <= 2) return { ...m, power: "stopping" };
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      const sleptFromStopping = await runtime.sleep("dev");
      expect(sleptFromStopping.power).toBe("stopped");
      expect(daemon.drainCalls).toEqual([]);

      // Now test joining when daemon is already quiescing and returns 409 busy.
      cloud.onStatus = undefined;
      cloud.machines.set(created.id, makeControllerMachine({ id: created.id, name: "dev", power: "running" }));
      let statusPolls = 0;
      cloud.onStatus = async (id) => {
        statusPolls += 1;
        const m = cloud.machines.get(id)!;
        if (statusPolls <= 2) return m;
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      daemon.drainHandler = async () => {
        throw new DaemonBusyError("already quiescing");
      };
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "quiescing" });

      const sleptFromQuiescing = await runtime.sleep("dev");
      expect(sleptFromQuiescing.power).toBe("stopped");
    });

    test("sleeping a working machine fails with 409 busy when daemon rejects drain while active", async () => {
      const runtime = makeRuntime();
      await runtime.create({ name: "dev" });
      daemon.drainHandler = async () => {
        throw new DaemonBusyError("agent working");
      };
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", busy: true, workingThreads: 1 });

      try {
        await runtime.sleep("dev");
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictError);
        expect((e as ConflictError).code).toBe("busy");
        expect((e as ConflictError).message).toBe("dev was working, for example right after the last action or because an agent or a process was busy. The sleep was not done, and nothing was lost.");
      }
    });

    test("sleeping a starting machine fails with 409 busy without calling daemon", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "starting" });

      try {
        await runtime.sleep("dev");
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictError);
        expect((e as ConflictError).code).toBe("busy");
      }
      expect(daemon.drainCalls).toEqual([]);
    });

    test("sleeping fails with 409 sleep_cancelled when activity cancels drain back to active", async () => {
      const runtime = makeRuntime();
      await runtime.create({ name: "dev" });
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", busy: true });

      try {
        await runtime.sleep("dev");
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictError);
        expect((e as ConflictError).code).toBe("sleep_cancelled");
        expect((e as ConflictError).message).toBe("dev was working, for example right after the last action or because an agent or a process was busy. The sleep was not done, and nothing was lost.");
      }
    });

    test("sleeping succeeds when sandbox ends right before or during drain", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });
      daemon.drainHandler = async () => {
        throw new SandboxEndedError("sandbox ended");
      };
      let polls = 0;
      cloud.onStatus = async (id) => {
        polls += 1;
        const m = cloud.machines.get(id)!;
        if (polls === 1) return m;
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };

      const slept = await runtime.sleep("dev");
      expect(slept.power).toBe("stopped");
    });

    test("sleeping throws MachineNotFoundError if machine is deleted while waiting and polls at 5 s", async () => {
      const sched = createFakeScheduler();
      const runtime = new MachineRuntime({
        cloud,
        daemon,
        secrets,
        stateStore,
        clock: () => now,
        sleep: async (ms) => {
          now += ms;
          await Promise.resolve();
        },
        setTimer: sched.setTimer,
        clearTimer: sched.clearTimer,
        sleepWaitPollMs: 10,
      });
      await runtime.create({ name: "dev" });
      runtime.startPolling();
      expect(runtime.controllerPollIntervalMs()).toBe(SETTLED_POLL_MS);

      let observedInterval = 0;
      let statusCalls = 0;
      cloud.onStatus = async (id) => {
        statusCalls += 1;
        if (statusCalls === 1) {
          // Checked before daemon.drain sets phase=draining, proving transitioningCounts drives 5 s polling.
          observedInterval = runtime.controllerPollIntervalMs();
        }
        if (statusCalls === 2) {
          await runtime.delete("dev", { anyway: true });
        }
        return cloud.machines.get(id) ?? makeControllerMachine({ id, name: "dev", power: "stopping" });
      };
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "draining" });

      await expect(runtime.sleep("dev")).rejects.toThrow(MachineNotFoundError);
      expect(observedInterval).toBe(TRANSITION_POLL_MS);
      runtime.stopPolling();
    });

    test("sleeping rejects immediately when a wake is already in flight locally, cancels on standby or starting, and times out cleanly", async () => {
      const runtime = new MachineRuntime({
        cloud,
        daemon,
        secrets,
        stateStore,
        clock: () => now,
        sleep: async (ms) => {
          now += ms;
          await Promise.resolve();
        },
        sleepWaitPollMs: 10,
        sleepWaitTimeoutMs: 30,
      });
      const created = await runtime.create({ name: "dev" });
      await cloud.terminate(created.id);

      // Concurrent wake in flight blocks sleep before cloud.status.
      let releaseWake!: () => void;
      const wakeGate = new Promise<void>((r) => {
        releaseWake = r;
      });
      let wakeEntered!: () => void;
      const wakeStarted = new Promise<void>((r) => {
        wakeEntered = r;
      });
      cloud.onWake = async (id) => {
        wakeEntered();
        await wakeGate;
        return { status: "running", machine: makeControllerMachine({ id, name: "dev" }) };
      };
      let statusChecksDuringWake = 0;
      cloud.onStatus = async (id) => {
        statusChecksDuringWake += 1;
        return cloud.machines.get(id)!;
      };
      const waking = runtime.wake("dev");
      await wakeStarted;
      await expect(runtime.sleep("dev")).rejects.toThrow(ConflictError);
      expect(statusChecksDuringWake).toBe(0);
      releaseWake();
      await waking;

      // Cancel to standby fails with sleep_cancelled.
      cloud.onStatus = undefined;
      cloud.machines.set(created.id, makeControllerMachine({ id: created.id, name: "dev", power: "running" }));
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "standby" });
      try {
        await runtime.sleep("dev");
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictError);
        expect((e as ConflictError).code).toBe("sleep_cancelled");
      }

      // Transition to starting while waiting fails with sleep_cancelled.
      let polls = 0;
      cloud.onStatus = async (id) => {
        polls += 1;
        const m = cloud.machines.get(id)!;
        return polls === 1 ? m : { ...m, power: "starting" };
      };
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "draining" });
      try {
        await runtime.sleep("dev");
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictError);
        expect((e as ConflictError).code).toBe("sleep_cancelled");
      }

      // Staying stopping past sleepWaitTimeoutMs throws timeout error.
      cloud.onStatus = async (id) => ({ ...cloud.machines.get(id)!, power: "stopping" });
      await expect(runtime.sleep("dev")).rejects.toThrow(/did not finish sleeping/);

      // Transient controller 500 during sleep wait is retried until stopped, while 404 fails fast.
      cloud.machines.set(created.id, makeControllerMachine({ id: created.id, name: "dev", power: "running" }));
      let transientPolls = 0;
      cloud.onStatus = async (id) => {
        transientPolls += 1;
        const m = cloud.machines.get(id)!;
        if (transientPolls === 1) return m;
        if (transientPolls === 2) throw new CloudError(500, "http_500", "Internal Server Error");
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      const retriedSleep = await runtime.sleep("dev");
      expect(retriedSleep.power).toBe("stopped");
      expect(transientPolls).toBe(3);

      cloud.machines.set(created.id, makeControllerMachine({ id: created.id, name: "dev", power: "running" }));
      let notFoundPolls = 0;
      cloud.onStatus = async (id) => {
        notFoundPolls += 1;
        if (notFoundPolls === 1) return cloud.machines.get(id)!;
        throw new NotFoundError("gone");
      };
      await expect(runtime.sleep("dev")).rejects.toThrow(NotFoundError);
      expect(notFoundPolls).toBe(2);

      // Only network errors and HTTP 5xx are transient. A TypeError fails at once.
      cloud.machines.set(created.id, makeControllerMachine({ id: created.id, name: "dev", power: "running" }));
      let typeErrorPolls = 0;
      cloud.onStatus = async (id) => {
        typeErrorPolls += 1;
        if (typeErrorPolls === 1) return cloud.machines.get(id)!;
        throw new TypeError("cannot read properties of undefined");
      };
      await expect(runtime.sleep("dev")).rejects.toThrow(TypeError);
      expect(typeErrorPolls).toBe(2);

      cloud.machines.set(created.id, makeControllerMachine({ id: created.id, name: "dev", power: "running" }));
      let networkPolls = 0;
      cloud.onStatus = async (id) => {
        networkPolls += 1;
        const m = cloud.machines.get(id)!;
        if (networkPolls === 1) return m;
        if (networkPolls === 2) throw new ControllerTransportError("controller request GET /machines/m failed: ECONNRESET");
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      expect((await runtime.sleep("dev")).power).toBe("stopped");
      expect(networkPolls).toBe(3);
    });
  });

  describe("sleep and resize on one machine", () => {
    function deferred(): { promise: Promise<void>; resolve: () => void } {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    test("resize refuses with busy while a sleep runs on the machine, and sleep refuses while a resize runs", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });

      // A sleep held in its daemon drain.
      const sleepDrain = deferred();
      daemon.drainHandler = async () => {
        await sleepDrain.promise;
        const m = cloud.machines.get(created.id)!;
        cloud.machines.set(created.id, { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now });
        return makeDaemonStatus({ phase: "stopping" });
      };
      const sleeping = runtime.sleep("dev");
      await Promise.resolve();
      await expect(runtime.resize("dev", "large")).rejects.toMatchObject({ code: "busy" });
      expect(cloud.resizeCalls).toEqual([]);
      sleepDrain.resolve();
      expect((await sleeping).power).toBe("stopped");

      // A resize held in its daemon drain.
      cloud.machines.set(
        created.id,
        makeControllerMachine({ id: created.id, name: "dev", size: "small", power: "running", sandboxId: "sb-2" }),
      );
      const resizeDrain = deferred();
      daemon.drainHandler = async () => {
        await resizeDrain.promise;
        throw new DaemonBusyError("agent working");
      };
      const resizing = runtime.resize("dev", "large");
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(daemon.drainCalls).toEqual([{ wakeAfter: false }, { wakeAfter: true }]);
      await expect(runtime.sleep("dev")).rejects.toMatchObject({ code: "busy" });
      expect(daemon.drainCalls).toHaveLength(2);
      resizeDrain.resolve();
      expect((await resizing).pendingSize).toBe("large");

      // 2 sleeps at once both wait for the same stop.
      cloud.machines.set(
        created.id,
        makeControllerMachine({ id: created.id, name: "dev", size: "small", power: "running", sandboxId: "sb-3" }),
      );
      const bothDrain = deferred();
      daemon.drainHandler = async () => {
        await bothDrain.promise;
        const m = cloud.machines.get(created.id)!;
        cloud.machines.set(created.id, { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now });
        return makeDaemonStatus({ phase: "stopping" });
      };
      const first = runtime.sleep("dev");
      const second = runtime.sleep("dev");
      bothDrain.resolve();
      expect((await first).power).toBe("stopped");
      expect((await second).power).toBe("stopped");
      cloud.machines.set(
        created.id,
        makeControllerMachine({ id: created.id, name: "dev", size: "small", power: "running", sandboxId: "sb-4", pendingSize: "large" }),
      );

      // With neither running, both work again.
      daemon.drainHandler = undefined;
      expect((await runtime.resize("dev", "small")).pendingSize).toBeNull();
    });
  });

  describe("resize", () => {
    test("a resize whose drain fails with a daemon or network error keeps the size queued and says so", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });

      daemon.drainHandler = async () => {
        throw new DaemonError(500, "http_500", "daemon blew up");
      };
      const err = await runtime.resize("dev", "large").then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ResizeQueuedError);
      expect((err as Error).message).toBe(
        "The new size large is queued for dev and applies at its next sleep. Draining it now failed: daemon blew up",
      );
      expect(cloud.machines.get(created.id)!.pendingSize).toBe("large");

      daemon.drainHandler = async () => {
        throw new Error("ECONNRESET");
      };
      await expect(runtime.resize("dev", "large")).rejects.toThrow(
        "The new size large is queued for dev and applies at its next sleep. Draining it now failed: ECONNRESET",
      );

      // A delete during the drain reports the machine as gone, not as a queued resize.
      daemon.drainHandler = async () => {
        await runtime.delete("dev", { anyway: true });
        return makeDaemonStatus({ phase: "draining" });
      };
      await expect(runtime.resize("dev", "large")).rejects.toBeInstanceOf(MachineNotFoundError);
    });

    test("resizing a stopped machine sets pendingSize on controller without calling daemon", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });
      await cloud.terminate(created.id);

      const resized = await runtime.resize("dev", "large");
      expect(resized.power).toBe("stopped");
      expect(resized.size).toBe("small");
      expect(resized.pendingSize).toBe("large");
      expect(cloud.resizeCalls).toEqual([{ machineId: created.id, size: "large" }]);
      expect(daemon.drainCalls).toEqual([]);
    });

    test("resizing an idle running machine drains with wakeAfter true, waits for new sandbox, and updates local size", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });
      const oldSb = created.sandboxId!;

      let polls = 0;
      cloud.onStatus = async (id) => {
        polls += 1;
        const m = cloud.machines.get(id)!;
        if (polls === 1) return { ...m, power: "running", sandboxId: oldSb, pendingSize: "large" };
        if (polls === 2) return { ...m, power: "stopping", pendingSize: "large" };
        if (polls === 3) {
          cloud.ops.set("op_sleep_1", { id: "op_sleep_1", kind: "sleep", machineId: id, status: "running", error: null });
          return { ...m, power: "stopped", sandboxId: null, endpoints: null, pendingSize: "large", lastSleepOpId: "op_sleep_1" };
        }
        if (polls === 4) {
          return { ...m, power: "starting", sandboxId: null, endpoints: null, pendingSize: "large", lastSleepOpId: "op_sleep_1" };
        }
        const woken: ControllerMachine = {
          ...m,
          size: "large",
          pendingSize: null,
          power: "running",
          sandboxId: "sb-resized-2",
          endpoints: makeEndpoints("resized-2"),
          lastSleepOpId: "op_sleep_1",
        };
        cloud.machines.set(id, woken);
        return woken;
      };
      let daemonStatusPolls = 0;
      daemon.statusHandler = async () => {
        daemonStatusPolls += 1;
        if (daemonStatusPolls === 1) {
          return makeDaemonStatus({ sandboxId: oldSb, phase: "draining" });
        }
        return makeDaemonStatus({ sandboxId: "sb-resized-2", phase: "active" });
      };
      daemon.activityHandler = async () => makeDaemonStatus({ sandboxId: "sb-resized-2", phase: "active" });

      const resized = await runtime.resize("dev", "large");
      expect(daemon.drainCalls).toEqual([{ wakeAfter: true }]);
      expect(resized.power).toBe("running");
      expect(resized.size).toBe("large");
      expect(resized.pendingSize).toBeNull();
      expect(resized.sandboxId).toBe("sb-resized-2");
      expect(resized.sandboxId).not.toBe(oldSb);
      expect(stateStore.load().machines[0]!.size).toBe("large");
    });

    test("resizing a working machine keeps pendingSize queued when daemon returns 409 busy", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });
      daemon.drainHandler = async () => {
        throw new DaemonBusyError("agent working");
      };
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", busy: true, workingThreads: 1 });

      const resized = await runtime.resize("dev", "large");
      expect(resized.power).toBe("running");
      expect(resized.size).toBe("small");
      expect(resized.pendingSize).toBe("large");
      expect(resized.sandboxId).toBe(created.sandboxId);
    });

    test("resizing an idle machine when activity cancels drain returns running view with pendingSize still queued", async () => {
      const runtime = makeRuntime();
      await runtime.create({ name: "dev", size: "small" });
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", busy: true });

      const resized = await runtime.resize("dev", "large");
      expect(resized.power).toBe("running");
      expect(resized.size).toBe("small");
      expect(resized.pendingSize).toBe("large");
    });

    test("resizing an idle machine waits past running sleep op on stopped and reports wakeSkipped once op ends", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });

      let opReads = 0;
      cloud.onOp = async (opId) => {
        opReads += 1;
        if (opReads === 1) {
          return { id: opId, kind: "sleep", machineId: created.id, status: "running", error: null };
        }
        return {
          id: opId,
          kind: "sleep",
          machineId: created.id,
          status: "done",
          error: null,
          mode: "disk",
          wakeOpId: null,
          wakeSkipped: "too_soon",
        };
      };
      cloud.onStatus = async (id) => {
        const m = cloud.machines.get(id)!;
        const stopped: ControllerMachine = {
          ...m,
          power: "stopped",
          sandboxId: null,
          endpoints: null,
          pendingSize: "large",
          lastSleepOpId: "op_sleep_skip",
        };
        cloud.machines.set(id, stopped);
        return stopped;
      };

      const resized = await runtime.resize("dev", "large");
      expect(opReads).toBe(2);
      expect(resized.power).toBe("stopped");
      expect(resized.size).toBe("small");
      expect(resized.pendingSize).toBe("large");
      expect(resized.wakeSkipped).toBe("too_soon");
    });

    test("resizing an idle machine surfaces wakeOp failure instead of timing out", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });
      cloud.ops.set("op_sleep_wakefail", {
        id: "op_sleep_wakefail",
        kind: "sleep",
        machineId: created.id,
        status: "done",
        error: null,
        mode: "disk",
        wakeOpId: "op_wake_failed",
      });
      cloud.ops.set("op_wake_failed", {
        id: "op_wake_failed",
        kind: "wake",
        machineId: created.id,
        status: "failed",
        error: "BootFailed: daemon did not answer",
      });
      cloud.onStatus = async (id) => ({
        ...cloud.machines.get(id)!,
        power: "stopped",
        sandboxId: null,
        endpoints: null,
        pendingSize: "large",
        lastSleepOpId: "op_sleep_wakefail",
        error: "BootFailed: daemon did not answer",
      });

      await expect(runtime.resize("dev", "large")).rejects.toThrow(OpFailedError);
    });

    test("resizing to current size clears pendingSize without sleeping the machine", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, pendingSize: "large" });

      const resized = await runtime.resize("dev", "small");
      expect(resized.size).toBe("small");
      expect(resized.pendingSize).toBeNull();
      expect(daemon.drainCalls).toEqual([]);
    });

    test("resizing a starting or stopping machine sets pendingSize without calling daemon", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev", size: "small" });

      for (const power of ["starting", "stopping"] as const) {
        cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power });
        const resized = await runtime.resize("dev", "large");
        expect(resized.power).toBe(power);
        expect(resized.pendingSize).toBe("large");
      }
      expect(daemon.drainCalls).toEqual([]);
    });

    test("resizing rejects invalid size before calling controller", async () => {
      const runtime = makeRuntime();
      await runtime.create({ name: "dev", size: "small" });

      await expect(runtime.resize("dev", "huge")).rejects.toThrow(MachineValidationError);
      expect(cloud.resizeCalls).toEqual([]);
    });

    test("resizing handles sandbox ending during drain, stale lastSleepOpId grace fallback, failed sleep op and wake error", async () => {
      const runtime = new MachineRuntime({
        cloud,
        daemon,
        secrets,
        stateStore,
        clock: () => now,
        sleep: async (ms) => {
          now += ms;
          await Promise.resolve();
        },
        sleepWaitPollMs: 10,
        sleepWaitTimeoutMs: 200,
        wakeAfterGraceMs: 20,
      });
      const created = await runtime.create({ name: "dev", size: "small" });

      // 1. SandboxEndedError during drain refreshes controller status and returns stopped view.
      daemon.drainHandler = async () => {
        cloud.machines.set(created.id, {
          ...cloud.machines.get(created.id)!,
          power: "stopped",
          sandboxId: null,
          endpoints: null,
          pendingSize: "large",
        });
        throw new SandboxEndedError("sandbox ended");
      };
      const endedResize = await runtime.resize("dev", "large");
      expect(endedResize.power).toBe("stopped");
      expect(endedResize.pendingSize).toBe("large");

      // 2. Stale lastSleepOpId matching prevSleepOpId is ignored and falls back to wakeAfterGraceMs.
      daemon.drainHandler = undefined;
      cloud.machines.set(
        created.id,
        makeControllerMachine({
          id: created.id,
          name: "dev",
          size: "small",
          power: "running",
          sandboxId: "sb-stale-test",
          lastSleepOpId: "op_sleep_old",
        }),
      );
      cloud.ops.set("op_sleep_old", {
        id: "op_sleep_old",
        kind: "sleep",
        machineId: created.id,
        status: "done",
        error: null,
        wakeSkipped: "stale_should_not_be_used",
      });
      cloud.onStatus = async (id) => ({
        ...cloud.machines.get(id)!,
        power: "stopped",
        sandboxId: null,
        endpoints: null,
        pendingSize: "large",
        lastSleepOpId: "op_sleep_old",
      });
      const graceResult = await runtime.resize("dev", "large");
      expect(graceResult.power).toBe("stopped");
      expect(graceResult.wakeSkipped).toBeUndefined();

      // 3. Failed sleep op throws error.
      cloud.machines.set(
        created.id,
        makeControllerMachine({ id: created.id, name: "dev", size: "small", power: "running", sandboxId: "sb-fail-sleep" }),
      );
      cloud.ops.set("op_sleep_err", {
        id: "op_sleep_err",
        kind: "sleep",
        machineId: created.id,
        status: "failed",
        error: "snapshot boom",
      });
      cloud.onStatus = async (id) => ({
        ...cloud.machines.get(id)!,
        power: "stopped",
        sandboxId: null,
        endpoints: null,
        pendingSize: "large",
        lastSleepOpId: "op_sleep_err",
      });
      await expect(runtime.resize("dev", "large")).rejects.toThrow(/snapshot boom/);

      // 4. Stopped with current.error and no new lastSleepOpId throws wake error.
      cloud.machines.set(
        created.id,
        makeControllerMachine({ id: created.id, name: "dev", size: "small", power: "running", sandboxId: "sb-wake-err" }),
      );
      cloud.onStatus = async (id) => ({
        ...cloud.machines.get(id)!,
        power: "stopped",
        sandboxId: null,
        endpoints: null,
        pendingSize: "large",
        lastSleepOpId: null,
        error: "VM failed to start",
      });
      await expect(runtime.resize("dev", "large")).rejects.toThrow(/VM failed to start/);

      // 5. Transient controller 500 during resize wait is retried until the new sandbox runs.
      cloud.machines.set(
        created.id,
        makeControllerMachine({ id: created.id, name: "dev", size: "small", power: "running", sandboxId: "sb-r500" }),
      );
      let resizePolls = 0;
      cloud.onStatus = async (id) => {
        resizePolls += 1;
        if (resizePolls === 1) throw new CloudError(500, "http_500", "Internal Server Error");
        const woken: ControllerMachine = {
          ...cloud.machines.get(id)!,
          size: "large",
          pendingSize: null,
          power: "running",
          sandboxId: "sb-r500-new",
          endpoints: makeEndpoints("r500-new"),
        };
        cloud.machines.set(id, woken);
        return woken;
      };
      daemon.statusHandler = async () => makeDaemonStatus({ sandboxId: "sb-r500-new", phase: "active" });
      daemon.activityHandler = async () => makeDaemonStatus({ sandboxId: "sb-r500-new", phase: "active" });
      const retriedResize = await runtime.resize("dev", "large");
      expect(retriedResize.size).toBe("large");
      expect(retriedResize.sandboxId).toBe("sb-r500-new");
      expect(resizePolls).toBe(2);
    });
  });

  describe("the proxy's wake", () => {
    test("a wake with activity false calls no /activity, and activity calls it once", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });
      await cloud.terminate(created.id);
      daemon.activityCalls = 0;

      const woken = await runtime.wake(created.id, { activity: false });
      expect(woken.power).toBe("running");
      expect(daemon.activityCalls).toBe(0);

      await runtime.activity(created.id);
      expect(daemon.activityCalls).toBe(1);
    });

    test("the proxy's wake of a stopping machine waits for stopped, then wakes it", async () => {
      const runtime = makeRuntime();
      const created = await runtime.create({ name: "dev" });
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "stopping" });
      let statusReads = 0;
      cloud.onStatus = async (id) => {
        statusReads += 1;
        const cur = cloud.machines.get(id)!;
        if (statusReads < 2 || cur.power !== "stopping") return cur;
        const stopped = { ...cur, power: "stopped" as const, sandboxId: null, endpoints: null };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      daemon.activityCalls = 0;

      const woken = await runtime.wake(created.id, { activity: false });

      expect(woken.power).toBe("running");
      expect(cloud.wakeCalls).toHaveLength(2);
      expect(daemon.activityCalls).toBe(0);
    });

    /** A running machine whose controller reports it stopped once the daemon drains. */
    async function drainableMachine(runtime: MachineRuntime): Promise<string> {
      const created = await runtime.create({ name: "dev" });
      daemon.drainHandler = async () => {
        const m = cloud.machines.get(created.id)!;
        cloud.machines.set(created.id, { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now });
        return makeDaemonStatus({ phase: "draining" });
      };
      return created.id;
    }

    /** A refresh wake that started 35 s ago and ended 30 s ago, after the machine's last use. */
    function refreshWakeTimes(): { startedAt: number; endedAt: number } {
      now += 1_000;
      const startedAt = now;
      now += 5_000;
      const endedAt = now;
      now += 30_000;
      return { startedAt, endedAt };
    }

    test("refreshSleep sleeps the machine when no agent runs and the idle time covers the time since the wake", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      const wake = refreshWakeTimes();
      daemon.statusHandler = async () => makeDaemonStatus({ idleSecs: 30 });

      expect(await runtime.refreshSleep(id, wake)).toBe(true);
      expect(daemon.drainCalls).toEqual([{ wakeAfter: false }]);
      expect(runtime.get(id).power).toBe("stopped");
    });

    test("refreshSleep allows 1 s for the daemon flooring idleSecs", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      const wake = refreshWakeTimes();
      daemon.statusHandler = async () => makeDaemonStatus({ idleSecs: 29 });

      expect(await runtime.refreshSleep(id, wake)).toBe(true);
    });

    test.each<[string, Partial<DaemonStatus>]>([
      ["the daemon is busy", { busy: true }],
      ["the daemon can't tell whether agents run", { agentsUnknown: true }],
      ["a thread works", { workingThreads: 1 }],
      ["a subagent works", { workingSubagents: 1 }],
      ["the idle time is over 1 s shorter than the time since the wake", { idleSecs: 28 }],
    ])("refreshSleep leaves the machine awake when %s", async (_why, status) => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      const wake = refreshWakeTimes();
      daemon.statusHandler = async () => makeDaemonStatus({ idleSecs: 30, ...status });

      expect(await runtime.refreshSleep(id, wake)).toBe(false);
      expect(daemon.drainCalls).toEqual([]);
    });

    test("a CLI wake that joins the proxy's refresh wake calls POST /activity once, so the refresh sleep leaves the machine awake", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      await cloud.terminate(id);
      now += 1_000;
      const startedAt = now;
      daemon.activityCalls = 0;

      const refresh = runtime.wake(id, { activity: false });
      const cli = runtime.wake("dev");
      await Promise.all([refresh, cli]);
      expect(daemon.activityCalls).toBe(1);

      const endedAt = now;
      now += 30_000;
      daemon.statusHandler = async () => makeDaemonStatus({ idleSecs: 60 });
      expect(await runtime.refreshSleep(id, { startedAt, endedAt })).toBe(false);
      expect(daemon.drainCalls).toEqual([]);
    });

    test("the proxy's activity call for a send that joined the refresh wake keeps the refresh sleep from sleeping the machine", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      await cloud.terminate(id);
      now += 1_000;
      const startedAt = now;

      await runtime.wake(id, { activity: false });
      await runtime.activity(id);

      const endedAt = now;
      now += 30_000;
      daemon.statusHandler = async () => makeDaemonStatus({ idleSecs: 60 });
      expect(await runtime.refreshSleep(id, { startedAt, endedAt })).toBe(false);
    });

    test("two racing wakes that both count as use call POST /activity once", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      await cloud.terminate(id);
      daemon.activityCalls = 0;

      await Promise.all([runtime.wake("dev"), runtime.wake("dev")]);

      expect(daemon.activityCalls).toBe(1);
    });

    test("a refresh wake that joins a CLI wake leaves the machine awake, since the CLI wake counted as use", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      await cloud.terminate(id);
      now += 1_000;
      const startedAt = now;

      await Promise.all([runtime.wake("dev"), runtime.wake(id, { activity: false })]);

      const endedAt = now;
      now += 30_000;
      daemon.statusHandler = async () => makeDaemonStatus({ idleSecs: 60 });
      expect(await runtime.refreshSleep(id, { startedAt, endedAt })).toBe(false);
    });

    test("a joiner without the activity call adds none", async () => {
      const runtime = makeRuntime();
      const id = await drainableMachine(runtime);
      await cloud.terminate(id);
      daemon.activityCalls = 0;

      await Promise.all([runtime.wake(id, { activity: false }), runtime.wake(id, { activity: false })]);

      expect(daemon.activityCalls).toBe(0);
    });
  });

  describe("capture at a drain", () => {
    let captures: FakeCaptures;

    beforeEach(() => {
      captures = new FakeCaptures();
      daemon.sleepAckHandler = async (_target, sequence) => {
        captures.events.push(`ack ${sequence}`);
        return "acked";
      };
    });

    const draining = (sequence: number) =>
      makeDaemonStatus({ phase: "draining", drain: { sequence, mode: "disk", wakeAfter: false, startedAt: 0, deadlineAt: 0, acked: false } });

    /** One daemon poll, and the capture work it starts. */
    async function poll(runtime: MachineRuntime): Promise<void> {
      await runtime.pollDaemonsOnce();
      await settle();
    }

    /** A running machine whose daemon reports `status` at the next poll. */
    async function runningMachine(runtime: MachineRuntime) {
      const created = await runtime.create({ name: "dev" });
      return created;
    }

    test("draining seen by a daemon poll starts 1 capture, and later polls of the same sequence start none", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      await poll(runtime);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "quiescing", drain: draining(5).drain! });
      await poll(runtime);
      expect(captures.runs).toHaveLength(1);
      const run = captures.runs[0]!;
      expect(run.machine).toEqual({ id: created.id, name: "dev" });
      expect(run.sequence).toBe(5);
      expect(run.deadlineAt).toBe(now + 20_000);
      expect(run.upstream.endpoint.url).toBe("https://t3-1.modal.host");
      expect(run.signal.aborted).toBe(false);
    });

    test("t3modal sleep starts the capture from the drain's answer", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.drainHandler = async () => draining(9);
      cloud.onStatus = async (id) => {
        const m = cloud.machines.get(id)!;
        if (captures.runs.length === 0) return m;
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      // The sleep's own daemon polls say quiescing, which never starts a capture, so only the drain's answer can.
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "quiescing", drain: draining(9).drain! });
      await runtime.sleep("dev");
      await settle();
      expect(captures.runs.map((r) => r.sequence)).toEqual([9]);
    });

    test("a saved capture acks its sequence, and is committed after the ack", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      expect(captures.events).toEqual([]);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.events).toEqual(["ack 5", "commit 5"]);
    });

    test("a failed capture sends no ack and commits nothing", async () => {
      const logs: string[] = [];
      const runtime = makeRuntime({ captures, log: (line) => logs.push(line) });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.fail();
      await settle();
      expect(daemon.sleepAckCalls).toEqual([]);
      expect(captures.events).toEqual([]);
    });

    test("an ack the daemon refuses as stale_sequence discards the new capture and keeps the old one", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      captures.committed.set(created.id, 4);
      daemon.sleepAckHandler = async (_target, sequence) => {
        captures.events.push(`ack ${sequence}`);
        return "stale";
      };
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.events).toEqual(["ack 5", "discard 5"]);
      expect(captures.sequence(created.id)).toBe(4);
    });

    test("an ack that gets no answer still commits, since the controller's acked flag decides freshness", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.sleepAckHandler = async () => {
        throw new DaemonError(502, "unreachable", "no answer");
      };
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.events).toEqual(["commit 5"]);
    });

    test("a cancelled drain aborts the running capture, which then sends no ack", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", drain: null });
      await poll(runtime);
      const run = captures.runs[0]!;
      expect(run.signal.aborted).toBe(true);
      run.finish();
      await settle();
      expect(captures.events).toEqual(["discard 5"]);
      expect(daemon.sleepAckCalls).toEqual([]);
    });

    test("a drain with a new sequence aborts the old capture, and starts the new one once the old one settles", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      expect(captures.runs.map((r) => [r.sequence, r.signal.aborted])).toEqual([[5, true]]);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs.map((r) => [r.sequence, r.signal.aborted])).toEqual([
        [5, true],
        [6, false],
      ]);
      captures.runs[1]!.finish();
      await settle();
      expect(captures.events).toEqual(["discard 5", "ack 6", "commit 6"]);
      expect(daemon.sleepAckCalls).toEqual([6]);
    });

    test("a third drain waits for the second capture too, after the first one settled", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      daemon.statusHandler = async () => draining(7);
      await poll(runtime);
      expect(captures.runs.map((r) => r.sequence)).toEqual([5, 6]);
      captures.runs[1]!.finish();
      await settle();
      expect(captures.runs.map((r) => [r.sequence, r.signal.aborted])).toEqual([
        [5, true],
        [6, true],
        [7, false],
      ]);
    });

    test("a late answer with no drain aborts the capture, and a later draining sighting restarts it within the first 20 s", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      const seen = now;
      // A status the daemon answered just before the drain, which arrives after the drain's answer.
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", drain: null });
      await poll(runtime);
      expect(captures.runs[0]!.signal.aborted).toBe(true);
      now += 3_000;
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs.map((r) => [r.sequence, r.signal.aborted, r.deadlineAt])).toEqual([
        [5, true, seen + 20_000],
        [5, false, seen + 20_000],
      ]);
      captures.runs[1]!.finish();
      await settle();
      expect(captures.events).toEqual(["discard 5", "ack 5", "commit 5"]);
    });

    test("a late draining answer for a sequence the daemon has left behind starts no capture", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "quiescing", drain: draining(6).drain! });
      await poll(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs.map((r) => r.sequence)).toEqual([5]);
    });

    test("a new drain sequence gets its own 20 s, not an aborted one's", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", drain: null });
      await poll(runtime);
      now += 60_000;
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs[1]!.deadlineAt).toBe(now + 20_000);
    });

    test("a resize starts the capture from the drain's answer", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.drainHandler = async () => draining(11);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", busy: true });
      await runtime.resize("dev", "large");
      await settle();
      expect(captures.runs.map((r) => r.sequence)).toEqual([11]);
    });

    test("a sleep that waits for the stop starts the capture from the daemon status it reads", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      // The drain's own answer is past draining, so only the wait's status can start the capture.
      daemon.drainHandler = async () => makeDaemonStatus({ phase: "quiescing", drain: draining(9).drain! });
      daemon.statusHandler = async () => draining(9);
      cloud.onStatus = async (id) => {
        const m = cloud.machines.get(id)!;
        if (captures.runs.length === 0) return m;
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null, stoppedAt: now };
        cloud.machines.set(id, stopped);
        return stopped;
      };
      await runtime.sleep("dev");
      await settle();
      expect(captures.runs.map((r) => r.sequence)).toEqual([9]);
    });

    test("the runtime reads each machine's capture sequence from disk once, and keeps it from its own commits", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      runtime.list();
      runtime.list();
      runtime.get("dev");
      expect(captures.sequenceCalls).toEqual([created.id]);
      expect(runtime.get("dev").capture).toBe("none");
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.events).toEqual(["ack 5", "commit 5"]);
      expect(runtime.get("dev").capture).toBe("stale");
      expect(captures.sequenceCalls).toEqual([created.id]);
    });

    test("a commit that fails leaves the runtime's capture sequence as it was", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      expect(runtime.get("dev").capture).toBe("none");
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.resolveWith(0, { bytes: 1, commit: () => { throw new Error("disk full"); }, discard: () => {} });
      await settle();
      expect(runtime.get("dev").capture).toBe("none");
    });

    test("a new drain's capture starts after an old capture that failed", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      captures.runs[0]!.fail();
      await settle();
      expect(captures.runs.map((r) => r.sequence)).toEqual([5, 6]);
    });

    test("a waiting capture keeps the budget from when the laptop saw its drain", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      const seen = now;
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      now += 3_000;
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs[1]!.deadlineAt).toBe(seen + 20_000);
    });

    test("a third drain aborts a capture still waiting for the first, which then never runs", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      daemon.statusHandler = async () => draining(7);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs.map((r) => [r.sequence, r.signal.aborted])).toEqual([
        [5, true],
        [7, false],
      ]);
    });

    test("deleting a machine aborts a capture still waiting for an old one, which then never runs", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      await runtime.delete("dev");
      captures.runs[0]!.finish();
      await settle();
      expect(captures.runs.map((r) => r.sequence)).toEqual([5]);
    });

    test("a capture that finishes after the daemon left draining for the same sleep still acks and commits", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "stopping", drain: draining(5).drain! });
      await poll(runtime);
      expect(captures.runs[0]!.signal.aborted).toBe(false);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.events).toEqual(["ack 5", "commit 5"]);
    });

    test("a drain seen first in quiescing starts no capture, since the daemon no longer waits for one", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "quiescing", drain: draining(5).drain! });
      await poll(runtime);
      expect(captures.runs).toEqual([]);
    });

    test("deleting a machine aborts its capture and removes its capture", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      await runtime.delete("dev", { anyway: true });
      expect(captures.runs[0]!.signal.aborted).toBe(true);
      expect(captures.removed).toEqual([created.id]);
      captures.runs[0]!.finish();
      await settle();
      expect(captures.events).toEqual(["discard 5"]);
      expect(daemon.sleepAckCalls).toEqual([]);
    });

    test("deleting a machine while the ack is on its way discards the capture", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      let answerAck!: () => void;
      daemon.sleepAckHandler = (_target, sequence) =>
        new Promise((resolve) => {
          captures.events.push(`ack ${sequence}`);
          answerAck = () => resolve("acked");
        });
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      await runtime.delete("dev", { anyway: true });
      answerAck();
      await settle();
      expect(captures.events).toEqual(["ack 5", "discard 5"]);
    });

    test("a commit that fails discards the pending capture and logs the error's name only", async () => {
      const logs: string[] = [];
      const runtime = makeRuntime({ captures, log: (line) => logs.push(line) });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      // Finish with a pending capture whose commit throws, as a full disk would.
      const failing = { bytes: 1, commit: () => { throw new Error("ENOSPC /private/path"); }, discard: () => captures.events.push("discard 5") };
      captures.resolveWith(0, failing);
      await settle();
      expect(captures.events).toEqual(["ack 5", "discard 5"]);
      expect(logs.some((line) => line.includes("dev") && line.includes("Error"))).toBe(true);
      expect(logs.join("\n")).not.toContain("/private/path");
    });

    test("an old capture that ends after a newer one started never stops the newer one being aborted", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      daemon.statusHandler = async () => draining(6);
      await poll(runtime);
      captures.runs[0]!.finish();
      await settle();
      daemon.statusHandler = async () => makeDaemonStatus({ phase: "active", drain: null });
      await poll(runtime);
      expect(captures.runs[1]!.signal.aborted).toBe(true);
    });

    test("deleting a machine with no capture running still removes its capture", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      await runtime.delete("dev", { anyway: true });
      expect(captures.removed).toEqual([created.id]);
    });

    test("stopping the runtime's polling aborts a running capture", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      runtime.stopPolling();
      expect(captures.runs[0]!.signal.aborted).toBe(true);
    });

    test("with the capture turned off for a test, a drain starts no capture", async () => {
      const runtime = makeRuntime({ captures });
      await runningMachine(runtime);
      runtime.setCaptureEnabledForTest(false);
      daemon.statusHandler = async () => draining(5);
      await poll(runtime);
      expect(captures.runs).toEqual([]);
      runtime.setCaptureEnabledForTest(true);
      await poll(runtime);
      expect(captures.runs).toHaveLength(1);
    });

    test.each<[string, Partial<ControllerMachine>, number | null, "fresh" | "stale" | "none"]>([
      ["fresh after an acked sleep at its sequence", { power: "stopped", lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_1" }, 5, "fresh"],
      ["stale when the sleep wasn't acked", { power: "stopped", lastSleep: { sequence: 5, acked: false }, lastSleepOpId: "op_1" }, 5, "stale"],
      ["stale while the machine runs", { power: "running", lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_1" }, 5, "stale"],
      ["none without a capture", { power: "stopped", lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_1" }, null, "none"],
    ])("a machine's view says its capture is %s", async (_why, controller, sequence, expected) => {
      const created = await runningMachine(makeRuntime({ captures }));
      if (sequence !== null) captures.committed.set(created.id, sequence);
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, ...controller });
      // A runtime started after the capture was saved, as after a restart, reads it from disk.
      const runtime = makeRuntime({ captures });
      await runtime.pollControllerOnce();
      expect(runtime.get("dev").capture).toBe(expected);
    });

    test("captureState gives the proxy the capture's freshness and sequence", async () => {
      const created = await runningMachine(makeRuntime({ captures }));
      captures.committed.set(created.id, 5);
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "stopped", sandboxId: null, endpoints: null, lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_1" });
      const runtime = makeRuntime({ captures });
      await runtime.pollControllerOnce();
      expect(runtime.captureState(created.id)).toEqual({ freshness: "fresh", sequence: 5 });
    });

    test("captureState says none for a machine without a capture", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      expect(runtime.captureState(created.id)).toEqual({ freshness: "none", sequence: null });
    });

    test("onAwakeChange calls back when a machine's connect URLs go at a sleep and come back at a wake, once each", async () => {
      const runtime = makeRuntime({ captures });
      const created = await runningMachine(runtime);
      const seen: Array<[string, boolean]> = [];
      const stop = runtime.onAwakeChange((id, awake) => seen.push([id, awake]));
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "stopped", sandboxId: null, endpoints: null });
      await runtime.pollControllerOnce();
      await runtime.pollControllerOnce();
      expect(seen).toEqual([[created.id, false]]);
      await runtime.wake("dev");
      await runtime.pollControllerOnce();
      expect(seen).toEqual([[created.id, false], [created.id, true]]);
      stop();
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "stopped", sandboxId: null, endpoints: null });
      await runtime.pollControllerOnce();
      expect(seen).toHaveLength(2);
    });

    test("a listener that throws skips neither the other listeners nor the runtime's own update, and logs one line naming the machine", async () => {
      const logs: string[] = [];
      const runtime = makeRuntime({ captures, log: (line) => logs.push(line) });
      const created = await runningMachine(runtime);
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, power: "stopped", sandboxId: null, endpoints: null });
      await runtime.pollControllerOnce();
      const seen: boolean[] = [];
      runtime.onAwakeChange(() => {
        throw new Error("a listener's own failure with https://secret.example/?token=abc");
      });
      runtime.onAwakeChange((_id, awake) => seen.push(awake));
      const before = logs.length;
      // The controller renamed the machine meanwhile, which the update after the listeners writes to state.json.
      cloud.machines.set(created.id, { ...cloud.machines.get(created.id)!, name: "dev2" });
      const woke = await runtime.wake("dev");

      expect(woke.power).toBe("running");
      expect(seen).toEqual([true]);
      expect(runtime.get("dev2").id).toBe(created.id);
      const failures = logs.slice(before).filter((line) => line.includes("listener"));
      expect(failures).toEqual(["a listener for dev's wake or sleep failed with Error"]);
    });

    test("a runtime without captures shows none", async () => {
      const runtime = makeRuntime();
      await runningMachine(runtime);
      expect(runtime.get("dev").capture).toBe("none");
    });
  });
});
