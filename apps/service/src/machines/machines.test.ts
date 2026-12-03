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
  ConflictError,
  NotFoundError,
  type Cloud,
  type CreateMachineRequest,
  type ListMachinesResult,
  type WaitOpOptions,
} from "../cloud/index.ts";
import {
  DaemonRestartingError,
  SandboxEndedError,
  type DaemonClient,
  type DaemonTarget,
  type ProvisionOptions,
  type T3Target,
} from "../daemon/index.ts";
import { secretKeys, type SecretStore } from "../keychain/index.ts";
import { StateStore } from "../state/index.ts";
import {
  AgentWorkingError,
  DAEMON_POLL_MS,
  MachineNotFoundError,
  MachineRuntime,
  MachineValidationError,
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
  checkpointCalls: string[] = [];
  deleteCalls: string[] = [];
  endpointsCalls: string[] = [];
  listCalls = 0;

  onCreate?: (req: CreateMachineRequest) => Promise<CreateMachineResponse>;
  onWake?: (machineId: string, force: boolean) => Promise<WakeMachineResponse>;
  onWaitOp?: (opId: string) => Promise<ControllerOp>;
  onDelete?: (machineId: string) => Promise<void>;
  onStatus?: (machineId: string) => Promise<ControllerMachine>;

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
    const m = this.machines.get(machineId);
    if (!m) throw new NotFoundError("not found");
    this.seq += 1;
    const refreshed = { ...m, endpoints: makeEndpoints(`refreshed-${this.seq}`) };
    this.machines.set(machineId, refreshed);
    return refreshed;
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
    const o = this.ops.get(opId);
    if (!o) throw new NotFoundError("op not found");
    return o;
  }

  async waitOp(opId: string, _opts?: WaitOpOptions): Promise<ControllerOp> {
    if (this.onWaitOp) {
      return this.onWaitOp(opId);
    }
    return this.op(opId);
  }

  async usage(): Promise<UsageReport> {
    return this.usageInfo;
  }

  async budget(): Promise<BudgetReport> {
    return this.budgetInfo;
  }
}

class FakeDaemon implements DaemonClient {
  statusHandler?: (target: DaemonTarget) => Promise<DaemonStatus>;
  provisionHandler?: (target: DaemonTarget, req: ProvisionOptions) => Promise<ProvisionAnswer>;
  activityHandler?: (target: DaemonTarget) => Promise<DaemonStatus>;
  t3EnvHandler?: (target: T3Target) => Promise<T3EnvironmentDescriptor>;

  provisionCalls: ProvisionOptions[] = [];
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

  async t3Environment(target: T3Target): Promise<T3EnvironmentDescriptor> {
    if (this.t3EnvHandler) return this.t3EnvHandler(target);
    return { environmentId: "env_1" };
  }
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

  test("delete with anyway removes controller machine, Keychain secrets, capture dir and retires localhost port", async () => {
    const runtime = makeRuntime();
    const created = await runtime.create({ name: "dev" });
    const capDir = stateStore.capturePath(created.id);
    mkdirSync(capDir, { recursive: true });
    writeFileSync(join(capDir, "snap.json"), "{}");

    daemon.statusHandler = async () => makeDaemonStatus({ workingThreads: 2, busy: true });

    await runtime.delete("dev", { anyway: true });

    expect(cloud.deleteCalls).toEqual([created.id]);
    expect(await secrets.get(secretKeys.machineSecret(created.id))).toBeNull();
    expect(await secrets.get(secretKeys.upstreamToken(created.id))).toBeNull();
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
});
