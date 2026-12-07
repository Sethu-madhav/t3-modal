/**
 * The proxy's wake for one machine (decisions 1 to 5 and 9 to 11 on #30, implementation.md §10.4).
 * It runs 1 wake at a time, and every call that needs the machine joins it. A call wake tells the
 * daemon about the call once. A refresh wake, which a stale or missing capture starts, tells it
 * nothing, runs at most once per 30 minutes, and asks the machine to sleep 30 s after it ends.
 * The refresh state lives in memory only, so a restart allows 1 more refresh wake.
 */
import { BudgetExceededError } from "../cloud/index.ts";
import { wakeFailedMessage, wakeRefusedMessage } from "../messages.ts";

export type WakeFailure = { ok: false; code: "wake_failed" | "budget_exceeded"; message: string };

export type WakeOutcome = { ok: true } | WakeFailure;

export type WakeCoordinatorOptions = {
  machineName: string;
  /** The runtime's wake, never forced and without the activity call. Racing wakes merge there. */
  wake(): Promise<unknown>;
  /** The daemon's `POST /activity`. */
  activity(): Promise<unknown>;
  /** Sleeps the machine if nobody used it since the refresh wake started, by the clock's times. */
  refreshSleep(wake: { startedAt: number; endedAt: number }): Promise<unknown>;
  log(line: string): void;
  clock?: () => number;
  /** How long after a refresh wake ends the refresh sleep runs. Defaults to 30 s. */
  refreshSleepAfterMs?: number;
};

export type WakeCoordinator = {
  /** Wakes the machine for a call, or joins the running wake. Settles once the call may go on. */
  wakeFor(call: string): Promise<WakeOutcome>;
  /** Starts a refresh wake unless one started in the last 30 minutes. True while a wake runs. */
  refresh(): boolean;
  /** True while a wake runs. */
  readonly waking: boolean;
  /** The budget refusal of the last refresh wake, while its 30 minutes last. */
  readonly refused: WakeFailure | null;
  /** Cancels a pending refresh sleep. A running wake goes on in the runtime. */
  stop(): void;
};

/** A machine gets at most 1 refresh wake per this long (decision 11). */
export const REFRESH_EVERY_MS = 30 * 60_000;

type RunningWake = { kind: "call" | "refresh"; outcome: Promise<WakeOutcome> };

export function startWakeCoordinator(opts: WakeCoordinatorOptions): WakeCoordinator {
  const clock = opts.clock ?? (() => Date.now());
  const sleepAfterMs = opts.refreshSleepAfterMs ?? 30_000;
  const name = opts.machineName;
  let running: RunningWake | null = null;
  let lastRefreshAt: number | null = null;
  let refused: WakeFailure | null = null;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set by stop, so a refresh wake still running then schedules no sleep. */
  let stopped = false;

  const outcomeOf = (err: unknown): WakeOutcome => {
    if (err instanceof BudgetExceededError) {
      return { ok: false, code: "budget_exceeded", message: wakeRefusedMessage(name, err.monthlyUsd, err.spentUsd) };
    }
    opts.log(`waking ${name} failed with ${errorName(err)}`);
    return { ok: false, code: "wake_failed", message: wakeFailedMessage(name) };
  };

  const start = (kind: RunningWake["kind"]): RunningWake => {
    const wake: RunningWake = { kind, outcome: Promise.resolve({ ok: true }) };
    const startedAt = clock();
    wake.outcome = (async (): Promise<WakeOutcome> => {
      try {
        await opts.wake();
      } catch (err) {
        return outcomeOf(err);
      } finally {
        running = null;
      }
      // The kind is read now, since a call may have joined a refresh wake meanwhile.
      if (wake.kind === "call") {
        try {
          await opts.activity();
        } catch (err) {
          opts.log(`telling ${name}'s daemon about the call failed with ${errorName(err)}`);
        }
      } else if (!stopped) {
        const endedAt = clock();
        sleepTimer = setTimeout(() => {
          opts.refreshSleep({ startedAt, endedAt }).catch((err: unknown) => opts.log(`the refresh sleep of ${name} failed with ${errorName(err)}`));
        }, sleepAfterMs);
      }
      return { ok: true };
    })();
    running = wake;
    return wake;
  };

  return {
    wakeFor(call) {
      if (running === null) {
        opts.log(`waking ${name} for ${call}`);
        return start("call").outcome;
      }
      if (running.kind === "refresh") {
        opts.log(`${call} joined ${name}'s refresh wake`);
        running.kind = "call";
      }
      return running.outcome;
    },
    refresh() {
      if (running !== null) return true;
      if (lastRefreshAt !== null && clock() - lastRefreshAt < REFRESH_EVERY_MS) return false;
      lastRefreshAt = clock();
      refused = null;
      opts.log(`waking ${name} to refresh its capture`);
      void start("refresh").outcome.then((outcome) => {
        if (!outcome.ok && outcome.code === "budget_exceeded") refused = outcome;
      });
      return true;
    },
    get waking() {
      return running !== null;
    },
    get refused() {
      return lastRefreshAt !== null && clock() - lastRefreshAt < REFRESH_EVERY_MS ? refused : null;
    },
    stop() {
      stopped = true;
      clearTimeout(sleepTimer);
    },
  };
}

/** An error's kind for the log. Its message can hold a URL or a token, so it never goes there. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
