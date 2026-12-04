import assert from "node:assert/strict";
import { existsSync, renameSync } from "node:fs";
import { after as afterAll, test } from "node:test";
import { cleanUp, fakeDatabase, idleThread, runningThread, T0, T3_TOKEN, tempDir, tracker } from "./testkit.ts";

type Db = ReturnType<typeof fakeDatabase>;

afterAll(cleanUp);

test("a machine with no agent, no person and no CPU load is idle, and its idle time grows", async () => {
  const { idle, after } = await tracker();

  await after(5_000);
  await after(5_000);

  const s = idle.status();
  assert.equal(s.busy, false);
  assert.equal(s.idleSecs, 10);
  assert.equal(s.workingThreads, 0);
  assert.equal(s.agentsUnknown, false);
  assert.equal(s.cpuBusy, false);
  assert.equal(s.workDue, false);
  assert.equal(s.nextDueAt, null);
});

test("a thread with a running turn makes the machine busy, and it is idle again once the turn ends", async () => {
  const { idle, t3, after } = await tracker();
  await after(60_000);
  t3.threads = [runningThread("thread-1"), idleThread("thread-2")];

  await after(5_000);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().workingThreads, 1);
  assert.equal(idle.status().idleSecs, 0);
  assert.equal(t3.seen.at(-1)?.authorization, `Bearer ${T3_TOKEN}`);
  assert.equal(t3.seen.at(-1)?.["x-t3-orchestration-protocol"], "2");

  t3.threads = [idleThread("thread-1"), idleThread("thread-2")];
  await after(5_000);
  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().workingThreads, 0);
  assert.equal(idle.status().idleSecs, 5);
});

test("a running subagent thread counts under workingSubagents, not workingThreads", async () => {
  const { idle, t3, after } = await tracker();
  t3.threads = [runningThread("parent"), runningThread("child", { lineage: { relationshipToParent: "subagent" } })];

  await after(5_000);

  assert.equal(idle.status().workingThreads, 1);
  assert.equal(idle.status().workingSubagents, 1);
});

test("a pending background task holds the machine, but not an unawaited pull request watch or a subagent that runs here", async () => {
  const { idle, t3, after } = await tracker();
  const task = (taskId: string, extra = {}) => ({ taskId, kind: "command", ...extra });

  t3.threads = [idleThread("a", { pendingBackgroundTasks: [task("cmd-1")] })];
  await after(5_000);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().workingThreads, 1);

  t3.threads = [
    idleThread("a", {
      pendingBackgroundTasks: [task("pull-request-watch:42", { awaited: false }), task("sub-1", { kind: "subagent", childThreadId: "child" })],
    }),
    idleThread("child", { lineage: { relationshipToParent: "subagent" } }),
  ];
  await after(5_000);
  assert.equal(idle.status().busy, false);

  // Only a subagent task hands its work to a thread here.
  t3.threads = [idleThread("a", { pendingBackgroundTasks: [task("cmd-2", { childThreadId: "b" })] }), idleThread("b")];
  await after(5_000);
  assert.equal(idle.status().busy, true);

  t3.threads = [idleThread("a", { pendingBackgroundTasks: [task("pull-request-watch:42", { awaited: true })] })];
  await after(5_000);
  assert.equal(idle.status().busy, true);

  // A subagent T3 started for a provider has no runs of its own here, so its task holds the parent.
  t3.threads = [
    idleThread("a", { pendingBackgroundTasks: [task("sub-1", { kind: "subagent", childThreadId: "child" })] }),
    idleThread("child", { creationSource: "provider", lineage: { relationshipToParent: "subagent" } }),
  ];
  await after(5_000);
  assert.equal(idle.status().busy, true);
});

test("a failed check before T3's first good answer doesn't count as can't tell", async () => {
  const { idle, t3, after } = await tracker();
  t3.status = 503;

  await after(5_000);

  assert.equal(idle.status().agentsUnknown, false);
  assert.equal(idle.status().busy, false);
});

for (const [label, token] of [
  ["no config file", null],
  ["an empty token", ""],
] as const) {
  test(`with ${label}, T3 isn't asked`, async () => {
    const { t3, after } = await tracker({}, { token });

    await after(5_000);

    assert.equal(t3.seen.length, 0);
  });
}

test("with no T3 token yet, the check counts as T3 not having answered, and the failure is logged once", async () => {
  const { idle, t3, logs, after } = await tracker({}, { token: null });

  await after(5_000);
  await after(5_000);

  assert.equal(idle.status().agentsUnknown, false);
  assert.equal(idle.status().busy, false);
  assert.equal(t3.seen.length, 0);
  assert.equal(logs.filter((l) => l.includes("no T3 token")).length, 1);
});

test("after T3 has answered, a failed check keeps the machine busy for up to 30 minutes without restarting its idle time", async () => {
  const { idle, t3, logs, after } = await tracker();
  await after(5_000);
  t3.status = 500;

  await after(5_000);
  assert.deepEqual(logs, ["shell snapshot: HTTP 500"]);
  assert.equal(idle.status().agentsUnknown, true);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().idleSecs, 10);

  // Can't tell since the tick at 10 s. At 30 minutes after it, can't tell has run out.
  await after(30 * 60_000 - 1);
  assert.equal(idle.status().agentsUnknown, true);
  await after(1);
  assert.equal(idle.status().agentsUnknown, false);
  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().idleSecs, 1810);
});

test("an answer from T3 with no threads list counts as no answer", async () => {
  const { idle, t3, logs, after } = await tracker();
  await after(5_000);

  t3.body = { error: "upgrading" };
  await after(5_000);

  assert.equal(idle.status().agentsUnknown, true);
  assert.equal(idle.status().busy, true);
  assert.ok(logs.includes("shell snapshot: no threads list"), logs.join("\n"));
});

test("a failed check forgets the threads the last good check saw, so can't tell still runs out", async () => {
  const { idle, t3, after } = await tracker();
  t3.threads = [runningThread("thread-1")];
  await after(5_000);
  t3.status = 500;

  await after(5_000);
  assert.equal(idle.status().workingThreads, 0);
  await after(30 * MIN);
  assert.equal(idle.status().busy, false);
});

test("a good check ends can't tell", async () => {
  const { idle, t3, after } = await tracker();
  await after(5_000);
  t3.status = 500;
  await after(5_000);
  t3.status = 200;

  await after(5_000);
  assert.equal(idle.status().agentsUnknown, false);

  // A later failure, from the tick at 20 s, starts a new 30 minutes. At 30 min 15 s the first
  // failure would be over 30 minutes old.
  t3.status = 500;
  await after(30 * 60_000);
  assert.equal(idle.status().agentsUnknown, true);
});

test("a person's event in T3's database restarts the idle time, other events don't, and the first look skips older events", async () => {
  const { idle, db, after } = await tracker();
  db.event("thread.created");
  await after(60_000);
  assert.equal(idle.status().idleSecs, 60);

  db.event("thread.message-sent");
  await after(5_000);
  assert.equal(idle.status().idleSecs, 65);

  db.event("thread.visited");
  await after(5_000);
  assert.equal(idle.status().idleSecs, 0);
  assert.equal(idle.status().busy, false);

  await after(5_000);
  assert.equal(idle.status().idleSecs, 5);
});

const MIN = 60_000;
/** The wall clock at a tracker's first tick after 5 s. */
const W = T0 + 5_000;
const iso = (ms: number) => new Date(ms).toISOString();

for (const [source, fill] of [
  ["a scheduled task", (db: Db) => db.task("task-1", iso(W + 10 * MIN))],
  ["a held webhook", (db: Db) => db.webhook("delivery-1", W + 10 * MIN)],
  ["a usage limit's reset", (db: Db) => db.thread("t-1", { limitRecovery: { autoResume: true, resetAt: iso(W + 10 * MIN) } })],
  ["a snooze on a thread that resumes on its own", (db: Db) => db.thread("t-1", { limitRecovery: { autoResume: true }, snoozedUntil: iso(W + 10 * MIN) })],
] as const) {
  test(`nextDueAt comes from ${source}`, async () => {
    const { idle, db, after } = await tracker();
    fill(db);

    await after(5_000);

    assert.equal(idle.status().nextDueAt, W + 10 * MIN);
  });
}

test("nextDueAt is the earliest due time", async () => {
  const { idle, db, after } = await tracker();
  db.task("task-1", iso(W + 30 * MIN));
  db.task("task-2", iso(W + 20 * MIN));
  db.webhook("delivery-1", W + 40 * MIN);
  db.thread("t-1", { limitRecovery: { autoResume: true, resetAt: iso(W + 25 * MIN) } });

  await after(5_000);

  assert.equal(idle.status().nextDueAt, W + 20 * MIN);
});

test("nextDueAt skips work that is 2 minutes overdue, disabled, running, delivered, deleted or not resuming on its own", async () => {
  const { idle, db, after } = await tracker();
  db.task("overdue", iso(W - 2 * MIN));
  db.task("disabled", iso(W + MIN), { enabled: false });
  db.task("running", iso(W + MIN), { status: "running" });
  db.task("no-time", null);
  db.webhook("delivered", W + MIN, "delivered");
  db.webhook("never", Infinity);
  db.thread("deleted", { limitRecovery: { autoResume: true, resetAt: iso(W + MIN) } }, iso(W - MIN));
  db.thread("manual", { limitRecovery: { autoResume: false, resetAt: iso(W + MIN) }, snoozedUntil: iso(W + MIN) });

  await after(5_000);
  assert.equal(idle.status().nextDueAt, null);

  db.task("just-due", iso(W - 2 * MIN + 1));
  await after(0);
  assert.equal(idle.status().nextDueAt, W - 2 * MIN + 1);
});

test("a webhook stuck 2 minutes past its time doesn't hide a later one", async () => {
  const { idle, db, after } = await tracker();
  db.webhook("stuck", W - 2 * MIN);
  db.webhook("later", W + 10 * MIN);

  await after(5_000);
  assert.equal(idle.status().nextDueAt, W + 10 * MIN);

  db.webhook("just-due", W - 2 * MIN + 1);
  await after(0);
  assert.equal(idle.status().nextDueAt, W - 2 * MIN + 1);
});

test("a thread row that isn't JSON drops its query out, and the other due times and person events still count", async () => {
  const { idle, db, logs, after } = await tracker();
  db.task("task-1", iso(W + 10 * MIN));
  db.brokenThread("t-1");
  await after(5_000);
  assert.equal(idle.status().nextDueAt, W + 10 * MIN);

  db.event("thread.visited");
  await after(5_000);
  assert.equal(idle.status().idleSecs, 0);
  assert.equal(logs.some((l) => l.startsWith("T3 state unavailable")), false);
});

test("a table this T3 lacks has nothing due", async () => {
  const dir = tempDir();
  const db = fakeDatabase(dir, { scheduled: false, threads: false });
  db.webhook("delivery-1", W + 10 * MIN);
  const { idle, after } = await tracker({ dbPath: db.path });

  await after(5_000);

  assert.equal(idle.status().nextDueAt, W + 10 * MIN);
});

test("work due within 5 minutes holds the machine", async () => {
  const { idle, db, after } = await tracker();
  db.task("task-1", iso(W + 5 * MIN));

  await after(5_000);
  assert.equal(idle.status().workDue, false);
  assert.equal(idle.status().busy, false);

  await after(1);
  assert.equal(idle.status().workDue, true);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().idleSecs, 0);
});

test("a due time 2 minutes past is never due, even while T3's database can't be read", async () => {
  const { idle, db, after } = await tracker();
  db.task("task-1", iso(W + 4 * MIN));
  await after(5_000);
  assert.equal(idle.status().workDue, true);
  renameSync(db.path, `${db.path}.away`);

  await after(6 * MIN - 1);
  assert.equal(idle.status().nextDueAt, W + 4 * MIN);
  assert.equal(idle.status().workDue, true);

  await after(1);
  const s = idle.status();
  assert.equal(s.nextDueAt, null);
  assert.equal(s.workDue, false);
  assert.equal(s.busy, false);
  assert.equal(idle.schedule().nextDueAt, null);
});

test("while T3 holds its database locked, nextDueAt keeps its last value and no person event is lost", async () => {
  const { idle, db, logs, after } = await tracker();
  db.task("task-1", iso(W + 10 * MIN));
  await after(5_000);
  db.event("thread.visited");
  const unlock = db.lock();

  await after(5_000);
  assert.equal(idle.status().nextDueAt, W + 10 * MIN);
  assert.equal(idle.status().idleSecs, 10);
  assert.deepEqual(
    logs.filter((l) => l.startsWith("T3 state unavailable")),
    ["T3 state unavailable: database is locked"],
  );

  unlock();
  await after(5_000);
  assert.equal(idle.status().nextDueAt, W + 10 * MIN);
  assert.equal(idle.status().idleSecs, 0);
});

test("a lock T3 holds for under a second only delays the look", async () => {
  const { idle, db, logs, after } = await tracker();
  await after(5_000);
  db.task("task-1", iso(W + 10 * MIN));
  await db.lockFor(300);

  await after(5_000);

  assert.equal(idle.status().nextDueAt, W + 10 * MIN);
  assert.equal(logs.some((l) => l.startsWith("T3 state unavailable")), false);
});

test("an unreadable database is logged once, and the tick goes on", async () => {
  const dir = tempDir();
  const { idle, t3, logs, after } = await tracker({ dbPath: `${dir}/missing.sqlite` });
  t3.threads = [runningThread("thread-1")];

  await after(5_000);
  await after(5_000);

  assert.equal(idle.status().busy, true);
  assert.equal(logs.filter((l) => l.startsWith("T3 state unavailable")).length, 1);
  // T3 creates its own database. The daemon never does.
  assert.equal(existsSync(`${dir}/missing.sqlite`), false);
});

test("the daemon closes T3's database after each look, so T3 can checkpoint and remove its WAL", async () => {
  const { db, after } = await tracker();
  db.event("thread.created");
  await after(5_000);
  db.event("thread.visited");
  await after(5_000);

  // SQLite removes the WAL file when the last connection to the database closes.
  db.close();

  assert.equal(existsSync(`${db.path}-wal`), false);
});

test("CPU load above half a core, averaged over about 30 s, holds the machine, but a short spike doesn't", async () => {
  const { idle, cpu, after } = await tracker();
  cpu.cores = 1;

  // The average moves a fifth of the way to each tick's load: 0.2, 0.36, 0.488, then 0.59 cores.
  for (let i = 0; i < 3; i++) await after(5_000);
  assert.equal(idle.status().cpuBusy, false);
  assert.equal(idle.status().busy, false);

  await after(5_000);
  assert.equal(idle.status().cpuBusy, true);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().idleSecs, 0);
});

test("a tick with no CPU time passed since the last one keeps the CPU average", async () => {
  const { idle, cpu, after } = await tracker();
  cpu.cores = 2;
  await after(60_000);

  await idle.tick();

  assert.equal(idle.status().cpuBusy, true);
});

test("CPU load holds the machine for at most 30 minutes after the last use", async () => {
  const { idle, cpu, after } = await tracker();
  cpu.cores = 2;
  await after(5_000);
  await after(5_000);
  assert.equal(idle.status().cpuBusy, true);

  await after(30 * MIN - 10_000 - 1);
  assert.equal(idle.status().cpuBusy, true);
  await after(1);
  assert.equal(idle.status().cpuBusy, false);
  assert.equal(idle.status().busy, false);
});

test("an unreadable /proc/stat is logged once, and the tick goes on", async () => {
  const { idle, t3, logs, after } = await tracker({
    readProcStat: () => {
      throw new Error("ENOENT");
    },
  });
  t3.threads = [runningThread("thread-1")];

  await after(5_000);
  await after(5_000);

  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().cpuBusy, false);
  assert.equal(logs.filter((l) => l.startsWith("CPU load unavailable")).length, 1);
});

test("a keep-awake holds the machine until its time passes", async () => {
  const { idle, clock, after } = await tracker();
  await after(60_000);

  idle.keepAwake(10);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().keepAwakeSecs, 600);
  assert.equal(idle.status().keepAwakeForever, false);
  assert.equal(idle.status().idleSecs, 0);
  assert.deepEqual(idle.schedule(), { nextDueAt: null, keepAwakeUntil: clock.wall + 10 * MIN });

  await after(10 * MIN - 1);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().keepAwakeSecs, 1);
  await after(1);
  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().keepAwakeSecs, 0);
  await after(5_000);
  assert.equal(idle.status().idleSecs, 5);
});

test("a keep-awake of 0 minutes ends one", async () => {
  const { idle, after } = await tracker();
  idle.keepAwake(10);
  await after(5_000);

  idle.keepAwake(0);

  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().keepAwakeSecs, 0);
  assert.equal(idle.schedule().keepAwakeUntil, 0);
});

test("a keep-awake with no minutes lasts until the sandbox ends, which the heartbeat sends as 24 hours after its start", async () => {
  const { idle, after } = await tracker();

  idle.keepAwake(null);
  await after(30 * MIN);

  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().keepAwakeForever, true);
  assert.equal(idle.status().keepAwakeSecs, 0);
  assert.equal(idle.schedule().keepAwakeUntil, T0 + 24 * 60 * MIN);
});

test("a keep-awake outlives a daemon restart on the same boot, and not a new boot", async () => {
  const first = await tracker();
  first.idle.keepAwake(10);
  const forever = await tracker();
  forever.idle.keepAwake(null);

  const restarted = await tracker({ keepAwakePath: first.options.keepAwakePath });
  assert.equal(restarted.idle.status().busy, true);
  assert.equal(restarted.idle.status().keepAwakeSecs, 600);
  const restartedForever = await tracker({ keepAwakePath: forever.options.keepAwakePath });
  assert.equal(restartedForever.idle.status().keepAwakeForever, true);

  const newBoot = await tracker({ keepAwakePath: first.options.keepAwakePath, bootId: "boot-2" });
  assert.equal(newBoot.idle.status().busy, false);
  assert.equal(newBoot.idle.status().keepAwakeSecs, 0);
});

test("a tick more than 30 s late, as after a memory restore, ends any keep-awake and counts as use", async () => {
  const { idle, clock, options, after } = await tracker();
  idle.keepAwake(60);
  await after(5_000);

  // Exactly 30 s late is still on time.
  clock.wall += 30_000;
  await idle.tick();
  assert.equal(idle.status().keepAwakeSecs, 3600 - 35);

  // During a memory sleep the wall clock jumps and the monotonic clock pauses.
  await after(60_000);
  clock.wall += 30_001;
  await idle.tick();
  assert.equal(idle.status().keepAwakeSecs, 0);
  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().idleSecs, 0);
  assert.equal(idle.schedule().keepAwakeUntil, 0);
  const restarted = await tracker({ keepAwakePath: options.keepAwakePath });
  assert.equal(restarted.idle.status().keepAwakeSecs, 0);
});

test("a resume counts as use, so CPU load can hold the machine again", async () => {
  const { idle, clock, cpu, after } = await tracker();
  cpu.cores = 2;
  await after(30 * MIN);
  assert.equal(idle.status().cpuBusy, false);

  clock.wall += 60_000;
  await idle.tick();
  assert.equal(idle.status().cpuBusy, false);

  await after(10_000);
  assert.equal(idle.status().cpuBusy, true);
});

test("a resume starts the CPU average over, because the counters across a sleep say nothing about load now", async () => {
  const { idle, clock, cpu, after } = await tracker();
  cpu.cores = 2;
  await after(60_000);
  assert.equal(idle.status().cpuBusy, true);

  cpu.cores = 0;
  clock.wall += 60_000;
  cpu.total += 60_000 * 4;
  cpu.busy += 60_000 * 4;
  await idle.tick();

  assert.equal(idle.status().cpuBusy, false);
});

test("after a memory restore, an indefinite keep-awake counts 24 hours from the restored start time", async () => {
  const { idle, after } = await tracker();
  await after(60_000);

  idle.restored(W + 3_600_000);
  idle.keepAwake(null);

  assert.equal(idle.schedule().keepAwakeUntil, W + 3_600_000 + 24 * 60 * 60_000);
});

test("a memory restore clears pre-sleep keep-awake, resets CPU load and restarts idle time even under 30 s", async () => {
  const { idle, cpu, options, after } = await tracker();
  idle.keepAwake(60);
  cpu.cores = 2;
  await after(20_000);
  assert.equal(idle.status().cpuBusy, true);
  assert.equal(idle.status().keepAwakeSecs > 0, true);

  // Only 5 s elapsed on the wall clock, well under the 30 s resume threshold.
  idle.restored(W + 25_000);

  assert.equal(idle.status().keepAwakeSecs, 0);
  assert.equal(idle.status().cpuBusy, false);
  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().idleSecs, 0);
  const restarted = await tracker({ keepAwakePath: options.keepAwakePath });
  assert.equal(restarted.idle.status().keepAwakeSecs, 0);
});

test("a keep-awake set after a resume, before the next tick, holds", async () => {
  const { idle, clock, after } = await tracker();
  await after(5_000);

  clock.wall += 60_000;
  idle.keepAwake(30);
  await idle.tick();

  assert.equal(idle.status().keepAwakeSecs, 30 * 60);
  assert.equal(idle.status().busy, true);
});

test("after a resume, status and the heartbeat show the keep-awake ended before the next tick", async () => {
  const { idle, clock, after } = await tracker();
  idle.keepAwake(60);
  await after(5_000);

  clock.wall += 60_000;
  assert.equal(idle.schedule().keepAwakeUntil, 0);

  const other = await tracker();
  other.idle.keepAwake(60);
  await other.after(5_000);
  other.clock.wall += 60_000;
  assert.equal(other.idle.status().keepAwakeSecs, 0);
  assert.equal(other.idle.status().busy, false);
});

test("a keep-awake in force when a tick starts counts, even if it ends while T3 is slow to answer", async () => {
  const { idle, t3, clock, after } = await tracker();
  idle.keepAwake(1);
  await after(55_000);

  const release = t3.hold();
  const ticking = idle.tick();
  clock.wall += 10_000;
  clock.mono += 10_000;
  release();
  await ticking;

  assert.equal(idle.status().idleSecs, 0);
});

test("status reads the clock once, so busy agrees with keepAwakeSecs at every moment", async () => {
  const { idle, clock, options, after } = await tracker();
  idle.keepAwake(1);
  const end = T0 + 60_000;
  await after(55_000);
  // A clock that moves 1 ms on every read.
  options.clock = () => clock.wall++;
  for (let before = 3; before >= 0; before--) {
    clock.wall = end - before;
    const s = idle.status();
    assert.equal(s.busy, s.keepAwakeSecs > 0, `${before} ms before the end`);
  }
});

test("activity restarts the idle time and lets CPU load hold the machine again", async () => {
  const { idle, cpu, after } = await tracker();
  cpu.cores = 2;
  // CPU load held the machine until the tick at 30 minutes less 5 s.
  await after(31 * MIN);
  assert.equal(idle.status().cpuBusy, false);
  assert.equal(idle.status().idleSecs, 65);

  idle.activity();

  assert.equal(idle.status().idleSecs, 0);
  assert.equal(idle.status().cpuBusy, true);
});

for (const [label, thread] of [
  ["an active run id", { activeRunId: "run-1" }],
  ["a run activity status", { activityRunStatus: "preparing" }],
  ...["queued", "preparing", "starting", "running", "waiting"].map((status) => [`the status ${status}`, { status }] as const),
] as const) {
  test(`a thread with only ${label} counts as working`, async () => {
    const { idle, t3, after } = await tracker();
    t3.threads = [idleThread("thread-1", thread)];

    await after(5_000);

    assert.equal(idle.status().workingThreads, 1);
  });
}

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

test("each event only a person causes restarts the idle time", async () => {
  const { idle, db, after } = await tracker();
  await after(5_000);
  for (const type of PERSON_EVENTS) {
    await after(10_000);
    db.event(type);
    await after(5_000);
    assert.equal(idle.status().idleSecs, 0, type);
  }
});

test("exactly half a core of CPU load doesn't hold the machine", async () => {
  const { idle, cpu, after } = await tracker();
  cpu.cores = 2.5;

  // One tick at 2.5 cores averages to 0.5 cores.
  await after(5_000);

  assert.equal(idle.status().cpuBusy, false);
});

for (const [use, act] of [
  ["an agent's turn", async (t: Awaited<ReturnType<typeof tracker>>) => {
    t.t3.threads = [runningThread("thread-1")];
    await t.after(5_000);
    t.t3.threads = [];
  }],
  ["a person's event", async (t: Awaited<ReturnType<typeof tracker>>) => {
    t.db.event("thread.visited");
    await t.after(5_000);
  }],
] as const) {
  test(`${use} lets CPU load hold the machine again`, async () => {
    const t = await tracker();
    await t.after(5_000);
    t.cpu.cores = 2;
    await t.after(31 * MIN);
    assert.equal(t.idle.status().cpuBusy, false);

    await act(t);
    await t.after(5_000);

    assert.equal(t.idle.status().cpuBusy, true);
  });
}

test("CPU load holds the machine for 30 minutes after a keep-awake ends, not after it began", async () => {
  const { idle, cpu, after } = await tracker();
  idle.keepAwake(10);
  cpu.cores = 2;

  await after(31 * MIN);

  assert.equal(idle.status().cpuBusy, true);
});

test("work due soon holds the machine but isn't use, so CPU load can't hold it longer", async () => {
  const { idle, db, cpu, after } = await tracker();
  cpu.cores = 2;
  db.task("task-1", iso(W + 32 * MIN));

  await after(31 * MIN);

  assert.equal(idle.status().workDue, true);
  assert.equal(idle.status().cpuBusy, false);
});

test("ending a keep-awake isn't use", async () => {
  const { idle, clock, after } = await tracker();
  idle.keepAwake(10);
  await after(5_000);
  clock.mono += 3_000;

  idle.keepAwake(0);

  assert.equal(idle.status().idleSecs, 3);
});

test("a keep-awake that can't be saved still holds the machine, and the failure is logged", async () => {
  const dir = tempDir();
  const { idle, logs } = await tracker({ keepAwakePath: `${dir}/missing/keep-awake-until` });

  idle.keepAwake(10);

  assert.equal(idle.status().keepAwakeSecs, 600);
  assert.equal(logs.filter((l) => l.startsWith("keep-awake not saved")).length, 1);
});

for (const [check, prefix, setup] of [
  ["T3's shell", "shell snapshot", (t: Awaited<ReturnType<typeof tracker>>, broken: boolean) => void (t.t3.status = broken ? 500 : 200)],
  ["T3's database", "T3 state unavailable", (t: Awaited<ReturnType<typeof tracker>>, broken: boolean) => {
    if (broken) renameSync(t.db.path, `${t.db.path}.away`);
    else renameSync(`${t.db.path}.away`, t.db.path);
  }],
] as const) {
  test(`a failure of ${check} is logged again after the check worked in between`, async () => {
    const t = await tracker();
    await t.after(5_000);
    t.db.close();

    setup(t, true);
    await t.after(5_000);
    setup(t, false);
    await t.after(5_000);
    setup(t, true);
    await t.after(5_000);

    assert.equal(t.logs.filter((l) => l.startsWith(prefix)).length, 2);
  });
}

test("a failure of /proc/stat is logged again after it worked in between", async () => {
  const state = { broken: false };
  const { logs, after } = await tracker({
    readProcStat: () => {
      if (state.broken) throw new Error("EIO");
      return "cpu  1 0 0 1 0 0 0 0 0 0\n";
    },
  });

  state.broken = true;
  await after(5_000);
  state.broken = false;
  await after(5_000);
  state.broken = true;
  await after(5_000);

  assert.equal(logs.filter((l) => l.startsWith("CPU load unavailable")).length, 2);
});

test("a person's event, even during an agent's turn, and a keep-awake restart the person idle time, and an agent's work doesn't", async () => {
  const { idle, db, t3, after } = await tracker();
  await after(60_000);
  assert.equal(idle.personIdleMs(), 60_000);

  t3.threads = [runningThread("thread-1")];
  await after(5_000);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.personIdleMs(), 65_000);

  // A person who writes while the agent works counts.
  db.event("thread.visited");
  await after(5_000);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.personIdleMs(), 0);

  await after(5_000);
  idle.keepAwake(10);
  assert.equal(idle.personIdleMs(), 0);
  await after(5_000);
  idle.keepAwake(0);
  assert.equal(idle.personIdleMs(), 5_000);
});
