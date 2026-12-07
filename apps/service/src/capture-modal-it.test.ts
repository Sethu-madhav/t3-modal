/**
 * Real-Modal integration test for issue #29: the capture at a drain (decision 13). It creates a
 * machine with 1 thread, sleeps it with `t3modal sleep`, and checks the capture has its 7 parts, the
 * controller recorded the ack at its sequence, status says fresh and the drain took under 30 s.
 * Then it wakes the machine and sleeps it again with the capture turned off, as for an offline
 * laptop, and checks the ack is missing, status says stale and the old capture stays. Deleting the
 * machine removes its capture folder.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/capture-modal-it.test.ts --timeout 900000
 * Never prints a token, a code, a connect URL or captured text. Logs only facts and timings. Always
 * stops t3modal-controller-it and ends any remaining sandboxes on teardown.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ControllerMachine } from "@t3modal/shared";
import { runCli, type CliIo } from "./cli/index.ts";
import { ControllerCloud } from "./cloud/index.ts";
import { HttpDaemonClient } from "./daemon/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { readCapture } from "./proxy/capture-store.ts";
import { startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONTROLLER_DIR = join(REPO_ROOT, "modal/controller");
const T3_VERSION = process.env.T3MODAL_IT_T3_VERSION || "0.1.10";
const RUN_IT = process.env.T3MODAL_IT === "1";
const ORIGIN = "t3code://app";
/** A small public repo, as the project IT uses. */
const REPO = "octocat/Hello-World";

type DeployedItController = { url: string; appId: string };

function logIt(msg: string): void {
  console.log(`[capture-it] ${msg}`);
}

function since(start: number): string {
  return `${((Date.now() - start) / 1000).toFixed(1)} s`;
}

function makeIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (t) => {
        out += t;
      },
      stderr: (t) => {
        err += t;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

async function deployItController(adminToken: string): Promise<DeployedItController> {
  const script = `
import json, os, secrets, subprocess, sys
import modal

admin = sys.stdin.read().strip()
assert admin, "missing admin token on stdin"
modal.Secret.objects.delete("t3modal-admin-it", allow_missing=True)
modal.Secret.objects.create("t3modal-admin-it", {"ADMIN_TOKEN": admin})
modal.Secret.objects.delete("t3modal-hmac-it", allow_missing=True)
modal.Secret.objects.create("t3modal-hmac-it", {"HMAC_KEY": secrets.token_urlsafe(32)})

env = {**os.environ, "T3MODAL_NAME_SUFFIX": "-it"}
deploy = subprocess.run([sys.executable, "-m", "modal", "deploy", "app.py"], env=env, capture_output=True, text=True)
if deploy.returncode != 0:
    sys.stderr.write(deploy.stdout[-2000:] + deploy.stderr[-2000:])
    sys.exit(deploy.returncode)

url = modal.Function.from_name("t3modal-controller-it", "api").get_web_url().rstrip("/")
app_id = modal.App.lookup("t3modal-controller-it").app_id
print(json.dumps({"url": url, "appId": app_id}))
`;
  const proc = Bun.spawn(["uv", "run", "--locked", "python", "-c", script], {
    cwd: CONTROLLER_DIR,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(`${adminToken}\n`);
  await proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`deploying t3modal-controller-it failed (exit ${code}): ${stderr.slice(-1500)}`);
  }
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as DeployedItController;
}

async function sweepItController(appId: string): Promise<number> {
  const script = `
import json, sys, time
import modal

app_id = sys.argv[1]
app = modal.App.lookup("t3modal-controller-it")
app.stop()

def running():
    return [sb for sb in modal.Sandbox.list(app_id=app_id) if sb.poll() is None]

left = running()
for sb in left:
    sb.terminate()
deadline = time.monotonic() + 60
while (after := running()) and time.monotonic() < deadline:
    time.sleep(2)
print(json.dumps({"before": len(left), "after": len(after)}))
`;
  const proc = Bun.spawn(["uv", "run", "--locked", "python", "-c", script, appId], {
    cwd: CONTROLLER_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`sweeping t3modal-controller-it failed (exit ${code}): ${stderr.slice(-1500)}`);
  }
  const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { before: number; after: number };
  logIt(`teardown sweep: before=${parsed.before} after=${parsed.after}`);
  return parsed.after;
}

/**
 * Creates a thread without a turn through the proxy's RPC socket, as T3 Code's `thread.create`
 * does. Answers whether T3 took it. No Claude token is needed, since no turn starts.
 */
async function createThread(base: string, proxyToken: string, projectId: string): Promise<boolean> {
  const ticketRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { Origin: ORIGIN, Authorization: `Bearer ${proxyToken}` },
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const url = `ws://${base.slice("http://".length)}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(url, { headers: { Origin: ORIGIN } } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("close", () => reject(new Error("the RPC socket closed before it opened")), { once: true });
  });
  try {
    const exit = new Promise<{ _tag: string }>((resolve) => {
      ws.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as unknown;
        for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
          const m = message as { _tag?: string; requestId?: string; exit?: { _tag: string } };
          if (m._tag === "Exit" && m.requestId === "1") resolve(m.exit!);
        }
      });
    });
    ws.send(
      JSON.stringify({
        _tag: "Request",
        id: "1",
        tag: "orchestration.dispatchCommand",
        headers: [],
        payload: {
          type: "thread.create",
          commandId: randomUUID(),
          createdBy: "user",
          creationSource: "web",
          threadId: randomUUID(),
          projectId,
          title: "capture it",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
      }),
    );
    const result = await Promise.race([exit, Bun.sleep(30_000).then(() => ({ _tag: "Timeout" }))]);
    logIt(`thread.create answered ${result._tag}`);
    return result._tag === "Success";
  } finally {
    ws.close();
  }
}

/**
 * Sleeps the machine with `t3modal sleep` while watching the daemon every second, and answers how
 * long it stayed in draining. A sleep the daemon cancels for recent use is tried once more after 30 s.
 */
async function sleepAndTimeDrain(
  machineName: string,
  cliEnv: Record<string, string>,
  cloud: ControllerCloud,
  machineId: string,
  machineSecret: string,
): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    const before = await cloud.status(machineId);
    if (before.endpoints === null) throw new Error("the machine has no connect URLs before the sleep");
    const daemon = new HttpDaemonClient();
    const started = Date.now();
    let drainEndedAt: number | null = null;
    let watching = true;
    const watch = (async () => {
      while (watching && drainEndedAt === null) {
        try {
          const st = await daemon.status({ endpoint: before.endpoints!.daemon, machineSecret });
          if (st.phase === "quiescing" || st.phase === "stopping") drainEndedAt = Date.now();
        } catch {
          // The sandbox ending also ends the drain.
          drainEndedAt ??= Date.now();
        }
        await Bun.sleep(1_000);
      }
    })();
    const io = makeIo();
    const code = await runCli(["sleep", machineName], { env: cliEnv, io: io.io });
    watching = false;
    await watch;
    if (code === 0) {
      const drained = ((drainEndedAt ?? Date.now()) - started) / 1000;
      logIt(`sleep ${attempt} took ${since(started)}, ${drained.toFixed(1)} s of it draining`);
      return drained;
    }
    if (attempt === 2 || !io.stderr().includes("not done")) throw new Error(`sleep failed: ${io.stderr()}`);
    logIt("the daemon cancelled the sleep for recent use, so it is tried again in 30 s");
    await Bun.sleep(30_000);
  }
}

async function statusLine(machineName: string, cliEnv: Record<string, string>): Promise<string> {
  const io = makeIo();
  expect(await runCli(["status", machineName], { env: cliEnv, io: io.io })).toBe(0);
  return io.stdout().split("\n").find((line) => line.startsWith("Capture: ")) ?? "no capture line";
}

describe("real-Modal capture at a drain", () => {
  test.skipIf(!RUN_IT)(
    "a sleep saves a fresh, acked capture, and a sleep without the laptop leaves it stale",
    async () => {
      const stateDir = mkdtempSync(join(tmpdir(), "t3modal-it-state-"));
      const keychainService = `dev.t3modal.it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `capture-it-${randomBytes(3).toString("hex")}`;

      let deployed: DeployedItController | null = null;
      let runningService: RunningService | null = null;
      let createdId: string | null = null;
      let failure: unknown = null;

      try {
        const tDeploy = Date.now();
        logIt("deploying t3modal-controller-it");
        deployed = await deployItController(adminToken);
        logIt(`controller deployed in ${since(tDeploy)}`);

        await keychain.set(secretKeys.adminToken(), adminToken);
        runningService = await startService({
          env: {
            T3MODAL_STATE_DIR: stateDir,
            T3MODAL_CONTROLLER_URL: deployed.url,
            T3MODAL_API_PORT: "0",
            T3MODAL_KEYCHAIN_SERVICE: keychainService,
            T3MODAL_T3_VERSION: T3_VERSION,
          },
          // Only the service's capture and ack lines, which hold no captured text.
          log: (line) => {
            if (/capture|ack/i.test(line)) logIt(`service: ${line}`);
          },
          notify: () => {},
        });
        const runtime = runningService.runtime;
        const cliEnv: Record<string, string> = { T3MODAL_STATE_DIR: stateDir };
        const cloud = new ControllerCloud({ baseUrl: deployed.url, adminToken });

        // 1. Create a machine, pair with its proxy, add a project and make 1 thread.
        const tCreate = Date.now();
        const createIo = makeIo();
        const createCode = await runCli(["create", machineName, "--size", "small", "--t3-version", T3_VERSION, "--force"], {
          env: cliEnv,
          io: createIo.io,
          clipboard: async () => {},
        });
        logIt(`create exited ${createCode} in ${since(tCreate)}`);
        if (createCode !== 0) throw new Error(`create failed: ${createIo.stderr()}`);
        const record = new StateStore(stateDir).load().machines[0]!;
        createdId = record.id;
        const machineSecret = await keychain.get(secretKeys.machineSecret(record.id));
        if (machineSecret === null) throw new Error("the machine secret is missing from the Keychain");
        const base = `http://127.0.0.1:${record.port}`;
        const copied: string[] = [];
        expect(await runCli(["pair", machineName], { env: cliEnv, io: makeIo().io, clipboard: async (t) => void copied.push(t) })).toBe(0);
        const code = /#token=([A-Za-z0-9_-]{43})/.exec(copied[0] ?? "")?.[1];
        if (code === undefined) throw new Error("pair copied no pairing link");
        const exchange = await fetch(`${base}/oauth/token`, {
          method: "POST",
          headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: code,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
          }),
        });
        expect(exchange.status).toBe(200);
        const proxyToken = ((await exchange.json()) as { access_token: string }).access_token;

        const tProject = Date.now();
        const addIo = makeIo();
        const addCode = await runCli(["project", "add", machineName, REPO], { env: cliEnv, io: addIo.io });
        logIt(`project add exited ${addCode} in ${since(tProject)}`);
        if (addCode !== 0) throw new Error(`project add failed: ${addIo.stderr()}`);
        const shellRes = await fetch(`${base}/api/orchestration/shell`, {
          headers: { Origin: ORIGIN, Authorization: `Bearer ${proxyToken}`, "x-t3-orchestration-protocol": "2" },
        });
        expect(shellRes.status).toBe(200);
        const shell = (await shellRes.json()) as { projects: Array<{ id: string }> };
        expect(shell.projects.length).toBeGreaterThanOrEqual(1);
        const madeThread = await createThread(base, proxyToken, shell.projects[0]!.id);
        // Creating a thread is a person's use, so the daemon's idle tick must see it before the sleep.
        await Bun.sleep(20_000);

        // 2. Sleep with the capture on.
        const drained = await sleepAndTimeDrain(machineName, cliEnv, cloud, record.id, machineSecret);
        const capture = readCapture(stateDir, record.id);
        if (capture === null) throw new Error("no capture after the sleep");
        const parts = capture.parts;
        const present = [parts.descriptor, parts.config, parts.shell, parts.lifecycle, parts.authAccess, parts.terminalMetadata].filter((p) => p != null);
        logIt(`capture: sequence ${capture.sequence}, ${present.length + 1} parts, ${capture.threads.length} threads, ${parts.lifecycle.length} lifecycle events`);
        expect(present).toHaveLength(6);
        expect(parts.config.type).toBe("snapshot");
        expect(JSON.stringify(parts.config).includes('"directEndpoints"')).toBe(false);
        expect(parts.lifecycle.at(-1)!.type).toBe("ready");
        if (madeThread) {
          expect(capture.threads.length).toBeGreaterThanOrEqual(1);
          expect(capture.threads[0]!.items.at(-1)).toMatchObject({ kind: "synchronized" });
        } else {
          logIt("T3 refused thread.create, so the thread list is only checked to be present");
          expect(Array.isArray(parts.shell.threads)).toBe(true);
        }
        const slept: ControllerMachine = await cloud.status(record.id);
        logIt(`controller: power ${slept.power}, lastSleep ${JSON.stringify(slept.lastSleep)}, lastSleepOpId set ${Boolean(slept.lastSleepOpId)}`);
        expect(slept.lastSleep).toEqual({ sequence: capture.sequence, acked: true });
        expect(await statusLine(machineName, cliEnv)).toBe("Capture: fresh");
        expect(drained).toBeLessThan(30);

        // 3. Wake, and sleep again with the capture off, standing in for an offline laptop.
        const tWake = Date.now();
        const wakeIo = makeIo();
        const wakeCode = await runCli(["wake", machineName, "--force"], { env: cliEnv, io: wakeIo.io });
        logIt(`wake exited ${wakeCode} in ${since(tWake)}`);
        if (wakeCode !== 0) throw new Error(`wake failed: ${wakeIo.stderr()}`);
        runtime.setCaptureEnabledForTest(false);
        const drainedOffline = await sleepAndTimeDrain(machineName, cliEnv, cloud, record.id, machineSecret);
        const offline = await cloud.status(record.id);
        logIt(`offline sleep: drained ${drainedOffline.toFixed(1)} s, lastSleep ${JSON.stringify(offline.lastSleep)}`);
        expect(offline.lastSleep?.acked).toBe(false);
        expect(offline.lastSleep!.sequence).toBeGreaterThan(capture.sequence);
        expect(await statusLine(machineName, cliEnv)).toBe("Capture: stale");
        expect(readCapture(stateDir, record.id)?.sequence).toBe(capture.sequence);

        // 4. Delete the machine, which removes its capture.
        const tDel = Date.now();
        const delIo = makeIo();
        const delCode = await runCli(["delete", machineName], { env: cliEnv, io: delIo.io });
        logIt(`delete exited ${delCode} in ${since(tDel)}`);
        if (delCode !== 0) throw new Error(`delete failed: ${delIo.stderr()}`);
        createdId = null;
        expect(existsSync(join(stateDir, "captures", record.id))).toBe(false);
      } catch (err) {
        failure = err;
      }

      runningService?.stop();
      await keychain.delete(secretKeys.adminToken()).catch(() => {});
      const record = new StateStore(stateDir).load().machines[0];
      for (const id of [createdId, record?.id]) {
        if (id === null || id === undefined) continue;
        for (const key of [secretKeys.machineSecret(id), secretKeys.upstreamToken(id), secretKeys.proxyTokens(id)]) {
          await keychain.delete(key).catch(() => {});
        }
      }
      rmSync(stateDir, { recursive: true, force: true });
      let sweep = "not run, since the deploy failed";
      let remaining = 0;
      if (deployed !== null) {
        try {
          remaining = await sweepItController(deployed.appId);
          sweep = `${remaining} sandboxes left`;
        } catch (err) {
          remaining = -1;
          sweep = `failed with ${err instanceof Error ? err.name : typeof err}`;
        }
      }
      // The test's own failure comes first, with the sweep's result attached, so neither hides the other.
      if (failure !== null) {
        if (failure instanceof Error) failure.message += `\nteardown sweep: ${sweep}`;
        throw failure;
      }
      expect(sweep).toBe(deployed === null ? "not run, since the deploy failed" : "0 sandboxes left");
      expect(remaining).toBe(0);
    },
    900_000,
  );
});
