import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { resolveCliApiPort, startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";
import { GitHubClient } from "./github/index.ts";

/** A running machine whose last wake fell back to the previous image. */
const FALLBACK_MACHINE = {
  id: "m-1",
  name: "dev",
  size: "default",
  power: "running",
  sandboxId: "sb-1",
  endpoints: null,
  images: [],
  failedImages: [],
  restoredFromPrevious: true,
  stoppedAt: 0,
  error: null,
  lastHeartbeatAt: 0,
  nextDueAt: null,
  keepAwakeUntil: 0,
  memoryFallbacks: 0,
  rolloverAt: null,
};

describe("service startup, shutdown and single compiled binary", () => {
  let dir: string;
  let running: RunningService | null = null;
  let fakeController: ReturnType<typeof Bun.serve> | null = null;
  let keychainService: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-svc-"));
    keychainService = `dev.t3modal.svc.test.${process.pid}.${randomBytes(4).toString("hex")}`;
  });

  afterEach(async () => {
    running?.stop();
    running = null;
    fakeController?.stop(true);
    fakeController = null;
    await new BunKeychain(keychainService).delete(secretKeys.adminToken());
    rmSync(dir, { recursive: true, force: true });
  });

  test("startService loads admin token from Keychain, binds 127.0.0.1, writes api-port, and cleans up on stop", async () => {
    fakeController = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ machines: [] });
      },
    });
    const controllerUrl = `http://127.0.0.1:${fakeController.port}`;
    await new BunKeychain(keychainService).set(secretKeys.adminToken(), "svc-admin-tok");

    const env = {
      T3MODAL_STATE_DIR: dir,
      T3MODAL_CONTROLLER_URL: controllerUrl,
      T3MODAL_API_PORT: "0",
      T3MODAL_KEYCHAIN_SERVICE: keychainService,
    };

    running = await startService({ env, log: () => {}, notify: () => {} });
    expect(running.port).toBeGreaterThan(0);
    expect(existsSync(join(dir, "api-port"))).toBe(true);
    expect(resolveCliApiPort(dir, {})).toBe(running.port);

    // Health responds with the generated api-token.
    const apiToken = readFileSync(join(dir, "api-token"), "utf8").trim();
    const res = await fetch(`http://127.0.0.1:${running.port}/health`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(res.status).toBe(200);

    running.stop();
    running = null;
    expect(existsSync(join(dir, "api-port"))).toBe(false);
  });

  test("the started service stores a Claude Code token with the controller's PUT /credentials/claude", async () => {
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    fakeController = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/credentials/")) {
          seen.push({ method: req.method, path, body: await req.json() });
          return Response.json({});
        }
        return Response.json({ machines: [] });
      },
    });
    await new BunKeychain(keychainService).set(secretKeys.adminToken(), "svc-admin-tok");
    running = await startService({
      env: {
        T3MODAL_STATE_DIR: dir,
        T3MODAL_CONTROLLER_URL: `http://127.0.0.1:${fakeController.port}`,
        T3MODAL_API_PORT: "0",
        T3MODAL_KEYCHAIN_SERVICE: keychainService,
      },
      log: () => {},
      notify: () => {},
    });
    const apiToken = readFileSync(join(dir, "api-token"), "utf8").trim();

    const res = await fetch(`http://127.0.0.1:${running.port}/accounts/claude`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token: "sk-ant-oat01-service-wiring-0123456789abcdef" }),
    });

    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { method: "PUT", path: "/credentials/claude", body: { values: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-service-wiring-0123456789abcdef" } } },
    ]);
  });

  type FakeControllerOptions = {
    machines?: unknown[];
    budget?: unknown;
    /** The GET /budget answer waits for this, so a test can answer after stop(). */
    budgetGate?: Promise<void>;
    budgetStatus?: number;
    notify?: (title: string, body: string) => void;
    timers?: { setInterval: (fn: () => void, ms: number) => unknown; clearInterval: (handle: unknown) => void };
  };

  async function startWithFakeController(env: Record<string, string> = {}, logLines: string[] = [], fake: FakeControllerOptions = {}) {
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    let budgetReads = 0;
    fakeController = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/credentials/")) {
          seen.push({ method: req.method, path, body: await req.json() });
          return Response.json({});
        }
        if (path === "/budget") {
          budgetReads += 1;
          await fake.budgetGate;
          return Response.json(fake.budget ?? { monthlyUsd: 20, spentUsd: 0, blockedAt: null }, { status: fake.budgetStatus ?? 200 });
        }
        return Response.json({ machines: fake.machines ?? [] });
      },
    });
    await new BunKeychain(keychainService).set(secretKeys.adminToken(), "svc-admin-tok");
    running = await startService({
      env: {
        T3MODAL_STATE_DIR: dir,
        T3MODAL_CONTROLLER_URL: `http://127.0.0.1:${fakeController.port}`,
        T3MODAL_API_PORT: "0",
        T3MODAL_KEYCHAIN_SERVICE: keychainService,
        ...env,
      },
      log: (line) => logLines.push(line),
      notify: fake.notify ?? (() => {}),
      ...(fake.timers ? { timers: fake.timers } : {}),
    });
    return { seen, budgetReads: () => budgetReads, apiToken: readFileSync(join(dir, "api-token"), "utf8").trim() };
  }

  /** A port nothing listens on right now. */
  function freePort(): number {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    return port;
  }

  function saveMachine(id: string, name: string, port: number): void {
    new StateStore(dir).upsertMachine({ id, name, size: "default", t3Version: "0.1.10", port, images: [], createdAt: 0 });
  }

  test("the service starts a proxy on each machine's port at startup, and stop closes them", async () => {
    const ports = [freePort(), freePort()];
    saveMachine("m-a", "alpha", ports[0]!);
    saveMachine("m-b", "beta", ports[1]!);

    await startWithFakeController();

    // Neither machine has a capture, so T3 Code's first call starts a refresh wake (decision 9 on #30).
    for (const [i, name] of ["alpha", "beta"].entries()) {
      const res = await fetch(`http://127.0.0.1:${ports[i]}/.well-known/t3/environment`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "machine_starting", message: `${name} is waking. Try again in a moment.` });
    }
    running!.stop();
    running = null;
    await expect(fetch(`http://127.0.0.1:${ports[0]}/.well-known/t3/environment`)).rejects.toThrow();
  });

  test("a machine whose port is in use is logged, and the other machines' proxies still run", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("someone else") });
    const free = freePort();
    saveMachine("m-a", "alpha", taken.port!);
    saveMachine("m-b", "beta", free);
    const logs: string[] = [];

    try {
      await startWithFakeController({}, logs);

      expect(logs).toContain(`port ${taken.port} for alpha is in use, so T3 Code can't reach alpha`);
      expect((await fetch(`http://127.0.0.1:${free}/.well-known/t3/environment`)).status).toBe(503);
    } finally {
      taken.stop(true);
    }
  });

  test("POST /machines/:name/pair on the started service answers a link to the machine's proxy port", async () => {
    const port = freePort();
    saveMachine("m-a", "alpha", port);
    const { apiToken } = await startWithFakeController();

    const res = await fetch(`http://127.0.0.1:${running!.port}/machines/alpha/pair`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}` },
    });

    expect(res.status).toBe(200);
    const link = (await res.json()) as { url: string };
    expect(link.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/pair#token=[A-Za-z0-9_-]{43}$`));
  });

  test("the service's GitHub expiry check notifies instead of logging", async () => {
    new StateStore(dir).save({ machines: [], retiredPorts: [], githubTokenExpiresAt: Date.now() + 2 * 24 * 3600_000 });
    const logLines: string[] = [];
    const shown: string[] = [];

    await startWithFakeController({}, logLines, { notify: (title) => shown.push(title) });

    expect(shown).toEqual(["GitHub token expires soon"]);
    expect(logLines.filter((l) => l.includes("GitHub token"))).toEqual([]);
  });

  test("a controller poll that shows a fallback wake makes a notification", async () => {
    const shown: string[] = [];
    const fallback = FALLBACK_MACHINE;

    await startWithFakeController({}, [], { machines: [fallback], notify: (title) => shown.push(title) });
    await running!.runtime.pollControllerOnce();

    expect(shown).toEqual(["Machine woke from an older image"]);
    expect(JSON.parse(readFileSync(join(dir, "notices.json"), "utf8")).machines["m-1"].restoredSandboxId).toBe("sb-1");
  });

  test("a notifier that throws doesn't break the controller poll", async () => {
    new StateStore(dir).save({
      machines: [{ id: "m-1", name: "dev", size: "default", t3Version: "0.1.10", port: 41001, images: [], createdAt: 0 }],
      retiredPorts: [],
    });
    const logLines: string[] = [];
    await startWithFakeController({}, logLines, {
      machines: [{ ...FALLBACK_MACHINE }],
      notify: () => {
        throw new Error("sk-ant-oat01-should-not-be-logged");
      },
    });

    const views = await running!.runtime.pollControllerOnce();

    expect(views.map((v) => [v.id, v.power])).toEqual([["m-1", "running"]]);
    expect(logLines).toContain("checking the machines for notices failed");
    expect(logLines.filter((l) => l.startsWith("initial controller sync failed"))).toEqual([]);
    expect(logLines.join("\n")).not.toContain("sk-ant");
  });

  test("a budget answer that arrives after stop shows no notice", async () => {
    const shown: string[] = [];
    let answer!: () => void;
    const { budgetReads } = await startWithFakeController({}, [], {
      budget: { monthlyUsd: 20, spentUsd: 20, blockedAt: Date.now() },
      budgetGate: new Promise((resolve) => (answer = resolve)),
      notify: (title) => shown.push(title),
    });
    for (let i = 0; i < 100 && budgetReads() === 0; i++) {
      await Bun.sleep(5);
    }

    running!.stop();
    running = null;
    answer();
    await Bun.sleep(50);

    expect(shown).toEqual([]);
  });

  test("a failed budget check logs a fixed line", async () => {
    const logLines: string[] = [];
    await startWithFakeController({}, logLines, {
      budget: { error: "internal", message: "token sk-ant-oat01-leak at https://x.modal.run/?_modal_connect_token=abc" },
      budgetStatus: 500,
    });
    for (let i = 0; i < 100 && !logLines.some((l) => l.startsWith("budget check")); i++) {
      await Bun.sleep(5);
    }

    expect(logLines.filter((l) => l.startsWith("budget check"))).toEqual(["budget check failed, so budget notices wait for the next check"]);
    expect(logLines.join("\n")).not.toContain("sk-ant");
  });

  test("the service polls the budget at start and every 15 minutes, and notifies at 80%", async () => {
    const shown: string[] = [];
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    let cleared = 0;
    const timers = {
      setInterval: (fn: () => void, ms: number) => intervals.push({ fn, ms }),
      clearInterval: () => {
        cleared += 1;
      },
    };

    const { budgetReads } = await startWithFakeController({}, [], {
      budget: { monthlyUsd: 20, spentUsd: 17, blockedAt: null },
      notify: (title) => shown.push(title),
      timers,
    });
    for (let i = 0; i < 100 && shown.length === 0; i++) {
      await Bun.sleep(5);
    }

    expect(shown).toEqual(["Budget 80% spent"]);
    expect(budgetReads()).toBe(1);
    expect(intervals.map((t) => t.ms).sort((a, b) => a - b)).toEqual([15 * 60_000, 24 * 3600_000]);
    const budgetTimer = intervals.find((t) => t.ms === 15 * 60_000);
    expect(budgetTimer).toBeDefined();
    budgetTimer!.fn();
    for (let i = 0; i < 100 && budgetReads() < 2; i++) {
      await Bun.sleep(5);
    }
    expect(budgetReads()).toBe(2);
    running!.stop();
    running = null;
    expect(cleared).toBe(intervals.length);
  });

  test("no environment variable moves the GitHub API away from api.github.com", async () => {
    const token = "github_pat_service_api_url_test_0123456789";
    const realFetch = globalThis.fetch;
    const githubUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("http://127.0.0.1:")) {
        return realFetch(input, init);
      }
      githubUrls.push(url);
      return Response.json({ id: 1, login: "u", name: "U" });
    }) as typeof globalThis.fetch;
    try {
      const { seen, apiToken } = await startWithFakeController({
        GITHUB_API_URL: "http://127.0.0.1:9/evil",
        GH_HOST: "evil.example",
        GITHUB_API: "http://127.0.0.1:9/evil",
        T3MODAL_GITHUB_API_URL: "http://127.0.0.1:9/evil",
        T3MODAL_GITHUB_URL: "http://127.0.0.1:9/evil",
      });
      const res = await fetch(`http://127.0.0.1:${running!.port}/accounts/github`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });

      expect(res.status).toBe(200);
      expect(githubUrls).toEqual(["https://api.github.com/user"]);
      expect(seen.map((r) => r.path)).toEqual(["/credentials/github"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("the GitHub API URL ignores the process environment when the module loads", async () => {
    const evil = "http://127.0.0.1:9/evil";
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const m = await import(${JSON.stringify(join(import.meta.dir, "github/index.ts"))});
         const urls = [];
         await new m.GitHubClient({ fetch: async (u) => { urls.push(u); return Response.json({ id: 1, login: "u" }); } }).profile("t");
         console.log(JSON.stringify({ constant: m.GITHUB_API_URL, urls }));`,
      ],
      {
        env: { ...process.env, GITHUB_API_URL: evil, GH_HOST: "evil.example", GITHUB_API: evil, T3MODAL_GITHUB_API_URL: evil },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({ constant: "https://api.github.com", urls: ["https://api.github.com/user"] });
  });

  test("a GitHubClient passed to startService answers GitHub's GET /user", async () => {
    const token = "github_pat_service_injected_client_0123456789";
    const fakeGithub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ id: 5, login: "injected", name: "Injected" }),
    });
    try {
      const seen: unknown[] = [];
      fakeController = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          if (new URL(req.url).pathname.startsWith("/credentials/")) {
            seen.push(await req.json());
            return Response.json({});
          }
          return Response.json({ machines: [] });
        },
      });
      await new BunKeychain(keychainService).set(secretKeys.adminToken(), "svc-admin-tok");
      running = await startService({
        env: {
          T3MODAL_STATE_DIR: dir,
          T3MODAL_CONTROLLER_URL: `http://127.0.0.1:${fakeController.port}`,
          T3MODAL_API_PORT: "0",
          T3MODAL_KEYCHAIN_SERVICE: keychainService,
        },
        github: new GitHubClient({ apiBaseUrl: `http://127.0.0.1:${fakeGithub.port}` }),
        log: () => {},
        notify: () => {},
      });
      const apiToken = readFileSync(join(dir, "api-token"), "utf8").trim();
      const res = await fetch(`http://127.0.0.1:${running.port}/accounts/github`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(res.status).toBe(200);
      expect(seen).toEqual([
        { values: { GH_TOKEN: token, GIT_USER_NAME: "Injected", GIT_USER_EMAIL: "5+injected@users.noreply.github.com" } },
      ]);
    } finally {
      fakeGithub.stop(true);
    }
  });

  test("startService throws clear errors when controllerUrl or admin token is missing", async () => {
    await expect(
      startService({
        env: { T3MODAL_STATE_DIR: dir, T3MODAL_API_PORT: "0", T3MODAL_KEYCHAIN_SERVICE: keychainService },
        log: () => {},
      }),
    ).rejects.toThrow(/controllerUrl/i);

    await expect(
      startService({
        env: {
          T3MODAL_STATE_DIR: dir,
          T3MODAL_CONTROLLER_URL: "http://127.0.0.1:9999",
          T3MODAL_API_PORT: "0",
          T3MODAL_KEYCHAIN_SERVICE: keychainService,
        },
        log: () => {},
      }),
    ).rejects.toThrow(/admin token/i);
  });

  test(
    "compiled t3modal binary runs CLI commands and service subcommand against an isolated state directory",
    async () => {
      const binPath = join(dir, "t3modal");
      const entryPath = join(import.meta.dir, "main.ts");
      const build = Bun.spawnSync(["bun", "build", entryPath, "--compile", "--outfile", binPath], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.exitCode).toBe(0);

      // Help subcommand works in the compiled binary.
      const help = Bun.spawnSync([binPath, "--help"], { stdout: "pipe", stderr: "pipe" });
      expect(help.exitCode).toBe(0);
      expect(help.stdout.toString()).toContain("t3modal create");

      // Compiled binary's service subcommand runs and checks its isolated Keychain cleanly.
      const missingKey = Bun.spawnSync([binPath, "service"], {
        env: {
          ...process.env,
          T3MODAL_STATE_DIR: dir,
          T3MODAL_CONTROLLER_URL: "http://127.0.0.1:1",
          T3MODAL_API_PORT: "0",
          T3MODAL_KEYCHAIN_SERVICE: `${keychainService}.empty`,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(missingKey.exitCode).toBe(1);
      expect(missingKey.stderr.toString()).toContain("admin token not found in Keychain");

      // Run main.ts service (same bun binary that wrote the Keychain item) and talk to it via the compiled binary.
      fakeController = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return Response.json({ machines: [] });
        },
      });
      await new BunKeychain(keychainService).set(secretKeys.adminToken(), "bin-admin-tok");
      const svcEnv = {
        ...process.env,
        T3MODAL_STATE_DIR: dir,
        T3MODAL_CONTROLLER_URL: `http://127.0.0.1:${fakeController.port}`,
        T3MODAL_API_PORT: "0",
        T3MODAL_KEYCHAIN_SERVICE: keychainService,
        T3MODAL_NOTICES: "log", // a test must never show a macOS notification
      };
      const proc = Bun.spawn(["bun", entryPath, "service"], { env: svcEnv, stdout: "pipe", stderr: "pipe" });
      try {
        const deadline = Date.now() + 5_000;
        while (!existsSync(join(dir, "api-port")) && Date.now() < deadline) {
          await Bun.sleep(25);
        }
        expect(existsSync(join(dir, "api-port"))).toBe(true);

        const listProc = Bun.spawn([binPath, "list"], {
          env: { ...process.env, T3MODAL_STATE_DIR: dir },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [listOut, listCode] = await Promise.all([new Response(listProc.stdout).text(), listProc.exited]);
        expect(listCode).toBe(0);
        expect(listOut).toContain("No machines.");
      } finally {
        proc.kill("SIGTERM");
        const code = await proc.exited;
        expect(code).toBe(0);
        expect(existsSync(join(dir, "api-port"))).toBe(false);
      }
    },
    20_000,
  );
});
