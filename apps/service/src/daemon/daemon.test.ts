import { afterEach, describe, expect, test } from "bun:test";
import type { DaemonStatus } from "@t3modal/shared";
import {
  DaemonBusyError,
  DaemonError,
  DaemonLockedOutError,
  DaemonRestartingError,
  DaemonUnauthorizedError,
  HttpDaemonClient,
  ModalConnectAuthError,
  SandboxEndedError,
  buildConnectUrl,
} from "./index.ts";

function sampleDaemonStatus(overrides: Partial<DaemonStatus> = {}): DaemonStatus {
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
    idleSecs: 12,
    nextDueAt: null,
    workDue: false,
    provisioned: { t3Version: "0.1.10", revision: "20" },
    ...overrides,
  };
}

type Handler = (req: Request, url: URL) => Response | Promise<Response>;

describe("HttpDaemonClient", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.stop(true);
    }
  });

  function startFakeServer(handler: Handler): string {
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

  test("sends _modal_connect_token in query and machineSecret in Authorization for status, provision and activity", async () => {
    const seen: Array<{ method: string; path: string; token: string | null; auth: string | null; body: unknown }> = [];
    const baseUrl = startFakeServer(async (req, url) => {
      const body = req.method === "POST" ? await req.json().catch(() => null) : null;
      seen.push({
        method: req.method,
        path: url.pathname,
        token: url.searchParams.get("_modal_connect_token"),
        auth: req.headers.get("authorization"),
        body,
      });
      if (url.pathname === "/status" || url.pathname === "/activity") {
        return Response.json(sampleDaemonStatus());
      }
      if (url.pathname === "/provision") {
        return Response.json({ environmentId: "env_42", upstreamToken: "up_tok" });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    });

    const client = new HttpDaemonClient();
    const target = {
      endpoint: { url: `${baseUrl}/`, token: "connect-tok-1" },
      machineSecret: "mach-sec-1",
    };

    const st = await client.status(target);
    expect(st.machineId).toBe("m_1");

    const prov = await client.provision(target, { t3Version: "0.1.10", mintUpstream: true });
    expect(prov).toEqual({ environmentId: "env_42", upstreamToken: "up_tok" });

    const act = await client.activity(target);
    expect(act.phase).toBe("active");

    expect(seen).toEqual([
      { method: "GET", path: "/status", token: "connect-tok-1", auth: "Bearer mach-sec-1", body: null },
      {
        method: "POST",
        path: "/provision",
        token: "connect-tok-1",
        auth: "Bearer mach-sec-1",
        body: { t3Version: "0.1.10", mintUpstream: true },
      },
      { method: "POST", path: "/activity", token: "connect-tok-1", auth: "Bearer mach-sec-1", body: null },
    ]);
  });

  test("reads T3 /.well-known/t3/environment with _modal_connect_token and no Authorization header", async () => {
    const seen: Array<{ path: string; token: string | null; auth: string | null }> = [];
    const baseUrl = startFakeServer((req, url) => {
      seen.push({
        path: url.pathname,
        token: url.searchParams.get("_modal_connect_token"),
        auth: req.headers.get("authorization"),
      });
      return Response.json({ environmentId: "env_t3_1" });
    });

    const client = new HttpDaemonClient();
    const env = await client.t3Environment({ endpoint: { url: baseUrl, token: "t3-connect-tok" } });
    expect(env).toEqual({ environmentId: "env_t3_1" });
    expect(seen).toEqual([{ path: "/.well-known/t3/environment", token: "t3-connect-tok", auth: null }]);
  });

  test("t3Environment throws DaemonError when environmentId is missing or blank", async () => {
    const baseUrl = startFakeServer(() => Response.json({ environmentId: "   " }));
    const client = new HttpDaemonClient();
    await expect(client.t3Environment({ endpoint: { url: baseUrl, token: "ct" } })).rejects.toThrow(DaemonError);
  });

  test("distinguishes daemon JSON 404 not_found from Modal SandboxEndedError", async () => {
    const baseUrl = startFakeServer(() => Response.json({ error: "not_found" }, { status: 404 }));
    const client = new HttpDaemonClient();
    try {
      await client.status({ endpoint: { url: baseUrl, token: "ct" }, machineSecret: "sec" });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(DaemonError);
      expect(e).not.toBeInstanceOf(SandboxEndedError);
      expect((e as DaemonError).code).toBe("not_found");
    }
  });

  test("redacts a refreshed connect token when the retry also fails", async () => {
    let attempt = 0;
    const baseUrl = startFakeServer(() => {
      attempt += 1;
      if (attempt === 1) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("failed echoing fresh-secret-token-777", { status: 401 });
    });

    const client = new HttpDaemonClient();
    try {
      await client.t3Environment({
        endpoint: { url: baseUrl, token: "old-secret-token-111" },
        onTokenExpired: async () => ({ url: baseUrl, token: "fresh-secret-token-777" }),
      });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ModalConnectAuthError);
      expect((e as Error).message).not.toContain("fresh-secret-token-777");
      expect((e as Error).message).toContain("[REDACTED]");
    }
  });

  test("maps daemon 429 locked_out with Retry-After and 503 restarting to typed errors", async () => {
    const baseUrl = startFakeServer((_req, url) => {
      if (url.pathname === "/status") {
        return Response.json({ error: "locked_out" }, { status: 429, headers: { "retry-after": "180" } });
      }
      if (url.pathname === "/provision") {
        return Response.json({ error: "restarting" }, { status: 503 });
      }
      return Response.json({ error: "provision_failed", message: "boom" }, { status: 500 });
    });

    const client = new HttpDaemonClient();
    const target = { endpoint: { url: baseUrl, token: "ct" }, machineSecret: "sec" };

    try {
      await client.status(target);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(DaemonLockedOutError);
      expect((e as DaemonLockedOutError).retryAfterSecs).toBe(180);
    }

    await expect(client.provision(target, { t3Version: "0.1.10" })).rejects.toThrow(DaemonRestartingError);
    await expect(client.activity(target)).rejects.toThrow(DaemonError);
  });

  test("refreshes connect token once on Modal 401 and retries with the new endpoint", async () => {
    const seenTokens: Array<string | null> = [];
    const baseUrl = startFakeServer((_req, url) => {
      const tok = url.searchParams.get("_modal_connect_token");
      seenTokens.push(tok);
      if (tok === "expired-tok") {
        return new Response("Unauthorized", { status: 401, headers: { "content-type": "text/plain" } });
      }
      return Response.json(sampleDaemonStatus());
    });

    let refreshes = 0;
    const client = new HttpDaemonClient();
    const status = await client.status({
      endpoint: { url: baseUrl, token: "expired-tok" },
      machineSecret: "sec",
      onTokenExpired: async () => {
        refreshes += 1;
        return { url: baseUrl, token: "fresh-tok" };
      },
    });

    expect(status.machineId).toBe("m_1");
    expect(refreshes).toBe(1);
    expect(seenTokens).toEqual(["expired-tok", "fresh-tok"]);
  });

  test("retries Modal 401 at most once and throws ModalConnectAuthError if the refreshed token still fails", async () => {
    let calls = 0;
    const baseUrl = startFakeServer(() => {
      calls += 1;
      return new Response("Unauthorized", { status: 401 });
    });

    let refreshes = 0;
    const client = new HttpDaemonClient();
    await expect(
      client.t3Environment({
        endpoint: { url: baseUrl, token: "bad-1" },
        onTokenExpired: async () => {
          refreshes += 1;
          return { url: baseUrl, token: "bad-2" };
        },
      }),
    ).rejects.toThrow(ModalConnectAuthError);

    expect(refreshes).toBe(1);
    expect(calls).toBe(2);
  });

  test("does not refresh connect token when daemon itself answers 401 unauthorized JSON", async () => {
    const baseUrl = startFakeServer(() =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    );

    let refreshes = 0;
    const client = new HttpDaemonClient();
    await expect(
      client.status({
        endpoint: { url: baseUrl, token: "valid-connect-tok" },
        machineSecret: "wrong-secret",
        onTokenExpired: async () => {
          refreshes += 1;
          return { url: baseUrl, token: "new-tok" };
        },
      }),
    ).rejects.toThrow(DaemonUnauthorizedError);

    expect(refreshes).toBe(0);
  });

  test("treats Modal 404 Sandbox not found as SandboxEndedError without retrying", async () => {
    let calls = 0;
    const baseUrl = startFakeServer(() => {
      calls += 1;
      return new Response("Sandbox not found", { status: 404, headers: { "content-type": "text/plain" } });
    });

    let refreshes = 0;
    const client = new HttpDaemonClient();
    await expect(
      client.status({
        endpoint: { url: baseUrl, token: "ct" },
        machineSecret: "sec",
        onTokenExpired: async () => {
          refreshes += 1;
          return { url: baseUrl, token: "ct2" };
        },
      }),
    ).rejects.toThrow(SandboxEndedError);

    expect(calls).toBe(1);
    expect(refreshes).toBe(0);
  });

  test("preserves existing query params and base path, clears fragments, and sets _modal_connect_token", async () => {
    const seenUrls: string[] = [];
    const baseUrl = startFakeServer((_req, url) => {
      seenUrls.push(`${url.pathname}${url.search}`);
      return Response.json(sampleDaemonStatus());
    });

    const client = new HttpDaemonClient();
    await client.status({
      endpoint: { url: `${baseUrl}/prefix?existing=1#frag`, token: "tok-q" },
      machineSecret: "sec",
    });

    expect(seenUrls).toEqual(["/prefix/status?existing=1&_modal_connect_token=tok-q"]);
    expect(
      buildConnectUrl({ url: "https://host.modal.host/base/?a=1#hash", token: "tok" }, "/sub?b=2&c=3"),
    ).toBe("https://host.modal.host/base/sub?a=1&b=2&c=3&_modal_connect_token=tok");
  });

  test("does not classify T3 non-Sandbox-not-found 404 responses as SandboxEndedError", async () => {
    const baseUrl = startFakeServer(() => new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } }));
    const client = new HttpDaemonClient();

    try {
      await client.t3Environment({ endpoint: { url: baseUrl, token: "ct" } });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(DaemonError);
      expect(e).not.toBeInstanceOf(SandboxEndedError);
      expect((e as DaemonError).status).toBe(404);
    }

    const endedUrl = startFakeServer(() => new Response("Sandbox not found", { status: 404 }));
    await expect(client.t3Environment({ endpoint: { url: endedUrl, token: "ct" } })).rejects.toThrow(SandboxEndedError);
  });

  test("does not classify daemon JSON 404 with another error code as SandboxEndedError", async () => {
    const baseUrl = startFakeServer(() => Response.json({ error: "missing_resource" }, { status: 404 }));
    const client = new HttpDaemonClient();
    try {
      await client.status({ endpoint: { url: baseUrl, token: "ct" }, machineSecret: "sec" });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(DaemonError);
      expect(e).not.toBeInstanceOf(SandboxEndedError);
    }
  });

  test("refreshes connect token across a new host URL returned by onTokenExpired", async () => {
    const oldHost = startFakeServer(() => new Response("Unauthorized", { status: 401 }));
    let hitNewHost = false;
    const newHost = startFakeServer((_req, url) => {
      hitNewHost = url.searchParams.get("_modal_connect_token") === "new-host-tok";
      return Response.json(sampleDaemonStatus({ sandboxId: "sb-2" }));
    });

    const client = new HttpDaemonClient();
    const st = await client.status({
      endpoint: { url: oldHost, token: "old-host-tok" },
      machineSecret: "sec",
      onTokenExpired: async () => ({ url: newHost, token: "new-host-tok" }),
    });
    expect(hitNewHost).toBe(true);
    expect(st.sandboxId).toBe("sb-2");
  });

  test("rejects JSON array responses where an object is expected", async () => {
    const baseUrl = startFakeServer(() => Response.json([1, 2, 3]));
    const client = new HttpDaemonClient();
    await expect(client.status({ endpoint: { url: baseUrl, token: "ct" }, machineSecret: "sec" })).rejects.toThrow(
      DaemonError,
    );
  });

  test("redacts secrets on invalid endpoint URL, network failure, and response body read failure", async () => {
    const secret = "machine-sec-leak-1";
    const tok = "connect-tok-leak-1";

    // Invalid endpoint URL containing secret
    const badUrlClient = new HttpDaemonClient();
    try {
      await badUrlClient.status({ endpoint: { url: `not a url ${tok}`, token: tok }, machineSecret: secret });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as Error).message).not.toContain(tok);
      expect((e as Error).message).not.toContain(secret);
    }

    // Network failure echoing token
    const netFailClient = new HttpDaemonClient({
      fetch: (async () => {
        throw new Error(`connect failed for _modal_connect_token=${tok} and ${secret}`);
      }) as unknown as typeof globalThis.fetch,
    });
    try {
      await netFailClient.status({ endpoint: { url: "http://127.0.0.1:1", token: tok }, machineSecret: secret });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as Error).message).not.toContain(tok);
      expect((e as Error).message).not.toContain(secret);
      expect((e as Error).message).toContain("[REDACTED]");
    }

    // Body read failure echoing token
    const bodyFailClient = new HttpDaemonClient({
      fetch: (async () =>
        ({
          status: 200,
          ok: true,
          headers: new Headers(),
          text: async () => {
            throw new Error(`stream aborted with ${tok} and ${secret}`);
          },
        }) as unknown as Response) as unknown as typeof globalThis.fetch,
    });
    try {
      await bodyFailClient.status({ endpoint: { url: "http://127.0.0.1:1", token: tok }, machineSecret: secret });
      throw new Error("expected throw");
    } catch (e) {
      expect((e as Error).message).not.toContain(tok);
      expect((e as Error).message).not.toContain(secret);
      expect((e as Error).message).toContain("[REDACTED]");
    }
  });

  test("redacts connect token, machine secret and upstream token from error messages", async () => {
    const connectToken = "modal-connect-secret-xyz";
    const machineSecret = "machine-bearer-secret-abc";
    const baseUrl = startFakeServer(() =>
      Response.json(
        {
          error: "provision_failed",
          message: `echoed ${connectToken} and ${machineSecret} and Bearer extra-tok`,
        },
        { status: 500 },
      ),
    );

    const client = new HttpDaemonClient();
    try {
      await client.provision({ endpoint: { url: baseUrl, token: connectToken }, machineSecret }, { t3Version: "0.1.10" });
      throw new Error("expected throw");
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).not.toContain(connectToken);
      expect(msg).not.toContain(machineSecret);
      expect(msg).not.toContain("extra-tok");
      expect(msg).toContain("[REDACTED]");
    }
  });

  test("drain sends POST /drain with wakeAfter, refreshes token on 401, maps 409 busy and 404 ended, and redacts secrets", async () => {
    const seen: Array<{ method: string; path: string; tok: string | null; auth: string | null; body: unknown }> = [];
    let attempt = 0;
    const baseUrl = startFakeServer(async (req, url) => {
      attempt += 1;
      const body = await req.json();
      seen.push({
        method: req.method,
        path: url.pathname,
        tok: url.searchParams.get("_modal_connect_token"),
        auth: req.headers.get("authorization"),
        body,
      });
      if (attempt === 1) {
        return new Response("Unauthorized", { status: 401, headers: { "content-type": "text/plain" } });
      }
      if (attempt === 2) {
        return Response.json(sampleDaemonStatus({ phase: "draining" }));
      }
      if (attempt === 3) {
        return Response.json(sampleDaemonStatus({ phase: "draining" }));
      }
      if (attempt === 4) {
        return Response.json({ error: "busy", message: "working with secret-drain-tok" }, { status: 409 });
      }
      return new Response("Sandbox not found", { status: 404, headers: { "content-type": "text/plain" } });
    });

    const client = new HttpDaemonClient();
    const first = await client.drain(
      {
        endpoint: { url: baseUrl, token: "old-tok" },
        machineSecret: "secret-drain-tok",
        onTokenExpired: async () => ({ url: baseUrl, token: "fresh-tok" }),
      },
      { wakeAfter: true },
    );
    expect(first.phase).toBe("draining");
    expect(seen[0]).toEqual({
      method: "POST",
      path: "/drain",
      tok: "old-tok",
      auth: "Bearer secret-drain-tok",
      body: { wakeAfter: true },
    });
    expect(seen[1]).toEqual({
      method: "POST",
      path: "/drain",
      tok: "fresh-tok",
      auth: "Bearer secret-drain-tok",
      body: { wakeAfter: true },
    });

    const second = await client.drain({ endpoint: { url: baseUrl, token: "fresh-tok" }, machineSecret: "secret-drain-tok" });
    expect(second.phase).toBe("draining");
    expect(seen[2]?.body).toEqual({ wakeAfter: false });

    try {
      await client.drain({ endpoint: { url: baseUrl, token: "fresh-tok" }, machineSecret: "secret-drain-tok" });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(DaemonBusyError);
      expect((e as DaemonBusyError).status).toBe(409);
      expect((e as DaemonBusyError).code).toBe("busy");
      expect((e as DaemonBusyError).message).not.toContain("secret-drain-tok");
      expect((e as DaemonBusyError).message).toContain("[REDACTED]");
    }

    await expect(
      client.drain({ endpoint: { url: baseUrl, token: "fresh-tok" }, machineSecret: "secret-drain-tok" }),
    ).rejects.toThrow(SandboxEndedError);

    // Non-busy 409 error must map to DaemonError, not DaemonBusyError.
    const other409Url = startFakeServer(() => Response.json({ error: "stale_sequence" }, { status: 409 }));
    try {
      await client.drain({ endpoint: { url: other409Url, token: "tok" }, machineSecret: "sec" });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(DaemonError);
      expect(e).not.toBeInstanceOf(DaemonBusyError);
      expect((e as DaemonError).code).toBe("stale_sequence");
    }
  });
});
