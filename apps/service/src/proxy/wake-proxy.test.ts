/**
 * The proxy waking a sleeping machine (decisions 1 to 11 on #30, implementation.md §10.4): a held
 * call that goes through, a held write over HTTP, and the refresh wake a stale or missing capture
 * starts. The machine runs behind a fake Modal edge once the stub runtime's wake brings it up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Endpoint } from "@t3modal/shared";
import { MemorySecrets } from "../api/fake-deps.ts";
import { BudgetExceededError } from "../cloud/index.ts";
import { MachineAsleepError, MachineStartingError } from "../machines/index.ts";
import { readCapture, writePendingCapture, type CapturedThread, type CaptureFreshness, type CaptureParts } from "./capture-store.ts";
import { startFakeEdge } from "./fake-edge.ts";
import { startFakeT3, type FakeT3 } from "./fake-t3.ts";
import { openT3CodeSocket, proxyTicket, type T3CodeSocket } from "./fake-t3-code.ts";
import { startMachineProxy, type MachineProxy, type T3Upstream } from "./index.ts";
import { ProxyTokens } from "./tokens.ts";

const T3_CONNECT_TOKEN = "t3-side-connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";
const SLEEP_SEQUENCE = 7;
/** Text only the user's messages hold. It must never reach a log line. */
const PRIVATE_TEXT = "private message text 9f3k";

/** What the stub runtime's wake does. */
type WakeScript = "up" | "budget" | "fail" | "never";

type Harness = {
  t3: FakeT3;
  proxy: MachineProxy;
  base: string;
  token: string;
  logs: string[];
  wakes: Array<{ activity: false }>;
  activities: number;
  refreshSleeps: Array<{ startedAt: number; endedAt: number }>;
  /** The machine's state behind the proxy. */
  freshness: CaptureFreshness;
  get(path: string, init?: RequestInit): Promise<Response>;
  socket(): Promise<T3CodeSocket>;
  /** Another laptop or the CLI starts waking the machine, so the runtime says starting. */
  startElsewhere(): void;
};

const running: Array<() => void> = [];
afterEach(() => {
  while (running.length > 0) running.pop()!();
});

async function setup(
  opts: {
    freshness?: CaptureFreshness;
    wake?: WakeScript;
    wakeMs?: number;
    sendHoldMs?: number;
    callHoldMs?: number;
    ticketGate?: Promise<void>;
  } = {},
): Promise<Harness> {
  const t3 = startFakeT3({
    connectToken: T3_CONNECT_TOKEN,
    upstreamToken: UPSTREAM_TOKEN,
    environmentId: "env_1",
    ...(opts.ticketGate === undefined ? {} : { ticketGate: opts.ticketGate }),
    rpc: {
      streams: { subscribeServerConfig: () => [{ type: "snapshot" }] },
      exits: {
        "orchestration.dispatchCommand": () => ({ sequence: 41 }),
        "projects.mutate": () => ({ done: true }),
        "server.updateSettings": () => ({ kept: 1, directEndpoints: ["http://10.0.0.1:3773"] }),
      },
    },
  });
  const stateDir = mkdtempSync(join(tmpdir(), "t3modal-wake-"));
  running.push(() => t3.stop(), () => rmSync(stateDir, { recursive: true, force: true }));
  writePendingCapture(stateDir, {
    machineId: "m_1",
    sequence: SLEEP_SEQUENCE,
    capturedAt: 1,
    parts: {
      descriptor: { environmentId: "env_1", label: "t3" },
      config: { type: "snapshot" },
      shell: { snapshotSequence: 40, projects: [], threads: [], archivedThreads: [] },
      lifecycle: [{ type: "ready" }],
      authAccess: { type: "snapshot" },
      terminalMetadata: { type: "snapshot", terminals: [] },
    } as unknown as CaptureParts,
    threads: [] as CapturedThread[],
  }).commit();
  const listeners = new Set<(machineId: string, awake: boolean) => void>();
  let known: Endpoint | null = null;
  let starting = false;
  const upstreamFor = (endpoint: Endpoint): T3Upstream => ({
    endpoint,
    upstreamToken: UPSTREAM_TOKEN,
    refresh: async () => upstreamFor(endpoint),
    check: async () => ({ state: "same" }),
  });
  const logs: string[] = [];
  const tokens = new ProxyTokens({ secrets: new MemorySecrets() });
  const script = opts.wake ?? "up";
  const h = {
    t3,
    logs,
    wakes: [] as Array<{ activity: false }>,
    activities: 0,
    refreshSleeps: [] as Array<{ startedAt: number; endedAt: number }>,
    freshness: opts.freshness ?? "fresh",
  } as Harness;
  const proxy = startMachineProxy({
    machine: { id: "m_1", name: "box", port: 0 },
    machines: {
      async t3Upstream() {
        if (known !== null) return upstreamFor(known);
        if (starting) throw new MachineStartingError("box");
        throw new MachineAsleepError("box");
      },
      captureState: () => ({ freshness: h.freshness, sequence: h.freshness === "none" ? null : SLEEP_SEQUENCE }),
      onAwakeChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async wake(_id, wakeOpts) {
        h.wakes.push(wakeOpts);
        starting = true;
        await Bun.sleep(opts.wakeMs ?? 20);
        if (script === "never") await new Promise(() => {});
        starting = false;
        if (script === "budget") throw new BudgetExceededError(21, 20, "over budget");
        if (script === "fail") throw new Error("the wake failed");
        const edge = startFakeEdge({ t3, t3ConnectToken: T3_CONNECT_TOKEN });
        running.push(() => edge.stop());
        known = { url: edge.url, token: edge.issueToken() };
        // A running machine's capture is stale until its next sleep.
        if (h.freshness !== "none") h.freshness = "stale";
        for (const listener of [...listeners]) listener("m_1", true);
      },
      async activity() {
        h.activities += 1;
      },
      async refreshSleep(_id, wake) {
        h.refreshSleeps.push(wake);
      },
    },
    captures: { read: (machineId) => readCapture(stateDir, machineId) },
    tokens,
    log: (line) => logs.push(line),
    liveCheckIntervalMs: 20,
    liveCheckTimeoutMs: 2_000,
    refreshSleepAfterMs: 30,
    ...(opts.sendHoldMs === undefined ? {} : { sendHoldMs: opts.sendHoldMs }),
    ...(opts.callHoldMs === undefined ? {} : { callHoldMs: opts.callHoldMs }),
  });
  running.push(() => proxy.stop());
  const base = `http://127.0.0.1:${proxy.port}`;
  const exchanged = await fetch(`${base}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: tokens.newPairingCode("m_1").code,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  const token = ((await exchanged.json()) as { access_token: string }).access_token;
  h.proxy = proxy;
  h.base = base;
  h.token = token;
  h.get = (path, init = {}) =>
    fetch(`${base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } });
  h.startElsewhere = () => {
    starting = true;
  };
  h.socket = async () => {
    const socket = openT3CodeSocket(proxy.port, await proxyTicket(base, token));
    running.push(() => socket.close());
    expect(await socket.opened).toBe(true);
    return socket;
  };
  return h;
}

const SEND = { type: "message.dispatch", commandId: "cmd-1", text: PRIVATE_TEXT };

describe("a call that wakes the machine", () => {
  test("a send wakes the machine, goes to T3 with T3 Code's request id, gets T3's answer, then the socket closes with 1012", async () => {
    const h = await setup();
    const socket = await h.socket();

    const id = socket.request("orchestration.dispatchCommand", SEND);

    const exit = await socket.next((f) => f._tag === "Exit" && f.requestId === id);
    expect(exit.exit).toEqual({ _tag: "Success", value: { sequence: 41 } });
    expect(await socket.closed).toEqual({ code: 1012, reason: "box woke, so T3 Code reconnects to it" });
    expect(h.t3.rpcRequests.map((r) => [r.id, r.tag, r.payload])).toEqual([[id, "orchestration.dispatchCommand", SEND]]);
    expect(h.wakes).toEqual([{ activity: false }]);
    expect(h.activities).toBe(1);
    expect(h.logs).toContain("waking box for orchestration.dispatchCommand message.dispatch");
    expect(h.logs.join("\n")).not.toContain(PRIVATE_TEXT);
  });

  test("the switch after a wake closes an idle socket at once, and a socket with held calls only after T3 answered them", async () => {
    let openTickets!: () => void;
    const h = await setup({ ticketGate: new Promise<void>((resolve) => (openTickets = resolve)) });
    const idle = await h.socket();
    const holding = await h.socket();
    const id = holding.request("projects.mutate", {});

    expect((await idle.closed).code).toBe(1012);
    const stillOpen = await Promise.race([holding.closed.then(() => false), Bun.sleep(50).then(() => true)]);
    expect(stillOpen).toBe(true);

    openTickets();
    expect((await holding.next((f) => f._tag === "Exit" && f.requestId === id)).exit).toEqual({ _tag: "Success", value: { done: true } });
    expect((await holding.closed).code).toBe(1012);
  });

  test("a held call's answer reaches T3 Code without directEndpoints", async () => {
    const h = await setup();
    const socket = await h.socket();

    const id = socket.request("server.updateSettings", {});

    expect((await socket.next((f) => f._tag === "Exit" && f.requestId === id)).exit).toEqual({ _tag: "Success", value: { kept: 1 } });
  });

  test("T3 Code closing its socket during the hold sends nothing to T3 after the wake", async () => {
    const h = await setup({ wakeMs: 60 });
    const socket = await h.socket();
    socket.request("orchestration.dispatchCommand", SEND);
    await Bun.sleep(10);
    socket.close();
    await socket.closed;
    await Bun.sleep(200);

    expect(h.wakes).toHaveLength(1);
    expect(h.t3.rpcRequests).toEqual([]);
  });

  test("a send the budget refused shows the refusal in the thread, and the socket stays on the capture", async () => {
    const h = await setup({ wake: "budget" });
    const socket = await h.socket();

    const id = socket.request("orchestration.dispatchCommand", SEND);

    const exit = await socket.next((f) => f._tag === "Exit" && f.requestId === id);
    expect(exit.exit?.cause).toEqual([
      {
        _tag: "Fail",
        error: {
          _tag: "OrchestrationV2DispatchCommandError",
          commandId: "cmd-1",
          commandType: "message.dispatch",
          message:
            'box didn\'t wake. The $20.00 monthly budget is reached, with $21.00 spent this month. Run "t3modal wake box --force" to override.',
        },
      },
    ]);
    socket.ping();
    expect((await socket.next((f) => f._tag === "Pong"))._tag).toBe("Pong");
    expect(h.activities).toBe(0);
  });
});

describe("an HTTP write to a sleeping machine", () => {
  test("a write outside auth waits for the wake and gets T3's answer", async () => {
    const h = await setup();

    const res = await h.get("/api/projects/p1/mutate", { method: "POST", body: PRIVATE_TEXT });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { echo: { method: string; body: string } }).echo).toMatchObject({ method: "POST", body: PRIVATE_TEXT });
    expect(h.wakes).toHaveLength(1);
    expect(h.activities).toBe(1);
    expect(h.logs).toContain("waking box for POST /api/projects/:id/mutate");
  });

  test("a held write whose client gave up is never forwarded", async () => {
    const h = await setup({ wakeMs: 80 });
    const abort = new AbortController();

    const res = h.get("/api/projects/p1/mutate", { method: "POST", body: "{}", signal: abort.signal }).catch(() => null);
    await Bun.sleep(20);
    abort.abort();
    await res;
    await Bun.sleep(150);

    expect(h.wakes).toHaveLength(1);
    expect(h.t3.requests.filter((r) => r.path.includes("/mutate"))).toEqual([]);
  });

  test("a write answers 503 wake_failed when the machine isn't up within 90 s", async () => {
    const h = await setup({ wake: "never", callHoldMs: 60 });

    const res = await h.get("/api/projects/p1/mutate", { method: "POST", body: "{}" });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "wake_failed", message: 'box didn\'t wake within 0 s. Run "t3modal status box" to see why.' });
  });

  test("a write answers 402 budget_exceeded when the budget refused the wake", async () => {
    const h = await setup({ wake: "budget" });

    const res = await h.get("/api/projects/p1/mutate", { method: "DELETE" });

    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toBe("budget_exceeded");
  });

  test("a write to a machine another laptop is waking waits too, and goes through", async () => {
    const h = await setup();
    h.startElsewhere();

    const res = await h.get("/api/projects/p1/mutate", { method: "POST", body: "{}" });

    expect(res.status).toBe(200);
  });

  test("a write whose body is over 1 MiB can't wait, so it answers 503 machine_asleep and wakes nothing", async () => {
    const h = await setup();

    const res = await h.get("/api/projects/p1/mutate", {
      method: "POST",
      body: new Uint8Array(1024 * 1024 + 1),
      headers: { "Content-Length": String(1024 * 1024 + 1) },
    });

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("machine_asleep");
    expect(h.wakes).toEqual([]);
  });

  test.each<[string, string, string]>([
    ["a read", "GET", "/api/projects/p1/diff"],
    ["an auth write", "POST", "/api/auth/pairing-token"],
  ])("%s never wakes the machine", async (_what, method, path) => {
    const h = await setup();

    const res = await h.get(path, { method });

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("machine_asleep");
    expect(h.wakes).toEqual([]);
  });
});

describe("the refresh wake", () => {
  test("a stale capture of a machine another laptop is waking starts no refresh wake, and answers", async () => {
    const h = await setup({ freshness: "stale" });
    h.startElsewhere();

    const descriptor = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(descriptor.status).toBe(200);
    expect(h.wakes).toEqual([]);
  });

  test("a fresh capture starts no refresh wake", async () => {
    const h = await setup();

    await fetch(`${h.base}/.well-known/t3/environment`);
    await h.socket();

    expect(h.wakes).toEqual([]);
  });

  test("a stale capture answers while its first connect starts a refresh wake, which sleeps the machine 30 s after it ends", async () => {
    const h = await setup({ freshness: "stale", wakeMs: 100 });

    const descriptor = await fetch(`${h.base}/.well-known/t3/environment`);
    expect(await descriptor.json()).toEqual({ environmentId: "env_1", label: "box" });
    expect(h.wakes).toEqual([{ activity: false }]);
    const socket = await h.socket();
    socket.ping();
    expect((await socket.next((f) => f._tag === "Pong"))._tag).toBe("Pong");

    expect((await socket.closed).code).toBe(1012);
    await Bun.sleep(80);
    expect(h.refreshSleeps).toHaveLength(1);
    expect(h.activities).toBe(0);
    expect(h.logs).toContain("waking box to refresh its capture");
  });

  test("a socket is the first connect too", async () => {
    const h = await setup({ freshness: "stale" });
    const ticket = await proxyTicket(h.base, h.token);
    expect(h.wakes).toEqual([]);

    const socket = openT3CodeSocket(h.proxy.port, ticket);
    running.push(() => socket.close());
    await socket.opened;
    await Bun.sleep(10);

    expect(h.wakes).toHaveLength(1);
  });

  test("with no capture the descriptor starts the refresh wake and answers 503 machine_starting until the machine is up", async () => {
    const h = await setup({ freshness: "none", wakeMs: 100 });

    const first = await fetch(`${h.base}/.well-known/t3/environment`);
    const during = await fetch(`${h.base}/.well-known/t3/environment`);
    await Bun.sleep(150);
    const after = await fetch(`${h.base}/.well-known/t3/environment`);

    expect([first.status, during.status]).toEqual([503, 503]);
    expect(((await first.json()) as { error: string }).error).toBe("machine_starting");
    expect(((await during.json()) as { error: string }).error).toBe("machine_starting");
    expect(after.status).toBe(200);
    expect(((await after.json()) as { label: string }).label).toBe("box");
    expect(h.wakes).toHaveLength(1);
  });

  test.each<[CaptureFreshness, number, string]>([
    ["stale", 200, "the capture"],
    ["none", 503, "machine_asleep"],
  ])("within 30 minutes of a refresh wake, a %s capture starts no other and answers %i", async (freshness, status) => {
    const h = await setup({ freshness, wake: "fail" });
    await fetch(`${h.base}/.well-known/t3/environment`);
    await Bun.sleep(40);

    const again = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(again.status).toBe(status);
    if (status === 503) expect(((await again.json()) as { error: string }).error).toBe("machine_asleep");
    expect(h.wakes).toHaveLength(1);
  });

  test.each<[CaptureFreshness, number]>([
    ["stale", 200],
    ["none", 402],
  ])("after a refused refresh wake, a %s capture answers %i", async (freshness, status) => {
    const h = await setup({ freshness, wake: "budget" });
    await fetch(`${h.base}/.well-known/t3/environment`);
    await Bun.sleep(40);

    const again = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(again.status).toBe(status);
    if (status === 402) expect(((await again.json()) as { error: string }).error).toBe("budget_exceeded");
  });

  test("a stale capture gets a ticket, which part A gave only a fresh one", async () => {
    const h = await setup({ freshness: "stale", wake: "never" });

    const res = await h.get("/api/auth/websocket-ticket/rpc", { method: "POST" });

    expect(res.status).toBe(200);
  });
});
