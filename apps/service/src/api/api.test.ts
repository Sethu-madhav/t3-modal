import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonError, DaemonLockedOutError } from "../daemon/index.ts";
import { ResizeQueuedError } from "../machines/index.ts";
import { ProxyNotRunningError, type PairingLink } from "../proxy/hub.ts";
import type { RevokeResult } from "../proxy/tokens.ts";
import { MAX_LOCAL_API_BODY_BYTES, startLocalApi, type LocalApiServer } from "./index.ts";
import { makeFakeDeps } from "./fake-deps.ts";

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
          `POST /machines HTTP/1.1\r\nHost: 127.0.0.1:${server!.port}\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${MAX_LOCAL_API_BODY_BYTES + 1}\r\n\r\n`,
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

describe("Local API pairing", () => {
  let dir: string;
  let server: LocalApiServer | null = null;
  const token = "tok-pair";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const LINK: PairingLink = { url: "http://127.0.0.1:4773/pair#token=code-abc", expiresAt: 1_700_000_900_000 };

  /** A fake proxy hub that records each call in order. */
  function fakeProxies() {
    const calls: string[] = [];
    let pairError: Error | null = null;
    let revokeResult: RevokeResult = { removed: 2, corrupt: false };
    let removeError: Error | null = null;
    return {
      calls,
      failRemove(err: Error) {
        removeError = err;
      },
      failPair(err: Error) {
        pairError = err;
      },
      setRevokeResult(result: RevokeResult) {
        revokeResult = result;
      },
      sync() {
        calls.push("sync");
      },
      pair(machineId: string): PairingLink {
        calls.push(`pair ${machineId}`);
        if (pairError !== null) throw pairError;
        return LINK;
      },
      async revoke(machineId: string): Promise<RevokeResult> {
        calls.push(`revoke ${machineId}`);
        return revokeResult;
      },
      async remove(machineId: string): Promise<void> {
        calls.push(`remove ${machineId}`);
        if (removeError !== null) throw removeError;
      },
    };
  }

  function start(proxies = fakeProxies()) {
    const deps = makeFakeDeps(dir);
    const logs: string[] = [];
    server = startLocalApi({ runtime: deps.runtime, proxies, apiToken: token, port: 0, log: (line) => logs.push(line) });
    return { deps, proxies, logs, base: `http://127.0.0.1:${server.port}` };
  }

  async function create(base: string, name = "dev"): Promise<Response> {
    return fetch(`${base}/machines`, { method: "POST", headers, body: JSON.stringify({ name }) });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-api-pair-"));
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  test("POST /machines/:name/pair answers a new pairing link for the machine", async () => {
    const { base, proxies } = start();
    const created = (await (await create(base)).json()) as { id: string };
    proxies.calls.length = 0;

    const res = await fetch(`${base}/machines/dev/pair`, { method: "POST", headers });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(LINK);
    expect(proxies.calls).toEqual([`pair ${created.id}`]);
  });

  test("pairing an unknown machine answers 404 not_found and asks the hub nothing", async () => {
    const { base, proxies } = start();

    const res = await fetch(`${base}/machines/nope/pair`, { method: "POST", headers });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "not_found" });
    expect(proxies.calls).toEqual([]);
  });

  test("pairing a machine whose proxy isn't running answers 409 proxy_not_running with the hub's message", async () => {
    const proxies = fakeProxies();
    const { base } = start(proxies);
    await create(base);
    proxies.failPair(new ProxyNotRunningError("dev's proxy isn't running, because port 4773 is in use."));

    const res = await fetch(`${base}/machines/dev/pair`, { method: "POST", headers });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "proxy_not_running",
      message: "dev's proxy isn't running, because port 4773 is in use.",
    });
  });

  test("DELETE /machines/:name/pair revokes and answers how many tokens it removed", async () => {
    const proxies = fakeProxies();
    const { base } = start(proxies);
    const created = (await (await create(base)).json()) as { id: string };
    proxies.setRevokeResult({ removed: 0, corrupt: true });

    const res = await fetch(`${base}/machines/dev/pair`, { method: "DELETE", headers });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: 0, corrupt: true });
    expect(proxies.calls).toContain(`revoke ${created.id}`);
  });

  test("POST /machines starts the new machine's proxy, then answers a pairing link with the machine", async () => {
    const { base, proxies } = start();

    const res = await create(base);

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; name: string; pairingLink: PairingLink };
    expect(body.name).toBe("dev");
    expect(body.pairingLink).toEqual(LINK);
    expect(proxies.calls).toEqual(["sync", `pair ${body.id}`]);
  });

  test("a create whose pairing fails still answers 201, with pairingLink null and a fixed log line", async () => {
    const proxies = fakeProxies();
    proxies.failPair(new Error("code-abc leaked"));
    const { base, logs } = start(proxies);

    const res = await create(base);

    expect(res.status).toBe(201);
    const body = (await res.json()) as { name: string; pairingLink: PairingLink | null };
    expect(body.name).toBe("dev");
    expect(body.pairingLink).toBeNull();
    expect(logs.some((line) => line.includes("dev") && line.includes("pair"))).toBe(true);
    expect(logs.join("\n")).not.toContain("code-abc");
  });

  test("deleting a machine removes it from the hub after the runtime deletes it", async () => {
    const { base, proxies, deps } = start();
    const created = (await (await create(base)).json()) as { id: string };
    proxies.calls.length = 0;

    const res = await fetch(`${base}/machines/dev?anyway=true`, { method: "DELETE", headers });

    expect(res.status).toBe(200);
    expect(proxies.calls).toEqual([`remove ${created.id}`]);
    expect(deps.runtime.list()).toEqual([]);
  });

  test("a delete whose proxy cleanup fails still answers deleted, and logs a fixed line", async () => {
    const proxies = fakeProxies();
    const { base, logs, deps } = start(proxies);
    await create(base);
    proxies.failRemove(new Error("keychain said secret-xyz"));

    const res = await fetch(`${base}/machines/dev?anyway=true`, { method: "DELETE", headers });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(deps.runtime.list()).toEqual([]);
    expect(logs).toContain("deleted dev, but stopping its proxy failed: Error. Restart the service to stop it.");
    expect(logs.join("\n")).not.toContain("secret-xyz");
  });

  test("a delete the runtime refuses leaves the hub alone", async () => {
    const { base, proxies, deps } = start();
    await create(base);
    proxies.calls.length = 0;
    deps.setWorkingThreads(1);

    const res = await fetch(`${base}/machines/dev`, { method: "DELETE", headers });

    expect(res.status).toBe(409);
    expect(proxies.calls).toEqual([]);
  });
});
