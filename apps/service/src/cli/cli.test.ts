import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  Size,
  T3EnvironmentDescriptor,
  UsageReport,
  WakeMachineResponse,
} from "@t3modal/shared";
import { startLocalApi, type LocalApiProxies, type LocalApiServer } from "../api/index.ts";
import { readCaptureSequence, removeCapture, writePendingCapture, type CaptureParts } from "../proxy/capture-store.ts";
import { ProxyNotRunningError } from "../proxy/hub.ts";
import type { RevokeResult } from "../proxy/tokens.ts";
import {
  BudgetExceededError,
  ControllerTransportError,
  NotFoundError,
  ValidationError,
  type Cloud,
  type CreateMachineRequest,
  type ListMachinesResult,
} from "../cloud/index.ts";
import { DaemonBusyError, type DaemonClient } from "../daemon/index.ts";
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
  let ops: Map<string, ControllerOp>;
  let budgetBlocked: boolean;
  let workingThreads: number;
  let drainError: Error | null;
  let forceWakeSkipped: string | null;
  let budgetReport: BudgetReport;
  let budgetNumbers: [number, number];
  let usageReport: UsageReport | Error;
  /** What the fake proxy hub does on pair and revoke. */
  let pairError: Error | null;
  let revokeResult: RevokeResult;

  const PAIR_URL = "http://127.0.0.1:4773/pair#token=code-xyz";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-cli-"));
    apiToken = ensureApiToken(dir);
    now = 1_700_000_000_000 + 2 * 3600_000; // 2 hours after startedAt -> restarts in 22 h
    machines = new Map();
    ops = new Map();
    budgetBlocked = false;
    workingThreads = 0;
    drainError = null;
    forceWakeSkipped = null;
    budgetReport = { monthlyUsd: 20, spentUsd: 0, blockedAt: null };
    budgetNumbers = [20.5, 20];
    usageReport = { statsUntil: null, machines: [], totalUsd: 0 };
    pairError = null;
    revokeResult = { removed: 2, corrupt: false };

    let seq = 0;

    const cloud: Cloud = {
      async version(): Promise<ControllerVersion> {
        return { revision: "20", modal: "1.6.4" };
      },
      async create(req: CreateMachineRequest): Promise<CreateMachineResponse> {
        if (budgetBlocked && !req.force) throw new BudgetExceededError(...budgetNumbers, "over budget");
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
        if (budgetBlocked && !opts.force) throw new BudgetExceededError(...budgetNumbers, "over budget");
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
      async resize(machineId: string, size: Size) {
        const m = machines.get(machineId);
        if (!m) throw new NotFoundError("not found");
        const updated: ControllerMachine = { ...m, pendingSize: size === m.size ? null : size };
        machines.set(machineId, updated);
        return updated;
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
        if (usageReport instanceof Error) throw usageReport;
        return usageReport;
      },
      async budget(): Promise<BudgetReport> {
        return budgetReport;
      },
      async setBudget(monthlyUsd: number): Promise<BudgetReport> {
        if (monthlyUsd > 100_000) {
          throw new ValidationError("invalid_budget", "monthlyUsd must be a number of dollars from 0 to 100000");
        }
        budgetReport = { ...budgetReport, monthlyUsd, blockedAt: null };
        return budgetReport;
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
      async drain(_t, opts = {}) {
        if (drainError !== null) {
          throw drainError;
        }
        if (workingThreads > 0) {
          throw new DaemonBusyError("agent working");
        }
        for (const [id, m] of machines.entries()) {
          if (opts.wakeAfter && forceWakeSkipped !== null) {
            const sleepOpId = `op_sleep_skip_${++seq}`;
            ops.set(sleepOpId, {
              id: sleepOpId,
              kind: "sleep",
              machineId: id,
              status: "done",
              error: null,
              mode: "disk",
              wakeOpId: null,
              wakeSkipped: forceWakeSkipped,
            });
            machines.set(id, { ...m, power: "stopped", sandboxId: null, endpoints: null, lastSleepOpId: sleepOpId });
          } else if (opts.wakeAfter && m.pendingSize) {
            machines.set(id, {
              ...m,
              size: m.pendingSize,
              pendingSize: null,
              power: "running",
              sandboxId: `sb-resized-${++seq}`,
              endpoints: {
                t3: { url: `https://t3-resized-${seq}.modal.host`, token: "cli-hidden-resized-tok" },
                daemon: { url: `https://daemon-resized-${seq}.modal.host`, token: "cli-hidden-resized-dtok" },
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
      clock: () => now,
      captures: {
        run: () => Promise.reject(new Error("no capture runs in the CLI tests")),
        sequence: (machineId) => readCaptureSequence(dir, machineId),
        remove: (machineId) => removeCapture(dir, machineId),
      },
    });

    const proxies: LocalApiProxies = {
      sync() {},
      pair() {
        if (pairError !== null) throw pairError;
        return { url: PAIR_URL, expiresAt: now + 15 * 60_000 };
      },
      async revoke() {
        return revokeResult;
      },
      async remove() {},
    };
    server = startLocalApi({ runtime, proxies, apiToken, port: 0 });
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

  /** For runs that don't look at the clipboard, so no test reaches the real one. */
  const noClipboard = async (): Promise<void> => {};

  /** A clipboard that records what it got, or fails. */
  function fakeClipboard(fail = false): { copied: string[]; clipboard: (text: string) => Promise<void> } {
    const copied: string[] = [];
    return {
      copied,
      clipboard: async (text) => {
        if (fail) throw new Error("pbcopy failed");
        copied.push(text);
      },
    };
  }

  const PASTE_HINT =
    'In T3 Code, open Settings, then Connections. Click "Add environment", choose "Remote link" and paste the link into Host.';

  test("pair prints the machine's pairing link, copies it and says where to paste it", async () => {
    await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard });
    const c = captureIo();
    const clip = fakeClipboard();

    const code = await runCli(["pair", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: clip.clipboard });

    expect(code).toBe(0);
    expect(clip.copied).toEqual([PAIR_URL]);
    expect(c.stdout()).toBe(
      `Pairing link for dev:\n  ${PAIR_URL}\n` +
        "It's on the clipboard. It pairs one T3 Code install and expires in 15 minutes.\n" +
        `${PASTE_HINT}\n`,
    );
  });

  test("pair still prints the link when the clipboard fails", async () => {
    await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard });
    const c = captureIo();

    const code = await runCli(["pair", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: fakeClipboard(true).clipboard });

    expect(code).toBe(0);
    expect(c.stdout()).toContain(`  ${PAIR_URL}\n`);
    expect(c.stdout()).toContain("Copying it to the clipboard failed, so copy it from here. It pairs one T3 Code install");
    expect(c.stderr()).toBe("");
  });

  test.each([
    [{ removed: 2, corrupt: false }, "Removed 2 pairings from dev. Each T3 Code install must pair again.\n"],
    [{ removed: 1, corrupt: false }, "Removed 1 pairing from dev. Each T3 Code install must pair again.\n"],
    [{ removed: 0, corrupt: false }, "dev had no pairings.\n"],
    [{ removed: 0, corrupt: true }, "The saved pairings for dev were corrupt, so they are cleared. Each T3 Code install must pair again.\n"],
  ])("pair --revoke reports %p", async (result, expected) => {
    await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard });
    revokeResult = result;
    const c = captureIo();
    const clip = fakeClipboard();

    const code = await runCli(["pair", "dev", "--revoke"], { env: cliEnv(), io: c.io, clipboard: clip.clipboard });

    expect(code).toBe(0);
    expect(c.stdout()).toBe(expected);
    expect(clip.copied).toEqual([]);
  });

  test("pair on an unknown machine exits 1 with the not-found message", async () => {
    const c = captureIo();
    const clip = fakeClipboard();

    const code = await runCli(["pair", "nope"], { env: cliEnv(), io: c.io, clipboard: clip.clipboard });

    expect(code).toBe(1);
    expect(c.stderr()).toBe("machine nope not found\n");
    expect(clip.copied).toEqual([]);
  });

  test("pair on a machine whose proxy isn't running exits 1 with the service's message", async () => {
    await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard });
    pairError = new ProxyNotRunningError("dev's proxy isn't running, because port 4773 is in use.");
    const c = captureIo();

    expect(await runCli(["pair", "dev"], { env: cliEnv(), io: c.io, clipboard: fakeClipboard().clipboard })).toBe(1);
    expect(c.stderr()).toBe("dev's proxy isn't running, because port 4773 is in use.\n");
  });

  test.each([
    [["pair"], "pair requires a machine name: t3modal pair <name> [--revoke]"],
    [["pair", "dev", "extra"], 'Unexpected argument "extra" for pair'],
    [["pair", "dev", "--bad"], 'Unknown option "--bad" for pair'],
  ])("pair %p exits 1 with a usage error", async (argv, message) => {
    const c = captureIo();

    expect(await runCli(argv, { env: cliEnv(), io: c.io, clipboard: fakeClipboard().clipboard })).toBe(1);
    expect(c.stderr()).toBe(`${message}\n`);
  });

  test("create prints the new machine's pairing link, copies it and says where to paste it", async () => {
    const c = captureIo();
    const clip = fakeClipboard();

    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: clip.clipboard })).toBe(0);

    expect(clip.copied).toEqual([PAIR_URL]);
    expect(c.stdout()).toEndWith(
      `Pairing link for dev:\n  ${PAIR_URL}\n` +
        "It's on the clipboard. It pairs one T3 Code install and expires in 15 minutes.\n" +
        `${PASTE_HINT}\n`,
    );
  });

  test("a create whose copy fails still prints the link and succeeds", async () => {
    const c = captureIo();

    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: fakeClipboard(true).clipboard })).toBe(0);

    expect(c.stdout()).toContain(`  ${PAIR_URL}\nCopying it to the clipboard failed, so copy it from here.`);
  });

  test("a create whose pairing failed still succeeds and says to run t3modal pair", async () => {
    pairError = new Error("boom");
    const c = captureIo();
    const clip = fakeClipboard();

    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: clip.clipboard })).toBe(0);
    expect(clip.copied).toEqual([]);

    expect(c.stdout()).toContain("dev");
    expect(c.stdout()).toContain('dev has no pairing link yet. Run "t3modal pair dev" to make one.\n');
    expect(c.stdout()).not.toContain("/pair#token=");
  });

  test("create prints Preparing image and summary, and list and status show power, size, URLs, saving and restarts in X h", async () => {
    const c = captureIo();
    const createCode = await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard });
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

  test.each<[string, Partial<ControllerMachine>, number | null, string]>([
    ["fresh", { lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_sleep" }, 5, "Capture: fresh"],
    ["stale", { lastSleep: { sequence: 5, acked: false }, lastSleepOpId: "op_sleep" }, 5, "Capture: stale"],
    ["none", { lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_sleep" }, null, "Capture: none"],
  ])("status with a name says the capture is %s", async (_state, controller, sequence, line) => {
    // The runtime reads a capture from disk once, so the capture is there before the machine is.
    if (sequence !== null) writeSampleCapture(dir, "m_1", sequence);
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    const m = machines.get("m_1")!;
    machines.set("m_1", { ...m, power: "stopped", sandboxId: null, endpoints: null, ...controller });
    const s = captureIo();
    expect(await runCli(["status", "dev"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout().split("\n")).toContain(line);
  });

  test("status without a name gives each machine's capture in its row, and list doesn't", async () => {
    writeSampleCapture(dir, "m_1", 5);
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    expect(await runCli(["create", "ci"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    const m = machines.get("m_1")!;
    machines.set("m_1", { ...m, power: "stopped", sandboxId: null, endpoints: null, lastSleep: { sequence: 5, acked: true }, lastSleepOpId: "op_sleep" });
    const s = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    const lines = s.stdout().split("\n");
    expect(lines.find((l) => l.startsWith("dev "))).toContain("  capture fresh");
    expect(lines.find((l) => l.startsWith("ci "))).toContain("  capture none");

    usageReport = new Error("usage is down");
    const unavailable = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: unavailable.io, clock: () => now })).toBe(0);
    expect(unavailable.stdout().split("\n").find((l) => l.startsWith("dev "))).toContain("  capture fresh");

    const l = captureIo();
    expect(await runCli(["list"], { env: cliEnv(), io: l.io, clock: () => now })).toBe(0);
    expect(l.stdout()).not.toContain("capture");
  });

  test("sleep shows the capture line too", async () => {
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    const s = captureIo();
    expect(await runCli(["sleep", "dev"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout().split("\n")).toContain("Capture: none");
  });

  test("wake handles budget_exceeded with --force hint and succeeds with --force", async () => {
    const c = captureIo();
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard })).toBe(0);
    const m = machines.get("m_1")!;
    machines.set("m_1", { ...m, power: "stopped", sandboxId: null, endpoints: null });
    budgetBlocked = true;

    const blocked = captureIo();
    expect(await runCli(["wake", "dev"], { env: cliEnv(), io: blocked.io, clock: () => now })).toBe(1);
    expect(blocked.stderr()).toBe(
      'The $20.00 monthly budget is reached, with $20.50 spent this month. Run "t3modal wake dev --force" to wake dev anyway.\n',
    );

    const forced = captureIo();
    expect(await runCli(["wake", "dev", "--force"], { env: cliEnv(), io: forced.io, clock: () => now })).toBe(0);
    expect(forced.stdout()).toContain("running");
  });

  test("budget shows the monthly budget, the spend this month and the share of the budget used", async () => {
    budgetReport = { monthlyUsd: 20, spentUsd: 3.214, blockedAt: null };
    const c = captureIo();
    expect(await runCli(["budget"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    expect(c.stdout()).toBe("Budget: $20.00 a month\nSpent this month: $3.21, 16% of the budget\n");

    budgetReport = { monthlyUsd: 20, spentUsd: 19.996, blockedAt: null };
    const under = captureIo();
    expect(await runCli(["budget"], { env: cliEnv(), io: under.io, clock: () => now })).toBe(0);
    expect(under.stdout()).toContain(", 99% of the budget");

    budgetReport = { monthlyUsd: 20, spentUsd: 20, blockedAt: null };
    const reached = captureIo();
    expect(await runCli(["budget"], { env: cliEnv(), io: reached.io, clock: () => now })).toBe(0);
    expect(reached.stdout()).toContain("$20.00, 100% of the budget");
  });

  test("budget refuses a monthlyUsd that isn't a number at the local API", async () => {
    for (const monthlyUsd of ["5", null]) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/budget`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ monthlyUsd }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request", message: "monthlyUsd must be a number" });
    }
    expect(budgetReport.monthlyUsd).toBe(20);
  });

  test("budget 5 sets the monthly budget and shows the new budget and the spend", async () => {
    budgetReport = { monthlyUsd: 20, spentUsd: 1, blockedAt: Date.UTC(2026, 11, 3) };
    const c = captureIo();
    expect(await runCli(["budget", "5"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    expect(c.stdout()).toBe("Budget: $5.00 a month\nSpent this month: $1.00, 20% of the budget\n");
    expect(budgetReport.monthlyUsd).toBe(5);

    const zero = captureIo();
    expect(await runCli(["budget", "0.50"], { env: cliEnv(), io: zero.io, clock: () => now })).toBe(0);
    expect(budgetReport.monthlyUsd).toBe(0.5);
    expect(await runCli(["budget", "0"], { env: cliEnv(), io: zero.io, clock: () => now })).toBe(0);
    expect(zero.stdout()).toEndWith("Budget: $0.00 a month\nSpent this month: $1.00\n");
  });

  test("budget refuses a value that isn't a plain non-negative number before reading api-token", async () => {
    const emptyStateDir = mkdtempSync(join(tmpdir(), "t3modal-cli-notoken-"));
    try {
      const noTokenEnv = { T3MODAL_STATE_DIR: emptyStateDir };
      // The shell turns "$5" into "", so the empty value gets the same hint.
      for (const bad of ["", "$5", "abc", "-1", "5usd", "1e3", "0x10", "Infinity", ".5", "5."]) {
        const c = captureIo();
        expect(await runCli(["budget", bad], { env: noTokenEnv, io: c.io })).toBe(1);
        expect(c.stderr()).toBe(`Budget "${bad}" must be a number of dollars, such as 5. Leave out the "$".\n`);
      }
      const huge = "9".repeat(400);
      const tooBig = captureIo();
      expect(await runCli(["budget", huge], { env: noTokenEnv, io: tooBig.io })).toBe(1);
      expect(tooBig.stderr()).toBe(`Budget "${huge}" must be a number of dollars, such as 5. Leave out the "$".\n`);

      const extra = captureIo();
      expect(await runCli(["budget", "5", "6"], { env: noTokenEnv, io: extra.io })).toBe(1);
      expect(extra.stderr()).toBe('Unexpected argument "6" for budget\n');
    } finally {
      rmSync(emptyStateDir, { recursive: true, force: true });
    }
  });

  test("budget shows the controller's refusal of a budget over its limit", async () => {
    const c = captureIo();
    expect(await runCli(["budget", "100000.01"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(1);
    expect(c.stderr()).toBe("monthlyUsd must be a number of dollars from 0 to 100000\n");
    expect(budgetReport.monthlyUsd).toBe(20);

    const top = captureIo();
    expect(await runCli(["budget", "100000"], { env: cliEnv(), io: top.io, clock: () => now })).toBe(0);
    expect(budgetReport.monthlyUsd).toBe(100_000);
  });

  test("budget shows the UTC day the budget first refused a wake this month", async () => {
    budgetReport = { monthlyUsd: 5, spentUsd: 5.5, blockedAt: Date.UTC(2026, 11, 3, 23, 30) };
    const c = captureIo();
    expect(await runCli(["budget"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    expect(c.stdout()).toBe(
      "Budget: $5.00 a month\nSpent this month: $5.50, 110% of the budget\nThe budget refused a wake on 2026-12-03 UTC.\n",
    );
  });

  test("status shows each machine's reported and estimated cost this month", async () => {
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    expect(await runCli(["create", "ci"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    usageReport = {
      statsUntil: now,
      machines: [
        { id: "m_1", name: "dev", deleted: false, costByDay: { "2023-11-14": 1 }, reportedUsd: 1, estimatedUsd: 0.234 },
        { id: "m_2", name: "ci", deleted: false, costByDay: {}, reportedUsd: 0, estimatedUsd: 0 },
      ],
      totalUsd: 1.234,
    };
    const s = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    const lines = s.stdout().split("\n");
    expect(lines.find((l) => l.startsWith("dev "))).toEndWith("  $1.23 this month");
    expect(lines.find((l) => l.startsWith("ci "))).toEndWith("  $0.00 this month");

    expect(s.stdout()).toEndWith("\nTotal this month: $1.23\nController cost is unavailable.\n");

    const l = captureIo();
    expect(await runCli(["list"], { env: cliEnv(), io: l.io, clock: () => now })).toBe(0);
    expect(l.stdout()).not.toContain("this month");
  });

  test("status names the share of machines the laptop doesn't know and keeps the controller's total", async () => {
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    usageReport = {
      statsUntil: now,
      machines: [
        { id: "m_1", name: "dev", deleted: false, costByDay: {}, reportedUsd: 1, estimatedUsd: 0 },
        { id: "m_elsewhere", name: "far", deleted: false, costByDay: {}, reportedUsd: 0.5, estimatedUsd: 0.25 },
        { id: "m_old", name: "old", deleted: true, costByDay: {}, reportedUsd: 0.25, estimatedUsd: 0 },
      ],
      totalUsd: 2.01,
    };
    const s = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout()).toEndWith(
      "  $1.00 this month\nTotal this month: $2.01, including $0.25 for deleted machines and $0.75 for other machines\nController cost is unavailable.\n",
    );

    usageReport = { ...usageReport, machines: usageReport.machines.slice(0, 2), totalUsd: 1.75 };
    const only = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: only.io, clock: () => now })).toBe(0);
    expect(only.stdout()).toEndWith("\nTotal this month: $1.75, including $0.75 for other machines\nController cost is unavailable.\n");
  });

  test("status shows the controller's own cost as a separate estimate, or says it is unavailable", async () => {
    usageReport = { statsUntil: now, machines: [], totalUsd: 0, controllerUsd: 0.375 };
    const s = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout()).toBe(
      "No machines.\nTotal this month: $0.00\nController: about $0.38 this month to yesterday, outside the budget\n",
    );

    usageReport = { statsUntil: now, machines: [], totalUsd: 0, controllerUsd: 0 };
    const zero = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: zero.io, clock: () => now })).toBe(0);
    expect(zero.stdout()).toEndWith("\nController: about $0.00 this month to yesterday, outside the budget\n");

    for (const controllerUsd of [null, undefined]) {
      usageReport = { statsUntil: now, machines: [], totalUsd: 0, controllerUsd };
      const u = captureIo();
      expect(await runCli(["status"], { env: cliEnv(), io: u.io, clock: () => now })).toBe(0);
      expect(u.stdout()).toEndWith("\nController cost is unavailable.\n");
    }
  });

  test("status with a name shows that machine's cost this month", async () => {
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    usageReport = {
      statsUntil: now,
      machines: [{ id: "m_1", name: "dev", deleted: false, costByDay: {}, reportedUsd: 0.5, estimatedUsd: 0.25 }],
      totalUsd: 0.75,
    };
    const s = captureIo();
    expect(await runCli(["status", "dev"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout()).toEndWith("\nCost this month: $0.75\n");

    const w = captureIo();
    expect(await runCli(["wake", "dev"], { env: cliEnv(), io: w.io, clock: () => now })).toBe(0);
    expect(w.stdout()).not.toContain("Cost this month");
  });

  test("status still lists the machines and says the cost is unavailable when the controller can't report usage", async () => {
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    usageReport = new ControllerTransportError("controller did not answer");
    const s = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout()).toStartWith("dev  running");
    expect(s.stdout()).not.toContain("this month\n");
    expect(s.stdout()).toEndWith("restarts in 22 h  capture none\nCost this month is unavailable. controller did not answer\n");

    const d = captureIo();
    expect(await runCli(["status", "dev"], { env: cliEnv(), io: d.io, clock: () => now })).toBe(0);
    expect(d.stdout()).toContain("Name: dev\n");
    expect(d.stdout()).toEndWith("\nCost this month is unavailable. controller did not answer\n");
  });

  test("status counts deleted machines in the total and says how much they cost", async () => {
    usageReport = {
      statsUntil: now,
      machines: [
        { id: "m_old", name: "old", deleted: true, costByDay: { "2023-11-01": 0.3 }, reportedUsd: 0.3, estimatedUsd: 0.1 },
        { id: "m_x", name: null, deleted: true, costByDay: { "2023-11-02": 0.05 }, reportedUsd: 0.05, estimatedUsd: 0 },
      ],
      totalUsd: 0.45,
    };
    const empty = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: empty.io, clock: () => now })).toBe(0);
    expect(empty.stdout()).toBe("No machines.\nTotal this month: $0.45, including $0.45 for deleted machines\nController cost is unavailable.\n");

    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    usageReport = {
      ...usageReport,
      machines: [...usageReport.machines, { id: "m_1", name: "dev", deleted: false, costByDay: {}, reportedUsd: 2, estimatedUsd: 0 }],
      totalUsd: 2.45,
    };
    const s = captureIo();
    expect(await runCli(["status"], { env: cliEnv(), io: s.io, clock: () => now })).toBe(0);
    expect(s.stdout()).not.toContain("old");
    expect(s.stdout()).toEndWith("  $2.00 this month\nTotal this month: $2.45, including $0.45 for deleted machines\nController cost is unavailable.\n");
  });

  test("a wake refusal that lacks the spend or the budget falls back to the controller's message and the --force hint", async () => {
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    const m = machines.get("m_1")!;
    machines.set("m_1", { ...m, power: "stopped", sandboxId: null, endpoints: null });
    budgetBlocked = true;
    for (const numbers of [[Number.NaN, Number.NaN], [Number.NaN, 20], [20.5, Number.NaN]] as [number, number][]) {
      budgetNumbers = numbers;
      const c = captureIo();
      expect(await runCli(["wake", "dev"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(1);
      expect(c.stderr()).toBe("over budget. Pass --force to override the monthly budget for one wake.\n");
    }
  });

  test("create over the budget is refused with the budget, the spend and the --force command", async () => {
    budgetBlocked = true;
    const blocked = captureIo();
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: blocked.io, clock: () => now, clipboard: noClipboard })).toBe(1);
    expect(blocked.stderr()).toBe(
      'The $20.00 monthly budget is reached, with $20.50 spent this month. Run "t3modal create dev --size small --force" to create dev anyway.\n',
    );

    const forced = captureIo();
    expect(await runCli(["create", "dev", "--force"], { env: cliEnv(), io: forced.io, clock: () => now, clipboard: noClipboard })).toBe(0);
    expect(forced.stdout()).toContain("running");
  });

  test("a refused create suggests the full create command with its size and T3 version", async () => {
    budgetBlocked = true;
    const c = captureIo();
    expect(
      await runCli(["create", "big", "--size", "large", "--t3-version", "0.1.10"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard }),
    ).toBe(1);
    expect(c.stderr()).toBe(
      'The $20.00 monthly budget is reached, with $20.50 spent this month. Run "t3modal create big --size large --t3-version 0.1.10 --force" to create big anyway.\n',
    );

    const plain = captureIo();
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: plain.io, clock: () => now, clipboard: noClipboard })).toBe(1);
    expect(plain.stderr()).toContain('Run "t3modal create dev --force" to create dev anyway.');
  });

  test("a create refusal that lacks the spend or the budget names create in the --force hint", async () => {
    budgetBlocked = true;
    budgetNumbers = [Number.NaN, Number.NaN];
    const c = captureIo();
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard })).toBe(1);
    expect(c.stderr()).toBe("over budget. Pass --force to override the monthly budget for one create.\n");
  });

  test("delete refuses while an agent works with --anyway hint and deletes with --anyway", async () => {
    const c = captureIo();
    expect(await runCli(["create", "dev"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard })).toBe(0);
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

    // Only sleep adds the run-again hint to a busy answer, with a period between.
    const busySrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ error: "busy", message: "machine dev is starting" }, { status: 409 });
      },
    });
    try {
      const env = { T3MODAL_STATE_DIR: dir, T3MODAL_API_PORT: String(busySrv.port) };
      const sleepIo = captureIo();
      expect(await runCli(["sleep", "dev"], { env, io: sleepIo.io })).toBe(1);
      expect(sleepIo.stderr()).toBe('machine dev is starting. Run "t3modal sleep dev" again in a minute.\n');
      const resizeIo = captureIo();
      expect(await runCli(["resize", "dev", "large"], { env, io: resizeIo.io })).toBe(1);
      expect(resizeIo.stderr()).toBe("machine dev is starting\n");
    } finally {
      busySrv.stop(true);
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

      const badSleep = captureIo();
      expect(await runCli(["sleep"], { env: noTokenEnv, io: badSleep.io })).toBe(1);
      expect(badSleep.stderr()).toContain("sleep requires a machine name");
      expect(badSleep.stderr()).not.toContain("API token");

      const badSleepFlag = captureIo();
      expect(await runCli(["sleep", "dev", "--bad"], { env: noTokenEnv, io: badSleepFlag.io })).toBe(1);
      expect(badSleepFlag.stderr()).toContain('Unknown option "--bad" for sleep');

      const badSleepExtra = captureIo();
      expect(await runCli(["sleep", "dev", "extra"], { env: noTokenEnv, io: badSleepExtra.io })).toBe(1);
      expect(badSleepExtra.stderr()).toContain('Unexpected argument "extra" for sleep');

      const badResize = captureIo();
      expect(await runCli(["resize", "dev"], { env: noTokenEnv, io: badResize.io })).toBe(1);
      expect(badResize.stderr()).toContain("resize requires a machine name and size");
      expect(badResize.stderr()).not.toContain("API token");

      const badResizeFlag = captureIo();
      expect(await runCli(["resize", "dev", "--large"], { env: noTokenEnv, io: badResizeFlag.io })).toBe(1);
      expect(badResizeFlag.stderr()).toContain('Unknown option "--large" for resize');

      const badResizeExtra = captureIo();
      expect(await runCli(["resize", "dev", "large", "extra"], { env: noTokenEnv, io: badResizeExtra.io })).toBe(1);
      expect(badResizeExtra.stderr()).toContain('Unexpected argument "extra" for resize');
    } finally {
      rmSync(emptyStateDir, { recursive: true, force: true });
    }
  });

  test("sleep puts an idle machine to sleep and prints busy error without --anyway when working", async () => {
    const c = captureIo();
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard })).toBe(0);

    workingThreads = 1;
    const busy = captureIo();
    expect(await runCli(["sleep", "dev"], { env: cliEnv(), io: busy.io, clock: () => now })).toBe(1);
    expect(busy.stderr()).toBe('dev was working, for example right after the last action or because an agent or a process was busy. The sleep was not done, and nothing was lost. Run "t3modal sleep dev" again in a minute.\n');

    workingThreads = 0;
    const slept = captureIo();
    expect(await runCli(["sleep", "dev"], { env: cliEnv(), io: slept.io, clock: () => now })).toBe(0);
    expect(slept.stdout()).toContain("Power: stopped");
  });

  test("settings shows that a machine reruns its terminal commands, which a machine from before the setting does too", async () => {
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    machines.set("m_1", { ...machines.get("m_1")!, rerunCommands: true });
    const c = captureIo();
    expect(await runCli(["settings", "dev"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    expect(c.stdout()).toBe("Rerun terminal commands after a fresh boot: on\n");
    // A controller from before the setting answers with no rerunCommands key.
    const { rerunCommands: _, ...older } = machines.get("m_1")!;
    machines.set("m_1", older);
    expect("rerunCommands" in machines.get("m_1")!).toBe(false);
    const again = captureIo();
    expect(await runCli(["settings", "dev"], { env: cliEnv(), io: again.io, clock: () => now })).toBe(0);
    expect(again.stdout()).toBe("Rerun terminal commands after a fresh boot: on\n");
  });

  test("a change while the machine starts says the boot under way keeps the old setting", async () => {
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    machines.set("m_1", { ...machines.get("m_1")!, power: "starting" });
    const c = captureIo();
    expect(await runCli(["settings", "dev", "--rerun-commands", "off"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(0);
    expect(c.stdout()).toBe(
      "Rerun terminal commands after a fresh boot: off\nThis applies from the machine's next fresh boot. The boot under way keeps the old setting.\n",
    );
    const shown = captureIo();
    expect(await runCli(["settings", "dev"], { env: cliEnv(), io: shown.io, clock: () => now })).toBe(0);
    expect(shown.stdout()).toBe("Rerun terminal commands after a fresh boot: off\n");
  });

  test("settings --rerun-commands off turns the reruns off from the next fresh boot, and on turns them back on", async () => {
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    const off = captureIo();
    expect(await runCli(["settings", "dev", "--rerun-commands", "off"], { env: cliEnv(), io: off.io, clock: () => now })).toBe(0);
    expect(off.stdout()).toBe("Rerun terminal commands after a fresh boot: off\nThis applies from the machine's next fresh boot.\n");
    expect(machines.get("m_1")!.rerunCommands).toBe(false);
    const shown = captureIo();
    expect(await runCli(["settings", "dev"], { env: cliEnv(), io: shown.io, clock: () => now })).toBe(0);
    expect(shown.stdout()).toBe("Rerun terminal commands after a fresh boot: off\n");
    expect(await runCli(["settings", "dev", "--rerun-commands", "on"], { env: cliEnv(), io: captureIo().io, clock: () => now })).toBe(0);
    expect(machines.get("m_1")!.rerunCommands).toBe(true);
  });

  test("settings for an unknown machine fails with not found", async () => {
    const c = captureIo();
    expect(await runCli(["settings", "ghost"], { env: cliEnv(), io: c.io, clock: () => now })).toBe(1);
    expect(c.stderr()).toContain("ghost");
  });

  test("settings refuses a value other than on or off, an unknown option and a missing name before reading api-token", async () => {
    const noTokenEnv = { T3MODAL_STATE_DIR: mkdtempSync(join(tmpdir(), "t3modal-cli-notoken-")) };
    const cases: [string[], string][] = [
      [["settings", "dev", "--rerun-commands", "yes"], 'The value for --rerun-commands must be on or off, not "yes"\n'],
      [["settings", "dev", "--rerun-commands"], "--rerun-commands needs on or off\n"],
      [["settings", "dev", "--other"], 'Unknown option "--other" for settings\n'],
      [["settings", "dev", "extra"], 'Unexpected argument "extra" for settings\n'],
      [["settings"], "settings requires a machine name: t3modal settings <name> [--rerun-commands on|off]\n"],
    ];
    for (const [args, message] of cases) {
      const c = captureIo();
      expect(await runCli(args, { env: noTokenEnv, io: c.io })).toBe(1);
      expect(c.stderr()).toBe(message);
    }
    rmSync(noTokenEnv.T3MODAL_STATE_DIR, { recursive: true, force: true });
  });

  test("the local API refuses settings with a key other than rerunCommands, as the controller does", async () => {
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    for (const body of [{ rerunCommands: false, extra: 1 }, { extra: 1 }]) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/machines/dev/settings`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request", message: "settings take only rerunCommands" });
    }
    expect(machines.get("m_1")!.rerunCommands).toBeUndefined();
  });

  test("the local API refuses settings whose rerunCommands isn't a boolean", async () => {
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: captureIo().io, clock: () => now, clipboard: noClipboard })).toBe(0);
    for (const body of [{ rerunCommands: "off" }, {}, { rerunCommands: null }]) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/machines/dev/settings`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request", message: "rerunCommands must be a boolean" });
    }
    expect(machines.get("m_1")!.rerunCommands).toBeUndefined();
  });

  test("resize applies immediately on idle machine, queues pendingSize on working and stopped machines, shows it in list and status, and prints wakeSkipped notice", async () => {
    const c = captureIo();
    expect(await runCli(["create", "dev", "--size", "small"], { env: cliEnv(), io: c.io, clock: () => now, clipboard: noClipboard })).toBe(0);

    // Idle resize applies immediately.
    const idleResize = captureIo();
    expect(await runCli(["resize", "dev", "default"], { env: cliEnv(), io: idleResize.io, clock: () => now })).toBe(0);
    expect(idleResize.stdout()).toContain("Size: default");
    expect(idleResize.stdout()).not.toContain("Pending size");
    expect(idleResize.stdout()).not.toContain("cli-hidden");

    // Working resize queues pendingSize, visible in status and list.
    workingThreads = 1;
    const workingResize = captureIo();
    expect(await runCli(["resize", "dev", "large"], { env: cliEnv(), io: workingResize.io, clock: () => now })).toBe(0);
    expect(workingResize.stdout()).toContain("Size: default");
    expect(workingResize.stdout()).toContain("Pending size: large");

    const statusPending = captureIo();
    expect(await runCli(["status", "dev"], { env: cliEnv(), io: statusPending.io, clock: () => now })).toBe(0);
    expect(statusPending.stdout()).toContain("Pending size: large (after next sleep)");

    const listPending = captureIo();
    expect(await runCli(["list"], { env: cliEnv(), io: listPending.io, clock: () => now })).toBe(0);
    expect(listPending.stdout()).toContain("default -> large");

    // Skipped wakeAfter exits 0 with stopped view, Pending size (next wake) and a wake notice.
    workingThreads = 0;
    forceWakeSkipped = "too_soon";
    const skippedResize = captureIo();
    expect(await runCli(["resize", "dev", "small"], { env: cliEnv(), io: skippedResize.io, clock: () => now })).toBe(0);
    expect(skippedResize.stdout()).toContain("Power: stopped");
    expect(skippedResize.stdout()).toContain("Pending size: small (next wake)");
    expect(skippedResize.stdout()).toContain('Run "t3modal wake dev"');

    // Budget-exceeded wakeSkipped prints --force guidance.
    const m = machines.get("m_1")!;
    machines.set("m_1", {
      ...m,
      power: "running",
      sandboxId: "sb-again",
      endpoints: {
        t3: { url: "https://t3-again.modal.host", token: "cli-hidden-t3-a" },
        daemon: { url: "https://daemon-again.modal.host", token: "cli-hidden-d-a" },
      },
    });
    forceWakeSkipped = "budget_exceeded";
    const budgetSkippedResize = captureIo();
    expect(await runCli(["resize", "dev", "large"], { env: cliEnv(), io: budgetSkippedResize.io, clock: () => now })).toBe(0);
    expect(budgetSkippedResize.stdout()).toContain("t3modal wake dev --force");

    // A drain that fails after the size was queued exits 1 and says the size is queued.
    forceWakeSkipped = null;
    machines.set("m_1", {
      ...machines.get("m_1")!,
      size: "small",
      power: "running",
      sandboxId: "sb-drain",
      pendingSize: null,
      endpoints: {
        t3: { url: "https://t3-drain.modal.host", token: "cli-hidden-t3-dr" },
        daemon: { url: "https://daemon-drain.modal.host", token: "cli-hidden-d-dr" },
      },
    });
    drainError = new Error("daemon unreachable");
    const failedDrainResize = captureIo();
    expect(await runCli(["resize", "dev", "default"], { env: cliEnv(), io: failedDrainResize.io, clock: () => now })).toBe(1);
    expect(failedDrainResize.stderr()).toBe(
      "The new size default is queued for dev and applies at its next sleep. Draining it now failed: daemon unreachable\n",
    );
    drainError = null;

    // Usage includes sleep and resize.
    const help = captureIo();
    expect(await runCli(["--help"], { env: cliEnv(), io: help.io })).toBe(0);
    expect(help.stdout()).toContain("t3modal sleep");
    expect(help.stdout()).toContain("t3modal resize");
  });
});

describe("t3modal mcp", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-cli-mcp-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("mcp headers prints the bearer header from the token file", async () => {
    const token = ensureApiToken(dir);
    const cap = captureIo();
    const code = await runCli(["mcp", "headers"], { env: { T3MODAL_STATE_DIR: dir }, io: cap.io });
    expect(code).toBe(0);
    expect(cap.stderr()).toBe("");
    expect(JSON.parse(cap.stdout())).toEqual({ Authorization: `Bearer ${token}` });
  });

  test("mcp headers prints nothing when the token file can be read by the group or others", async () => {
    ensureApiToken(dir);
    const tokenPath = join(dir, "api-token");
    for (const mode of [0o640, 0o604, 0o620]) {
      chmodSync(tokenPath, mode);
      const cap = captureIo();
      expect(await runCli(["mcp", "headers"], { env: { T3MODAL_STATE_DIR: dir }, io: cap.io })).toBe(1);
      expect(cap.stdout()).toBe("");
      expect(cap.stderr()).toBe(
        `The API token file at ${tokenPath} can be read or written by others. Run "chmod 600 ${tokenPath}" first.\n`,
      );
    }
  });

  test("mcp headers fails with a plain message when there is no token file", async () => {
    const cap = captureIo();
    const code = await runCli(["mcp", "headers"], { env: { T3MODAL_STATE_DIR: dir }, io: cap.io });
    expect(code).toBe(1);
    expect(cap.stdout()).toBe("");
    expect(cap.stderr()).toBe(
      `API token file not found at ${join(dir, "api-token")}. Start the service with "t3modal service install" first.\n`,
    );
  });

  test("mcp prints how to add the server to Claude Code and Codex, with the service's port and no token", async () => {
    const token = ensureApiToken(dir);
    const cap = captureIo();
    const code = await runCli(["mcp"], { env: { T3MODAL_STATE_DIR: dir, T3MODAL_API_PORT: "4123" }, io: cap.io });
    expect(code).toBe(0);
    expect(cap.stdout()).toContain(
      `claude mcp add-json --scope user t3modal '{"type":"http","url":"http://127.0.0.1:4123/mcp","headersHelper":"t3modal mcp headers"}'`,
    );
    expect(cap.stdout()).toContain(
      '[mcp_servers.t3modal]\nurl = "http://127.0.0.1:4123/mcp"\nhttp_headers_helper = "t3modal mcp headers"\n',
    );
    expect(cap.stdout()).not.toContain(token);

    const bad = captureIo();
    expect(await runCli(["mcp", "token"], { env: { T3MODAL_STATE_DIR: dir }, io: bad.io })).toBe(1);
    expect(bad.stderr()).toBe('Unknown mcp command "token". Run "t3modal mcp" or "t3modal mcp headers".\n');

    const extra = captureIo();
    expect(await runCli(["mcp", "headers", "--json"], { env: { T3MODAL_STATE_DIR: dir }, io: extra.io })).toBe(1);
    expect(extra.stdout()).toBe("");
    expect(extra.stderr()).toBe('Unknown mcp command "headers --json". Run "t3modal mcp" or "t3modal mcp headers".\n');
  });
});

/** Writes a committed capture with stand-in parts, as the store keeps it. */
function writeSampleCapture(stateDir: string, machineId: string, sequence: number): void {
  writePendingCapture(stateDir, {
    machineId,
    sequence,
    capturedAt: 1,
    parts: { descriptor: {}, config: {}, shell: {}, lifecycle: [], authAccess: {}, terminalMetadata: {} } as unknown as CaptureParts,
    threads: [],
  }).commit();
}
