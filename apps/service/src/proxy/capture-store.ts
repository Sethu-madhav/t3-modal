/**
 * The capture on disk, and whether it is fresh (implementation.md §10.4). A capture lives in
 * `<stateDir>/captures/<machineId>/`, holding `capture.json` and `threads/<threadId>.json`. A
 * capture being written lives in `<machineId>.<sequence>.tmp/`, and a commit moves the old one to
 * `<machineId>.old/` for a moment.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type {
  AuthAccessStreamSnapshotEvent,
  ExecutionEnvironmentDescriptor,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ThreadStreamItem,
  ServerConfigStreamSnapshotEvent,
  ServerLifecycleStreamEvent,
  TerminalMetadataStreamEvent,
} from "@t3tools/contracts";
import type { ControllerMachine } from "@t3modal/shared";

const CAPTURE_VERSION = 1;
const MACHINE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The flags T3 Code v0.1.10 sends on a cold, socket-only thread open, when the server pages
 * snapshots as v0.1.10 does (`packages/client-runtime/src/state/threads.ts`).
 */
export const THREAD_FLAGS = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptCompactTurnItems: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
} as const;

/** T3's answers to the 6 connect calls a capture holds besides its threads, as T3 sent them. */
export type CaptureParts = {
  /** `GET /.well-known/t3/environment`, with T3's own label. */
  descriptor: typeof ExecutionEnvironmentDescriptor.Encoded;
  /** The first `subscribeServerConfig` item, without `directEndpoints`. */
  config: typeof ServerConfigStreamSnapshotEvent.Encoded;
  /** `GET /api/orchestration/shell`, with its `snapshotSequence`. */
  shell: typeof OrchestrationV2ShellHttpSnapshot.Encoded;
  /** The `subscribeServerLifecycle` events up to and including `ready`. */
  lifecycle: Array<typeof ServerLifecycleStreamEvent.Encoded>;
  /** The first `subscribeAuthAccess` item. */
  authAccess: typeof AuthAccessStreamSnapshotEvent.Encoded;
  /** The first `subscribeTerminalMetadata` item. */
  terminalMetadata: Extract<typeof TerminalMetadataStreamEvent.Encoded, { type: "snapshot" }>;
};

/** One thread's `subscribeThread` items up to and including `synchronized`, as T3 sent them. */
export type CapturedThread = {
  threadId: string;
  items: Array<typeof OrchestrationV2ThreadStreamItem.Encoded>;
};

/** What the laptop saved of a machine's T3 environment during one drain. */
export type Capture = {
  machineId: string;
  /** The daemon's sleep sequence of the drain this capture was made in. */
  sequence: number;
  /** When the capture finished, in ms since epoch on the laptop's clock. Freshness never reads it. */
  capturedAt: number;
  parts: CaptureParts;
  /** The threads in the order they were picked, most recently updated first. */
  threads: CapturedThread[];
};

/** A capture written in full to `<machineId>.<sequence>.tmp/`, waiting for the daemon's answer to the ack. */
export type PendingCapture = {
  /** The bytes written, for the log. */
  readonly bytes: number;
  /**
   * Replaces the machine's capture with this one. Throws, and changes nothing, when a newer
   * capture's write has deleted this one's folder.
   */
  commit(): void;
  /** Deletes this capture's folder and keeps the machine's capture. Nothing else is touched. */
  discard(): void;
};

type CaptureFile = {
  version: number;
  machineId: string;
  sequence: number;
  capturedAt: number;
  parts: CaptureParts;
  threadIds: string[];
};

const PART_NAMES = ["descriptor", "config", "shell", "lifecycle", "authAccess", "terminalMetadata"] as const;

function capturesDir(stateDir: string): string {
  return join(stateDir, "captures");
}

function captureDir(stateDir: string, machineId: string, suffix = ""): string {
  if (!MACHINE_ID_RE.test(machineId)) {
    throw new Error(`machine id ${JSON.stringify(machineId)} can't name a capture folder`);
  }
  return join(capturesDir(stateDir), machineId + suffix);
}

/**
 * The machine's pending capture folders of every sequence. A machine id holds no ".", so the
 * prefix names this machine's folders only. Callers check the id with `captureDir` first.
 */
function pendingDirs(stateDir: string, machineId: string): string[] {
  let names: string[];
  try {
    names = readdirSync(capturesDir(stateDir));
  } catch {
    return [];
  }
  return names.filter((name) => name.startsWith(`${machineId}.`) && name.endsWith(".tmp")).map((name) => join(capturesDir(stateDir), name));
}

/** A thread id as a file name. Escaping `/` keeps every file inside the threads folder. */
function threadFileName(threadId: string): string {
  return `${encodeURIComponent(threadId)}.json`;
}

/** Writes and fsyncs a file only its owner can read. */
function writeOwnerOnly(path: string, text: string): number {
  const fd = openSync(path, "wx", 0o600);
  try {
    const bytes = Buffer.from(text, "utf8");
    writeSync(fd, bytes);
    fsyncSync(fd);
    return bytes.byteLength;
  } finally {
    closeSync(fd);
  }
}

/** Flushes a folder's entries, so a rename or a new file in it survives a crash. */
function fsyncDir(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes the capture to `captures/<machineId>.<sequence>.tmp/` and fsyncs every file. It first
 * deletes the machine's leftover `.tmp` folders of every sequence, and a leftover `.old` folder
 * when the capture folder exists. An `.old` folder alone is the capture after a crash, so it stays.
 * Nothing reads the new folder until `commit()`.
 */
export function writePendingCapture(stateDir: string, capture: Capture): PendingCapture {
  const tmp = captureDir(stateDir, capture.machineId, `.${capture.sequence}.tmp`);
  const final = captureDir(stateDir, capture.machineId);
  const old = captureDir(stateDir, capture.machineId, ".old");
  mkdirSync(capturesDir(stateDir), { recursive: true, mode: 0o700 });
  for (const leftover of pendingDirs(stateDir, capture.machineId)) rmSync(leftover, { recursive: true, force: true });
  if (existsSync(final)) rmSync(old, { recursive: true, force: true });
  mkdirSync(join(tmp, "threads"), { recursive: true, mode: 0o700 });
  let bytes = 0;
  for (const thread of capture.threads) {
    bytes += writeOwnerOnly(join(tmp, "threads", threadFileName(thread.threadId)), JSON.stringify(thread));
  }
  const file: CaptureFile = {
    version: CAPTURE_VERSION,
    machineId: capture.machineId,
    sequence: capture.sequence,
    capturedAt: capture.capturedAt,
    parts: capture.parts,
    threadIds: capture.threads.map((t) => t.threadId),
  };
  bytes += writeOwnerOnly(join(tmp, "capture.json"), JSON.stringify(file));
  fsyncDir(join(tmp, "threads"));
  fsyncDir(tmp);
  let settled = false;
  return {
    bytes,
    commit() {
      if (settled) return;
      settled = true;
      if (!existsSync(tmp)) throw new Error("the capture's folder is gone, since a newer capture was written");
      // A folder can't be renamed over a full one, so the old capture moves aside first. Both renames
      // run in one synchronous step, so nothing else in the service reads between them.
      rmSync(old, { recursive: true, force: true });
      if (existsSync(final)) renameSync(final, old);
      renameSync(tmp, final);
      fsyncDir(capturesDir(stateDir));
      rmSync(old, { recursive: true, force: true });
    },
    discard() {
      if (settled) return;
      settled = true;
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/**
 * The machine's committed capture folder. When it is missing, that is `.old`, which holds the
 * capture after a crash between a commit's 2 renames.
 */
function committedDir(stateDir: string, machineId: string): string {
  const final = captureDir(stateDir, machineId);
  return existsSync(final) ? final : captureDir(stateDir, machineId, ".old");
}

/** Reads `capture.json`, or null when it isn't a capture of this machine. Throws when it can't be read. */
function readCaptureFile(folder: string, machineId: string): Partial<CaptureFile> | null {
  const file = JSON.parse(readFileSync(join(folder, "capture.json"), "utf8")) as Partial<CaptureFile> | null;
  if (
    file === null ||
    typeof file !== "object" ||
    file.version !== CAPTURE_VERSION ||
    file.machineId !== machineId ||
    !Number.isSafeInteger(file.sequence) ||
    (file.sequence as number) < 1
  ) {
    return null;
  }
  return file;
}

/** The machine's committed capture, or null when it has none or it can't be read whole. */
export function readCapture(stateDir: string, machineId: string): Capture | null {
  const folder = committedDir(stateDir, machineId);
  try {
    const file = readCaptureFile(folder, machineId);
    if (
      file === null ||
      typeof file.capturedAt !== "number" ||
      typeof file.parts !== "object" ||
      file.parts === null ||
      PART_NAMES.some((name) => (file.parts as Record<string, unknown>)[name] == null)
    ) {
      return null;
    }
    const threads: CapturedThread[] = [];
    // A thread list that isn't a list of the files' ids fails below: no such file, or another thread in it.
    for (const threadId of file.threadIds as string[]) {
      const thread = JSON.parse(readFileSync(join(folder, "threads", threadFileName(threadId)), "utf8")) as Partial<CapturedThread> | null;
      if (thread === null || typeof thread !== "object" || thread.threadId !== threadId || !Array.isArray(thread.items)) {
        return null;
      }
      threads.push({ threadId, items: thread.items });
    }
    return { machineId, sequence: file.sequence as number, capturedAt: file.capturedAt, parts: file.parts, threads };
  } catch {
    return null;
  }
}

/**
 * The committed capture's sequence, from `capture.json` alone, or null when there is none. Status
 * reads only this, so it never parses a capture's threads.
 */
export function readCaptureSequence(stateDir: string, machineId: string): number | null {
  const folder = committedDir(stateDir, machineId);
  try {
    return readCaptureFile(folder, machineId)?.sequence ?? null;
  } catch {
    return null;
  }
}

/** Deletes the machine's capture and any capture still being written. */
export function removeCapture(stateDir: string, machineId: string): void {
  for (const folder of [captureDir(stateDir, machineId), captureDir(stateDir, machineId, ".old"), ...pendingDirs(stateDir, machineId)]) {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Whether the capture on disk answers for the machine as it is now. */
export type CaptureFreshness = "fresh" | "stale" | "none";

/** What freshness needs from the controller's view of the machine. */
export type FreshnessMachine = Pick<ControllerMachine, "power" | "lastSleep" | "lastSleepOpId">;

/**
 * A capture is fresh only when the controller reports the machine stopped by a committed sleep
 * (`lastSleepOpId` set) whose sequence is the capture's and which the laptop acked. No clocks are
 * compared. A takeover or a crash ends the sandbox without a sleep and clears `lastSleepOpId`.
 */
export function captureFreshness(capture: { sequence: number } | null, machine: FreshnessMachine | null): CaptureFreshness {
  if (capture === null) return "none";
  if (machine === null || machine.power !== "stopped") return "stale";
  const last = machine.lastSleep;
  if (last === undefined || last === null || last.sequence !== capture.sequence || !last.acked) return "stale";
  return machine.lastSleepOpId ? "fresh" : "stale";
}
