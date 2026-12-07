/**
 * The proxy for a sleeping machine with a saved capture (implementation.md §10.4): what T3 Code gets
 * over HTTP and on its RPC socket, and that nothing reaches the machine.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySecrets } from "../api/fake-deps.ts";
import { MachineAsleepError } from "../machines/index.ts";
import { readCapture, writePendingCapture, type Capture, type CapturedThread, type CaptureFreshness, type CaptureParts } from "./capture-store.ts";
import { startFakeT3, type FakeT3 } from "./fake-t3.ts";
import { openT3CodeSocket, proxyTicket, type T3CodeSocket } from "./fake-t3-code.ts";
import { startMachineProxy, type MachineProxy, type T3Upstream } from "./index.ts";
import { ProxyTokens } from "./tokens.ts";

const CONNECT_TOKEN = "connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";
const ASLEEP_MESSAGE = 'box is asleep. Run "t3modal wake box", then try again.';
/** Text only the user's threads hold. It must never reach a log line. */
const PRIVATE_TEXT = "the-users-secret-project-text";
const HEAD = 140;
const THREAD_SEQ = 120;
const DESKTOP_THREAD_FLAGS = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
};
const SHELL = { schemaVersion: 1, snapshotSequence: HEAD, projects: [{ id: "p", title: PRIVATE_TEXT }], threads: [], archivedThreads: [] };
const THREAD_SNAPSHOT = { kind: "snapshot", snapshotSequence: THREAD_SEQ, projection: { text: PRIVATE_TEXT }, idTable: [] };

function sampleCapture(sequence = 7, head = HEAD): Capture {
  return {
    machineId: "m_1",
    sequence,
    capturedAt: 1_700_000_000_000,
    parts: {
      descriptor: { environmentId: "env_1", label: "t3-own-label", serverVersion: "0.1.10" },
      config: { version: 1, type: "snapshot", config: { marker: "config" } },
      shell: { ...SHELL, snapshotSequence: head, projectIdentities: "ids" },
      lifecycle: [{ version: 1, sequence: 1, type: "welcome" }, { version: 1, sequence: 2, type: "ready" }],
      authAccess: { version: 1, revision: 3, type: "snapshot", payload: { marker: "auth" } },
      terminalMetadata: { type: "snapshot", terminals: [] },
    } as unknown as CaptureParts,
    threads: [{ threadId: "thread-a", items: [THREAD_SNAPSHOT, { kind: "synchronized" }] }] as unknown as CapturedThread[],
  };
}

type Harness = {
  t3: FakeT3;
  proxy: MachineProxy;
  base: string;
  logs: string[];
  token: string;
  freshness: CaptureFreshness;
  /** How many times the proxy read the capture from disk. */
  reads: number;
  /** Saves a new capture with this sequence, which the runtime then reports. */
  saveCapture(sequence: number, head?: number): void;
  /** Saves a new capture on disk that the runtime doesn't know of yet. */
  saveCaptureOnDiskOnly(sequence: number): void;
  /** When set, t3Upstream throws this instead of the asleep error. */
  upstreamError: Error | null;
  /** How long t3Upstream takes to answer. */
  upstreamDelayMs: number;
  get(path: string, init?: RequestInit): Promise<Response>;
  socket(opts?: { autoAck?: boolean }): Promise<T3CodeSocket>;
};

const running: Array<() => void> = [];
afterEach(() => {
  while (running.length > 0) running.pop()!();
});

async function setup(): Promise<Harness> {
  const t3 = startFakeT3({ connectToken: CONNECT_TOKEN, upstreamToken: UPSTREAM_TOKEN });
  const stateDir = mkdtempSync(join(tmpdir(), "t3modal-replay-"));
  running.push(() => t3.stop(), () => rmSync(stateDir, { recursive: true, force: true }));
  const tokens = new ProxyTokens({ secrets: new MemorySecrets() });
  let sequence = 7;
  const logs: string[] = [];
  const proxy = startMachineProxy({
    machine: { id: "m_1", name: "box", port: 0 },
    machines: {
      async t3Upstream(): Promise<T3Upstream> {
        if (h.upstreamDelayMs > 0) await Bun.sleep(h.upstreamDelayMs);
        throw h.upstreamError ?? new MachineAsleepError("box");
      },
      captureState: () => ({ freshness: h.freshness, sequence: h.freshness === "none" ? null : sequence }),
    },
    captures: {
      read(machineId) {
        h.reads += 1;
        return readCapture(stateDir, machineId);
      },
    },
    tokens,
    log: (line) => logs.push(line),
  });
  running.push(() => proxy.stop());
  const base = `http://127.0.0.1:${proxy.port}`;
  const code = tokens.newPairingCode("m_1").code;
  const exchanged = await fetch(`${base}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: code,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  const token = ((await exchanged.json()) as { access_token: string }).access_token;
  const h: Harness = {
    t3,
    proxy,
    base,
    logs,
    token,
    freshness: "fresh",
    reads: 0,
    upstreamError: null,
    upstreamDelayMs: 0,
    saveCapture(next, head) {
      writePendingCapture(stateDir, sampleCapture(next, head)).commit();
      sequence = next;
    },
    saveCaptureOnDiskOnly(next) {
      writePendingCapture(stateDir, sampleCapture(next)).commit();
    },
    get: (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } }),
    async socket(opts = {}) {
      const socket = openT3CodeSocket(proxy.port, await proxyTicket(base, token), opts);
      running.push(() => socket.close());
      expect(await socket.opened).toBe(true);
      return socket;
    },
  };
  h.saveCapture(7);
  return h;
}

/** Waits until check passes, for at most 2 s. */
async function eventually(check: () => void): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(5);
    }
  }
}

describe("a sleeping machine with a fresh capture, over HTTP", () => {
  test("the descriptor answers from the capture with the machine's name as its label", async () => {
    const h = await setup();

    const res = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ environmentId: "env_1", label: "box", serverVersion: "0.1.10" });
    expect(h.t3.requests).toHaveLength(0);
  });

  test("a ticket is issued", async () => {
    const h = await setup();

    const res = await h.get("/api/auth/websocket-ticket/rpc", { method: "POST" });

    expect(res.status).toBe(200);
    expect(typeof ((await res.json()) as { ticket: unknown }).ticket).toBe("string");
  });

  test("the HTTP shell answers the captured shell, with its project identities", async () => {
    const h = await setup();

    const res = await h.get("/api/orchestration/shell?omitIdleSubagents=1");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...SHELL, projectIdentities: "ids" });
    expect(h.t3.requests).toHaveLength(0);
  });

  test("the HTTP shell with resumeFrom at the head answers resumable", async () => {
    const h = await setup();

    const res = await h.get(`/api/orchestration/shell?resumeFrom=${HEAD}`);

    expect(await res.json()).toEqual({ resumable: true });
  });

  test("the HTTP shell with resumeFrom off the head answers the captured shell", async () => {
    const h = await setup();

    const res = await h.get(`/api/orchestration/shell?resumeFrom=${HEAD - 3}`);

    expect(await res.json()).toEqual({ ...SHELL, projectIdentities: "ids" });
  });

  test.each([
    ["GET", "/api/orchestration/threads/thread-a/bounded"],
    ["GET", "/api/projects"],
    ["POST", "/api/projects"],
    ["POST", "/api/orchestration/shell"],
  ])("%s %s answers 503 machine_asleep", async (method, path) => {
    const h = await setup();

    const res = await h.get(path, { method, ...(method === "POST" ? { body: "{}" } : {}) });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "machine_asleep", message: ASLEEP_MESSAGE });
    expect(h.t3.requests).toHaveLength(0);
  });

  test.each<[CaptureFreshness]>([["stale"], ["none"]])("a %s capture answers the descriptor and tickets 503 machine_asleep, as before", async (freshness) => {
    const h = await setup();
    h.freshness = freshness;

    const descriptor = await fetch(`${h.base}/.well-known/t3/environment`);
    const ticket = await h.get("/api/auth/websocket-ticket/rpc", { method: "POST" });
    const shell = await h.get("/api/orchestration/shell");

    for (const res of [descriptor, ticket, shell]) {
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("machine_asleep");
    }
  });

  test("a shell request without resumeFrom gets the shell even when the head is 0", async () => {
    const h = await setup();
    h.saveCapture(8, 0);

    const res = await h.get("/api/orchestration/shell");

    expect(((await res.json()) as { snapshotSequence: number }).snapshotSequence).toBe(0);
  });

  test("a capture on disk with a sequence the runtime doesn't report answers nothing", async () => {
    const h = await setup();
    h.saveCaptureOnDiskOnly(8);

    const res = await h.get("/api/orchestration/shell");

    expect(res.status).toBe(503);
  });

  test("a machine whose upstream fails another way answers that failure, not the capture", async () => {
    const h = await setup();
    h.upstreamError = new Error("the upstream T3 token is missing from the Keychain");

    const ticket = await h.get("/api/auth/websocket-ticket/rpc", { method: "POST" });
    const shell = await h.get("/api/orchestration/shell");

    expect(ticket.status).toBe(500);
    expect(shell.status).toBe(500);
  });

  test("the proxy reads a capture once per sequence", async () => {
    const h = await setup();

    await fetch(`${h.base}/.well-known/t3/environment`);
    await h.get("/api/orchestration/shell");
    await h.get("/api/orchestration/shell");
    expect(h.reads).toBe(1);

    h.saveCapture(8);
    await h.get("/api/orchestration/shell");
    await fetch(`${h.base}/.well-known/t3/environment`);
    expect(h.reads).toBe(2);
  });
});

describe("the capture in the proxy's memory", () => {
  test("a capture that stops being fresh is let go, and read again once it is fresh", async () => {
    const h = await setup();
    await h.get("/api/orchestration/shell");
    expect(h.reads).toBe(1);

    h.freshness = "stale";
    expect((await h.get("/api/orchestration/shell")).status).toBe(503);
    h.freshness = "fresh";
    await h.get("/api/orchestration/shell");

    expect(h.reads).toBe(2);
  });

  test("a socket the capture doesn't answer lets nothing go when it closes", async () => {
    const h = await setup();
    await h.get("/api/orchestration/shell");
    const res = await h.get("/api/auth/websocket-ticket/media", { method: "POST" });
    const { ticket } = (await res.json()) as { ticket: string };

    const ws = new WebSocket(`ws://127.0.0.1:${h.proxy.port}/api/voice/ws?wsTicket=${ticket}`);
    await new Promise((resolve) => ws.addEventListener("close", resolve));
    await Bun.sleep(20);
    await h.get("/api/orchestration/shell");

    expect(h.reads).toBe(1);
  });

  test("the capture is let go when the last socket it answers closes", async () => {
    const h = await setup();
    const first = await h.socket();
    const second = await h.socket();
    expect(h.reads).toBe(1);

    first.close();
    await first.closed;
    await h.get("/api/orchestration/shell");
    expect(h.reads).toBe(1);

    second.close();
    await second.closed;
    await Bun.sleep(20);
    await h.get("/api/orchestration/shell");
    expect(h.reads).toBe(2);
  });
});

describe("a sleeping machine with a fresh capture, on T3 Code's socket", () => {
  test("a stale capture closes the socket with 1012 and the asleep reason, as before", async () => {
    const h = await setup();
    const ticket = await proxyTicket(h.base, h.token);
    h.freshness = "stale";

    const socket = openT3CodeSocket(h.proxy.port, ticket);
    running.push(() => socket.close());

    expect(await socket.closed).toEqual({ code: 1012, reason: 'Machine is asleep. Run "t3modal wake box".' });
  });

  test("a socket whose upstream fails another way closes with 1012, and the capture doesn't answer it", async () => {
    const h = await setup();
    const ticket = await proxyTicket(h.base, h.token);
    h.upstreamError = new Error("the upstream T3 token is missing from the Keychain");

    const socket = openT3CodeSocket(h.proxy.port, ticket);
    running.push(() => socket.close());

    expect(await socket.closed).toEqual({ code: 1012, reason: "the machine's T3 isn't reachable" });
  });

  test("a media socket isn't answered from the capture, and closes with the asleep reason", async () => {
    const h = await setup();
    const res = await h.get("/api/auth/websocket-ticket/media", { method: "POST" });
    const { ticket } = (await res.json()) as { ticket: string };

    const ws = new WebSocket(`ws://127.0.0.1:${h.proxy.port}/api/voice/ws?wsTicket=${ticket}`);
    running.push(() => ws.close());
    const closed = await new Promise<{ code: number; reason: string }>((resolve) =>
      ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
    );

    expect(closed).toEqual({ code: 1012, reason: 'Machine is asleep. Run "t3modal wake box".' });
  });

  test("frames T3 Code sends before the proxy knows the machine sleeps are answered from the capture", async () => {
    const h = await setup();
    h.upstreamDelayMs = 100;
    const socket = await h.socket();

    socket.ping();
    const probe = socket.request("server.probe");

    await socket.next((f) => f._tag === "Pong");
    await eventually(() => expect(socket.exit(probe)).toEqual({ _tag: "Success", value: {} }));
  });

  test("a ping gets a pong", async () => {
    const h = await setup();
    const socket = await h.socket();

    socket.ping();

    await socket.next((f) => f._tag === "Pong");
  });

  test("T3 Code's connect calls are answered from the capture, and nothing reaches the machine", async () => {
    const h = await setup();
    const socket = await h.socket();

    const config = socket.request("subscribeServerConfig", { environmentThemes: true });
    const shell = socket.request("orchestration.subscribeShell", { afterSequence: HEAD, httpSnapshotFallback: true, requestCompletionMarker: true });
    const lifecycle = socket.request("subscribeServerLifecycle");
    const auth = socket.request("subscribeAuthAccess");
    const terminals = socket.request("subscribeTerminalMetadata");
    const thread = socket.request("orchestration.subscribeThread", { threadId: "thread-a", ...DESKTOP_THREAD_FLAGS });
    const vcs = socket.request("subscribeVcsStatus", { cwd: "/w" });
    const probe = socket.request("server.probe");

    const capture = sampleCapture();
    await eventually(() => {
      expect(socket.items(config)).toEqual([capture.parts.config]);
      expect(socket.items(shell)).toEqual([{ kind: "synchronized" }]);
      expect(socket.items(lifecycle)).toEqual(capture.parts.lifecycle);
      expect(socket.items(auth)).toEqual([capture.parts.authAccess]);
      expect(socket.items(terminals)).toEqual([capture.parts.terminalMetadata]);
      expect(socket.items(thread)).toEqual([THREAD_SNAPSHOT, { kind: "synchronized" }]);
      expect(socket.exit(probe)).toEqual({ _tag: "Success", value: {} });
    });
    // Streams stay open, with no exit.
    for (const id of [config, shell, lifecycle, auth, terminals, thread, vcs]) expect(socket.exit(id)).toBeUndefined();
    expect(socket.items(vcs)).toEqual([]);
    expect(h.t3.requests).toHaveLength(0);
  });

  test("the next chunk goes only after T3 Code acks the last one", async () => {
    const h = await setup();
    const socket = await h.socket({ autoAck: false });

    const lifecycle = socket.request("subscribeServerLifecycle");

    await socket.next((f) => f._tag === "Chunk" && f.requestId === lifecycle);
    await Bun.sleep(30);
    expect(socket.items(lifecycle)).toEqual([sampleCapture().parts.lifecycle[0]]);
    socket.ack(lifecycle);
    await eventually(() => expect(socket.items(lifecycle)).toEqual(sampleCapture().parts.lifecycle));
  });

  test("a shell stream that ends sends its exit after the ack", async () => {
    const h = await setup();
    const socket = await h.socket();

    const shell = socket.request("orchestration.subscribeShell", { afterSequence: HEAD - 1, httpSnapshotFallback: true });

    await eventually(() => expect(socket.exit(shell)).toEqual({ _tag: "Success", value: null }));
    expect(socket.items(shell)).toEqual([{ kind: "snapshot-required" }]);
  });

  test("an interrupt ends the stream with an interrupt exit", async () => {
    const h = await setup();
    const socket = await h.socket();
    const vcs = socket.request("subscribeVcsStatus", { cwd: "/w" });

    socket.interrupt(vcs);

    await eventually(() => expect(socket.exit(vcs)).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] }));
  });

  test("thread.visit is answered with the capture's sequence and never forwarded", async () => {
    const h = await setup();
    const socket = await h.socket();

    const visit = socket.request("orchestration.dispatchCommand", { type: "thread.visit", commandId: "c1", threadId: "thread-a" });

    await eventually(() => expect(socket.exit(visit)).toEqual({ _tag: "Success", value: { sequence: HEAD } }));
    expect(h.t3.requests).toHaveLength(0);
  });

  test("a send fails with the dispatch command's own error, whose message T3 Code shows in the thread", async () => {
    const h = await setup();
    const socket = await h.socket();

    const send = socket.request("orchestration.dispatchCommand", { type: "message.dispatch", commandId: "c2", threadId: "thread-a" });

    await eventually(() =>
      expect(socket.exit(send)).toEqual({
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", commandId: "c2", commandType: "message.dispatch", message: ASLEEP_MESSAGE } }],
      }),
    );
  });

  test("any other call the capture can't answer fails with a defect that carries the asleep message", async () => {
    const h = await setup();
    const socket = await h.socket();

    const thread = socket.request("orchestration.subscribeThread", { threadId: "thread-z", ...DESKTOP_THREAD_FLAGS });
    const terminal = socket.request("terminal.open", { terminalId: "t" });
    const turnItem = socket.request("orchestration.getTurnItem", { threadId: "thread-a" });

    const defect = { _tag: "Failure", cause: [{ _tag: "Die", defect: { name: "MachineAsleepError", message: ASLEEP_MESSAGE } }] };
    await eventually(() => {
      expect(socket.exit(thread)).toEqual(defect);
      expect(socket.exit(terminal)).toEqual(defect);
      expect(socket.exit(turnItem)).toEqual(defect);
    });
    // The socket stays up for the calls the capture can answer.
    socket.ping();
    await socket.next((f) => f._tag === "Pong");
  });

  test.each([[{ type: "message.dispatch" }], [{ commandId: "c3" }]])(
    "a command %p fails with the defect, since the dispatch's error needs a commandId and a type",
    async (payload) => {
      const h = await setup();
      const socket = await h.socket();

      const send = socket.request("orchestration.dispatchCommand", payload);

      await eventually(() =>
        expect(socket.exit(send)).toEqual({ _tag: "Failure", cause: [{ _tag: "Die", defect: { name: "MachineAsleepError", message: ASLEEP_MESSAGE } }] }),
      );
    },
  );

  test("a frame that batches several messages gets each answered", async () => {
    const h = await setup();
    const socket = await h.socket();

    socket.sendRaw(JSON.stringify([{ _tag: "Ping" }, { _tag: "Request", id: "50", tag: "server.probe", payload: {}, headers: [] }]));

    await socket.next((f) => f._tag === "Pong");
    await eventually(() => expect(socket.exit("50")).toEqual({ _tag: "Success", value: {} }));
  });

  test("a request without a payload is answered as one with an empty payload", async () => {
    const h = await setup();
    const socket = await h.socket();

    socket.sendRaw(JSON.stringify({ _tag: "Request", id: "60", tag: "orchestration.subscribeShell", headers: [] }));

    await eventually(() => expect(socket.items("60")).toEqual([{ kind: "snapshot", snapshot: SHELL }]));
  });

  test("an interrupt for a request that already ended sends nothing", async () => {
    const h = await setup();
    const socket = await h.socket();
    const probe = socket.request("server.probe");
    await eventually(() => expect(socket.exit(probe)).toBeDefined());

    socket.interrupt(probe);
    socket.ping();
    await socket.next((f) => f._tag === "Pong");

    expect(socket.frames.filter((f) => f._tag === "Exit")).toHaveLength(1);
  });

  test("binary frames and frames that aren't JSON are ignored", async () => {
    const h = await setup();
    const socket = await h.socket();

    socket.sendRaw(new Uint8Array([1, 2, 3]));
    socket.sendRaw("not json");
    socket.sendRaw("null");
    socket.ping();

    await socket.next((f) => f._tag === "Pong");
    expect(socket.frames).toEqual([{ _tag: "Pong" }]);
  });

  test("refusals write no log line, and the socket's call log writes one line naming each method once", async () => {
    const h = await setup();
    const socket = await h.socket();
    const before = h.logs.length;

    for (let i = 0; i < 8; i++) socket.request("orchestration.subscribeThread", { threadId: "thread-z", ...DESKTOP_THREAD_FLAGS });
    socket.request("subscribeServerConfig");
    await eventually(() => expect(socket.frames.filter((f) => f._tag === "Exit")).toHaveLength(8));
    expect(h.logs.slice(before)).toEqual([]);

    socket.close();
    await eventually(() =>
      expect(h.logs.slice(before)).toEqual([
        "T3 Code's socket /ws on box closed after the methods orchestration.subscribeThread, subscribeServerConfig",
      ]),
    );
  });

  test("no log line holds the capture's text", async () => {
    const h = await setup();
    const socket = await h.socket();
    socket.request("orchestration.subscribeThread", { threadId: "thread-a", ...DESKTOP_THREAD_FLAGS });
    await h.get("/api/orchestration/shell");
    await socket.next((f) => f._tag === "Chunk");
    socket.close();
    await socket.closed;

    expect(h.logs.join("\n")).not.toContain(PRIVATE_TEXT);
    expect(h.logs.join("\n")).not.toContain("thread-a");
  });
});
