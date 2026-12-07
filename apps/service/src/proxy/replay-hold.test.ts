/**
 * A replay socket that holds the calls only the machine can answer, wakes the machine for them, and
 * sends them on to the woken T3 (decisions 6 to 8 on #30, implementation.md §10.4). The wake and the
 * upstream socket are stubs, so each test controls when the machine is up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Capture, CapturedThread, CaptureParts } from "./capture-store.ts";
import { startReplaySocket, type ReplaySocket, type UpstreamLink } from "./replay-socket.ts";
import type { WakeOutcome } from "./wake.ts";

/** How long a send and any other call may wait to go upstream, in these tests. */
const SEND_MS = 50;
const CALL_MS = 90;

const CAPTURE: Capture = {
  machineId: "m_1",
  sequence: 7,
  capturedAt: 1,
  parts: {
    descriptor: { environmentId: "env_1", label: "t3" },
    config: { type: "snapshot", config: { marker: "config" } },
    shell: { snapshotSequence: 40, projects: [], threads: [], archivedThreads: [] },
    lifecycle: [{ type: "ready" }],
    authAccess: { type: "snapshot" },
    terminalMetadata: { type: "snapshot", terminals: [] },
  } as unknown as CaptureParts,
  threads: [] as CapturedThread[],
};

type Frame = { _tag: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: Array<Record<string, unknown>> } };

type FakeLink = UpstreamLink & {
  sent: Array<Record<string, unknown>>;
  closed: boolean;
  /** Sends a frame from T3. */
  answer(frame: unknown): void;
  /** T3's socket drops. */
  drop(): void;
};

function fakeLink(): FakeLink {
  let onFrame: (frame: string) => void = () => {};
  let onClose: () => void = () => {};
  const link: FakeLink = {
    sent: [],
    closed: false,
    send(frame) {
      link.sent.push(JSON.parse(frame) as Record<string, unknown>);
    },
    onFrame(listener) {
      onFrame = listener;
    },
    onClose(listener) {
      onClose = listener;
    },
    // A real socket reports its close even when the proxy closed it.
    close() {
      link.closed = true;
      onClose();
    },
    answer(frame) {
      onFrame(JSON.stringify(frame));
    },
    drop() {
      onClose();
    },
  };
  return link;
}

const sockets: ReplaySocket[] = [];
afterEach(() => {
  while (sockets.length > 0) sockets.pop()!.close();
});

function setup(opts: { openDelayMs?: number; openFails?: boolean } = {}) {
  const frames: Frame[] = [];
  const wakeCalls: string[] = [];
  let settle: ((outcome: WakeOutcome) => void) | null = null;
  let switched = 0;
  let opens = 0;
  const link = fakeLink();
  const socket = startReplaySocket({
    capture: CAPTURE,
    machineName: "box",
    send: (frame) => frames.push(JSON.parse(frame) as Frame),
    hold: {
      wakeFor(call) {
        wakeCalls.push(call);
        return new Promise<WakeOutcome>((resolve) => {
          settle = resolve;
        });
      },
      async openUpstream() {
        opens += 1;
        if (opts.openDelayMs !== undefined) await Bun.sleep(opts.openDelayMs);
        if (opts.openFails) throw new Error("no ticket");
        return link;
      },
      switchToLive() {
        switched += 1;
      },
      sendDeadlineMs: SEND_MS,
      callDeadlineMs: CALL_MS,
    },
  });
  sockets.push(socket);
  let nextId = 0;
  const request = (tag: string, payload: Record<string, unknown> = {}): string => {
    nextId += 1;
    const id = String(nextId);
    socket.receive(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return id;
  };
  const send = (text: string): string =>
    request("orchestration.dispatchCommand", { type: "message.dispatch", commandId: `cmd-${nextId + 1}`, text });
  return {
    socket,
    frames,
    link,
    wakeCalls,
    request,
    send,
    /** Ends the wake with this outcome. */
    woke: async (outcome: WakeOutcome = { ok: true }) => {
      settle!(outcome);
      await Bun.sleep(1);
    },
    switched: () => switched,
    opens: () => opens,
    exitOf: (id: string) => frames.find((f) => f._tag === "Exit" && f.requestId === id),
  };
}

const ok = { ok: true } as const;

describe("holding a call until the machine wakes", () => {
  test("a call only the machine can answer gets no frames and starts a wake named for it", async () => {
    const h = setup();
    const id = h.send("hello");
    await Bun.sleep(10);

    expect(h.frames).toEqual([]);
    expect(h.wakeCalls).toEqual(["orchestration.dispatchCommand message.dispatch"]);
    expect(h.socket.holding).toBe(true);
    expect(h.exitOf(id)).toBeUndefined();
  });

  test("captured reads still answer while a call is held", () => {
    const h = setup();
    h.request("projects.mutate");
    const probe = h.request("server.probe");

    expect(h.exitOf(probe)?.exit).toEqual({ _tag: "Success", value: {} });
  });

  test("a second held call joins the socket's wake", () => {
    const h = setup();
    h.request("projects.mutate");
    h.request("server.updateSettings");

    expect(h.wakeCalls).toEqual(["projects.mutate"]);
  });

  test("held calls go upstream in order with T3 Code's own request ids, each after the previous one's Exit", async () => {
    const h = setup();
    const first = h.send("one");
    const second = h.request("projects.mutate", { marker: 2 });
    await h.woke(ok);

    expect(h.link.sent.map((f) => [f._tag, f.id, f.tag])).toEqual([["Request", first, "orchestration.dispatchCommand"]]);
    h.link.answer({ _tag: "Exit", requestId: first, exit: { _tag: "Success", value: { sequence: 41 } } });

    expect(h.link.sent.map((f) => f.id)).toEqual([first, second]);
    expect(h.link.sent[1]).toEqual({ _tag: "Request", id: second, tag: "projects.mutate", payload: { marker: 2 }, headers: [] });
  });

  test("T3's chunks and exits pass back, and T3 Code's acks go upstream", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    await h.woke(ok);
    h.link.answer([{ _tag: "Chunk", requestId: id, values: ["a"] }]);
    h.socket.receive(JSON.stringify({ _tag: "Ack", requestId: id }));
    h.link.answer({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: "done" } });

    expect(h.frames).toEqual([
      { _tag: "Chunk", requestId: id, values: ["a"] },
      { _tag: "Exit", requestId: id, exit: { _tag: "Success", value: "done" } },
    ]);
    expect(h.link.sent.at(-1)).toEqual({ _tag: "Ack", requestId: id });
  });

  test("T3's frames for other ids, pongs and defects don't reach T3 Code", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    await h.woke(ok);
    h.link.answer({ _tag: "Pong" });
    h.link.answer({ _tag: "Chunk", requestId: "999", values: ["x"] });
    h.link.answer({ _tag: "Defect", defect: "boom" });
    h.link.answer("not json at all");

    expect(h.frames).toEqual([]);
    expect(h.exitOf(id)).toBeUndefined();
  });

  test("the socket switches to the live machine after the last forwarded Exit, and closes the upstream socket", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    await h.woke(ok);
    expect(h.switched()).toBe(0);
    // The call is in flight, so the switch after the wake must still skip this socket.
    expect(h.socket.holding).toBe(true);

    h.link.answer({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: null } });

    expect(h.switched()).toBe(1);
    expect(h.link.closed).toBe(true);
    expect(h.socket.holding).toBe(false);
  });

  test("a call that arrives while forwarding runs joins the end of the queue", async () => {
    const h = setup();
    const first = h.request("projects.mutate");
    await h.woke(ok);
    const late = h.request("server.updateSettings");
    h.link.answer({ _tag: "Exit", requestId: first, exit: { _tag: "Success", value: null } });

    expect(h.link.sent.map((f) => f.id)).toEqual([first, late]);
    expect(h.switched()).toBe(0);
    expect(h.wakeCalls).toHaveLength(1);
  });

  test("only the held calls that aren't streams go upstream", async () => {
    const h = setup();
    h.request("orchestration.subscribeThread", { threadId: "not-captured" });
    const call = h.request("projects.mutate");
    await h.woke(ok);

    expect(h.link.sent.map((f) => f.id)).toEqual([call]);
  });

  test("a held stream gets no answer of its own after the switch, even past its deadline", async () => {
    const h = setup();
    const stream = h.request("orchestration.subscribeThread", { threadId: "not-captured" });
    await h.woke(ok);
    await Bun.sleep(CALL_MS + 20);

    expect(h.switched()).toBe(1);
    expect(h.exitOf(stream)).toBeUndefined();
  });

  test("a call the capture refuses never wakes the machine, even with a hold", () => {
    const h = setup();
    const id = h.request("orchestration.getTurnItem", {});

    expect(h.wakeCalls).toEqual([]);
    expect(h.exitOf(id)?.exit?.cause?.[0]).toMatchObject({ _tag: "Die", defect: { name: "MachineAsleepError" } });
  });

  test("the upstream socket's close after the socket closed it itself changes nothing more", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    await h.woke(ok);
    h.link.answer({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: null } });

    expect(h.link.closed).toBe(true);
    expect(h.switched()).toBe(1);
    expect(h.frames.filter((f) => f._tag === "Exit")).toHaveLength(1);
  });

  test("a held stream isn't forwarded, and the switch to the live machine answers it", async () => {
    const h = setup();
    h.request("orchestration.subscribeThread", { threadId: "not-captured" });
    expect(h.wakeCalls).toEqual(["orchestration.subscribeThread"]);
    await h.woke(ok);

    expect(h.opens()).toBe(0);
    expect(h.link.sent).toEqual([]);
    expect(h.switched()).toBe(1);
  });

  test("an interrupt of a held call answers Interrupt and sends nothing upstream", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    h.socket.receive(JSON.stringify({ _tag: "Interrupt", requestId: id }));

    expect(h.exitOf(id)?.exit).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] });
    await h.woke(ok);
    expect(h.link.sent).toEqual([]);
    expect(h.switched()).toBe(1);
  });

  test("an interrupt of a forwarded call goes upstream", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    await h.woke(ok);
    h.socket.receive(JSON.stringify({ _tag: "Interrupt", requestId: id }));

    expect(h.link.sent.at(-1)).toEqual({ _tag: "Interrupt", requestId: id });
  });
});

describe("a call the machine wasn't up in time for", () => {
  test("a send that hasn't gone upstream within 50 s answers wake_failed while the wake runs on", async () => {
    const h = setup();
    const id = h.send("hello");
    await Bun.sleep(SEND_MS + 20);

    const exit = h.exitOf(id)?.exit;
    expect(exit?._tag).toBe("Failure");
    expect(exit?.cause).toEqual([
      {
        _tag: "Fail",
        error: {
          _tag: "OrchestrationV2DispatchCommandError",
          commandId: "cmd-1",
          commandType: "message.dispatch",
          message: 'box didn\'t wake within 0 s. Run "t3modal status box" to see why.',
        },
      },
    ]);
    // The wake goes on, and its end switches T3 Code to the live machine.
    await h.woke(ok);
    expect(h.link.sent).toEqual([]);
    expect(h.switched()).toBe(1);
  });

  test("any other call waits 90 s, then answers wake_failed as a defect", async () => {
    const h = setup();
    const id = h.request("projects.mutate");
    await Bun.sleep(SEND_MS + 20);
    expect(h.exitOf(id)).toBeUndefined();

    await Bun.sleep(CALL_MS - SEND_MS);
    expect(h.exitOf(id)?.exit?.cause).toEqual([
      { _tag: "Die", defect: { name: "WakeFailedError", message: 'box didn\'t wake within 0 s. Run "t3modal status box" to see why.' } },
    ]);
  });

  test("a send whose wake ends at 45 s but whose upstream takes 10 s to open answers wake_failed, and nothing reaches T3", async () => {
    const h = setup({ openDelayMs: 15 });
    const id = h.send("hello");
    await Bun.sleep(SEND_MS - 10);
    await h.woke(ok);
    await Bun.sleep(30);

    expect(h.exitOf(id)?.exit?._tag).toBe("Failure");
    expect(h.link.sent).toEqual([]);
    expect(h.switched()).toBe(1);
  });

  test("a call that times out still lets the later held calls go", async () => {
    const h = setup({ openDelayMs: 15 });
    const send = h.send("hello");
    await Bun.sleep(SEND_MS - 10);
    const later = h.request("projects.mutate");
    await h.woke(ok);
    await Bun.sleep(30);

    expect(h.exitOf(send)?.exit?._tag).toBe("Failure");
    expect(h.link.sent.map((f) => f.id)).toEqual([later]);
  });
});

describe("a wake that fails", () => {
  test("a budget refusal answers every held call and stream with budget_exceeded", async () => {
    const h = setup();
    const send = h.send("hello");
    const call = h.request("projects.mutate");
    const stream = h.request("orchestration.subscribeThread", { threadId: "not-captured" });
    const message = 'box didn\'t wake. The budget is reached. Run "t3modal wake box --force" to override.';
    await h.woke({ ok: false, code: "budget_exceeded", message });

    expect(h.exitOf(send)?.exit?.cause?.[0]).toMatchObject({ _tag: "Fail", error: { message } });
    expect(h.exitOf(call)?.exit?.cause).toEqual([{ _tag: "Die", defect: { name: "BudgetExceededError", message } }]);
    expect(h.exitOf(stream)?.exit?.cause).toEqual([{ _tag: "Die", defect: { name: "BudgetExceededError", message } }]);
    expect(h.switched()).toBe(0);
    expect(h.socket.holding).toBe(false);
  });

  test("a call after a failed wake starts a new wake", async () => {
    const h = setup();
    h.request("projects.mutate");
    await h.woke({ ok: false, code: "wake_failed", message: "box failed to wake." });
    h.request("projects.mutate");

    expect(h.wakeCalls).toHaveLength(2);
  });

  test("an upstream socket that fails to open answers the held calls wake_failed and switches", async () => {
    const h = setup({ openFails: true });
    const id = h.request("projects.mutate");
    await h.woke(ok);
    await Bun.sleep(5);

    expect(h.exitOf(id)?.exit?.cause).toEqual([
      { _tag: "Die", defect: { name: "WakeFailedError", message: 'box failed to wake. Run "t3modal status box" to see why.' } },
    ]);
    expect(h.switched()).toBe(1);
  });

  test("an upstream socket that drops answers the calls still held wake_failed and switches", async () => {
    const h = setup();
    h.request("projects.mutate");
    const second = h.request("server.updateSettings");
    await h.woke(ok);
    h.link.drop();

    expect(h.exitOf(second)?.exit?._tag).toBe("Failure");
    expect(h.switched()).toBe(1);
  });

  test("an upstream socket that drops after a send went leaves the send unanswered, so T3 Code resends it with the same commandId", async () => {
    const h = setup();
    const send = h.send("hello");
    await h.woke(ok);
    expect(h.link.sent.map((f) => f.id)).toEqual([send]);
    h.link.drop();

    expect(h.exitOf(send)).toBeUndefined();
    expect(h.switched()).toBe(1);
  });
});

describe("T3 Code closing its socket", () => {
  test("a close during the hold drops its calls, and a later wake sends nothing", async () => {
    const h = setup();
    h.request("projects.mutate");
    h.socket.close();
    await h.woke(ok);
    await Bun.sleep(CALL_MS + 20);

    expect(h.opens()).toBe(0);
    expect(h.frames).toEqual([]);
    expect(h.switched()).toBe(0);
  });

  test("a close while the upstream socket opens closes it once it opens, and sends nothing", async () => {
    const h = setup({ openDelayMs: 20 });
    h.request("projects.mutate");
    await h.woke(ok);
    h.socket.close();
    await Bun.sleep(40);

    expect(h.link.closed).toBe(true);
    expect(h.link.sent).toEqual([]);
    expect(h.switched()).toBe(0);
  });

  test("a close while forwarding closes the upstream socket", async () => {
    const h = setup();
    h.request("projects.mutate");
    await h.woke(ok);
    h.socket.close();

    expect(h.link.closed).toBe(true);
  });
});

describe("a replay socket without a hold", () => {
  test("refuses a call only the machine can answer, as before #30's wake", () => {
    const frames: Frame[] = [];
    const socket = startReplaySocket({ capture: CAPTURE, machineName: "box", send: (frame) => frames.push(JSON.parse(frame) as Frame) });
    sockets.push(socket);
    socket.receive(JSON.stringify({ _tag: "Request", id: "1", tag: "projects.mutate", payload: {}, headers: [] }));

    expect(frames[0]?.exit?.cause).toEqual([{ _tag: "Die", defect: { name: "MachineAsleepError", message: 'box is asleep. Run "t3modal wake box", then try again.' } }]);
    expect(socket.holding).toBe(false);
  });
});
