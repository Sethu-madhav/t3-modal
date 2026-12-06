/**
 * Records the commands running in T3's terminals before each sleep, and runs them again in the
 * same T3 terminals after a fresh boot (implementation.md §4.4, mechanism 3).
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { foregroundCommand } from "./procfs.ts";
import { T3CallError, type T3Terminals, type TerminalOps, type TerminalSummary } from "./t3terminals.ts";

/** One recorded command, in the T3 terminal it ran in. */
export type RecordedCommand = { threadId: string; terminalId: string; cwd: string; argv: string[] };

/** ~/.t3modal/terminals.json. bootId is the kernel boot the commands ran in. */
export type TerminalRecord = { bootId: string; recordedAt: number; terminals: RecordedCommand[] };

export type TerminalCommandsOptions = {
  /** ~/.t3modal/terminals.json. */
  recordPath: string;
  /** ~/.t3modal/config.json, whose rerunCommands overrides the machine's setting. */
  configPath: string;
  /** T3MODAL_RERUN_COMMANDS, the machine's setting at this fresh boot. "0" turns the reruns off. */
  rerunCommandsEnv?: string;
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
/** A record older than this doesn't run again. */
export const MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60_000;
/** C0 and C1 control characters and DEL, which a terminal's line editor acts on instead of typing. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** A lone UTF-16 surrogate, which no UTF-8 command line holds. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function createTerminalCommands(opts: TerminalCommandsOptions) {
  /** Aborts the latest rerun. Once a rerun has begun, aborting it changes nothing. */
  let waitingRerun: AbortController | null = null;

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

  /**
   * Whether reruns are on. config.json's rerunCommands comes first, then the controller's
   * T3MODAL_RERUN_COMMANDS, then the default, true.
   */
  function enabled(): boolean {
    try {
      const cfg: unknown = JSON.parse(readFileSync(opts.configPath, "utf8"));
      if (typeof cfg === "object" && cfg !== null && typeof (cfg as { rerunCommands?: unknown }).rerunCommands === "boolean") {
        return (cfg as { rerunCommands: boolean }).rerunCommands;
      }
    } catch {
      // A missing or unreadable config falls through to the machine's setting.
    }
    return opts.rerunCommandsEnv !== "0";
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

  /** Removes the record if it still holds bootId's commands. */
  function removeIf(bootId: string): void {
    if (load()?.bootId === bootId) remove();
  }

  /** Removes the record this boot wrote. A record from an earlier boot still waits for its rerun. */
  function discard(): void {
    removeIf(opts.bootId);
  }

  /**
   * Records the commands in T3's terminals for the next fresh boot. Writes nothing once signal
   * aborts. Never throws: a failure logs one line and removes this boot's record.
   */
  async function record(signal: AbortSignal): Promise<void> {
    // Recording ignores the setting, which only decides whether a fresh boot reruns the record.
    // So a setting turned back on applies from the next fresh boot, as one turned off does.
    const saved = load();
    if (saved !== null && saved.bootId !== opts.bootId) {
      // The rerun hasn't taken these commands yet. A new record would lose them, so the next fresh
      // boot reruns them instead.
      waitingRerun?.abort();
      return opts.log("the terminal commands recorded before the last fresh boot haven't run again yet, so this sleep keeps them");
    }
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
      const skip = (why: string) => opts.log(`skipped terminal ${t.terminalId}, whose ${why}`);
      // A log line names the program by its comm only, since a title or an argument may hold a secret.
      if ("skipped" in command) {
        skip(command.skipped === "rewritten title" ? `program ${command.comm} rewrote its title` : `program ${command.comm} has a command line or folder that isn't UTF-8`);
        continue;
      }
      const words = [command.cwd, ...command.argv];
      if (words.some((w) => CONTROL.test(w))) {
        skip("command has control characters");
        continue;
      }
      // fish reads \\ and \' inside single quotes as escapes, so shellQuote's quoting would change them.
      if (command.shell === "fish" && words.some((w) => w.includes("\\"))) {
        skip("fish shell would read a backslash in its command differently");
        continue;
      }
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
    const n = saved.terminals.length;
    const commands = `${n} recorded terminal command${n === 1 ? "" : "s"}`;
    if (!enabled()) {
      removeIf(saved.bootId);
      return opts.log(`rerunCommands is off, so ${commands} ${n === 1 ? "doesn't" : "don't"} run again`);
    }
    if (opts.clock() - saved.recordedAt > MAX_RECORD_AGE_MS) {
      removeIf(saved.bootId);
      return opts.log(`the ${commands} ${n === 1 ? "is" : "are"} over 7 days old, so ${n === 1 ? "it doesn't" : "they don't"} run again`);
    }
    const waiting = new AbortController();
    waitingRerun = waiting;
    const stopped = () => opts.log("a sleep began before T3 answered, so the recorded terminal commands wait for the next fresh boot");
    await opts.t3.revokeLeftovers();
    const waitMs = opts.t3WaitMs ?? T3_WAIT_MS;
    const retryMs = opts.t3RetryMs ?? T3_RETRY_MS;
    const deadline = performance.now() + waitMs;
    for (;;) {
      if (waiting.signal.aborted) return stopped();
      let began = false;
      try {
        await opts.t3.operate(async (ops) => {
          // A list that answers shows T3 is up. Only then is the record removed, unless a sleep
          // began meanwhile and keeps it.
          const current = await ops.list();
          if (waiting.signal.aborted) return;
          began = true;
          removeIf(saved.bootId);
          for (const command of saved.terminals) await rerunOne(ops, current, command);
        });
        return began ? undefined : stopped();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (began) return opts.log(`rerunning terminal commands stopped: ${message}`);
        if (performance.now() + retryMs > deadline) {
          return opts.log(`T3 didn't answer within ${waitMs / 1000} s, so the recorded terminal commands didn't run again: ${message}`);
        }
        await delay(retryMs, undefined, { signal: waiting.signal }).catch(() => {});
      }
    }
  }

  /** Opens one recorded command's terminal and types the command into it. A failure skips it. */
  async function rerunOne(ops: TerminalOps, current: TerminalSummary[], command: RecordedCommand): Promise<void> {
    const id = { threadId: command.threadId, terminalId: command.terminalId };
    let data: string;
    try {
      // An open terminal keeps the folder its shell is in, so the command goes back to its own first.
      data = `cd -- ${shellQuote(command.cwd)} && ${command.argv.map(shellQuote).join(" ")}\r`;
    } catch {
      return opts.log(`the command in terminal ${command.terminalId} has characters a terminal can't take, so it doesn't run again`);
    }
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
      // T3's error tag only, since its message may hold the folder or the command.
      return opts.log(`rerunning the command in terminal ${command.terminalId} failed: ${e instanceof T3CallError ? e.tag : "unknown error"}`);
    }
    // The program's name and the argument count only, since an argument or the folder may hold a secret.
    opts.log(`reran a command in terminal ${command.terminalId}: ${basename(command.argv[0]!)}, ${command.argv.length - 1} args`);
  }

  return { record, discard, rerunAfterBoot };
}

/**
 * Quotes one argument for a POSIX shell. Plain words stay as they are. Throws on a control
 * character, which the terminal's line editor would act on, and on text that isn't valid UTF-16.
 */
export function shellQuote(arg: string): string {
  if (CONTROL.test(arg) || LONE_SURROGATE.test(arg)) throw new Error("the argument has characters a terminal can't take");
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
