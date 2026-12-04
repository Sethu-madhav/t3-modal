import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { backupDatabase, clearDatabaseBackup, DB_BACKUP_MARKER_NAME, DB_BACKUP_NAME } from "./backup.ts";
import { cleanUp, fakeDatabase, tempDir } from "./testkit.ts";

after(cleanUp);

test("online backup copies a live WAL database, passes integrity_check, and writes the marker", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const fake = fakeDatabase(dbDir);
  for (let i = 0; i < 20; i++) {
    fake.event("thread.created", "user");
  }
  // Keep the live WAL writer connection open during backup, just as T3 does.
  assert.ok(existsSync(`${fake.path}-wal`));

  const result = await backupDatabase({ dbPath: fake.path, stateDir });
  assert.equal(result, "backed_up");

  const backupPath = join(stateDir, DB_BACKUP_NAME);
  const markerPath = join(stateDir, DB_BACKUP_MARKER_NAME);
  assert.equal(existsSync(backupPath), true);
  assert.equal(existsSync(markerPath), true);
  assert.equal(readFileSync(markerPath, "utf8"), `${DB_BACKUP_NAME}\n`);
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);
  assert.equal(statSync(markerPath).mode & 0o777, 0o600);

  const restored = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const check = restored.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(check.integrity_check, "ok");
    const count = (restored.prepare("SELECT COUNT(*) AS n FROM orchestration_events").get() as { n: number }).n;
    assert.equal(count, 20);
  } finally {
    restored.close();
  }
  fake.close();
});

test("online backup removes any prior marker before writing a new copy through temp files", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const fake = fakeDatabase(dbDir);
  fake.event("thread.created", "user");

  const markerPath = join(stateDir, DB_BACKUP_MARKER_NAME);
  const backupPath = join(stateDir, DB_BACKUP_NAME);
  writeFileSync(markerPath, `${DB_BACKUP_NAME}\n`);
  writeFileSync(backupPath, "stale-backup");

  let sawMarkerDuringBackup = true;
  let sawTempDest = false;
  let sawTempModeBeforeWrite = 0;
  let sourceWasReadOnly = false;
  await backupDatabase({
    dbPath: fake.path,
    stateDir,
    backupFn: async (db, dest) => {
      sawMarkerDuringBackup = existsSync(markerPath);
      sawTempDest = dest.startsWith(join(stateDir, `${DB_BACKUP_NAME}.`)) && dest.endsWith(".tmp");
      sawTempModeBeforeWrite = statSync(dest).mode & 0o777;
      try {
        db.exec("CREATE TABLE should_fail_readonly (x INTEGER)");
      } catch {
        sourceWasReadOnly = true;
      }
      writeFileSync(dest, "new-copy");
      return 1;
    },
  });

  assert.equal(sawMarkerDuringBackup, false);
  assert.equal(sawTempDest, true);
  assert.equal(sawTempModeBeforeWrite, 0o600);
  assert.equal(sourceWasReadOnly, true);
  assert.equal(readFileSync(backupPath, "utf8"), "new-copy");
  assert.equal(readFileSync(markerPath, "utf8"), `${DB_BACKUP_NAME}\n`);
  fake.close();
});

test("online backup skips when the source database is missing and clears stale backup files", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const missingDb = join(dbDir, "statev2.sqlite");
  const markerPath = join(stateDir, DB_BACKUP_MARKER_NAME);
  const backupPath = join(stateDir, DB_BACKUP_NAME);
  const staleTmp = join(stateDir, `${DB_BACKUP_NAME}.99999.tmp`);
  writeFileSync(markerPath, `${DB_BACKUP_NAME}\n`);
  writeFileSync(backupPath, "stale");
  writeFileSync(staleTmp, "partial");

  const result = await backupDatabase({ dbPath: missingDb, stateDir });
  assert.equal(result, "missing");
  assert.equal(existsSync(missingDb), false);
  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(backupPath), false);
  assert.equal(existsSync(staleTmp), false);
});

test("a failing online backup removes its temp file and SQLite sidecars, writes no marker, and leaves the source database intact", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const fake = fakeDatabase(dbDir);
  fake.event("thread.created", "user");

  const markerPath = join(stateDir, DB_BACKUP_MARKER_NAME);
  writeFileSync(markerPath, `${DB_BACKUP_NAME}\n`);
  let capturedDest = "";

  await assert.rejects(
    backupDatabase({
      dbPath: fake.path,
      stateDir,
      backupFn: async (_db, dest) => {
        capturedDest = dest;
        writeFileSync(dest, "partial-data");
        writeFileSync(`${dest}-journal`, "j");
        writeFileSync(`${dest}-wal`, "w");
        writeFileSync(`${dest}-shm`, "s");
        throw new Error("disk full");
      },
    }),
    /disk full/,
  );

  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(capturedDest), false);
  assert.equal(existsSync(`${capturedDest}-journal`), false);
  assert.equal(existsSync(`${capturedDest}-wal`), false);
  assert.equal(existsSync(`${capturedDest}-shm`), false);
  const verify = new DatabaseSync(fake.path, { readOnly: true });
  try {
    const count = (verify.prepare("SELECT COUNT(*) AS n FROM orchestration_events").get() as { n: number }).n;
    assert.equal(count, 1);
  } finally {
    verify.close();
  }
  fake.close();
});

test("a failure after renaming the backup removes the renamed copy and writes no marker", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const fake = fakeDatabase(dbDir);
  fake.event("thread.created", "user");

  const markerPath = join(stateDir, DB_BACKUP_MARKER_NAME);
  const backupPath = join(stateDir, DB_BACKUP_NAME);
  // A non-empty directory at the marker temp path makes the marker write fail after the rename.
  const markerTmp = join(stateDir, `${DB_BACKUP_MARKER_NAME}.${process.pid}.tmp`);
  mkdirSync(markerTmp);
  writeFileSync(join(markerTmp, "blocker"), "x");

  await assert.rejects(
    backupDatabase({
      dbPath: fake.path,
      stateDir,
      backupFn: async (_db, dest) => {
        writeFileSync(dest, "copy");
        return 1;
      },
    }),
  );

  assert.equal(existsSync(backupPath), false);
  assert.equal(existsSync(markerPath), false);
  fake.close();
});

test("online backup opens a missing database read-only, so it never creates an empty one", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const missingDb = join(dbDir, "statev2.sqlite");
  let ran = false;

  const result = await backupDatabase({
    dbPath: missingDb,
    stateDir,
    backupFn: async () => {
      ran = true;
      return 1;
    },
  });

  assert.equal(result, "missing");
  assert.equal(ran, false);
  assert.equal(existsSync(missingDb), false);
  assert.deepEqual(readdirSync(dbDir), []);
});

test("online backup rethrows an open failure when the source path still exists", async () => {
  const dbDir = tempDir();
  const stateDir = tempDir();
  const notADb = join(dbDir, "statev2.sqlite");
  mkdirSync(notADb);
  writeFileSync(join(stateDir, DB_BACKUP_NAME), "previous");

  await assert.rejects(backupDatabase({ dbPath: notADb, stateDir }));
  assert.equal(readFileSync(join(stateDir, DB_BACKUP_NAME), "utf8"), "previous");
});

test("clearDatabaseBackup removes marker, backup, and leftover temp and SQLite sidecar files and succeeds when absent", () => {
  const stateDir = tempDir();
  const markerPath = join(stateDir, DB_BACKUP_MARKER_NAME);
  const backupPath = join(stateDir, DB_BACKUP_NAME);
  const backupTmp = join(stateDir, `${DB_BACKUP_NAME}.1234.tmp`);
  const backupTmpJournal = join(stateDir, `${DB_BACKUP_NAME}.1234.tmp-journal`);
  const backupTmpWal = join(stateDir, `${DB_BACKUP_NAME}.1234.tmp-wal`);
  const backupTmpShm = join(stateDir, `${DB_BACKUP_NAME}.1234.tmp-shm`);
  const markerTmp = join(stateDir, `${DB_BACKUP_MARKER_NAME}.1234.tmp`);
  const unrelated = join(stateDir, "config.json");
  const unrelatedTmp = join(stateDir, "t3.pid.tmp");
  const unrelatedWal = join(stateDir, "other.tmp-wal");

  writeFileSync(markerPath, `${DB_BACKUP_NAME}\n`);
  writeFileSync(backupPath, "copy");
  writeFileSync(backupTmp, "tmp1");
  writeFileSync(backupTmpJournal, "j");
  writeFileSync(backupTmpWal, "w");
  writeFileSync(backupTmpShm, "s");
  writeFileSync(markerTmp, "tmp2");
  writeFileSync(unrelated, "{}");
  writeFileSync(unrelatedTmp, "42\n");
  writeFileSync(unrelatedWal, "keep");

  clearDatabaseBackup(stateDir);

  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(backupPath), false);
  assert.equal(existsSync(backupTmp), false);
  assert.equal(existsSync(backupTmpJournal), false);
  assert.equal(existsSync(backupTmpWal), false);
  assert.equal(existsSync(backupTmpShm), false);
  assert.equal(existsSync(markerTmp), false);
  assert.equal(readFileSync(unrelated, "utf8"), "{}");
  assert.equal(readFileSync(unrelatedTmp, "utf8"), "42\n");
  assert.equal(readFileSync(unrelatedWal, "utf8"), "keep");

  // Missing directory or already-clean directory does not throw.
  clearDatabaseBackup(stateDir);
  rmSync(stateDir, { recursive: true, force: true });
  clearDatabaseBackup(stateDir);
});
