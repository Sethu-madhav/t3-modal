/**
 * Decides which macOS notifications the service shows, and remembers which it has shown so that
 * each event notifies once, even across restarts (implementation.md §8.4).
 */
import { existsSync, readFileSync } from "node:fs";
import type { BudgetReport, ControllerMachine } from "@t3modal/shared";
import { writeAtomic } from "../state/index.ts";

const MINUTE_MS = 60_000;
const ROLLOVER_NOTICE_MS = 20 * MINUTE_MS;
const IN_A_ROW = 3;
const WARN_BEFORE_MS = 7 * 24 * 3600_000;

/** Shows one notification. Title and body come only from fixed templates. */
export type Notifier = (title: string, body: string) => void;

/** Starts a process from argv with no shell, and resolves to its exit code. */
export type Spawn = (argv: string[]) => { exited: Promise<number> };

const MAX_TITLE = 120;
const MAX_BODY = 400;

/** Control characters, line and paragraph separators, and bidi embeddings, overrides and isolates. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

function plain(text: string, max: number): string {
  return text.replace(UNPRINTABLE, " ").slice(0, max);
}

function bunSpawn(argv: string[]): { exited: Promise<number> } {
  return Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

/**
 * The service's notifier. It shows notices with osascript on macOS. Off macOS, or with
 * T3MODAL_NOTICES=log, as tests that start the service as a process set, notices go only to the log.
 */
export function serviceNotifier(opts: {
  env: Record<string, string | undefined>;
  log: (line: string) => void;
  platform?: string;
  spawn?: Spawn;
}): Notifier {
  const toLog = opts.env.T3MODAL_NOTICES === "log" || (opts.platform ?? process.platform) !== "darwin";
  return macNotifier({ log: opts.log, spawn: toLog ? null : (opts.spawn ?? bunSpawn) });
}

/**
 * Shows each notice with macOS's osascript, and writes it to the log as well. The text goes to
 * osascript as arguments, so no shell and no AppleScript parser reads it. With no spawn, notices
 * go only to the log. The first failure to show one is logged once.
 */
export function macNotifier(opts: { log: (line: string) => void; spawn: Spawn | null }): Notifier {
  const spawn = opts.spawn;
  let failureLogged = false;
  const failed = () => {
    if (!failureLogged) {
      failureLogged = true;
      opts.log("showing a macOS notification failed, so notices go only to this log");
    }
  };
  return (rawTitle, rawBody) => {
    const title = plain(rawTitle, MAX_TITLE);
    const body = plain(rawBody, MAX_BODY);
    opts.log(`notice: ${title}: ${body}`);
    if (spawn === null) {
      return;
    }
    const argv = [
      "osascript",
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      "--",
      title,
      body,
    ];
    try {
      spawn(argv).exited.then(
        (code) => {
          if (code !== 0) {
            failed();
          }
        },
        failed,
      );
    } catch {
      failed();
    }
  };
}

export type NoticesOptions = {
  /** The file that records what was already notified, normally ~/.t3modal/notices.json. */
  path: string;
  notify: Notifier;
  clock?: () => number;
  log?: (line: string) => void;
};

/** What was already notified for one machine. */
type MachineNotices = {
  /** The rolloverAt of the last rollover notice. */
  rolloverAt?: number;
  /** Whether the current run of memory fallbacks was notified. It clears when the run ends. */
  memoryFallbacks?: boolean;
  /** Whether the current run of failed sleeps was notified. It clears when the run ends. */
  sleepFailures?: boolean;
  /** The sandbox of the last wake that fell back to the previous image. */
  restoredSandboxId?: string;
};

type NoticesFile = {
  machines: Record<string, MachineNotices>;
  /** The UTC month, as "YYYY-MM", of the last 80% budget notice. */
  budgetWarnedMonth?: string;
  /** The blockedAt of the last blocked-wake notice. */
  budgetBlockedAt?: number;
  /** The GitHub token expiry last checked, and when each of its notices was shown. */
  github?: { expiresAt: number; soonNoticeAt?: number; expiredNoticeAt?: number };
};

/**
 * Calls notify once when count reaches 3 in a row, and clears the mark when the run ends, so a new
 * run of 3 notifies again. Returns whether the record changed.
 */
function inARow(seen: MachineNotices, key: "memoryFallbacks" | "sleepFailures", count: number, notify: () => unknown): boolean {
  if (count >= IN_A_ROW && seen[key] !== true) {
    seen[key] = true;
    notify();
    return true;
  }
  if (count < IN_A_ROW && seen[key] !== undefined) {
    delete seen[key];
    return true;
  }
  return false;
}

function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export class Notices {
  private readonly path: string;
  private readonly notify: Notifier;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly record: NoticesFile;

  constructor(opts: NoticesOptions) {
    this.path = opts.path;
    this.notify = opts.notify;
    this.clock = opts.clock ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
    this.record = this.load();
  }

  /** Checks the machines from one controller poll. It saves what it will show before it shows it. */
  observeMachines(machines: readonly ControllerMachine[]): void {
    const now = this.clock();
    let changed = false;
    const pending: Array<[string, string]> = [];
    const present = new Set(machines.map((m) => m.id));
    for (const id of Object.keys(this.record.machines)) {
      if (!present.has(id)) {
        delete this.record.machines[id];
        changed = true;
      }
    }
    for (const m of machines) {
      const seen = (this.record.machines[m.id] ??= {});
      const rolloverAt = m.rolloverAt ?? null;
      if (
        rolloverAt !== null &&
        seen.rolloverAt !== rolloverAt &&
        m.keepAwakeUntil > now &&
        rolloverAt - ROLLOVER_NOTICE_MS <= now &&
        now < rolloverAt
      ) {
        seen.rolloverAt = rolloverAt;
        changed = true;
        const minutes = Math.ceil((rolloverAt - now) / MINUTE_MS);
        pending.push([
          "Machine rolls over soon",
          `${m.name} is kept awake and rolls over in ${minutes === 1 ? "1 minute" : `${minutes} minutes`}.`,
        ]);
      }
      changed =
        inARow(seen, "memoryFallbacks", m.memoryFallbacks, () =>
          pending.push([
            "Memory sleeps keep failing",
            `${m.name} fell back to a disk sleep or a fresh boot ${m.memoryFallbacks} times in a row, so its wakes are slower.`,
          ]),
        ) || changed;
      // A controller before revision 30 doesn't report failed sleeps.
      const sleepFailures = m.sleepFailures ?? 0;
      changed =
        inARow(seen, "sleepFailures", sleepFailures, () =>
          pending.push([
            "Sleeps keep failing",
            `${m.name} failed to sleep ${sleepFailures} times in a row, so it keeps running and costing money.`,
          ]),
        ) || changed;
      if (m.restoredFromPrevious && m.sandboxId !== null && seen.restoredSandboxId !== m.sandboxId) {
        seen.restoredSandboxId = m.sandboxId;
        changed = true;
        pending.push([
          "Machine woke from an older image",
          `${m.name} couldn't boot from its newest image, so it woke from the one before. Changes saved after that image aren't on the machine.`,
        ]);
      }
    }
    if (changed) {
      this.save();
    }
    for (const [title, body] of pending) {
      this.notify(title, body);
    }
  }

  /** Checks the budget from one GET /budget (§6.5). */
  observeBudget(report: BudgetReport): void {
    if (
      !Number.isFinite(report.monthlyUsd) ||
      !Number.isFinite(report.spentUsd) ||
      !(report.blockedAt === null || Number.isFinite(report.blockedAt))
    ) {
      this.log("GET /budget answered with an unexpected shape, so no budget notice runs");
      return;
    }
    const month = new Date(this.clock()).toISOString().slice(0, 7);
    // spent / monthly >= 0.8 in whole numbers, so $16 of $20 counts.
    if (report.monthlyUsd > 0 && report.spentUsd * 5 >= report.monthlyUsd * 4 && this.record.budgetWarnedMonth !== month) {
      this.record.budgetWarnedMonth = month;
      this.save();
      this.notify(
        "Budget 80% spent",
        `Machines spent ${usd(report.spentUsd)} of the ${usd(report.monthlyUsd)} monthly budget. At the budget, machines stop waking.`,
      );
    }
    if (report.blockedAt !== null && this.record.budgetBlockedAt !== report.blockedAt) {
      this.record.budgetBlockedAt = report.blockedAt;
      this.save();
      this.notify(
        "Budget blocked a wake",
        `Machines spent ${usd(report.spentUsd)} of the ${usd(report.monthlyUsd)} monthly budget, so a machine stayed asleep. Raise the budget with t3modal budget.`,
      );
    }
  }

  /**
   * Checks the stored GitHub token's expiry (§12.2). Each expiry gets at most 2 notices, one within
   * 7 days and one once it has passed. A new token with a new expiry starts again.
   */
  observeGithubExpiry(expiresAt: number | undefined): void {
    if (expiresAt === undefined) {
      return;
    }
    const now = this.clock();
    const left = expiresAt - now;
    if (left > WARN_BEFORE_MS) {
      return;
    }
    const seen = this.record.github?.expiresAt === expiresAt ? this.record.github : { expiresAt };
    const day = new Date(expiresAt).toISOString().slice(0, 10);
    if (left <= 0 && seen.expiredNoticeAt === undefined) {
      this.record.github = { ...seen, expiredNoticeAt: now };
      this.save();
      this.notify(
        "GitHub token expired",
        `The GitHub token that machines use expired on ${day}. Make a new one and run t3modal accounts github.`,
      );
    } else if (left > 0 && seen.soonNoticeAt === undefined) {
      this.record.github = { ...seen, soonNoticeAt: now };
      this.save();
      this.notify(
        "GitHub token expires soon",
        `The GitHub token that machines use expires on ${day}. Make a new one and run t3modal accounts github.`,
      );
    }
  }

  /**
   * Reads notices.json. A file that isn't JSON starts empty. A field of the wrong type is dropped,
   * so a hand-edited or damaged file can't break a poll.
   */
  private load(): NoticesFile {
    if (!existsSync(this.path)) {
      return { machines: {} };
    }
    let doc: unknown;
    try {
      doc = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      this.log(`reading ${this.path} failed, so earlier notices may repeat`);
      return { machines: {} };
    }
    const file: NoticesFile = { machines: {} };
    if (!isRecord(doc)) {
      return file;
    }
    if (isRecord(doc.machines)) {
      for (const [id, seen] of Object.entries(doc.machines)) {
        if (isRecord(seen)) {
          file.machines[id] = seen as MachineNotices;
        }
      }
    }
    if (typeof doc.budgetWarnedMonth === "string") {
      file.budgetWarnedMonth = doc.budgetWarnedMonth;
    }
    if (Number.isFinite(doc.budgetBlockedAt)) {
      file.budgetBlockedAt = doc.budgetBlockedAt as number;
    }
    if (isRecord(doc.github) && Number.isFinite(doc.github.expiresAt)) {
      file.github = doc.github as NoticesFile["github"];
    }
    return file;
  }

  private save(): void {
    try {
      writeAtomic(this.path, `${JSON.stringify(this.record, null, 2)}\n`, 0o600);
    } catch {
      this.log(`saving ${this.path} failed, so these notices may repeat after a restart`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
