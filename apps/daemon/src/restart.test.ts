import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { after, test } from "node:test";
import { createRestarter, KILL_AFTER_MS, START_TIMEOUT_MS, type RestarterOptions } from "./restart.ts";
import { alive, cleanUp, fakeSupervisor, tempDir } from "./testkit.ts";

after(cleanUp);

/** A restarter with timings short enough for tests. */
function restarter(stateDir: string, overrides: Partial<RestarterOptions> = {}) {
  const logs: string[] = [];
  const r = createRestarter({ stateDir, pollMs: 10, settleMs: 150, killAfterMs: 300, giveUpMs: 300, startTimeoutMs: 2_000, log: (l) => logs.push(l), ...overrides });
  return { ...r, logs };
}

test("a restart stops T3 by its recorded PID, removes the hold, and answers with the PID of the T3 that started after", async () => {
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  const r = restarter(sup.stateDir);

  const pid = await r.restart();

  assert.equal(alive(first!), false);
  assert.deepEqual(sup.started, [first, pid]);
  assert.equal(existsSync(sup.holdPath), false);
});

test("while the restart stops T3, the hold keeps the supervisor from starting it again", async () => {
  const sup = fakeSupervisor();
  await sup.startedCount(1);
  const r = restarter(sup.stateDir, { settleMs: 400 });

  const restarting = r.restart();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const during = sup.started.length;
  await restarting;

  assert.equal(during, 1);
});

test("a PID recorded after the hold was made is stopped too, and the answer names the T3 started after the hold", async () => {
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  sup.raceNextStart();
  const r = restarter(sup.stateDir, { settleMs: 500 });

  const pid = await r.restart();

  const [, raced] = sup.started;
  assert.equal(sup.started.length, 3);
  assert.equal(alive(first!), false);
  assert.equal(alive(raced!), false);
  assert.equal(pid, sup.started[2]);
});

test("a T3 that ignores SIGTERM gets SIGKILL once killAfterMs has passed, and not before", async () => {
  const sup = fakeSupervisor({ ignoreTerm: true });
  const [first] = await sup.startedCount(1);
  sup.ignoreTerm = false;
  const r = restarter(sup.stateDir, { killAfterMs: 400 });

  const t = Date.now();
  await r.restart();

  assert.equal(alive(first!), false);
  assert.ok(Date.now() - t >= 400, `restart took ${Date.now() - t} ms`);
  assert.ok(r.logs.some((l) => l.includes("SIGKILL")));
});

test("T3 gets 10 s to stop before SIGKILL and 65 s to start again", () => {
  assert.equal(KILL_AFTER_MS, 10_000);
  assert.equal(START_TIMEOUT_MS, 65_000);
});

test("when stopping fails, the hold is removed and the restart fails", async () => {
  const sup = fakeSupervisor();
  sup.keepPidFile(); // the PID file never goes, as if the process never stopped
  await sup.startedCount(1);
  const r = restarter(sup.stateDir);

  await assert.rejects(r.restart(), /did not stop/);

  assert.equal(existsSync(sup.holdPath), false);
});

test("when T3 doesn't start again in time, the restart fails and the hold is gone", async () => {
  const dir = tempDir();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));
  writeFileSync(join(dir, "t3.pid"), `${child.pid}\n`);
  // No supervisor: the PID file goes when the process ends, and nothing starts T3 again.
  child.once("exit", () => rmSync(join(dir, "t3.pid")));
  const r = restarter(dir, { startTimeoutMs: 300 });

  await assert.rejects(r.restart(), /didn't start again/);

  assert.equal(existsSync(join(dir, "t3.hold")), false);
});

for (const text of ["", "0", "1", "-1", "abc", "2147483648", "99999999999999999999", String(process.pid)]) {
  test(`a PID file holding ${JSON.stringify(text)} signals nothing and counts as T3 still running`, async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "t3.pid"), text);
    const signalled: number[] = [];
    const r = restarter(dir, {
      killAfterMs: 50,
      giveUpMs: 50,
      kill: (pid) => {
        signalled.push(pid);
      },
    });

    await assert.rejects(r.restart(), /did not stop/);

    assert.deepEqual(signalled, []);
    assert.equal(existsSync(join(dir, "t3.hold")), false);
  });
}

test("PID boundaries 2 and 2147483647 are valid PIDs", async () => {
  for (const valid of [2, 2_147_483_647]) {
    if (valid === process.pid) continue;
    const dir = tempDir();
    const r = restarter(dir, { settleMs: 20 });
    const p = r.restart();
    setTimeout(() => writeFileSync(join(dir, "t3.pid"), `${valid}\n`), 40);
    assert.equal(await p, valid);
  }
});

test("an empty PID file during stop is read again until the real PID appears and stops", async () => {
  const dir = tempDir();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));
  writeFileSync(join(dir, "t3.pid"), "");
  child.once("exit", () => {
    rmSync(join(dir, "t3.pid"), { force: true });
    // After the hold is removed, write a new PID to simulate init.sh restarting T3.
    const waitHold = setInterval(() => {
      if (!existsSync(join(dir, "t3.hold"))) {
        clearInterval(waitHold);
        writeFileSync(join(dir, "t3.pid"), "99999\n");
      }
    }, 10);
  });
  setTimeout(() => writeFileSync(join(dir, "t3.pid"), `${child.pid}\n`), 50);
  const r = restarter(dir);

  const pid = await r.restart();

  assert.equal(alive(child.pid!), false);
  assert.equal(pid, 99999);
});

test("an empty PID file while waiting for T3 to start is read again until a PID is written", async () => {
  const dir = tempDir();
  const r = restarter(dir, { settleMs: 40 });

  const restarting = r.restart();
  setTimeout(() => writeFileSync(join(dir, "t3.pid"), ""), 70);
  setTimeout(() => writeFileSync(join(dir, "t3.pid"), "54321\n"), 130);

  assert.equal(await restarting, 54321);
});

test("a failed restart does not block the next restart", async () => {
  const sup = fakeSupervisor();
  sup.keepPidFile();
  const [first] = await sup.startedCount(1);
  const r = restarter(sup.stateDir, { killAfterMs: 60, giveUpMs: 60 });

  await assert.rejects(r.restart(), /did not stop/);
  sup.keepPid = false;
  rmSync(sup.pidPath, { force: true });
  const [, second] = await sup.startedCount(2);

  const third = await r.restart();

  assert.equal(alive(first!), false);
  assert.equal(alive(second!), false);
  assert.equal(third, sup.started[2]);
});

test("EPERM while a newly spawned T3 drops privileges is retried on the next poll", async () => {
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  let blocked = 2;
  const r = restarter(sup.stateDir, {
    kill: (pid, sig) => {
      if (blocked-- > 0) {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      process.kill(pid, sig);
    },
  });

  const second = await r.restart();

  assert.equal(alive(first!), false);
  assert.equal(second, sup.started[1]);
  assert.ok(blocked <= 0);
});

test("restarting creates a missing state directory before making the hold file", async () => {
  const dir = join(tempDir(), "missing", ".t3modal");
  const r = restarter(dir, { settleMs: 40 });

  const restarting = r.restart();
  setTimeout(() => writeFileSync(join(dir, "t3.pid"), "77777\n"), 90);

  assert.equal(await restarting, 77777);
  assert.equal(existsSync(join(dir, "t3.hold")), false);
});

test("a raced PID resets the settle timer so stop waits a full settleMs after it exits", async () => {
  const dir = tempDir();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));
  let goneAt = 0;
  child.once("exit", () => {
    rmSync(join(dir, "t3.pid"), { force: true });
    goneAt = performance.now();
  });
  const r = restarter(dir, { settleMs: 250, startTimeoutMs: 1_000 });

  const restarting = r.restart();
  // Wait 150 ms while t3.pid is missing (goneSince is set), then write the raced PID.
  setTimeout(() => writeFileSync(join(dir, "t3.pid"), `${child.pid}\n`), 150);
  // Wait until the hold is removed, measure how long after the raced child exited.
  let holdRemovedAt = 0;
  const watch = setInterval(() => {
    if (goneAt > 0 && !existsSync(join(dir, "t3.hold"))) {
      clearInterval(watch);
      holdRemovedAt = performance.now();
      writeFileSync(join(dir, "t3.pid"), "88888\n");
    }
  }, 10);

  assert.equal(await restarting, 88888);
  assert.ok(holdRemovedAt - goneAt >= 220, `hold removed ${holdRemovedAt - goneAt} ms after raced PID exited`);
});

test("restarts run one at a time", async () => {
  const sup = fakeSupervisor();
  await sup.startedCount(1);
  const r = restarter(sup.stateDir);

  const [a, b] = await Promise.all([r.restart(), r.restart()]);

  assert.notEqual(a, b);
  assert.deepEqual(sup.started.slice(1), [a, b]);
});

test("stopAndHold creates t3.hold, stops T3 by PID, and leaves t3.hold in place", async () => {
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  const r = restarter(sup.stateDir);

  await r.stopAndHold();

  assert.equal(alive(first!), false);
  assert.equal(existsSync(sup.holdPath), true);
  assert.deepEqual(sup.started, [first]);
});

test("aborting stopAndHold stops waiting at once and removes t3.hold", async () => {
  const sup = fakeSupervisor({ ignoreTerm: true });
  await sup.startedCount(1);
  const r = restarter(sup.stateDir, { pollMs: 2_000, killAfterMs: 5_000, giveUpMs: 5_000 });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);

  const t = performance.now();
  await assert.rejects(r.stopAndHold(ac.signal), /aborted/i);

  assert.ok(performance.now() - t < 500, `abort took ${performance.now() - t} ms`);
  assert.equal(existsSync(sup.holdPath), false);

  // An already-aborted signal rejects without signaling T3 or creating t3.hold.
  let signals = 0;
  const r2 = restarter(sup.stateDir, { kill: () => { signals++; } });
  await assert.rejects(r2.stopAndHold(ac.signal), /aborted/i);
  assert.equal(signals, 0);
  assert.equal(existsSync(sup.holdPath), false);
});

test("releaseAndStart removes t3.hold and waits for the supervisor to start a new T3 PID", async () => {
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  const r = restarter(sup.stateDir);
  await r.stopAndHold();
  assert.equal(existsSync(sup.holdPath), true);

  const second = await r.releaseAndStart();

  assert.equal(existsSync(sup.holdPath), false);
  assert.notEqual(second, first);
  assert.deepEqual(sup.started, [first, second]);
});
