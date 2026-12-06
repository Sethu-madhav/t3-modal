import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { DB_BACKUP_MARKER_NAME, DB_BACKUP_NAME } from "./backup.ts";
import { createProjects } from "./projects.ts";
import { createRestarter } from "./restart.ts";
import { sign } from "./signing.ts";
import {
  createSleeper,
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_RECORD_TIMEOUT_MS,
  DEFAULT_IDLE_BEFORE_STANDBY_MS,
  DEFAULT_STANDBY_MS,
  ROLLOVER_FORCED_MS,
  type SleepOptions,
} from "./sleep.ts";
import { alive, cleanUp, fakeSupervisor, runningThread, T0, tempDir, tracker } from "./testkit.ts";

const HOUR = 60 * 60_000;

const SECRET = "b3fb340d8e907cf8e3f170ae47ddae81133e3fe4de72f292a82333dfb7f25289";

type SeenReq = { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer };
const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));
after(cleanUp);

/** Fake controller handling POST /machines/:id/sleep and GET /ops/:opId. */
async function fakeController(opts: {
  sleepStatuses?: number[];
  opStatuses?: ({ status: string; error?: string; mode?: string } | number)[];
} = {}) {
  const seen: SeenReq[] = [];
  const sleepReplies = [...(opts.sleepStatuses ?? [202])];
  const opReplies = [...(opts.opStatuses ?? [{ status: "running" }])];
  let opCount = 0;
  let onRequest: ((req: SeenReq) => void) | null = null;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const entry: SeenReq = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(entry);
      onRequest?.(entry);
      if (req.method === "POST" && req.url?.endsWith("/sleep")) {
        const status = sleepReplies.length > 1 ? sleepReplies.shift()! : sleepReplies[0]!;
        res.writeHead(status, { "content-type": "application/json" });
        if (status === 202) {
          opCount++;
          res.end(JSON.stringify({ opId: `op_${opCount}` }));
        } else {
          res.end(JSON.stringify({ error: status === 409 ? "stale_sandbox" : "start_failed" }));
        }
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/ops/")) {
        const next = opReplies.length > 1 ? opReplies.shift()! : opReplies[0]!;
        if (typeof next === "number") {
          res.writeHead(next, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: req.url.slice(5), machineId: "m_1", kind: "sleep", ...next }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => server.close());
  return {
    seen,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    setOpReplies(next: ({ status: string; error?: string; mode?: string } | number)[]) {
      opReplies.length = 0;
      opReplies.push(...next);
    },
    setSleepReplies(next: number[]) {
      sleepReplies.length = 0;
      sleepReplies.push(...next);
    },
    waitForRequest(pred: (r: SeenReq) => boolean): Promise<SeenReq> {
      const found = seen.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => {
        const prev = onRequest;
        onRequest = (r) => {
          prev?.(r);
          if (pred(r)) {
            onRequest = prev;
            resolve(r);
          }
        };
      });
    },
  };
}

function waitUntil(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const check = () => {
      if (cond()) return resolve();
      if (performance.now() - start >= timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(check, 5);
    };
    check();
  });
}

async function setup(overrides: Partial<SleepOptions> & {
  controller?: Awaited<ReturnType<typeof fakeController>>;
  withSupervisor?: boolean;
  ignoreTerm?: boolean;
  /** When the sandbox started, ms since epoch. The clocks start at T0. */
  startedAt?: number;
} = {}) {
  const tr = await tracker(overrides.startedAt === undefined ? {} : { startedAt: overrides.startedAt });
  const ctrl = overrides.controller ?? (await fakeController());
  const logs: string[] = [];
  let syncCalls = 0;
  let stopHoldCalls = 0;
  let releaseCalls = 0;
  const sup = overrides.withSupervisor ? fakeSupervisor({ ignoreTerm: overrides.ignoreTerm }) : null;
  if (sup) await sup.startedCount(1);
  const restarter = sup
    ? createRestarter({
        stateDir: sup.stateDir,
        pollMs: 10,
        settleMs: 60,
        killAfterMs: 300,
        giveUpMs: 300,
        startTimeoutMs: 2_000,
        log: (l) => logs.push(l),
      })
    : null;
  const stateDir = sup?.stateDir ?? tempDir();
  const sequencePath = join(stateDir, "sleep-sequence");
  const sleeper = createSleeper({
    controllerUrl: ctrl.url,
    machineId: "m_1",
    sandboxId: "sb-1",
    secret: SECRET,
    clock: () => tr.clock.wall,
    monotonic: () => tr.clock.mono,
    configPath: tr.options.configPath,
    stateDir,
    sequencePath,
    dbPath: tr.db.path,
    idle: tr.idle,
    stopAndHold: restarter
      ? (signal) => {
          stopHoldCalls++;
          return restarter.stopAndHold(signal);
        }
      : async () => {
          stopHoldCalls++;
        },
    releaseAndStart: restarter
      ? () => {
          releaseCalls++;
          return restarter.releaseAndStart();
        }
      : async () => {
          releaseCalls++;
          return 4242;
        },
    sync: async () => {
      syncCalls++;
    },
    opPollMs: 15,
    opTimeoutMs: 500,
    stoppingRecoveryMs: 100,
    postRetryDelaysMs: [10, 10],
    log: (l) => logs.push(l),
    ...overrides,
  });
  closers.push(() => sleeper.close());
  return {
    tr,
    ctrl,
    sup,
    sleeper,
    logs,
    stateDir,
    sequencePath,
    backupPath: join(stateDir, DB_BACKUP_NAME),
    markerPath: join(stateDir, DB_BACKUP_MARKER_NAME),
    get syncCalls() {
      return syncCalls;
    },
    get stopHoldCalls() {
      return stopHoldCalls;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    async advance(ms: number) {
      let left = ms;
      do {
        const step = Math.min(left, 5_000);
        tr.clock.wall += step;
        tr.clock.mono += step;
        tr.cpu.total += step * 4;
        tr.cpu.busy += step * tr.cpu.cores;
        left -= step;
        await sleeper.tick();
      } while (left > 0);
    },
  };
}

test("an idle machine stays active before 5 idle minutes and enters standby at 5 idle minutes", async () => {
  const s = await setup();
  assert.equal(DEFAULT_IDLE_BEFORE_STANDBY_MS, 5 * 60_000);
  assert.equal(DEFAULT_STANDBY_MS, 60 * 60_000);
  assert.equal(DEFAULT_DRAIN_TIMEOUT_MS, 30_000);

  await s.advance(5 * 60_000 - 1);
  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(s.sleeper.status().drain, null);

  await s.advance(1);
  assert.equal(s.sleeper.status().phase, "standby");
  assert.equal(s.sleeper.status().drain, null);
});

test("a machine in standby enters draining after 1 hour", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });
  await s.advance(5 * 60_000);
  assert.equal(s.sleeper.status().phase, "standby");

  await s.advance(60 * 60_000 - 1);
  assert.equal(s.sleeper.status().phase, "standby");

  await s.advance(1);
  const st = s.sleeper.status();
  assert.equal(st.phase, "draining");
  assert.equal(st.drain?.sequence, 1);
  assert.equal(st.drain?.mode, "memory");
  assert.equal(st.drain?.wakeAfter, false);
  assert.equal(st.drain?.acked, false);
  assert.equal(st.drain?.startedAt, s.tr.clock.wall);
  assert.equal(st.drain?.deadlineAt, s.tr.clock.wall + 60_000);
});

test("standbySecs of 0 skips standby and moves straight from active to draining", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });

  await s.advance(4_999);
  assert.equal(s.sleeper.status().phase, "active");

  await s.advance(1);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("config.json overrides default timers and invalid values fall back to defaults", async () => {
  const s = await setup();
  writeFileSync(
    s.tr.options.configPath,
    JSON.stringify({ t3Token: "tok", idleBeforeStandbySecs: 10, standbySecs: 20, drainTimeoutSecs: 5 }),
  );

  await s.advance(10_000);
  assert.equal(s.sleeper.status().phase, "standby");
  await s.advance(20_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.deadlineAt, s.tr.clock.wall + 5_000);

  // Cancel back to active and write invalid values for idle and standby, valid for drain.
  s.tr.idle.activity();
  s.sleeper.notifyUse();
  assert.equal(s.sleeper.status().phase, "active");

  writeFileSync(
    s.tr.options.configPath,
    JSON.stringify({ t3Token: "tok", idleBeforeStandbySecs: 0, standbySecs: -1, drainTimeoutSecs: "nope" }),
  );
  await s.advance(10_000);
  assert.equal(s.sleeper.status().phase, "active");
  await s.advance(5 * 60_000 - 10_000);
  assert.equal(s.sleeper.status().phase, "standby");
});

test("config.json standbySecs of 0 skips standby", async () => {
  const s = await setup();
  writeFileSync(s.tr.options.configPath, JSON.stringify({ t3Token: "tok", idleBeforeStandbySecs: 5, standbySecs: 0, drainTimeoutSecs: 60 }));

  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("entering draining increments and persists the sleep sequence across restarts", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().drain?.sequence, 1);
  assert.equal(readFileSync(s.sequencePath, "utf8").trim(), "1");

  // Simulate a new daemon instance reading the same sleep-sequence file.
  const s2 = await setup({ sequencePath: s.sequencePath, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s2.advance(5_000);
  assert.equal(s2.sleeper.status().drain?.sequence, 2);
  assert.equal(readFileSync(s.sequencePath, "utf8").trim(), "2");
});

test("sleepAck with the active sequence marks acked true and moves immediately to quiescing and stopping", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  const ack = s.sleeper.sleepAck(1);
  assert.deepEqual(ack, { ok: true });

  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(s.sleeper.status().phase, "stopping");
  assert.equal(s.sleeper.status().drain?.acked, true);
  assert.deepEqual(JSON.parse(req.body.toString()), {
    sandboxId: "sb-1",
    sequence: 1,
    acked: true,
    mode: "memory",
    wakeAfter: false,
  });
  const ts = Number(req.headers["x-t3modal-timestamp"]);
  const nonce = String(req.headers["x-t3modal-nonce"]);
  assert.equal(
    req.headers["x-t3modal-signature"],
    sign(SECRET, { method: "POST", path: "/machines/m_1/sleep", timestamp: ts, nonce, body: req.body }),
  );
});

test("sleepAck with a wrong sequence or when not draining returns stale_sequence", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  assert.deepEqual(s.sleeper.sleepAck(1), { ok: false, error: "stale_sequence" });

  await s.advance(5_000);
  assert.deepEqual(s.sleeper.sleepAck(2), { ok: false, error: "stale_sequence" });
  assert.equal(s.sleeper.status().phase, "draining");
});

test("draining continues to quiescing with acked false when drainTimeoutMs elapses", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 30 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.deepEqual(JSON.parse(req.body.toString()), {
    sandboxId: "sb-1",
    sequence: 1,
    acked: false,
    mode: "memory",
    wakeAfter: false,
  });
});

test("use during standby cancels standby and returns to active", async () => {
  const causes: [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<void>][] = [
    [
      "activity",
      async (s) => {
        s.tr.idle.activity();
        s.sleeper.notifyUse();
      },
    ],
    [
      "keep-awake",
      async (s) => {
        s.tr.idle.keepAwake(5);
        s.sleeper.notifyUse();
      },
    ],
    [
      "running agent",
      async (s) => {
        s.tr.t3.threads = [runningThread("t1")];
        await s.advance(5_000);
      },
    ],
    [
      "person event in T3 db",
      async (s) => {
        s.tr.db.event("thread.visited");
        await s.advance(5_000);
      },
    ],
    [
      "CPU load",
      async (s) => {
        s.tr.cpu.cores = 2;
        await s.advance(30_000);
      },
    ],
    [
      "work due soon",
      async (s) => {
        s.tr.db.task("task-1", new Date(s.tr.clock.wall + 60_000).toISOString());
        await s.advance(5_000);
      },
    ],
    [
      "resume clock jump",
      async (s) => {
        s.tr.clock.wall += 31_000;
        assert.equal(s.sleeper.status().phase, "active");
      },
    ],
  ];
  for (const [name, trigger] of causes) {
    const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 60 * 60_000 } });
    await s.advance(5_000);
    assert.equal(s.sleeper.status().phase, "standby", `${name}: expected standby`);
    await trigger(s);
    assert.equal(s.sleeper.status().phase, "active", `${name}: expected cancel to active`);
  }
});

test("use during draining cancels the drain, clears the manifest, and rejects a late sleepAck", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  s.tr.idle.activity();
  s.sleeper.notifyUse();

  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(s.sleeper.status().drain, null);
  assert.deepEqual(s.sleeper.sleepAck(1), { ok: false, error: "stale_sequence" });
  assert.equal(s.stopHoldCalls, 0);
  assert.equal(s.ctrl.seen.length, 0);
});

test("an agent starting during draining cancels the drain on the next tick", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);

  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(s.sleeper.status().drain, null);
  assert.equal(s.stopHoldCalls, 0);
});

test("a person event during standby cancels standby in tick without needing a status call", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 10_000, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "standby");

  // Record a person event (keeps busy=false, only increments activitySeq) and advance past standbyMs
  // without calling status() in between, so tick() must cancel standby instead of entering draining.
  s.tr.db.event("thread.visited");
  await s.advance(10_000);

  assert.equal(s.sleeper.status().phase, "standby");
  assert.equal(s.sleeper.status().drain, null);
  assert.equal(s.stopHoldCalls, 0);
});

test("a person event during draining cancels the drain before quiescing", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 40 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  // Person event keeps busy=false and only bumps activitySeq; idle.tick() picks it up before drain ends.
  s.tr.db.event("thread.visited");
  await s.tr.idle.tick();
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(s.stopHoldCalls, 0);
  assert.equal(s.ctrl.seen.length, 0);
});

test("disk sleep quiescing stops T3 under t3.hold, checkpoints the WAL with TRUNCATE, clears stale backup files, runs sync, and skips T3 polling", async () => {
  const s = await setup({ withSupervisor: true, memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  const [firstPid] = s.sup!.started;
  writeFileSync(s.backupPath, "stale-copy");
  writeFileSync(s.markerPath, `${DB_BACKUP_NAME}\n`);
  // Write rows to T3's WAL database so a non-empty -wal file exists before quiescing.
  for (let i = 0; i < 10; i++) s.tr.db.event("thread.message-sent");
  const walPath = `${s.tr.db.path}-wal`;
  assert.ok(existsSync(walPath) && statSync(walPath).size > 0, "expected non-empty WAL before quiesce");
  // Close the fakeDatabase writer connection just as stopping T3 releases its handle.
  s.tr.db.close();

  await s.advance(5_000);
  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(JSON.parse(req.body.toString()).mode, "disk");

  assert.equal(alive(firstPid!), false);
  assert.equal(existsSync(s.sup!.holdPath), true);
  assert.equal(existsSync(s.markerPath), false);
  assert.equal(existsSync(s.backupPath), false);
  assert.equal(s.syncCalls, 1);
  assert.equal(existsSync(walPath) ? statSync(walPath).size : 0, 0, "expected WAL truncated to 0 bytes");
  // Verify the written events are safely inside the main database file.
  const checkDb = new DatabaseSync(s.tr.db.path, { readOnly: true });
  const count = (checkDb.prepare("SELECT COUNT(*) AS n FROM orchestration_events").get() as { n: number }).n;
  checkDb.close();
  assert.equal(count, 10);

  // Ticking during stopping does not poll T3 or flip agentsUnknown.
  const seenBefore = s.tr.t3.seen.length;
  await s.advance(5_000);
  assert.equal(s.tr.t3.seen.length, seenBefore);
  assert.equal(s.tr.idle.status().agentsUnknown, false);
});

test("quiescing skips WAL checkpoint cleanly when statev2.sqlite does not exist", async () => {
  const s = await setup({ memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  s.tr.db.close();
  rmSync(s.tr.db.path, { force: true });
  rmSync(`${s.tr.db.path}-wal`, { force: true });
  rmSync(`${s.tr.db.path}-shm`, { force: true });

  await s.advance(5_000);
  await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");

  assert.equal(existsSync(s.tr.db.path), false);
  assert.equal(s.syncCalls, 1);
});

test("use during quiescing aborts stop, removes t3.hold, restarts T3, sends no sleep, and returns to active", async () => {
  let enterSync!: () => void;
  const inSync = new Promise<void>((resolve) => (enterSync = resolve));
  let finishSync!: () => void;
  const syncGate = new Promise<void>((resolve) => (finishSync = resolve));
  const s = await setup({
    withSupervisor: true,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    sync: async () => {
      enterSync();
      await syncGate;
    },
  });
  const [firstPid] = s.sup!.started;
  s.tr.db.close();

  await s.advance(5_000);
  await inSync;
  assert.equal(s.sleeper.status().phase, "quiescing");
  assert.equal(existsSync(s.sup!.holdPath), true);
  assert.equal(alive(firstPid!), false);

  s.tr.idle.activity();
  s.sleeper.notifyUse();
  finishSync();

  await waitUntil(() => s.sleeper.status().phase === "active");
  assert.equal(s.sleeper.status().drain, null);
  assert.equal(existsSync(s.sup!.holdPath), false);
  assert.equal(s.sup!.started.length, 2);
  assert.equal(s.ctrl.seen.length, 0);
});

test("use during stopping does not cancel the sleep or restart T3", async () => {
  const s = await setup({ withSupervisor: true, memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 }, opTimeoutMs: 60_000 });
  s.tr.db.close();

  await s.advance(5_000);
  await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(s.sleeper.status().phase, "stopping");

  s.tr.idle.activity();
  s.sleeper.notifyUse();

  assert.equal(s.sleeper.status().phase, "stopping");
  assert.equal(s.releaseCalls, 0);
  assert.equal(existsSync(s.sup!.holdPath), true);
});

test("while stopping, the daemon polls GET /ops/:opId with signed requests", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 }, opTimeoutMs: 60_000 });
  await s.advance(5_000);

  const poll = await s.ctrl.waitForRequest((r) => r.method === "GET" && r.url === "/ops/op_1");
  const ts = Number(poll.headers["x-t3modal-timestamp"]);
  const nonce = String(poll.headers["x-t3modal-nonce"]);
  assert.equal(
    poll.headers["x-t3modal-signature"],
    sign(SECRET, { method: "GET", path: "/ops/op_1", timestamp: ts, nonce, body: Buffer.alloc(0) }),
  );
});

// §6.6: The disk snapshot fails
test("a failed snapshot restarts T3, resets the idle clock, returns to active, and retries after the next idle period", async () => {
  const ctrl = await fakeController({ opStatuses: [{ status: "running" }, { status: "failed", error: "snapshot timed out" }] });
  const s = await setup({ controller: ctrl, withSupervisor: true, memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  s.tr.db.close();

  await s.advance(5_000);
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");

  assert.equal(existsSync(s.sup!.holdPath), false);
  assert.equal(s.sup!.started.length, 2);
  assert.equal(s.sleeper.status().drain, null);
  assert.equal(s.tr.idle.idleMs(), 0);

  // Before a full new idle period, it stays active.
  await s.advance(4_999);
  assert.equal(s.sleeper.status().phase, "active");

  // After a full new idle period, it tries sleeping again.
  ctrl.setOpReplies([{ status: "running" }]);
  await s.advance(1);
  const secondSleep = await ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep" && JSON.parse(r.body.toString()).sequence === 2);
  assert.equal(JSON.parse(secondSleep.body.toString()).sequence, 2);
});

// §6.6: The controller is unreachable during a sleep
test("POST /sleep retries transiently on 503 and recovers to active if it keeps failing", async () => {
  const ctrl = await fakeController({ sleepStatuses: [503, 202] });
  const s = await setup({ controller: ctrl, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 }, opTimeoutMs: 60_000 });
  await s.advance(5_000);
  await ctrl.waitForRequest((r) => r.method === "GET" && r.url === "/ops/op_1");
  assert.equal(ctrl.seen.filter((r) => r.method === "POST").length, 2);
  assert.equal(s.sleeper.status().phase, "stopping");
  s.sleeper.close();

  const failingCtrl = await fakeController({ sleepStatuses: [409] });
  const s2 = await setup({ controller: failingCtrl, withSupervisor: true, memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  s2.tr.db.close();
  await s2.advance(5_000);
  await waitUntil(() => s2.releaseCalls === 1 && s2.sleeper.status().phase === "active");
  assert.equal(failingCtrl.seen.filter((r) => r.method === "POST").length, 1);
  assert.equal(existsSync(s2.sup!.holdPath), false);
});

/** Port 1 on the loopback address, where nothing listens, as when the controller can't be reached. */
const UNREACHABLE_CONTROLLER = "http://127.0.0.1:1";

/**
 * Records each wait the sleeper makes through node:timers/promises and ends it at once. sleep.ts
 * imports that setTimeout, and syncBuiltinESMExports passes the wrapper to its import.
 */
function recordWaits(): { waits: number[]; restore: () => void } {
  const timers = createRequire(import.meta.url)("node:timers/promises") as typeof import("node:timers/promises");
  const real = timers.setTimeout;
  const waits: number[] = [];
  timers.setTimeout = ((ms: number, value: unknown, options: unknown) => {
    waits.push(ms);
    return real(0, value, options as Parameters<typeof real>[2]);
  }) as typeof real;
  syncBuiltinESMExports();
  return {
    waits,
    restore() {
      timers.setTimeout = real;
      syncBuiltinESMExports();
    },
  };
}

const failedSleepRequests = (logs: string[]) => logs.filter((l) => l.startsWith("controller sleep request failed")).length;

// §6.6: The controller is unreachable during a sleep
test("a controller that can't be reached gets the sleep request 3 times, then the daemon returns to active and tries again after the next idle period", async () => {
  const s = await setup({
    controllerUrl: UNREACHABLE_CONTROLLER,
    withSupervisor: true,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
  });
  s.tr.db.close();

  await s.advance(5_000);
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");
  assert.equal(failedSleepRequests(s.logs), 3);
  assert.equal(existsSync(s.sup!.holdPath), false);

  await s.advance(4_999);
  assert.equal(failedSleepRequests(s.logs), 3);
  await s.advance(1);
  await waitUntil(() => failedSleepRequests(s.logs) === 6);
});

// §6.6: The controller is unreachable during a sleep
test("by default a sleep request the controller can't take is tried again 2 s and then 4 s after each failure", async (t) => {
  const recorded = recordWaits();
  t.after(recorded.restore);
  const s = await setup({
    controllerUrl: UNREACHABLE_CONTROLLER,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    postRetryDelaysMs: undefined,
  });

  await s.advance(5_000);
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");

  assert.equal(failedSleepRequests(s.logs), 3);
  // Sleepers that earlier tests left running poll every 10 to 20 ms through the same setTimeout, and
  // no other test uses the default retry delays, so the waits of 1 s or more are this sleep's.
  assert.deepEqual(recorded.waits.filter((ms) => ms >= 1_000), [2_000, 4_000]);
});

// §6.6: The controller is unreachable during a sleep
test("a memory sleep the controller can't take returns to active without restarting T3 and clears the database backup", async () => {
  let backedUp = 0;
  const s: Awaited<ReturnType<typeof setup>> = await setup({
    controllerUrl: UNREACHABLE_CONTROLLER,
    withSupervisor: true,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    backupDb: async () => {
      writeFileSync(s.backupPath, "backup");
      writeFileSync(s.markerPath, `${DB_BACKUP_NAME}\n`);
      backedUp++;
    },
  });

  await s.advance(5_000);
  await waitUntil(() => s.sleeper.status().phase === "active" && failedSleepRequests(s.logs) === 3);

  assert.equal(backedUp, 1);
  assert.equal(existsSync(s.markerPath), false);
  assert.equal(existsSync(s.backupPath), false);
  assert.equal(s.stopHoldCalls, 0);
  assert.equal(s.releaseCalls, 0);
  assert.equal(s.tr.idle.idleMs(), 0);
});

// §6.6: Ending the sandbox fails after the snapshot and state write
test("if the sandbox stays alive past stoppingRecoveryMs after op done, the daemon restarts T3 and returns to active", async () => {
  const ctrl = await fakeController({ opStatuses: [{ status: "done", mode: "disk" }] });
  const s = await setup({
    controller: ctrl,
    withSupervisor: true,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    stoppingRecoveryMs: 100,
  });
  s.tr.db.close();

  await s.advance(5_000);
  await waitUntil(() => ctrl.seen.filter((r) => r.method === "GET" && r.url === "/ops/op_1").length >= 2);
  assert.equal(s.sleeper.status().phase, "stopping");

  s.tr.clock.mono += 100;
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");
  assert.equal(existsSync(s.sup!.holdPath), false);
});

// §6.6: Ending the sandbox fails after the snapshot and state write
test("by default the daemon recovers 5 minutes after a finished sleep whose sandbox didn't end", async () => {
  const ctrl = await fakeController({ opStatuses: [{ status: "done", mode: "disk" }] });
  const s = await setup({
    controller: ctrl,
    withSupervisor: true,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    opTimeoutMs: HOUR,
    stoppingRecoveryMs: undefined,
  });
  s.tr.db.close();

  await s.advance(5_000);
  await waitUntil(() => ctrl.seen.filter((r) => r.method === "GET" && r.url === "/ops/op_1").length >= 2);
  s.tr.clock.mono += 5 * 60_000 - 1;
  const polls = ctrl.seen.length;
  await waitUntil(() => ctrl.seen.length >= polls + 2);
  assert.equal(s.sleeper.status().phase, "stopping");

  s.tr.clock.mono += 1;
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");
});

// §6.6: The controller crashes during an operation
test("if the sleep operation stays running past opTimeoutMs, the daemon restarts T3 and returns to active", async () => {
  const ctrl = await fakeController({ opStatuses: [{ status: "running" }] });
  const s = await setup({
    controller: ctrl,
    withSupervisor: true,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    opTimeoutMs: 200,
  });
  s.tr.db.close();

  await s.advance(5_000);
  await waitUntil(() => ctrl.seen.filter((r) => r.method === "GET" && r.url === "/ops/op_1").length >= 2);
  assert.equal(s.sleeper.status().phase, "stopping");

  s.tr.clock.mono += 200;
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");
  assert.equal(existsSync(s.sup!.holdPath), false);
});

test("restored updates sandboxId and cancels pre-restore standby or draining", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  s.tr.idle.restored(s.tr.clock.wall);
  s.sleeper.restored("sb-2");
  assert.equal(s.sleeper.status().phase, "active");

  await s.advance(5_000);
  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(JSON.parse(req.body.toString()).sandboxId, "sb-2");
});

test("an in-flight idle.tick() overlapping draining -> quiescing finishes before quiesce and cancels on detected activity", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 40 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  // Hold T3's response while a tick is in flight and let drainTimeoutMs expire.
  s.tr.t3.threads = [runningThread("t1")];
  const releaseT3 = s.tr.t3.hold();
  const ticking = s.sleeper.tick();
  await new Promise((resolve) => setTimeout(resolve, 80));

  // Must NOT enter quiescing while idle.tick() is still in flight.
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.stopHoldCalls, 0);

  releaseT3();
  await ticking;
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(s.stopHoldCalls, 0);
  assert.equal(s.ctrl.seen.length, 0);
});

test("use during stopAndHold aborts stopping T3, removes t3.hold, restarts T3, and returns to active", async () => {
  let enterStop!: () => void;
  const inStop = new Promise<void>((resolve) => (enterStop = resolve));
  let aborted = false;
  const s = await setup({
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 10 },
    stopAndHold: (signal) =>
      new Promise<void>((_resolve, reject) => {
        enterStop();
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("stop aborted"));
        });
      }),
  });

  await s.advance(5_000);
  await inStop;
  assert.equal(s.sleeper.status().phase, "quiescing");

  s.tr.idle.activity();
  s.sleeper.notifyUse();

  await waitUntil(() => s.sleeper.status().phase === "active");
  assert.equal(aborted, true);
  assert.equal(s.releaseCalls, 1);
  assert.equal(s.ctrl.seen.length, 0);
});

test("repeated drain and cancel cycles do not leak abort listeners on closeController", async () => {
  const origAdd = AbortSignal.prototype.addEventListener;
  const origRemove = AbortSignal.prototype.removeEventListener;
  let added = 0;
  let removed = 0;
  AbortSignal.prototype.addEventListener = function (...args: Parameters<typeof origAdd>) {
    added++;
    return origAdd.apply(this, args);
  };
  AbortSignal.prototype.removeEventListener = function (...args: Parameters<typeof origRemove>) {
    removed++;
    return origRemove.apply(this, args);
  };
  try {
    const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
    for (let i = 0; i < 10; i++) {
      assert.deepEqual(s.sleeper.drain(), { ok: true });
      s.tr.idle.activity();
      s.sleeper.notifyUse();
    }
    assert.ok(added >= 20, `expected >= 20 abort listeners added, got ${added}`);
    assert.equal(removed, added);
  } finally {
    AbortSignal.prototype.addEventListener = origAdd;
    AbortSignal.prototype.removeEventListener = origRemove;
  }
});

test("stoppingRecoveryMs still triggers recovery when GET /ops/:opId returns non-2xx after done, and logs the status", async () => {
  const ctrl = await fakeController({ opStatuses: [{ status: "done", mode: "disk" }, 503] });
  const s = await setup({
    controller: ctrl,
    withSupervisor: true,
    memorySleep: false,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    stoppingRecoveryMs: 100,
    opTimeoutMs: 60_000,
  });
  s.tr.db.close();

  await s.advance(5_000);
  await waitUntil(() => ctrl.seen.filter((r) => r.method === "GET" && r.url === "/ops/op_1").length >= 2);
  assert.equal(s.sleeper.status().phase, "stopping");

  s.tr.clock.mono += 100;
  await waitUntil(() => s.releaseCalls === 1 && s.sleeper.status().phase === "active");
  assert.ok(s.logs.some((l) => l.includes("503")));
});

test("drainTimeoutSecs over 32-bit setTimeout limit falls back to default and unsafe sleep-sequence resets safely", async () => {
  const s = await setup();
  writeFileSync(
    s.tr.options.configPath,
    JSON.stringify({ t3Token: "tok", idleBeforeStandbySecs: 5, standbySecs: 0, drainTimeoutSecs: 2_147_484 }),
  );
  writeFileSync(s.sequencePath, "999999999999999999999999999\n");

  await s.advance(5_000);
  const st = s.sleeper.status();
  assert.equal(st.phase, "draining");
  assert.equal(st.drain?.deadlineAt, s.tr.clock.wall + DEFAULT_DRAIN_TIMEOUT_MS);
  assert.equal(st.drain?.sequence, 1);
});

test("memory sleep keeps T3 running with no t3.hold, backs up the live database, writes the marker, syncs, and requests mode memory", async () => {
  const order: string[] = [];
  const s = await setup({
    withSupervisor: true,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    sync: async () => {
      assert.equal(existsSync(s.backupPath), true);
      assert.equal(readFileSync(s.markerPath, "utf8"), `${DB_BACKUP_NAME}\n`);
      order.push("sync");
    },
  });
  const [firstPid] = s.sup!.started;
  for (let i = 0; i < 8; i++) s.tr.db.event("thread.message-sent");

  await s.advance(5_000);
  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  order.push("post-sleep");

  assert.deepEqual(JSON.parse(req.body.toString()), {
    sandboxId: "sb-1",
    sequence: 1,
    acked: false,
    mode: "memory",
    wakeAfter: false,
  });
  assert.deepEqual(order, ["sync", "post-sleep"]);
  assert.equal(s.stopHoldCalls, 0);
  assert.equal(alive(firstPid!), true);
  assert.equal(existsSync(s.sup!.holdPath), false);
  assert.equal(existsSync(s.backupPath), true);
  assert.equal(readFileSync(s.markerPath, "utf8"), `${DB_BACKUP_NAME}\n`);

  const checkDb = new DatabaseSync(s.backupPath, { readOnly: true });
  try {
    const integrity = checkDb.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(integrity.integrity_check, "ok");
    const count = (checkDb.prepare("SELECT COUNT(*) AS n FROM orchestration_events").get() as { n: number }).n;
    assert.equal(count, 8);
  } finally {
    checkDb.close();
  }
});

test("config.json memorySleep false switches automatic idle sleep to disk and non-boolean falls back to memory", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  writeFileSync(s.tr.options.configPath, JSON.stringify({ t3Token: "tok", memorySleep: false }));

  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.mode, "disk");

  s.tr.idle.activity();
  s.sleeper.notifyUse();
  assert.equal(s.sleeper.status().phase, "active");

  writeFileSync(s.tr.options.configPath, JSON.stringify({ t3Token: "tok", memorySleep: "no" }));
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.mode, "memory");
});

test("activity during memory sleep quiescing cancels the sleep, clears backup files, sends no sleep, and does not restart T3", async () => {
  let enterSync!: () => void;
  const inSync = new Promise<void>((resolve) => (enterSync = resolve));
  let finishSync!: () => void;
  const syncGate = new Promise<void>((resolve) => (finishSync = resolve));
  const s = await setup({
    withSupervisor: true,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    sync: async () => {
      enterSync();
      await syncGate;
    },
  });
  const [firstPid] = s.sup!.started;

  await s.advance(5_000);
  await inSync;
  assert.equal(s.sleeper.status().phase, "quiescing");
  assert.equal(existsSync(s.markerPath), true);
  assert.equal(existsSync(s.backupPath), true);

  s.tr.idle.activity();
  s.sleeper.notifyUse();
  finishSync();

  await waitUntil(() => s.sleeper.status().phase === "active");
  assert.equal(s.sleeper.status().drain, null);
  assert.equal(existsSync(s.markerPath), false);
  assert.equal(existsSync(s.backupPath), false);
  assert.equal(s.releaseCalls, 0);
  assert.equal(alive(firstPid!), true);
  assert.equal(s.ctrl.seen.length, 0);
});

test("activity during memory sleep backup cancels before sync, clears backup files, and does not restart T3", async () => {
  let enterBackup!: () => void;
  const inBackup = new Promise<void>((resolve) => (enterBackup = resolve));
  let finishBackup!: () => void;
  const backupGate = new Promise<void>((resolve) => (finishBackup = resolve));
  const s = await setup({
    withSupervisor: true,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    backupDb: async () => {
      enterBackup();
      await backupGate;
      writeFileSync(s.backupPath, "copy");
      writeFileSync(s.markerPath, `${DB_BACKUP_NAME}\n`);
    },
  });

  await s.advance(5_000);
  await inBackup;
  assert.equal(s.sleeper.status().phase, "quiescing");

  s.tr.idle.activity();
  s.sleeper.notifyUse();
  finishBackup();

  await waitUntil(() => s.sleeper.status().phase === "active");
  assert.equal(s.syncCalls, 0);
  assert.equal(s.releaseCalls, 0);
  assert.equal(existsSync(s.markerPath), false);
  assert.equal(existsSync(s.backupPath), false);
  assert.equal(s.ctrl.seen.length, 0);
});

test("a failed backup or failed memory sleep operation clears backup files, resets idle, and returns to active without restarting T3", async () => {
  const s1 = await setup({
    withSupervisor: true,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    backupDb: async () => {
      throw new Error("backup boom");
    },
  });
  writeFileSync(s1.markerPath, `${DB_BACKUP_NAME}\n`);
  await s1.advance(5_000);
  await waitUntil(() => s1.sleeper.status().phase === "active" && s1.logs.some((l) => l.includes("backup boom")));
  assert.equal(s1.releaseCalls, 0);
  assert.equal(s1.syncCalls, 0);
  assert.equal(s1.ctrl.seen.length, 0);
  assert.equal(existsSync(s1.markerPath), false);
  assert.equal(s1.tr.idle.idleMs(), 0);
  s1.sleeper.close();

  const ctrl = await fakeController({ opStatuses: [{ status: "running" }, { status: "failed", error: "snapshot failed" }] });
  const s2 = await setup({
    controller: ctrl,
    withSupervisor: true,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
  });
  await s2.advance(5_000);
  await waitUntil(() => s2.sleeper.status().phase === "active" && s2.logs.some((l) => l.includes("snapshot failed")));
  assert.equal(s2.releaseCalls, 0);
  assert.equal(existsSync(s2.markerPath), false);
  assert.equal(existsSync(s2.backupPath), false);
  assert.equal(s2.tr.idle.idleMs(), 0);
});

test("restored during stopping clears backup files, aborts sleep polling, updates sandboxId, and returns to active", async () => {
  const ctrl = await fakeController({ opStatuses: [{ status: "running" }] });
  const s = await setup({
    controller: ctrl,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    opPollMs: 5_000,
    opTimeoutMs: 60_000,
  });

  await s.advance(5_000);
  await ctrl.waitForRequest((r) => r.method === "GET" && r.url === "/ops/op_1");
  assert.equal(s.sleeper.status().phase, "stopping");
  assert.equal(existsSync(s.markerPath), true);
  assert.equal(existsSync(s.backupPath), true);

  const pollsBefore = ctrl.seen.filter((r) => r.method === "GET").length;
  s.tr.idle.restored(s.tr.clock.wall);
  s.sleeper.restored("sb-restored");

  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(s.sleeper.status().drain, null);
  assert.equal(existsSync(s.markerPath), false);
  assert.equal(existsSync(s.backupPath), false);

  await s.advance(5_000);
  const req2 = await ctrl.waitForRequest(
    (r) => r.method === "POST" && r.url === "/machines/m_1/sleep" && JSON.parse(r.body.toString()).sequence === 2,
  );
  assert.equal(JSON.parse(req2.body.toString()).sandboxId, "sb-restored");
  assert.equal(ctrl.seen.filter((r) => r.method === "GET" && r.url === "/ops/op_1").length, pollsBefore);
});

test("drain upgrades an active memory drain to disk and never downgrades an active disk drain to memory", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  assert.deepEqual(s.sleeper.drain(), { ok: true });
  assert.equal(s.sleeper.status().drain?.mode, "memory");

  assert.deepEqual(s.sleeper.drain({ mode: "disk" }), { ok: true });
  assert.equal(s.sleeper.status().drain?.mode, "disk");

  assert.deepEqual(s.sleeper.drain({ mode: "memory" }), { ok: true });
  assert.equal(s.sleeper.status().drain?.mode, "disk");

  assert.deepEqual(s.sleeper.sleepAck(1), { ok: true });
  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(JSON.parse(req.body.toString()).mode, "disk");
  assert.equal(s.stopHoldCalls, 1);
});

test("a drain right after a checkpoint backup returns is refused until the controller says the snapshot ended", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });
  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");

  assert.deepEqual(s.sleeper.drain({ mode: "disk" }), { ok: false, error: "busy" });
  assert.equal(await s.sleeper.checkpointBackup(), "busy");

  assert.equal(s.sleeper.checkpointDone(), true);
  assert.deepEqual(s.sleeper.drain({ mode: "disk" }), { ok: true });
});

test("an idle sleep that comes due during the checkpoint hold waits and runs at the first tick after the hold ends", async () => {
  const s = await setup({ memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 10_000, drainTimeoutMs: 20 } });
  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");

  await s.advance(30_000);
  assert.equal(s.sleeper.status().phase, "standby");
  assert.equal(s.ctrl.seen.length, 0);

  s.sleeper.checkpointDone();
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
});

// §6.6: A checkpoint's controller dies after the backup
test("the checkpoint hold ends by itself after checkpointHoldMs in case the controller died", async () => {
  const s = await setup({ checkpointHoldMs: 60_000, timers: { drainTimeoutMs: 60_000 } });
  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");

  s.tr.clock.mono += 59_999;
  assert.deepEqual(s.sleeper.drain({}), { ok: false, error: "busy" });
  s.tr.clock.mono += 1;
  assert.deepEqual(s.sleeper.drain({}), { ok: true });
});

// §6.6: A checkpoint's controller dies after the backup
test("the checkpoint hold lasts 10 minutes by default", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });
  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");

  s.tr.clock.mono += 10 * 60_000 - 1;
  assert.deepEqual(s.sleeper.drain({}), { ok: false, error: "busy" });
  s.tr.clock.mono += 1;
  assert.deepEqual(s.sleeper.drain({}), { ok: true });
});

test("checkpointDone with no hold changes nothing", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });

  assert.equal(s.sleeper.checkpointDone(), false);
  assert.equal(s.sleeper.status().phase, "active");
  assert.deepEqual(s.sleeper.drain({}), { ok: true });
  assert.equal(s.sleeper.checkpointDone(), false);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("a failed checkpoint backup holds nothing", async () => {
  const s = await setup({
    timers: { drainTimeoutMs: 60_000 },
    backupDb: async () => {
      throw new Error("disk full");
    },
  });

  await assert.rejects(s.sleeper.checkpointBackup(), /disk full/);
  assert.deepEqual(s.sleeper.drain({}), { ok: true });
});

test("with standby off, an idle sleep waits for the checkpoint hold and runs at the first tick after it", async () => {
  const s = await setup({ memorySleep: false, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");

  await s.advance(20_000);
  assert.equal(s.sleeper.status().phase, "active");

  s.sleeper.checkpointDone();
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("a checkpoint backup during standby keeps the machine in standby", async () => {
  const s = await setup({ timers: { idleBeforeStandbyMs: 5_000, standbyMs: 60_000, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "standby");

  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");
  assert.equal(s.sleeper.status().phase, "standby");
});

test("from 23 hours an idle machine drains at the end of its idle period and skips standby", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR + 5 * 60_000, timers: { drainTimeoutMs: 60_000 } });

  await s.advance(5 * 60_000 - 5_000);
  assert.equal(s.sleeper.status().phase, "active");
  await s.advance(5_000);

  const st = s.sleeper.status();
  assert.equal(st.phase, "draining");
  assert.equal(st.drain?.mode, "memory");
  assert.equal(st.drain?.wakeAfter, false);
});

test("a machine just under 23 hours old enters standby as usual", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR + 5 * 60_000 + 1, timers: { drainTimeoutMs: 60_000 } });

  await s.advance(5 * 60_000);

  assert.equal(s.sleeper.status().phase, "standby");
});

test("from 23 hours a kept-awake machine drains with wakeAfter once no one has used it for its idle period", async () => {
  for (const minutes of [60, null]) {
    const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60_000 } });
    s.tr.idle.keepAwake(minutes);
    s.sleeper.notifyUse();

    await s.advance(5 * 60_000 - 5_000);
    assert.equal(s.sleeper.status().phase, "active", String(minutes));
    await s.advance(5_000);

    assert.equal(s.sleeper.status().phase, "draining", String(minutes));
    assert.equal(s.sleeper.status().drain?.wakeAfter, true, String(minutes));
  }
});

test("from 23 hours a machine with work due drains with wakeAfter", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60_000 } });
  s.tr.db.task("task-1", new Date(T0 + 7 * 60_000).toISOString());

  await s.advance(5 * 60_000);

  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.wakeAfter, true);
});

test("from 23 hours a person's use restarts the idle period before the rollover", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60_000 } });
  s.tr.idle.keepAwake(60);
  await s.advance(2 * 60_000);
  s.tr.idle.activity();
  s.sleeper.notifyUse();

  await s.advance(5 * 60_000 - 5_000);
  assert.equal(s.sleeper.status().phase, "active");
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("from 23 hours a working agent, CPU load or can't-tell holds off the rollover without starting a drain", async () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const causes: [string, (s: S) => void, (s: S) => void][] = [
    ["working agent", (s) => (s.tr.t3.threads = [runningThread("t1")]), (s) => (s.tr.t3.threads = [])],
    ["CPU load", (s) => (s.tr.cpu.cores = 2), (s) => (s.tr.cpu.cores = 0)],
    ["can't tell", (s) => (s.tr.t3.status = 500), (s) => (s.tr.t3.status = 200)],
  ];
  for (const [name, cause, end] of causes) {
    const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60 * 60_000 } });
    s.tr.idle.keepAwake(60);
    s.sleeper.notifyUse();
    await s.advance(5_000);
    cause(s);
    await s.advance(10 * 60_000);
    assert.equal(s.sleeper.status().phase, "active", name);

    end(s);
    for (let i = 0; i < 12 && s.sleeper.status().phase === "active"; i++) await s.advance(5_000);
    assert.equal(s.sleeper.status().phase, "draining", name);
    assert.equal(s.sleeper.status().drain?.sequence, 1, name);
  }
});

test("from 23 hours the rollover waits for maintenance or a checkpoint hold without starting a drain", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60 * 60_000 } });
  s.tr.idle.keepAwake(60);
  const release = s.sleeper.beginMaintenance()!;
  await s.advance(6 * 60_000);
  assert.equal(s.sleeper.status().phase, "active");
  release();
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.sequence, 1);

  const t = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60 * 60_000 } });
  t.tr.idle.keepAwake(60);
  assert.equal(await t.sleeper.checkpointBackup(), "backed_up");
  await t.advance(6 * 60_000);
  assert.equal(t.sleeper.status().phase, "active");
  t.sleeper.checkpointDone();
  await t.advance(5_000);
  assert.equal(t.sleeper.status().phase, "draining");
  assert.equal(t.sleeper.status().drain?.sequence, 1);
});

test("a person's event in T3 during a rollover's drain cancels it", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60_000 } });
  s.tr.idle.keepAwake(60);
  await s.advance(5 * 60_000);
  assert.equal(s.sleeper.status().phase, "draining");

  s.tr.db.event("thread.visited");
  await s.advance(5_000);

  assert.equal(s.sleeper.status().phase, "active");
});

test("an agent starting during a rollover's drain cancels it", async () => {
  const s = await setup({ startedAt: T0 - 23 * HOUR, timers: { drainTimeoutMs: 60_000 } });
  s.tr.idle.keepAwake(60);
  await s.advance(5 * 60_000);
  assert.equal(s.sleeper.status().phase, "draining");

  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);

  assert.equal(s.sleeper.status().phase, "active");
});

const FORCED = 23 * HOUR + 40 * 60_000;

test("at 23 hours 40 minutes a person's sleep under way keeps its wakeAfter and nothing cancels it", async () => {
  const s = await setup({ startedAt: T0 - FORCED + 3_000, timers: { drainTimeoutMs: 60_000 } });
  assert.deepEqual(s.sleeper.drain({}), { ok: true });

  await s.advance(5_000);
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);

  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.sequence, 1);
  assert.equal(s.sleeper.status().drain?.wakeAfter, false);
});

test("at 23 hours 40 minutes a rollover's drain under way becomes a forced rollover with wakeAfter", async () => {
  const s = await setup({ startedAt: T0 - FORCED + 10 * 60_000, timers: { drainTimeoutMs: 60 * 60_000 } });
  await s.advance(10 * 60_000 - 5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.wakeAfter, false);

  await s.advance(5_000);
  assert.equal(s.sleeper.status().drain?.wakeAfter, true);
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.sequence, 1);
});

test("at 23 hours 40 minutes a busy machine drains with wakeAfter", async () => {
  const s = await setup({ startedAt: T0 - FORCED + 10_000, timers: { drainTimeoutMs: 60_000 } });
  s.tr.t3.threads = [runningThread("t1")];

  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "active");
  await s.advance(5_000);

  const st = s.sleeper.status();
  assert.equal(st.phase, "draining");
  assert.equal(st.drain?.mode, "memory");
  assert.equal(st.drain?.wakeAfter, true);
});

test("use and busy states don't cancel a forced rollover", async () => {
  const s = await setup({ startedAt: T0 - FORCED, timers: { drainTimeoutMs: 50 } });
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  s.tr.idle.activity();
  s.sleeper.notifyUse();
  s.tr.idle.keepAwake(30);
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");

  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(JSON.parse(req.body.toString()).wakeAfter, true);
});

test("a forced rollover waits for a checkpoint hold and starts at the first tick after it ends", async () => {
  const s = await setup({ startedAt: T0 - FORCED, timers: { drainTimeoutMs: 60_000 } });
  s.tr.t3.threads = [runningThread("t1")];
  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");

  await s.advance(60_000);
  assert.equal(s.sleeper.status().phase, "active");

  s.sleeper.checkpointDone();
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("a forced rollover waits for maintenance, and maintenance gets busy once it runs", async () => {
  const s = await setup({ startedAt: T0 - FORCED, timers: { drainTimeoutMs: 60_000 } });
  const release = s.sleeper.beginMaintenance()!;

  await s.advance(30_000);
  assert.equal(s.sleeper.status().phase, "active");

  release();
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.beginMaintenance(), null);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("a forced memory rollover whose backup fails falls back to a disk sleep with wakeAfter", async () => {
  const s = await setup({
    startedAt: T0 - FORCED,
    timers: { drainTimeoutMs: 20 },
    backupDb: async () => {
      throw new Error("disk full");
    },
  });
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);

  const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  const body = JSON.parse(req.body.toString());
  assert.equal(body.mode, "disk");
  assert.equal(body.wakeAfter, true);
  assert.equal(s.stopHoldCalls, 1);
  assert.equal(s.syncCalls, 1);
});

test("a forced rollover's backup that fails after the sleeper closed doesn't fall back to a disk sleep or restart T3", async () => {
  let fail: (e: Error) => void = () => {};
  const s = await setup({
    startedAt: T0 - FORCED,
    timers: { drainTimeoutMs: 20 },
    backupDb: () => new Promise((_, reject) => (fail = reject)),
  });
  await s.advance(5_000);
  await waitUntil(() => s.sleeper.status().phase === "quiescing");

  s.sleeper.close();
  fail(new Error("disk full"));
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(s.stopHoldCalls, 0);
  assert.equal(s.releaseCalls, 0);
});

test("a forced rollover the controller refuses returns to active and starts again at the next tick", async () => {
  const ctrl = await fakeController({ sleepStatuses: [409] });
  const s = await setup({ controller: ctrl, startedAt: T0 - FORCED, timers: { drainTimeoutMs: 20 } });
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);
  await ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  await waitUntil(() => s.sleeper.status().phase === "active");

  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.sequence, 2);
});

// §6.6: The controller is unreachable during a sleep
test("a forced rollover whose controller can't be reached returns to active and starts again at the next tick", async () => {
  const s = await setup({ controllerUrl: UNREACHABLE_CONTROLLER, startedAt: T0 - FORCED, timers: { drainTimeoutMs: 20 } });
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);
  await waitUntil(() => failedSleepRequests(s.logs) === 3 && s.sleeper.status().phase === "active");

  await s.advance(5_000);
  assert.equal(s.sleeper.status().drain?.sequence, 2);
  await waitUntil(() => failedSleepRequests(s.logs) === 6);
});

test("after a memory restore the rollover counts from the new start", async () => {
  const s = await setup({ startedAt: T0 - FORCED, timers: { drainTimeoutMs: 60_000 } });
  s.tr.t3.threads = [runningThread("t1")];
  s.tr.idle.restored(T0);
  s.sleeper.restored("sb-2");

  await s.advance(60_000);

  assert.equal(s.sleeper.status().phase, "active");
});

test("rollover starts a forced rollover at any age, with wakeAfter", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);

  assert.deepEqual(s.sleeper.rollover(), { ok: true, rollover: "started" });

  assert.equal(s.sleeper.status().phase, "draining");
  assert.equal(s.sleeper.status().drain?.wakeAfter, true);
  assert.equal(s.sleeper.status().drain?.mode, "memory");
  s.sleeper.notifyUse();
  assert.equal(s.sleeper.status().phase, "draining");
});

test("rollover joins a forced rollover or a sleep already under way", async () => {
  const s = await setup({ memorySleep: false, timers: { drainTimeoutMs: 60_000 } });
  assert.equal(s.sleeper.rollover().ok, true);
  assert.deepEqual(s.sleeper.rollover(), { ok: true, rollover: "joined" });

  const t = await setup({ memorySleep: false, timers: { drainTimeoutMs: 20 } });
  assert.deepEqual(t.sleeper.drain({}), { ok: true });
  await t.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.equal(t.sleeper.status().phase, "stopping");
  assert.deepEqual(t.sleeper.rollover(), { ok: true, rollover: "joined" });
});

test("rollover turns a running drain into a forced one with wakeAfter", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });
  assert.deepEqual(s.sleeper.drain({}), { ok: true });

  assert.deepEqual(s.sleeper.rollover(), { ok: true, rollover: "joined" });

  assert.equal(s.sleeper.status().drain?.wakeAfter, true);
  s.tr.t3.threads = [runningThread("t1")];
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
});

test("rollover answers busy during maintenance or a checkpoint hold", async () => {
  const s = await setup({ timers: { drainTimeoutMs: 60_000 } });
  const release = s.sleeper.beginMaintenance()!;
  assert.deepEqual(s.sleeper.rollover(), { ok: false, error: "busy" });
  release();

  assert.equal(await s.sleeper.checkpointBackup(), "backed_up");
  assert.deepEqual(s.sleeper.rollover(), { ok: false, error: "busy" });
  s.sleeper.checkpointDone();
  assert.deepEqual(s.sleeper.rollover(), { ok: true, rollover: "started" });
});

test("a clone's hold, wired as main.ts wires it, ends at the forced rollover, which then starts", async () => {
  // The sandbox is 200 ms short of its forced rollover, so the clone may hold off sleep that long.
  const s = await setup({ startedAt: T0 - FORCED + 200, timers: { drainTimeoutMs: 60_000 } });
  assert.equal(ROLLOVER_FORCED_MS, FORCED);
  const home = tempDir();
  const projects = createProjects({
    home,
    t3: {
      // A clone that never ends.
      startClone: async () => ({ projectId: "proj-1", finished: new Promise(() => {}) }),
      cloneRunning: async () => true,
      revokeLeftovers: async () => {},
      findProject: async () => null,
      deleteProject: async () => {},
    },
    beginMaintenance: s.sleeper.beginMaintenance,
    untilForcedRollover: () => s.tr.idle.startedAt() + ROLLOVER_FORCED_MS - s.tr.clock.wall,
    log: (l) => s.logs.push(l),
  });
  const server = createServer((req, res) => projects(req, res, new URL(req.url ?? "/", "http://d").pathname));
  closers.push(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/projects`, {
    method: "POST",
    body: JSON.stringify({ repo: "octocat/Hello-World" }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 202);

  // Past 23:40 with the clone's hold still on, the forced rollover waits.
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "active");

  // The hold ends at the time it had left, and the next tick starts the forced rollover.
  await waitUntil(() => s.logs.some((l) => l.includes("at the forced rollover")));
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
});

/** Terminal commands that log each call, with a record that holds until release() when held. */
function fakeTerminalCommands(order: string[] = []) {
  let release: (() => void) | null = null;
  const state = {
    signals: [] as AbortSignal[],
    discards: 0,
    hold() {
      const held = new Promise<void>((r) => (release = r));
      state.record = async (signal: AbortSignal) => {
        state.signals.push(signal);
        order.push("record");
        await held;
      };
    },
    release: () => release?.(),
    record: async (signal: AbortSignal) => {
      state.signals.push(signal);
      order.push("record");
    },
  };
  return Object.assign(state, {
    terminals: {
      record: (signal: AbortSignal) => state.record(signal),
      discard: () => {
        state.discards++;
        order.push("discard");
      },
    },
  });
}

test("records terminals before quiescing, for a memory sleep and for a disk sleep", async () => {
  for (const mode of ["memory", "disk"] as const) {
    const order: string[] = [];
    const cmds = fakeTerminalCommands(order);
    const s = await setup({
      memorySleep: mode === "memory",
      terminals: cmds.terminals,
      timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
      backupDb: async () => void order.push("backup"),
      stopAndHold: async () => void order.push("stop"),
    });
    await s.advance(5_000);
    const req = await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
    assert.equal(JSON.parse(req.body.toString()).mode, mode);
    assert.deepEqual(order, ["record", mode === "memory" ? "backup" : "stop"]);
    assert.equal(cmds.signals[0]!.aborted, false);
  }
});

test("a recording that hangs doesn't hold the sleep past its limit, and its record is discarded", async () => {
  const order: string[] = [];
  const cmds = fakeTerminalCommands(order);
  cmds.hold();
  const s = await setup({ terminals: cmds.terminals, recordTimeoutMs: 100, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  const started = Date.now();
  await s.advance(5_000);
  await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.ok(Date.now() - started < 2_000);
  assert.equal(cmds.signals[0]!.aborted, true);
  assert.deepEqual(order, ["record", "discard"]);
  assert.ok(s.logs.includes("recording terminal commands took over 0.1 s, so the sleep goes on without them"));
  cmds.release();
});

test("a recording that ends in time keeps its record, even when the drain outlasts the recording's limit", async () => {
  const order: string[] = [];
  const cmds = fakeTerminalCommands(order);
  const s = await setup({ terminals: cmds.terminals, recordTimeoutMs: 50, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 200 } });
  await s.advance(5_000);
  await s.ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  assert.deepEqual(order, ["record"]);
  assert.equal(cmds.signals[0]!.aborted, false);
  assert.ok(!s.logs.some((l) => l.startsWith("recording terminal commands took over")));
});

test("the recording runs while the drain waits for the laptop, so a quick one adds no wait", async () => {
  const order: string[] = [];
  const cmds = fakeTerminalCommands(order);
  const s = await setup({ terminals: cmds.terminals, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  assert.equal(s.sleeper.status().phase, "draining");
  assert.deepEqual(order, ["record"]);
});

test("a cancelled drain aborts the recording and removes the record it wrote", async () => {
  const order: string[] = [];
  const cmds = fakeTerminalCommands(order);
  const s = await setup({ terminals: cmds.terminals, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 60_000 } });
  await s.advance(5_000);
  s.tr.idle.activity();
  s.sleeper.notifyUse();
  assert.equal(s.sleeper.status().phase, "active");
  assert.equal(cmds.signals[0]!.aborted, true);
  assert.deepEqual(order, ["record", "discard"]);
});

test("a sleep the controller refuses removes the record it wrote", async () => {
  const order: string[] = [];
  const cmds = fakeTerminalCommands(order);
  const ctrl = await fakeController({ sleepStatuses: [409] });
  const s = await setup({ controller: ctrl, terminals: cmds.terminals, timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 } });
  await s.advance(5_000);
  await ctrl.waitForRequest((r) => r.method === "POST" && r.url === "/machines/m_1/sleep");
  for (let i = 0; i < 200 && s.sleeper.status().phase !== "active"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.sleeper.status().phase, "active");
  assert.deepEqual(order, ["record", "discard"]);
});

test("the recording waits 10 s at most by default", () => {
  assert.equal(DEFAULT_RECORD_TIMEOUT_MS, 10_000);
});

test("use while quiescing waits on the recording cancels the sleep before T3 stops", async () => {
  const order: string[] = [];
  const cmds = fakeTerminalCommands(order);
  cmds.hold();
  const s = await setup({
    memorySleep: false,
    terminals: cmds.terminals,
    timers: { idleBeforeStandbyMs: 5_000, standbyMs: 0, drainTimeoutMs: 20 },
    stopAndHold: async () => void order.push("stop"),
  });
  await s.advance(5_000);
  for (let i = 0; i < 200 && s.sleeper.status().phase !== "quiescing"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.sleeper.status().phase, "quiescing");
  s.sleeper.notifyUse();
  cmds.release();
  for (let i = 0; i < 200 && s.sleeper.status().phase !== "active"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.sleeper.status().phase, "active");
  assert.ok(!order.includes("stop"), order.join(","));
  assert.equal(s.ctrl.seen.length, 0);
});

test("a memory restore removes the record", async () => {
  const cmds = fakeTerminalCommands();
  const s = await setup({ terminals: cmds.terminals });
  s.sleeper.restored("sb-2");
  assert.equal(cmds.discards, 1);
});
