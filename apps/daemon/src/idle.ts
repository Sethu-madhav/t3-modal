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

/**
 * How long a look at T3's database waits on a lock T3 holds, as during a checkpoint. The wait
 * blocks the daemon, so it is short.
 */
const DB_BUSY_MS = 1_000;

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
  activeProviderThreadId?: string | null;
  delegatedFrom?: unknown;
  pendingRuntimeRequest?: { id: string; kind?: string; blocking?: boolean; userOnly?: boolean } | null;
};

type BackgroundTask = { taskId: string; kind?: string; childThreadId?: string | null; awaited?: boolean };

/** Work a thread holds up: a task from a list, or a row from T3's database. */
type Work = { kind?: string | null; childThreadId?: string | null };

/** Request kinds T3 settles itself, so nobody is waited on. The SQL here gets them as a parameter. */
const SELF_SETTLED = ["auth_refresh", "dynamic_tool_call"];
const SELF_SETTLED_JSON = JSON.stringify(SELF_SETTLED);

/** A subagent or a delegated thread, whose questions go to the agent that started it. */
const delegated = (thread: ShellThread) => thread.lineage?.relationshipToParent === "subagent" || thread.delegatedFrom != null;

/**
 * Whether the thread's run stopped at a prompt only a person answers: an approval, or a question it
 * can't go on past. T3 marks the other questions `blocking: false`, because the run works past
 * them. Nobody should pay while a person is away, so such a run doesn't hold the machine.
 */
function waitsOnPerson(thread: ShellThread): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request == null || request.blocking === false) return false;
  if (SELF_SETTLED.includes(request.kind ?? "")) return false;
  // A delegated thread's question goes to an agent, here or on another machine. T3 marks a secret
  // or link card userOnly, because it goes to a person even there.
  return !(delegated(thread) && request.kind === "user_input" && request.userOnly !== true);
}

/**
 * Work beside a prompt, per waiting thread: a command, a tool or a subagent still running in any run
 * but a rolled-back one, less the tool a prompt holds up and less a persistent tool, which never
 * ends. A prompt holds up the tool its node hangs under, or the tool in its provider turn with the
 * same native id. Only a pending prompt that stops its run until a person answers holds a tool up:
 * blocking, not one T3 settles, and in a delegated thread not a question, which an agent answers.
 * A subagent always counts, since the prompt may be its own while its parent works on. Then the
 * tasks in the provider thread's roster, as Claude's background commands, less a pull-request watch
 * nothing awaits. And a row unless the shell's prompt still stops the thread's active run: a
 * pending runtime request there, or a secret card waiting there. A link card's agent asked without
 * waiting, so it works on. With no active run, = never matches, so the run row comes back. T3's shell lists none of this while a run is active, so it comes from
 * T3's database. ?1 is the waiting threads and ?2 SELF_SETTLED, both JSON. The text has no
 * substitutions, so the real-Modal test runs it as written against T3's real database.
 */
const WORK_BESIDE_PROMPT = `WITH waiting(thread_id, provider_thread_id, run_id, request_id, delegated) AS (
    SELECT json_extract(value, '$.id'), json_extract(value, '$.activeProviderThreadId'),
      json_extract(value, '$.activeRunId'), json_extract(value, '$.requestId'), json_extract(value, '$.delegated')
    FROM json_each(?1)
  )
  SELECT waiting.thread_id AS threadId, item.type AS kind,
    json_extract(item.payload_json, '$.childThreadId') AS childThreadId
  FROM waiting
  JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = waiting.thread_id
  LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
  WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
    AND item.status IN ('pending', 'running', 'waiting')
    AND run.status IS NOT 'rolled_back'
    AND json_extract(item.payload_json, '$.input.persistent') IS NOT 1
    AND (item.type = 'subagent' OR NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
      JOIN orchestration_v2_projection_nodes AS gate ON gate.node_id = request.node_id
      WHERE request.thread_id = waiting.thread_id AND request.status = 'pending'
        AND request.kind NOT IN (SELECT value FROM json_each(?2))
        AND json_extract(request.payload_json, '$.responseCapability.type') IN ('live', 'not_resumable')
        AND (waiting.delegated IS NOT 1 OR request.kind <> 'user_input')
        AND (gate.parent_node_id = item.node_id
          OR request.provider_turn_id = item.provider_turn_id
            AND json_extract(request.payload_json, '$.nativeRequestRef.nativeId')
              = json_extract(item.payload_json, '$.nativeItemRef.nativeId'))
    ))
  UNION ALL
  SELECT waiting.thread_id, json_extract(task.value, '$.kind'), json_extract(task.value, '$.childThreadId')
  FROM waiting
  JOIN orchestration_v2_projection_provider_threads AS roster
    ON roster.thread_id = waiting.thread_id
    AND roster.provider_thread_id = COALESCE(waiting.provider_thread_id, roster.provider_thread_id)
  JOIN json_each(roster.payload_json, '$.pendingBackgroundTasks') AS task
  WHERE json_type(roster.payload_json, '$.pendingBackgroundTasks') = 'array'
    AND (substr(json_extract(task.value, '$.taskId'), 1, 19) IS NOT 'pull-request-watch:'
      OR json_extract(task.value, '$.awaited') IS 1)
  UNION ALL
  SELECT waiting.thread_id, 'run', NULL
  FROM waiting
  WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
      JOIN orchestration_v2_projection_nodes AS gate ON gate.node_id = request.node_id
      WHERE request.runtime_request_id = waiting.request_id AND request.status = 'pending'
        AND gate.run_id = waiting.run_id
    ) AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS card
      WHERE card.turn_item_id = waiting.request_id AND card.type = 'secret_request'
        AND card.status = 'waiting' AND card.run_id = waiting.run_id
    )`;

/**
 * T3's database for one tick. It opens read-only at the first use, after T3's shell answered, and
 * closes when the tick ends, so the daemon never holds a lock T3 could meet. All reads share one
 * transaction, which takes its snapshot at the first read. A lock T3 holds waits up to DB_BUSY_MS
 * there and throws, and then every later use in the tick throws the same error at once. So a lock
 * stalls a tick for 1 s at most.
 */
function tickDatabase(path: string) {
  let db: DatabaseSync | null = null;
  let error: unknown = null;
  return {
    get(): DatabaseSync {
      if (error !== null) throw error;
      if (db === null) {
        try {
          db = new DatabaseSync(path, { readOnly: true, timeout: DB_BUSY_MS });
          db.exec("BEGIN");
          db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
        } catch (e) {
          db?.close();
          db = null;
          error = e;
          throw e;
        }
      }
      return db;
    },
    close(): void {
      db?.close();
    },
  };
}
type TickDatabase = ReturnType<typeof tickDatabase>;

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
  /** Incremented on every touch or hold, so the sleep state machine detects use even on a frozen clock. */
  let useSeq = 0;
  let working = { threads: 0, subagents: 0, waiting: 0 };
  const agentsWorking = () => working.threads + working.subagents > 0;
  /** When the agent check started failing, on the monotonic clock, or null while it works. */
  let unknownSince: number | null = null;
  /** T3 boots after the daemon. Until T3 first answers, no agent can be mid-turn on it. */
  let t3Answered = false;
  const unknownBusy = (mono: number) => unknownSince !== null && mono - unknownSince < UNKNOWN_BUSY_MS;

  /** Last time an agent, a person or a keep-awake used the machine, on the monotonic clock. */
  let lastUsedAt = opts.monotonic();

  /** Keeps the machine up and restarts the idle time. */
  function hold(): void {
    useSeq++;
    lastActivityAt = opts.monotonic();
  }

  /** Someone uses the machine: it stays up, and CPU load may hold it up again. */
  function touch(): void {
    lastUsedAt = opts.monotonic();
    hold();
  }

  /**
   * Last time a person used the machine, on the monotonic clock. Unlike the idle time, an agent, a
   * keep-awake in force or due work doesn't restart it. The rollover from 23 hours waits on it (§9.6).
   */
  let lastPersonAt = opts.monotonic();

  function personUse(): void {
    lastPersonAt = opts.monotonic();
    touch();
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
  const cpuBusy = (mono: number) => cpuLoad > CPU_BUSY_CORES && mono - lastUsedAt < CPU_HOLD_MS;

  /** T3's read-only token, which provisioning writes. Null until then. */
  function t3Token(): string | null {
    try {
      const token = (JSON.parse(readFileSync(opts.configPath, "utf8")) as { t3Token?: unknown }).t3Token;
      return typeof token === "string" && token !== "" ? token : null;
    } catch {
      return null;
    }
  }

  /** Agent runs in flight, from T3's shell, and from T3's database for runs at a prompt. */
  async function checkWorking(t3db: TickDatabase) {
    const token = t3Token();
    if (token === null) throw new Error("agents unknown: no T3 token yet");
    const res = await fetch(new URL("/api/orchestration/shell", opts.t3Url), {
      headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`shell snapshot: HTTP ${res.status}`);
    const threads = ((await res.json()) as { threads?: unknown }).threads;
    // An answer without the list, as from a proxy or a T3 that is starting, tells nothing.
    if (!Array.isArray(threads)) throw new Error("shell snapshot: no threads list");
    // A subagent T3 runs as its own thread here counts by its own state. A provider's own
    // background agent shows no runs of its own, so it holds the machine through its parent.
    const shell = threads as ShellThread[];
    const here = new Set(shell.filter((t) => t.creationSource !== "provider").map((t) => t.id));
    const ownWork = (work: Work) => !(work.kind === "subagent" && here.has(work.childThreadId ?? ""));
    // T3 lists a watched pull request as a task. It holds the machine only while T3 awaits its checks.
    const holds = (task: BackgroundTask) => ownWork(task) && !(task.taskId.startsWith("pull-request-watch:") && task.awaited !== true);
    // A pending request alone is no run. One left after a restart has none.
    const running = (t: ShellThread) => t.activeRunId != null || t.activityRunStatus != null || LIVE_STATUSES.has(t.status ?? "");
    const waiting = shell.filter((t) => running(t) && waitsOnPerson(t));
    const besidePrompt = workingBesidePrompt(waiting, ownWork, t3db);
    const live = shell.filter(
      (t) => (t.pendingBackgroundTasks ?? []).some(holds) || (running(t) && (!waiting.includes(t) || besidePrompt.has(t.id))),
    );
    const subagents = live.filter((t) => t.lineage?.relationshipToParent === "subagent").length;
    return { threads: live.length - subagents, subagents, waiting: waiting.length };
  }

  const workCheck = failures(opts.log);
  /**
   * The ids of the waiting threads whose run works on beside the prompt. If T3's database can't
   * say, all of them, so no run is cut off.
   */
  function workingBesidePrompt(waiting: ShellThread[], ownWork: (work: Work) => boolean, t3db: TickDatabase): Set<string> {
    if (waiting.length === 0) return new Set();
    try {
      const threads = waiting.map((t) => ({
        id: t.id,
        activeProviderThreadId: t.activeProviderThreadId ?? null,
        activeRunId: t.activeRunId ?? null,
        requestId: t.pendingRuntimeRequest?.id ?? null,
        delegated: delegated(t),
      }));
      const rows = t3db.get().prepare(WORK_BESIDE_PROMPT).all(JSON.stringify(threads), SELF_SETTLED_JSON) as (Work & { threadId: string })[];
      workCheck.worked();
      return new Set(rows.filter(ownWork).map((r) => r.threadId));
    } catch (e) {
      workCheck.failed(`background work unavailable: ${e instanceof Error ? e.message : String(e)}`);
      return new Set(waiting.map((t) => t.id));
    }
  }

  const agentCheck = failures(opts.log);
  const stateCheck = failures(opts.log);

  async function refreshWorking(t3db: TickDatabase): Promise<void> {
    try {
      working = await checkWorking(t3db);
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
  /** When T3 next starts work on its own, ms since epoch, or null for never, as of the last good look. */
  let nextDueAt: number | null = null;
  /** nextDueAt, unless it is OVERDUE_MS past, as it gets while T3's database can't be read. */
  const dueAt = (now: number) => (nextDueAt !== null && now - nextDueAt < OVERDUE_MS ? nextDueAt : null);
  const dueSoon = (now: number) => {
    const at = dueAt(now);
    return at !== null && at - now < DUE_SOON_MS;
  };

  /**
   * Reads T3's database. It sets nextDueAt and says whether a person acted since the last look. A
   * lock T3 holds throws here, which leaves nextDueAt and the event cursor as they were. Past the
   * tick's first read no read meets a lock, so a due-time read that fails means a table this T3
   * version lacks or a row it can't parse, and only that source drops out.
   */
  function readT3State(now: number, t3db: TickDatabase): boolean {
    const db = t3db.get();
    let personActed = false;
    if (eventCursor === null) {
      eventCursor = Number((db.prepare("SELECT MAX(sequence) AS s FROM orchestration_events").get()?.s as number | null) ?? 0);
    } else {
      // A person answering a prompt acts too. A question an agent answers counts the same.
      const events = db
        .prepare(
          `SELECT MAX(sequence) AS last, SUM(event_type IN (${PERSON_EVENTS.map(() => "?").join(",")})
             OR event_type = 'runtime-request.updated' AND CASE WHEN json_valid(payload_json) THEN
               json_extract(payload_json, '$.status') = 'resolved'
                 AND json_extract(payload_json, '$.kind') NOT IN (SELECT value FROM json_each(?)) END) AS person
           FROM orchestration_events WHERE sequence > ?`,
        )
        .get(...PERSON_EVENTS, SELF_SETTLED_JSON, eventCursor);
      eventCursor = (events?.last as number | null) ?? eventCursor;
      personActed = Number(events?.person ?? 0) > 0;
    }

    const times = (sql: string, ...params: number[]) => {
      try {
        return db
          .prepare(sql)
          .all(...params)
          .map((r) => (typeof r.t === "string" ? Date.parse(r.t) : Number(r.t ?? NaN)));
      } catch {
        return [];
      }
    };
    const recovering = `FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`;
    const due = [
      // Parsed here, not compared as text, because T3's expanded years sort first as text.
      ...times(`SELECT next_run_at AS t FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'`),
      // A webhook stuck past its time must not hide a later one, so MIN skips it.
      ...times(`SELECT MIN(due_at) AS t FROM scheduled_task_webhook_pending WHERE state = 'pending' AND due_at > ?`, now - OVERDUE_MS),
      ...times(`SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS t ${recovering}`),
      ...times(`SELECT json_extract(payload_json, '$.snoozedUntil') AS t ${recovering}`),
    ].filter((t) => Number.isFinite(t) && now - t < OVERDUE_MS);
    nextDueAt = due.length > 0 ? Math.min(...due) : null;
    return personActed;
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
  const keptAwake = (now: number) => now < keepAwakeUntil;

  function saveKeepAwake(until: number): void {
    keepAwakeUntil = until;
    try {
      writeFileSync(opts.keepAwakePath, `${keepAwakeUntil} ${opts.bootId}`);
    } catch (e) {
      opts.log(`keep-awake not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  sampleCpu();
  /** The sandbox's start time, ms since epoch. Updated on a memory restore (§4.4). */
  let startedAt = opts.startedAt;
  /** The last wall-clock read, to spot a resume. */
  let lastSeenAt = opts.clock();

  /**
   * The wall clock, after handling a resume. A read more than RESUMED_GAP_MS after the last means
   * the machine was frozen. Then the keep-awake ends, the resume counts as use, and the CPU average
   * starts over, because the counters across the freeze say nothing about load now. Every entry
   * point calls this first, so none acts on state from before the freeze.
   */
  function wallClock(): number {
    const now = opts.clock();
    if (now - lastSeenAt > RESUMED_GAP_MS) {
      opts.log(`resumed after ${Math.round((now - lastSeenAt) / 1000)} s, keep-awake ended`);
      saveKeepAwake(0);
      cpuLoad = 0;
      cpuPrev = null;
      personUse();
    }
    lastSeenAt = now;
    return now;
  }

  /** Keeps the machine awake for minutes, until the sandbox ends for null, or ends a keep-awake for 0. */
  function keepAwake(minutes: number | null): void {
    const now = wallClock();
    saveKeepAwake(minutes === null ? Infinity : minutes > 0 ? now + minutes * 60_000 : 0);
    if (minutes !== 0) personUse();
  }

  function activity(): void {
    wallClock();
    personUse();
  }

  /**
   * The controller restored this machine from a memory snapshot into a new sandbox (§4.4). Updates
   * startedAt so an indefinite keep-awake tracks the new 24-hour sandbox lifetime, and resets
   * pre-sleep idle state even when the sleep was shorter than RESUMED_GAP_MS.
   */
  function restored(newStartedAt: number): void {
    startedAt = newStartedAt;
    lastSeenAt = opts.clock();
    saveKeepAwake(0);
    cpuLoad = 0;
    cpuPrev = null;
    personUse();
  }

  /**
   * What the heartbeat tells the controller. JSON has no Infinity, so until the sandbox ends goes as
   * its last moment.
   */
  function schedule() {
    const now = wallClock();
    return { nextDueAt: dueAt(now), keepAwakeUntil: keepAwakeUntil === Infinity ? startedAt + SANDBOX_LIFETIME_MS : keepAwakeUntil };
  }

  async function tick(): Promise<void> {
    const now = wallClock();
    // A keep-awake in force when the tick starts counts, even if it ends while T3 answers.
    const kept = keptAwake(now);
    sampleCpu();
    const t3db = tickDatabase(opts.dbPath);
    let personActed = false;
    try {
      // A freeze during this await is handled by the next entry point, which acts the same.
      await refreshWorking(t3db);
      try {
        personActed = readT3State(now, t3db);
        stateCheck.worked();
      } catch (e) {
        stateCheck.failed(`T3 state unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      t3db.close();
    }
    // A person who writes while an agent works is present too, so this comes first.
    if (personActed) return personUse();
    if (agentsWorking()) return touch();
    if (kept) return touch();
    const mono = opts.monotonic();
    if (cpuBusy(mono)) return hold();
    if (dueSoon(now)) return hold();
  }

  function status(): IdleStatus {
    const now = wallClock();
    const mono = opts.monotonic();
    const cpu = cpuBusy(mono);
    const unknown = unknownBusy(mono);
    const kept = keptAwake(now);
    const due = dueSoon(now);
    return {
      busy: agentsWorking() || unknown || cpu || kept || due,
      cpuBusy: cpu,
      agentsUnknown: unknown,
      workingThreads: working.threads,
      workingSubagents: working.subagents,
      waitingThreads: working.waiting,
      keepAwakeForever: keepAwakeUntil === Infinity,
      keepAwakeSecs: kept && Number.isFinite(keepAwakeUntil) ? Math.ceil((keepAwakeUntil - now) / 1000) : 0,
      idleSecs: Math.floor((mono - lastActivityAt) / 1000),
      nextDueAt: dueAt(now),
      workDue: due,
    };
  }

  function idleMs(): number {
    wallClock();
    return opts.monotonic() - lastActivityAt;
  }

  /** How long since a person last used the machine, on the monotonic clock. */
  function personIdleMs(): number {
    wallClock();
    return opts.monotonic() - lastPersonAt;
  }

  function activitySeq(): number {
    wallClock();
    return useSeq;
  }

  return { tick, status, activity, keepAwake, schedule, restored, idleMs, activitySeq, resetIdle: hold, startedAt: () => startedAt, personIdleMs };
}
