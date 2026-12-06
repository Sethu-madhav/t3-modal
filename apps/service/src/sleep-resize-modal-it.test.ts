/**
 * Real-Modal integration test for issue #26: runs the laptop service and CLI (sleep, resize,
 * list, status, wake, delete) against the deployed t3modal-controller-it app.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/sleep-resize-modal-it.test.ts --timeout 900000
 * Never prints tokens, secrets or connect URLs. Always restores the test budget, stops
 * t3modal-controller-it and ends any remaining sandboxes on teardown.
 */
import { describe, expect, test } from "bun:test";
import { createHmac, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { ControllerCloud, NotFoundError } from "./cloud/index.ts";
import { HttpDaemonClient } from "./daemon/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONTROLLER_DIR = join(REPO_ROOT, "modal/controller");
const T3_VERSION = process.env.T3MODAL_IT_T3_VERSION || "0.1.10";
const RUN_IT = process.env.T3MODAL_IT === "1";

type DeployedItController = {
  url: string;
  appId: string;
};

function logIt(msg: string): void {
  console.log(`[sleep-resize-it] ${msg}`);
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
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as DeployedItController;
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
  const line = stdout.trim().split("\n").at(-1) ?? "";
  const parsed = JSON.parse(line) as { before: number; after: number };
  logIt(`teardown sweep: before=${parsed.before} after=${parsed.after}`);
  return parsed.after;
}

async function waitSandboxExited(sandboxId: string, timeoutSecs = 60): Promise<boolean> {
  const script = `
import sys, time
import modal

sb_id, limit = sys.argv[1], float(sys.argv[2])
deadline = time.monotonic() + limit
while time.monotonic() < deadline:
    if modal.Sandbox.from_id(sb_id).poll() is not None:
        print("exited")
        sys.exit(0)
    time.sleep(2)
print("still-running")
sys.exit(1)
`;
  const proc = Bun.spawn(["uv", "run", "--locked", "python", "-c", script, sandboxId, String(timeoutSecs)], {
    cwd: CONTROLLER_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  return (await proc.exited) === 0;
}

async function readSandboxResources(
  sandboxId: string,
): Promise<{ nproc: number; memTotalMiB: number; cpuMax: string; memMax: string }> {
  const script = `
import json, sys
import modal

sb = modal.Sandbox.from_id(sys.argv[1])
p = sb.exec(
    "sh",
    "-c",
    "nproc && awk '/MemTotal:/ {print int($2/1024)}' /proc/meminfo"
    " && (cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo none)"
    " && (cat /sys/fs/cgroup/memory.max 2>/dev/null || echo none)",
)
p.wait()
lines = [l.strip() for l in p.stdout.read().splitlines() if l.strip()]
print(json.dumps({"nproc": int(lines[0]), "memTotalMiB": int(lines[1]), "cpuMax": lines[2], "memMax": lines[3]}))
`;
  const proc = Bun.spawn(["uv", "run", "--locked", "python", "-c", script, sandboxId], {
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
    throw new Error(`reading sandbox resources failed: ${stderr.slice(-500)}`);
  }
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as { nproc: number; memTotalMiB: number; cpuMax: string; memMax: string };
}

async function setKeepAwake(
  cloud: ControllerCloud,
  machineId: string,
  machineSecret: string,
  minutes: number,
): Promise<void> {
  const m = await cloud.status(machineId);
  if (m.endpoints === null) {
    throw new Error(`machine ${machineId} has no endpoints`);
  }
  const url = new URL(m.endpoints.daemon.url);
  url.pathname = "/keep-awake";
  url.searchParams.set("_modal_connect_token", m.endpoints.daemon.token);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${machineSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ minutes }),
  });
  if (!res.ok) {
    throw new Error(`keep-awake failed with status ${res.status}`);
  }
}

async function waitForDaemonIdle(
  cloud: ControllerCloud,
  daemonClient: HttpDaemonClient,
  machineId: string,
  machineSecret: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = await cloud.status(machineId);
    if (m.endpoints !== null) {
      const st = await daemonClient.status({ endpoint: m.endpoints.daemon, machineSecret });
      if (!st.busy) {
        return;
      }
    }
    await Bun.sleep(3_000);
  }
  throw new Error(`machine ${machineId} did not become idle within ${timeoutMs} ms`);
}

async function requestSignedMemorySleep(
  controllerUrl: string,
  machineId: string,
  machineSecret: string,
  sandboxId: string,
): Promise<string> {
  const path = `/machines/${machineId}/sleep`;
  const body = Buffer.from(JSON.stringify({ sandboxId, mode: "memory" }));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const payload = ["v1", "POST", path, timestamp, nonce, bodyHash].join("\n");
  const signature = createHmac("sha256", machineSecret).update(payload).digest("hex");
  const res = await fetch(`${controllerUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-T3modal-Machine": machineId,
      "X-T3modal-Timestamp": timestamp,
      "X-T3modal-Nonce": nonce,
      "X-T3modal-Signature": signature,
    },
    body,
  });
  if (res.status !== 202) {
    throw new Error(`signed memory sleep returned ${res.status}`);
  }
  const parsed = (await res.json()) as { opId: string };
  return parsed.opId;
}

describe("real-Modal sleep and resize CLI integration", () => {
  test.skipIf(!RUN_IT)(
    "sleep and resize work end-to-end for idle, working and pending-disk-sleep machines against t3modal-controller-it",
    async () => {
      const stateDir = mkdtempSync(join(tmpdir(), "t3modal-it-sleep-resize-"));
      const keychainService = `dev.t3modal.it.sr.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `sr-it-${randomBytes(3).toString("hex")}`;

      let deployed: DeployedItController | null = null;
      let runningService: RunningService | null = null;
      let cloud: ControllerCloud | null = null;
      let createdId: string | null = null;
      let raisedBudget = false;
      let budgetBeforeUsd = 20;

      try {
        const tDeploy = Date.now();
        logIt("deploying t3modal-controller-it");
        deployed = await deployItController(adminToken);
        logIt(`controller deployed in ${((Date.now() - tDeploy) / 1000).toFixed(1)} s`);

        cloud = new ControllerCloud({ baseUrl: deployed.url, adminToken });
        const budgetBefore = await cloud.budget();
        budgetBeforeUsd = budgetBefore.monthlyUsd;
        if (budgetBefore.spentUsd >= budgetBefore.monthlyUsd) {
          const raised = Math.ceil(budgetBefore.spentUsd) + 100;
          const putRes = await fetch(`${deployed.url}/budget`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ monthlyUsd: raised }),
          });
          if (!putRes.ok) {
            throw new Error(`raising test budget failed with status ${putRes.status}`);
          }
          raisedBudget = true;
          logIt(`temporarily raised test budget from $${budgetBeforeUsd} to $${raised}`);
        }

        await keychain.set(secretKeys.adminToken(), adminToken);
        const env: Record<string, string> = {
          T3MODAL_STATE_DIR: stateDir,
          T3MODAL_CONTROLLER_URL: deployed.url,
          T3MODAL_API_PORT: "0",
          T3MODAL_KEYCHAIN_SERVICE: keychainService,
          T3MODAL_T3_VERSION: T3_VERSION,
        };

        runningService = await startService({ env, log: (l) => logIt(`service: ${l}`), notify: () => {} });
        const cliEnv: Record<string, string> = { T3MODAL_STATE_DIR: stateDir };
        const daemonClient = new HttpDaemonClient();

        // 1. Create a small machine and wait until idle.
        const tCreate = Date.now();
        const createIo = makeIo();
        const createCode = await runCli(
          ["create", machineName, "--size", "small", "--t3-version", T3_VERSION, "--force"],
          // create copies its pairing link, which must not land on the clipboard of whoever runs the test.
          { env: cliEnv, io: createIo.io, clipboard: async () => {} },
        );
        logIt(`create exited ${createCode} in ${((Date.now() - tCreate) / 1000).toFixed(1)} s`);
        if (createCode !== 0) {
          throw new Error(`create failed: ${createIo.stderr()}`);
        }
        expect(createIo.stdout()).toContain("Power: running");
        expect(createIo.stdout()).toContain("Size: small");

        const store = new StateStore(stateDir);
        const record = store.load().machines[0]!;
        createdId = record.id;
        const machineSecret = (await keychain.get(secretKeys.machineSecret(record.id)))!;
        const m1 = await cloud.status(record.id);
        const sb1 = m1.sandboxId!;
        const res1 = await readSandboxResources(sb1);
        logIt(`sandbox 1 small resources: nproc=${res1.nproc} memTotalMiB=${res1.memTotalMiB} cpuMax=${res1.cpuMax} memMax=${res1.memMax}`);
        expect(res1.nproc).toBe(2);

        await waitForDaemonIdle(cloud, daemonClient, record.id, machineSecret);
        logIt("sandbox 1 is idle");

        // 2. Resize idle machine from small to default and measure wall-clock time.
        const tResizeIdle = Date.now();
        const resizeIdleIo = makeIo();
        const resizeIdleCode = await runCli(["resize", machineName, "default"], {
          env: cliEnv,
          io: resizeIdleIo.io,
        });
        const resizeIdleSecs = (Date.now() - tResizeIdle) / 1000;
        logIt(`idle resize exited ${resizeIdleCode} in ${resizeIdleSecs.toFixed(1)} s`);
        if (resizeIdleCode !== 0) {
          throw new Error(`idle resize failed: ${resizeIdleIo.stderr()}`);
        }
        expect(resizeIdleIo.stdout()).toContain("Power: running");
        expect(resizeIdleIo.stdout()).toContain("Size: default");
        expect(resizeIdleIo.stdout()).not.toContain("Pending size");
        expect(resizeIdleIo.stdout()).toContain(`Environment: ${record.environmentId}`);
        expect(resizeIdleIo.stdout()).not.toContain("_modal_connect_token");

        const m2 = await cloud.status(record.id);
        const sb2 = m2.sandboxId!;
        expect(sb2).not.toBe(sb1);
        expect(m2.size).toBe("default");
        expect(m2.pendingSize).toBeNull();
        expect(await waitSandboxExited(sb1, 60)).toBe(true);
        const res2 = await readSandboxResources(sb2);
        logIt(`sandbox 2 default resources: nproc=${res2.nproc} memTotalMiB=${res2.memTotalMiB} cpuMax=${res2.cpuMax} memMax=${res2.memMax}`);
        expect(res2.nproc).toBe(4);

        // 3. Make machine busy with keep-awake: sleep must refuse and resize must queue pendingSize.
        await setKeepAwake(cloud, record.id, machineSecret, 5);
        const busySleepIo = makeIo();
        expect(await runCli(["sleep", machineName], { env: cliEnv, io: busySleepIo.io })).toBe(1);
        expect(busySleepIo.stderr()).toContain("busy");
        expect(busySleepIo.stderr()).not.toContain("--anyway");

        const tResizeBusy = Date.now();
        const resizeBusyIo = makeIo();
        const resizeBusyCode = await runCli(["resize", machineName, "large"], {
          env: cliEnv,
          io: resizeBusyIo.io,
        });
        logIt(`working resize exited ${resizeBusyCode} in ${((Date.now() - tResizeBusy) / 1000).toFixed(1)} s`);
        expect(resizeBusyCode).toBe(0);
        expect(resizeBusyIo.stdout()).toContain("Power: running");
        expect(resizeBusyIo.stdout()).toContain("Size: default");
        expect(resizeBusyIo.stdout()).toContain("Pending size: large");
        expect((await cloud.status(record.id)).sandboxId).toBe(sb2);

        const listPendingIo = makeIo();
        expect(await runCli(["list"], { env: cliEnv, io: listPendingIo.io })).toBe(0);
        expect(listPendingIo.stdout()).toContain("default -> large");

        // 4. Clear keep-awake, sleep via CLI, then wake and confirm large size took effect.
        await setKeepAwake(cloud, record.id, machineSecret, 0);
        await waitForDaemonIdle(cloud, daemonClient, record.id, machineSecret);

        const tSleep = Date.now();
        const sleepIo = makeIo();
        const sleepCode = await runCli(["sleep", machineName], { env: cliEnv, io: sleepIo.io });
        logIt(`sleep exited ${sleepCode} in ${((Date.now() - tSleep) / 1000).toFixed(1)} s`);
        if (sleepCode !== 0) {
          throw new Error(`sleep failed: ${sleepIo.stderr()}`);
        }
        expect(sleepIo.stdout()).toContain("Power: stopped");
        expect(sleepIo.stdout()).toContain("Size: default");
        expect(sleepIo.stdout()).toContain("Pending size: large");
        expect(await waitSandboxExited(sb2, 60)).toBe(true);

        const tWake = Date.now();
        const wakeIo = makeIo();
        const wakeCode = await runCli(["wake", machineName], { env: cliEnv, io: wakeIo.io });
        logIt(`wake after sleep exited ${wakeCode} in ${((Date.now() - tWake) / 1000).toFixed(1)} s`);
        if (wakeCode !== 0) {
          throw new Error(`wake failed: ${wakeIo.stderr()}`);
        }
        expect(wakeIo.stdout()).toContain("Power: running");
        expect(wakeIo.stdout()).toContain("Size: large");
        expect(wakeIo.stdout()).not.toContain("Pending size");

        const m3 = await cloud.status(record.id);
        const sb3 = m3.sandboxId!;
        expect(sb3).not.toBe(sb2);
        const res3 = await readSandboxResources(sb3);
        logIt(`sandbox 3 large resources: nproc=${res3.nproc} memTotalMiB=${res3.memTotalMiB} cpuMax=${res3.cpuMax} memMax=${res3.memMax}`);
        expect(res3.nproc).toBe(8);

        // 5. Queue a pending resize via CLI while busy and prove a memory sleep is forced to disk sleep.
        await setKeepAwake(cloud, record.id, machineSecret, 5);
        const queueSmallIo = makeIo();
        expect(await runCli(["resize", machineName, "small"], { env: cliEnv, io: queueSmallIo.io })).toBe(0);
        expect(queueSmallIo.stdout()).toContain("Pending size: small");

        const tForcedDisk = Date.now();
        const memSleepOpId = await requestSignedMemorySleep(deployed.url, record.id, machineSecret, sb3);
        const memSleepOp = await cloud.waitOp(memSleepOpId);
        logIt(`memory sleep with pending resize finished as mode=${memSleepOp.mode} in ${((Date.now() - tForcedDisk) / 1000).toFixed(1)} s`);
        expect(memSleepOp.status).toBe("done");
        expect(memSleepOp.mode).toBe("disk");
        expect(await waitSandboxExited(sb3, 60)).toBe(true);

        // 6. Delete cleans up machine and secrets.
        const delIo = makeIo();
        const delCode = await runCli(["delete", machineName], { env: cliEnv, io: delIo.io });
        if (delCode !== 0) {
          throw new Error(`delete failed: ${delIo.stderr()}`);
        }
        expect(delIo.stdout()).toContain(`Deleted ${machineName}.`);
        await expect(cloud.status(record.id)).rejects.toThrow(NotFoundError);
        createdId = null;
      } finally {
        runningService?.stop();
        if (cloud !== null && createdId !== null) {
          await cloud.delete(createdId).catch(() => {});
        }
        if (deployed !== null && raisedBudget) {
          await fetch(`${deployed.url}/budget`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ monthlyUsd: budgetBeforeUsd }),
          }).catch(() => {});
          logIt(`restored test budget to $${budgetBeforeUsd}`);
        }
        await keychain.delete(secretKeys.adminToken()).catch(() => {});
        if (createdId !== null) {
          await keychain.delete(secretKeys.machineSecret(createdId)).catch(() => {});
          await keychain.delete(secretKeys.upstreamToken(createdId)).catch(() => {});
        }
        rmSync(stateDir, { recursive: true, force: true });
        if (deployed !== null) {
          const remaining = await sweepItController(deployed.appId);
          expect(remaining).toBe(0);
        }
      }
    },
    900_000,
  );
});
