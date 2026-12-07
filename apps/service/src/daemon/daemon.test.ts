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

  test("sleepAck sends POST /sleep-ack with the sequence, and maps 409 stale_sequence to stale", async () => {
    const seen: Array<{ path: string; auth: string | null; body: unknown }> = [];
    const answers = [
      () => Response.json({ ok: true }),
      () => Response.json({ error: "stale_sequence" }, { status: 409 }),
      () => Response.json({ error: "busy" }, { status: 409 }),
    ];
    const baseUrl = startFakeServer(async (req, url) => {
      seen.push({ path: url.pathname, auth: req.headers.get("authorization"), body: await req.json() });
      return answers[seen.length - 1]!();
    });
    const client = new HttpDaemonClient();
    const target = { endpoint: { url: baseUrl, token: "tok" }, machineSecret: "secret-ack" };
    expect(await client.sleepAck(target, 7)).toBe("acked");
    expect(seen[0]).toEqual({ path: "/sleep-ack", auth: "Bearer secret-ack", body: { sequence: 7 } });
    expect(await client.sleepAck(target, 8)).toBe("stale");
    await expect(client.sleepAck(target, 9)).rejects.toBeInstanceOf(DaemonError);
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

  describe("projects", () => {
    const target = (baseUrl: string) => ({ endpoint: { url: baseUrl, token: "ct-proj" }, machineSecret: "sec-proj" });
    const ENV = "API_KEY=envvalue-0123456789\nSHORT=abc\nexport DB_URL='postgres://u:pw-9876543210@db/x'\n";

    test("addProject posts the repo with the secret and returns a started clone or an existing project", async () => {
      const seen: Array<{ method: string; path: string; token: string | null; auth: string | null; body: unknown }> = [];
      let answer: Response = Response.json({ cloneId: "c1", projectId: "p1", path: "/home/t3/projects/r" }, { status: 202 });
      const baseUrl = startFakeServer(async (req, url) => {
        seen.push({
          method: req.method,
          path: url.pathname,
          token: url.searchParams.get("_modal_connect_token"),
          auth: req.headers.get("authorization"),
          body: await req.json(),
        });
        return answer;
      });
      const client = new HttpDaemonClient();
      expect(await client.addProject(target(baseUrl), "octo/r")).toEqual({
        cloneId: "c1",
        projectId: "p1",
        path: "/home/t3/projects/r",
      });
      expect(seen).toEqual([
        { method: "POST", path: "/projects", token: "ct-proj", auth: "Bearer sec-proj", body: { repo: "octo/r" } },
      ]);

      answer = Response.json({ existing: true, projectId: "p1", path: "/home/t3/projects/r" });
      expect(await client.addProject(target(baseUrl), "octo/r")).toEqual({
        existing: true,
        projectId: "p1",
        path: "/home/t3/projects/r",
      });

      answer = Response.json({ existing: false, cloneId: "c2", projectId: "p1", path: "/x" }, { status: 202 });
      expect(await client.addProject(target(baseUrl), "octo/r")).toEqual({ cloneId: "c2", projectId: "p1", path: "/x" });

      for (const bad of [{ projectId: "p1", path: "/x" }, { cloneId: "c1", path: "/x" }, { cloneId: "c1", projectId: "p1" }]) {
        answer = Response.json(bad, { status: 202 });
        await expect(client.addProject(target(baseUrl), "octo/r")).rejects.toMatchObject({ code: "invalid_answer" });
      }
    });

    test("addProject keeps the daemon's refusal codes, with busy as DaemonBusyError", async () => {
      let answer: Response = Response.json({ error: "project_exists", message: "exists" }, { status: 409 });
      const baseUrl = startFakeServer(() => answer);
      const client = new HttpDaemonClient();
      await expect(client.addProject(target(baseUrl), "octo/r")).rejects.toMatchObject({ status: 409, code: "project_exists" });
      answer = Response.json({ error: "busy", message: "sleeping" }, { status: 409 });
      await expect(client.addProject(target(baseUrl), "octo/r")).rejects.toBeInstanceOf(DaemonBusyError);
      answer = Response.json({ error: "invalid_repo" }, { status: 400 });
      await expect(client.addProject(target(baseUrl), "octo/r")).rejects.toMatchObject({ status: 400, code: "invalid_repo" });
    });

    test("cloneStatus reads the clone by its encoded id and maps 404 unknown_clone", async () => {
      const paths: string[] = [];
      let answer: Response = Response.json({ cloneId: "c/1", projectId: "p1", path: "/p", state: "failed", error: "boom" });
      const baseUrl = startFakeServer((req, url) => {
        paths.push(`${req.method} ${url.pathname}`);
        return answer;
      });
      const client = new HttpDaemonClient();
      expect(await client.cloneStatus(target(baseUrl), "c/1")).toEqual({ state: "failed", error: "boom" });
      expect(paths).toEqual(["GET /projects/clones/c%2F1"]);

      answer = Response.json({ state: "running", error: null });
      expect(await client.cloneStatus(target(baseUrl), "c1")).toEqual({ state: "running", error: null });
      answer = Response.json({ state: "done" });
      expect(await client.cloneStatus(target(baseUrl), "c1")).toEqual({ state: "done", error: null });

      answer = Response.json({ error: "unknown_clone" }, { status: 404 });
      const lost = await client.cloneStatus(target(baseUrl), "c1").catch((e: unknown) => e);
      expect(lost).toBeInstanceOf(DaemonError);
      expect(lost).not.toBeInstanceOf(SandboxEndedError);
      expect(lost).toMatchObject({ status: 404, code: "unknown_clone" });
      expect((lost as Error).message).toContain("may have restarted");

      answer = Response.json({}, { status: 404 });
      await expect(client.cloneStatus(target(baseUrl), "c1")).rejects.toMatchObject({ status: 404, code: "not_found" });

      answer = Response.json({ state: "failed", error: 5 });
      expect(await client.cloneStatus(target(baseUrl), "c1")).toEqual({ state: "failed", error: null });

      answer = Response.json({ state: "paused" });
      await expect(client.cloneStatus(target(baseUrl), "c1")).rejects.toMatchObject({ code: "invalid_answer" });
    });

    test("writeProjectEnv posts the path and contents and returns the written path and byte count", async () => {
      const bodies: unknown[] = [];
      const baseUrl = startFakeServer(async (req, url) => {
        bodies.push({ path: url.pathname, body: await req.json() });
        return Response.json({ path: "/p/.env", bytes: 12 });
      });
      const client = new HttpDaemonClient();
      expect(await client.writeProjectEnv(target(baseUrl), "/p", ENV)).toEqual({ path: "/p/.env", bytes: 12 });
      expect(bodies).toEqual([{ path: "/projects/env", body: { projectPath: "/p", contents: ENV } }]);
    });

    test("writeProjectEnv refuses an answer without a path and byte count", async () => {
      let answer: unknown = { path: "/p/.env" };
      const baseUrl = startFakeServer(() => Response.json(answer));
      const client = new HttpDaemonClient();
      for (const bad of [{ path: "/p/.env" }, { bytes: 3 }, { path: 1, bytes: 3 }]) {
        answer = bad;
        await expect(client.writeProjectEnv(target(baseUrl), "/p", "A=1")).rejects.toMatchObject({ code: "invalid_answer" });
      }
    });

    test("no .env contents, line or value reaches a writeProjectEnv error", async () => {
      let answer: () => Response = () =>
        Response.json({ error: "env_write_failed", message: `failed writing ${ENV}` }, { status: 500 });
      const baseUrl = startFakeServer(() => answer());
      const client = new HttpDaemonClient();
      const messages: string[] = [];
      const capture = async () => {
        const err = await client.writeProjectEnv(target(baseUrl), "/p", ENV).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        messages.push(String((err as Error).message), JSON.stringify(err));
      };
      await capture();
      answer = () => new Response(`upstream said API_KEY=envvalue-0123456789 and postgres://u:pw-9876543210@db/x`, { status: 502 });
      await capture();
      answer = () => Response.json({ error: "x", message: "value envvalue-0123456789" }, { status: 409 });
      await capture();
      const seen = messages.join("\n");
      expect(seen).toContain("env_write_failed");
      expect(seen).not.toContain("envvalue-0123456789");
      expect(seen).not.toContain("pw-9876543210");
      expect(seen).not.toContain("API_KEY=");
    });
  });
});
