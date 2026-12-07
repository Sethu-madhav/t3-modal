/**
 * The proxy's wake for one machine (decisions 1 to 5 and 9 to 11 on #30, implementation.md §10.4).
 * The runtime's wake, the daemon's activity call and the refresh sleep are stubs that record their calls.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BudgetExceededError } from "../cloud/index.ts";
import { startWakeCoordinator, type WakeCoordinator } from "./wake.ts";

type Calls = { wakes: number; activities: number; sleeps: Array<{ startedAt: number; endedAt: number }>; logs: string[] };

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length > 0) stops.pop()!();
});

/** How long after a refresh wake ends the refresh sleep runs, in these tests. */
const SLEEP_AFTER_MS = 20;

function setup(opts: { wake?: () => Promise<void>; activity?: () => Promise<void> } = {}) {
  const calls: Calls = { wakes: 0, activities: 0, sleeps: [], logs: [] };
  let now = 1_000_000;
  let release: (() => void) | null = null;
  let fail: ((err: Error) => void) | null = null;
  const order: string[] = [];
  const coordinator: WakeCoordinator = startWakeCoordinator({
    machineName: "box",
    wake: async () => {
      calls.wakes += 1;
      order.push("wake");
      if (opts.wake !== undefined) return opts.wake();
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      order.push("woke");
    },
    activity: async () => {
      calls.activities += 1;
      order.push("activity");
      if (opts.activity !== undefined) return opts.activity();
    },
    refreshSleep: async (wake) => {
      calls.sleeps.push(wake);
    },
    log: (line) => calls.logs.push(line),
    clock: () => now,
    refreshSleepAfterMs: SLEEP_AFTER_MS,
  });
  stops.push(() => coordinator.stop());
  return {
    coordinator,
    calls,
    order,
    /** Ends the running wake. */
    finish: () => release!(),
    failWith: (err: Error) => fail!(err),
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

describe("waking a machine for a call", () => {
  test("a call starts 1 wake and logs 1 line naming the machine and the call", async () => {
    const h = setup();
    const outcome = h.coordinator.wakeFor("orchestration.dispatchCommand message.dispatch");
    h.finish();

    expect(await outcome).toEqual({ ok: true });
    expect(h.calls.wakes).toBe(1);
    expect(h.calls.logs).toEqual(["waking box for orchestration.dispatchCommand message.dispatch"]);
  });

  test("a call during a wake joins it with no second wake or log line", async () => {
    const h = setup();
    const first = h.coordinator.wakeFor("projects.mutate");
    const second = h.coordinator.wakeFor("terminal.open");
    expect(h.coordinator.waking).toBe(true);
    h.finish();

    expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
    expect(h.calls.wakes).toBe(1);
    expect(h.calls.logs).toHaveLength(1);
    expect(h.coordinator.waking).toBe(false);
  });

  test("a call wake calls POST /activity once, after the wake and before the calls go on, however many calls joined", async () => {
    const h = setup();
    const outcomes = [h.coordinator.wakeFor("projects.mutate"), h.coordinator.wakeFor("terminal.open")];
    const settled: string[] = [];
    for (const outcome of outcomes) void outcome.then(() => settled.push(`settled after ${h.order.at(-1)}`));
    h.finish();
    await Promise.all(outcomes);

    expect(h.calls.activities).toBe(1);
    expect(h.order).toEqual(["wake", "woke", "activity"]);
    expect(settled).toEqual(["settled after activity", "settled after activity"]);
  });

  test("a call after a wake ended starts a new wake", async () => {
    const h = setup();
    const first = h.coordinator.wakeFor("projects.mutate");
    h.finish();
    await first;

    const second = h.coordinator.wakeFor("projects.mutate");
    h.finish();
    await second;

    expect(h.calls.wakes).toBe(2);
    expect(h.calls.activities).toBe(2);
  });

  test("a wake the budget refuses answers budget_exceeded with the force sentence", async () => {
    const h = setup();
    const outcome = h.coordinator.wakeFor("projects.mutate");
    h.failWith(new BudgetExceededError(21, 20, "over budget"));

    expect(await outcome).toEqual({
      ok: false,
      code: "budget_exceeded",
      message:
        'box didn\'t wake. The $20.00 monthly budget is reached, with $21.00 spent this month. Run "t3modal wake box --force" to override.',
    });
    expect(h.calls.activities).toBe(0);
  });

  test("a wake that fails answers wake_failed naming the machine and t3modal status, and logs only the error's name", async () => {
    const h = setup();
    const outcome = h.coordinator.wakeFor("projects.mutate");
    h.failWith(new TypeError("secret text https://x.modal.run?_modal_connect_token=abc"));

    expect(await outcome).toEqual({
      ok: false,
      code: "wake_failed",
      message: 'box failed to wake. Run "t3modal status box" to see why.',
    });
    expect(h.calls.logs).toEqual(["waking box for projects.mutate", "waking box failed with TypeError"]);
  });

  test("a failed activity call logs its error's name and still lets the calls go on", async () => {
    const h = setup({ activity: async () => Promise.reject(new RangeError("secret")) });
    const outcome = h.coordinator.wakeFor("projects.mutate");
    h.finish();

    expect(await outcome).toEqual({ ok: true });
    expect(h.calls.logs).toEqual(["waking box for projects.mutate", "telling box's daemon about the call failed with RangeError"]);
  });
});

describe("the refresh wake and sleep", () => {
  test("a refresh wake logs 1 line, calls no activity and sleeps the machine 30 s after it ends", async () => {
    const h = setup();
    const startedAt = h.now();
    expect(h.coordinator.refresh()).toBe(true);
    expect(h.coordinator.waking).toBe(true);
    h.advance(5_000);
    const endedAt = h.now();
    h.finish();
    await Bun.sleep(5);

    expect(h.calls.sleeps).toEqual([]);
    await Bun.sleep(SLEEP_AFTER_MS * 2);
    expect(h.calls.sleeps).toEqual([{ startedAt, endedAt }]);
    expect(h.calls.activities).toBe(0);
    expect(h.calls.logs).toEqual(["waking box to refresh its capture"]);
  });

  test("a call that joins a refresh wake makes it a call wake, so activity runs once and no refresh sleep comes", async () => {
    const h = setup();
    h.coordinator.refresh();
    const outcome = h.coordinator.wakeFor("projects.mutate");
    h.finish();

    expect(await outcome).toEqual({ ok: true });
    await Bun.sleep(SLEEP_AFTER_MS * 2);
    expect(h.calls.wakes).toBe(1);
    expect(h.calls.activities).toBe(1);
    expect(h.calls.sleeps).toEqual([]);
    expect(h.calls.logs).toEqual(["waking box to refresh its capture", "projects.mutate joined box's refresh wake"]);
  });

  test("a refresh during a call wake joins it and starts no refresh wake", async () => {
    const h = setup();
    const outcome = h.coordinator.wakeFor("projects.mutate");
    expect(h.coordinator.refresh()).toBe(true);
    h.finish();
    await outcome;
    await Bun.sleep(SLEEP_AFTER_MS * 2);

    expect(h.calls.wakes).toBe(1);
    expect(h.calls.sleeps).toEqual([]);
    expect(h.calls.logs).toHaveLength(1);
  });

  test("a second refresh wake within 30 minutes doesn't start, and one 30 minutes later does", async () => {
    const h = setup();
    h.coordinator.refresh();
    h.finish();
    await Bun.sleep(5);

    h.advance(30 * 60_000 - 1);
    expect(h.coordinator.refresh()).toBe(false);
    expect(h.calls.wakes).toBe(1);

    h.advance(1);
    expect(h.coordinator.refresh()).toBe(true);
    expect(h.calls.wakes).toBe(2);
  });

  test("a refresh wake that fails sleeps nothing, and a budget refusal is kept for the rest of its 30 minutes", async () => {
    const h = setup();
    h.coordinator.refresh();
    h.failWith(new BudgetExceededError(21, 20, "over budget"));
    await Bun.sleep(SLEEP_AFTER_MS * 2);

    expect(h.calls.sleeps).toEqual([]);
    expect(h.coordinator.refused?.code).toBe("budget_exceeded");
    h.advance(30 * 60_000);
    expect(h.coordinator.refused).toBeNull();
  });

  test("a refresh wake 30 minutes after a refused one starts with no refusal", async () => {
    const h = setup();
    h.coordinator.refresh();
    h.failWith(new BudgetExceededError(21, 20, "over budget"));
    await Bun.sleep(5);
    h.advance(30 * 60_000);

    expect(h.coordinator.refresh()).toBe(true);
    expect(h.coordinator.refused).toBeNull();
  });

  test("a refresh wake that fails otherwise keeps no refusal", async () => {
    const h = setup();
    h.coordinator.refresh();
    h.failWith(new Error("boom"));
    await Bun.sleep(5);

    expect(h.coordinator.refused).toBeNull();
    expect(h.coordinator.waking).toBe(false);
  });

  test("stop cancels a pending refresh sleep", async () => {
    const h = setup();
    h.coordinator.refresh();
    h.finish();
    await Bun.sleep(5);
    h.coordinator.stop();
    await Bun.sleep(SLEEP_AFTER_MS * 2);

    expect(h.calls.sleeps).toEqual([]);
  });

  test("stop during a refresh wake keeps its end from scheduling the refresh sleep", async () => {
    const h = setup();
    h.coordinator.refresh();
    h.coordinator.stop();
    h.finish();
    await Bun.sleep(SLEEP_AFTER_MS * 2);

    expect(h.calls.sleeps).toEqual([]);
  });

  test("a refresh sleep that fails logs its error's name", async () => {
    const calls: string[] = [];
    const coordinator = startWakeCoordinator({
      machineName: "box",
      wake: async () => {},
      activity: async () => {},
      refreshSleep: async () => Promise.reject(new SyntaxError("secret")),
      log: (line) => calls.push(line),
      refreshSleepAfterMs: 1,
    });
    stops.push(() => coordinator.stop());
    coordinator.refresh();
    await Bun.sleep(30);

    expect(calls).toEqual(["waking box to refresh its capture", "the refresh sleep of box failed with SyntaxError"]);
  });
});
