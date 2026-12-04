/**
 * Persistence for POST /restored (implementation.md §4.4). A memory restore moves the machine into
 * a new sandbox while keeping the kernel's boot_id, so a daemon restart on that restored sandbox
 * reloads the restored sandbox id and start time from ~/.t3modal/restored.json. A fresh boot has a
 * new boot_id and ignores the file.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Modal's sandbox ids, such as sb-a1B2c3, with room to grow. */
export const SANDBOX_ID = /^sb-[0-9A-Za-z]{1,61}$/;

export type RestoredIdentity = { sandboxId: string; startedAt: number };
export type SavedRestore = RestoredIdentity & { bootId: string };

/** Writes the restored sandbox identity atomically, so a restart never reads a half-written file. */
export function saveRestored(path: string, state: SavedRestore): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Loads the restored sandbox identity if the file exists, is valid and matches this kernel's boot_id. */
export function loadRestored(path: string, bootId: string): RestoredIdentity | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const { sandboxId, startedAt, bootId: savedBoot } = doc as { sandboxId?: unknown; startedAt?: unknown; bootId?: unknown };
  if (savedBoot !== bootId || typeof sandboxId !== "string" || !SANDBOX_ID.test(sandboxId)) return null;
  if (!Number.isSafeInteger(startedAt) || (startedAt as number) <= 0) return null;
  return { sandboxId, startedAt: startedAt as number };
}

/**
 * When this sandbox started, ms since epoch, which every rollover check reads (§9.6). A memory
 * restore's start from restored.json comes first, then T3MODAL_STARTED_AT, which the controller
 * sets when the wake's operation began, before Modal started the sandbox. Without a usable one, the
 * kernel's boot time stands in, which a daemon restart doesn't move.
 */
export function sandboxStart(input: { saved: RestoredIdentity | null; env: string | undefined; now: number; uptimeMs: number }): number {
  if (input.saved) return input.saved.startedAt;
  const env = input.env !== undefined && /^[1-9][0-9]*$/.test(input.env) ? Number(input.env) : NaN;
  if (Number.isSafeInteger(env) && env <= input.now) return env;
  return Number.isFinite(input.uptimeMs) ? input.now - input.uptimeMs : input.now;
}
