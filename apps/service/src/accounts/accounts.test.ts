import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalApi, type LocalApiServer } from "../api/index.ts";
import { ValidationError, type Cloud } from "../cloud/index.ts";
import type { DaemonClient } from "../daemon/index.ts";
import type { SecretStore } from "../keychain/index.ts";
import { MachineRuntime } from "../machines/index.ts";
import { createTerminalPrompt, runCli, type CliIo, type CliPrompt, type PromptInput } from "../cli/index.ts";
import { ensureApiToken, StateStore } from "../state/index.ts";
import { GitHubClient, GitHubError } from "../github/index.ts";
import { Accounts, gitNameIsValid } from "./index.ts";

const CLAUDE_TOKEN = "sk-ant-oat01-accounts-test-token-0123456789";
const GH_TOKEN = "github_pat_accounts_test_token_0123456789";
const GH_LOGIN_TOKEN = "gho_laptop_login_token_0123456789abcdef";
const DAY_MS = 24 * 3600_000;

class MemorySecrets implements SecretStore {
  private readonly map = new Map<string, string>();
  async get(k: string) {
    return this.map.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.map.set(k, v);
  }
  async delete(k: string) {
    return this.map.delete(k);
  }
}

type Put = { kind: string; values: Record<string, string> };

type GitHubUser = { id: number; login: string; name: string | null; expiration?: string };

describe("t3modal accounts against a live loopback local API", () => {
  let dir: string;
  let bin: string;
  let home: string;
  let server: LocalApiServer | null = null;
  let puts: Put[];
  let putError: Error | null;
  let logLines: string[];
  let out: string;
  let err: string;
  let answers: string[];
  let questions: Array<{ question: string; secret: boolean }>;
  let github: ReturnType<typeof Bun.serve>;
  let githubUsers: Map<string, GitHubUser>;
  let githubRequests: Array<{ path: string; auth: string | null }>;
  let now: number;
  let notices: Array<{ title: string; body: string }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-accounts-"));
    bin = join(dir, "bin");
    home = join(dir, "home");
    mkdirSync(bin);
    mkdirSync(home);
    puts = [];
    putError = null;
    logLines = [];
    out = "";
    err = "";
    answers = [];
    questions = [];
    githubUsers = new Map([[GH_TOKEN, { id: 4242, login: "octo-dev", name: "Octo Dev", expiration: "2027-03-01 12:00:00 UTC" }]]);
    githubRequests = [];
    now = Date.UTC(2027, 0, 1);
    notices = [];
    github = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const auth = req.headers.get("authorization");
        githubRequests.push({ path: new URL(req.url).pathname, auth });
        const user = githubUsers.get((auth ?? "").replace(/^Bearer /, ""));
        if (user === undefined) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        const headers: Record<string, string> = {};
        if (user.expiration !== undefined) {
          headers["github-authentication-token-expiration"] = user.expiration;
        }
        return Response.json({ id: user.id, login: user.login, name: user.name }, { headers });
      },
    });

    const cloud = {
      async putCredential(kind: string, values: Record<string, string>) {
        if (putError !== null) {
          throw putError;
        }
        puts.push({ kind, values });
      },
    } as unknown as Cloud;
    const log = (line: string) => logLines.push(line);
    const runtime = new MachineRuntime({
      cloud,
      daemon: {} as DaemonClient,
      secrets: new MemorySecrets(),
      stateStore: new StateStore(join(dir, "state")),
      log,
    });
    const accounts = new Accounts({
      cloud,
      log,
      github: new GitHubClient({ apiBaseUrl: `http://127.0.0.1:${github.port}` }),
      stateStore: new StateStore(join(dir, "state")),
      clock: () => now,
      notify: (title, body) => notices.push({ title, body }),
    });
    server = startLocalApi({ runtime, accounts, apiToken: ensureApiToken(join(dir, "state")), port: 0 });
  });

  afterEach(() => {
    server?.stop();
    server = null;
    github.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  /** Puts a stand-in program on PATH that records its arguments, one per line, and runs body. */
  function standIn(name: string, body = "exit 0"): string {
    const argsFile = join(dir, `${name}.args`);
    const path = join(bin, name);
    const envFile = join(dir, `${name}.env`);
    writeFileSync(
      path,
      `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${argsFile}'; done\n/usr/bin/env >> '${envFile}'\n${body}\n`,
    );
    chmodSync(path, 0o755);
    return argsFile;
  }

  /** Everything a stand-in program saw in its environment, over all its runs. */
  function childEnv(name: string): string {
    const envFile = join(dir, `${name}.env`);
    return existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  }

  function args(argsFile: string): string[] {
    return existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\n").filter((l) => l !== "") : [];
  }

  const prompt: CliPrompt = async (question, opts) => {
    questions.push({ question, secret: opts.secret });
    return answers.shift() ?? "";
  };

  const io: CliIo = {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
  };

  async function cli(
    argv: string[],
    stdinIsTTY = true,
    extra: { env?: Record<string, string>; prompt?: CliPrompt } = {},
  ): Promise<number> {
    return runCli(argv, {
      stdinIsTTY,
      env: {
        ...extra.env,
        PATH: bin,
        HOME: home,
        GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
        T3MODAL_STATE_DIR: join(dir, "state"),
        T3MODAL_API_PORT: String(server!.port),
      },
      io,
      prompt: extra.prompt ?? prompt,
    });
  }

  test("accounts claude runs claude setup-token and stores the hidden paste as CLAUDE_CODE_OAUTH_TOKEN", async () => {
    const claudeArgs = standIn("claude");
    answers = [`  ${CLAUDE_TOKEN}\n`];

    expect(await cli(["accounts", "claude"])).toBe(0);

    expect(args(claudeArgs)).toEqual(["setup-token"]);
    expect(questions).toHaveLength(1);
    expect(questions[0]!.secret).toBe(true);
    expect(puts).toEqual([{ kind: "claude", values: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN } }]);
    expect(out).toContain("Stored");
  });

  test("accounts claude stores nothing and asks nothing when claude setup-token fails", async () => {
    standIn("claude", "exit 3");
    answers = [CLAUDE_TOKEN];

    expect(await cli(["accounts", "claude"])).toBe(1);

    expect(questions).toEqual([]);
    expect(puts).toEqual([]);
    expect(err).toContain("claude setup-token exited with code 3");
  });

  test("accounts claude stores nothing when claude is not on PATH", async () => {
    answers = [CLAUDE_TOKEN];

    expect(await cli(["accounts", "claude"])).toBe(1);

    expect(questions).toEqual([]);
    expect(puts).toEqual([]);
    expect(err).toContain("claude is not on PATH");
  });

  test("accounts claude stores nothing when the paste is empty", async () => {
    standIn("claude");
    answers = ["   \n"];

    expect(await cli(["accounts", "claude"])).toBe(1);

    expect(puts).toEqual([]);
    expect(err).toContain("No token was pasted");
  });

  test("accounts claude shows the controller's refusal without the token and exits 1", async () => {
    standIn("claude");
    answers = [CLAUDE_TOKEN];
    putError = new ValidationError("invalid_credential", `CLAUDE_CODE_OAUTH_TOKEN ${CLAUDE_TOKEN} must be a token`);

    expect(await cli(["accounts", "claude"])).toBe(1);

    expect(err).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(err).toContain("must be a token");
    expect(err).not.toContain(CLAUDE_TOKEN);
  });

  test("the local API refuses an accounts body of the wrong shape with 400 and doesn't repeat it", async () => {
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    const bodies = [{}, { token: 42 }, { token: "   " }, { token: ["sk-ant-oat01-in-an-array-0123456789abcdef0123"] }];
    for (const body of bodies) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/accounts/claude`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(JSON.parse(text).error).toBe("bad_request");
      expect(text).not.toContain("sk-ant-oat01-in-an-array");
    }
    expect(puts).toEqual([]);
  });

  test("no Claude Code token reaches a child program's arguments or environment, the CLI's output or the service log", async () => {
    const claudeArgs = standIn("claude", 'echo "signed in"');
    const runs: Array<() => void> = [
      () => {
        answers = [CLAUDE_TOKEN];
      },
      () => {
        answers = [CLAUDE_TOKEN];
        putError = new ValidationError("invalid_credential", `bad ${CLAUDE_TOKEN}`);
      },
      () => {
        answers = [CLAUDE_TOKEN];
        putError = new Error(`controller request PUT failed while sending ${CLAUDE_TOKEN}`);
      },
    ];
    for (const arrange of runs) {
      putError = null;
      arrange();
      await cli(["accounts", "claude"]);
    }

    expect(puts).toHaveLength(1);
    const seen = [args(claudeArgs).join("\n"), childEnv("claude"), out, err, logLines.join("\n")].join("\n");
    expect(childEnv("claude")).toContain("PATH=");
    expect(seen).not.toContain(CLAUDE_TOKEN);
    expect(seen).not.toContain("accounts-test-token");
  });

  test("accounts claude doesn't start a sign-in when the service isn't running", async () => {
    const claudeArgs = standIn("claude");
    answers = [CLAUDE_TOKEN];
    server!.stop();

    expect(await cli(["accounts", "claude"])).toBe(1);

    expect(existsSync(claudeArgs)).toBe(false);
    expect(err).toContain("cannot reach local t3modal service");
  });

  test("accounts needs exactly one known account and runs nothing otherwise", async () => {
    const claudeArgs = standIn("claude");
    for (const argv of [["accounts"], ["accounts", "gitlab"], ["accounts", "claude", "extra"]]) {
      err = "";
      expect(await cli(argv)).toBe(1);
      expect(err).not.toBe("");
    }
    expect(existsSync(claudeArgs)).toBe(false);
    expect(puts).toEqual([]);
  });

  test("a local API started without accounts answers 404 to PUT /accounts/claude", async () => {
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    const runtime = new MachineRuntime({
      cloud: {} as Cloud,
      daemon: {} as DaemonClient,
      secrets: new MemorySecrets(),
      stateStore: new StateStore(join(dir, "state")),
    });
    const bare = startLocalApi({ runtime, apiToken, port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${bare.port}/accounts/claude`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token: CLAUDE_TOKEN }),
      });
      expect(res.status).toBe(404);
    } finally {
      bare.stop();
    }
  });

  test("accounts claude needs a terminal and runs nothing without one", async () => {
    const claudeArgs = standIn("claude");
    answers = [CLAUDE_TOKEN];

    expect(await cli(["accounts", "claude"], false)).toBe(1);

    expect(err).toContain("t3modal accounts claude needs a terminal. Run it in one.");
    expect(existsSync(claudeArgs)).toBe(false);
    expect(questions).toEqual([]);
  });

  test("PUT /accounts/claude without the bearer token gets 401 and stores nothing", async () => {
    const res = await fetch(`http://127.0.0.1:${server!.port}/accounts/claude`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: CLAUDE_TOKEN }),
    });

    expect(res.status).toBe(401);
    expect(puts).toEqual([]);
  });

  const MALFORMED = [
    "sk-ant-oat01-too-short",
    "sk-ant-" + "B".repeat(32),
    "not-a-claude-token-0123456789-0123456789-0123456789",
    "sk-ant-oat01-has a space-0123456789-0123456789",
    "sk-ant-oat01-has-a-tab\t0123456789-0123456789",
    "sk-ant-oat01-non-ascii-é-0123456789-0123456789",
  ];

  test("the route refuses a token of the wrong shape with 400 bad_request and never calls the controller", async () => {
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    for (const token of MALFORMED) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/accounts/claude`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(JSON.parse(text).error).toBe("bad_request");
      expect(JSON.parse(text).message).toContain("sk-ant-");
      expect(text).not.toContain(token);
    }
    expect(puts).toEqual([]);
  });

  test("accounts claude refuses a paste of the wrong shape before it calls the service", async () => {
    standIn("claude");
    for (const token of MALFORMED) {
      err = "";
      answers = [token];
      expect(await cli(["accounts", "claude"])).toBe(1);
      expect(err).toContain("must start with sk-ant-");
      expect(err).not.toContain(token);
    }
    expect(puts).toEqual([]);
  });

  test("a token with a future format passes the shape check", async () => {
    standIn("claude");
    const future = "sk-ant-zzz99-" + "A".repeat(27);
    expect(future).toHaveLength(40);
    answers = [future];

    expect(await cli(["accounts", "claude"])).toBe(0);

    expect(puts).toEqual([{ kind: "claude", values: { CLAUDE_CODE_OAUTH_TOKEN: future } }]);
  });

  /** Swaps the global fetch that the CLI uses to call the local API, for one run. */
  async function withLocalApi(handler: (url: string, init: RequestInit) => Promise<Response>, run: () => Promise<void>) {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      return url.includes("/health") ? Response.json({ ok: true }) : handler(url, init ?? {});
    }) as typeof globalThis.fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = real;
    }
  }

  test("accounts claude checks the paste's shape itself and never sends a bad one to the service", async () => {
    standIn("claude");
    const sent: string[] = [];
    await withLocalApi(
      async (url) => {
        sent.push(url);
        return Response.json({}, { status: 200 });
      },
      async () => {
        answers = ["sk-ant-oat01-too-short"];
        expect(await cli(["accounts", "claude"])).toBe(1);
      },
    );
    expect(sent).toEqual([]);
    expect(err).toContain("must start with sk-ant-");
  });

  test("the CLI removes the token from a service error and from a transport failure", async () => {
    standIn("claude");
    await withLocalApi(
      async () => Response.json({ error: "internal_error", message: `echoed ${CLAUDE_TOKEN}` }, { status: 500 }),
      async () => {
        answers = [CLAUDE_TOKEN];
        expect(await cli(["accounts", "claude"])).toBe(1);
      },
    );
    await withLocalApi(
      async () => {
        throw new Error(`socket hang up after ${CLAUDE_TOKEN}`);
      },
      async () => {
        answers = [CLAUDE_TOKEN];
        expect(await cli(["accounts", "claude"])).toBe(1);
      },
    );
    expect(err).toContain("echoed");
    expect(err).toContain("socket hang up");
    expect(err).not.toContain(CLAUDE_TOKEN);
  });

  test("the route's answer never repeats the token when the controller refuses or fails", async () => {
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    for (const failure of [
      new ValidationError("invalid_credential", `CLAUDE_CODE_OAUTH_TOKEN ${CLAUDE_TOKEN} is bad`),
      new Error(`controller exploded on ${CLAUDE_TOKEN}`),
    ]) {
      putError = failure;
      const res = await fetch(`http://127.0.0.1:${server!.port}/accounts/claude`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token: CLAUDE_TOKEN }),
      });
      const text = await res.text();
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(text).toContain("[REDACTED]");
      expect(text).not.toContain(CLAUDE_TOKEN);
    }
  });

  test("accounts github stores a pasted token with the profile name and the noreply address", async () => {
    answers = [` ${GH_TOKEN} `];

    expect(await cli(["accounts", "github"])).toBe(0);

    expect(questions).toHaveLength(1);
    expect(questions[0]!.secret).toBe(true);
    expect(githubRequests).toEqual([{ path: "/user", auth: `Bearer ${GH_TOKEN}` }]);
    expect(puts).toEqual([
      {
        kind: "github",
        values: { GH_TOKEN, GIT_USER_NAME: "Octo Dev", GIT_USER_EMAIL: "4242+octo-dev@users.noreply.github.com" },
      },
    ]);
    expect(out).toContain("octo-dev");
    expect(out).toContain("Octo Dev <4242+octo-dev@users.noreply.github.com>");
  });

  test("accounts github commits as the login when the profile has no name or a blank one", async () => {
    for (const name of [null, "   "]) {
      githubUsers.set(GH_TOKEN, { id: 7, login: "nameless", name });
      answers = [GH_TOKEN];

      expect(await cli(["accounts", "github"])).toBe(0);

      expect(puts.at(-1)!.values.GIT_USER_NAME).toBe("nameless");
      expect(puts.at(-1)!.values.GIT_USER_EMAIL).toBe("7+nameless@users.noreply.github.com");
    }
  });

  test("an empty paste asks before reading the gh login, and Enter or n never runs gh", async () => {
    const ghArgs = standIn("gh", `printf '%s\\n' '${GH_LOGIN_TOKEN}'`);
    for (const answer of ["", "n", "no", " N "]) {
      questions = [];
      err = "";
      answers = ["", answer];

      expect(await cli(["accounts", "github"])).toBe(1);

      expect(questions).toHaveLength(2);
      expect(questions[1]!.secret).toBe(false);
      expect(questions[1]!.question).toContain("gh auth token");
      expect(questions[1]!.question).toContain("[y/N]");
      expect(err).toContain("Nothing was stored");
    }
    expect(existsSync(ghArgs)).toBe(false);
    expect(githubRequests).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("answering y runs gh auth token and stores the token it prints", async () => {
    const ghArgs = standIn("gh", `printf '%s\\n' '${GH_LOGIN_TOKEN}'`);
    githubUsers.set(GH_LOGIN_TOKEN, { id: 99, login: "laptop-user", name: "Laptop User" });
    answers = ["", " Y "];

    expect(await cli(["accounts", "github"])).toBe(0);

    expect(args(ghArgs)).toEqual(["auth", "token"]);
    expect(puts).toEqual([
      {
        kind: "github",
        values: { GH_TOKEN: GH_LOGIN_TOKEN, GIT_USER_NAME: "Laptop User", GIT_USER_EMAIL: "99+laptop-user@users.noreply.github.com" },
      },
    ]);
  });

  test("a failing or empty gh auth token stores nothing and exits 1", async () => {
    for (const [body, message] of [
      ["exit 4", "gh auth token exited with code 4"],
      ["exit 0", "gh auth token printed no token"],
    ] as const) {
      standIn("gh", body);
      err = "";
      answers = ["", "yes"];

      expect(await cli(["accounts", "github"])).toBe(1);

      expect(err).toContain(message);
    }
    rmSync(join(bin, "gh"));
    err = "";
    answers = ["", "y"];
    expect(await cli(["accounts", "github"])).toBe(1);
    expect(err).toContain("gh is not on PATH");
    expect(puts).toEqual([]);
    expect(githubRequests).toEqual([]);
  });

  /** Links the real git onto the stand-in PATH. It reads only the temp GIT_CONFIG_GLOBAL in home. */
  function linkGit(globalConfig: string | null): void {
    const git = Bun.which("git");
    if (git === null) {
      throw new Error("these tests need git installed");
    }
    symlinkSync(git, join(bin, "git"));
    if (globalConfig !== null) {
      writeFileSync(join(home, "gitconfig"), globalConfig);
    }
  }

  test("--git-identity laptop commits with the laptop's global git name and email", async () => {
    linkGit("[user]\n\tname = Laptop Person\n\temail = person@example.com\n");
    answers = [GH_TOKEN];

    expect(await cli(["accounts", "github", "--git-identity", "laptop"])).toBe(0);

    expect(puts).toEqual([
      { kind: "github", values: { GH_TOKEN, GIT_USER_NAME: "Laptop Person", GIT_USER_EMAIL: "person@example.com" } },
    ]);
    expect(out).toContain("Laptop Person <person@example.com>");
  });

  test("--git-identity github is the default and uses the profile", async () => {
    linkGit("[user]\n\tname = Laptop Person\n\temail = person@example.com\n");
    answers = [GH_TOKEN];

    expect(await cli(["accounts", "github", "--git-identity", "github"])).toBe(0);

    expect(puts[0]!.values.GIT_USER_EMAIL).toBe("4242+octo-dev@users.noreply.github.com");
  });

  test("--git-identity laptop stores nothing and asks for no token when a global name or email is missing", async () => {
    for (const config of ["[user]\n\temail = person@example.com\n", "[user]\n\tname = Laptop Person\n", ""]) {
      rmSync(bin, { recursive: true, force: true });
      mkdirSync(bin);
      linkGit(config);
      questions = [];
      err = "";
      answers = [GH_TOKEN];

      expect(await cli(["accounts", "github", "--git-identity", "laptop"])).toBe(1);

      expect(err).toMatch(/git config --global user\.(name|email) is not set/);
      expect(questions).toEqual([]);
    }
    expect(githubRequests).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("--git-identity needs github or laptop", async () => {
    for (const argv of [
      ["accounts", "github", "--git-identity"],
      ["accounts", "github", "--git-identity", "work"],
      ["accounts", "github", "--other"],
      ["accounts", "github", "extra"],
      ["accounts", "github", "extra", "github"],
    ]) {
      err = "";
      expect(await cli(argv)).toBe(1);
      expect(err).not.toBe("");
    }
    expect(questions).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("a token GitHub refuses stores nothing, says why and exits 1", async () => {
    answers = ["github_pat_unknown_to_github_0123456789"];

    expect(await cli(["accounts", "github"])).toBe(1);

    expect(err).toContain("GitHub refused the token");
    expect(err).not.toContain("github_pat_unknown_to_github");
    expect(puts).toEqual([]);
  });

  test("a GitHub error or an answer with no id stores nothing and exits 1", async () => {
    github.stop(true);
    const answersByCase: Array<[() => Response, string]> = [
      [() => Response.json({ message: "boom" }, { status: 500 }), "GitHub answered 500"],
      [() => Response.json({ login: "no-id" }), "no id or login"],
    ];
    for (const [answer, message] of answersByCase) {
      github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
      const accounts = new Accounts({
        cloud: { putCredential: async (kind, values) => void puts.push({ kind, values }) },
        stateStore: new StateStore(join(dir, "state")),
        github: new GitHubClient({ apiBaseUrl: `http://127.0.0.1:${github.port}` }),
      });
      await expect(accounts.setGithub({ token: GH_TOKEN, gitIdentity: "github" })).rejects.toThrow(message);
      github.stop(true);
    }
    const unreachable = new GitHubClient({
      fetch: async () => {
        throw new Error(`connection reset while sending ${GH_TOKEN}`);
      },
    });
    const failure = await unreachable.profile(GH_TOKEN).catch((e: unknown) => e);
    expect((failure as Error).message).toContain("GitHub could not be reached");
    expect((failure as Error).message).not.toContain(GH_TOKEN);
    github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    expect(puts).toEqual([]);
  });

  test("the local API answers 502 github_unavailable when GitHub fails", async () => {
    github.stop(true);
    github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("down", { status: 503 }) });
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    server!.stop();
    const runtime = new MachineRuntime({
      cloud: {} as Cloud,
      daemon: {} as DaemonClient,
      secrets: new MemorySecrets(),
      stateStore: new StateStore(join(dir, "state")),
    });
    const accounts = new Accounts({
      cloud: { putCredential: async () => {} },
      stateStore: new StateStore(join(dir, "state")),
      github: new GitHubClient({ apiBaseUrl: `http://127.0.0.1:${github.port}` }),
    });
    server = startLocalApi({ runtime, accounts, apiToken, port: 0 });

    const res = await fetch(`http://127.0.0.1:${server.port}/accounts/github`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token: GH_TOKEN }),
    });

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("github_unavailable");
  });

  function savedExpiry(): number | undefined {
    return new StateStore(join(dir, "state")).load().githubTokenExpiresAt;
  }

  test("accounts github saves and prints the expiry from GitHub's header, and a token with none clears it", async () => {
    answers = [GH_TOKEN];
    expect(await cli(["accounts", "github"])).toBe(0);
    expect(savedExpiry()).toBe(Date.UTC(2027, 2, 1, 12));
    expect(out).toContain("expires on 2027-03-01");

    githubUsers.set(GH_TOKEN, { id: 4242, login: "octo-dev", name: "Octo Dev", expiration: "2027-03-01 12:00:00 -0700" });
    answers = [GH_TOKEN];
    expect(await cli(["accounts", "github"])).toBe(0);
    expect(savedExpiry()).toBe(Date.UTC(2027, 2, 1, 19));

    githubUsers.set(GH_TOKEN, { id: 4242, login: "octo-dev", name: "Octo Dev" });
    out = "";
    answers = [GH_TOKEN];
    expect(await cli(["accounts", "github"])).toBe(0);
    expect(savedExpiry()).toBeUndefined();
    expect(out).toContain("no expiry date");
    expect(readFileSync(join(dir, "state", "state.json"), "utf8")).not.toContain("githubTokenExpiresAt");
  });

  test("an expiry header the service can't read saves no expiry and logs one line", async () => {
    githubUsers.set(GH_TOKEN, { id: 4242, login: "octo-dev", name: "Octo Dev", expiration: "next tuesday" });
    answers = [GH_TOKEN];

    expect(await cli(["accounts", "github"])).toBe(0);

    expect(savedExpiry()).toBeUndefined();
    expect(logLines.filter((l) => l.includes("expiry"))).toHaveLength(1);
  });

  test("state.json keeps the expiry beside the machines and ignores a value that isn't a number", async () => {
    const store = new StateStore(join(dir, "state"));
    store.save({ machines: [], retiredPorts: [5000], githubTokenExpiresAt: 1_800_000_000_000 });
    expect(store.load()).toEqual({ machines: [], retiredPorts: [5000], githubTokenExpiresAt: 1_800_000_000_000 });
    writeFileSync(store.statePath, JSON.stringify({ machines: [], retiredPorts: [], githubTokenExpiresAt: "soon" }));
    expect(store.load().githubTokenExpiresAt).toBeUndefined();
  });

  test("accounts github needs a terminal and asks nothing without one", async () => {
    const ghArgs = standIn("gh", `printf '%s\\n' '${GH_LOGIN_TOKEN}'`);
    answers = [GH_TOKEN];

    expect(await cli(["accounts", "github"], false)).toBe(1);

    expect(err).toContain("t3modal accounts github needs a terminal. Run it in one.");
    expect(questions).toEqual([]);
    expect(existsSync(ghArgs)).toBe(false);
  });

  const MALFORMED_GH = [
    "github_pat_short",
    "ghp_" + "C".repeat(31),
    "glpat-" + "D".repeat(40),
    "github_pat_has a space_0123456789abcdef",
    "github_pat_non_ascii_é_0123456789abcdef",
  ];

  test("accounts github refuses a paste of the wrong shape before it calls the service or GitHub", async () => {
    for (const token of MALFORMED_GH) {
      err = "";
      answers = [token];
      expect(await cli(["accounts", "github"])).toBe(1);
      expect(err).toContain("must start with github_pat_");
      expect(err).not.toContain(token);
    }
    expect(githubRequests).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("a token from gh auth token goes through the same shape check", async () => {
    standIn("gh", "printf '%s\\n' 'gho_tooshort'");
    answers = ["", "y"];

    expect(await cli(["accounts", "github"])).toBe(1);

    expect(err).toContain("must start with github_pat_");
    expect(err).not.toContain("gho_tooshort");
    expect(githubRequests).toEqual([]);
  });

  test("every accepted prefix passes the shape check at 36 characters", async () => {
    for (const prefix of ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_"]) {
      const token = prefix + "E".repeat(36 - prefix.length);
      githubUsers.set(token, { id: 1, login: "p", name: "P" });
      answers = [token];
      expect(await cli(["accounts", "github"])).toBe(0);
    }
    expect(puts).toHaveLength(5);
  });

  test("the GitHub route refuses a token of the wrong shape with 400 bad_request and never calls GitHub", async () => {
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    for (const token of MALFORMED_GH) {
      const res = await fetch(`http://127.0.0.1:${server!.port}/accounts/github`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(JSON.parse(text).error).toBe("bad_request");
      expect(text).not.toContain(token);
    }
    expect(githubRequests).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("the CLI removes the GitHub token from a service error", async () => {
    await withLocalApi(
      async () => Response.json({ error: "internal_error", message: `echoed ${GH_TOKEN}` }, { status: 500 }),
      async () => {
        answers = [GH_TOKEN];
        expect(await cli(["accounts", "github"])).toBe(1);
      },
    );
    expect(err).toContain("echoed");
    expect(err).not.toContain(GH_TOKEN);
  });

  test("no GitHub token reaches a child program's arguments or environment, the CLI's output or the service log", async () => {
    const ghArgs = standIn("gh", `printf '%s\\n' '${GH_LOGIN_TOKEN}'`);
    githubUsers.set(GH_LOGIN_TOKEN, { id: 99, login: "laptop-user", name: "Laptop User" });
    const runs: Array<() => void> = [
      () => {
        answers = [GH_TOKEN];
      },
      () => {
        answers = ["", "y"];
      },
      () => {
        answers = ["github_pat_unknown_to_github_0123456789"];
      },
      () => {
        answers = [GH_TOKEN];
        putError = new ValidationError("invalid_credential", `GH_TOKEN ${GH_TOKEN} is bad`);
      },
      () => {
        answers = ["", "y"];
        putError = new Error(`controller failed on ${GH_LOGIN_TOKEN}`);
      },
    ];
    for (const arrange of runs) {
      putError = null;
      arrange();
      await cli(["accounts", "github"]);
    }

    expect(puts).toHaveLength(2);
    const seen = [args(ghArgs).join("\n"), childEnv("gh"), out, err, logLines.join("\n")].join("\n");
    expect(childEnv("gh")).toContain("PATH=");
    for (const token of [GH_TOKEN, GH_LOGIN_TOKEN, "github_pat_unknown_to_github_0123456789"]) {
      expect(seen).not.toContain(token);
    }
  });

  function expiryAccounts() {
    return new Accounts({
      cloud: { putCredential: async () => {} },
      stateStore: new StateStore(join(dir, "state")),
      clock: () => now,
      notify: (title, body) => notices.push({ title, body }),
      log: (line) => logLines.push(line),
    });
  }

  function saveExpiry(expiresAt: number | undefined): void {
    const store = new StateStore(join(dir, "state"));
    const { githubTokenExpiresAt: _old, ...state } = store.load();
    store.save(expiresAt === undefined ? state : { ...state, githubTokenExpiresAt: expiresAt });
  }

  test("the expiry check notifies at 7 days left and not at 7 days and 1 ms", async () => {
    const accounts = expiryAccounts();
    saveExpiry(now + 7 * DAY_MS + 1);
    accounts.checkGithubExpiry();
    expect(notices).toEqual([]);

    saveExpiry(now + 7 * DAY_MS);
    accounts.checkGithubExpiry();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toBe("GitHub token expires soon");
    expect(notices[0]!.body).toContain("expires on 2027-01-08");
    expect(notices[0]!.body).toContain("t3modal accounts github");
  });

  test("the expiry check says expired once the expiry has passed, and nothing without an expiry", async () => {
    const accounts = expiryAccounts();
    saveExpiry(now);
    accounts.checkGithubExpiry();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toBe("GitHub token expired");
    expect(notices[0]!.body).toContain("expired on 2027-01-01");

    saveExpiry(now + 1);
    accounts.checkGithubExpiry();
    expect(notices[1]!.title).toBe("GitHub token expires soon");

    saveExpiry(undefined);
    accounts.checkGithubExpiry();
    expect(notices).toHaveLength(2);
  });

  test("the expiry check runs at start and every 24 hours until stopped", async () => {
    const accounts = expiryAccounts();
    saveExpiry(now + DAY_MS);
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    let cleared = 0;
    const stop = accounts.startExpiryChecks({
      setInterval: (fn, ms) => {
        intervals.push({ fn, ms });
        return 1;
      },
      clearInterval: () => {
        cleared += 1;
      },
    });

    expect(notices).toHaveLength(1);
    expect(intervals).toHaveLength(1);
    expect(intervals[0]!.ms).toBe(DAY_MS);
    intervals[0]!.fn();
    expect(notices).toHaveLength(2);
    stop();
    expect(cleared).toBe(1);
  });

  test("an expiry check that can't read state.json logs one line and doesn't throw", async () => {
    const accounts = expiryAccounts();
    writeFileSync(join(dir, "state", "state.json"), "{ not json");

    expect(() => accounts.checkGithubExpiry()).not.toThrow();

    expect(notices).toEqual([]);
    expect(logLines.filter((l) => l.includes("expiry check failed"))).toHaveLength(1);
  });

  test("a git that prints a value but fails counts as not set", async () => {
    standIn("git", "echo 'Half Broken'; exit 2");
    answers = [GH_TOKEN];

    expect(await cli(["accounts", "github", "--git-identity", "laptop"])).toBe(1);

    expect(err).toContain("git config --global user.name is not set");
    expect(puts).toEqual([]);
  });

  test("accounts github checks the paste's shape itself and never sends a bad one to the service", async () => {
    const sent: string[] = [];
    await withLocalApi(
      async (url) => {
        sent.push(url);
        return Response.json({ login: "x", name: "x", email: "x", expiresAt: null });
      },
      async () => {
        answers = ["github_pat_short"];
        expect(await cli(["accounts", "github"])).toBe(1);
      },
    );
    expect(sent).toEqual([]);
  });

  test("PUT /accounts/github refuses a bad gitIdentity or a laptop identity without strings, and answers a refused token with 400", async () => {
    const apiToken = readFileSync(join(dir, "state", "api-token"), "utf8").trim();
    const put = async (body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${server!.port}/accounts/github`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as { error: string; message?: string } };
    };

    for (const body of [
      { token: GH_TOKEN, gitIdentity: "work" },
      { token: GH_TOKEN, gitIdentity: "laptop" },
      { token: GH_TOKEN, gitIdentity: "laptop", name: "A", email: 5 },
      { token: GH_TOKEN, gitIdentity: "laptop", name: null, email: "a@b.c" },
    ]) {
      expect(await put(body)).toMatchObject({ status: 400, body: { error: "bad_request" } });
    }
    expect(puts).toEqual([]);

    const refused = await put({ token: "github_pat_unknown_to_github_0123456789" });
    expect(refused).toMatchObject({ status: 400, body: { error: "github_token_rejected" } });

    putError = new ValidationError("invalid_credential", `GH_TOKEN ${GH_TOKEN} is bad`);
    const echoed = await put({ token: GH_TOKEN });
    expect(echoed.status).toBe(400);
    expect(echoed.body.message).toContain("[REDACTED]");
    expect(JSON.stringify(echoed.body)).not.toContain(GH_TOKEN);
  });

  test("accounts github asks nothing when the service isn't running", async () => {
    answers = [GH_TOKEN];
    server!.stop();

    expect(await cli(["accounts", "github"])).toBe(1);

    expect(questions).toEqual([]);
    expect(err).toContain("cannot reach local t3modal service");
  });

  test("GitHub calls don't follow a redirect, so the token never reaches the redirect's target", async () => {
    const elsewhere: string[] = [];
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        elsewhere.push(req.headers.get("authorization") ?? "");
        return Response.json({ id: 1, login: "moved", name: "Moved" });
      },
    });
    github.stop(true);
    github = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        new Response(null, {
          status: Number(new URL(req.url).searchParams.get("status") ?? "302"),
          headers: { Location: `http://127.0.0.1:${target.port}/user` },
        }),
    });
    try {
      for (const status of [300, 301, 302, 303, 307, 308]) {
        const client = new GitHubClient({ apiBaseUrl: `http://127.0.0.1:${github.port}`, fetch: (url, init) => fetch(`${url}?status=${status}`, init) });
        const failure = await client.profile(GH_TOKEN).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(GitHubError);
        expect((failure as Error).message).toBe("GitHub answered with a redirect, so t3modal didn't follow it with the token.");
      }
      expect(elsewhere).toEqual([]);
    } finally {
      target.stop(true);
    }
  });

  test("a profile name git can't store falls back to the login", async () => {
    for (const name of [".", "Jane <dev>", " ., ", "a\u0007b", "x".repeat(257)]) {
      githubUsers.set(GH_TOKEN, { id: 8, login: "jane-dev", name });
      answers = [GH_TOKEN];

      expect(await cli(["accounts", "github"])).toBe(0);

      expect(puts.at(-1)!.values.GIT_USER_NAME).toBe("jane-dev");
    }
    for (const name of ["Jane Dev", "x".repeat(256), "Zoë 李"]) {
      githubUsers.set(GH_TOKEN, { id: 8, login: "jane-dev", name });
      answers = [GH_TOKEN];
      expect(await cli(["accounts", "github"])).toBe(0);
      expect(puts.at(-1)!.values.GIT_USER_NAME).toBe(name);
    }
  });

  test("gitNameIsValid matches the controller's _GIT_NAME rule", () => {
    // "\u2028a" is valid because Python's . matches \u2028. Lengths count code points, as Python does.
    const valid = ["a", "Jane Dev", ".a.", "x".repeat(256), "Zoë 李", "Ünïcödé", "\u2028a", "😀".repeat(256)];
    const invalid = ["", ".", " ", " ., ", '"\\\'', "Jane <dev>", "a>b", "a\nb", "a\u0085b", "x".repeat(257), "\u2028", "😀".repeat(257)];
    for (const n of valid) {
      expect(gitNameIsValid(n)).toBe(true);
    }
    for (const n of invalid) {
      expect(gitNameIsValid(n)).toBe(false);
    }
  });

  test("a controller refusal of the git identity tells the user to try --git-identity laptop", async () => {
    answers = [GH_TOKEN];
    putError = new ValidationError("invalid_credential", "GIT_USER_EMAIL must be 1 to 256 printable ASCII characters");

    expect(await cli(["accounts", "github"])).toBe(1);

    expect(err).toContain("GIT_USER_EMAIL must be");
    expect(err).toContain("--git-identity laptop");

    err = "";
    answers = [GH_TOKEN];
    putError = new ValidationError("invalid_credential", "GH_TOKEN must be printable ASCII");
    expect(await cli(["accounts", "github"])).toBe(1);
    expect(err).not.toContain("--git-identity laptop");

    err = "";
    answers = [GH_TOKEN];
    putError = new ValidationError("unknown_kind", "GIT_USER_NAME is not a key of this kind");
    expect(await cli(["accounts", "github"])).toBe(1);
    expect(err).not.toContain("--git-identity laptop");
  });

  test("a refusal of the laptop's own git identity doesn't suggest the laptop identity", async () => {
    linkGit("[user]\n\tname = Laptop Person\n\temail = person@example.com\n");
    answers = [GH_TOKEN];
    putError = new ValidationError("invalid_credential", "GIT_USER_EMAIL must be 1 to 256 printable ASCII characters");

    expect(await cli(["accounts", "github", "--git-identity", "laptop"])).toBe(1);

    expect(err).toContain("GIT_USER_EMAIL must be");
    expect(err).not.toContain("--git-identity laptop");
  });

  test("gh auth token runs without the token variables, so it reads the laptop's own login", async () => {
    const ghArgs = standIn("gh", `printf '%s\\n' '${GH_LOGIN_TOKEN}'`);
    githubUsers.set(GH_LOGIN_TOKEN, { id: 99, login: "laptop-user", name: "Laptop User" });
    answers = ["", "y"];

    const code = await cli(["accounts", "github"], true, {
      env: {
        GH_TOKEN: "ghp_from_env_0000000000000000000000000",
        GITHUB_TOKEN: "ghp_from_env_1111111111111111111111111",
        GH_ENTERPRISE_TOKEN: "ghp_from_env_2222222222222222222222222",
        GITHUB_ENTERPRISE_TOKEN: "ghp_from_env_3333333333333333333333333",
        GH_PROMPT_DISABLED: "1",
      },
    });

    expect(code).toBe(0);
    expect(args(ghArgs)).toEqual(["auth", "token"]);
    const env = childEnv("gh");
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
      expect(env).not.toContain(`${name}=`);
    }
    expect(env).toContain("GH_PROMPT_DISABLED=1");
  });

  test("a failed expiry save after the token is stored answers 500 and says to run the command again", async () => {
    answers = [GH_TOKEN];
    const statePath = join(dir, "state", "state.json");
    rmSync(statePath, { force: true });
    mkdirSync(statePath);

    expect(await cli(["accounts", "github"])).toBe(1);

    expect(puts).toHaveLength(1);
    expect(err).toContain("The token is stored, but t3modal couldn't save its expiry date. Run t3modal accounts github again.");
    expect(err).not.toContain(GH_TOKEN);
  });

  test("a controller failure leaves the saved expiry as it was", async () => {
    const store = new StateStore(join(dir, "state"));
    store.save({ machines: [], retiredPorts: [], githubTokenExpiresAt: 1_900_000_000_000 });
    answers = [GH_TOKEN];
    putError = new Error("controller down");

    expect(await cli(["accounts", "github"])).toBe(1);

    expect(store.load().githubTokenExpiresAt).toBe(1_900_000_000_000);
  });

  /** A stdin stand-in that says it is a terminal, for the real terminal prompt. */
  function fakeTty(): PassThrough & PromptInput {
    const stream = new PassThrough() as PassThrough & PromptInput;
    stream.isTTY = true;
    stream.setRawMode = () => stream;
    return stream;
  }

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(check()).toBe(true);
  }

  test("through the real terminal prompt, Enter then y runs gh, and y in the Enter's chunk is refused", async () => {
    const ghArgs = standIn("gh", `printf '%s\\n' '${GH_LOGIN_TOKEN}'`);
    githubUsers.set(GH_LOGIN_TOKEN, { id: 99, login: "laptop-user", name: "Laptop User" });

    let shown = "";
    const tty = fakeTty();
    const run = cli(["accounts", "github"], true, { prompt: createTerminalPrompt(tty, (t) => void (shown += t)) });
    await until(() => shown.includes("gh login: "));
    tty.write("\r");
    await until(() => shown.includes("[y/N] "));
    tty.write("y\n");
    expect(await run).toBe(0);
    expect(args(ghArgs)).toEqual(["auth", "token"]);
    expect(puts.at(-1)!.values.GH_TOKEN).toBe(GH_LOGIN_TOKEN);

    shown = "";
    err = "";
    const tty2 = fakeTty();
    const run2 = cli(["accounts", "github"], true, { prompt: createTerminalPrompt(tty2, (t) => void (shown += t)) });
    await until(() => shown.includes("gh login: "));
    tty2.write("\ry\n");
    expect(await run2).toBe(1);
    expect(err).toContain("The paste held a line break");
    expect(args(ghArgs)).toEqual(["auth", "token"]);
    expect(puts).toHaveLength(1);
  });
});
