/**
 * A fake controller and daemon behind a real MachineRuntime, shared by the local API and MCP tests.
 * Not a test file, so bun test doesn't run it.
 */
import type {
  BudgetReport,
  ControllerMachine,
  ControllerOp,
  ControllerVersion,
  CreateMachineResponse,
  DaemonStatus,
  ProvisionAnswer,
  Size,
  T3EnvironmentDescriptor,
  UsageReport,
  WakeMachineResponse,
} from "@t3modal/shared";
import {
  BudgetExceededError,
  NotFoundError,
  type Cloud,
  type CreateMachineRequest,
  type ListMachinesResult,
} from "../cloud/index.ts";
import {
  DaemonBusyError,
  type AddProjectAnswer,
  type CloneState,
  type DaemonClient,
  type DaemonTarget,
  type EnvWriteAnswer,
  type ProjectsDaemon,
} from "../daemon/index.ts";
import type { SecretStore } from "../keychain/index.ts";
import { MachineRuntime } from "../machines/index.ts";
import { StateStore } from "../state/index.ts";

export class MemorySecrets implements SecretStore {
  private readonly map = new Map<string, string>();
  async get(k: string) {
    return this.map.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.map.set(k, v);
  }
  async delete(k: string) {
    return this.map.delete(k);
  }
}

export function makeFakeDeps(dir: string) {
  const machines = new Map<string, ControllerMachine>();
  const ops = new Map<string, ControllerOp>();
  let seq = 0;
  let forceBudgetBlock = false;
  let workingThreads = 0;
  /** When set, the controller's wake throws it. */
  let wakeError: Error | null = null;
  let listCalls = 0;
  /** When set, a sleep that should wake onto a new size reports this reason instead. */
  let wakeSkipped: string | null = null;
  /** When set, creates, wakes and drains wait for it before they answer. */
  let gate: Promise<void> | null = null;

  const cloud: Cloud = {
    async version(): Promise<ControllerVersion> {
      return { revision: "20", modal: "1.6.4" };
    },
    async create(req: CreateMachineRequest): Promise<CreateMachineResponse> {
      await gate;
      if (forceBudgetBlock && !req.force) {
        throw new BudgetExceededError(21, 20, "over budget");
      }
      seq += 1;
      const id = `m_${seq}`;
      const opId = `op_${seq}`;
      machines.set(id, {
        id,
        name: req.name,
        size: req.size,
        power: "running",
        sandboxId: `sb-${seq}`,
        endpoints: {
          t3: { url: `https://t3-${seq}.modal.host`, token: `secret-connect-t3-${seq}` },
          daemon: { url: `https://daemon-${seq}.modal.host`, token: `secret-connect-daemon-${seq}` },
        },
        images: [],
        failedImages: [],
        restoredFromPrevious: false,
        stoppedAt: 0,
        error: null,
        lastHeartbeatAt: 1_700_000_000_000,
        nextDueAt: null,
        keepAwakeUntil: 0,
        memoryFallbacks: 0,
      });
      ops.set(opId, { id: opId, kind: "create", machineId: id, status: "done", error: null });
      return { id, opId, machineSecret: `mach-secret-${id}` };
    },
    async wake(machineId: string, opts = {}): Promise<WakeMachineResponse> {
      if (wakeError !== null) {
        throw wakeError;
      }
      await gate;
      if (forceBudgetBlock && !opts.force) {
        throw new BudgetExceededError(21, 20, "over budget");
      }
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      const running: ControllerMachine = {
        ...m,
        power: "running",
        sandboxId: `sb-woke-${machineId}`,
        endpoints: {
          t3: { url: `https://t3-woke.modal.host`, token: "secret-connect-woke-t3" },
          daemon: { url: `https://daemon-woke.modal.host`, token: "secret-connect-woke-daemon" },
        },
      };
      machines.set(machineId, running);
      return { status: "running", machine: running };
    },
    async checkpoint(machineId: string) {
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      seq += 1;
      const opId = `op_cp_${seq}`;
      machines.set(machineId, { ...m, images: [{ id: `im-${seq}`, kind: "checkpoint", takenAt: 1_700_000_001_000 }] });
      ops.set(opId, { id: opId, kind: "checkpoint", machineId, status: "done", error: null });
      return { opId };
    },
    async endpoints(machineId: string) {
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      return m;
    },
    async resize(machineId: string, size: Size) {
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      const updated: ControllerMachine = { ...m, pendingSize: size === m.size ? null : size };
      machines.set(machineId, updated);
      return updated;
    },
    async terminate(machineId: string) {
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null };
      machines.set(machineId, stopped);
      return stopped;
    },
    async delete(machineId: string) {
      if (!machines.delete(machineId)) throw new NotFoundError("not found");
    },
    async status(machineId: string) {
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      return m;
    },
    async list(knownIds: readonly string[] = []): Promise<ListMachinesResult> {
      listCalls += 1;
      const list = [...machines.values()];
      const ids = new Set(list.map((m) => m.id));
      return { machines: list, missingIds: [...new Set(knownIds)].filter((id) => !ids.has(id)) };
    },
    async op(opId: string) {
      const o = ops.get(opId);
      if (!o) throw new NotFoundError("op not found");
      return o;
    },
    async waitOp(opId: string) {
      const o = ops.get(opId);
      if (!o) throw new NotFoundError("op not found");
      return o;
    },
    async usage(): Promise<UsageReport> {
      return { statsUntil: null, machines: [], totalUsd: 0 };
    },
    async budget(): Promise<BudgetReport> {
      return { monthlyUsd: 20, spentUsd: 0, blockedAt: null };
    },
    async setBudget(monthlyUsd: number): Promise<BudgetReport> {
      return { monthlyUsd, spentUsd: 0, blockedAt: null };
    },
    async putCredential() {},
    async setSettings(machineId: string, settings: { rerunCommands: boolean }) {
      const m = machines.get(machineId);
      if (!m) throw new NotFoundError("not found");
      const updated: ControllerMachine = { ...m, rerunCommands: settings.rerunCommands };
      machines.set(machineId, updated);
      return updated;
    },
  };

  const daemon: DaemonClient = {
    async status(): Promise<DaemonStatus> {
      return {
        machineId: "m_1",
        sandboxId: "sb-1",
        phase: "active",
        startedAt: 1_700_000_000_000,
        busy: workingThreads > 0,
        cpuBusy: false,
        agentsUnknown: false,
        workingThreads,
        workingSubagents: 0,
        waitingThreads: 0,
        keepAwakeForever: false,
        keepAwakeSecs: 0,
        idleSecs: 10,
        nextDueAt: null,
        workDue: false,
        provisioned: { t3Version: "0.1.10", revision: "20" },
      };
    },
    async provision(_target, req): Promise<ProvisionAnswer> {
      return {
        environmentId: "env_1",
        ...(req.mintUpstream ? { upstreamToken: "secret-upstream-token" } : {}),
      };
    },
    async activity() {
      return daemon.status({ endpoint: { url: "", token: "" }, machineSecret: "" });
    },
    async drain(_target, opts = {}) {
      await gate;
      if (workingThreads > 0) {
        throw new DaemonBusyError("agent working");
      }
      for (const [id, m] of machines.entries()) {
        if (opts.wakeAfter && m.pendingSize && wakeSkipped !== null) {
          const opId = `op_sleep_${++seq}`;
          ops.set(opId, { id: opId, kind: "sleep", machineId: id, status: "done", error: null, wakeSkipped });
          machines.set(id, { ...m, power: "stopped", sandboxId: null, endpoints: null, lastSleepOpId: opId });
        } else if (opts.wakeAfter && m.pendingSize) {
          machines.set(id, {
            ...m,
            size: m.pendingSize,
            pendingSize: null,
            power: "running",
            sandboxId: `sb-resized-${++seq}`,
            endpoints: {
              t3: { url: `https://t3-resized-${seq}.modal.host`, token: `secret-connect-resized-t3-${seq}` },
              daemon: { url: `https://daemon-resized-${seq}.modal.host`, token: `secret-connect-resized-daemon-${seq}` },
            },
          });
        } else {
          machines.set(id, { ...m, power: "stopped", sandboxId: null, endpoints: null });
        }
      }
      return { ...(await daemon.status({ endpoint: { url: "", token: "" }, machineSecret: "" })), phase: "draining" };
    },
    async sleepAck() {
      return "acked" as const;
    },
    async t3Environment(): Promise<T3EnvironmentDescriptor> {
      return { environmentId: "env_1" };
    },
  };

  const runtime = new MachineRuntime({
    cloud,
    daemon,
    secrets: new MemorySecrets(),
    stateStore: new StateStore(dir),
    bootPollMs: 5,
    bootTimeoutMs: 500,
  });

  return {
    cloud,
    runtime,
    setBudgetBlock(v: boolean) {
      forceBudgetBlock = v;
    },
    setWorkingThreads(n: number) {
      workingThreads = n;
    },
    setWakeError(err: Error | null) {
      wakeError = err;
    },
    listCalls(): number {
      return listCalls;
    },
    setWakeSkipped(reason: string | null) {
      wakeSkipped = reason;
    },
    /** Holds every create, wake and drain until the returned function runs. */
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = () => {
          gate = null;
          resolve();
        };
      });
      return release;
    },
  };
}

/** A daemon's project routes that clone at once and write the .env, or fail as told. */
export class FakeProjectsDaemon implements ProjectsDaemon {
  addAnswer: AddProjectAnswer | Error = { cloneId: "c1", projectId: "p1", path: "/home/t3/projects/app" };
  addCalls = 0;
  cloneState: CloneState = { state: "done", error: null };
  /** When set, writing the .env throws this, with the contents in its message. */
  envError: Error | null = null;
  envWrites: string[] = [];

  async addProject(_target: DaemonTarget, _repo: string): Promise<AddProjectAnswer> {
    this.addCalls += 1;
    if (this.addAnswer instanceof Error) {
      throw this.addAnswer;
    }
    return this.addAnswer;
  }

  async cloneStatus(): Promise<CloneState> {
    return this.cloneState;
  }

  async writeProjectEnv(_target: DaemonTarget, projectPath: string, contents: string): Promise<EnvWriteAnswer> {
    this.envWrites.push(contents);
    if (this.envError !== null) {
      throw this.envError;
    }
    return { path: `${projectPath}/.env`, bytes: Buffer.byteLength(contents) };
  }
}
