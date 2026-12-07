/**
 * What the capture answers to each of T3 Code's RPC calls while its machine sleeps (implementation.md
 * §10.4). The resume rules follow T3 v0.1.10's own in `apps/server/src/ws.ts`, so T3 Code can't tell
 * the capture from a machine with nothing new. A call the capture can't answer either needs the machine,
 * which part B of #30 wakes, or is refused. Only the writes below and reads of what T3 Code opens need
 * the machine, so a method that is new in a later T3 is refused and never wakes one.
 */
import { THREAD_FLAGS, type Capture } from "./capture-store.ts";

/** The capture's answer to one RPC request. */
export type ReplayAnswer =
  /** A stream's items, sent in order. It then ends when `end` says so, or stays open with nothing more. */
  | { kind: "stream"; items: unknown[]; end: boolean }
  /** A request's success value. */
  | { kind: "exit"; value: unknown }
  /** Only the machine can answer, and the call is worth a wake. Part B of #30 wakes it here. */
  | { kind: "needsMachine" }
  /** Only the machine can answer, and the call never wakes it (decisions 2 and 4 on #30). */
  | { kind: "refused" };

/** The connect streams a capture holds whole, by method. */
const CAPTURED_STREAMS: Record<string, (capture: Capture) => unknown[]> = {
  subscribeServerConfig: (c) => [c.parts.config],
  subscribeServerLifecycle: (c) => c.parts.lifecycle,
  subscribeAuthAccess: (c) => [c.parts.authAccess],
  subscribeTerminalMetadata: (c) => [c.parts.terminalMetadata],
};

/**
 * The calls that need the machine besides commands and threads (decision 7 on #30), from T3 v0.1.10's
 * `WS_METHODS` and `ORCHESTRATION_V2_WS_METHODS`: the writes T3 Code makes, and opening a terminal.
 */
const NEEDS_MACHINE = new Set([
  "orchestration.launchThread",
  "projects.mutate",
  "server.updateSettings",
  "assets.persistChatAttachments",
  "terminal.open",
  "terminal.write",
  "terminal.resize",
  "terminal.clear",
  "terminal.close",
]);

/** The encodings the captured thread items may use. A subscribe must accept each, or T3 Code can't read them. */
const CAPTURED_THREAD_ENCODINGS = Object.keys(THREAD_FLAGS).filter((flag) => flag.startsWith("accept"));

/** A stream method by T3's naming, such as `subscribeVcsStatus` or `orchestration.subscribeCommandOutput`. */
const SUBSCRIPTION = /(^|\.)subscribe/;

const SYNCHRONIZED = { kind: "synchronized" } as const;

const stream = (items: unknown[], end = false): ReplayAnswer => ({ kind: "stream", items, end });

/** The capture's answer to the request `tag` with `payload`. */
export function answerFromCapture(capture: Capture, tag: string, payload: Record<string, unknown>): ReplayAnswer {
  const captured = CAPTURED_STREAMS[tag];
  if (captured !== undefined) return stream(captured(capture));
  switch (tag) {
    case "server.probe":
      return { kind: "exit", value: {} };
    case "orchestration.subscribeShell":
      return shellAnswer(capture, payload);
    case "orchestration.subscribeThread":
      return threadAnswer(capture, payload);
    case "orchestration.dispatchCommand":
      // Opening a thread only records the visit. The capture answers it, and nothing is kept.
      return payload.type === "thread.visit" ? { kind: "exit", value: { sequence: headSequence(capture) } } : { kind: "needsMachine" };
  }
  // Side streams such as git status stay open with nothing, and never need the machine.
  if (SUBSCRIPTION.test(tag)) return stream([]);
  return NEEDS_MACHINE.has(tag) ? { kind: "needsMachine" } : { kind: "refused" };
}

/** Whether a method is a stream, which T3 Code subscribes to again after a reconnect. */
export function isSubscription(tag: string): boolean {
  return SUBSCRIPTION.test(tag);
}

/** The application sequence the machine slept at: the captured shell's. */
export function headSequence(capture: Capture): number {
  return capture.parts.shell.snapshotSequence;
}

/** The captured shell as the socket's snapshot item. `projectIdentities` belongs to the HTTP answer only. */
function shellSnapshotItem(capture: Capture): unknown {
  const { projectIdentities: _, ...snapshot } = capture.parts.shell;
  return { kind: "snapshot", snapshot };
}

/**
 * T3's `subscribeShell`: a cursor at the head missed nothing. Any other cursor can't resume from the
 * capture, which holds no events, so it gets `snapshot-required` when the client can load the shell
 * over HTTP, and the snapshot otherwise.
 */
function shellAnswer(capture: Capture, payload: Record<string, unknown>): ReplayAnswer {
  const marker = payload.requestCompletionMarker === true ? [SYNCHRONIZED] : [];
  const after = payload.afterSequence;
  if (after === undefined) return stream([shellSnapshotItem(capture), ...marker]);
  if (after === headSequence(capture)) return stream(marker);
  if (payload.httpSnapshotFallback === true) return stream([{ kind: "snapshot-required" }], true);
  return stream([shellSnapshotItem(capture), ...marker]);
}

/**
 * T3's `subscribeThread`: a cursor at the thread's snapshot sequence missed nothing. Any other cursor
 * gets the captured snapshot, which T3 also sends when a replay can't serve it.
 */
function threadAnswer(capture: Capture, payload: Record<string, unknown>): ReplayAnswer {
  const thread = capture.threads.find((t) => t.threadId === payload.threadId);
  if (thread === undefined || CAPTURED_THREAD_ENCODINGS.some((flag) => payload[flag] !== true)) return { kind: "needsMachine" };
  const marker = payload.requestCompletionMarker === true ? [SYNCHRONIZED] : [];
  const items = (thread.items as unknown[]).filter((item) => (item as { kind?: unknown }).kind !== "synchronized");
  // T3 sends the snapshot first.
  const snapshotSequence = (items[0] as { snapshotSequence?: unknown } | undefined)?.snapshotSequence;
  if (payload.afterSequence !== undefined && payload.afterSequence === snapshotSequence) return stream(marker);
  return stream([...items, ...marker]);
}
