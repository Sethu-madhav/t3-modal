/**
 * The daemon's project routes (implementation.md §7.3): POST /projects clones a repo through T3,
 * GET /projects/clones/:id reports the clone, and POST /projects/env writes a project's .env.
 */
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, normalize, relative } from "node:path";
import { readJson, send } from "./server.ts";
import type { CloneOutcome, T3Projects } from "./t3projects.ts";

export type ProjectsOptions = {
  /** The user t3's home. Projects go in its projects folder. */
  home: string;
  t3: T3Projects;
  /** Holds off every sleep until the function it returns is called, or null while the machine sleeps. */
  beginMaintenance: () => (() => void) | null;
  log: (line: string) => void;
  /** How long a clone may hold off sleep. Defaults to HOLD_CAP_MS. */
  holdCapMs?: number;
  /**
   * Milliseconds until the sandbox reaches its forced rollover, which a hold would put off. A clone
   * holds off sleep only until then, and none starts after it.
   */
  untilForcedRollover: () => number;
};

/**
 * How long a clone holds off sleep at most. The hold also ends at the forced rollover at 23:40, so
 * it never stops the daemon's own rollover, and a clone still running then may be cut off.
 */
export const HOLD_CAP_MS = 30 * 60_000;

/** The largest .env the daemon writes, in bytes of UTF-8. */
export const MAX_ENV_BYTES = 16 * 1024;
/**
 * Control characters, C1 included, other than tab, LF and CR. JSON escapes each as 6 characters, so
 * refusing them keeps a 16 KiB file well inside the 64 KB request body.
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** The record of a clone the daemon started, which a finished clone marks complete and then removes. */
type CloneRecord = { path: string; remoteUrl: string; state: "running" | "complete" };

type Clone = { cloneId: string; projectId: string; path: string; state: "running" | "done" | "failed"; error: string | null };

/** Handles every request whose path is /projects or starts with /projects/. */
export type ProjectsHandler = (req: IncomingMessage, res: ServerResponse, path: string) => void;

export function createProjects(opts: ProjectsOptions): ProjectsHandler {
  const projectsDir = join(opts.home, "projects");
  /**
   * A record per clone the daemon starts, at <name>.json. It is on disk, so it outlives a daemon
   * restart and goes into a snapshot. An open record whose clone isn't running marks the daemon's own
   * partial clone, as one a rollover cut off.
   */
  const recordsDir = join(opts.home, ".t3modal", "clones");
  const clones = new Map<string, Clone>();
  /**
   * The clone of each path that an add is working on. It is set before any wait, so a second add of
   * the same repo waits for the first and gets its clone. It resolves null when no clone started.
   */
  const running = new Map<string, Promise<Clone | null>>();
  const recordPath = (name: string) => join(recordsDir, `${name}.json`);

  function readRecord(name: string): CloneRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(recordPath(name), "utf8")) as Partial<CloneRecord>;
      return { path: String(parsed.path), remoteUrl: String(parsed.remoteUrl), state: parsed.state === "complete" ? "complete" : "running" };
    } catch (e) {
      // A record that can't be read still marks a clone that may not have finished.
      const code = (e as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? null : { path: join(projectsDir, name), remoteUrl: "", state: "running" };
    }
  }

  function writeRecord(name: string, record: CloneRecord): void {
    mkdirSync(recordsDir, { recursive: true });
    const temp = `${recordPath(name)}.tmp`;
    writeFileSync(temp, `${JSON.stringify(record)}\n`);
    renameSync(temp, recordPath(name));
  }

  /**
   * Removes the daemon's own clone that didn't finish: T3's project at path, the folder and then its
   * record. It goes ahead only once T3 says no clone runs into path, since a closed socket alone
   * doesn't show that T3's git has stopped. Every part of the folder came from that clone, since a
   * clone never starts into a folder that exists. When a step fails, the record stays, so the next
   * add of the repo tries again. Answers "running" while T3 still clones into path.
   */
  async function cleanUpClone(name: string, path: string): Promise<"removed" | "running" | "failed"> {
    try {
      if (await opts.t3.cloneRunning(path)) {
        opts.log(`T3 still clones ${name}, so its folder stays until the next add of it`);
        return "running";
      }
      const projectId = await opts.t3.findProject(path);
      if (projectId !== null) await opts.t3.deleteProject(projectId);
      rmSync(path, { recursive: true, force: true });
      rmSync(recordPath(name), { force: true });
      return "removed";
    } catch (e) {
      opts.log(`cleaning up the clone of ${name} failed, so the next add of it tries again: ${e instanceof Error ? e.message : String(e)}`);
      return "failed";
    }
  }

  async function add(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
    const repo = parseRepo(typeof body === "object" && body !== null ? (body as { repo?: unknown }).repo : undefined);
    if (repo === null) return send(res, 400, { error: "invalid_repo" });
    const { remoteUrl, name } = repo;
    const path = join(projectsDir, name);
    for (let inFlight = running.get(path); inFlight; inFlight = running.get(path)) {
      const clone = await inFlight;
      if (clone) return send(res, 202, { cloneId: clone.cloneId, projectId: clone.projectId, path });
    }
    let resolveSlot!: (clone: Clone | null) => void;
    running.set(path, new Promise((resolve) => (resolveSlot = resolve)));
    let clone: Clone | null = null;
    try {
      clone = await addUnlessRunning(res, remoteUrl, name, path);
    } finally {
      if (clone === null) running.delete(path);
      resolveSlot(clone);
    }
  }

  /** The rest of add, once no other add of path is under way. Returns the clone it started, if any. */
  async function addUnlessRunning(res: ServerResponse, remoteUrl: string, name: string, path: string): Promise<Clone | null> {
    // A token a crashed call or a mint with unreadable output left would live out its TTL otherwise.
    await opts.t3.revokeLeftovers();
    let record = readRecord(name);
    if (record?.state === "running") {
      opts.log(`clone of ${name} never finished, so its project and folder are removed before it starts again`);
      const cleanup = await cleanUpClone(name, path);
      if (cleanup === "running") {
        send(res, 409, { error: "busy", message: `T3 is still running a clone into ${path}, so retry once it ends` });
        return null;
      }
      if (cleanup === "failed") {
        send(res, 502, { error: "clone_failed", message: `cleaning up an unfinished clone of ${name} failed` });
        return null;
      }
      record = null;
    }
    if (existsSync(path)) {
      if (record === null && !(await isCompleteRepo(path))) {
        send(res, 409, { error: "incomplete_clone", message: `${path} holds no complete git checkout` });
        return null;
      }
      // A rerun after a good clone, such as after a failed .env write, finds the project and goes on.
      const projectId = (await originOf(path)) === remoteUrl ? await opts.t3.findProject(path) : null;
      if (projectId === null) {
        send(res, 409, { error: "project_exists", message: `${path} already exists` });
        return null;
      }
      excludeEnv(path, opts.log);
      rmSync(recordPath(name), { force: true });
      send(res, 200, { existing: true, projectId, path });
      return null;
    }
    const untilRollover = opts.untilForcedRollover();
    if (untilRollover <= 0) {
      send(res, 409, { error: "busy", message: "the machine is about to roll over" });
      return null;
    }
    const capMs = Math.min(opts.holdCapMs ?? HOLD_CAP_MS, untilRollover);
    const hold = opts.beginMaintenance();
    if (hold === null) {
      send(res, 409, { error: "busy" });
      return null;
    }
    let held = true;
    const release = () => {
      if (held) hold();
      held = false;
    };
    try {
      mkdirSync(projectsDir, { recursive: true });
      writeRecord(name, { path, remoteUrl, state: "running" });
    } catch (e) {
      release();
      const message = `recording the clone of ${name} failed: ${(e as NodeJS.ErrnoException).code ?? String(e)}`;
      opts.log(message);
      send(res, 500, { error: "clone_failed", message });
      return null;
    }
    let started;
    try {
      started = await opts.t3.startClone({ remoteUrl, destinationPath: path, title: name });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.log(`clone of ${name} failed to start: ${message}`);
      // T3 may have added the project before it failed, as on a start that timed out.
      await cleanUpClone(name, path);
      release();
      send(res, 502, { error: "clone_failed", message });
      return null;
    }
    const clone: Clone = { cloneId: randomUUID(), projectId: started.projectId, path, state: "running", error: null };
    clones.set(clone.cloneId, clone);
    opts.log(`cloning ${name}`);
    const cap = setTimeout(() => {
      const why = capMs === untilRollover ? "at the forced rollover" : `after ${capMs / 60_000} min`;
      opts.log(`clone of ${name} still running ${why}, so it no longer holds off sleep`);
      release();
    }, capMs);
    cap.unref();
    void started.finished
      .catch((e: unknown): CloneOutcome => ({ phase: "failed", error: e instanceof Error ? e.message : String(e) }))
      .then(async (outcome) => {
        if (outcome.phase === "done") {
          excludeEnv(path, opts.log);
          try {
            writeRecord(name, { path, remoteUrl, state: "complete" });
            rmSync(recordPath(name), { force: true });
          } catch (e) {
            opts.log(`closing the record of the clone of ${name} failed: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
          }
          opts.log(`cloned ${name}`);
        } else {
          opts.log(`clone of ${name} failed: ${outcome.error}`);
          await cleanUpClone(name, path);
        }
        clone.error = outcome.phase === "failed" ? outcome.error : null;
        clone.state = outcome.phase;
      })
      .finally(() => {
        clearTimeout(cap);
        running.delete(path);
        release();
      });
    send(res, 202, { cloneId: clone.cloneId, projectId: clone.projectId, path });
    return clone;
  }

  /**
   * POST /projects/env {projectPath, contents}: writes <projectPath>/.env with mode 0600. The path
   * must be an existing folder inside ~/projects, reached with no symlink. The file goes to a new
   * temporary file first and is renamed over .env, so a reader never sees half of it. The contents
   * never reach a log line or an answer.
   */
  async function writeEnv(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (body === undefined) return send(res, 400, { error: "bad_request" }, { connection: "close" });
    const { projectPath, contents } = (typeof body === "object" && body !== null ? body : {}) as { projectPath?: unknown; contents?: unknown };
    const folder = projectFolder(projectsDir, projectPath);
    if (folder === null) return send(res, 400, { error: "invalid_project_path" });
    if (typeof contents !== "string" || Buffer.byteLength(contents) > MAX_ENV_BYTES || CONTROL.test(contents)) {
      return send(res, 400, { error: "invalid_env", message: `contents must be text of at most ${MAX_ENV_BYTES} bytes, with no control characters but tab, LF and CR` });
    }
    const target = join(folder.path, ".env");
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return send(res, 409, { error: "env_not_a_file", message: `${target} is not a regular file` });
    const name = relative(projectsDir, folder.path);
    const temp = join(folder.path, `.env.t3modal-${randomBytes(6).toString("hex")}`);
    let dir: number | null = null;
    try {
      // Node has no openat or renameat, so the folder's device and inode are checked when it opens
      // and again just before the rename, which narrows a swap of the folder to that gap.
      dir = openSync(folder.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!sameFile(fstatSync(dir), folder)) throw Object.assign(new Error("the folder changed"), { code: "EFOLDERCHANGED" });
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, contents);
        fchmodSync(fd, 0o600);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (!sameFile(lstatSync(folder.path), folder)) throw Object.assign(new Error("the folder changed"), { code: "EFOLDERCHANGED" });
      renameSync(temp, target);
      // The rename is durable once the folder's entry is.
      fsyncSync(dir);
    } catch (e) {
      rmSync(temp, { force: true });
      // Only the folder and the error code, never the contents.
      const message = `writing .env for ${name} failed: ${(e as NodeJS.ErrnoException).code ?? "error"}`;
      opts.log(message);
      return send(res, 500, { error: "env_write_failed", message });
    } finally {
      if (dir !== null) closeSync(dir);
    }
    const repo = repoRoot(projectsDir, folder.path);
    if (repo !== null) excludeEnv(repo, opts.log);
    const bytes = Buffer.byteLength(contents);
    opts.log(`wrote .env for ${name} (${bytes} bytes)`);
    send(res, 200, { path: target, bytes });
  }

  return (req, res, path) => {
    if (req.method === "POST" && path === "/projects") return void add(req, res);
    if (req.method === "POST" && path === "/projects/env") return void writeEnv(req, res);
    const cloneMatch = /^\/projects\/clones\/([^/]+)$/.exec(path);
    if (req.method === "GET" && cloneMatch) {
      const clone = clones.get(cloneMatch[1]!);
      if (!clone) return send(res, 404, { error: "unknown_clone" });
      return send(res, 200, { ...clone });
    }
    send(res, 404, { error: "not_found" });
  };
}

/**
 * projectPath with its device and inode when it is an absolute, normalized path to an existing
 * folder inside projectsDir with no symlink below projectsDir, or null. So no .. and no symlink can
 * lead the write elsewhere.
 */
function projectFolder(projectsDir: string, projectPath: unknown): { path: string; dev: number; ino: number } | null {
  if (typeof projectPath !== "string" || normalize(projectPath) !== projectPath) return null;
  if (projectPath.endsWith("/") || !projectPath.startsWith(`${projectsDir}/`)) return null;
  try {
    const expected = join(realpathSync(projectsDir), relative(projectsDir, projectPath));
    if (realpathSync(projectPath) !== expected) return null;
    const stat = statSync(expected);
    return stat.isDirectory() ? { path: projectPath, dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}

function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** The git repository folder that holds folder, at or below projectsDir, or null. */
function repoRoot(projectsDir: string, folder: string): string | null {
  for (let dir = folder; dir.startsWith(`${projectsDir}/`); dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory()) return dir;
  }
  return null;
}

/** Runs git in dir with a minimal environment, resolving its stdout, or null when git fails. */
function git(dir: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, ...args],
      { env: { HOME: process.env.HOME ?? "/", PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" }, timeout: 30_000 },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/**
 * Whether dir is a git repository of its own with a commit checked out and no tracked file missing.
 * git clone sets origin before it fetches, so a clone cut off early has an origin and no checkout.
 */
async function isCompleteRepo(dir: string): Promise<boolean> {
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return false;
  if ((await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"])) === null) return false;
  return (await git(dir, ["ls-files", "--deleted"])) === "";
}

/** The origin remote of the git repository at dir, without a trailing .git, or null if it has none. */
async function originOf(dir: string): Promise<string | null> {
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return null;
  const out = await git(dir, ["config", "--get", "remote.origin.url"]);
  return out === null ? null : out.trim().replace(/\/$/, "").replace(/\.git$/, "");
}

/** Adds .env to the clone's .git/info/exclude, so an agent can't commit it. The repo itself is unchanged. */
function excludeEnv(path: string, log: (line: string) => void): void {
  const exclude = join(path, ".git", "info", "exclude");
  try {
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (current.split("\n").includes(".env")) return;
    mkdirSync(join(path, ".git", "info"), { recursive: true });
    appendFileSync(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}.env\n`);
  } catch (e) {
    log(`adding .env to ${exclude} failed: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
  }
}

/** One path segment of a repo: letters, digits, dot, underscore and hyphen, not starting with a dot or hyphen. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/**
 * The clone URL and folder name for `owner/repo`, which means GitHub, or for an https URL. Anything
 * with a user or password part is refused, so no token travels in a URL, and so is every other
 * scheme, such as ssh, file or git's ext transport. The folder is the URL's last segment without
 * .git, so it can never be . or .. or start with a hyphen.
 */
export function parseRepo(repo: unknown): { remoteUrl: string; name: string } | null {
  if (typeof repo !== "string") return null;
  if (!repo.includes(":")) {
    const parts = repo.split("/");
    if (parts.length !== 2 || !parts.every((p) => SEGMENT.test(p))) return null;
    const name = parts[1]!.replace(/\.git$/, "");
    return { remoteUrl: `https://github.com/${parts[0]}/${name}`, name };
  }
  let url: URL;
  try {
    url = new URL(repo);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null;
  const parts = url.pathname.replace(/\/$/, "").split("/").slice(1);
  if (parts.length < 2 || !parts.every((p) => SEGMENT.test(p))) return null;
  // A segment starts with a letter, digit or underscore, so it stays a valid name without .git.
  const last = parts.at(-1)!.replace(/\.git$/, "");
  parts[parts.length - 1] = last;
  return { remoteUrl: `https://${url.host}/${parts.join("/")}`, name: last };
}
