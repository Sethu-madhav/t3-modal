import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BudgetReport,
  ControllerMachine,
  ControllerOp,
  ControllerVersion,
  CreateMachineResponse,
  DaemonStatus,
  ProvisionAnswer,
  T3EnvironmentDescriptor,
  UsageReport,
  WakeMachineResponse,
} from "@t3modal/shared";
import { startLocalApi, type LocalApiServer } from "../api/index.ts";
import {
  BudgetExceededError,
  NotFoundError,
  type Cloud,
  type CreateMachineRequest,
  type ListMachinesResult,
} from "../cloud/index.ts";
import type { DaemonClient } from "../daemon/index.ts";
import type { SecretStore } from "../keychain/index.ts";
import { MachineRuntime } from "../machines/index.ts";
import { ensureApiToken, StateStore } from "../state/index.ts";
import { runCli, type CliIo } from "./index.ts";

class MemorySecrets implements SecretStore {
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

function captureIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

describe("CLI commands against a live loopback local API", () => {
  let dir: string;
  let server: LocalApiServer | null = null;
  let apiToken: string;
  let now: number;
  let machines: Map<string, ControllerMachine>;
  let budgetBlocked: boolean;
  let workingThreads: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-cli-"));
    apiToken = ensureApiToken(dir);
    now = 1_700_000_000_000 + 2 * 3600_000; // 2 hours after startedAt -> restarts in 22 h
    machines = new Map();
    budgetBlocked = false;
    workingThreads = 0;

    const ops = new Map<string, ControllerOp>();
    let seq = 0;

    const cloud: Cloud = {
      async version(): Promise<ControllerVersion> {
        return { revision: "20", modal: "1.6.4" };
      },
      async create(req: CreateMachineRequest): Promise<CreateMachineResponse> {
        if (budgetBlocked && !req.force) throw new BudgetExceededError(20.5, 20, "over budget");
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
            t3: { url: `https://t3-${seq}.modal.host`, token: "cli-hidden-t3-tok" },
            daemon: { url: `https://daemon-${seq}.modal.host`, token: "cli-hidden-daemon-tok" },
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
        return { id, opId, machineSecret: `cli-hidden-secret-${id}` };
      },
      async wake(machineId: string, opts = {}): Promise<WakeMachineResponse> {
        if (budgetBlocked && !opts.force) throw new BudgetExceededError(20.5, 20, "over budget");
        const m = machines.get(machineId);
        if (!m) throw new NotFoundError("not found");
        const running: ControllerMachine = {
          ...m,
          power: "running",
          sandboxId: "sb-woken",
          endpoints: {
            t3: { url: "https://t3-woken.modal.host", token: "cli-hidden-woke-tok" },
            daemon: { url: "https://daemon-woken.modal.host", token: "cli-hidden-woke-dtok" },
          },
        };
        machines.set(machineId, running);
        return { status: "running", machine: running };
      },
      async checkpoint(machineId: string) {
        const m = machines.get(machineId);
        if (!m) throw new NotFoundError("not found");
        const opId = "op_cp";
        machines.set(machineId, { ...m, images: [{ id: "im-1", kind: "checkpoint", takenAt: 1_700_000_000_000 }] });
        ops.set(opId, { id: opId, kind: "checkpoint", machineId, status: "done", error: null });
        return { opId };
      },
      async endpoints(machineId: string) {
        return machines.get(machineId)!;
      },
      async terminate(machineId: string) {
        const m = machines.get(machineId)!;
        const stopped: ControllerMachine = { ...m, power: "stopped", sandboxId: null, endpoints: null };
        machines.set(machineId, stopped);
        return stopped;
      },
      async delete(machineId: string) {
        machines.delete(machineId);
      },
      async status(machineId: string) {
        const m = machines.get(machineId);
        if (!m) throw new NotFoundError("not found");
        return m;
      },
      async list(knownIds: readonly string[] = []): Promise<ListMachinesResult> {
        const list = [...machines.values()];
        const ids = new Set(list.map((m) => m.id));
        return { machines: list, missingIds: [...new Set(knownIds)].filter((id) => !ids.has(id)) };
      },
      async op(opId: string) {
        return ops.get(opId)!;
      },
      async waitOp(opId: string) {
        return ops.get(opId)!;
      },
      async usage(): Promise<UsageReport> {
        return { statsUntil: null, machines: [], totalUsd: 0 };
      },
      async budget(): Promise<BudgetReport> {
        return { monthlyUsd: 20, spentUsd: 0, blockedAt: null };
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
          idleSecs: 30,
          nextDueAt: null,
          workDue: false,
          provisioned: { t3Version: "0.1.10", revision: "20" },
        };
      },
      async provision(_t, req): Promise<ProvisionAnswer> {
        return { environmentId: "env_1", ...(req.mintUpstream ? { upstreamToken: "cli-hidden-up" } : {}) };
      },
      async activity() {
        return daemon.status({ endpoint: { url: "", token: "" }, machineSecret: "" });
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
      clock: () => now,
    });

    server = startLocalApi({ runtime, apiToken, port: 0 });
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  function cliEnv(): Record<string, string> {
    return {
      T3MODAL_STATE_DIR: dir,
      T3MODAL_API_PORT: String(server!.port),
    };
  }

  test("create prints Preparing image and summary, and list and status show power, size, URLs, saving and restarts in X h", async () => {
    const c = captureIo();
    const createCode = await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: c.io, clock: () => now });
    expect(createCode).toBe(0);
    expect(c.stdout()).toContain("Preparing image");
    expect(c.stdout()).toContain("dev");
    expect(c.stdout()).toContain("small");
    expect(c.stdout()).toContain("http://127.0.0.1:4773");
    expect(c.stdout()).toContain("https://t3-1.modal.host");
    expect(c.stdout()).not.toContain("cli-hidden");

    const l = captureIo();
    expect(await runCli(["list"], { env: cliEnv(), io: l.io, clock: () => now })).toBe(0);
    expect(l.stdout()).toContain("dev");
    expect(l.stdout()).toContain("running");
    expect(l.stdout()).toContain("small");
    expect(l.stdout()).toContain("http://127.0.0.1:4773");

    const s = captureIo();
    expect(await runCli(["status", "dev"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout()).toContain("running");
    expect(s.stdout()).toContain("restarts in 22 h");
    expect(s.stdout()).toContain("https://t3-1.modal.host");
    expect(s.stdout()).not.toContain("cli-hidden");

    // When machine is stopping, status shows "saving" (§7.3).
    const m = machines.get("m_1")!;
    machines.set("m_1", { ...m, power: "stopping" });
    const saving = captureIo();
    expect(await runCli(["status", "dev"], { env: cliEnv(), io: saving.io, clock: () => now })).toBe(0);
    expect(saving.stdout()).toContain("saving");
  });

  test("wake handles budget_exceeded with --force hint and succeeds with --force", async () => {
    const c = captureIo();
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    const m = machines.get("m_1")!;
    machines.set("m_1", { ...m, power: "stopped", sandboxId: null, endpoints: null });
    budgetBlocked = true;

    const blocked = captureIo();
    expect(await runCli(["wake", "dev"], { env: cliEnv(), io: blocked.io, clock: () => now })).toBe(1);
    expect(blocked.stderr()).toContain("--force");

    const forced = captureIo();
    expect(await runCli(["wake", "dev", "--force"], { env: cliEnv(), io: forced.io, clock: () => now })).toBe(0);
    expect(forced.stdout()).toContain("running");
  });

  test("delete refuses while an agent works with --anyway hint and deletes with --anyway", async () => {
    const c = captureIo();
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    workingThreads = 1;

    const refused = captureIo();
    expect(await runCli(["delete", "dev"], { env: cliEnv(), io: refused.io, clock: () => now })).toBe(1);
    expect(refused.stderr()).toContain("--anyway");

    const deleted = captureIo();
    expect(await runCli(["delete", "dev", "--anyway"], { env: cliEnv(), io: deleted.io, clock: () => now })).toBe(0);
    expect(deleted.stdout()).toContain("Deleted dev");

    const empty = captureIo();
    expect(await runCli(["list"], { env: cliEnv(), io: empty.io, clock: () => now })).toBe(0);
    expect(empty.stdout()).toContain("No machines");

    // When a server returns agent_working without --anyway in its message, CLI adds the --anyway hint.
    const rawSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ error: "agent_working", message: "agent busy" }, { status: 409 });
      },
    });
    try {
      const hintIo = captureIo();
      const code = await runCli(["delete", "dev"], {
        env: { T3MODAL_STATE_DIR: dir, T3MODAL_API_PORT: String(rawSrv.port) },
        io: hintIo.io,
      });
      expect(code).toBe(1);
      expect(hintIo.stderr()).toContain("--anyway");
    } finally {
      rawSrv.stop(true);
    }
  });

  test("service install and uninstall write and remove the isolated launchd plist", async () => {
    const plistPath = join(dir, "LaunchAgents", "dev.t3modal.service.plist");
    const calls: string[][] = [];
    const env = {
      ...cliEnv(),
      T3MODAL_PLIST_PATH: plistPath,
      T3MODAL_BINARY_PATH: "/usr/local/bin/t3modal",
    };

    const inst = captureIo();
    expect(
      await runCli(["service", "install"], {
        env,
        io: inst.io,
        launchctlRunner: async (args) => {
          calls.push(args);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    ).toBe(0);
    expect(existsSync(plistPath)).toBe(true);
    expect(readFileSync(plistPath, "utf8")).toContain("/usr/local/bin/t3modal");
    expect(calls.some((a) => a[0] === "bootstrap")).toBe(true);

    const uninst = captureIo();
    expect(
      await runCli(["service", "uninstall"], {
        env,
        io: uninst.io,
        launchctlRunner: async (args) => {
          calls.push(args);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    ).toBe(0);
    expect(existsSync(plistPath)).toBe(false);
  });

  test("rejects invalid CLI arguments and prints usage for --help", async () => {
    const help = captureIo();
    expect(await runCli(["--help"], { env: cliEnv(), io: help.io })).toBe(0);
    expect(help.stdout()).toContain("t3modal create");
    expect(help.stdout()).toContain("t3modal service");

    const missingName = captureIo();
    expect(await runCli(["create"], { env: cliEnv(), io: missingName.io })).toBe(1);
    expect(missingName.stderr()).toContain("name");

    const unknownCmd = captureIo();
    expect(await runCli(["bogus"], { env: cliEnv(), io: unknownCmd.io })).toBe(1);
    expect(unknownCmd.stderr()).toContain("Unknown command");

    const unknownFlag = captureIo();
    expect(await runCli(["wake", "dev", "--nope"], { env: cliEnv(), io: unknownFlag.io })).toBe(1);
    expect(unknownFlag.stderr()).toContain("--nope");
  });

  test("reports CLI usage errors before reading api-token and rejects flags passed as machine names to status", async () => {
    const emptyStateDir = mkdtempSync(join(tmpdir(), "t3modal-cli-notoken-"));
    try {
      const noTokenEnv = { T3MODAL_STATE_DIR: emptyStateDir };

      const badCmd = captureIo();
      expect(await runCli(["bogus"], { env: noTokenEnv, io: badCmd.io })).toBe(1);
      expect(badCmd.stderr()).toContain("Unknown command");
      expect(badCmd.stderr()).not.toContain("API token");

      const badCreate = captureIo();
      expect(await runCli(["create"], { env: noTokenEnv, io: badCreate.io })).toBe(1);
      expect(badCreate.stderr()).toContain("create requires a machine name");
      expect(badCreate.stderr()).not.toContain("API token");

      const badList = captureIo();
      expect(await runCli(["list", "--extra"], { env: noTokenEnv, io: badList.io })).toBe(1);
      expect(badList.stderr()).toContain("Unexpected argument");
      expect(badList.stderr()).not.toContain("API token");

      const badStatusFlag = captureIo();
      expect(await runCli(["status", "--unknown"], { env: noTokenEnv, io: badStatusFlag.io })).toBe(1);
      expect(badStatusFlag.stderr()).toContain("--unknown");
      expect(badStatusFlag.stderr()).not.toContain("API token");

      const badWake = captureIo();
      expect(await runCli(["wake"], { env: noTokenEnv, io: badWake.io })).toBe(1);
      expect(badWake.stderr()).toContain("wake requires a machine name");
      expect(badWake.stderr()).not.toContain("API token");

      const badDelete = captureIo();
      expect(await runCli(["delete", "dev", "--bad"], { env: noTokenEnv, io: badDelete.io })).toBe(1);
      expect(badDelete.stderr()).toContain("--bad");
      expect(badDelete.stderr()).not.toContain("API token");
    } finally {
      rmSync(emptyStateDir, { recursive: true, force: true });
    }
  });
});
