/**
 * Real-Modal integration test for issue #28: the proxy and Modal's answers. A machine sleeps and
 * wakes behind the service's back, through its daemon and the controller, and a call through the
 * proxy then reaches it at its new URLs after the controller check. Then a stale connect token gets
 * a Modal 401, and the call reaches T3 after one refresh. Decision 13 on #28 leaves no answer and the
 * 404 check against a stopped machine to the fake-edge tests.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/proxy-answers-modal-it.test.ts --timeout 900000
 * Never prints a token, a code or a connect URL. Logs only facts and timings. Always stops
 * t3modal-controller-it and ends any remaining sandboxes on teardown.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { ControllerCloud } from "./cloud/index.ts";
import { HttpDaemonClient } from "./daemon/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONTROLLER_DIR = join(REPO_ROOT, "modal/controller");
const T3_VERSION = process.env.T3MODAL_IT_T3_VERSION || "0.1.10";
const RUN_IT = process.env.T3MODAL_IT === "1";
const ORIGIN = "t3code://app";

type DeployedItController = { url: string; appId: string };

function logIt(msg: string): void {
  console.log(`[answers-it] ${msg}`);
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

/** Calls the proxy until it answers 200, for at most 90 s, and answers the first status and the tries. */
async function untilOk(url: string, headers: Record<string, string>): Promise<{ first: number; tries: number }> {
  const deadline = Date.now() + 90_000;
  let first = 0;
  for (let tries = 1; ; tries += 1) {
    const res = await fetch(url, { headers });
    await res.arrayBuffer();
    if (first === 0) first = res.status;
    if (res.status === 200) return { first, tries };
    if (Date.now() > deadline) throw new Error(`the proxy still answered ${res.status} after ${tries} tries`);
    await Bun.sleep(2_000);
  }
}

describe("real-Modal answers through the proxy", () => {
  test.skipIf(!RUN_IT)(
    "after a wake elsewhere a call reaches the machine at its new URLs, and a stale connect token is refreshed",
    async () => {
      const stateDir = mkdtempSync(join(tmpdir(), "t3modal-it-state-"));
      const keychainService = `dev.t3modal.it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `answers-it-${randomBytes(3).toString("hex")}`;
      const serviceLog: string[] = [];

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
        const env: Record<string, string> = {
          T3MODAL_STATE_DIR: stateDir,
          T3MODAL_CONTROLLER_URL: deployed.url,
          T3MODAL_API_PORT: "0",
          T3MODAL_KEYCHAIN_SERVICE: keychainService,
          T3MODAL_T3_VERSION: T3_VERSION,
        };
        runningService = await startService({
          env,
          log: (line) => {
            serviceLog.push(line);
            logIt(`service: ${line}`);
          },
          notify: () => {},
        });
        const cliEnv: Record<string, string> = { T3MODAL_STATE_DIR: stateDir };

        // 1. Create a machine and pair with its proxy.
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
        const auth = { Origin: ORIGIN, Authorization: `Bearer ${proxyToken}` };
        const sessionUrl = `${base}/api/auth/session`;
        expect((await fetch(sessionUrl, { headers: auth })).status).toBe(200);

        // A poll that saw the sleep would make the runtime forget the old URLs, and the proxy would
        // answer 503 from memory without the check this test is about. So the runtime stops polling.
        runningService.runtime.stopPolling();
        const runtime = runningService.runtime;
        const oldUrl = (await runtime.t3Upstream(record.id)).endpoint.url;

        // 2. Sleep and wake the machine behind the service's back: through its daemon, then the controller.
        const cloud = new ControllerCloud({ baseUrl: deployed.url, adminToken });
        const machineSecret = await keychain.get(secretKeys.machineSecret(record.id));
        if (machineSecret === null) throw new Error("the machine secret is missing from the Keychain");
        const before = await cloud.status(record.id);
        if (before.endpoints === null) throw new Error("the machine has no connect URLs before the sleep");
        const tSleep = Date.now();
        await new HttpDaemonClient().drain({ endpoint: before.endpoints.daemon, machineSecret }, { wakeAfter: false });
        for (;;) {
          const m = await cloud.status(record.id);
          if (m.power === "stopped") break;
          if (Date.now() - tSleep > 300_000) throw new Error(`the machine was still ${m.power} 300 s after the drain`);
          await Bun.sleep(3_000);
        }
        logIt(`slept through the daemon in ${since(tSleep)}`);
        const tWake = Date.now();
        const woke = await cloud.wake(record.id, { force: true });
        if (woke.status === "starting") await cloud.waitOp(woke.opId, { timeoutMs: 300_000 });
        const after = await cloud.status(record.id);
        expect(after.power).toBe("running");
        // Connect URLs are compared as booleans, so a failure never prints one.
        expect(after.endpoints!.t3.url !== oldUrl).toBe(true);
        logIt(`woke through the controller in ${since(tWake)}, at new URLs`);
        expect((await runtime.t3Upstream(record.id)).endpoint.url === oldUrl).toBe(true);

        // 3. A call through the proxy right after the wake meets Modal's 404, runs the check and reaches the machine.
        const tMoved = Date.now();
        const moved = await untilOk(sessionUrl, auth);
        logIt(`call after the wake: first answer ${moved.first}, 200 after ${moved.tries} tries in ${since(tMoved)}`);
        expect(serviceLog.some((line) => line.includes(`${machineName} moved to a new sandbox`))).toBe(true);
        expect((await runtime.t3Upstream(record.id)).endpoint.url === after.endpoints!.t3.url).toBe(true);

        // 4. A stale connect token gets Modal's 401, a refresh and one retry.
        runtime.replaceT3TokenForTest(record.id, `stale-${randomBytes(16).toString("hex")}`);
        const tStale = Date.now();
        const refused = serviceLog.length;
        const stale = await fetch(sessionUrl, { headers: auth });
        logIt(`call with a stale token answered ${stale.status} in ${since(tStale)}`);
        expect(stale.status).toBe(200);
        const newLines = serviceLog.slice(refused);
        expect(newLines.some((line) => line.includes(`Modal refused the connection to ${machineName}`))).toBe(true);
        expect(newLines.some((line) => line.includes("fetching a new connect token") && line.includes("failed"))).toBe(false);

        // 5. Delete the machine.
        const tDel = Date.now();
        const delIo = makeIo();
        const delCode = await runCli(["delete", machineName], { env: cliEnv, io: delIo.io });
        logIt(`delete exited ${delCode} in ${since(tDel)}`);
        if (delCode !== 0) throw new Error(`delete failed: ${delIo.stderr()}`);
        createdId = null;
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
