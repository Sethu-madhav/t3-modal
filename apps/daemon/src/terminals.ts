/**
 * Records the commands running in T3's terminals before each sleep, and runs them again in the
 * same T3 terminals after a fresh boot (implementation.md §4.4, mechanism 3).
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { foregroundCommand } from "./procfs.ts";
import type { T3Terminals, TerminalOps, TerminalSummary } from "./t3terminals.ts";

/** One recorded command, in the T3 terminal it ran in. */
export type RecordedCommand = { threadId: string; terminalId: string; cwd: string; argv: string[] };

/** ~/.t3modal/terminals.json. bootId is the kernel boot the commands ran in. */
export type TerminalRecord = { bootId: string; recordedAt: number; terminals: RecordedCommand[] };

export type TerminalCommandsOptions = {
  /** ~/.t3modal/terminals.json. */
  recordPath: string;
  /** ~/.t3modal/config.json, whose rerunCommands false turns the reruns off. */
  configPath: string;
  /** This kernel's boot_id. */
  bootId: string;
  /** /proc, or a fixture in tests. */
  procRoot: string;
  t3: T3Terminals;
  clock: () => number;
  log: (line: string) => void;
  /** How long a rerun waits for T3 after a fresh boot. Defaults to T3_WAIT_MS. */
  t3WaitMs?: number;
  /** How often a rerun tries T3 while it waits. Defaults to T3_RETRY_MS. */
  t3RetryMs?: number;
};

/** A command must have run this long when the sleep records it, or it isn't rerun. */
export const MIN_COMMAND_AGE_MS = 60_000;
/** How long a rerun waits for T3 after a fresh boot. Provisioning may upgrade T3 on that boot. */
export const T3_WAIT_MS = 10 * 60_000;
/** How often a rerun tries T3 while it waits. */
export const T3_RETRY_MS = 2_000;
/** The most T3 0.1.10 takes in one terminal.write. */
const TERMINAL_WRITE_MAX_LENGTH = 65_536;

export function createTerminalCommands(opts: TerminalCommandsOptions) {
  /** Writes the record atomically with mode 0600, so a restart never reads half a file. */
  function save(record: TerminalRecord): void {
    mkdirSync(dirname(opts.recordPath), { recursive: true });
    const tmp = `${opts.recordPath}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    try {
      writeFileSync(tmp, JSON.stringify(record) + "\n", { mode: 0o600 });
      renameSync(tmp, opts.recordPath);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** Whether reruns are on. config.json's rerunCommands overrides the default, true. */
  function enabled(): boolean {
    try {
      const cfg: unknown = JSON.parse(readFileSync(opts.configPath, "utf8"));
      if (typeof cfg === "object" && cfg !== null && typeof (cfg as { rerunCommands?: unknown }).rerunCommands === "boolean") {
        return (cfg as { rerunCommands: boolean }).rerunCommands;
      }
    } catch {
      // A missing or unreadable config keeps the default.
    }
    return true;
  }

  /** The record on disk, or null when there is none or it doesn't parse. */
  function load(): TerminalRecord | null {
    let doc: unknown;
    try {
      doc = JSON.parse(readFileSync(opts.recordPath, "utf8"));
    } catch {
      return null;
    }
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
    const { bootId, recordedAt, terminals } = doc as { bootId?: unknown; recordedAt?: unknown; terminals?: unknown };
    if (typeof bootId !== "string" || !Array.isArray(terminals)) return null;
    return { bootId, recordedAt: typeof recordedAt === "number" ? recordedAt : 0, terminals: terminals.filter(isRecordedCommand) };
  }

  function remove(): void {
    try {
      rmSync(opts.recordPath, { force: true });
    } catch (e) {
      opts.log(`removing the terminal record failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Removes the record this boot wrote. A record from an earlier boot still waits for its rerun. */
  function discard(): void {
    if (load()?.bootId === opts.bootId) remove();
  }

  /**
   * Records the commands in T3's terminals for the next fresh boot. Writes nothing once signal
   * aborts. Never throws: a failure logs one line and removes this boot's record.
   */
  async function record(signal: AbortSignal): Promise<void> {
    if (!enabled()) return remove();
    try {
      await recordNow(signal);
    } catch (e) {
      opts.log(`recording terminal commands failed: ${e instanceof Error ? e.message : String(e)}`);
      discard();
    }
  }

  async function recordNow(signal: AbortSignal): Promise<void> {
    const listed = await opts.t3.list();
    const terminals: RecordedCommand[] = [];
    for (const t of listed) {
      if (t.status !== "running" || t.pid === null) continue;
      const command = foregroundCommand(opts.procRoot, t.pid);
      if (command === null || command.ageMs < MIN_COMMAND_AGE_MS) continue;
      terminals.push({ threadId: t.threadId, terminalId: t.terminalId, cwd: command.cwd, argv: command.argv });
    }
    if (signal.aborted) return;
    save({ bootId: opts.bootId, recordedAt: opts.clock(), terminals });
    opts.log(`recorded ${terminals.length} terminal command${terminals.length === 1 ? "" : "s"} for the next fresh boot`);
  }

  /**
   * After a fresh boot, opens a T3 terminal for each recorded command and runs it again. The record
   * holds another boot's id only after a fresh boot, since a memory restore keeps the boot id. The
   * record is removed before the first terminal opens, so a daemon restart never reruns twice.
   */
  async function rerunAfterBoot(): Promise<void> {
    const saved = load();
    if (saved === null || saved.bootId === opts.bootId) return;
    if (!enabled()) {
      remove();
      const n = saved.terminals.length;
      return opts.log(`rerunCommands is off, so ${n} recorded terminal command${n === 1 ? "" : "s"} ${n === 1 ? "doesn't" : "don't"} run again`);
    }
    await opts.t3.revokeLeftovers();
    const waitMs = opts.t3WaitMs ?? T3_WAIT_MS;
    const retryMs = opts.t3RetryMs ?? T3_RETRY_MS;
    const deadline = performance.now() + waitMs;
    for (;;) {
      let began = false;
      try {
        await opts.t3.operate(async (ops) => {
          // A list that answers shows T3 is up. Only then is the record removed.
          const current = await ops.list();
          began = true;
          remove();
          for (const command of saved.terminals) await rerunOne(ops, current, command);
        });
        return;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (began) return opts.log(`rerunning terminal commands stopped: ${message}`);
        if (performance.now() + retryMs > deadline) {
          return opts.log(`T3 didn't answer within ${waitMs / 1000} s, so the recorded terminal commands didn't run again: ${message}`);
        }
        await delay(retryMs);
      }
    }
  }

  /** Opens one recorded command's terminal and types the command into it. A failure skips it. */
  async function rerunOne(ops: TerminalOps, current: TerminalSummary[], command: RecordedCommand): Promise<void> {
    const id = { threadId: command.threadId, terminalId: command.terminalId };
    const data = command.argv.map(shellQuote).join(" ") + "\r";
    if (data.length > TERMINAL_WRITE_MAX_LENGTH) {
      return opts.log(`the command in terminal ${command.terminalId} is too long for one write, so it doesn't run again`);
    }
    if (current.some((t) => t.threadId === id.threadId && t.terminalId === id.terminalId && t.hasRunningSubprocess)) {
      return opts.log(`terminal ${command.terminalId} already runs a command, so its recorded command doesn't run again`);
    }
    try {
      await ops.open({ ...id, cwd: command.cwd });
      await ops.write({ ...id, data });
    } catch (e) {
      if (e instanceof Error && /^the connection to T3 /.test(e.message)) throw e;
      return opts.log(`rerunning the command in terminal ${command.terminalId} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    // The program's name and the argument count only, since an argument may hold a secret.
    opts.log(`reran a command in terminal ${command.terminalId} in ${command.cwd}: ${basename(command.argv[0]!)}, ${command.argv.length - 1} args`);
  }

  return { record, discard, rerunAfterBoot };
}

/** Quotes one argument for a POSIX shell. Plain words stay as they are. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

function isRecordedCommand(value: unknown): value is RecordedCommand {
  const c = (value ?? {}) as Record<string, unknown>;
  return (
    typeof c.threadId === "string" &&
    typeof c.terminalId === "string" &&
    typeof c.cwd === "string" &&
    Array.isArray(c.argv) &&
    c.argv.length > 0 &&
    c.argv.every((a) => typeof a === "string")
  );
}
