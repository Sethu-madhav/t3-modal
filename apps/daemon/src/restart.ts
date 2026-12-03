/**
 * Restarts T3 through init.sh's T3 loop (implementation.md §7.2). The loop records T3's PID in
 * ~/.t3modal/t3.pid, removes the file once T3 exits, and starts no T3 while ~/.t3modal/t3.hold
 * exists. A restart makes the hold, stops every T3 the loop records until none is left, removes the
 * hold, and waits for the loop to start T3 again.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** How long T3 gets to stop after SIGTERM before it gets SIGKILL. */
export const KILL_AFTER_MS = 10_000;
/** How long init.sh may take to start T3 again, covering its crash backoff of up to 60 s. */
export const START_TIMEOUT_MS = 65_000;
const MAX_PID = 2_147_483_647;

export type RestarterOptions = {
  /** ~/.t3modal, which holds t3.pid and t3.hold. */
  stateDir: string;
  /** How often the restarter reads the PID file. */
  pollMs: number;
  /**
   * How long the PID file must stay gone before T3 counts as stopped. The loop may have checked for
   * the hold just before it was made, and then it records a new PID a moment later.
   */
  settleMs: number;
  killAfterMs: number;
  /** How long a T3 that got SIGKILL may take to go before the restart fails. */
  giveUpMs: number;
  /** How long the loop may take to start T3 once the hold is gone. It checks the hold every 2 s. */
  startTimeoutMs: number;
  /** Sends a signal to a PID. Defaults to process.kill. */
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  log: (line: string) => void;
};

export type Restarter = ReturnType<typeof createRestarter>;

export function createRestarter(opts: RestarterOptions) {
  const pidPath = join(opts.stateDir, "t3.pid");
  const holdPath = join(opts.stateDir, "t3.hold");
  const kill = opts.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  let restarting: Promise<unknown> = Promise.resolve();

  /**
   * The PID in t3.pid, null when the file is missing, or "unknown" when it holds something else,
   * such as a PID still being written. 0, negative numbers, PID 1, this daemon's own PID, and
   * values over INT32_MAX never count as a PID.
   */
  function readPid(): number | null | "unknown" {
    let text: string;
    try {
      text = readFileSync(pidPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    if (!/^[1-9][0-9]*\n?$/.test(text)) return "unknown";
    const n = Number(text.trim());
    return Number.isSafeInteger(n) && n > 1 && n <= MAX_PID && n !== process.pid ? n : "unknown";
  }

  /**
   * Sends a signal. Returns true when sent or when the process already exited (ESRCH), and false on
   * EPERM, which init.sh's newly forked subshell can hit briefly before exec setpriv drops to t3.
   */
  function signal(pid: number, sig: NodeJS.Signals): boolean {
    try {
      kill(pid, sig);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
      if (code === "EPERM") return false;
      throw e;
    }
  }

  /** Stops every T3 the loop records, until the PID file has stayed gone for settleMs. */
  async function stop(abortSignal?: AbortSignal): Promise<void> {
    const termAt = new Map<number, number>();
    const killed = new Set<number>();
    let lastNew = performance.now();
    let goneSince: number | null = null;
    for (;;) {
      const now = performance.now();
      const pid = readPid();
      if (pid === null) {
        goneSince ??= now;
        if (now - goneSince >= opts.settleMs) return;
      } else {
        goneSince = null;
        if (typeof pid === "number" && !termAt.has(pid)) {
          if (signal(pid, "SIGTERM")) {
            termAt.set(pid, now);
            lastNew = now;
          }
        } else if (typeof pid === "number" && !killed.has(pid) && now - termAt.get(pid)! >= opts.killAfterMs) {
          if (signal(pid, "SIGKILL")) {
            killed.add(pid);
            opts.log(`T3 (pid ${pid}) ignored SIGTERM for ${opts.killAfterMs / 1000} s, sending SIGKILL`);
          }
        }
        if (now - lastNew >= opts.killAfterMs + opts.giveUpMs) throw new Error(`T3 did not stop within ${(opts.killAfterMs + opts.giveUpMs) / 1000} s`);
      }
      try {
        await sleep(opts.pollMs, undefined, abortSignal ? { signal: abortSignal } : undefined);
      } catch (e) {
        if (abortSignal?.aborted) throw new Error("stop aborted");
        throw e;
      }
    }
  }

  /** Waits for the loop to record a T3 PID, and returns it. */
  async function started(): Promise<number> {
    const begun = performance.now();
    for (;;) {
      const pid = readPid();
      if (typeof pid === "number") return pid;
      if (performance.now() - begun >= opts.startTimeoutMs) throw new Error(`T3 didn't start again within ${opts.startTimeoutMs / 1000} s`);
      await sleep(opts.pollMs);
    }
  }

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = restarting.then(fn);
    restarting = run.catch(() => {});
    return run;
  }

  /** Creates t3.hold, stops every T3 PID, and leaves t3.hold in place. Removes t3.hold on failure or abort. */
  function stopAndHold(abortSignal?: AbortSignal): Promise<void> {
    return enqueue(async () => {
      if (abortSignal?.aborted) throw new Error("stop aborted");
      mkdirSync(opts.stateDir, { recursive: true });
      writeFileSync(holdPath, "");
      try {
        await stop(abortSignal);
      } catch (e) {
        rmSync(holdPath, { force: true });
        throw e;
      }
    });
  }

  /** Removes t3.hold and waits for init.sh to start T3 again, returning its new PID. */
  function releaseAndStart(): Promise<number> {
    return enqueue(async () => {
      rmSync(holdPath, { force: true });
      const pid = await started();
      opts.log(`restarted T3, now pid ${pid}`);
      return pid;
    });
  }

  async function restartOnce(): Promise<number> {
    mkdirSync(opts.stateDir, { recursive: true });
    writeFileSync(holdPath, "");
    try {
      await stop();
    } finally {
      rmSync(holdPath, { force: true });
    }
    const pid = await started();
    opts.log(`restarted T3, now pid ${pid}`);
    return pid;
  }

  /** Restarts T3 and returns its new PID. Restarts run one at a time. */
  function restart(): Promise<number> {
    return enqueue(restartOnce);
  }

  return { restart, stopAndHold, releaseAndStart };
}
