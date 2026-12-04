/**
 * Adds a project to a machine: wakes it, has its daemon clone the repo through T3, waits for the
 * clone, then writes the project's .env (implementation.md §7.3, §8.2). The local API's route and,
 * later, the MCP server's add_project tool both call Projects.add.
 */
import { redactSecrets } from "../cloud/index.ts";
import { DaemonError, type DaemonTarget, type EnvWriteAnswer, type ProjectsDaemon } from "../daemon/index.ts";
import type { MachineRuntime } from "../machines/index.ts";
import { envProblem, envSecrets } from "./env.ts";

/** How often the service asks the daemon about a running clone. */
export const CLONE_POLL_MS = 2000;
/** How long the service waits for a clone. The clone itself goes on, so a rerun picks it up. */
export const CLONE_WAIT_MS = 15 * 60_000;

export type ProjectsOptions = {
  runtime: Pick<MachineRuntime, "wake" | "daemonTarget">;
  daemon: ProjectsDaemon;
  log?: (line: string) => void;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type AddProjectRequest = {
  machine: string;
  repo: string;
  /** The .env contents. Left out, no .env is written. */
  env?: string;
};

export type AddProjectResult = {
  machine: string;
  projectId: string;
  path: string;
  /** True when the project was already on the machine, so nothing was cloned. */
  existing: boolean;
  env: EnvWriteAnswer | null;
};

/** A refusal with the HTTP status and code the local API answers with. */
export class ProjectError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ProjectError";
    this.status = status;
    this.code = code;
  }
}

/** The project is on the machine, but its .env isn't. A rerun of the same add writes it. */
export class ProjectEnvNotWrittenError extends ProjectError {
  readonly projectId: string;
  readonly path: string;
  readonly existing: boolean;
  /** The daemon's error code, or env_write_failed when the request failed on the way. */
  readonly envError: string;
  /** Why the write failed, without the contents. */
  readonly reason: string;

  constructor(added: { projectId: string; path: string; existing: boolean }, envError: string, reason: string) {
    super(502, "env_not_written", `added ${added.path}, but the .env was not written: ${reason}`);
    this.name = "ProjectEnvNotWrittenError";
    this.projectId = added.projectId;
    this.path = added.path;
    this.existing = added.existing;
    this.envError = envError;
    this.reason = reason;
  }
}

export class Projects {
  private readonly runtime: ProjectsOptions["runtime"];
  private readonly daemon: ProjectsDaemon;
  private readonly log: (line: string) => void;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: ProjectsOptions) {
    this.runtime = opts.runtime;
    this.daemon = opts.daemon;
    this.log = opts.log ?? (() => {});
    this.clock = opts.clock ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Wakes the machine, clones the repo and writes the .env. An error never repeats the .env,
   * and a failed .env write after a good clone throws ProjectEnvNotWrittenError.
   */
  async add(req: AddProjectRequest): Promise<AddProjectResult> {
    const secrets = req.env === undefined ? [] : envSecrets(req.env);
    try {
      return await this.addUnredacted(req);
    } catch (err) {
      if (err instanceof Error && secrets.length > 0) {
        err.message = redactSecrets(err.message, secrets);
      }
      throw err;
    }
  }

  private async addUnredacted(req: AddProjectRequest): Promise<AddProjectResult> {
    if (req.env !== undefined) {
      const problem = envProblem(req.env);
      if (problem !== null) {
        throw new ProjectError(400, "invalid_env", problem);
      }
    }
    await this.runtime.wake(req.machine);
    const target = await this.runtime.daemonTarget(req.machine);

    let answer;
    try {
      answer = await this.daemon.addProject(target, req.repo);
    } catch (err) {
      if (err instanceof DaemonError && (err.status === 400 || err.status === 409)) {
        throw new ProjectError(err.status, err.code, err.message);
      }
      throw err;
    }
    const existing = "existing" in answer;
    if ("cloneId" in answer) {
      await this.waitForClone(target, answer.cloneId, req.repo);
    }
    const added = { projectId: answer.projectId, path: answer.path, existing };
    this.log(`added project ${added.path} on ${req.machine}`);

    if (req.env === undefined) {
      return { machine: req.machine, ...added, env: null };
    }
    let env: EnvWriteAnswer;
    try {
      env = await this.daemon.writeProjectEnv(target, added.path, req.env);
    } catch (err) {
      const code = err instanceof DaemonError ? err.code : "env_write_failed";
      const reason = redactSecrets(err instanceof Error ? err.message : String(err), envSecrets(req.env));
      this.log(`could not write .env for ${added.path} on ${req.machine}: ${code}`);
      throw new ProjectEnvNotWrittenError(added, code, reason);
    }
    this.log(`wrote .env for ${added.path} on ${req.machine} (${env.bytes} bytes)`);
    return { machine: req.machine, ...added, env };
  }

  /** Polls the clone every 2 s until it ends, for at most 15 minutes. */
  private async waitForClone(target: DaemonTarget, cloneId: string, repo: string): Promise<void> {
    const startedAt = this.clock();
    for (;;) {
      await this.sleep(CLONE_POLL_MS);
      const clone = await this.daemon.cloneStatus(target, cloneId);
      if (clone.state === "done") {
        return;
      }
      if (clone.state === "failed") {
        throw new ProjectError(502, "clone_failed", `the clone of ${repo} failed: ${clone.error ?? "T3 gave no reason"}`);
      }
      if (this.clock() - startedAt >= CLONE_WAIT_MS) {
        throw new ProjectError(
          504,
          "clone_timeout",
          `the clone of ${repo} is still running after 15 minutes. T3 goes on cloning, and the same add waits for it again`,
        );
      }
    }
  }
}
