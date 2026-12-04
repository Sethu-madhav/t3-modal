import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { resolveCliApiPort, startService, type RunningService } from "./service.ts";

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

    running = await startService({ env, log: () => {} });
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
