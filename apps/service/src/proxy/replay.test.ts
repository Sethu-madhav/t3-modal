/**
 * The capture's answers to T3 Code's calls while its machine sleeps (implementation.md §10.4). The
 * expected answers come from T3 v0.1.10's own resume rules in `apps/server/src/ws.ts`.
 */
import { describe, expect, test } from "bun:test";
import type { Capture, CapturedThread, CaptureParts } from "./capture-store.ts";
import { answerFromCapture } from "./replay.ts";

/** The shell's head sequence in the sample capture. */
const HEAD = 140;
/** The captured thread's snapshot sequence. */
const THREAD_SEQ = 120;

/** The flags T3 Code v0.1.10's desktop app sends on every thread open (`state/threads.ts`). */
const DESKTOP_THREAD_FLAGS = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
};

const SNAPSHOT_ITEM = { kind: "snapshot", snapshotSequence: THREAD_SEQ, projection: { marker: "thread-a" }, idTable: [] };
const SHELL = { schemaVersion: 1, snapshotSequence: HEAD, projects: [{ id: "p" }], threads: [{ id: "thread-a" }], archivedThreads: [] };

function sampleCapture(): Capture {
  return {
    machineId: "m_1",
    sequence: 7,
    capturedAt: 1_700_000_000_000,
    parts: {
      descriptor: { environmentId: "env_1", label: "t3-own-label" },
      config: { version: 1, type: "snapshot", config: { marker: "config" } },
      shell: { ...SHELL, projectIdentities: "ids" },
      lifecycle: [{ version: 1, sequence: 1, type: "welcome" }, { version: 1, sequence: 2, type: "ready" }],
      authAccess: { version: 1, revision: 3, type: "snapshot", payload: { marker: "auth" } },
      terminalMetadata: { type: "snapshot", terminals: [] },
    } as unknown as CaptureParts,
    threads: [{ threadId: "thread-a", items: [SNAPSHOT_ITEM, { kind: "synchronized" }] }] as unknown as CapturedThread[],
  };
}

const capture = sampleCapture();
const answer = (tag: string, payload: Record<string, unknown> = {}) => answerFromCapture(capture, tag, payload);

describe("answering from the capture", () => {
  test.each([
    ["subscribeServerConfig", [capture.parts.config]],
    ["subscribeServerLifecycle", capture.parts.lifecycle],
    ["subscribeAuthAccess", [capture.parts.authAccess]],
    ["subscribeTerminalMetadata", [capture.parts.terminalMetadata]],
  ])("%s answers its captured items and stays open", (tag, items) => {
    expect(answer(tag)).toEqual({ kind: "stream", items, end: false });
  });

  test("server.probe answers success with an empty object", () => {
    expect(answer("server.probe")).toEqual({ kind: "exit", value: {} });
  });

  test.each([["subscribeVcsStatus"], ["orchestration.subscribeCommandOutput"], ["subscribeDiscoveredLocalServers"]])(
    "%s, which the capture doesn't hold, stays open with no items",
    (tag) => {
      expect(answer(tag, { cwd: "/w" })).toEqual({ kind: "stream", items: [], end: false });
    },
  );

  test("a thread subscribe with no cursor answers the captured thread", () => {
    expect(answer("orchestration.subscribeThread", { threadId: "thread-a", ...DESKTOP_THREAD_FLAGS })).toEqual({
      kind: "stream",
      items: [SNAPSHOT_ITEM, { kind: "synchronized" }],
      end: false,
    });
  });

  test("a thread subscribe at the captured sequence answers only synchronized, since it missed nothing", () => {
    expect(answer("orchestration.subscribeThread", { threadId: "thread-a", afterSequence: THREAD_SEQ, ...DESKTOP_THREAD_FLAGS })).toEqual({
      kind: "stream",
      items: [{ kind: "synchronized" }],
      end: false,
    });
  });

  test.each([[THREAD_SEQ - 1], [THREAD_SEQ + 1], [0]])("a thread subscribe after %p answers the captured thread", (afterSequence) => {
    expect(answer("orchestration.subscribeThread", { threadId: "thread-a", afterSequence, ...DESKTOP_THREAD_FLAGS })).toEqual({
      kind: "stream",
      items: [SNAPSHOT_ITEM, { kind: "synchronized" }],
      end: false,
    });
  });

  test("a thread subscribe without requestCompletionMarker gets no synchronized", () => {
    const { requestCompletionMarker: _, ...flags } = DESKTOP_THREAD_FLAGS;
    expect(answer("orchestration.subscribeThread", { threadId: "thread-a", ...flags })).toEqual({
      kind: "stream",
      items: [SNAPSHOT_ITEM],
      end: false,
    });
    expect(answer("orchestration.subscribeThread", { threadId: "thread-a", afterSequence: THREAD_SEQ, ...flags })).toEqual({
      kind: "stream",
      items: [],
      end: false,
    });
  });

  test.each([["acceptBoundedSnapshot"], ["acceptDeferredWork"], ["acceptCompactTurnItems"], ["acceptCompactIds"], ["acceptDedupedBodies"]])(
    "a thread subscribe that doesn't accept %s, which the captured items use, needs the machine",
    (flag) => {
      const flags: Record<string, unknown> = { ...DESKTOP_THREAD_FLAGS };
      delete flags[flag];
      expect(answer("orchestration.subscribeThread", { threadId: "thread-a", ...flags })).toEqual({ kind: "needsMachine" });
    },
  );

  test("a thread subscribe with flags the capture didn't use still answers from it", () => {
    expect(answer("orchestration.subscribeThread", { threadId: "thread-a", ...DESKTOP_THREAD_FLAGS, acceptFutureThing: true })).toEqual({
      kind: "stream",
      items: [SNAPSHOT_ITEM, { kind: "synchronized" }],
      end: false,
    });
  });

  test("a captured thread without a snapshot sequence answers its items to a subscribe with no cursor", () => {
    const odd = { ...capture, threads: [{ threadId: "thread-b", items: [{ kind: "event" }, { kind: "synchronized" }] }] } as unknown as Capture;
    expect(answerFromCapture(odd, "orchestration.subscribeThread", { threadId: "thread-b", ...DESKTOP_THREAD_FLAGS })).toEqual({
      kind: "stream",
      items: [{ kind: "event" }, { kind: "synchronized" }],
      end: false,
    });
  });

  test("a thread the capture doesn't hold needs the machine", () => {
    expect(answer("orchestration.subscribeThread", { threadId: "thread-z", ...DESKTOP_THREAD_FLAGS })).toEqual({ kind: "needsMachine" });
  });

  test("a shell subscribe with no cursor answers the captured shell, then synchronized", () => {
    expect(answer("orchestration.subscribeShell", { requestCompletionMarker: true })).toEqual({
      kind: "stream",
      items: [{ kind: "snapshot", snapshot: SHELL }, { kind: "synchronized" }],
      end: false,
    });
  });

  test("a shell subscribe at the head answers only synchronized", () => {
    expect(answer("orchestration.subscribeShell", { afterSequence: HEAD, httpSnapshotFallback: true, requestCompletionMarker: true })).toEqual({
      kind: "stream",
      items: [{ kind: "synchronized" }],
      end: false,
    });
  });

  test.each([[HEAD - 1], [HEAD + 1]])("a shell subscribe after %p with the HTTP fallback answers snapshot-required and ends", (afterSequence) => {
    expect(answer("orchestration.subscribeShell", { afterSequence, httpSnapshotFallback: true, requestCompletionMarker: true })).toEqual({
      kind: "stream",
      items: [{ kind: "snapshot-required" }],
      end: true,
    });
  });

  test.each([[HEAD - 1], [HEAD + 1]])("a shell subscribe after %p without the fallback answers the shell, then synchronized", (afterSequence) => {
    expect(answer("orchestration.subscribeShell", { afterSequence, requestCompletionMarker: true })).toEqual({
      kind: "stream",
      items: [{ kind: "snapshot", snapshot: SHELL }, { kind: "synchronized" }],
      end: false,
    });
  });

  test("a shell subscribe without requestCompletionMarker gets no synchronized", () => {
    expect(answer("orchestration.subscribeShell", {})).toEqual({ kind: "stream", items: [{ kind: "snapshot", snapshot: SHELL }], end: false });
    expect(answer("orchestration.subscribeShell", { afterSequence: HEAD })).toEqual({ kind: "stream", items: [], end: false });
  });

  test("thread.visit answers with the capture's head sequence", () => {
    expect(answer("orchestration.dispatchCommand", { type: "thread.visit", commandId: "c1", threadId: "thread-a" })).toEqual({
      kind: "exit",
      value: { sequence: HEAD },
    });
  });

  test.each([["message.dispatch"], ["thread.create"], ["thread.archive"], [undefined]])("the command %p needs the machine", (type) => {
    expect(answer("orchestration.dispatchCommand", { type, commandId: "c1" })).toEqual({ kind: "needsMachine" });
  });

  test.each([
    ["orchestration.launchThread"],
    ["projects.mutate"],
    ["server.updateSettings"],
    ["assets.persistChatAttachments"],
    ["terminal.open"],
    ["terminal.write"],
    ["terminal.resize"],
    ["terminal.clear"],
    ["terminal.close"],
  ])("%s needs the machine", (tag) => {
    expect(answer(tag)).toEqual({ kind: "needsMachine" });
  });

  test.each([
    ["orchestration.getTurnItem"],
    ["orchestration.getThreadTitles"],
    ["orchestration.searchThreadStream"],
    ["pullRequests.list"],
    ["pullRequests.detail"],
    ["vcs.listRefs"],
    ["server.getSettings"],
    ["terminal.attach"],
    ["some.methodNewInALaterT3"],
  ])("%s is refused without needing the machine", (tag) => {
    expect(answer(tag)).toEqual({ kind: "refused" });
  });
});
