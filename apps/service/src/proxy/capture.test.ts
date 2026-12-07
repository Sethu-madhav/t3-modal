import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureAbortedError, captureMachine, CaptureFailedError, type CaptureOptions } from "./capture.ts";
import { readCapture } from "./capture-store.ts";
import { startFakeT3, T3_AUTH_INVALID, type FakeRpc, type FakeT3 } from "./fake-t3.ts";
import type { T3Upstream } from "./index.ts";

const CONNECT_TOKEN = "connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";
/** Text that stands for the user's own project and thread text, which no log line may hold. */
const PRIVATE_TEXT = "private-project-text-xyz";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** A thread in the shell. Thread n was updated n minutes after midnight, so a higher n is more recent. */
function shellThread(n: number, archivedAt: string | null = null): Record<string, unknown> {
  return {
    id: `thread-${n}`,
    title: `${PRIVATE_TEXT} thread ${n}`,
    updatedAt: new Date(Date.UTC(2026, 11, 6, 0, n)).toISOString(),
    archivedAt,
  };
}

/** The shell: threads 1 to 12, thread 12 archived though listed, and thread 13 in archivedThreads. */
const SHELL = {
  schemaVersion: 1,
  snapshotSequence: 412,
  threads: [...Array.from({ length: 11 }, (_, i) => shellThread(i + 1)), shellThread(12, "2026-12-06T01:00:00.000Z")],
  archivedThreads: [shellThread(13, "2026-12-06T01:00:00.000Z")],
  projects: [{ id: "project-1", title: PRIVATE_TEXT }],
};

const CONFIG_SNAPSHOT = {
  version: 1,
  type: "snapshot",
  config: {
    environment: { environmentId: "env_fake", directEndpoints: [{ url: "http://10.0.0.5:3773" }] },
    cwd: `/root/${PRIVATE_TEXT}`,
    directEndpoints: ["http://10.0.0.5:3773"],
  },
};

const LIFECYCLE = [
  { version: 1, sequence: 1, type: "welcome", payload: { cwd: "/root" } },
  { version: 1, sequence: 2, type: "legacyThreadMigration", payload: { migrated: 0 } },
  { version: 1, sequence: 3, type: "ready", payload: { at: "2026-12-06T00:00:00.000Z" } },
  { version: 1, sequence: 4, type: "welcome", payload: { cwd: "/after-ready" } },
];

const AUTH_ACCESS = [
  { version: 1, revision: 5, type: "snapshot", payload: { pairingLinks: [], clientSessions: [] } },
  { version: 1, revision: 6, type: "pairingLinkRemoved", payload: { id: "later" } },
];

const TERMINALS = [{ type: "snapshot", terminals: [{ threadId: "thread-11", terminalId: "t1" }] }, { type: "remove", threadId: "x", terminalId: "y" }];

function threadItems(threadId: string): unknown[] {
  return [
    { kind: "snapshot", snapshotSequence: 412, projection: { id: threadId, text: PRIVATE_TEXT } },
    { kind: "synchronized" },
    { kind: "event", sequence: 413, event: { type: "after-synchronized" } },
  ];
}

const STREAMS: FakeRpc["streams"] = {
  subscribeServerConfig: () => [CONFIG_SNAPSHOT, { version: 1, type: "settingsUpdated", payload: {} }],
  subscribeServerLifecycle: () => LIFECYCLE,
  subscribeAuthAccess: () => AUTH_ACCESS,
  subscribeTerminalMetadata: () => TERMINALS,
  "orchestration.subscribeThread": (payload) => threadItems(String(payload.threadId)),
};

type Harness = {
  t3: FakeT3;
  stateDir: string;
  logs: string[];
  refreshes: () => number;
  options: CaptureOptions;
};

function setup(
  opts: {
    rpc?: Partial<FakeRpc>;
    deadlineMs?: number;
    shell?: unknown;
    shellStatus?: number;
    shellDelayMs?: number;
    ticketUses?: boolean;
    ticketRefusal?: number;
    /** The connect token the upstream starts with, and the one a refresh gives. */
    connectToken?: string;
    refreshedToken?: string;
    /** New connect tokens can't be had. */
    refreshFails?: boolean;
    shellText?: string;
    ticketText?: string;
  } = {},
): Harness {
  const t3 = startFakeT3({
    connectToken: CONNECT_TOKEN,
    upstreamToken: UPSTREAM_TOKEN,
    shell: opts.shell ?? SHELL,
    ...(opts.shellStatus === undefined ? {} : { shellStatus: opts.shellStatus }),
    ...(opts.shellDelayMs === undefined ? {} : { shellDelayMs: opts.shellDelayMs }),
    ...(opts.ticketUses === undefined ? {} : { ticketUses: opts.ticketUses }),
    ...(opts.ticketRefusal === undefined ? {} : { ticketRefusal: opts.ticketRefusal }),
    ...(opts.shellText === undefined ? {} : { shellText: opts.shellText }),
    ...(opts.ticketText === undefined ? {} : { ticketText: opts.ticketText }),
    rpc: { streams: STREAMS, ...opts.rpc },
  });
  const stateDir = mkdtempSync(join(tmpdir(), "t3modal-capture-"));
  cleanups.push(() => t3.stop(), () => rmSync(stateDir, { recursive: true, force: true }));
  let refreshes = 0;
  const upstreamWith = (token: string): T3Upstream => ({
    endpoint: { url: t3.url, token },
    upstreamToken: UPSTREAM_TOKEN,
    async refresh() {
      refreshes += 1;
      if (opts.refreshFails) throw new Error(`refresh failed for ${PRIVATE_TEXT}`);
      return upstreamWith(opts.refreshedToken ?? CONNECT_TOKEN);
    },
    check: async () => ({ state: "same" }),
  });
  const logs: string[] = [];
  return {
    t3,
    stateDir,
    logs,
    refreshes: () => refreshes,
    options: {
      machine: { id: "m_1", name: "box" },
      sequence: 7,
      upstream: upstreamWith(opts.connectToken ?? CONNECT_TOKEN),
      stateDir,
      deadlineAt: Date.now() + (opts.deadlineMs ?? 5_000),
      signal: new AbortController().signal,
      log: (line) => logs.push(line),
    },
  };
}

/** The ids of the captured threads, in order. */
async function capturedThreadIds(h: Harness): Promise<string[]> {
  (await captureMachine(h.options)).commit();
  return readCapture(h.stateDir, "m_1")!.threads.map((t) => t.threadId);
}

describe("capture", () => {
  test("a capture holds the descriptor, config, shell, lifecycle to ready, auth access, terminal metadata and threads", async () => {
    const h = setup();
    (await captureMachine(h.options)).commit();
    const capture = readCapture(h.stateDir, "m_1")!;
    expect(capture.sequence).toBe(7);
    expect(capture.parts.descriptor).toMatchObject({ environmentId: "env_fake", label: "fake-t3-host" });
    // directEndpoints goes at any depth, and the rest of the config stays.
    expect(capture.parts.config).toEqual({
      version: 1,
      type: "snapshot",
      config: { environment: { environmentId: "env_fake" }, cwd: `/root/${PRIVATE_TEXT}` },
    } as never);
    expect(capture.parts.shell).toEqual(SHELL as never);
    expect(capture.parts.lifecycle).toEqual(LIFECYCLE.slice(0, 3) as never);
    expect(capture.parts.authAccess).toEqual(AUTH_ACCESS[0] as never);
    expect(capture.parts.terminalMetadata).toEqual(TERMINALS[0] as never);
    expect(capture.threads[0]).toEqual({ threadId: "thread-11", items: threadItems("thread-11").slice(0, 2) } as never);
  });

  test("the shell request carries the upstream token and T3's orchestration protocol header", async () => {
    const h = setup();
    await captureMachine(h.options);
    const shell = h.t3.requests.find((r) => r.path === "/api/orchestration/shell")!;
    expect(shell.headers.get("authorization")).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    expect(shell.headers.get("x-t3-orchestration-protocol")).toBe("2");
  });

  test("the capture subscribes to the config with T3 Code v0.1.10's flags and to the rest with none", async () => {
    const h = setup();
    await captureMachine(h.options);
    const payloads = Object.fromEntries(h.t3.rpcRequests.filter((r) => !r.tag.includes("Thread")).map((r) => [r.tag, r.payload]));
    expect(payloads).toEqual({
      subscribeServerConfig: { environmentThemes: true, usageLimitSources: true, usageLimitsCommand: true, workspaceSnapshotsOnDemand: true },
      subscribeServerLifecycle: {},
      subscribeAuthAccess: {},
      subscribeTerminalMetadata: {},
    });
  });

  test("the capture acks each chunk it reads, interrupts each stream once it has its items, and closes its socket", async () => {
    const h = setup();
    await captureMachine(h.options);
    await h.t3.sockets[0]!.closed;
    const ids = (tag: string) => h.t3.rpcRequests.filter((r) => r.tag === tag).map((r) => r.id);
    const [lifecycle] = ids("subscribeServerLifecycle");
    const [config] = ids("subscribeServerConfig");
    // 3 lifecycle events up to ready: the first 2 need an Ack for the next to come.
    expect(h.t3.rpcControl.filter((c) => c === `Ack ${lifecycle}`).length).toBeGreaterThanOrEqual(2);
    for (const id of h.t3.rpcRequests.map((r) => r.id)) {
      expect(h.t3.rpcControl).toContain(`Interrupt ${id}`);
      // Nothing is acked once its stream is interrupted.
      expect(h.t3.rpcControl.slice(h.t3.rpcControl.indexOf(`Interrupt ${id}`))).not.toContain(`Ack ${id}`);
    }
    // Nothing past the needed items was read, so the config's second item never went out.
    expect(h.t3.rpcControl.filter((c) => c === `Ack ${config}`).length).toBeLessThanOrEqual(1);
    expect(h.t3.sockets).toHaveLength(1);
    expect(h.t3.sockets[0]!.path).toBe("/ws");
    expect(h.t3.sockets[0]!.query.get("orchestrationProtocol")).toBe("2");
    expect(h.t3.sockets[0]!.query.get("clientCapabilities")).toBe("settingsSecretReferences");
    expect(h.t3.ticketUses).toEqual(["rpc"]);
  });

  test("threads are the 10 most recently updated threads that aren't archived, newest first", async () => {
    const h = setup();
    expect(await capturedThreadIds(h)).toEqual(Array.from({ length: 10 }, (_, i) => `thread-${11 - i}`));
  });

  test("threads are fetched 4 at a time with T3 Code v0.1.10's cold-open flags", async () => {
    const h = setup({ rpc: { delayMs: (tag) => (tag === "orchestration.subscribeThread" ? 40 : 0) } });
    await captureMachine(h.options);
    expect(h.t3.maxOpenThreadStreams).toBe(4);
    const threadRequests = h.t3.rpcRequests.filter((r) => r.tag === "orchestration.subscribeThread");
    expect(threadRequests).toHaveLength(10);
    expect(threadRequests[0]!.payload).toEqual({
      threadId: "thread-11",
      requestCompletionMarker: true,
      acceptBoundedSnapshot: true,
      acceptDeferredWork: true,
      acceptCompactTurnItems: true,
      acceptCompactIds: true,
      acceptDedupedBodies: true,
    });
  });

  test("threads not done by the deadline are left out, and the capture is still saved", async () => {
    const slow = new Set(["thread-9", "thread-7"]);
    const h = setup({
      deadlineMs: 600,
      rpc: { delayMs: (tag, payload) => (tag === "orchestration.subscribeThread" && slow.has(String(payload.threadId)) ? 60_000 : 0) },
    });
    const started = Date.now();
    const ids = await capturedThreadIds(h);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ids).toEqual(["thread-11", "thread-10", "thread-8", "thread-6", "thread-5", "thread-4", "thread-3", "thread-2"]);
  });

  test("a capture whose other parts miss the deadline fails and saves nothing", async () => {
    const h = setup({ deadlineMs: 300, rpc: { delayMs: (tag) => (tag === "subscribeServerLifecycle" ? 60_000 : 0) } });
    await expect(captureMachine(h.options)).rejects.toThrow("the capture ran out of time");
    expect(existsSync(join(h.stateDir, "captures")) ? readdirSync(join(h.stateDir, "captures")) : []).toEqual([]);
  });

  test("a stream T3 fails before its first item fails the capture", async () => {
    const h = setup({ rpc: { streams: { ...STREAMS, subscribeAuthAccess: () => undefined } } });
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("T3 didn't send a stream's first items"));
  });

  test("a stream that ends with a Success Exit before its items come fails the capture", async () => {
    const h = setup({
      rpc: {
        streams: { ...STREAMS, subscribeServerLifecycle: () => LIFECYCLE.slice(0, 2) },
        endsAfterItems: (tag) => tag === "subscribeServerLifecycle",
      },
    });
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("T3 didn't send a stream's first items"));
  });

  test("a Defect from T3 fails the capture at once rather than at the deadline", async () => {
    const h = setup({ deadlineMs: 20_000, rpc: { defectFor: (tag) => tag === "subscribeAuthAccess" } });
    const started = Date.now();
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("T3 didn't send a stream's first items"));
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("lifecycle events and thread items T3 sends several to a Chunk are read up to ready and synchronized", async () => {
    const h = setup({ rpc: { chunkSize: () => 3 } });
    (await captureMachine(h.options)).commit();
    const capture = readCapture(h.stateDir, "m_1")!;
    expect(capture.parts.lifecycle).toEqual(LIFECYCLE.slice(0, 3) as never);
    expect(capture.threads).toHaveLength(10);
    for (const thread of capture.threads) expect(thread.items).toEqual(threadItems(thread.threadId).slice(0, 2) as never);
    // ready and synchronized came mid-Chunk, so no stream needed an Ack.
    expect(h.t3.rpcControl.filter((c) => c.startsWith("Ack "))).toEqual([]);
  });

  test("the capture asks T3 for secret references, and keeps T3's config with its sensitive values empty", async () => {
    const reference = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    // T3 v0.1.10 empties every sensitive value, and sends a reference as is only to a client that
    // says it reads references (serverSettings.ts redactServerSettingsForClient).
    const config = (query: URLSearchParams) => ({
      version: 1,
      type: "snapshot",
      config: {
        settings: {
          providerInstances: {
            codex: {
              environment: [
                query.get("clientCapabilities")?.split(",").includes("settingsSecretReferences")
                  ? { name: "OPENAI_API_KEY", sensitive: true, value: reference }
                  : { name: "OPENAI_API_KEY", sensitive: true, value: "__redacted__" },
                { name: "ANTHROPIC_API_KEY", sensitive: true, value: "", valueRedacted: true },
              ],
            },
          },
        },
      },
    });
    const h = setup({ rpc: { streams: { ...STREAMS, subscribeServerConfig: (_payload, query) => [config(query)] } } });
    (await captureMachine(h.options)).commit();
    const captured = readCapture(h.stateDir, "m_1")!.parts.config as unknown as ReturnType<typeof config>;
    expect(captured.config.settings.providerInstances.codex.environment).toEqual([
      { name: "OPENAI_API_KEY", sensitive: true, value: reference },
      { name: "ANTHROPIC_API_KEY", sensitive: true, value: "", valueRedacted: true },
    ]);
  });

  test("new connect tokens that can't be had fail the capture with a fixed reason", async () => {
    const h = setup({ connectToken: "stale-connect-token", refreshFails: true });
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("new connect tokens for the capture couldn't be had"));
    expect(h.logs.join("\n")).not.toContain(PRIVATE_TEXT);
  });

  test("a socket ticket that isn't JSON fails the capture with a fixed reason", async () => {
    const h = setup({ ticketText: `{ ${PRIVATE_TEXT}` });
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("T3 sent a socket ticket that isn't JSON"));
    expect(h.logs.join("\n")).not.toContain(PRIVATE_TEXT);
  });

  test("a shell that isn't JSON fails the capture with a fixed reason", async () => {
    const h = setup({ shellText: `{ ${PRIVATE_TEXT}` });
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("T3 sent the shell that isn't JSON"));
    expect(h.logs.join("\n")).not.toContain(PRIVATE_TEXT);
  });

  test("an aborted capture saves nothing, leaves no .tmp folder and closes its socket", async () => {
    const h = setup({ rpc: { delayMs: (tag) => (tag === "orchestration.subscribeThread" ? 60_000 : 0) } });
    const abort = new AbortController();
    const run = captureMachine({ ...h.options, signal: abort.signal });
    const socket = await h.t3.nextSocket();
    while (!h.t3.rpcRequests.some((r) => r.tag === "orchestration.subscribeThread")) await Bun.sleep(5);
    abort.abort();
    await expect(run).rejects.toBeInstanceOf(CaptureAbortedError);
    await socket.closed;
    const left = existsSync(join(h.stateDir, "captures")) ? readdirSync(join(h.stateDir, "captures")) : [];
    expect(left).toEqual([]);
  });

  test("a capture aborted before it starts makes no call", async () => {
    const h = setup();
    const abort = new AbortController();
    abort.abort();
    await expect(captureMachine({ ...h.options, signal: abort.signal })).rejects.toBeInstanceOf(CaptureAbortedError);
    expect(h.t3.requests).toEqual([]);
  });

  test("a Modal 401 gets new connect tokens once, and the capture goes on with them", async () => {
    const h = setup({ connectToken: "stale-connect-token" });
    (await captureMachine(h.options)).commit();
    expect(h.refreshes()).toBe(1);
    expect(readCapture(h.stateDir, "m_1")!.threads).toHaveLength(10);
  });

  test("a second Modal 401 after new connect tokens fails the capture", async () => {
    const h = setup({ connectToken: "stale-connect-token", refreshedToken: "still-stale-token" });
    await expect(captureMachine(h.options)).rejects.toThrow(new CaptureFailedError("Modal refused the capture again after new connect tokens"));
    expect(h.refreshes()).toBe(1);
  });

  test("T3 refusing the upstream token fails the capture without new connect tokens", async () => {
    const h = setup();
    const options = { ...h.options, upstream: { ...h.options.upstream, upstreamToken: "wrong-upstream-token" } };
    await expect(captureMachine(options)).rejects.toBeInstanceOf(CaptureFailedError);
    // Calls still answering after the failure must not ask for new connect tokens either.
    await Bun.sleep(100);
    expect(h.refreshes()).toBe(0);
  });

  test("capture logs name the machine and the sizes, and hold no project or thread text, id or token", async () => {
    const h = setup();
    await captureMachine(h.options);
    const failed = setup({ deadlineMs: 300, rpc: { delayMs: (tag) => (tag === "subscribeServerLifecycle" ? 60_000 : 0) } });
    await captureMachine(failed.options).catch(() => {});
    const logs = [...h.logs, ...failed.logs];
    expect(h.logs.some((line) => line.includes("box") && /\d+ bytes/.test(line) && line.includes("10 threads"))).toBe(true);
    expect(failed.logs.some((line) => line.includes("box"))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(PRIVATE_TEXT);
      expect(line).not.toContain("thread-1");
      expect(line).not.toContain("project-1");
      expect(line).not.toContain(CONNECT_TOKEN);
      expect(line).not.toContain(UPSTREAM_TOKEN);
      expect(line).not.toContain("upstream-ticket");
    }
  });

  test("a thread whose update time T3 wrote unreadably comes after the others", async () => {
    const threads = [{ ...shellThread(1), updatedAt: "not a time" }, shellThread(2), shellThread(3)];
    const h = setup({ shell: { ...SHELL, threads } });
    expect(await capturedThreadIds(h)).toEqual(["thread-3", "thread-2", "thread-1"]);
  });

  test("a shell that doesn't answer by the deadline fails the capture, and its request is cancelled", async () => {
    const h = setup({ deadlineMs: 300, shellDelayMs: 10_000 });
    await expect(captureMachine(h.options)).rejects.toThrow("the capture ran out of time");
    await Bun.sleep(50);
    expect(h.t3.cancelled).toEqual(["/api/orchestration/shell"]);
  });

  test("T3's own 401 to the shell fails the capture without new connect tokens", async () => {
    const h = setup({ shellStatus: 401, shell: T3_AUTH_INVALID });
    await expect(captureMachine(h.options)).rejects.toBeInstanceOf(CaptureFailedError);
    await Bun.sleep(50);
    expect(h.refreshes()).toBe(0);
  });

  test.each([[401], [403], [500]])("T3 refusing the socket ticket with %p fails the capture without new connect tokens", async (status) => {
    const h = setup({ ticketRefusal: status });
    await expect(captureMachine(h.options)).rejects.toThrow(`T3 answered ${status} for a socket ticket`);
    await Bun.sleep(50);
    expect(h.refreshes()).toBe(0);
    expect(h.t3.sockets).toEqual([]);
  });

  test("T3 answering an error to the shell fails the capture", async () => {
    const h = setup({ shellStatus: 500 });
    await expect(captureMachine(h.options)).rejects.toBeInstanceOf(CaptureFailedError);
    expect(h.refreshes()).toBe(0);
  });

  test("a T3 without ticket uses gets asked for a ticket at the bare path", async () => {
    const h = setup({ ticketUses: false });
    (await captureMachine(h.options)).commit();
    expect(h.t3.ticketUses).toEqual(["bare"]);
    expect(readCapture(h.stateDir, "m_1")!.threads).toHaveLength(10);
  });

  test.each([["subscribeServerConfig"], ["subscribeAuthAccess"], ["subscribeTerminalMetadata"]])(
    "a %s stream whose first item isn't a snapshot fails the capture",
    async (tag) => {
      const h = setup({ rpc: { streams: { ...STREAMS, [tag]: () => [{ version: 1, type: "settingsUpdated" }] } } });
      await expect(captureMachine(h.options)).rejects.toBeInstanceOf(CaptureFailedError);
    },
  );

  test("messages T3 batches in a JSON array are read", async () => {
    const h = setup({ rpc: { batch: true } });
    (await captureMachine(h.options)).commit();
    expect(readCapture(h.stateDir, "m_1")!.parts.lifecycle).toHaveLength(3);
  });

  test("a socket that drops while threads load saves the capture at once without the threads still loading", async () => {
    const h = setup({ rpc: { delayMs: (tag, payload) => (tag === "orchestration.subscribeThread" && payload.threadId !== "thread-11" ? 60_000 : 0) } });
    const run = captureMachine(h.options);
    const socket = await h.t3.nextSocket();
    while (h.t3.rpcRequests.filter((r) => r.tag === "orchestration.subscribeThread").length < 5) await Bun.sleep(5);
    const started = Date.now();
    socket.close(1011, "gone");
    (await run).commit();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(readCapture(h.stateDir, "m_1")!.threads.map((t) => t.threadId)).toEqual(["thread-11"]);
  });
});
