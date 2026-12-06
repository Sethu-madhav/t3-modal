import { afterEach, describe, expect, test } from "bun:test";
import type { ControllerMachine, ControllerOp } from "@t3modal/shared";
import {
  BadGatewayError,
  BudgetExceededError,
  CloudError,
  ConflictError,
  ControllerCloud,
  ControllerTransportError,
  NotFoundError,
  OpFailedError,
  OpTimeoutError,
  StateLockedError,
  UnauthorizedError,
  ValidationError,
  redactSecrets,
} from "./index.ts";

function sampleMachine(overrides: Partial<ControllerMachine> = {}): ControllerMachine {
  return {
    id: "m_abc123",
    name: "dev",
    size: "default",
    power: "running",
    sandboxId: "sb-1",
    endpoints: {
      t3: { url: "https://t3.modal.host", token: "tok-t3" },
      daemon: { url: "https://daemon.modal.host", token: "tok-daemon" },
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
    ...overrides,
  };
}

type Handler = (req: Request, url: URL) => Response | Promise<Response>;

describe("ControllerCloud", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.stop(true);
    }
  });

  function startFakeController(handler: Handler): string {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        return handler(req, new URL(req.url));
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  }

  test("rejects an empty baseUrl or adminToken at construction", () => {
    expect(() => new ControllerCloud({ baseUrl: "", adminToken: "secret" })).toThrow();
    expect(() => new ControllerCloud({ baseUrl: "http://127.0.0.1:8000", adminToken: "" })).toThrow();
    expect(() => new ControllerCloud({ baseUrl: "http://127.0.0.1:8000", adminToken: "   " })).toThrow();
  });

  test("sends Authorization bearer header on every request and reads GET /version", async () => {
    const seenAuth: Array<string | null> = [];
    const baseUrl = startFakeController((req, url) => {
      seenAuth.push(req.headers.get("authorization"));
      expect(req.method).toBe("GET");
      expect(url.pathname).toBe("/version");
      return Response.json({ revision: "20", modal: "1.6.4" });
    });

    const cloud = new ControllerCloud({ baseUrl: `${baseUrl}/`, adminToken: "adm-secret-token" });
    expect(await cloud.version()).toEqual({ revision: "20", modal: "1.6.4" });
    expect(seenAuth).toEqual(["Bearer adm-secret-token"]);
  });

  test("create posts to /machines with name, size, t3Version and force", async () => {
    let seenBody: unknown = null;
    const baseUrl = startFakeController(async (req, url) => {
      expect(req.method).toBe("POST");
      expect(url.pathname).toBe("/machines");
      seenBody = await req.json();
      return Response.json({ id: "m_new1", opId: "op_1", machineSecret: "sec_xyz" }, { status: 202 });
    });

    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
    const created = await cloud.create({ name: "dev", size: "small", t3Version: "0.1.10", force: true });
    expect(seenBody).toEqual({ name: "dev", size: "small", t3Version: "0.1.10", force: true });
    expect(created).toEqual({ id: "m_new1", opId: "op_1", machineSecret: "sec_xyz" });
  });

  test("wake returns running machine on 200 and starting opId on 202", async () => {
    let call = 0;
    const seenBodies: unknown[] = [];
    const baseUrl = startFakeController(async (req, url) => {
      expect(req.method).toBe("POST");
      expect(url.pathname).toBe("/machines/m_1/wake");
      seenBodies.push(await req.json());
      call += 1;
      if (call === 1) {
        return Response.json(sampleMachine({ id: "m_1" }), { status: 200 });
      }
      return Response.json({ opId: "op_wake2" }, { status: 202 });
    });

    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
    const r1 = await cloud.wake("m_1");
    expect(r1).toEqual({ status: "running", machine: sampleMachine({ id: "m_1" }) });

    const r2 = await cloud.wake("m_1", { force: true });
    expect(r2).toEqual({ status: "starting", opId: "op_wake2" });
    expect(seenBodies).toEqual([{ force: false }, { force: true }]);
  });

  test("waitOp polls GET /ops/{opId} until done, and throws on failed or timeout", async () => {
    let poll = 0;
    const baseUrl = startFakeController((_req, url) => {
      if (url.pathname === "/ops/op_ok") {
        poll += 1;
        const op: ControllerOp = {
          id: "op_ok",
          kind: "create",
          machineId: "m_1",
          status: poll < 3 ? "running" : "done",
          error: null,
        };
        return Response.json(op);
      }
      if (url.pathname === "/ops/op_fail") {
        const op: ControllerOp = {
          id: "op_fail",
          kind: "wake",
          machineId: "m_1",
          status: "failed",
          error: "VM sandbox could not start",
        };
        return Response.json(op);
      }
      return Response.json({
        id: "op_hang",
        kind: "wake",
        machineId: "m_1",
        status: "running",
        error: null,
      });
    });

    let now = 1_000;
    const slept: number[] = [];
    const cloud = new ControllerCloud({
      baseUrl,
      adminToken: "adm",
      clock: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });

    const done = await cloud.waitOp("op_ok", { intervalMs: 500, timeoutMs: 5_000 });
    expect(done.status).toBe("done");
    expect(slept).toEqual([500, 500]);

    await expect(cloud.waitOp("op_fail", { intervalMs: 100, timeoutMs: 1_000 })).rejects.toThrow(OpFailedError);

    now = 0;
    await expect(cloud.waitOp("op_hang", { intervalMs: 400, timeoutMs: 1_000 })).rejects.toThrow(OpTimeoutError);
  });

  test("checkpoint, endpoints, terminate, delete, status, usage and budget call their controller routes", async () => {
    const seen: string[] = [];
    const baseUrl = startFakeController((req, url) => {
      seen.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.method === "POST" && url.pathname === "/machines/m_1/checkpoint") {
        return Response.json({ opId: "op_cp" }, { status: 202 });
      }
      if (req.method === "POST" && url.pathname === "/machines/m_1/endpoints") {
        return Response.json(sampleMachine({ id: "m_1" }));
      }
      if (req.method === "POST" && url.pathname === "/machines/m_1/terminate") {
        return Response.json(sampleMachine({ id: "m_1", power: "stopped", sandboxId: null, endpoints: null }));
      }
      if (req.method === "DELETE" && url.pathname === "/machines/m_1") {
        return Response.json({});
      }
      if (req.method === "GET" && url.pathname === "/machines/m_1") {
        return Response.json(sampleMachine({ id: "m_1" }));
      }
      if (req.method === "GET" && url.pathname === "/usage") {
        return Response.json({ statsUntil: 1_700_000_000_000, machines: [], totalUsd: 1.25 });
      }
      if (req.method === "GET" && url.pathname === "/budget") {
        return Response.json({ monthlyUsd: 20, spentUsd: 1.25, blockedAt: null });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
    expect(await cloud.checkpoint("m_1")).toEqual({ opId: "op_cp" });
    expect((await cloud.endpoints("m_1")).id).toBe("m_1");
    expect((await cloud.terminate("m_1")).power).toBe("stopped");
    await cloud.delete("m_1");
    expect((await cloud.status("m_1")).id).toBe("m_1");
    expect((await cloud.usage(1_700_000_000)).totalUsd).toBe(1.25);
    expect((await cloud.usage()).totalUsd).toBe(1.25);
    expect((await cloud.budget()).monthlyUsd).toBe(20);

    expect(seen).toEqual([
      "POST /machines/m_1/checkpoint",
      "POST /machines/m_1/endpoints",
      "POST /machines/m_1/terminate",
      "DELETE /machines/m_1",
      "GET /machines/m_1",
      "GET /usage?since=1700000000",
      "GET /usage",
      "GET /budget",
    ]);
  });

  test("setBudget sends PUT /budget with monthlyUsd and maps invalid_budget to a ValidationError", async () => {
    const bodies: unknown[] = [];
    const baseUrl = startFakeController(async (req, url) => {
      if (req.method === "PUT" && url.pathname === "/budget") {
        const body = (await req.json()) as { monthlyUsd: number };
        bodies.push(body);
        if (body.monthlyUsd > 100_000) {
          return Response.json({ error: "invalid_budget", message: "monthlyUsd must be from 0 to 100000" }, { status: 400 });
        }
        return Response.json({ monthlyUsd: body.monthlyUsd, spentUsd: 3.5, blockedAt: null });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
    expect(await cloud.setBudget(5)).toEqual({ monthlyUsd: 5, spentUsd: 3.5, blockedAt: null });
    const refused = await cloud.setBudget(200_000).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).code).toBe("invalid_budget");
    expect((refused as ValidationError).message).toBe("monthlyUsd must be from 0 to 100000");
    expect(bodies).toEqual([{ monthlyUsd: 5 }, { monthlyUsd: 200_000 }]);
  });

  test("list uses GET /machines when available and supports both wrapper objects and bare arrays", async () => {
    let call = 0;
    const baseUrl = startFakeController((req, url) => {
      if (req.method === "GET" && url.pathname === "/machines") {
        call += 1;
        return call === 1
          ? Response.json({ machines: [sampleMachine({ id: "m_1" })] })
          : Response.json([sampleMachine({ id: "m_1" })]);
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
    const wrapped = await cloud.list(["m_1", "m_gone"]);
    expect(wrapped.machines.map((m) => m.id)).toEqual(["m_1"]);
    expect(wrapped.missingIds).toEqual(["m_gone"]);

    const bare = await cloud.list(["m_1", "m_gone"]);
    expect(bare.machines.map((m) => m.id)).toEqual(["m_1"]);
    expect(bare.missingIds).toEqual(["m_gone"]);
  });

  test("list falls back to per-id GET /machines/{id} on 405 or 404 and marks 404 ids as missing", async () => {
    for (const listStatus of [405, 404]) {
      const seenPaths: string[] = [];
      const baseUrl = startFakeController((req, url) => {
        seenPaths.push(`${req.method} ${url.pathname}`);
        if (url.pathname === "/machines") {
          return Response.json({ detail: "Method Not Allowed" }, { status: listStatus });
        }
        if (url.pathname === "/machines/m_1") {
          return Response.json(sampleMachine({ id: "m_1" }));
        }
        if (url.pathname === "/machines/m_missing") {
          return Response.json({ error: "not_found" }, { status: 404 });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      });

      const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
      const result = await cloud.list(["m_1", "m_missing"]);
      expect(result.machines.map((m) => m.id)).toEqual(["m_1"]);
      expect(result.missingIds).toEqual(["m_missing"]);
      expect(seenPaths).toEqual(["GET /machines", "GET /machines/m_1", "GET /machines/m_missing"]);
    }
  });

  test("maps controller error statuses to typed errors", async () => {
    const responses: Record<string, () => Response> = {
      "/machines/e400": () => Response.json({ error: "invalid_name", message: "bad name" }, { status: 400 }),
      "/machines/e401": () => Response.json({ error: "unauthorized" }, { status: 401 }),
      "/machines/e402": () =>
        Response.json(
          { error: "budget_exceeded", message: "over budget", spentUsd: 21.5, monthlyUsd: 20 },
          { status: 402 },
        ),
      "/machines/e404": () => Response.json({ error: "not_found" }, { status: 404 }),
      "/machines/e409busy": () => Response.json({ error: "busy", message: "machine is stopping" }, { status: 409 }),
      "/machines/e409nr": () => Response.json({ error: "not_running", message: "machine is stopped" }, { status: 409 }),
      "/machines/e502": () => Response.json({ error: "delete_failed", message: "sandbox stuck" }, { status: 502 }),
      "/machines/e503": () =>
        Response.json(
          { error: "state_locked", message: "lease held" },
          { status: 503, headers: { "retry-after": "4" } },
        ),
      "/machines/e500": () => Response.json({ error: "internal", message: "boom" }, { status: 500 }),
    };

    const baseUrl = startFakeController((_req, url) => responses[url.pathname]?.() ?? new Response("?", { status: 500 }));
    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });

    await expect(cloud.status("e400")).rejects.toThrow(ValidationError);
    await expect(cloud.status("e401")).rejects.toThrow(UnauthorizedError);

    try {
      await cloud.status("e402");
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(BudgetExceededError);
      const err = e as BudgetExceededError;
      expect(err.spentUsd).toBe(21.5);
      expect(err.monthlyUsd).toBe(20);
    }

    await expect(cloud.status("e404")).rejects.toThrow(NotFoundError);

    try {
      await cloud.status("e409busy");
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).code).toBe("busy");
    }

    try {
      await cloud.status("e409nr");
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ConflictError);
      expect((e as ConflictError).code).toBe("not_running");
    }

    await expect(cloud.status("e502")).rejects.toThrow(BadGatewayError);

    try {
      await cloud.status("e503");
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(StateLockedError);
      expect((e as StateLockedError).retryAfterSecs).toBe(4);
    }

    await expect(cloud.status("e500")).rejects.toThrow(CloudError);
  });

  test("a request that never gets a response throws ControllerTransportError", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    server.stop(true);

    const err = await new ControllerCloud({ baseUrl, adminToken: "admin-tok" }).version().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ControllerTransportError);
    expect((err as Error).message).toMatch(/^controller request GET \/version failed: /);
  });

  test("redacts admin token and secrets from thrown error messages", async () => {
    const adminToken = "super-secret-admin-token-999";
    const baseUrl = startFakeController(() =>
      Response.json(
        { error: "internal", message: `failed with ${adminToken} and _modal_connect_token=modal_tok_123` },
        { status: 500 },
      ),
    );

    const cloud = new ControllerCloud({ baseUrl, adminToken });
    try {
      await cloud.version();
      throw new Error("expected throw");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).not.toContain(adminToken);
      expect(msg).not.toContain("modal_tok_123");
      expect(msg).toContain("[REDACTED]");
    }

    expect(redactSecrets("Bearer abc123 and _modal_connect_token=xyz&foo=1", ["secret1"])).toBe(
      "Bearer [REDACTED] and _modal_connect_token=[REDACTED]&foo=1",
    );
  });

  test("waitOp retries transient 502, 503, 504, state_locked, invalid_json and network errors until done", async () => {
    let attempt = 0;
    const slept: number[] = [];
    let now = 0;
    const cloud = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken: "adm",
      clock: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
      fetch: (async () => {
        attempt += 1;
        if (attempt === 1) {
          return Response.json({ error: "state_locked", message: "held" }, { status: 503, headers: { "retry-after": "3" } });
        }
        if (attempt === 2) {
          return Response.json({ error: "bad_gateway", message: "proxy" }, { status: 502 });
        }
        if (attempt === 3) {
          return new Response("Gateway Timeout", { status: 504 });
        }
        if (attempt === 4) {
          return new Response("not-json", { status: 200 });
        }
        if (attempt === 5) {
          throw new Error("ECONNRESET");
        }
        return Response.json({ id: "op_1", kind: "wake", machineId: "m_1", status: "done", error: null });
      }) as unknown as typeof globalThis.fetch,
    });

    const result = await cloud.waitOp("op_1", { intervalMs: 500, timeoutMs: 20_000 });
    expect(result.status).toBe("done");
    expect(attempt).toBe(6);
    expect(slept).toEqual([3_000, 500, 500, 500, 500]);
  });

  test("waitOp throws OpTimeoutError when transient errors continue past timeoutMs", async () => {
    let now = 0;
    const cloud = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken: "adm",
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      fetch: (async () => Response.json({ error: "bad_gateway" }, { status: 502 })) as unknown as typeof globalThis.fetch,
    });

    await expect(cloud.waitOp("op_t", { intervalMs: 400, timeoutMs: 1_000 })).rejects.toThrow(OpTimeoutError);
  });

  test("waitOp fails fast on permanent 4xx errors without retrying", async () => {
    for (const [status, code, ErrClass] of [
      [401, "unauthorized", UnauthorizedError],
      [404, "not_found", NotFoundError],
      [400, "invalid", ValidationError],
      [403, "forbidden", CloudError],
    ] as const) {
      let calls = 0;
      const slept: number[] = [];
      const cloud = new ControllerCloud({
        baseUrl: "http://127.0.0.1:1",
        adminToken: "adm",
        sleep: async (ms) => {
          slept.push(ms);
        },
        fetch: (async () => {
          calls += 1;
          return Response.json({ error: code, message: code }, { status });
        }) as unknown as typeof globalThis.fetch,
      });

      await expect(cloud.waitOp("op_perm", { intervalMs: 100, timeoutMs: 5_000 })).rejects.toThrow(ErrClass);
      expect(calls).toBe(1);
      expect(slept).toEqual([]);
    }
  });

  test("waitOp validates intervalMs and timeoutMs, rejects unknown op status, and caps per-poll timeout", async () => {
    const cloud = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken: "adm",
      fetch: (async () =>
        Response.json({ id: "op_weird", kind: "wake", machineId: "m_1", status: "queued", error: null })) as unknown as typeof globalThis.fetch,
    });

    await expect(cloud.waitOp("op_1", { intervalMs: 0 })).rejects.toThrow(/intervalMs/i);
    await expect(cloud.waitOp("op_1", { intervalMs: -10 })).rejects.toThrow(/intervalMs/i);
    await expect(cloud.waitOp("op_1", { timeoutMs: -1 })).rejects.toThrow(/timeoutMs/i);
    await expect(cloud.waitOp("op_weird", { intervalMs: 100, timeoutMs: 1_000 })).rejects.toThrow(CloudError);

    // Cap per-poll request timeout to remaining waitOp budget
    const slowBase = startFakeController(async () => {
      await Bun.sleep(250);
      return Response.json({ id: "op_slow", kind: "wake", machineId: "m_1", status: "done", error: null });
    });
    const cappedCloud = new ControllerCloud({
      baseUrl: slowBase,
      adminToken: "adm",
      requestTimeoutMs: 60_000,
    });
    const t0 = Date.now();
    await expect(cappedCloud.waitOp("op_slow", { intervalMs: 50, timeoutMs: 60 })).rejects.toThrow(OpTimeoutError);
    expect(Date.now() - t0).toBeLessThan(220);
  });

  test("redacts adminToken from OpFailedError.op and from response body read failures", async () => {
    const adminToken = "adm-secret-for-op-and-body";
    const opCloud = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken,
      fetch: (async () =>
        Response.json({
          id: "op_bad",
          kind: "create",
          machineId: "m_1",
          status: "failed",
          error: `boom with ${adminToken}`,
        })) as unknown as typeof globalThis.fetch,
    });

    try {
      await opCloud.waitOp("op_bad", { intervalMs: 50, timeoutMs: 500 });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(OpFailedError);
      const err = e as OpFailedError;
      expect(err.message).not.toContain(adminToken);
      expect(err.op.error).not.toContain(adminToken);
      expect(err.op.error).toContain("[REDACTED]");
    }

    const bodyFailCloud = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken,
      fetch: (async () =>
        ({
          status: 200,
          ok: true,
          headers: new Headers(),
          text: async () => {
            throw new Error(`read failed ${adminToken}`);
          },
        }) as unknown as Response) as unknown as typeof globalThis.fetch,
    });
    try {
      await bodyFailCloud.version();
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ControllerTransportError);
      expect((e as Error).message).not.toContain(adminToken);
      expect((e as Error).message).toContain("[REDACTED]");
    }
  });

  test("list cancels response body on 404/405 fallback, validates parsed.machines, and propagates non-404/405 errors", async () => {
    let cancelled = false;
    const cancelCloud = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken: "adm",
      fetch: (async (input: string | URL | Request) => {
        const u = new URL(String(input));
        if (u.pathname === "/machines") {
          return {
            status: 405,
            ok: false,
            headers: new Headers(),
            body: {
              cancel: async () => {
                cancelled = true;
              },
            },
            text: async () => "",
          } as unknown as Response;
        }
        return Response.json(sampleMachine({ id: "m_1" }));
      }) as unknown as typeof globalThis.fetch,
    });
    const res = await cancelCloud.list(["m_1"]);
    expect(cancelled).toBe(true);
    expect(res.machines.map((m) => m.id)).toEqual(["m_1"]);

    const badShapeUrl = startFakeController(() => Response.json({ machines: "not-an-array" }));
    const badShapeCloud = new ControllerCloud({ baseUrl: badShapeUrl, adminToken: "adm" });
    await expect(badShapeCloud.list()).rejects.toThrow(CloudError);

    const errUrl = startFakeController(() => Response.json({ error: "unauthorized" }, { status: 401 }));
    const errCloud = new ControllerCloud({ baseUrl: errUrl, adminToken: "adm" });
    await expect(errCloud.list(["m_1"])).rejects.toThrow(UnauthorizedError);
  });

  test("StateLockedError defaults retryAfterSecs to 2 when Retry-After header is missing or invalid", async () => {
    const baseUrl = startFakeController((_req, url) =>
      url.pathname === "/machines/missing"
        ? Response.json({ error: "state_locked", message: "held" }, { status: 503 })
        : Response.json({ error: "state_locked", message: "held" }, { status: 503, headers: { "retry-after": "abc" } }),
    );
    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });

    for (const id of ["missing", "invalid"]) {
      try {
        await cloud.status(id);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(StateLockedError);
        expect((e as StateLockedError).retryAfterSecs).toBe(2);
      }
    }
  });

  test("resize sends POST /machines/{id}/resize with size and maps 400, 404 and 503 errors", async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    const baseUrl = startFakeController(async (req, url) => {
      const body = await req.json();
      requests.push({ method: req.method, path: url.pathname, body });
      if (url.pathname === "/machines/m_1/resize") {
        return Response.json(sampleMachine({ id: "m_1", size: "small", pendingSize: "large", lastSleepOpId: null }));
      }
      if (url.pathname === "/machines/m_bad/resize") {
        return Response.json({ error: "unknown_size", message: "unknown size" }, { status: 400 });
      }
      if (url.pathname === "/machines/m_locked/resize") {
        return Response.json({ error: "state_locked", message: "held" }, { status: 503, headers: { "retry-after": "3" } });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });
    const resized = await cloud.resize("m_1", "large");
    expect(resized.size).toBe("small");
    expect(resized.pendingSize).toBe("large");
    expect(requests[0]).toEqual({ method: "POST", path: "/machines/m_1/resize", body: { size: "large" } });

    await expect(cloud.resize("m_bad", "large")).rejects.toThrow(ValidationError);
    await expect(cloud.resize("m_missing", "large")).rejects.toThrow(NotFoundError);
    await expect(cloud.resize("m_locked", "large")).rejects.toThrow(StateLockedError);
  });

  test("setSettings sends PUT /machines/{id}/settings with rerunCommands and maps 400 and 404", async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    const baseUrl = startFakeController(async (req, url) => {
      requests.push({ method: req.method, path: url.pathname, body: await req.json() });
      if (url.pathname === "/machines/m_1/settings") return Response.json({ ...sampleMachine({ id: "m_1" }), rerunCommands: false });
      if (url.pathname === "/machines/m_bad/settings") return Response.json({ error: "invalid_settings", message: "no" }, { status: 400 });
      return Response.json({ error: "not_found" }, { status: 404 });
    });
    const cloud = new ControllerCloud({ baseUrl, adminToken: "adm" });

    const updated = await cloud.setSettings("m_1", { rerunCommands: false });

    expect(updated.rerunCommands).toBe(false);
    expect(requests[0]).toEqual({ method: "PUT", path: "/machines/m_1/settings", body: { rerunCommands: false } });
    await expect(cloud.setSettings("m_bad", { rerunCommands: true })).rejects.toThrow(ValidationError);
    await expect(cloud.setSettings("m_missing", { rerunCommands: true })).rejects.toThrow(NotFoundError);
  });

  test("putCredential sends PUT /credentials/{kind} with the values in a values object", async () => {
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    const baseUrl = startFakeController(async (req, url) => {
      seen.push({ method: req.method, path: url.pathname, body: await req.json() });
      return Response.json({});
    });
    const cloud = new ControllerCloud({ baseUrl, adminToken: "admin-tok" });

    await cloud.putCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-wire-test" });

    expect(seen).toEqual([
      { method: "PUT", path: "/credentials/claude", body: { values: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-wire-test" } } },
    ]);
  });

  test("putCredential removes the values from a refusal and from a transport failure", async () => {
    const token = "sk-ant-oat01-must-not-leak";
    const baseUrl = startFakeController(() =>
      Response.json({ error: "invalid_credential", message: `CLAUDE_CODE_OAUTH_TOKEN ${token} is bad` }, { status: 400 }),
    );
    const cloud = new ControllerCloud({ baseUrl, adminToken: "admin-tok" });
    const refused = await cloud.putCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: token }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as Error).message).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect((refused as Error).message).not.toContain(token);

    const failing = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken: "admin-tok",
      fetch: (async () => {
        throw new Error(`socket closed while sending ${token}`);
      }) as unknown as typeof globalThis.fetch,
    });
    const transport = await failing.putCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: token }).catch((e: unknown) => e);
    expect(transport).toBeInstanceOf(ControllerTransportError);
    expect((transport as Error).message).not.toContain(token);

    const brokenBody = new ControllerCloud({
      baseUrl: "http://127.0.0.1:1",
      adminToken: "admin-tok",
      fetch: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(`stream reset after echoing ${token}`));
            },
          }),
        )) as unknown as typeof globalThis.fetch,
    });
    const reading = await brokenBody.putCredential("claude", { CLAUDE_CODE_OAUTH_TOKEN: token }).catch((e: unknown) => e);
    expect(reading).toBeInstanceOf(ControllerTransportError);
    expect((reading as Error).message).toContain("reading controller response failed");
    expect((reading as Error).message).not.toContain(token);
  });
});
