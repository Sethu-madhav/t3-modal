import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetReport, ControllerMachine } from "@t3modal/shared";
import { Notices } from "./index.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3600_000;
const NOW = Date.parse("2027-01-15T12:00:00Z");

function machine(over: Partial<ControllerMachine> = {}): ControllerMachine {
  return {
    id: "m-1",
    name: "dev",
    size: "default",
    power: "running",
    sandboxId: "sb-1",
    endpoints: null,
    images: [],
    failedImages: [],
    restoredFromPrevious: false,
    stoppedAt: 0,
    error: null,
    lastHeartbeatAt: NOW,
    nextDueAt: null,
    keepAwakeUntil: 0,
    memoryFallbacks: 0,
    rolloverAt: NOW + 10 * 3600_000,
    ...over,
  };
}

describe("notices", () => {
  let dir: string;
  let now: number;
  let shown: Array<{ title: string; body: string }>;
  let logLines: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-notices-"));
    now = NOW;
    shown = [];
    logLines = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function notices(): Notices {
    return new Notices({
      path: join(dir, "notices.json"),
      clock: () => now,
      notify: (title, body) => shown.push({ title, body }),
      log: (line) => logLines.push(line),
    });
  }

  test("a machine kept awake notifies once when it is 20 minutes from its rollover", () => {
    const n = notices();
    const kept = { keepAwakeUntil: NOW + 3600_000, rolloverAt: NOW + 20 * MINUTE_MS + 1 };

    n.observeMachines([machine(kept)]);
    expect(shown).toEqual([]);

    now += 1;
    n.observeMachines([machine(kept)]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Machine rolls over soon");
    expect(shown[0]!.body).toContain("dev");
    expect(shown[0]!.body).toContain("20 minutes");
  });

  test("a machine that isn't kept awake gets no rollover notice", () => {
    const n = notices();

    n.observeMachines([machine({ keepAwakeUntil: NOW, rolloverAt: NOW + 10 * MINUTE_MS })]);
    n.observeMachines([machine({ keepAwakeUntil: NOW + 3600_000, rolloverAt: NOW })]);
    n.observeMachines([machine({ keepAwakeUntil: NOW + 3600_000, rolloverAt: null, power: "stopped" })]);

    expect(shown).toEqual([]);
  });

  test("the rollover notice doesn't repeat on the next poll or after a restart, but the next sandbox's rollover notifies again", () => {
    const first = { keepAwakeUntil: NOW + 3600_000, rolloverAt: NOW + 15 * MINUTE_MS - 30_000 };
    notices().observeMachines([machine(first)]);
    expect(shown[0]!.body).toContain("in 15 minutes");
    now += MINUTE_MS;
    const restarted = notices();
    restarted.observeMachines([machine(first)]);
    restarted.observeMachines([machine(first)]);
    expect(shown).toHaveLength(1);

    now += 24 * 3600_000;
    restarted.observeMachines([machine({ sandboxId: "sb-2", keepAwakeUntil: now + 3600_000, rolloverAt: now + 5 * MINUTE_MS })]);
    expect(shown).toHaveLength(2);
  });

  // §6.6: A memory snapshot or restore fails
  test("3 memory fallbacks in a row notify once, and a new run of 3 after the count resets notifies again", () => {
    const n = notices();
    n.observeMachines([machine({ memoryFallbacks: 2 })]);
    expect(shown).toEqual([]);

    n.observeMachines([machine({ memoryFallbacks: 3 })]);
    n.observeMachines([machine({ memoryFallbacks: 3 })]);
    n.observeMachines([machine({ memoryFallbacks: 3 })]);
    notices().observeMachines([machine({ memoryFallbacks: 4 })]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Memory sleeps keep failing");
    expect(shown[0]!.body).toContain("dev");

    const later = notices();
    later.observeMachines([machine({ memoryFallbacks: 0 })]);
    later.observeMachines([machine({ memoryFallbacks: 3 })]);
    expect(shown).toHaveLength(2);
  });

  test("a rollover less than 1 minute away says 1 minute", () => {
    notices().observeMachines([machine({ keepAwakeUntil: NOW + 3600_000, rolloverAt: NOW + 30_000 })]);
    expect(shown[0]!.body).toContain("rolls over in 1 minute.");
  });

  // §6.6: The disk snapshot fails
  test("3 failed sleeps in a row notify once, and a new run notifies again", () => {
    const n = notices();
    n.observeMachines([machine({ sleepFailures: 2 })]);
    n.observeMachines([machine({})]);
    expect(shown).toEqual([]);

    n.observeMachines([machine({ sleepFailures: 3 })]);
    n.observeMachines([machine({ sleepFailures: 3 })]);
    n.observeMachines([machine({ sleepFailures: 3 })]);
    notices().observeMachines([machine({ sleepFailures: 4 })]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Sleeps keep failing");
    expect(shown[0]!.body).toContain("dev");

    const later = notices();
    later.observeMachines([machine({ sleepFailures: 0 })]);
    later.observeMachines([machine({ sleepFailures: 3 })]);
    expect(shown).toHaveLength(2);
  });

  // §6.6: A wake fails from `images[0]`
  test("a wake that fell back to the previous image notifies once for that sandbox", () => {
    const n = notices();
    n.observeMachines([machine({ restoredFromPrevious: true, sandboxId: null, power: "starting" })]);
    expect(shown).toEqual([]);

    n.observeMachines([machine({ restoredFromPrevious: true })]);
    notices().observeMachines([machine({ restoredFromPrevious: true })]);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Machine woke from an older image");
    expect(shown[0]!.body).toContain("dev");

    n.observeMachines([machine({ restoredFromPrevious: false, sandboxId: "sb-2" })]);
    n.observeMachines([machine({ restoredFromPrevious: true, sandboxId: "sb-3" })]);
    expect(shown).toHaveLength(2);
  });

  test("spending at 80% of the budget notifies once a month, and again in the next UTC month", () => {
    const n = notices();
    n.observeBudget({ monthlyUsd: 20, spentUsd: 15.99, blockedAt: null });
    n.observeBudget({ monthlyUsd: 0, spentUsd: 5, blockedAt: null });
    expect(shown).toEqual([]);

    n.observeBudget({ monthlyUsd: 20, spentUsd: 16, blockedAt: null });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Budget 80% spent");
    expect(shown[0]!.body).toContain("$16.00");
    expect(shown[0]!.body).toContain("$20.00");

    now = Date.parse("2027-01-31T23:59:59.999Z");
    notices().observeBudget({ monthlyUsd: 20, spentUsd: 19, blockedAt: null });
    expect(shown).toHaveLength(1);

    now = Date.parse("2027-02-01T00:00:00Z");
    notices().observeBudget({ monthlyUsd: 20, spentUsd: 17, blockedAt: null });
    expect(shown).toHaveLength(2);
  });

  test("a budget-blocked wake notifies once for each blockedAt", () => {
    const n = notices();
    n.observeBudget({ machines: [] } as unknown as BudgetReport);
    n.observeBudget({ monthlyUsd: "20", spentUsd: 17, blockedAt: null } as unknown as BudgetReport);
    n.observeBudget({ monthlyUsd: 20, spentUsd: "17", blockedAt: null } as unknown as BudgetReport);
    n.observeBudget({ monthlyUsd: 20, spentUsd: 1, blockedAt: "yesterday" } as unknown as BudgetReport);
    expect(shown).toEqual([]);
    const blocked = { monthlyUsd: 0, spentUsd: 0, blockedAt: NOW - MINUTE_MS };
    n.observeBudget(blocked);
    n.observeBudget(blocked);
    notices().observeBudget(blocked);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Budget blocked a wake");
    expect(shown[0]!.body).toContain("$0.00");
    expect(shown[0]!.body).toContain("t3modal budget");

    n.observeBudget({ ...blocked, blockedAt: null });
    n.observeBudget({ ...blocked, blockedAt: NOW });
    expect(shown).toHaveLength(2);
  });

  test("a GitHub token that expires within 7 days notifies once, and an expired one notifies once more", () => {
    const expiresAt = NOW + 7 * DAY_MS;
    const n = notices();
    n.observeGithubExpiry(undefined);
    now -= 1;
    n.observeGithubExpiry(expiresAt);
    expect(shown).toEqual([]);

    now += 1;
    n.observeGithubExpiry(expiresAt);
    n.observeGithubExpiry(expiresAt);
    notices().observeGithubExpiry(expiresAt);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("GitHub token expires soon");
    expect(shown[0]!.body).toContain("expires on 2027-01-22");
    expect(shown[0]!.body).toContain("t3modal accounts github");

    now = expiresAt - 1;
    notices().observeGithubExpiry(expiresAt);
    expect(shown).toHaveLength(1);

    now = expiresAt;
    const restarted = notices();
    restarted.observeGithubExpiry(expiresAt);
    restarted.observeGithubExpiry(expiresAt);
    notices().observeGithubExpiry(expiresAt);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.title).toBe("GitHub token expired");
    expect(shown[1]!.body).toContain("expired on 2027-01-22");
  });

  test("a deleted machine's notice records are dropped", () => {
    const n = notices();
    n.observeMachines([machine({ restoredFromPrevious: true }), machine({ id: "m-2", name: "other", memoryFallbacks: 3 })]);
    expect(shown).toHaveLength(2);

    n.observeMachines([machine({ restoredFromPrevious: true })]);
    const saved = JSON.parse(readFileSync(join(dir, "notices.json"), "utf8")) as { machines: Record<string, unknown> };
    expect(Object.keys(saved.machines)).toEqual(["m-1"]);
    expect(shown).toHaveLength(2);
  });

  test("a new GitHub token with a new expiry can notify again", () => {
    const n = notices();
    n.observeGithubExpiry(NOW - DAY_MS);
    n.observeGithubExpiry(NOW - DAY_MS);
    expect(shown.map((s) => s.title)).toEqual(["GitHub token expired"]);

    n.observeGithubExpiry(NOW + DAY_MS);
    n.observeGithubExpiry(NOW + 2 * DAY_MS);
    expect(shown.map((s) => s.title)).toEqual(["GitHub token expired", "GitHub token expires soon", "GitHub token expires soon"]);
  });

  test("one budget report at 80% with a blocked wake shows both notices", () => {
    notices().observeBudget({ monthlyUsd: 20, spentUsd: 20, blockedAt: NOW });
    expect(shown.map((s) => s.title)).toEqual(["Budget 80% spent", "Budget blocked a wake"]);
  });

  test("notices.json is written with mode 0600", () => {
    notices().observeMachines([machine({ restoredFromPrevious: true })]);
    expect(statSync(join(dir, "notices.json")).mode & 0o777).toBe(0o600);
  });

  test("a machine notice is saved before it shows", () => {
    const saved: unknown[] = [];
    new Notices({
      path: join(dir, "notices.json"),
      clock: () => now,
      notify: () => saved.push(JSON.parse(readFileSync(join(dir, "notices.json"), "utf8")).machines["m-1"].restoredSandboxId),
    }).observeMachines([machine({ restoredFromPrevious: true })]);
    expect(saved).toEqual(["sb-1"]);
  });

  test("a notices file with the wrong shape keeps only the records that fit", () => {
    const path = join(dir, "notices.json");
    writeFileSync(path, JSON.stringify({ machines: 5, budgetWarnedMonth: 7, budgetBlockedAt: "x", github: "y" }));
    const n = notices();
    n.observeMachines([machine({ restoredFromPrevious: true })]);
    n.observeBudget({ monthlyUsd: 20, spentUsd: 17, blockedAt: NOW });
    n.observeGithubExpiry(NOW + DAY_MS);
    expect(shown).toHaveLength(4);

    shown = [];
    writeFileSync(
      path,
      JSON.stringify({
        machines: { "m-1": "x", "m-2": [1], "m-3": { restoredSandboxId: "sb-3" } },
        budgetWarnedMonth: "2027-01",
        github: { expiresAt: "soon" },
      }),
    );
    const m = notices();
    m.observeMachines([
      machine({ restoredFromPrevious: true }),
      machine({ id: "m-2", restoredFromPrevious: true, sandboxId: "sb-2" }),
      machine({ id: "m-3", restoredFromPrevious: true, sandboxId: "sb-3" }),
    ]);
    m.observeBudget({ monthlyUsd: 20, spentUsd: 17, blockedAt: null });
    m.observeGithubExpiry(NOW + DAY_MS);
    expect(shown.map((s) => s.title)).toEqual(["Machine woke from an older image", "Machine woke from an older image", "GitHub token expires soon"]);
  });

  test("a notices file that isn't JSON starts empty and logs a fixed line", () => {
    const path = join(dir, "notices.json");
    writeFileSync(path, "{ not json sk-ant-secret");
    notices().observeMachines([machine({ restoredFromPrevious: true })]);
    expect(shown).toHaveLength(1);
    expect(logLines).toEqual([`reading ${path} failed, so earlier notices may repeat`]);
  });

  test("a notices file that can't be saved logs a fixed line and still notifies", () => {
    const path = join(dir, "notices.json");
    mkdirSync(path);
    notices().observeMachines([machine({ restoredFromPrevious: true })]);
    expect(shown).toHaveLength(1);
    expect(logLines).toEqual([
      `reading ${path} failed, so earlier notices may repeat`,
      `saving ${path} failed, so these notices may repeat after a restart`,
    ]);
  });

  test("a damaged notices file is cleaned at the next save, and null never breaks a poll", () => {
    const path = join(dir, "notices.json");
    for (const damaged of ["null", JSON.stringify({ machines: null })]) {
      writeFileSync(path, damaged);
      expect(() => notices().observeMachines([machine({})])).not.toThrow();
    }

    writeFileSync(
      path,
      JSON.stringify({ machines: { "m-1": [1] }, budgetWarnedMonth: 7, budgetBlockedAt: "x", github: { expiresAt: "soon" } }),
    );
    notices().observeMachines([machine({ restoredFromPrevious: true })]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ machines: { "m-1": { restoredSandboxId: "sb-1" } } });
  });
});
