/**
 * Switching T3 Code between the capture and the live machine by closing its socket with 1012
 * (decision 12 on #30, implementation.md §10.3). The machine runs behind a fake Modal edge, and the
 * state behind the proxy is a small stub that acts as MachineRuntime does, including its onAwakeChange.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Endpoint } from "@t3modal/shared";
import { MemorySecrets } from "../api/fake-deps.ts";
import { MachineAsleepError } from "../machines/index.ts";
import { readCapture, writePendingCapture, type CapturedThread, type CaptureParts } from "./capture-store.ts";
import { startFakeEdge, type FakeEdge } from "./fake-edge.ts";
import { startFakeT3, type FakeT3 } from "./fake-t3.ts";
import { openT3CodeSocket, proxyTicket, type T3CodeSocket } from "./fake-t3-code.ts";
import { startMachineProxy, type MachineProxy, type T3Upstream } from "./index.ts";
import { ProxyTokens } from "./tokens.ts";

const T3_CONNECT_TOKEN = "t3-side-connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";
const SLEEP_SEQUENCE = 7;

type Harness = {
  t3: FakeT3;
  proxy: MachineProxy;
  base: string;
  token: string;
  /** Wakes the machine behind a new edge, and tells the proxy as the runtime does. */
  wake(): FakeEdge;
  /** Ends the sandbox. The controller then reports it stopped after an acked sleep, and the runtime forgets its URLs. */
  sleep(): void;
  /** Tells the proxy about URLs again without any change, as a runtime listener for another machine would. */
  sameUrls(): void;
  /** How many listeners the proxy holds on the runtime. */
  listeners(): number;
  /** Tells the proxy as the runtime does, for any machine. */
  tell(machineId: string, awake: boolean): void;
  socket(): Promise<T3CodeSocket>;
};

const running: Array<() => void> = [];
afterEach(() => {
  while (running.length > 0) running.pop()!();
});

async function setup(opts: { awake: boolean }): Promise<Harness> {
  const t3 = startFakeT3({ connectToken: T3_CONNECT_TOKEN, upstreamToken: UPSTREAM_TOKEN });
  const stateDir = mkdtempSync(join(tmpdir(), "t3modal-switch-"));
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
  let stopped = !opts.awake;
  const upstreamFor = (endpoint: Endpoint): T3Upstream => ({
    endpoint,
    upstreamToken: UPSTREAM_TOKEN,
    refresh: async () => upstreamFor(endpoint),
    // A sandbox that ended is a stopped machine, which the runtime forgets the URLs of.
    check: async () => (stopped ? { state: "asleep" } : { state: "same" }),
  });
  const tellAny = (machineId: string, awake: boolean): void => {
    for (const listener of [...listeners]) listener(machineId, awake);
  };
  const tell = (awake: boolean): void => tellAny("m_1", awake);
  const tokens = new ProxyTokens({ secrets: new MemorySecrets() });
  const proxy = startMachineProxy({
    machine: { id: "m_1", name: "box", port: 0 },
    machines: {
      async t3Upstream() {
        if (known === null) throw new MachineAsleepError("box");
        return upstreamFor(known);
      },
      captureState: () => ({ freshness: stopped ? "fresh" : "stale", sequence: SLEEP_SEQUENCE }),
      onAwakeChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    captures: { read: (machineId) => readCapture(stateDir, machineId) },
    tokens,
    dropCheckTimeoutMs: 500,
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
  let edge: FakeEdge | null = null;
  const h: Harness = {
    t3,
    proxy,
    base,
    token,
    wake() {
      edge = startFakeEdge({ t3, t3ConnectToken: T3_CONNECT_TOKEN });
      running.push(() => edge?.stop());
      stopped = false;
      known = { url: edge.url, token: edge.issueToken() };
      tell(true);
      return edge;
    },
    sleep() {
      stopped = true;
      known = null;
      edge?.end();
      edge?.dropSockets();
      tell(false);
    },
    sameUrls: () => tell(true),
    listeners: () => listeners.size,
    tell: tellAny,
    async socket() {
      const socket = openT3CodeSocket(proxy.port, await proxyTicket(base, token));
      running.push(() => socket.close());
      expect(await socket.opened).toBe(true);
      return socket;
    },
  };
  if (opts.awake) h.wake();
  return h;
}

/** A capture socket answers a ping with a pong. A live one sends the ping on to T3. */
async function answeredByCapture(socket: T3CodeSocket): Promise<boolean> {
  socket.ping();
  try {
    await socket.next((f) => f._tag === "Pong");
    return true;
  } catch {
    return false;
  }
}

describe("switching between the capture and the live machine", () => {
  test("a wake closes every socket the capture answers with 1012", async () => {
    const h = await setup({ awake: false });
    const first = await h.socket();
    const second = await h.socket();
    expect(await answeredByCapture(first)).toBe(true);

    h.wake();

    expect(await first.closed).toEqual({ code: 1012, reason: "box woke, so T3 Code reconnects to it" });
    expect((await second.closed).code).toBe(1012);
  });

  test.each<[string, boolean]>([
    ["another machine woke", true],
    ["the machine's URLs went", false],
  ])("a socket the capture answers stays open when %s", async (_why, awake) => {
    const h = await setup({ awake: false });
    const socket = await h.socket();

    h.tell(awake ? "m_2" : "m_1", awake);

    expect(await answeredByCapture(socket)).toBe(true);
  });

  test("T3 Code's reconnect after a wake goes to the live machine", async () => {
    const h = await setup({ awake: false });
    const before = await h.socket();
    h.wake();
    await before.closed;

    const upstream = h.t3.nextSocket();
    const after = await h.socket();
    const live = await upstream;
    after.request("subscribeServerConfig");

    await Bun.sleep(50);
    expect(live.received.some((frame) => String(frame).includes("subscribeServerConfig"))).toBe(true);
  });

  test("a sleep under a live socket closes it with 1012 and the asleep reason", async () => {
    const h = await setup({ awake: true });
    const upstream = h.t3.nextSocket();
    const socket = await h.socket();
    await upstream;

    h.sleep();

    expect(await socket.closed).toEqual({ code: 1012, reason: 'Machine is asleep. Run "t3modal wake box".' });
  });

  test("T3 Code's reconnect after a sleep, with a fresh capture, is answered from the capture", async () => {
    const h = await setup({ awake: true });
    const upstream = h.t3.nextSocket();
    const live = await h.socket();
    await upstream;
    h.sleep();
    await live.closed;

    const socket = await h.socket();

    expect(await answeredByCapture(socket)).toBe(true);
  });

  test("a live socket stays open when the machine's URLs are told again without a change", async () => {
    const h = await setup({ awake: true });
    const upstream = h.t3.nextSocket();
    const socket = await h.socket();
    await upstream;

    h.sameUrls();
    const closed = await Promise.race([socket.closed.then(() => true), Bun.sleep(100).then(() => false)]);

    expect(closed).toBe(false);
  });

  test("a proxy that stops no longer listens for wakes", async () => {
    const h = await setup({ awake: false });
    expect(h.listeners()).toBe(1);

    h.proxy.stop();

    expect(h.listeners()).toBe(0);
  });
});
