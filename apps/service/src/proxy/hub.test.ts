import { afterEach, describe, expect, test } from "bun:test";
import { MemorySecrets } from "../api/fake-deps.ts";
import { MachineAsleepError } from "../machines/index.ts";
import type { Capture } from "./capture-store.ts";
import { startFakeT3, type FakeT3 } from "./fake-t3.ts";
import { ProxyHub, ProxyNotRunningError, type ProxiedMachine } from "./hub.ts";
import type { T3Upstream } from "./index.ts";
import { ProxyTokens } from "./tokens.ts";

const CONNECT_TOKEN = "connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function makeHub(machines: ProxiedMachine[]) {
  const t3: FakeT3 = startFakeT3({ connectToken: CONNECT_TOKEN, upstreamToken: UPSTREAM_TOKEN });
  const secrets = new MemorySecrets();
  const tokens = new ProxyTokens({ secrets });
  const logs: string[] = [];
  const hub = new ProxyHub({
    list: () => machines,
    machines: {
      async t3Upstream() {
        const upstream: T3Upstream = {
          endpoint: { url: t3.url, token: CONNECT_TOKEN },
          upstreamToken: UPSTREAM_TOKEN,
          refresh: async () => upstream,
          check: async () => ({ state: "same" }),
        };
        return upstream;
      },
    },
    tokens,
    log: (line) => logs.push(line),
  });
  cleanup.push(() => hub.stop(), () => t3.stop());
  return { hub, t3, tokens, secrets, logs, machines };
}

/** Pairs through the proxy as T3 Code does, from the link alone. */
async function pairWith(link: string): Promise<string> {
  const url = new URL(link);
  const code = new URLSearchParams(url.hash.slice(1)).get("token")!;
  const res = await fetch(`${url.origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: code,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

describe("proxy hub", () => {
  test("sync starts a proxy on each machine's port", async () => {
    const [a, b] = [await freePort(), await freePort()];
    const { hub } = makeHub([
      { id: "m_a", name: "alpha", port: a },
      { id: "m_b", name: "beta", port: b },
    ]);

    hub.sync();

    for (const [port, name] of [[a, "alpha"], [b, "beta"]] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      expect(((await res.json()) as { label: string }).label).toBe(name);
    }
  });

  test("a pairing link has the form http://127.0.0.1:<port>/pair#token=<code>, lasts 15 minutes and pairs once", async () => {
    const port = await freePort();
    const { hub } = makeHub([{ id: "m_a", name: "alpha", port }]);
    hub.sync();
    const before = Date.now();

    const link = hub.pair("m_a");

    expect(link.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/pair#token=[A-Za-z0-9_-]{43}$`));
    expect(link.expiresAt).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(link.expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    const token = await pairWith(link.url);
    const res = await fetch(`http://127.0.0.1:${port}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
  });

  test("a port that is already in use is logged, and the other machines keep working", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("someone else") });
    cleanup.push(() => taken.stop(true));
    const free = await freePort();
    const { hub, logs } = makeHub([
      { id: "m_a", name: "alpha", port: taken.port! },
      { id: "m_b", name: "beta", port: free },
    ]);

    hub.sync();

    expect(logs).toContain(`port ${taken.port} for alpha is in use, so T3 Code can't reach alpha`);
    expect(() => hub.pair("m_a")).toThrow(ProxyNotRunningError);
    expect(() => hub.pair("m_a")).toThrow(`alpha's proxy isn't running, because port ${taken.port} is in use`);
    expect((await fetch(`http://127.0.0.1:${free}/.well-known/t3/environment`)).status).toBe(200);
  });

  test("a later sync starts a machine added since, and stops one that is gone", async () => {
    const [a, b] = [await freePort(), await freePort()];
    const { hub, machines, logs } = makeHub([{ id: "m_a", name: "alpha", port: a }]);
    hub.sync();
    hub.sync();
    expect(logs).toEqual([]);

    machines.splice(0, 1, { id: "m_b", name: "beta", port: b });
    hub.sync();

    expect((await fetch(`http://127.0.0.1:${b}/.well-known/t3/environment`)).status).toBe(200);
    await expect(fetch(`http://127.0.0.1:${a}/.well-known/t3/environment`)).rejects.toThrow();
  });

  test("revoke ends the machine's tokens and closes its open sockets with 1008", async () => {
    const port = await freePort();
    const { hub, t3 } = makeHub([{ id: "m_a", name: "alpha", port }]);
    hub.sync();
    const token = await pairWith(hub.pair("m_a").url);
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const upstream = t3.nextSocket();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${ticket}`);
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
    await upstream;

    expect(await hub.revoke("m_a")).toEqual({ removed: 1, corrupt: false });

    expect(await closed).toBe(1008);
    const res = await fetch(`http://127.0.0.1:${port}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  test("remove stops the machine's proxy and ends its tokens and links", async () => {
    const port = await freePort();
    const { hub, secrets, machines, tokens } = makeHub([{ id: "m_a", name: "alpha", port }]);
    hub.sync();
    await pairWith(hub.pair("m_a").url);
    const unused = hub.pair("m_a");

    machines.splice(0);
    await hub.remove("m_a");

    expect(await secrets.get("machine:m_a:proxy-tokens")).toBeNull();
    await expect(fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`)).rejects.toThrow();
    expect(await tokens.redeem("m_a", new URLSearchParams(new URL(unused.url).hash.slice(1)).get("token")!)).toBeNull();
    expect(() => hub.pair("m_a")).toThrow(ProxyNotRunningError);
  });

  test("remove while a socket is open closes it with 1008 and closes its upstream", async () => {
    const port = await freePort();
    const { hub, t3, machines } = makeHub([{ id: "m_a", name: "alpha", port }]);
    hub.sync();
    const token = await pairWith(hub.pair("m_a").url);
    const ticketRes = await fetch(`http://127.0.0.1:${port}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const upstreamOpened = t3.nextSocket();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${ticket}`);
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
    const upstream = await upstreamOpened;

    machines.splice(0);
    await hub.remove("m_a");

    expect(await closed).toBe(1008);
    expect((await upstream.closed).code).toBe(1000);
  });
});

describe("ProxyHub with a capture", () => {
  test("each machine's proxy answers from the capture the hub reads for it", async () => {
    const port = await freePort();
    const reads: string[] = [];
    const hub = new ProxyHub({
      list: () => [{ id: "m_1", name: "box", port }],
      machines: {
        async t3Upstream() {
          throw new MachineAsleepError("box");
        },
        captureState: () => ({ freshness: "fresh", sequence: 3 }),
      },
      captures: {
        read(machineId) {
          reads.push(machineId);
          return { machineId, sequence: 3, capturedAt: 1, parts: { descriptor: { environmentId: "env_1", label: "t3" } }, threads: [] } as unknown as Capture;
        },
      },
      tokens: new ProxyTokens({ secrets: new MemorySecrets() }),
    });
    cleanup.push(() => hub.stop());
    hub.sync();

    const res = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ environmentId: "env_1", label: "box" });
    expect(reads).toEqual(["m_1"]);
  });
});
