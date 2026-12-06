import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { T3Terminals, TerminalSummary } from "./t3terminals.ts";
import { createTerminalCommands, type TerminalRecord } from "./terminals.ts";
import { cleanUp, fakeProc, tempDir } from "./testkit.ts";

after(cleanUp);

const BOOT = "boot-a";
const UPTIME = 10_000;

/**
 * T3's terminals in memory. operate fails unreachable times before it runs fn, as T3 does while it
 * starts. open fails for terminal ids in failOpen.
 */
function fakeTerminals() {
  const state = {
    terminals: [] as TerminalSummary[],
    opened: [] as { threadId: string; terminalId: string; cwd: string }[],
    written: [] as { threadId: string; terminalId: string; data: string }[],
    failOpen: new Set<string>(),
    listFailure: null as string | null,
    /** How many operate calls fail before one reaches fn. */
    unreachable: 0,
    operateCalls: 0,
    listCalls: 0,
    leftoversRevoked: 0,
    /** Runs when operate's fn starts, as a daemon restart mid-rerun would. */
    onOperate: null as (() => void) | null,
    /** A list that never answers until this resolves. */
    hold: null as Promise<void> | null,
  };
  const t3: T3Terminals = {
    async list() {
      state.listCalls++;
      if (state.hold) await state.hold;
      if (state.listFailure) throw new Error(state.listFailure);
      return state.terminals.map((t) => ({ ...t }));
    },
    async operate(fn) {
      state.operateCalls++;
      if (state.unreachable > 0) {
        state.unreachable--;
        throw new Error("T3's websocket ticket request answered 503");
      }
      state.onOperate?.();
      return fn({
        list: async () => state.terminals.map((t) => ({ ...t })),
        open: async (req) => {
          if (state.failOpen.has(req.terminalId)) throw new Error(`Terminal cwd does not exist: ${req.cwd}`);
          state.opened.push(req);
        },
        write: async (req) => void state.written.push(req),
      });
    },
    async revokeLeftovers() {
      state.leftoversRevoked++;
    },
  };
  return Object.assign(state, { t3 });
}

function terminal(threadId: string, terminalId: string, pid: number | null, extra: Partial<TerminalSummary> = {}): TerminalSummary {
  return { threadId, terminalId, cwd: "/home/t3", status: "running", pid, hasRunningSubprocess: true, ...extra };
}

/** A daemon's terminal commands on a fixture /proc, with a dev server run for 10 minutes in term-1. */
function setup(opts: { bootId?: string; config?: Record<string, unknown>; t3WaitMs?: number } = {}) {
  const dir = tempDir();
  const recordPath = join(dir, "terminals.json");
  const configPath = join(dir, "config.json");
  if (opts.config) writeFileSync(configPath, JSON.stringify(opts.config));
  const proc = fakeProc(UPTIME);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 200, startTicks: 100 });
  proc.add({ pid: 200, comm: "node", pgrp: 200, tpgid: 200, startTicks: (UPTIME - 600) * 100, argv: ["npm", "run", "dev"], cwd: "/home/t3/projects/app" });
  const fake = fakeTerminals();
  fake.terminals = [terminal("thread-1", "term-1", 100)];
  const logs: string[] = [];
  const commands = createTerminalCommands({
    recordPath,
    configPath,
    bootId: opts.bootId ?? BOOT,
    procRoot: proc.root,
    t3: fake.t3,
    clock: () => 1_700_000_000_000,
    t3WaitMs: opts.t3WaitMs ?? 1_000,
    t3RetryMs: 5,
    log: (line) => logs.push(line),
  });
  const record = (): TerminalRecord | null => (existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null);
  return { dir, recordPath, configPath, proc, fake, logs, commands, record };
}

test("records a command running in the foreground of a T3 terminal, with its argv and working directory", async () => {
  const s = setup();
  await s.commands.record(new AbortController().signal);
  assert.deepEqual(s.record(), {
    bootId: BOOT,
    recordedAt: 1_700_000_000_000,
    terminals: [{ threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3/projects/app", argv: ["npm", "run", "dev"] }],
  });
});

test("skips a terminal whose shell sits at a prompt", async () => {
  const s = setup();
  s.proc.add({ pid: 300, comm: "bash", pgrp: 300, tpgid: 300, startTicks: 100, argv: ["bash", "-l"], cwd: "/home/t3" });
  s.fake.terminals.push(terminal("thread-2", "term-2", 300, { hasRunningSubprocess: false }));
  await s.commands.record(new AbortController().signal);
  assert.deepEqual(s.record()!.terminals.map((t) => t.terminalId), ["term-1"]);
});

test("skips a terminal whose command has exited, or whose status is exited or error", async () => {
  const s = setup();
  // term-2's shell still names a foreground group, but its leader has exited.
  s.proc.add({ pid: 300, comm: "bash", pgrp: 300, tpgid: 301, startTicks: 100 });
  s.fake.terminals.push(terminal("thread-2", "term-2", 300));
  s.fake.terminals.push(terminal("thread-3", "term-3", 100, { status: "exited" }));
  s.fake.terminals.push(terminal("thread-4", "term-4", 100, { status: "error" }));
  s.fake.terminals.push(terminal("thread-5", "term-5", null, { status: "running" }));
  await s.commands.record(new AbortController().signal);
  assert.deepEqual(s.record()!.terminals.map((t) => t.terminalId), ["term-1"]);
});

test("records a command that has run for 60 s and skips one that has run for less", async () => {
  const s = setup();
  s.proc.add({ pid: 300, comm: "bash", pgrp: 300, tpgid: 301, startTicks: 100 });
  s.proc.add({ pid: 301, comm: "git", pgrp: 301, tpgid: 301, startTicks: (UPTIME - 60) * 100, argv: ["git", "push"], cwd: "/home/t3/projects/app" });
  s.proc.add({ pid: 400, comm: "bash", pgrp: 400, tpgid: 401, startTicks: 100 });
  s.proc.add({ pid: 401, comm: "npx", pgrp: 401, tpgid: 401, startTicks: (UPTIME - 59.99) * 100, argv: ["npx", "prisma", "migrate", "deploy"], cwd: "/home/t3/projects/app" });
  s.fake.terminals.push(terminal("thread-2", "term-2", 300), terminal("thread-3", "term-3", 400));
  await s.commands.record(new AbortController().signal);
  assert.deepEqual(s.record()!.terminals.map((t) => t.terminalId), ["term-1", "term-2"]);
});

test("writes the record with mode 0600 and the current boot id", async () => {
  const s = setup({ bootId: "boot-b" });
  await s.commands.record(new AbortController().signal);
  assert.equal(statSync(s.recordPath).mode & 0o777, 0o600);
  assert.equal(s.record()!.bootId, "boot-b");
});

test("records nothing and removes the record when rerunCommands is false", async () => {
  const s = setup({ config: { t3Token: "tok", rerunCommands: false } });
  writeFileSync(s.recordPath, JSON.stringify({ bootId: "boot-old", recordedAt: 1, terminals: [] }));
  await s.commands.record(new AbortController().signal);
  assert.equal(existsSync(s.recordPath), false);
  assert.equal(s.fake.listCalls, 0);
});

test("a rerunCommands that isn't a boolean leaves the reruns on", async () => {
  for (const value of ["no", 0, null]) {
    const s = setup({ config: { rerunCommands: value } });
    await s.commands.record(new AbortController().signal);
    assert.equal(s.record()!.terminals.length, 1, String(value));
  }
});

test("a failed recording logs one line, removes this boot's record and keeps an earlier boot's", async () => {
  const s = setup();
  await s.commands.record(new AbortController().signal);
  s.fake.listFailure = "the connection to T3 failed";
  await s.commands.record(new AbortController().signal);
  assert.equal(existsSync(s.recordPath), false);
  assert.deepEqual(s.logs, ["recorded 1 terminal command for the next fresh boot", "recording terminal commands failed: the connection to T3 failed"]);
  const earlier = { bootId: "boot-old", recordedAt: 1, terminals: [{ threadId: "t", terminalId: "x", cwd: "/home/t3", argv: ["make", "watch"] }] };
  writeFileSync(s.recordPath, JSON.stringify(earlier));
  await s.commands.record(new AbortController().signal);
  assert.deepEqual(s.record(), earlier);
});

test("a recording aborted before it ends writes nothing", async () => {
  const s = setup();
  let release!: () => void;
  s.fake.hold = new Promise((r) => (release = r));
  const ac = new AbortController();
  const recording = s.commands.record(ac.signal);
  ac.abort();
  release();
  await recording;
  assert.equal(existsSync(s.recordPath), false);
});

test("discard removes this boot's record and keeps an earlier boot's", async () => {
  const s = setup();
  await s.commands.record(new AbortController().signal);
  s.commands.discard();
  assert.equal(existsSync(s.recordPath), false);
  writeFileSync(s.recordPath, JSON.stringify({ bootId: "boot-old", recordedAt: 1, terminals: [] }));
  s.commands.discard();
  assert.equal(existsSync(s.recordPath), true);
});

/** A record a sleep wrote in an earlier boot, with two commands. */
function earlierRecord(path: string, bootId = "boot-old"): void {
  const record: TerminalRecord = {
    bootId,
    recordedAt: 1,
    terminals: [
      { threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3/projects/app", argv: ["npm", "run", "dev"] },
      { threadId: "thread-2", terminalId: "term-2", cwd: "/home/t3/projects/api", argv: ["python3", "-c", "print('up')", "--name=a b", "$HOME", ""] },
    ],
  };
  writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
}

test("reruns each recorded command in its thread's terminal after a fresh boot", async () => {
  const s = setup();
  s.fake.terminals = [];
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.opened, [
    { threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3/projects/app" },
    { threadId: "thread-2", terminalId: "term-2", cwd: "/home/t3/projects/api" },
  ]);
  assert.deepEqual(s.fake.written, [
    { threadId: "thread-1", terminalId: "term-1", data: "npm run dev\r" },
    { threadId: "thread-2", terminalId: "term-2", data: `python3 -c 'print('"'"'up'"'"')' '--name=a b' '$HOME' ''\r` },
  ]);
  assert.equal(existsSync(s.recordPath), false);
  assert.equal(s.fake.leftoversRevoked, 1);
});

test("reruns nothing when the record's boot id matches this boot, as after a memory restore or a daemon restart", async () => {
  const s = setup();
  earlierRecord(s.recordPath, BOOT);
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.operateCalls, 0);
  assert.deepEqual(s.fake.written, []);
});

test("reruns nothing on a machine with no record, or with a record that doesn't parse", async () => {
  const s = setup();
  await s.commands.rerunAfterBoot();
  writeFileSync(s.recordPath, "{not json");
  await s.commands.rerunAfterBoot();
  writeFileSync(s.recordPath, JSON.stringify({ bootId: "boot-old", terminals: "x" }));
  await s.commands.rerunAfterBoot();
  const entry = { threadId: "t", terminalId: "x", cwd: "/home/t3", argv: ["make", "watch"] };
  writeFileSync(s.recordPath, JSON.stringify({ terminals: [entry] }));
  await s.commands.rerunAfterBoot();
  writeFileSync(s.recordPath, JSON.stringify({ bootId: 7, terminals: [entry] }));
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.operateCalls, 0);
});

test("reruns only the entries of a record that are whole", async () => {
  const s = setup();
  s.fake.terminals = [];
  const good = { threadId: "t", terminalId: "good", cwd: "/home/t3", argv: ["make", "watch"] };
  const bad = [
    { ...good, terminalId: "no-argv", argv: [] },
    { ...good, terminalId: "bad-argv", argv: ["make", 3] },
    { ...good, terminalId: "no-cwd", cwd: null },
    { ...good, threadId: 5, terminalId: "bad-thread" },
    { ...good, terminalId: 6 },
    { ...good, terminalId: "argv-string", argv: "make watch" },
    "junk",
  ];
  writeFileSync(s.recordPath, JSON.stringify({ bootId: "boot-old", recordedAt: 1, terminals: [...bad, good] }));
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.written.map((w) => w.terminalId), ["good"]);
});

test("a daemon restart after the rerun began reruns nothing again", async () => {
  const s = setup();
  s.fake.terminals = [];
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.written.length, 2);
  // The restarted daemon starts over on the same boot.
  const again = setup();
  await again.commands.rerunAfterBoot();
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.written.length, 2);
  assert.equal(s.fake.operateCalls, 1);
});

test("a daemon that dies after the rerun opened its first terminal leaves no record to run again", async () => {
  const s = setup();
  s.fake.terminals = [];
  earlierRecord(s.recordPath);
  let recordAtFirstOpen: boolean | null = null;
  const open = s.fake.t3.operate.bind(s.fake.t3);
  s.fake.t3.operate = (fn) =>
    open((ops) =>
      fn({
        ...ops,
        open: async (req) => {
          recordAtFirstOpen ??= existsSync(s.recordPath);
          return ops.open(req);
        },
      }),
    );
  await s.commands.rerunAfterBoot();
  assert.equal(recordAtFirstOpen, false);
});

test("reruns nothing when rerunCommands is false at boot, and removes the record", async () => {
  const s = setup({ config: { rerunCommands: false } });
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.operateCalls, 0);
  assert.equal(existsSync(s.recordPath), false);
  assert.ok(s.logs.includes("rerunCommands is off, so 2 recorded terminal commands don't run again"));
});

test("waits for T3 to come up, then reruns", async () => {
  const s = setup();
  s.fake.terminals = [];
  s.fake.unreachable = 3;
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.operateCalls, 4);
  assert.equal(s.fake.written.length, 2);
});

test("gives up on a T3 that doesn't come up, keeping the record so a daemon restart tries again", async () => {
  const s = setup({ t3WaitMs: 60 });
  s.fake.unreachable = Infinity;
  earlierRecord(s.recordPath);
  const started = Date.now();
  await s.commands.rerunAfterBoot();
  assert.ok(Date.now() - started < 1_000);
  assert.ok(s.fake.operateCalls >= 2);
  assert.equal(existsSync(s.recordPath), true);
  assert.deepEqual(s.logs, ["T3 didn't answer within 0.06 s, so the recorded terminal commands didn't run again: T3's websocket ticket request answered 503"]);
});

test("a T3 that fails after the rerun began isn't tried again", async () => {
  const s = setup();
  s.fake.terminals = [];
  earlierRecord(s.recordPath);
  const open = s.fake.t3.operate.bind(s.fake.t3);
  let listFailures = 1;
  s.fake.t3.operate = (fn) =>
    open((ops) => fn({ ...ops, list: async () => (listFailures-- > 0 ? Promise.reject(new Error("the connection to T3 closed")) : ops.list()) }));
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.operateCalls, 2, "a list that fails means T3 isn't up yet");
  assert.equal(s.fake.written.length, 2);
  s.fake.t3.operate = (fn) => open((ops) => fn({ ...ops, write: async () => Promise.reject(new Error("the connection to T3 closed")) }));
  earlierRecord(s.recordPath);
  const before = s.fake.operateCalls;
  await s.commands.rerunAfterBoot();
  assert.equal(s.fake.operateCalls - before, 1);
  assert.equal(existsSync(s.recordPath), false);
  assert.ok(s.logs.includes("rerunning terminal commands stopped: the connection to T3 closed"));
});

test("skips a terminal T3 already shows running a command", async () => {
  const s = setup();
  s.fake.terminals = [terminal("thread-1", "term-1", 100, { hasRunningSubprocess: true }), terminal("thread-2", "term-2", 101, { hasRunningSubprocess: false })];
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.written.map((w) => w.terminalId), ["term-2"]);
  assert.ok(s.logs.includes("terminal term-1 already runs a command, so its recorded command doesn't run again"));
});

test("one terminal that fails to open doesn't stop the others", async () => {
  const s = setup();
  s.fake.terminals = [];
  s.fake.failOpen.add("term-1");
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.written.map((w) => w.terminalId), ["term-2"]);
  assert.ok(s.logs.includes("rerunning the command in terminal term-1 failed: Terminal cwd does not exist: /home/t3/projects/app"));
});

test("a command too long for one terminal write is skipped", async () => {
  const s = setup();
  s.fake.terminals = [];
  writeFileSync(
    s.recordPath,
    JSON.stringify({ bootId: "boot-old", recordedAt: 1, terminals: [{ threadId: "t", terminalId: "term-9", cwd: "/home/t3", argv: ["echo", "x".repeat(65_535)] }] }),
  );
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.opened, []);
  assert.ok(s.logs.includes("the command in terminal term-9 is too long for one write, so it doesn't run again"));
});

test("never logs a command's arguments", async () => {
  const s = setup();
  s.fake.terminals = [];
  writeFileSync(
    s.recordPath,
    JSON.stringify({
      bootId: "boot-old",
      recordedAt: 1,
      terminals: [{ threadId: "t", terminalId: "term-1", cwd: "/home/t3/projects/app", argv: ["/usr/bin/node", "server.js", "--password", "hunter2-secret"] }],
    }),
  );
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.logs, ["reran a command in terminal term-1 in /home/t3/projects/app: node, 3 args"]);
  assert.ok(!s.logs.join("\n").includes("hunter2"));
});

test("a command that just fits one terminal write runs, and one a byte longer doesn't", async () => {
  const s = setup();
  s.fake.terminals = [];
  // "echo " plus the argument plus "\r" is 65,536 characters for fits, and 65,537 for over.
  const fits = { threadId: "t", terminalId: "fits", cwd: "/home/t3", argv: ["echo", "x".repeat(65_530)] };
  const over = { threadId: "t", terminalId: "over", cwd: "/home/t3", argv: ["echo", "x".repeat(65_531)] };
  writeFileSync(s.recordPath, JSON.stringify({ bootId: "boot-old", recordedAt: 1, terminals: [fits, over] }));
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.written.map((w) => [w.terminalId, w.data.length]), [["fits", 65_536]]);
});

test("a busy terminal skips only the command recorded for that thread and terminal", async () => {
  const s = setup();
  s.fake.terminals = [terminal("thread-9", "term-1", 100), terminal("thread-2", "term-9", 101)];
  earlierRecord(s.recordPath);
  await s.commands.rerunAfterBoot();
  assert.deepEqual(s.fake.written.map((w) => w.terminalId), ["term-1", "term-2"]);
});
