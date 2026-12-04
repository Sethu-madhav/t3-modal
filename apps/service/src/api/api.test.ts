import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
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
import {
  BudgetExceededError,
  NotFoundError,
  type Cloud,
  type CreateMachineRequest,
  type ListMachinesResult,
} from "../cloud/index.ts";
import { DaemonBusyError, DaemonError, DaemonLockedOutError, type DaemonClient } from "../daemon/index.ts";
import type { SecretStore } from "../keychain/index.ts";
import { MachineRuntime, ResizeQueuedError } from "../machines/index.ts";
import { StateStore } from "../state/index.ts";
import { MAX_LOCAL_API_BODY_BYTES, startLocalApi, type LocalApiServer } from "./index.ts";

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

function makeFakeDeps(dir: string) {
  const machines = new Map<string, ControllerMachine>();
  const ops = new Map<string, ControllerOp>();
  let seq = 0;
  let forceBudgetBlock = false;
  let workingThreads = 0;

  const cloud: Cloud = {
    async version(): Promise<ControllerVersion> {
      return { revision: "20", modal: "1.6.4" };
    },
    async create(req: CreateMachineRequest): Promise<CreateMachineResponse> {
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
      if (workingThreads > 0) {
        throw new DaemonBusyError("agent working");
      }
      for (const [id, m] of machines.entries()) {
        if (opts.wakeAfter && m.pendingSize) {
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
  };
}

describe("Local API", () => {
  let dir: string;
  let server: LocalApiServer | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-api-"));
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  test("rejects empty apiToken at startup and listens on 127.0.0.1 only", () => {
    const { runtime } = makeFakeDeps(dir);
    expect(() => startLocalApi({ runtime, apiToken: "", port: 0 })).toThrow();

    server = startLocalApi({ runtime, apiToken: "local-secret-tok", port: 0 });
    expect(server.hostname).toBe("127.0.0.1");
    expect(server.port).toBeGreaterThan(0);
  });

  test("rejects missing or wrong bearer token with 401 and any Origin header with 403", async () => {
    const { runtime } = makeFakeDeps(dir);
    const token = "local-api-secret-token";
    server = startLocalApi({ runtime, apiToken: token, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    // Missing token -> 401.
    const noAuth = await fetch(`${base}/health`);
    expect(noAuth.status).toBe(401);

    // Wrong token -> 401.
    const badAuth = await fetch(`${base}/health`, { headers: { Authorization: "Bearer wrong" } });
    expect(badAuth.status).toBe(401);

    // Valid token + Origin header -> 403.
    const browserOrigin = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
    });
    expect(browserOrigin.status).toBe(403);
    expect(await browserOrigin.json()).toEqual({ error: "forbidden_origin" });

    // Even empty or localhost Origin header -> 403.
    const localhostOrigin = await fetch(`${base}/machines`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "http://127.0.0.1:3000" },
    });
    expect(localhostOrigin.status).toBe(403);

    // Valid token and no Origin -> 200.
    const ok = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  });

  test("rejects request bodies larger than 64 KiB with 400 and Connection: close", async () => {
    const { runtime } = makeFakeDeps(dir);
    const token = "tok-1";
    server = startLocalApi({ runtime, apiToken: token, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    const huge = "x".repeat(MAX_LOCAL_API_BODY_BYTES + 128);
    const res = await fetch(`${base}/machines`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: huge }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("connection")?.toLowerCase()).toBe("close");
    expect((await res.json()) as { error: string }).toMatchObject({ error: "body_too_large" });

    // Chunked stream with no Content-Length header is also rejected once over 64 KiB.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_LOCAL_API_BODY_BYTES + 16).fill(97));
        controller.close();
      },
    });
    const streamed = await fetch(`${base}/machines`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: stream,
    });
    expect(streamed.status).toBe(400);
    expect((await streamed.json()) as { error: string }).toMatchObject({ error: "body_too_large" });

    // Oversized Content-Length is rejected immediately before reading any body bytes.
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port: server!.port }, () => {
        sock.write(
          `POST /machines HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${MAX_LOCAL_API_BODY_BYTES + 1}\r\n\r\n`,
        );
      });
      let data = "";
      sock.setTimeout(2_000, () => {
        sock.destroy();
        reject(new Error("timed out waiting for immediate Content-Length rejection"));
      });
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
        if (data.includes("body_too_large")) {
          sock.destroy();
          resolve(data);
        }
      });
      sock.on("error", reject);
    });
    expect(rawResponse).toContain("400");
    expect(rawResponse).toContain("body_too_large");
  });

  test("serves create, list, status, wake and delete, maps typed errors, and never leaks connect tokens or secrets", async () => {
    const deps = makeFakeDeps(dir);
    const token = "tok-2";
    server = startLocalApi({ runtime: deps.runtime, apiToken: token, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // Create -> 201 with localUrl and base t3Url, 0 tokens or secrets.
    const createRes = await fetch(`${base}/machines`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "dev", size: "small" }),
    });
    expect(createRes.status).toBe(201);
    const createdText = await createRes.text();
    expect(createdText).not.toContain("secret-connect");
    expect(createdText).not.toContain("mach-secret");
    expect(createdText).not.toContain("secret-upstream");
    const created = JSON.parse(createdText);
    expect(created.name).toBe("dev");
    expect(created.localUrl).toBe("http://127.0.0.1:4773");
    expect(created.t3Url).toBe("https://t3-1.modal.host");

    // List -> 200.
    const listRes = await fetch(`${base}/machines`, { headers });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { machines: Array<{ name: string }> };
    expect(listed.machines.map((m) => m.name)).toEqual(["dev"]);

    // Status by name and by id -> 200; unknown -> 404.
    expect((await fetch(`${base}/machines/dev`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/machines/${created.id}`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/machines/nope`, { headers })).status).toBe(404);

    // Invalid name -> 400.
    expect(
      (await fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name: "-bad" }) })).status,
    ).toBe(400);

    // Budget exceeded on wake -> 402 with spentUsd and monthlyUsd; force -> 200.
    await deps.cloud.terminate(created.id);
    deps.setBudgetBlock(true);
    const blockedWake = await fetch(`${base}/machines/dev/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ force: false }),
    });
    expect(blockedWake.status).toBe(402);
    expect(await blockedWake.json()).toMatchObject({ error: "budget_exceeded", spentUsd: 21, monthlyUsd: 20 });

    const forcedWake = await fetch(`${base}/machines/dev/wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ force: true }),
    });
    expect(forcedWake.status).toBe(200);
    const wakeText = await forcedWake.text();
    expect(wakeText).not.toContain("secret-connect-woke");

    // Working agent blocks delete with 409 agent_working unless anyway=true.
    deps.setWorkingThreads(1);
    const blockedDel = await fetch(`${base}/machines/dev`, { method: "DELETE", headers });
    expect(blockedDel.status).toBe(409);
    expect(await blockedDel.json()).toMatchObject({ error: "agent_working" });

    const forcedDel = await fetch(`${base}/machines/dev?anyway=true`, { method: "DELETE", headers });
    expect(forcedDel.status).toBe(200);
    expect(await forcedDel.json()).toEqual({ deleted: true });

    // Unknown route -> 404.
    expect((await fetch(`${base}/unknown-route`, { headers })).status).toBe(404);
  });

  test("rejects malformed JSON, non-object bodies, invalid field types and malformed URI encoding with 400", async () => {
    const deps = makeFakeDeps(dir);
    const token = "tok-3";
    server = startLocalApi({ runtime: deps.runtime, apiToken: token, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // Malformed JSON.
    expect((await fetch(`${base}/machines`, { method: "POST", headers, body: "{bad" })).status).toBe(400);
    // JSON array instead of object (both required POST /machines and optional-body POST /wake).
    expect((await fetch(`${base}/machines`, { method: "POST", headers, body: "[]" })).status).toBe(400);
    expect((await fetch(`${base}/machines/dev/wake`, { method: "POST", headers, body: "[]" })).status).toBe(400);
    // Empty body on required POST /machines.
    expect((await fetch(`${base}/machines`, { method: "POST", headers })).status).toBe(400);
    // Invalid field types on POST /machines.
    expect((await fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name: 123 }) })).status).toBe(400);
    expect((await fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name: "dev", size: 99 }) })).status).toBe(400);
    expect((await fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name: "dev", t3Version: 1 }) })).status).toBe(400);
    expect((await fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name: "dev", force: "yes" }) })).status).toBe(400);
    // Invalid field types on wake and delete.
    expect((await fetch(`${base}/machines/dev/wake`, { method: "POST", headers, body: JSON.stringify({ force: "yes" }) })).status).toBe(400);
    expect((await fetch(`${base}/machines/dev`, { method: "DELETE", headers, body: JSON.stringify({ anyway: "yes" }) })).status).toBe(400);
    // Malformed URI encoding.
    expect((await fetch(`${base}/machines/%E0%A4%A`, { headers })).status).toBe(400);
  });

  test("serves POST /machines/{name}/sleep and POST /machines/{name}/resize with validation, auth, origin check and error mapping", async () => {
    const deps = makeFakeDeps(dir);
    const token = "tok-sleep-resize";
    server = startLocalApi({ runtime: deps.runtime, apiToken: token, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    expect(
      (await fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name: "dev", size: "small" }) })).status,
    ).toBe(201);

    // Origin header rejected on sleep and resize.
    expect(
      (await fetch(`${base}/machines/dev/sleep`, { method: "POST", headers: { ...headers, Origin: "https://evil.example" } })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/machines/dev/resize`, {
          method: "POST",
          headers: { ...headers, Origin: "https://evil.example" },
          body: JSON.stringify({ size: "large" }),
        })
      ).status,
    ).toBe(403);

    // Invalid resize body or size -> 400.
    expect((await fetch(`${base}/machines/dev/resize`, { method: "POST", headers })).status).toBe(400);
    const nonStringSize = await fetch(`${base}/machines/dev/resize`, {
      method: "POST",
      headers,
      body: JSON.stringify({ size: 123 }),
    });
    expect(nonStringSize.status).toBe(400);
    expect(await nonStringSize.json()).toMatchObject({ error: "bad_request" });
    const badSize = await fetch(`${base}/machines/dev/resize`, {
      method: "POST",
      headers,
      body: JSON.stringify({ size: "giant" }),
    });
    expect(badSize.status).toBe(400);
    expect(await badSize.json()).toMatchObject({ error: "unknown_size" });

    // Unknown machine -> 404.
    expect((await fetch(`${base}/machines/missing/sleep`, { method: "POST", headers })).status).toBe(404);
    expect(
      (await fetch(`${base}/machines/missing/resize`, { method: "POST", headers, body: JSON.stringify({ size: "large" }) })).status,
    ).toBe(404);

    // Working machine: sleep -> 409 busy, resize -> 200 with pendingSize queued.
    deps.setWorkingThreads(1);
    const busySleep = await fetch(`${base}/machines/dev/sleep`, { method: "POST", headers });
    expect(busySleep.status).toBe(409);
    expect(await busySleep.json()).toMatchObject({ error: "busy" });

    const queuedResize = await fetch(`${base}/machines/dev/resize`, {
      method: "POST",
      headers,
      body: JSON.stringify({ size: "large" }),
    });
    expect(queuedResize.status).toBe(200);
    expect(await queuedResize.json()).toMatchObject({ size: "small", pendingSize: "large", power: "running" });

    // Idle machine: resize -> 200 at new size with no secrets leaked, sleep -> 200 stopped.
    deps.setWorkingThreads(0);
    const appliedResize = await fetch(`${base}/machines/dev/resize`, {
      method: "POST",
      headers,
      body: JSON.stringify({ size: "default" }),
    });
    expect(appliedResize.status).toBe(200);
    const resizedText = await appliedResize.text();
    expect(resizedText).not.toContain("secret-connect");
    expect(JSON.parse(resizedText)).toMatchObject({ size: "default", pendingSize: null, power: "running" });

    const slept = await fetch(`${base}/machines/dev/sleep`, { method: "POST", headers });
    expect(slept.status).toBe(200);
    expect(await slept.json()).toMatchObject({ power: "stopped" });

    // DaemonLockedOutError maps to 429 with Retry-After, and generic DaemonError maps to 502.
    deps.runtime.sleep = async () => {
      throw new DaemonLockedOutError(45, "locked out");
    };
    const lockedRes = await fetch(`${base}/machines/dev/sleep`, { method: "POST", headers });
    expect(lockedRes.status).toBe(429);
    expect(lockedRes.headers.get("retry-after")).toBe("45");

    deps.runtime.sleep = async () => {
      throw new DaemonError(500, "daemon_boom", "boom");
    };
    const errRes = await fetch(`${base}/machines/dev/sleep`, { method: "POST", headers });
    expect(errRes.status).toBe(502);
    expect(await errRes.json()).toMatchObject({ error: "daemon_boom" });

    // A resize queued on the controller whose drain failed maps to 502 resize_queued.
    deps.runtime.resize = async () => {
      throw new ResizeQueuedError("dev", "large", new DaemonError(500, "daemon_boom", "boom"));
    };
    const queuedErr = await fetch(`${base}/machines/dev/resize`, { method: "POST", headers, body: JSON.stringify({ size: "large" }) });
    expect(queuedErr.status).toBe(502);
    expect(await queuedErr.json()).toEqual({
      error: "resize_queued",
      message: "The new size large is queued for dev and applies at its next sleep. Draining it now failed: boom",
    });
  });
});
