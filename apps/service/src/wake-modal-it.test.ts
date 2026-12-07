/**
 * Real-Modal integration test for issue #30, part B: the proxy wakes a sleeping machine (decision 13).
 * It covers 3 paths with a fake T3 Code client on the proxy's port:
 * 1. A send to a sleeping machine with a fresh capture wakes it, T3 accepts the message within 50 s,
 *    and the socket closes with 1012.
 * 2. A stale capture. The test drains the daemon itself and stops the service at once, so no laptop
 *    acks the drain. A new service then serves the stale capture, starts a refresh wake, switches
 *    T3 Code to the live machine, sleeps the machine about 30 s later and saves a fresh capture.
 * 3. A budget of $0 refuses the wake a send starts, and the send answers the refusal.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/wake-modal-it.test.ts --timeout 1200000
 * No Claude token is needed. The turn the send starts fails without one, and the test checks only
 * that T3 accepted the message. Never prints a token, a code, a connect URL or captured text. Each
 * step has a limit, and `afterAll` puts the budget back, stops t3modal-controller-it and ends any
 * remaining sandboxes, even after a timeout.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { ControllerCloud } from "./cloud/index.ts";
import { DaemonBusyError, HttpDaemonClient } from "./daemon/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { readCapture } from "./proxy/capture-store.ts";
import { openT3CodeSocket, type T3CodeSocket } from "./proxy/fake-t3-code.ts";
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

function withoutUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/g, "[URL]");
}

/** Fails a step that takes longer than `ms`, so the steps' limits sum to less than the test's. */
async function step<T>(label: string, ms: number, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} took more than ${ms / 1000} s`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function logIt(msg: string): void {
  console.log(`[wake-it] ${msg}`);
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
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    // Modal's deploy output names the controller's URL, which stays out of the error.
    throw new Error(`deploying t3modal-controller-it failed (exit ${code}): ${withoutUrls(stderr.slice(-1500))}`);
  }
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as DeployedItController;
}

async function sweepItController(appId: string): Promise<number> {
  const script = `
import json, sys, time
import modal

try:
    app = modal.App.lookup("t3modal-controller-it")
except modal.exception.NotFoundError:
    print(json.dumps({"before": 0, "after": 0}))
    sys.exit(0)
# A deploy that timed out never told the test its app id, so it comes from the name.
app_id = sys.argv[1] or app.app_id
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
  const proc = Bun.spawn(["uv", "run", "--locked", "python", "-c", script, appId], { cwd: CONTROLLER_DIR, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw new Error(`sweeping t3modal-controller-it failed (exit ${code}): ${withoutUrls(stderr.slice(-1500))}`);
  }
  const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { before: number; after: number };
  logIt(`teardown sweep: before=${parsed.before} after=${parsed.after}`);
  return parsed.after;
}

/** Sends one command on an RPC socket of its own and answers the Exit's tag. */
async function dispatch(base: string, proxyToken: string, payload: Record<string, unknown>): Promise<string> {
  const socket = await openClient(base, proxyToken);
  try {
    const id = socket.request("orchestration.dispatchCommand", payload);
    return (await waitFor(() => socket.exit(id), 30_000))._tag;
  } finally {
    socket.close();
  }
}

/** A fake T3 Code socket on the proxy, with a ticket from the proxy. */
async function openClient(base: string, proxyToken: string): Promise<T3CodeSocket> {
  const res = await fetch(`${base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers: { Origin: ORIGIN, Authorization: `Bearer ${proxyToken}` } });
  if (res.status !== 200) throw new Error(`the proxy answered the ticket request with ${res.status}`);
  const { ticket } = (await res.json()) as { ticket: string };
  const socket = openT3CodeSocket(Number(new URL(base).port), ticket);
  if (!(await socket.opened)) throw new Error("the proxy's socket didn't open");
  return socket;
}

/** Polls until `read` answers something, every 250 ms, for up to `ms`. */
async function waitFor<T>(read: () => T | undefined | null, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    if (Date.now() > deadline) throw new Error(`nothing came within ${ms / 1000} s`);
    await Bun.sleep(250);
  }
}

/** A send as T3 Code makes it, to the thread the test made. */
function sendPayload(threadId: string): Record<string, unknown> {
  return {
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: randomUUID(),
    threadId,
    messageId: randomUUID(),
    text: "wake it",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  };
}

/** What the teardown needs, at module scope so `afterAll` runs it even after the test times out. */
const run = {
  stateDir: null as string | null,
  keychain: null as BunKeychain | null,
  deployStarted: false,
  appId: "",
  service: null as RunningService | null,
  machineId: null as string | null,
  cloud: null as ControllerCloud | null,
  /** The budget to put back, once the test changed it. */
  budgetBefore: null as number | null,
};

/** Each step's limit, in ms. They sum to 1,160 s, under the test's 1,200 s. */
const LIMITS = {
  deploy: 120_000,
  create: 150_000,
  pair: 30_000,
  project: 60_000,
  thread: 45_000,
  quiet: 20_000,
  sleep: 140_000,
  send: 90_000,
  offlineSleep: 150_000,
  refreshWake: 120_000,
  refreshSleep: 180_000,
  refused: 45_000,
  delete: 45_000,
  check: 10_000,
};

afterAll(async () => {
  if (!RUN_IT) return;
  run.service?.stop();
  // A budget left changed would block or unblock the shared IT app's other tests, so it fails the
  // run, after the sweep below ends the sandboxes.
  let budgetRestoreFailed = false;
  if (run.cloud !== null && run.budgetBefore !== null) {
    await run.cloud.setBudget(run.budgetBefore).catch(() => {
      budgetRestoreFailed = true;
      logIt("putting the budget back failed");
    });
  }
  const keychain = run.keychain;
  if (keychain !== null) {
    await keychain.delete(secretKeys.adminToken()).catch(() => {});
    const id = run.machineId;
    if (id !== null) {
      for (const key of [secretKeys.machineSecret(id), secretKeys.upstreamToken(id), secretKeys.proxyTokens(id)]) {
        await keychain.delete(key).catch(() => {});
      }
    }
  }
  if (run.stateDir !== null) rmSync(run.stateDir, { recursive: true, force: true });
  if (run.deployStarted) expect(await sweepItController(run.appId)).toBe(0);
  if (budgetRestoreFailed) throw new Error("putting the IT app's budget back failed. Set it by hand with PUT /budget");
}, 180_000);

describe("real-Modal wake from T3 Code", () => {
  test.skipIf(!RUN_IT)(
    "a send wakes the machine, a stale capture refreshes itself, and a refused wake answers its error",
    async () => {
      const stateDir = mkdtempSync(join(tmpdir(), "t3modal-it-state-"));
      run.stateDir = stateDir;
      const keychainService = `dev.t3modal.it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      run.keychain = keychain;
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `wake-it-${randomBytes(3).toString("hex")}`;
      const serviceLogs: string[] = [];
      const serviceEnv = {
        T3MODAL_STATE_DIR: stateDir,
        T3MODAL_CONTROLLER_URL: "",
        T3MODAL_API_PORT: "0",
        T3MODAL_KEYCHAIN_SERVICE: keychainService,
        T3MODAL_T3_VERSION: T3_VERSION,
      };
      const start = async (): Promise<RunningService> =>
        startService({
          env: serviceEnv,
          // The proxy's wake lines and the capture lines name only the machine, the method and sizes.
          log: (line) => {
            if (!/wak|refresh|capture|ack|fail|couldn't|refused/i.test(line)) return;
            serviceLogs.push(line);
            logIt(`service: ${line}`);
          },
          notify: () => {},
        });

      const tDeploy = Date.now();
      logIt("deploying t3modal-controller-it");
      run.deployStarted = true;
      const deployed = await step("the deploy", LIMITS.deploy, () => deployItController(adminToken));
      run.appId = deployed.appId;
      serviceEnv.T3MODAL_CONTROLLER_URL = deployed.url;
      logIt(`controller deployed in ${since(tDeploy)}`);
      await keychain.set(secretKeys.adminToken(), adminToken);
      run.service = await start();
      const cliEnv: Record<string, string> = { T3MODAL_STATE_DIR: stateDir };
      const cloud = new ControllerCloud({ baseUrl: deployed.url, adminToken });
      run.cloud = cloud;
      // The proxy never forces a wake, and the shared IT app may be over its budget. So the test
      // raises the budget $20 above this month's spend, and puts it back at the end and in afterAll.
      const budget = await step("reading the budget", LIMITS.check, () => cloud.budget());
      run.budgetBefore = budget.monthlyUsd;
      await cloud.setBudget(Math.ceil(budget.spentUsd) + 20);

      // 1. Create a machine, pair with its proxy, add a project and make 1 thread.
      const tCreate = Date.now();
      const createIo = makeIo();
      const createCode = await step("create", LIMITS.create, () =>
        runCli(["create", machineName, "--size", "small", "--t3-version", T3_VERSION, "--force"], { env: cliEnv, io: createIo.io, clipboard: async () => {} }),
      );
      logIt(`create exited ${createCode} in ${since(tCreate)}`);
      const record = new StateStore(stateDir).load().machines[0];
      run.machineId = record?.id ?? null;
      if (createCode !== 0 || record === undefined) throw new Error(`create failed: ${createIo.stderr()}`);
      const machineSecret = await keychain.get(secretKeys.machineSecret(record.id));
      if (machineSecret === null) throw new Error("the machine secret is missing from the Keychain");
      const base = `http://127.0.0.1:${record.port}`;
      const proxyToken = await step("pairing", LIMITS.pair, async () => {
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
        return ((await exchange.json()) as { access_token: string }).access_token;
      });
      const addIo = makeIo();
      const addCode = await step("project add", LIMITS.project, () => runCli(["project", "add", machineName, REPO], { env: cliEnv, io: addIo.io }));
      if (addCode !== 0) throw new Error(`project add failed: ${addIo.stderr()}`);
      const threadId = randomUUID();
      const created = await step("making a thread", LIMITS.thread, async () => {
        const shellRes = await fetch(`${base}/api/orchestration/shell`, {
          headers: { Origin: ORIGIN, Authorization: `Bearer ${proxyToken}`, "x-t3-orchestration-protocol": "2" },
        });
        const shell = (await shellRes.json()) as { projects: Array<{ id: string }> };
        return dispatch(base, proxyToken, {
          type: "thread.create",
          commandId: randomUUID(),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: shell.projects[0]!.id,
          title: "wake it",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      });
      logIt(`thread.create answered ${created}`);
      if (created !== "Success") throw new Error("T3 refused thread.create");
      // Creating a thread is a person's use, so the daemon's idle tick must see it before the sleep.
      await Bun.sleep(LIMITS.quiet);

      // 2. Sleep with the capture on, which leaves a fresh capture.
      const tSleep = Date.now();
      const sleepIo = makeIo();
      const sleepCode = await step("the first sleep", LIMITS.sleep, () => runCli(["sleep", machineName], { env: cliEnv, io: sleepIo.io }));
      logIt(`sleep exited ${sleepCode} in ${since(tSleep)}`);
      if (sleepCode !== 0) throw new Error(`sleep failed: ${sleepIo.stderr()}`);
      const fresh = readCapture(stateDir, record.id);
      expect(fresh).not.toBeNull();
      expect(run.service.runtime.captureState(record.id).freshness).toBe("fresh");

      // 3. A send wakes the machine and goes through within 50 s, then the socket switches with 1012.
      const sender = await openClient(base, proxyToken);
      const tSend = Date.now();
      const sendId = sender.request("orchestration.dispatchCommand", sendPayload(threadId));
      const sendExit = await step("the send", LIMITS.send, () => waitFor(() => sender.exit(sendId), LIMITS.send));
      const sendSecs = (Date.now() - tSend) / 1000;
      logIt(`the send answered ${sendExit._tag} in ${sendSecs.toFixed(1)} s`);
      // The cause holds only the test's own text and T3's error, never a token.
      if (sendExit._tag !== "Success") logIt(`the send's cause: ${withoutUrls(JSON.stringify(sendExit.cause)).slice(0, 600)}`);
      expect(sendExit._tag).toBe("Success");
      expect(sendSecs).toBeLessThan(50);
      const sendClose = await step("the switch after the send", LIMITS.check, () => sender.closed);
      logIt(`the socket closed with ${sendClose.code} ${since(tSend)} after the send`);
      expect(sendClose.code).toBe(1012);
      expect(serviceLogs).toContain(`waking ${machineName} for orchestration.dispatchCommand message.dispatch`);

      // 4. Drain the daemon with no laptop listening. The service stops first, so its 5 s poll can't
      // see the drain and start a capture, and no ack goes.
      const awake = await step("reading the controller", LIMITS.check, () => cloud.status(record.id));
      if (awake.endpoints === null) throw new Error("the machine has no connect URLs after the send");
      run.service.stop();
      run.service = null;
      const daemon = new HttpDaemonClient();
      const tOffline = Date.now();
      await step("the offline drain", LIMITS.offlineSleep, async () => {
        // The send's turn fails without a Claude token, and the daemon refuses a drain until it settles.
        for (;;) {
          try {
            await daemon.drain({ endpoint: awake.endpoints!.daemon, machineSecret }, { wakeAfter: false });
            return;
          } catch (err) {
            if (!(err instanceof DaemonBusyError)) throw err;
            await Bun.sleep(5_000);
          }
        }
      });
      const stopped = await step("the offline sleep", LIMITS.offlineSleep, async () => {
        for (;;) {
          const m = await cloud.status(record.id);
          if (m.power === "stopped") return m;
          await Bun.sleep(3_000);
        }
      });
      logIt(`offline sleep stopped in ${since(tOffline)}, lastSleep ${JSON.stringify(stopped.lastSleep)}`);
      expect(stopped.lastSleep?.acked).toBe(false);
      expect(readCapture(stateDir, record.id)?.sequence).toBe(fresh!.sequence);

      // 5. A new service, started only after the controller reports stopped, finds the capture stale.
      run.service = await start();
      const runtime = run.service.runtime;
      await runtime.pollControllerOnce();
      expect(runtime.captureState(record.id).freshness).toBe("stale");

      // The descriptor answers from the stale capture and starts the refresh wake.
      const tRefresh = Date.now();
      const descriptor = await fetch(`${base}/.well-known/t3/environment`, { headers: { Origin: ORIGIN } });
      expect(descriptor.status).toBe(200);
      expect(((await descriptor.json()) as { label: string }).label).toBe(machineName);
      expect(serviceLogs).toContain(`waking ${machineName} to refresh its capture`);
      const staleClient = await openClient(base, proxyToken);
      const configId = staleClient.request("subscribeServerConfig");
      await step("the stale capture's config", LIMITS.check, () => waitFor(() => (staleClient.items(configId).length > 0 ? true : null), LIMITS.check));
      const refreshClose = await step("the refresh wake", LIMITS.refreshWake, () => staleClient.closed);
      logIt(`the refresh wake switched T3 Code with ${refreshClose.code} after ${since(tRefresh)}`);
      expect(refreshClose.code).toBe(1012);
      expect(runtime.get(record.id).power).toBe("running");
      const liveClient = await openClient(base, proxyToken);
      const liveConfig = liveClient.request("subscribeServerConfig");
      await step("the live config", LIMITS.check, () => waitFor(() => (liveClient.items(liveConfig).length > 0 ? true : null), LIMITS.check));
      liveClient.close();
      const tWoke = Date.now();

      // 6. About 30 s after the refresh wake, the machine sleeps with nobody using it, and the capture is fresh.
      const refreshed = await step("the refresh sleep", LIMITS.refreshSleep, async () => {
        for (;;) {
          const m = await cloud.status(record.id);
          if (m.power === "stopped" && m.lastSleep !== undefined && m.lastSleep !== null && m.lastSleep.sequence > stopped.lastSleep!.sequence) return m;
          await Bun.sleep(3_000);
        }
      });
      logIt(`the refresh sleep stopped the machine ${since(tWoke)} after the switch, lastSleep ${JSON.stringify(refreshed.lastSleep)}`);
      expect(refreshed.lastSleep?.acked).toBe(true);
      await runtime.pollControllerOnce();
      expect(runtime.captureState(record.id).freshness).toBe("fresh");
      expect(readCapture(stateDir, record.id)?.sequence).toBe(refreshed.lastSleep!.sequence);

      // 7. A budget of $0 refuses the wake a send starts, and the send answers the refusal.
      await cloud.setBudget(0);
      await step("the refused send", LIMITS.refused, async () => {
        const client = await openClient(base, proxyToken);
        try {
          const id = client.request("orchestration.dispatchCommand", sendPayload(threadId));
          const exit = await waitFor(() => client.exit(id), LIMITS.refused);
          const error = (exit.cause?.[0] as { error?: { message?: string } } | undefined)?.error;
          logIt(`the refused send answered ${exit._tag}`);
          expect(exit._tag).toBe("Failure");
          expect(error?.message).toContain(`Run "t3modal wake ${machineName} --force" to override.`);
        } finally {
          client.close();
        }
      });
      expect((await cloud.status(record.id)).power).toBe("stopped");
      await cloud.setBudget(run.budgetBefore!);
      run.budgetBefore = null;

      // 8. Delete the machine.
      const delIo = makeIo();
      const delCode = await step("delete", LIMITS.delete, () => runCli(["delete", machineName], { env: cliEnv, io: delIo.io }));
      if (delCode !== 0) throw new Error(`delete failed: ${delIo.stderr()}`);
    },
    1_200_000,
  );
});
