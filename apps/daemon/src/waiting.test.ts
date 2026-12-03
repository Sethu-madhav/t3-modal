/**
 * Runs waiting on a person (implementation.md §7.3). A run stopped at a prompt only a person answers
 * doesn't hold the machine, unless something else in it still works. It follows t3boat's
 * waitsOnPerson and workingBesidePrompt.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after as afterAll, test } from "node:test";
import { cleanUp, fakeDatabase, runningThread, tempDir, tracker, waitingThread } from "./testkit.ts";

afterAll(cleanUp);

test("a run stopped at an approval doesn't hold the machine, and counts under waitingThreads", async () => {
  const { idle, t3, db, after } = await tracker();
  t3.threads = [db.approval("thread-1")];
  await after(60_000);

  const s = idle.status();
  assert.equal(s.busy, false);
  assert.equal(s.waitingThreads, 1);
  assert.equal(s.workingThreads, 0);
  assert.equal(s.idleSecs, 60);
});

test("a subagent's run stopped at an approval counts as waiting too", async () => {
  const { idle, t3, db, after } = await tracker();
  t3.threads = [db.approval("child", { extra: { lineage: { relationshipToParent: "subagent" } } })];
  await after(5_000);

  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().waitingThreads, 1);
  assert.equal(idle.status().workingSubagents, 0);
});

test("a thread with a pending request but no run in flight is neither working nor waiting", async () => {
  const { idle, t3, db, after } = await tracker();
  t3.threads = [db.approval("thread-1", { extra: { status: "idle", activeRunId: null, activityRunStatus: null } })];
  await after(5_000);

  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().waitingThreads, 0);
});

for (const [label, kind, extra] of [
  ["a question the run works past", "user_input", { pendingRuntimeRequest: { id: "req-thread-1", kind: "user_input", blocking: false } }],
  ["a request T3 settles itself, auth_refresh", "auth_refresh", {}],
  ["a request T3 settles itself, dynamic_tool_call", "dynamic_tool_call", {}],
  ["a secret or link card", "user_input", { pendingRuntimeRequest: { id: "req-thread-1", kind: "user_input", userOnly: true } }],
  ["a question from a subagent, which its parent agent answers", "user_input", { lineage: { relationshipToParent: "subagent" } }],
  ["a question from a delegated thread, which the delegating agent answers", "user_input", { delegatedFrom: { threadId: "parent" } }],
] as const) {
  test(`${label} isn't waiting on a person, so the run counts as working`, async () => {
    const { idle, t3, db, after } = await tracker();
    t3.threads = [db.approval("thread-1", { kind, extra })];
    await after(5_000);

    const s = idle.status();
    assert.equal(s.busy, true);
    assert.equal(s.waitingThreads, 0);
    assert.equal(s.workingThreads + s.workingSubagents, 1);
  });
}

test("a blocking question from the main thread waits on a person", async () => {
  const { idle, t3, db, after } = await tracker();
  t3.threads = [db.approval("thread-1", { kind: "user_input", extra: { pendingRuntimeRequest: { id: "req-thread-1", kind: "user_input", blocking: true } } })];
  await after(5_000);

  assert.equal(idle.status().busy, false);
  assert.equal(idle.status().waitingThreads, 1);
});

test("a waiting run with another command still running holds the machine, but not the command the approval gates", async () => {
  const { idle, t3, db, after } = await tracker();
  // thread-1's approval gates its command. thread-2's approval gates one command, and another runs.
  db.node("cmd-1", "thread-1", "run-thread-1");
  db.item("item-1", "thread-1", { runId: "run-thread-1", nodeId: "cmd-1" });
  db.node("cmd-2", "thread-2", "run-thread-2");
  db.item("item-2", "thread-2", { runId: "run-thread-2", nodeId: "cmd-2" });
  db.item("item-3", "thread-2", { runId: "run-thread-2", nodeId: "build" });
  t3.threads = [db.approval("thread-1", { gates: "cmd-1" }), db.approval("thread-2", { gates: "cmd-2" })];
  await after(5_000);

  const s = idle.status();
  assert.equal(s.busy, true);
  assert.equal(s.workingThreads, 1);
  assert.equal(s.waitingThreads, 2);
});

test("an approval gates the tool in its provider turn with the same native id", async () => {
  const { idle, t3, db, after } = await tracker();
  db.run("run-thread-1", "thread-1");
  db.node("gate-thread-1", "thread-1", "run-thread-1");
  db.request("req-thread-1", "thread-1", "gate-thread-1", { providerTurnId: "turn-1", nativeId: "tool-7" });
  db.item("item-1", "thread-1", { runId: "run-thread-1", providerTurnId: "turn-1", nativeId: "tool-7" });
  t3.threads = [waitingThread("thread-1", { id: "req-thread-1", kind: "command" })];

  await after(5_000);
  assert.equal(idle.status().busy, false);

  // Another native id in the same provider turn is another tool, so it works on.
  db.item("item-2", "thread-1", { runId: "run-thread-1", providerTurnId: "turn-1", nativeId: "tool-8" });
  await after(5_000);
  assert.equal(idle.status().busy, true);
});

test("the same native id in another provider turn is another tool, so it works on", async () => {
  const { idle, t3, db, after } = await tracker();
  db.run("run-thread-1", "thread-1");
  db.node("gate-thread-1", "thread-1", "run-thread-1");
  db.request("req-thread-1", "thread-1", "gate-thread-1", { providerTurnId: "turn-1", nativeId: "tool-7" });
  db.item("item-1", "thread-1", { runId: "run-thread-1", providerTurnId: "turn-2", nativeId: "tool-7" });
  t3.threads = [waitingThread("thread-1", { id: "req-thread-1", kind: "command" })];

  await after(5_000);

  assert.equal(idle.status().busy, true);
});

for (const [label, fill, holds] of [
  ["a dynamic tool still running", (db: Db) => db.item("i", "thread-1", { type: "dynamic_tool", runId: "run-thread-1" }), true],
  ["a subagent still running, even under the gate", (db: Db) => db.item("i", "thread-1", { type: "subagent", runId: "run-thread-1", nodeId: "cmd" }), true],
  ["a pending command", (db: Db) => db.item("i", "thread-1", { status: "pending", runId: "run-thread-1" }), true],
  ["a command waiting", (db: Db) => db.item("i", "thread-1", { status: "waiting", runId: "run-thread-1" }), true],
  ["a command in an older run", (db: Db) => (db.run("run-old", "thread-1", "completed"), db.item("i", "thread-1", { runId: "run-old" })), true],
  ["a command with no run", (db: Db) => db.item("i", "thread-1", {}), true],
  ["a finished command", (db: Db) => db.item("i", "thread-1", { status: "completed", runId: "run-thread-1" }), false],
  ["a persistent tool, which never ends", (db: Db) => db.item("i", "thread-1", { type: "dynamic_tool", runId: "run-thread-1", persistent: true }), false],
  ["a command in a rolled-back run", (db: Db) => (db.run("run-back", "thread-1", "rolled_back"), db.item("i", "thread-1", { runId: "run-back" })), false],
  ["a message", (db: Db) => db.item("i", "thread-1", { type: "assistant_message", runId: "run-thread-1" }), false],
  ["another thread's command", (db: Db) => db.item("i", "thread-9", { runId: "run-thread-9" }), false],
] as const) {
  test(`beside an approval, ${label} ${holds ? "holds" : "doesn't hold"} the machine`, async () => {
    const { idle, t3, db, after } = await tracker();
    db.node("cmd", "thread-1", "run-thread-1");
    t3.threads = [db.approval("thread-1", { gates: "cmd" })];
    fill(db);

    await after(5_000);

    assert.equal(idle.status().busy, holds);
  });
}

test("another thread's prompt never gates this thread's tool", async () => {
  const { idle, t3, db, after } = await tracker();
  db.run("run-other", "other");
  db.node("gate-other", "other", "run-other");
  db.request("req-other", "other", "gate-other", { providerTurnId: "turn-1", nativeId: "tool-7" });
  db.item("item-1", "thread-1", { runId: "run-thread-1", providerTurnId: "turn-1", nativeId: "tool-7" });
  t3.threads = [db.approval("thread-1")];

  await after(5_000);

  assert.equal(idle.status().busy, true);
});

test("an approval that is answered no longer gates its command", async () => {
  const { idle, t3, db, after } = await tracker();
  db.run("run-thread-1", "thread-1");
  db.node("cmd", "thread-1", "run-thread-1");
  db.node("gate-old", "thread-1", "run-thread-1", "cmd");
  db.request("req-old", "thread-1", "gate-old", { status: "resolved" });
  db.node("gate-thread-1", "thread-1", "run-thread-1");
  db.request("req-thread-1", "thread-1", "gate-thread-1");
  db.item("i", "thread-1", { runId: "run-thread-1", nodeId: "cmd" });
  t3.threads = [waitingThread("thread-1", { id: "req-thread-1", kind: "command" })];

  await after(5_000);

  assert.equal(idle.status().busy, true);
});

test("a request T3 settles itself gates nothing", async () => {
  const { idle, t3, db, after } = await tracker();
  db.run("run-thread-1", "thread-1");
  db.node("cmd", "thread-1", "run-thread-1");
  db.node("gate-auth", "thread-1", "run-thread-1", "cmd");
  db.request("req-auth", "thread-1", "gate-auth", { kind: "auth_refresh" });
  db.node("gate-thread-1", "thread-1", "run-thread-1");
  db.request("req-thread-1", "thread-1", "gate-thread-1");
  db.item("i", "thread-1", { runId: "run-thread-1", nodeId: "cmd" });
  t3.threads = [waitingThread("thread-1", { id: "req-thread-1", kind: "command" })];

  await after(5_000);

  assert.equal(idle.status().busy, true);
});

test("a prompt from a run that isn't the active run doesn't stop the active run", async () => {
  const { idle, t3, db, after } = await tracker();
  db.run("run-old", "thread-1", "completed");
  db.node("gate-thread-1", "thread-1", "run-old");
  db.request("req-thread-1", "thread-1", "gate-thread-1");
  t3.threads = [waitingThread("thread-1", { id: "req-thread-1", kind: "command" })];
  await after(5_000);
  assert.equal(idle.status().busy, true);
  assert.equal(idle.status().workingThreads, 1);
});

test("a prompt T3's database doesn't show, as one outside any run, doesn't stop the active run", async () => {
  const { idle, t3, after } = await tracker();
  t3.threads = [waitingThread("thread-1", { id: "req-elsewhere", kind: "command" })];
  await after(5_000);

  assert.equal(idle.status().busy, true);
});

test("a task in the provider roster's pendingBackgroundTasks holds a waiting thread", async () => {
  const { idle, t3, db, after } = await tracker();
  db.roster("pt-thread-1", "thread-1", [{ taskId: "bash-1", kind: "command" }]);
  db.roster("pt-thread-2", "thread-2", []);
  // thread-3 has no active provider thread, so any roster of its own counts, and none of another's.
  t3.threads = [db.approval("thread-1"), db.approval("thread-2"), db.approval("thread-3", { extra: { activeProviderThreadId: null } })];
  await after(5_000);

  assert.equal(idle.status().workingThreads, 1);
  assert.equal(idle.status().waitingThreads, 3);
});

test("only the active provider thread's roster counts, or any of the thread's when none is active", async () => {
  const { idle, t3, db, after } = await tracker();
  db.roster("pt-old", "thread-1", [{ taskId: "bash-1", kind: "command" }]);
  t3.threads = [db.approval("thread-1")];
  await after(5_000);
  assert.equal(idle.status().busy, false);

  t3.threads = [{ ...t3.threads[0], activeProviderThreadId: null }];
  await after(5_000);
  assert.equal(idle.status().busy, true);
});

test("a roster subagent task whose child thread runs here doesn't hold the waiting parent", async () => {
  const { idle, t3, db, after } = await tracker();
  db.roster("pt-parent", "parent", [{ taskId: "agent-1", kind: "subagent", childThreadId: "child" }]);
  t3.threads = [db.approval("parent"), db.approval("child", { extra: { lineage: { relationshipToParent: "subagent" } } })];
  await after(5_000);
  assert.equal(idle.status().busy, false);

  // A provider's own background agent isn't a thread of its own here, so it holds its parent.
  t3.threads = [t3.threads[0], { ...t3.threads[1], creationSource: "provider" }];
  await after(5_000);
  assert.equal(idle.status().busy, true);
});

test("a turn-item subagent whose child runs here doesn't hold the waiting parent either", async () => {
  const { idle, t3, db, after } = await tracker();
  db.item("i", "parent", { type: "subagent", runId: "run-parent", childThreadId: "child" });
  t3.threads = [db.approval("parent"), db.approval("child", { extra: { lineage: { relationshipToParent: "subagent" } } })];
  await after(5_000);

  assert.equal(idle.status().busy, false);
});

test("if the background-work query fails, every waiting thread counts as working, and that is logged once", async () => {
  const dir = tempDir();
  const db = fakeDatabase(dir, { work: false });
  const { idle, t3, logs, after } = await tracker({ dbPath: db.path });
  t3.threads = [waitingThread("thread-1", { id: "req-1", kind: "command" }), waitingThread("thread-2", { id: "req-2", kind: "command" })];

  await after(5_000);
  await after(5_000);

  const s = idle.status();
  assert.equal(s.busy, true);
  assert.equal(s.workingThreads, 2);
  assert.equal(s.waitingThreads, 2);
  assert.equal(logs.filter((l) => l.startsWith("background work unavailable")).length, 1);
});

test("a failure of the background-work query is logged again after it worked in between", async () => {
  const { idle, t3, db, logs, after } = await tracker();
  const thread = db.approval("thread-1");
  t3.threads = [thread];
  const unlock = db.lock();
  await after(5_000);
  unlock();
  await after(5_000);
  assert.equal(idle.status().busy, false);

  db.lock();
  await after(5_000);

  assert.equal(logs.filter((l) => l === "background work unavailable: database is locked").length, 2);
});

test("a lock T3 holds for under a second only delays the background-work look", async () => {
  const { idle, t3, db, logs, after } = await tracker();
  t3.threads = [db.approval("thread-1")];
  await db.lockFor(300);

  await after(5_000);

  assert.equal(idle.status().busy, false);
  assert.equal(logs.some((l) => l.startsWith("background work unavailable")), false);
});

test("the background-work look never creates T3's database", async () => {
  const dir = tempDir();
  const { idle, t3, after } = await tracker({ dbPath: `${dir}/missing.sqlite` });
  t3.threads = [waitingThread("thread-1", { id: "req-1", kind: "command" })];

  await after(5_000);

  assert.equal(idle.status().busy, true);
  assert.equal(existsSync(`${dir}/missing.sqlite`), false);
});

test("with no waiting thread, T3's database isn't read for background work", async () => {
  const dir = tempDir();
  const { idle, t3, logs, after } = await tracker({ dbPath: `${dir}/missing.sqlite` });
  t3.threads = [runningThread("thread-1")];

  await after(5_000);

  assert.equal(idle.status().busy, true);
  assert.equal(logs.some((l) => l.startsWith("background work unavailable")), false);
});

type Db = ReturnType<typeof fakeDatabase>;
