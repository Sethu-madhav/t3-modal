import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureFreshness,
  readCapture,
  readCaptureSequence,
  removeCapture,
  writePendingCapture,
  type Capture,
  type CapturedThread,
  type CaptureParts,
  type FreshnessMachine,
} from "./capture-store.ts";

/** A machine the controller reports stopped after an acked sleep at sequence 7. */
const SLEPT: FreshnessMachine = { power: "stopped", lastSleep: { sequence: 7, acked: true }, lastSleepOpId: "op_sleep" };

describe("capture freshness", () => {
  test("a capture is fresh when the machine is stopped after an acked sleep at the capture's sequence", () => {
    expect(captureFreshness({ sequence: 7 }, SLEPT)).toBe("fresh");
  });

  test.each<[string, FreshnessMachine]>([
    ["the machine is running", { ...SLEPT, power: "running" }],
    ["the machine is stopping", { ...SLEPT, power: "stopping" }],
    ["the machine is starting", { ...SLEPT, power: "starting" }],
    ["the last sleep has another sequence", { ...SLEPT, lastSleep: { sequence: 8, acked: true } }],
    ["the last sleep wasn't acked", { ...SLEPT, lastSleep: { sequence: 7, acked: false } }],
    ["no sleep was recorded", { ...SLEPT, lastSleep: null }],
    ["the controller didn't report the last sleep", { power: "stopped", lastSleepOpId: "op_sleep" }],
    ["the sandbox ended without a sleep, which clears lastSleepOpId", { ...SLEPT, lastSleepOpId: null }],
    ["the controller didn't report lastSleepOpId", { power: "stopped", lastSleep: { sequence: 7, acked: true } }],
  ])("a capture is stale when %s", (_why, machine) => {
    expect(captureFreshness({ sequence: 7 }, machine)).toBe("stale");
  });

  test("a capture is stale when the controller's state is unknown", () => {
    expect(captureFreshness({ sequence: 7 }, null)).toBe("stale");
  });

  test("no capture is none, whatever the controller says", () => {
    expect(captureFreshness(null, SLEPT)).toBe("none");
    expect(captureFreshness(null, null)).toBe("none");
  });
});

function tempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3modal-capture-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** A capture whose parts are small stand-ins. The store keeps whatever T3 sent, so their shapes don't matter here. */
function sampleCapture(sequence: number, threadIds: string[] = ["thread-a", "thread-b"]): Capture {
  return {
    machineId: "m_1",
    sequence,
    capturedAt: 1_700_000_000_000 + sequence,
    parts: {
      descriptor: { environmentId: "env_1", label: "box" },
      config: { version: 1, type: "snapshot", config: { marker: `config-${sequence}` } },
      shell: { schemaVersion: 1, snapshotSequence: 40 + sequence, threads: [], archivedThreads: [], projects: [] },
      lifecycle: [{ version: 1, sequence: 1, type: "welcome" }, { version: 1, sequence: 2, type: "ready" }],
      authAccess: { version: 1, revision: 3, type: "snapshot", payload: { marker: "auth" } },
      terminalMetadata: { type: "snapshot", terminals: [] },
    } as unknown as CaptureParts,
    threads: threadIds.map((threadId) => ({
      threadId,
      items: [{ kind: "snapshot", snapshotSequence: 9, projection: { marker: threadId } }, { kind: "synchronized" }],
    })) as unknown as CapturedThread[],
  };
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("capture store", () => {
  test("a committed capture reads back with its sequence, its 6 parts and its threads", () => {
    const dir = tempStateDir();
    const capture = sampleCapture(7);
    writePendingCapture(dir, capture).commit();
    expect(readCapture(dir, "m_1")).toEqual(capture);
  });

  test("a machine without a capture reads as null", () => {
    expect(readCapture(tempStateDir(), "m_1")).toBeNull();
  });

  test("a pending capture isn't read until it is committed", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7));
    expect(readCapture(dir, "m_1")).toBeNull();
  });

  test.each<[string, (folder: string) => void]>([
    ["capture.json isn't JSON", (folder) => writeFileSync(join(folder, "capture.json"), "{ not json")],
    ["capture.json is missing", (folder) => rmSync(join(folder, "capture.json"))],
    ["capture.json has another version", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, version: 2 }))],
    ["capture.json names another machine", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, machineId: "m_2" }))],
    ["the sequence isn't a positive integer", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, sequence: "7" }))],
    ["the sequence is 0", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, sequence: 0 }))],
    ["capturedAt isn't a number", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, capturedAt: "now" }))],
    ["the thread list isn't a list", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, threadIds: "thread-a" }))],
    ["a thread's items aren't a list", (folder) => editJson(join(folder, "threads", "thread-a.json"), (doc) => ({ ...doc, items: {} }))],
    ["a part is missing", (folder) => editJson(join(folder, "capture.json"), (doc) => ({ ...doc, parts: { ...(doc.parts as object), shell: undefined } }))],
    ["a thread's file is missing", (folder) => rmSync(join(folder, "threads", "thread-a.json"))],
    ["a thread's file isn't JSON", (folder) => writeFileSync(join(folder, "threads", "thread-a.json"), "[")],
    ["a thread's file holds another thread", (folder) => editJson(join(folder, "threads", "thread-a.json"), (doc) => ({ ...doc, threadId: "thread-z" }))],
  ])("a capture reads as null when %s", (_why, corrupt) => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    corrupt(join(dir, "captures", "m_1"));
    expect(readCapture(dir, "m_1")).toBeNull();
  });

  test("a commit replaces the old capture whole, so no thread of the old one stays", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7, ["thread-a", "thread-old"])).commit();
    writePendingCapture(dir, sampleCapture(8, ["thread-a"])).commit();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8, ["thread-a"]));
    expect(readdirSync(join(dir, "captures", "m_1", "threads"))).toEqual(["thread-a.json"]);
    expect(readdirSync(join(dir, "captures")).sort()).toEqual(["m_1"]);
  });

  test("a discarded capture leaves the old one as it was and no .tmp folder", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    writePendingCapture(dir, sampleCapture(8)).discard();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(7));
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_1"]);
  });

  test("folders are 0700 and files 0600", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    const folder = join(dir, "captures", "m_1");
    expect(mode(join(dir, "captures"))).toBe(0o700);
    expect(mode(folder)).toBe(0o700);
    expect(mode(join(folder, "threads"))).toBe(0o700);
    expect(mode(join(folder, "capture.json"))).toBe(0o600);
    expect(mode(join(folder, "threads", "thread-a.json"))).toBe(0o600);
  });

  test("a leftover .tmp folder of any sequence is deleted when the next capture is written", () => {
    const dir = tempStateDir();
    for (const name of ["m_1.5.tmp", "m_1.7.tmp"]) {
      mkdirSync(join(dir, "captures", name, "threads"), { recursive: true });
      writeFileSync(join(dir, "captures", name, "threads", "thread-gone.json"), "{}");
    }
    writePendingCapture(dir, { ...sampleCapture(3), machineId: "m_2" });
    writePendingCapture(dir, sampleCapture(7, ["thread-a"])).commit();
    expect(readdirSync(join(dir, "captures")).sort()).toEqual(["m_1", "m_2.3.tmp"]);
    expect(readdirSync(join(dir, "captures", "m_1", "threads"))).toEqual(["thread-a.json"]);
  });

  test("a pending capture is written to a folder named after its sequence", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7));
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_1.7.tmp"]);
  });

  test("an older capture's discard after a newer capture was written leaves the newer one whole", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(6)).commit();
    const older = writePendingCapture(dir, sampleCapture(7));
    const newer = writePendingCapture(dir, sampleCapture(8));
    older.discard();
    newer.commit();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8));
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_1"]);
  });

  test("an older capture's commit after a newer capture was written fails and keeps the capture on disk", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(6)).commit();
    const older = writePendingCapture(dir, sampleCapture(7));
    const newer = writePendingCapture(dir, sampleCapture(8));
    expect(() => older.commit()).toThrow("the capture's folder is gone");
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(6));
    newer.commit();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8));
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_1"]);
  });

  test("a capture left in .old by a crash between the 2 renames still reads", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    renameSync(join(dir, "captures", "m_1"), join(dir, "captures", "m_1.old"));
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(7));
  });

  test("a capture in .old still reads while the next one is pending, and the commit replaces it", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    renameSync(join(dir, "captures", "m_1"), join(dir, "captures", "m_1.old"));
    const pending = writePendingCapture(dir, sampleCapture(8));
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(7));
    pending.commit();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8));
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_1"]);
  });

  test("a leftover .old folder is never read while the capture folder exists", () => {
    const dir = tempStateDir();
    const other = tempStateDir();
    writePendingCapture(other, sampleCapture(7)).commit();
    writePendingCapture(dir, sampleCapture(8)).commit();
    cpSync(join(other, "captures", "m_1"), join(dir, "captures", "m_1.old"), { recursive: true });
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8));
    writeFileSync(join(dir, "captures", "m_1", "capture.json"), "{ not json");
    expect(readCapture(dir, "m_1")).toBeNull();
  });

  test("another machine whose id starts with this one's keeps its pending capture", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, { ...sampleCapture(3), machineId: "m_10" });
    writePendingCapture(dir, sampleCapture(7)).commit();
    removeCapture(dir, "m_1");
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_10.3.tmp"]);
  });

  test("a thread id that looks like a path stays inside the threads folder and reads back", () => {
    const dir = tempStateDir();
    const capture = sampleCapture(7, ["../escape", ".", "a/b"]);
    writePendingCapture(dir, capture).commit();
    expect(readCapture(dir, "m_1")).toEqual(capture);
    expect(readdirSync(join(dir, "captures", "m_1", "threads")).length).toBe(3);
    expect(readdirSync(join(dir, "captures")).sort()).toEqual(["m_1"]);
  });

  test("removing a capture removes its folder and any .tmp folder, and other machines' captures stay", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    writePendingCapture(dir, { ...sampleCapture(3), machineId: "m_2" }).commit();
    writePendingCapture(dir, sampleCapture(8));
    removeCapture(dir, "m_1");
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_2"]);
    expect(readCapture(dir, "m_2")).toEqual({ ...sampleCapture(3), machineId: "m_2" });
  });

  test("removing a capture that doesn't exist does nothing", () => {
    expect(() => removeCapture(tempStateDir(), "m_1")).not.toThrow();
  });

  test("a leftover .old folder from a crash doesn't stop the next commit, and is deleted", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    mkdirSync(join(dir, "captures", "m_1.old", "threads"), { recursive: true });
    writeFileSync(join(dir, "captures", "m_1.old", "capture.json"), "{}");
    writePendingCapture(dir, sampleCapture(8)).commit();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8));
    expect(readdirSync(join(dir, "captures"))).toEqual(["m_1"]);
  });

  test("a leftover .old folder beside a capture is deleted when the next capture is written", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    mkdirSync(join(dir, "captures", "m_1.old"));
    writePendingCapture(dir, sampleCapture(8));
    expect(readdirSync(join(dir, "captures")).sort()).toEqual(["m_1", "m_1.8.tmp"]);
  });

  test("a pending capture settles once, so a commit after a discard keeps the old capture", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    const pending = writePendingCapture(dir, sampleCapture(8));
    pending.discard();
    expect(() => pending.commit()).not.toThrow();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(7));
  });

  test("a settled pending capture never touches a newer one being written", () => {
    const dir = tempStateDir();
    const first = writePendingCapture(dir, sampleCapture(7));
    first.commit();
    const second = writePendingCapture(dir, sampleCapture(8));
    first.discard();
    second.commit();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(8));
  });

  test("a commit after a commit changes nothing", () => {
    const dir = tempStateDir();
    const pending = writePendingCapture(dir, sampleCapture(7));
    pending.commit();
    expect(() => pending.commit()).not.toThrow();
    pending.discard();
    expect(readCapture(dir, "m_1")).toEqual(sampleCapture(7));
  });

  test("removing a capture also removes a leftover .old folder", () => {
    const dir = tempStateDir();
    mkdirSync(join(dir, "captures", "m_1.old"), { recursive: true });
    removeCapture(dir, "m_1");
    expect(readdirSync(join(dir, "captures"))).toEqual([]);
  });

  test("a machine id that isn't a plain id names no folder", () => {
    const dir = tempStateDir();
    expect(() => writePendingCapture(dir, { ...sampleCapture(7), machineId: "../m_1" })).toThrow();
    expect(() => readCapture(dir, "../m_1")).toThrow();
    expect(() => removeCapture(dir, "a/b")).toThrow();
    expect(existsSync(join(dir, "captures"))).toBe(false);
  });
});

describe("capture sequence", () => {
  test("a committed capture's sequence reads from capture.json alone, without its thread files", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    rmSync(join(dir, "captures", "m_1", "threads"), { recursive: true });
    expect(readCaptureSequence(dir, "m_1")).toBe(7);
  });

  test("a machine without a capture, or with only a pending one, has no sequence", () => {
    const dir = tempStateDir();
    expect(readCaptureSequence(dir, "m_1")).toBeNull();
    writePendingCapture(dir, sampleCapture(7));
    expect(readCaptureSequence(dir, "m_1")).toBeNull();
  });

  test("a capture left in .old by a crash has its sequence read from there", () => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    renameSync(join(dir, "captures", "m_1"), join(dir, "captures", "m_1.old"));
    expect(readCaptureSequence(dir, "m_1")).toBe(7);
  });

  test.each<[string, (doc: Record<string, unknown>) => unknown]>([
    ["isn't JSON", () => undefined],
    ["is null", () => null],
    ["has another version", (doc) => ({ ...doc, version: 2 })],
    ["names another machine", (doc) => ({ ...doc, machineId: "m_2" })],
    ["has a sequence that isn't an integer", (doc) => ({ ...doc, sequence: "7" })],
    ["has sequence 0", (doc) => ({ ...doc, sequence: 0 })],
  ])("a capture.json that %s has no sequence", (_why, edit) => {
    const dir = tempStateDir();
    writePendingCapture(dir, sampleCapture(7)).commit();
    const path = join(dir, "captures", "m_1", "capture.json");
    const edited = edit(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    writeFileSync(path, edited === undefined ? "{ not json" : JSON.stringify(edited));
    expect(readCaptureSequence(dir, "m_1")).toBeNull();
  });

  test("a machine id that isn't a plain id names no folder", () => {
    expect(() => readCaptureSequence(tempStateDir(), "../m_1")).toThrow();
  });
});

function editJson(path: string, edit: (doc: Record<string, unknown>) => unknown): void {
  writeFileSync(path, JSON.stringify(edit(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)));
}
