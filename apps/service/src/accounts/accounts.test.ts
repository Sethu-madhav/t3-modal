import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalApi, type LocalApiServer } from "../api/index.ts";
import { ValidationError, type Cloud } from "../cloud/index.ts";
import type { DaemonClient } from "../daemon/index.ts";
import type { SecretStore } from "../keychain/index.ts";
import { MachineRuntime } from "../machines/index.ts";
import { runCli, type CliIo, type CliPrompt } from "../cli/index.ts";
import { ensureApiToken, StateStore } from "../state/index.ts";
import { Accounts } from "./index.ts";

const CLAUDE_TOKEN = "sk-ant-oat01-accounts-test-token-0123456789";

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
    const accounts = new Accounts({ cloud, log });
    server = startLocalApi({ runtime, accounts, apiToken: ensureApiToken(join(dir, "state")), port: 0 });
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Puts a stand-in program on PATH that records its arguments, one per line, and runs body. */
  function standIn(name: string, body = "exit 0"): string {
    const argsFile = join(dir, `${name}.args`);
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${argsFile}'; done\n${body}\n`);
    chmodSync(path, 0o755);
    return argsFile;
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

  async function cli(argv: string[], stdinIsTTY = true): Promise<number> {
    return runCli(argv, {
      stdinIsTTY,
      env: {
        PATH: bin,
        HOME: home,
        GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
        T3MODAL_STATE_DIR: join(dir, "state"),
        T3MODAL_API_PORT: String(server!.port),
      },
      io,
      prompt,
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
    const bodies = [{}, { token: 42 }, { token: "   " }, { token: ["sk-ant-oat01-in-an-array"] }];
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

  test("no Claude Code token reaches an argument list, the CLI's output or the service log on any path", async () => {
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
    const seen = [args(claudeArgs).join("\n"), out, err, logLines.join("\n")].join("\n");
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
});
