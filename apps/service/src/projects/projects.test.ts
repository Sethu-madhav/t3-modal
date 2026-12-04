import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalApi, type LocalApiServer } from "../api/index.ts";
import { runCli, type CliIo } from "../cli/index.ts";
import { BudgetExceededError } from "../cloud/index.ts";
import {
  DaemonBusyError,
  DaemonError,
  DaemonLockedOutError,
  DaemonRestartingError,
  ModalConnectAuthError,
  type AddProjectAnswer,
  type CloneState,
  type DaemonTarget,
  type EnvWriteAnswer,
  type ProjectsDaemon,
} from "../daemon/index.ts";
import { MachineNotFoundError, type MachineRuntime, type MachineView } from "../machines/index.ts";
import { ensureApiToken } from "../state/index.ts";
import { redactSecrets } from "../cloud/index.ts";
import { MAX_ENV_BYTES, envProblem, envSecrets } from "./env.ts";
import { ProjectEnvNotWrittenError, ProjectError, Projects } from "./index.ts";
import { parseRepo } from "./repo.ts";

/** The repo inputs the daemon and the laptop service must both accept or refuse alike. */
const REPO_CASES = (await Bun.file(new URL("../../../../packages/shared/fixtures/repo-cases.json", import.meta.url)).json()) as {
  accepted: Array<{ repo: string; remoteUrl: string; name: string }>;
  refused: unknown[];
};

/** A .env whose every value is easy to spot in any output. */
const ENV = [
  "# comment line here",
  "API_KEY=envvalue-0123456789",
  "S=abc",
  "export DB_URL='postgres://u:pw-9876543210@db/x'",
  'QUOTED="quoted-secret-555"',
  "",
].join("\n");
const ENV_MARKERS = ["envvalue-0123456789", "pw-9876543210", "quoted-secret-555", "API_KEY="];
const PATH = "/home/t3/projects/r";

describe(".env rules", () => {
  test("envProblem allows 16 KiB of UTF-8 with tab, LF and CR, and refuses more", () => {
    expect(MAX_ENV_BYTES).toBe(16384);
    expect(envProblem("a".repeat(MAX_ENV_BYTES))).toBeNull();
    expect(envProblem("A=1\tb\r\nC=2\n")).toBeNull();
    expect(envProblem("a".repeat(MAX_ENV_BYTES + 1))).toContain("16385 bytes");
    // 8193 two-byte characters are 16386 bytes, though the string is only 8193 long.
    expect(envProblem("é".repeat(8193))).toContain("16386 bytes");
    expect(envProblem("é".repeat(8192))).toBeNull();
  });

  test("envProblem refuses every control character but tab, LF and CR, C1 included", () => {
    for (const ch of ["\u0000", "\u0008", "\u000b", "\u000c", "\u000e", "\u001f", "\u007f", "\u0085", "\u009f"]) {
      expect(envProblem(`A=1${ch}`)).toContain("control character");
    }
    for (const ch of ["\t", "\n", "\r", " ", " ", "~"]) {
      expect(envProblem(`A=1${ch}`)).toBeNull();
    }
  });

  test("a reason never quotes the contents", () => {
    expect(envProblem(`SECRET=envvalue-0123456789\u0001`)).not.toContain("envvalue");
    expect(envProblem(`SECRET=envvalue-0123456789${"x".repeat(MAX_ENV_BYTES)}`)).not.toContain("envvalue");
  });

  test("envSecrets lists the contents, each line and each value of 8 characters or more, longest first", () => {
    const secrets = envSecrets(ENV);
    expect(secrets[0]).toBe(JSON.stringify(ENV).slice(1, -1));
    expect(secrets[1]).toBe(ENV);
    expect(secrets).toContain("API_KEY=envvalue-0123456789");
    expect(secrets).toContain("envvalue-0123456789");
    expect(secrets).toContain("export DB_URL='postgres://u:pw-9876543210@db/x'");
    expect(secrets).toContain("'postgres://u:pw-9876543210@db/x'");
    expect(secrets).toContain("postgres://u:pw-9876543210@db/x");
    expect(secrets).toContain("quoted-secret-555");
    expect(secrets).toContain("# comment line here");
    expect(secrets).not.toContain("abc");
    expect(secrets).not.toContain("S=abc");
    expect(secrets).not.toContain("");
    const lengths = secrets.map((s) => s.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
  });

  test("envSecrets keeps a line or value of exactly 8 characters and drops one of 7", () => {
    expect(envSecrets("K=1234567")).toEqual(["K=1234567"]);
    expect(envSecrets("KEY=1234567")).toEqual(["KEY=1234567"]);
    expect(envSecrets("K=12345678")).toEqual(["K=12345678", "12345678"]);
    expect(envSecrets("1234567")).toEqual([]);
    expect(envSecrets("A=\"12345678\"\r\nB='abcdefgh'\rC=x")).toContain("abcdefgh");
    expect(envSecrets('A="12345678"')).toContain("12345678");
    expect(envSecrets("A='12345678\"")).not.toContain("12345678");
  });

  test("envSecrets adds each secret's JSON-escaped form, so a JSON answer that repeats one is redacted too", () => {
    const env = 'PASS=pa"ss-secret-99\nPATH_X=C:\\dir\\secret-77\n';
    const secrets = envSecrets(env);
    expect(secrets).toContain(JSON.stringify(env).slice(1, -1));
    expect(secrets).toContain('pa\\"ss-secret-99');
    const answer = JSON.stringify({ message: `refused PASS=pa"ss-secret-99 and C:\\dir\\secret-77`, all: env });
    const redacted = redactSecrets(answer, secrets);
    expect(redacted).not.toContain("ss-secret-99");
    expect(redacted).not.toContain("secret-77");
    expect(secrets.map((x) => x.length)).toEqual([...secrets.map((x) => x.length)].sort((a, b) => b - a));
  });

  test("envSecrets cuts a value at an inline comment and unquotes a partly quoted value", () => {
    const secrets = envSecrets("export K='v-secret-1234' # note\nP=plain-value-5678 # c\nH=\"a #b-12345\"\nT=tab-val-0001\t# c\n");
    expect(secrets).toContain("v-secret-1234");
    expect(secrets).toContain("'v-secret-1234'");
    expect(secrets).toContain("plain-value-5678");
    expect(secrets).toContain("a #b-12345");
    expect(secrets).toContain("tab-val-0001");
    // A # with no space before it is part of the value.
    expect(envSecrets("K=value-1234#tail")).toEqual(["K=value-1234#tail", "value-1234#tail"]);
    expect(envSecrets("K=v-secret-1234  # two spaces")).toContain("v-secret-1234");
  });

  test("envSecrets trims lines and values, and unquotes only a value after =", () => {
    expect(envSecrets("  K=12345678  ")).toContain("K=12345678");
    expect(envSecrets("K= 12345678")).toContain("12345678");
    expect(envSecrets("'quoted-line-x'")).toEqual(["'quoted-line-x'"]);
  });
});

describe("repo shape", () => {
  test("parseRepo matches the shared table the daemon's parseRepo also passes", () => {
    expect(REPO_CASES.accepted.length).toBeGreaterThan(5);
    expect(REPO_CASES.refused.length).toBeGreaterThan(20);
    for (const { repo, remoteUrl, name } of REPO_CASES.accepted) {
      expect([repo, parseRepo(repo)]).toEqual([repo, { remoteUrl, name }]);
    }
    for (const repo of REPO_CASES.refused) {
      expect([repo, parseRepo(repo)]).toEqual([repo, null]);
    }
  });
});

/** A machine runtime that records wakes and hands out one daemon target. */
class FakeRuntime {
  wakes: string[] = [];
  wakeError: Error | null = null;
  readonly target: DaemonTarget = { endpoint: { url: "https://daemon.modal.host", token: "ct" }, machineSecret: "sec" };

  async wake(nameOrId: string): Promise<MachineView> {
    this.wakes.push(nameOrId);
    if (this.wakeError !== null) {
      throw this.wakeError;
    }
    return { name: nameOrId } as MachineView;
  }

  async daemonTarget(nameOrId: string): Promise<DaemonTarget> {
    if (nameOrId !== "dev") {
      throw new MachineNotFoundError(nameOrId);
    }
    return this.target;
  }
}

/** A daemon whose project routes follow a script. */
class FakeProjectsDaemon implements ProjectsDaemon {
  calls: string[] = [];
  addAnswer: AddProjectAnswer | Error = { cloneId: "c1", projectId: "p1", path: PATH };
  /** One clone state per poll. The last one repeats. */
  states: Array<CloneState | Error> = [{ state: "done", error: null }];
  envError: Error | null = null;
  envWrites: Array<{ projectPath: string; contents: string }> = [];
  targets: DaemonTarget[] = [];

  async addProject(target: DaemonTarget, repo: string): Promise<AddProjectAnswer> {
    this.targets.push(target);
    this.calls.push(`add ${repo}`);
    if (this.addAnswer instanceof Error) {
      throw this.addAnswer;
    }
    return this.addAnswer;
  }

  async cloneStatus(target: DaemonTarget, cloneId: string): Promise<CloneState> {
    this.targets.push(target);
    this.calls.push(`status ${cloneId}`);
    const next = this.states.length > 1 ? this.states.shift()! : this.states[0]!;
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }

  async writeProjectEnv(target: DaemonTarget, projectPath: string, contents: string): Promise<EnvWriteAnswer> {
    this.targets.push(target);
    this.calls.push(`env ${projectPath}`);
    this.envWrites.push({ projectPath, contents });
    if (this.envError !== null) {
      throw this.envError;
    }
    return { path: `${projectPath}/.env`, bytes: Buffer.byteLength(contents) };
  }
}

describe("Projects.add", () => {
  let runtime: FakeRuntime;
  let daemon: FakeProjectsDaemon;
  let now: number;
  let sleeps: number[];
  let logLines: string[];

  beforeEach(() => {
    runtime = new FakeRuntime();
    daemon = new FakeProjectsDaemon();
    now = 1_000_000;
    sleeps = [];
    logLines = [];
  });

  function projects(): Projects {
    return new Projects({
      runtime,
      daemon,
      log: (line) => logLines.push(line),
      clock: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
  }

  test("wakes the machine, starts the clone, polls it every 2 s until done, then writes the .env", async () => {
    daemon.states = [{ state: "running", error: null }, { state: "running", error: null }, { state: "done", error: null }];
    const result = await projects().add({ machine: "dev", repo: "octo/r", env: ENV });
    expect(result).toEqual({
      machine: "dev",
      projectId: "p1",
      path: PATH,
      existing: false,
      env: { path: `${PATH}/.env`, bytes: Buffer.byteLength(ENV) },
    });
    expect(runtime.wakes).toEqual(["dev"]);
    expect(daemon.calls).toEqual(["add octo/r", "status c1", "status c1", "status c1", `env ${PATH}`]);
    expect(sleeps).toEqual([2000, 2000, 2000]);
    expect(daemon.envWrites).toEqual([{ projectPath: PATH, contents: ENV }]);
    expect(daemon.targets.every((t) => t === runtime.target)).toBe(true);
    expect(logLines).toEqual([`added project ${PATH} on dev`, `wrote .env for ${PATH} on dev (${Buffer.byteLength(ENV)} bytes)`]);
  });

  test("an existing project is a success, so it writes the .env without polling", async () => {
    daemon.addAnswer = { existing: true, projectId: "p1", path: PATH };
    const result = await projects().add({ machine: "dev", repo: "octo/r", env: ENV });
    expect(result.existing).toBe(true);
    expect(result.env).toEqual({ path: `${PATH}/.env`, bytes: Buffer.byteLength(ENV) });
    expect(daemon.calls).toEqual(["add octo/r", `env ${PATH}`]);
    expect(sleeps).toEqual([]);
  });

  test("without a .env it writes none", async () => {
    const result = await projects().add({ machine: "dev", repo: "octo/r" });
    expect(result.env).toBeNull();
    expect(daemon.calls).toEqual(["add octo/r", "status c1"]);
  });

  test("an empty .env is still written", async () => {
    const result = await projects().add({ machine: "dev", repo: "octo/r", env: "" });
    expect(result.env).toEqual({ path: `${PATH}/.env`, bytes: 0 });
  });

  test("refuses a .env it can't write before it wakes the machine", async () => {
    for (const env of ["a".repeat(MAX_ENV_BYTES + 1), `KEY=envvalue-0123456789\u0000`]) {
      const err = await projects().add({ machine: "dev", repo: "octo/r", env }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProjectError);
      expect(err).toMatchObject({ status: 400, code: "invalid_env" });
      expect((err as Error).message).not.toContain("envvalue");
    }
    expect(runtime.wakes).toEqual([]);
    expect(daemon.calls).toEqual([]);
  });

  test("refuses a repo of the wrong shape with 400 invalid_repo before it wakes the machine", async () => {
    for (const repo of ["git@github.com:o/r.git", "https://user:tok-123456789@github.com/o/r", "o/r/extra"]) {
      const err = await projects().add({ machine: "dev", repo }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProjectError);
      expect(err).toMatchObject({ status: 400, code: "invalid_repo" });
      expect((err as Error).message).not.toContain("tok-123456789");
    }
    expect(runtime.wakes).toEqual([]);
    expect(daemon.calls).toEqual([]);
  });

  test("an error with the .env in it is a new error of the same kind, and its stack doesn't carry the contents", async () => {
    // Bun builds a stack when something first reads it, so each original's stack is read before it is thrown.
    const read = <T extends Error>(e: T): T => {
      void e.stack;
      return e;
    };
    const original = read(new DaemonError(409, "project_exists", `exists API_KEY=envvalue-0123456789`));
    daemon.addAnswer = original;
    const err = (await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e)) as ProjectError;
    expect(err).toBeInstanceOf(ProjectError);
    expect(err).toMatchObject({ status: 409, code: "project_exists" });
    expect(String(err.stack)).not.toContain("envvalue-0123456789");
    expect(err.message).toContain("[REDACTED]");

    daemon.addAnswer = read(new DaemonError(500, "clone_failed", `T3 said API_KEY=envvalue-0123456789`));
    const daemonErr = (await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e)) as DaemonError;
    expect(daemonErr).toBeInstanceOf(DaemonError);
    expect(daemonErr).toMatchObject({ status: 500, code: "clone_failed" });
    expect(String(daemonErr.stack)).not.toContain("envvalue-0123456789");
    expect(daemonErr.message).toContain("[REDACTED]");

    daemon.addAnswer = read(new Error("plain API_KEY=envvalue-0123456789"));
    const plain = (await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e)) as Error;
    expect(String(plain.stack)).not.toContain("envvalue-0123456789");
    expect(plain.message).toBe("plain [REDACTED]");

    daemon.addAnswer = { cloneId: "c1", projectId: "p1", path: PATH };
    runtime.wakeError = read(new ProjectError(409, "busy", "busy near API_KEY=envvalue-0123456789", true));
    const projectErr = (await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e)) as ProjectError;
    expect(projectErr).not.toBe(runtime.wakeError);
    expect(projectErr).toMatchObject({ status: 409, code: "busy", cloneStarted: true });
    expect(String(projectErr.stack)).not.toContain("envvalue-0123456789");

    // An error that holds nothing of the .env is thrown as it is.
    const clean = new BudgetExceededError(21, 20, "over budget");
    runtime.wakeError = clean;
    expect(await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e)).toBe(clean);
  });

  test("a failure after the clone started is marked cloneStarted, and one before it isn't", async () => {
    daemon.states = [{ state: "running", error: null }, new DaemonError(404, "unknown_clone", "lost")];
    const lost = await projects().add({ machine: "dev", repo: "octo/r" }).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(ProjectError);
    expect(lost).toMatchObject({ status: 502, code: "unknown_clone", message: "lost", cloneStarted: true });

    daemon.states = [{ state: "failed", error: "nope" }];
    expect(await projects().add({ machine: "dev", repo: "octo/r" }).catch((e: unknown) => e)).toMatchObject({
      code: "clone_failed",
      cloneStarted: true,
    });
    daemon.states = [{ state: "running", error: null }];
    expect(await projects().add({ machine: "dev", repo: "octo/r" }).catch((e: unknown) => e)).toMatchObject({
      code: "clone_timeout",
      cloneStarted: true,
    });
    daemon.addAnswer = new DaemonError(409, "project_exists", "exists");
    expect(await projects().add({ machine: "dev", repo: "octo/r" }).catch((e: unknown) => e)).toMatchObject({
      code: "project_exists",
      cloneStarted: false,
    });
  });

  test("a budget refusal from the wake passes through and starts nothing", async () => {
    runtime.wakeError = new BudgetExceededError(21, 20, "over budget");
    await expect(projects().add({ machine: "dev", repo: "octo/r" })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(daemon.calls).toEqual([]);
  });

  test("keeps the daemon's 400 and 409 refusals as project errors and passes other daemon errors through", async () => {
    const cases: Array<[DaemonError, number, string]> = [
      [new DaemonError(409, "project_exists", "exists"), 409, "project_exists"],
      [new DaemonError(409, "incomplete_clone", "incomplete"), 409, "incomplete_clone"],
      [new DaemonBusyError("sleeping"), 409, "busy"],
      [new DaemonError(400, "invalid_repo", "bad repo"), 400, "invalid_repo"],
    ];
    for (const [answer, status, code] of cases) {
      daemon.addAnswer = answer;
      const err = await projects().add({ machine: "dev", repo: "octo/r" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProjectError);
      expect(err).toMatchObject({ status, code, message: answer.message });
    }
    for (const answer of [new DaemonError(502, "clone_failed", "T3 refused"), new DaemonError(500, "clone_failed", "x")]) {
      daemon.addAnswer = answer;
      const err = await projects().add({ machine: "dev", repo: "octo/r" }).catch((e: unknown) => e);
      expect(err).toBe(answer);
    }
    daemon.addAnswer = new Error("network down");
    await expect(projects().add({ machine: "dev", repo: "octo/r" })).rejects.toThrow("network down");
  });

  test("a failed clone is a 502 clone_failed with T3's message, and no .env is written", async () => {
    daemon.states = [{ state: "running", error: null }, { state: "failed", error: "repository not found" }];
    const err = await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectError);
    expect(err).toMatchObject({ status: 502, code: "clone_failed" });
    expect((err as Error).message).toContain("repository not found");
    expect(daemon.envWrites).toEqual([]);
  });

  test("a failed clone with no message still says it failed", async () => {
    daemon.states = [{ state: "failed", error: null }];
    await expect(projects().add({ machine: "dev", repo: "octo/r" })).rejects.toThrow(/clone .* failed: T3 gave no reason/);
  });

  test("stops waiting after 15 minutes with 504 clone_timeout and writes no .env", async () => {
    daemon.states = [{ state: "running", error: null }];
    const err = await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectError);
    expect(err).toMatchObject({ status: 504, code: "clone_timeout" });
    expect((err as Error).message).toContain("may still be running after 15 minutes");
    expect((err as Error).message).toContain("Run the same command again");
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(15 * 60_000);
    expect(sleeps).toHaveLength(450);
    expect(daemon.envWrites).toEqual([]);
  });

  test("a clone that ends at the last poll before the cap still counts", async () => {
    daemon.states = [...Array.from({ length: 449 }, () => ({ state: "running" as const, error: null })), { state: "done", error: null }];
    const result = await projects().add({ machine: "dev", repo: "octo/r" });
    expect(result.projectId).toBe("p1");
    expect(sleeps).toHaveLength(450);
  });

  test("every error it throws has the .env contents, lines and values removed", async () => {
    const failures: Array<() => void> = [
      () => {
        runtime.wakeError = new Error(`wake failed near ${ENV}`);
      },
      () => {
        daemon.addAnswer = new DaemonError(409, "project_exists", "API_KEY=envvalue-0123456789");
      },
      () => {
        daemon.addAnswer = new Error("postgres://u:pw-9876543210@db/x");
      },
      () => {
        daemon.states = [{ state: "failed", error: "quoted-secret-555" }];
      },
    ];
    const seen: string[] = [];
    for (const arrange of failures) {
      runtime.wakeError = null;
      daemon.addAnswer = { cloneId: "c1", projectId: "p1", path: PATH };
      daemon.states = [{ state: "done", error: null }];
      arrange();
      const err = await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e);
      seen.push((err as Error).message);
    }
    expect(seen.join("\n")).toContain("[REDACTED]");
    for (const marker of ENV_MARKERS) {
      expect(seen.join("\n")).not.toContain(marker);
    }
  });

  test("a poll answered with a 4xx ends the wait at once with that error", async () => {
    const refusals = [
      new DaemonError(404, "unknown_clone", "lost"),
      new DaemonError(400, "bad_request", "bad"),
      new DaemonError(499, "odd", "odd"),
      new ModalConnectAuthError("token refused"),
      new DaemonLockedOutError(60, "locked out"),
    ];
    for (const refusal of refusals) {
      sleeps = [];
      daemon.states = [{ state: "running", error: null }, refusal];
      await expect(projects().add({ machine: "dev", repo: "octo/r" })).rejects.toMatchObject({
        code: refusal.code,
        message: refusal.message,
        cloneStarted: true,
      });
      expect(sleeps).toEqual([2000, 2000]);
    }
  });

  test("a poll that fails on the network, times out or gets a 5xx retries with backoff, then goes back to 2 s", async () => {
    daemon.states = [
      { state: "running", error: null },
      new Error("request GET /projects/clones/c1 failed: connection reset"),
      new Error("request GET /projects/clones/c1 failed: The operation timed out."),
      new DaemonRestartingError("restarting"),
      new DaemonError(500, "http_500", "boom"),
      { state: "running", error: null },
      new DaemonError(502, "http_502", "bad gateway"),
      { state: "done", error: null },
    ];
    const result = await projects().add({ machine: "dev", repo: "octo/r", env: ENV });
    expect(result.env).not.toBeNull();
    expect(sleeps).toEqual([2000, 2000, 4000, 8000, 16000, 30000, 2000, 4000]);
  });

  test("backoff stops at 30 s, never sleeps past the 15-minute cap, and ends with clone_timeout", async () => {
    daemon.states = [{ state: "running", error: null }, new Error("network down")];
    const err = await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectError);
    expect(err).toMatchObject({ status: 504, code: "clone_timeout" });
    expect((err as Error).message).toContain("may still be running after 15 minutes");
    // 2+2+4+8+16 s leaves 868 s: 28 sleeps of 30 s, then 28 s up to the cap.
    expect(sleeps.slice(0, 7)).toEqual([2000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(Math.max(...sleeps)).toBe(30000);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(15 * 60_000);
    expect(sleeps.at(-1)).toBe(28000);
    expect(daemon.envWrites).toEqual([]);
  });

  test("a clone that ends on the poll at the cap after errors still counts", async () => {
    let polls = 0;
    daemon.cloneStatus = async () => {
      polls += 1;
      if (now - 1_000_000 >= 15 * 60_000) {
        return { state: "done", error: null };
      }
      throw new Error("network down");
    };
    const result = await projects().add({ machine: "dev", repo: "octo/r" });
    expect(result.projectId).toBe("p1");
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(15 * 60_000);
    expect(polls).toBe(sleeps.length);
  });

  test("a failed .env write says the project was added, keeps the daemon's code and never repeats the contents", async () => {
    const failures: Error[] = [
      new DaemonError(409, "env_not_a_file", `${PATH}/.env is not a regular file`),
      new DaemonError(500, "env_write_failed", `could not write ${ENV}`),
      new Error(`socket closed while sending API_KEY=envvalue-0123456789`),
    ];
    const seen: string[] = [];
    for (const failure of failures) {
      daemon.envError = failure;
      const err = await projects().add({ machine: "dev", repo: "octo/r", env: ENV }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProjectEnvNotWrittenError);
      const notWritten = err as ProjectEnvNotWrittenError;
      expect(notWritten).toMatchObject({ status: 502, code: "env_not_written", projectId: "p1", path: PATH, existing: false });
      expect(notWritten.envError).toBe(failure instanceof DaemonError ? failure.code : "env_write_failed");
      expect(notWritten.message).toContain(`added ${PATH}`);
      seen.push(notWritten.message, JSON.stringify(notWritten));
    }
    seen.push(...logLines);
    const text = seen.join("\n");
    expect(text).toContain("is not a regular file");
    for (const marker of ENV_MARKERS) {
      expect(text).not.toContain(marker);
    }
    expect(logLines.filter((l) => l.startsWith("could not write .env"))).toHaveLength(3);
  });
});

describe("POST /machines/:name/projects and t3modal project add", () => {
  let dir: string;
  let server: LocalApiServer | null;
  let runtime: FakeRuntime;
  let daemon: FakeProjectsDaemon;
  let logLines: string[];
  let out: string;
  let err: string;
  let apiToken: string;
  let now: number;

  beforeEach(() => {
    now = 0;
    dir = mkdtempSync(join(tmpdir(), "t3modal-projects-"));
    runtime = new FakeRuntime();
    daemon = new FakeProjectsDaemon();
    logLines = [];
    out = "";
    err = "";
    apiToken = ensureApiToken(join(dir, "state"));
    const projects = new Projects({
      runtime,
      daemon,
      log: (line) => logLines.push(line),
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    server = startLocalApi({ runtime: {} as MachineRuntime, projects, apiToken, port: 0 });
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  const io: CliIo = {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
  };

  async function cli(argv: string[]): Promise<number> {
    return runCli(argv, {
      env: { T3MODAL_STATE_DIR: join(dir, "state"), T3MODAL_API_PORT: String(server!.port) },
      io,
    });
  }

  async function post(name: string, body: unknown): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
    const res = await fetch(`http://127.0.0.1:${server!.port}/machines/${name}/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as Record<string, unknown>, text };
  }

  function envFile(contents: string | Uint8Array, name = "app.env"): string {
    const path = join(dir, name);
    writeFileSync(path, contents);
    return path;
  }

  test("the route adds the project and answers the result", async () => {
    const res = await post("dev", { repo: "octo/r", env: ENV });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      machine: "dev",
      projectId: "p1",
      path: PATH,
      existing: false,
      env: { path: `${PATH}/.env`, bytes: Buffer.byteLength(ENV) },
    });
    expect(daemon.envWrites).toEqual([{ projectPath: PATH, contents: ENV }]);
    for (const marker of ENV_MARKERS) {
      expect(res.text).not.toContain(marker);
    }
  });

  test("the route refuses a body of the wrong shape with 400 and starts nothing", async () => {
    for (const body of [{}, { repo: 5 }, { repo: "octo/r", env: 7 }, { repo: "octo/r", env: null }]) {
      const res = await post("dev", body);
      expect(res.status).toBe(400);
      expect(res.json.error).toBe("bad_request");
    }
    expect(runtime.wakes).toEqual([]);
  });

  test("the route answers a project error with its status and code", async () => {
    daemon.addAnswer = new DaemonError(409, "project_exists", "a different repo is at /home/t3/projects/r");
    expect(await post("dev", { repo: "octo/r" })).toMatchObject({ status: 409, json: { error: "project_exists" } });
    daemon.addAnswer = new DaemonBusyError("the machine is going to sleep");
    expect(await post("dev", { repo: "octo/r" })).toMatchObject({ status: 409, json: { error: "busy" } });
    expect(await post("dev", { repo: "octo/r", env: "\u0000" })).toMatchObject({ status: 400, json: { error: "invalid_env" } });
    expect(await post("nope", { repo: "octo/r" })).toMatchObject({ status: 404 });
    runtime.wakeError = new BudgetExceededError(21, 20, "over budget");
    expect(await post("dev", { repo: "octo/r" })).toMatchObject({
      status: 402,
      json: { error: "budget_exceeded", spentUsd: 21, monthlyUsd: 20 },
    });
  });

  test("the route answers a failed .env write with 502 env_not_written, the project and no contents", async () => {
    daemon.envError = new Error(`write failed for ${ENV}`);
    const res = await post("dev", { repo: "octo/r", env: ENV });
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ error: "env_not_written", envError: "env_write_failed", projectId: "p1", path: PATH, existing: false });
    for (const marker of ENV_MARKERS) {
      expect(res.text).not.toContain(marker);
    }
  });

  test("the route answers only POST", async () => {
    const res = await fetch(`http://127.0.0.1:${server!.port}/machines/dev/projects`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(res.status).toBe(404);
    expect(runtime.wakes).toEqual([]);
  });

  test("the route removes the .env from any error, even one its caller didn't redact", async () => {
    const leaky = {
      async add(): Promise<never> {
        throw new ProjectEnvNotWrittenError({ projectId: "p1", path: PATH, existing: true }, "API_KEY=envvalue-0123456789", ENV);
      },
    } as unknown as Projects;
    const raw = {
      async add(): Promise<never> {
        throw new Error(`failed with ${ENV}`);
      },
    } as unknown as Projects;
    for (const projects of [leaky, raw]) {
      const api = startLocalApi({ runtime: {} as MachineRuntime, projects, apiToken, port: 0 });
      try {
        const res = await fetch(`http://127.0.0.1:${api.port}/machines/dev/projects`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiToken}` },
          body: JSON.stringify({ repo: "octo/r", env: ENV }),
        });
        const text = await res.text();
        expect(text).toContain("[REDACTED]");
        for (const marker of ENV_MARKERS) {
          expect(text).not.toContain(marker);
        }
      } finally {
        api.stop();
      }
    }
  });

  test("the CLI removes the .env from answers that repeat it", async () => {
    const answers = [
      () =>
        Response.json(
          { error: "env_not_written", message: ENV, reason: `bad ${ENV}`, projectId: "p1", path: PATH, existing: true },
          { status: 502 },
        ),
      () => Response.json({ error: "project_exists", message: "API_KEY=envvalue-0123456789" }, { status: 409 }),
      () => new Response(`quoted-secret-555 postgres://u:pw-9876543210@db/x`, { status: 500 }),
    ];
    const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answers.shift()!() });
    try {
      const file = envFile(ENV);
      for (let i = 0; i < 3; i += 1) {
        await runCli(["project", "add", "dev", "octo/r", "--env", file], {
          env: { T3MODAL_STATE_DIR: join(dir, "state"), T3MODAL_API_PORT: String(fake.port) },
          io,
        });
      }
    } finally {
      fake.stop(true);
    }
    expect(out).toContain(`octo/r is already on dev at ${PATH}.`);
    expect(err).toContain("[REDACTED]");
    for (const marker of ENV_MARKERS) {
      expect(out + err).not.toContain(marker);
    }
  });

  test("a local API started without projects answers 404", async () => {
    const bare = startLocalApi({ runtime: {} as MachineRuntime, apiToken, port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${bare.port}/machines/dev/projects`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}` },
        body: JSON.stringify({ repo: "octo/r" }),
      });
      expect(res.status).toBe(404);
    } finally {
      bare.stop();
    }
  });

  test("project add clones the repo, writes the .env and says so", async () => {
    const file = envFile(ENV);
    expect(await cli(["project", "add", "dev", "octo/r", "--env", file])).toBe(0);
    expect(out).toContain("Adding octo/r to dev");
    expect(out).toContain(`Added octo/r to dev at ${PATH}.`);
    expect(out).toContain(`Wrote ${PATH}/.env, ${Buffer.byteLength(ENV)} bytes, mode 0600.`);
    expect(daemon.envWrites).toEqual([{ projectPath: PATH, contents: ENV }]);
    expect(err).toBe("");
  });

  test("project add takes --env before the arguments and works without it", async () => {
    const file = envFile(ENV);
    expect(await cli(["project", "add", "--env", file, "dev", "octo/r"])).toBe(0);
    expect(daemon.envWrites).toHaveLength(1);
    out = "";
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(0);
    expect(out).not.toContain(".env");
    expect(daemon.envWrites).toHaveLength(1);
  });

  test("project add says when the project was already there", async () => {
    daemon.addAnswer = { existing: true, projectId: "p1", path: PATH };
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(0);
    expect(out).toContain(`octo/r is already on dev at ${PATH}.`);
  });

  test("project add refuses bad arguments before it reads the API token", async () => {
    const noState = { T3MODAL_STATE_DIR: join(dir, "empty"), T3MODAL_API_PORT: "1" };
    const cases: string[][] = [
      ["project"],
      ["project", "remove", "dev", "octo/r"],
      ["project", "add"],
      ["project", "add", "dev"],
      ["project", "add", "dev", "octo/r", "extra"],
      ["project", "add", "dev", "octo/r", "--env"],
      ["project", "add", "dev", "octo/r", "--env", "--force"],
      ["project", "add", "dev", "octo/r", "--force"],
      ["project", "add", "dev", "octo/r", "--env", "a", "--env", "b"],
    ];
    for (const argv of cases) {
      err = "";
      expect(await runCli(argv, { env: noState, io })).toBe(1);
      expect(err).not.toContain("API token");
      expect(err).not.toBe("");
    }
    err = "";
    await runCli(["project", "add", "dev", "octo/r", "--force"], { env: noState, io });
    expect(err).toContain('Unknown option "--force" for project add');
    expect(runtime.wakes).toEqual([]);
  });

  test("project add refuses a .env file it can't send before it calls the service", async () => {
    const cases: Array<[string, RegExp]> = [
      [join(dir, "missing.env"), /cannot read .*missing\.env/],
      [envFile("a".repeat(MAX_ENV_BYTES + 1), "big.env"), /big\.env is 16385 bytes, and the limit is 16384/],
      [envFile("KEY=envvalue-0123456789\u0000\n", "nul.env"), /nul\.env can't be sent: .*control character/],
      [envFile(new Uint8Array([0x41, 0x3d, 0xff, 0xfe, 0x0a]), "latin.env"), /not UTF-8/],
      [dir, /cannot read/],
    ];
    for (const [file, message] of cases) {
      err = "";
      expect(await cli(["project", "add", "dev", "octo/r", "--env", file])).toBe(1);
      expect(err).toMatch(message);
      expect(err).not.toContain("envvalue");
    }
    expect(runtime.wakes).toEqual([]);
  });

  test("a failed .env write exits 1, says the project was added and prints the exact retry command", async () => {
    const file = envFile(ENV, "my app.env");
    daemon.envError = new DaemonError(409, "env_not_a_file", `${PATH}/.env is not a regular file`);
    expect(await cli(["project", "add", "dev", "octo/r", "--env", file])).toBe(1);
    expect(out).toContain(`Added octo/r to dev at ${PATH}.`);
    expect(err).toContain("The .env was not written");
    expect(err).toContain("is not a regular file");
    expect(err).toContain(`Run this to write it: t3modal project add dev octo/r --env '${file}'`);
  });

  test("the retry command quotes a single quote in the file path", async () => {
    const file = envFile(ENV, "it's.env");
    daemon.envError = new Error("socket closed");
    expect(await cli(["project", "add", "dev", "octo/r", "--env", file])).toBe(1);
    expect(err).toContain(`--env '${file.replace("'", "'\\''")}'`);
  });

  test("project add shows the daemon's refusal and a clone that is still running", async () => {
    daemon.addAnswer = new DaemonError(409, "incomplete_clone", `${PATH} holds an incomplete checkout`);
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(1);
    expect(err).toContain("holds an incomplete checkout");
    daemon.addAnswer = { cloneId: "c1", projectId: "p1", path: PATH };
    daemon.states = [{ state: "running", error: null }];
    err = "";
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(1);
    expect(err).toContain("may still be running after 15 minutes");
    expect(err).toContain("Run this to pick it up: t3modal project add dev octo/r");
  });

  test("project add refuses a repo of the wrong shape without waking the machine", async () => {
    expect(await cli(["project", "add", "dev", "git@github.com:o/r.git"])).toBe(1);
    expect(err).toContain("the repo must be owner/repo or an https URL");
    expect(err).not.toContain("Run this");
    expect(runtime.wakes).toEqual([]);
  });

  test("a status check that fails partway through and then recovers still adds the project", async () => {
    daemon.states = [{ state: "running", error: null }, new Error("connection reset"), new DaemonError(503, "restarting", "x"), { state: "done", error: null }];
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(0);
    expect(out).toContain(`Added octo/r to dev at ${PATH}.`);
  });

  test("unknown_clone partway through reaches the CLI with the retry command, and a refusal before the clone gets none", async () => {
    const file = envFile(ENV);
    daemon.states = [{ state: "running", error: null }, new DaemonError(404, "unknown_clone", "the daemon has no record of the clone")];
    expect(await post("dev", { repo: "octo/r" })).toMatchObject({ status: 502, json: { error: "unknown_clone", cloneStarted: true } });
    daemon.states = [{ state: "running", error: null }, new DaemonError(404, "unknown_clone", "the daemon has no record of the clone")];
    expect(await cli(["project", "add", "dev", "octo/r", "--env", file])).toBe(1);
    expect(err).toContain("the daemon has no record of the clone");
    expect(err).toContain(`Run this to try again: t3modal project add dev octo/r --env ${file}`);

    err = "";
    daemon.states = [{ state: "failed", error: "repository not found" }];
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(1);
    expect(err).toContain("repository not found");
    expect(err).toContain("Run this to try again: t3modal project add dev octo/r");

    err = "";
    daemon.addAnswer = new DaemonError(409, "project_exists", "a different repo is there");
    expect(await post("dev", { repo: "octo/r" })).toMatchObject({ status: 409, json: { error: "project_exists" } });
    expect((await post("dev", { repo: "octo/r" })).json.cloneStarted).toBeUndefined();
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(1);
    expect(err).toContain("a different repo is there");
    expect(err).not.toContain("Run this");
  });

  test("when the CLI's deadline passes, it says the add may still finish and prints the retry command", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      const code = await runCli(["project", "add", "dev", "octo/r"], {
        env: { T3MODAL_STATE_DIR: join(dir, "state"), T3MODAL_API_PORT: String(silent.port) },
        io,
        projectAddDeadlineMs: 200,
      });
      expect(code).toBe(1);
    } finally {
      silent.stop(true);
    }
    expect(err).toContain("got no answer within the deadline");
    expect(err).toContain("may still finish on the machine");
    expect(err).toContain("Run this to pick it up: t3modal project add dev octo/r");
  });

  test("project add over budget says to wake the machine with --force first", async () => {
    runtime.wakeError = new BudgetExceededError(21, 20, "over budget");
    expect(await cli(["project", "add", "dev", "octo/r"])).toBe(1);
    expect(err).toContain('Run "t3modal wake dev --force" to wake dev anyway, then run this command again.');
    expect(daemon.calls).toEqual([]);
  });

  test("no .env contents, line or value reaches the CLI's output, the API's answers or the service log", async () => {
    const file = envFile(ENV);
    const failures: Array<() => void> = [
      () => {},
      () => {
        daemon.envError = new Error(`write failed for ${ENV}`);
      },
      () => {
        daemon.envError = new DaemonError(500, "env_write_failed", "value envvalue-0123456789 and quoted-secret-555");
      },
      () => {
        daemon.addAnswer = new DaemonError(409, "project_exists", "API_KEY=envvalue-0123456789");
      },
      () => {
        daemon.addAnswer = new Error(`postgres://u:pw-9876543210@db/x`);
      },
      () => {
        runtime.wakeError = new Error("wake failed near quoted-secret-555");
      },
    ];
    for (const arrange of failures) {
      daemon.envError = null;
      daemon.addAnswer = { cloneId: "c1", projectId: "p1", path: PATH };
      runtime.wakeError = null;
      arrange();
      await cli(["project", "add", "dev", "octo/r", "--env", file]);
    }
    const seen = [out, err, logLines.join("\n")].join("\n");
    expect(seen).toContain("Added octo/r");
    for (const marker of ENV_MARKERS) {
      expect(seen).not.toContain(marker);
    }
  });
});
