/**
 * SQLite online backup and marker helpers for memory sleeps (implementation.md §4.4).
 *
 * Before a memory sleep, T3 stays running while the daemon copies statev2.sqlite with SQLite's
 * online backup API into ~/.t3modal/statev2.backup.sqlite and writes ~/.t3modal/db-backup.marker
 * naming the copy. If a later fresh boot starts from that disk image, init.sh replaces
 * statev2.sqlite with the copy before T3 starts.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

export const DB_BACKUP_NAME = "statev2.backup.sqlite";
export const DB_BACKUP_MARKER_NAME = "db-backup.marker";
const DEFAULT_BACKUP_TIMEOUT_MS = 5_000;

export type BackupResult = "backed_up" | "missing";

export type BackupDatabaseOptions = {
  dbPath: string;
  stateDir: string;
  backupFn?: (sourceDb: DatabaseSync, destPath: string) => Promise<number>;
  timeoutMs?: number;
};

/**
 * Copies T3's SQLite database with SQLite's online backup API and writes the restore marker.
 * Removes any prior marker first so a failure never leaves a marker pointing at stale or partial
 * data. Returns "missing" and clears stale backup files when the source database does not exist.
 */
export async function backupDatabase(opts: BackupDatabaseOptions): Promise<BackupResult> {
  const backupPath = join(opts.stateDir, DB_BACKUP_NAME);
  const markerPath = join(opts.stateDir, DB_BACKUP_MARKER_NAME);
  rmSync(markerPath, { force: true });
  if (!existsSync(opts.dbPath)) {
    clearDatabaseBackup(opts.stateDir);
    return "missing";
  }

  mkdirSync(opts.stateDir, { recursive: true });
  const backupTmp = join(opts.stateDir, `${DB_BACKUP_NAME}.${process.pid}.tmp`);
  const markerTmp = join(opts.stateDir, `${DB_BACKUP_MARKER_NAME}.${process.pid}.tmp`);
  const runBackup = opts.backupFn ?? ((sourceDb: DatabaseSync, destPath: string) => backup(sourceDb, destPath));

  rmSync(backupTmp, { force: true });
  const sourceDb = new DatabaseSync(opts.dbPath, { timeout: opts.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS });
  try {
    await runBackup(sourceDb, backupTmp);
    chmodSync(backupTmp, 0o600);
    renameSync(backupTmp, backupPath);
    rmSync(markerTmp, { force: true });
    writeFileSync(markerTmp, `${DB_BACKUP_NAME}\n`, { mode: 0o600 });
    renameSync(markerTmp, markerPath);
    return "backed_up";
  } catch (e) {
    rmSync(backupTmp, { force: true });
    rmSync(markerTmp, { force: true });
    rmSync(markerPath, { force: true });
    throw e;
  } finally {
    sourceDb.close();
  }
}

/** Removes the database backup marker, backup copy, and any leftover temp files in stateDir. */
export function clearDatabaseBackup(stateDir: string): void {
  rmSync(join(stateDir, DB_BACKUP_MARKER_NAME), { force: true });
  rmSync(join(stateDir, DB_BACKUP_NAME), { force: true });
  let entries: string[];
  try {
    entries = readdirSync(stateDir);
  } catch {
    return;
  }
  const backupPrefix = `${DB_BACKUP_NAME}.`;
  const markerPrefix = `${DB_BACKUP_MARKER_NAME}.`;
  for (const name of entries) {
    if (name.endsWith(".tmp") && (name.startsWith(backupPrefix) || name.startsWith(markerPrefix))) {
      rmSync(join(stateDir, name), { force: true });
    }
  }
}
