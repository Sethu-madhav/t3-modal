/**
 * The daemon's idle tracker (implementation.md §7.3). It decides whether the machine is busy, which
 * means something holds it awake, and how long it has been idle. It follows t3boat's watchdog.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type IdleOptions = {
  /** Wall clock, ms since epoch. */
  clock: () => number;
  /** Monotonic clock in ms. It pauses during a memory sleep, so idle time never counts a sleep. */
  monotonic: () => number;
  /** T3's origin on this machine. */
  t3Url: string;
  /** The daemon's config file, which holds T3's read-only token as `t3Token` once provisioned. */
  configPath: string;
  /** T3's database, statev2.sqlite. */
  dbPath: string;
  /** The text of /proc/stat. */
  readProcStat: () => string;
  cpuCount: number;
  /** Where a keep-awake is kept, so it outlives a daemon restart on the same boot. */
  keepAwakePath: string;
  /** This boot's id. A keep-awake from another boot is void. */
  bootId: string;
  /** When this sandbox started, ms since epoch. */
  startedAt: number;
  log: (line: string) => void;
};

export type IdleStatus = {
  busy: boolean;
  cpuBusy: boolean;
  agentsUnknown: boolean;
  workingThreads: number;
  workingSubagents: number;
  waitingThreads: number;
  keepAwakeForever: boolean;
  keepAwakeSecs: number;
  idleSecs: number;
  nextDueAt: number | null;
  workDue: boolean;
};

export type Idle = ReturnType<typeof createIdle>;

/** Statuses of a thread whose run is in flight. */
const LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
/**
 * While T3 doesn't answer, an agent might be mid-turn, so the machine counts as busy. Only this long,
 * so a broken T3 can't keep the machine billing.
 */
export const UNKNOWN_BUSY_MS = 30 * 60_000;

/**
 * A build or job started outside an agent turn shows as CPU load, and an idle dev server doesn't.
 * Counted in cores, so a single-threaded build counts on any size, and averaged over about 30 s,
 * so a short spike doesn't count. It holds the machine for at most CPU_HOLD_MS after the last use,
 * so a busy dev server or a stray loop can't keep it billing. Longer jobs take a keep-awake.
 */
export const CPU_BUSY_CORES = 0.5;
export const CPU_HOLD_MS = 30 * 60_000;

/**
 * A tick this late on the wall clock means the machine was frozen, as in a memory sleep. Ticks
 * come every 5 s, and T3's check takes at most 10 s.
 */
export const RESUMED_GAP_MS = 30_000;

/** No sandbox lives longer than Modal's 24-hour limit. */
const SANDBOX_LIFETIME_MS = 24 * 60 * 60_000;

/**
 * Work T3 starts on its own at a set time: an automation, a webhook run it held back, an agent
 * resuming after a usage limit. Due this soon, the machine waits for it instead of sleeping and
 * waking again. Overdue this long, it isn't coming, because T3 runs due work within seconds, or
 * the time stayed behind in T3's rows after it ran.
 */
export const DUE_SOON_MS = 5 * 60_000;
export const OVERDUE_MS = 2 * 60_000;

/**
 * Events only a person causes, from any client: T3 Code through t3modal, and also a phone or
 * another computer through T3 Connect, which t3modal never sees.
 */
const PERSON_EVENTS = [
  "thread.created",
  "thread.visit-recorded",
  "thread.visited",
  "thread.marked-unread",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.tags-updated",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
];

type ShellThread = {
  id: string;
  status?: string;
  activeRunId?: string | null;
  activityRunStatus?: string | null;
  lineage?: { relationshipToParent?: string | null } | null;
  creationSource?: string;
  pendingBackgroundTasks?: BackgroundTask[];
};

type BackgroundTask = { taskId: string; kind?: string; childThreadId?: string | null; awaited?: boolean };

/** Logs each failure once, until its message changes or the thing works again. */
function failures(log: (line: string) => void) {
  let last: string | null = null;
  return {
    failed(message: string) {
      if (message !== last) log(message);
      last = message;
    },
    worked() {
      last = null;
    },
  };
}

export function createIdle(opts: IdleOptions) {
  /** Last time anything held the machine up, on the monotonic clock. The idle time counts from here. */
  let lastActivityAt = opts.monotonic();
  let working = { threads: 0, subagents: 0, waiting: 0 };
  const agentsWorking = () => working.threads + working.subagents > 0;
  /** When the agent check started failing, on the monotonic clock, or null while it works. */
  let unknownSince: number | null = null;
  /** T3 boots after the daemon. Until T3 first answers, no agent can be mid-turn on it. */
  let t3Answered = false;
  const unknownBusy = () => unknownSince !== null && opts.monotonic() - unknownSince < UNKNOWN_BUSY_MS;
  const agentsBusy = () => agentsWorking() || unknownBusy();

  /** Last time an agent, a person or a keep-awake used the machine, on the monotonic clock. */
  let lastUsedAt = opts.monotonic();

  /** Keeps the machine up and restarts the idle time. */
  function hold(): void {
    lastActivityAt = opts.monotonic();
  }

  /** Someone uses the machine: it stays up, and CPU load may hold it up again. */
  function touch(): void {
    lastUsedAt = opts.monotonic();
    hold();
  }

  /** Busy and total jiffies across all cores since boot, from the first line of /proc/stat. */
  function readCpu() {
    const fields = opts.readProcStat().split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
    const idle = fields[3] + (fields[4] ?? 0);
    const total = fields.reduce((a, b) => a + b, 0);
    return { busy: total - idle, total };
  }
  const cpuCheck = failures(opts.log);
  /** Cores in use, averaged. */
  let cpuLoad = 0;
  let cpuPrev: { busy: number; total: number } | null = null;
  function sampleCpu(): void {
    try {
      const now = readCpu();
      if (cpuPrev !== null) {
        const total = now.total - cpuPrev.total;
        const usage = total > 0 ? ((now.busy - cpuPrev.busy) / total) * opts.cpuCount : 0;
        cpuLoad = cpuLoad * 0.8 + usage * 0.2;
      }
      cpuPrev = now;
      cpuCheck.worked();
    } catch (e) {
      cpuCheck.failed(`CPU load unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const cpuBusy = () => cpuLoad > CPU_BUSY_CORES && opts.monotonic() - lastUsedAt < CPU_HOLD_MS;

  /** T3's read-only token, which provisioning writes. Null until then. */
  function t3Token(): string | null {
    try {
      const token = (JSON.parse(readFileSync(opts.configPath, "utf8")) as { t3Token?: unknown }).t3Token;
      return typeof token === "string" && token !== "" ? token : null;
    } catch {
      return null;
    }
  }

  /** Agent runs in flight, from T3's shell. */
  async function checkWorking() {
    const token = t3Token();
    if (token === null) throw new Error("agents unknown: no T3 token yet");
    const res = await fetch(new URL("/api/orchestration/shell", opts.t3Url), {
      headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`shell snapshot: HTTP ${res.status}`);
    const threads = ((await res.json()) as { threads?: ShellThread[] }).threads ?? [];
    // A subagent T3 runs as its own thread here counts by its own state. A provider's own
    // background agent shows no runs of its own, so it holds the machine through its parent.
    const here = new Set(threads.filter((t) => t.creationSource !== "provider").map((t) => t.id));
    const ownWork = (task: BackgroundTask) => !(task.kind === "subagent" && here.has(task.childThreadId ?? ""));
    // T3 lists a watched pull request as a task. It holds the machine only while T3 awaits its checks.
    const holds = (task: BackgroundTask) => ownWork(task) && !(task.taskId.startsWith("pull-request-watch:") && task.awaited !== true);
    const running = (t: ShellThread) => t.activeRunId != null || t.activityRunStatus != null || LIVE_STATUSES.has(t.status ?? "");
    const live = threads.filter((t) => (t.pendingBackgroundTasks ?? []).some(holds) || running(t));
    const subagents = live.filter((t) => t.lineage?.relationshipToParent === "subagent").length;
    return { threads: live.length - subagents, subagents, waiting: 0 };
  }

  const agentCheck = failures(opts.log);
  const stateCheck = failures(opts.log);

  async function refreshWorking(): Promise<void> {
    try {
      working = await checkWorking();
      agentCheck.worked();
      unknownSince = null;
      t3Answered = true;
    } catch (e) {
      working = { threads: 0, subagents: 0, waiting: 0 };
      if (t3Answered) unknownSince ??= opts.monotonic();
      agentCheck.failed(e instanceof Error ? e.message : String(e));
    }
  }

  /** The last orchestration event looked at, or null before the first look. */
  let eventCursor: number | null = null;
  /** When T3 next starts work on its own, ms since epoch, or null for never. */
  let nextDueAt: number | null = null;
  const dueSoon = () => nextDueAt !== null && nextDueAt - opts.clock() < DUE_SOON_MS;

  /**
   * Reads T3's database. It sets nextDueAt and says whether a person acted since the last look. It
   * opens the database read-only and closes it before returning, so the daemon never holds a lock
   * T3 could meet. A table this T3 version lacks has nothing due.
   */
  function readT3State(): boolean {
    const db = new DatabaseSync(opts.dbPath, { readOnly: true });
    try {
      const times = (sql: string) => {
        try {
          return db.prepare(sql).all().map((r) => (typeof r.t === "string" ? Date.parse(r.t) : Number(r.t ?? NaN)));
        } catch {
          return [];
        }
      };
      const recovering = `FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`;
      const now = opts.clock();
      const due = [
        // Parsed here, not compared as text, because T3's expanded years sort first as text.
        ...times(`SELECT next_run_at AS t FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'`),
        ...times(`SELECT MIN(due_at) AS t FROM scheduled_task_webhook_pending WHERE state = 'pending'`),
        ...times(`SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS t ${recovering}`),
        ...times(`SELECT json_extract(payload_json, '$.snoozedUntil') AS t ${recovering}`),
      ].filter((t) => Number.isFinite(t) && now - t < OVERDUE_MS);
      nextDueAt = due.length > 0 ? Math.min(...due) : null;

      if (eventCursor === null) {
        eventCursor = Number((db.prepare("SELECT MAX(sequence) AS s FROM orchestration_events").get()?.s as number | null) ?? 0);
        return false;
      }
      const events = db
        .prepare(
          `SELECT MAX(sequence) AS last, SUM(event_type IN (${PERSON_EVENTS.map(() => "?").join(",")})) AS person
           FROM orchestration_events WHERE sequence > ?`,
        )
        .get(...PERSON_EVENTS, eventCursor);
      eventCursor = (events?.last as number | null) ?? eventCursor;
      return Number(events?.person ?? 0) > 0;
    } finally {
      db.close();
    }
  }

  /**
   * No sleep before this, ms since epoch, on this machine's wall clock. Infinity holds it until the
   * sandbox ends. It is kept on disk with the boot id, so it outlives a daemon restart, and a new
   * boot voids it.
   */
  let keepAwakeUntil = (() => {
    try {
      const [until, boot] = readFileSync(opts.keepAwakePath, "utf8").split(" ");
      return boot === opts.bootId ? Number(until) || 0 : 0;
    } catch {
      return 0;
    }
  })();
  const keptAwake = () => opts.clock() < keepAwakeUntil;

  /** Keeps the machine awake for minutes, until the sandbox ends for null, or ends a keep-awake for 0. */
  function keepAwake(minutes: number | null): void {
    keepAwakeUntil = minutes === null ? Infinity : minutes > 0 ? opts.clock() + minutes * 60_000 : 0;
    try {
      writeFileSync(opts.keepAwakePath, `${keepAwakeUntil} ${opts.bootId}`);
    } catch (e) {
      opts.log(`keep-awake not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (minutes !== 0) touch();
  }

  /** What the heartbeat tells the controller. JSON has no Infinity, so until the sandbox ends goes as its last moment. */
  function schedule() {
    return { nextDueAt, keepAwakeUntil: keepAwakeUntil === Infinity ? opts.startedAt + SANDBOX_LIFETIME_MS : keepAwakeUntil };
  }

  sampleCpu();
  let lastTickAt = opts.clock();

  async function tick(): Promise<void> {
    const now = opts.clock();
    if (now - lastTickAt > RESUMED_GAP_MS) {
      opts.log(`resumed after ${Math.round((now - lastTickAt) / 1000)} s, keep-awake ended`);
      keepAwake(0);
      touch();
    }
    lastTickAt = now;
    sampleCpu();
    await refreshWorking();
    let personActed = false;
    try {
      personActed = readT3State();
      stateCheck.worked();
    } catch (e) {
      stateCheck.failed(`T3 state unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (agentsWorking()) return touch();
    if (personActed) return touch();
    if (keptAwake()) return touch();
    if (cpuBusy()) return hold();
    if (dueSoon()) return hold();
  }

  function status(): IdleStatus {
    return {
      busy: agentsBusy() || cpuBusy() || keptAwake() || dueSoon(),
      cpuBusy: cpuBusy(),
      agentsUnknown: unknownBusy(),
      workingThreads: working.threads,
      workingSubagents: working.subagents,
      waitingThreads: working.waiting,
      keepAwakeForever: keepAwakeUntil === Infinity,
      keepAwakeSecs: Number.isFinite(keepAwakeUntil) ? Math.max(0, Math.ceil((keepAwakeUntil - opts.clock()) / 1000)) : 0,
      idleSecs: Math.floor((opts.monotonic() - lastActivityAt) / 1000),
      nextDueAt,
      workDue: dueSoon(),
    };
  }

  return { tick, status, activity: touch, keepAwake, schedule };
}
