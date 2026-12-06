/**
 * Real-Modal integration test for issue #24: runs the laptop service, BunKeychain (isolated
 * service name), local API and CLI (create, list, status, wake, delete) against the deployed
 * t3modal-controller-it app.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/service-modal-it.test.ts --timeout 900000
 * Never prints tokens, secrets or connect URLs. Always stops t3modal-controller-it and ends any
 * remaining sandboxes on teardown.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { ControllerCloud, NotFoundError } from "./cloud/index.ts";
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
  console.log(`[service-it] ${msg}`);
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

describe("real-Modal laptop service and CLI integration", () => {
  test.skipIf(!RUN_IT)(
    "create, list, status, wake and delete work end-to-end against t3modal-controller-it",
    async () => {
      const stateDir = mkdtempSync(join(tmpdir(), "t3modal-it-state-"));
      const keychainService = `dev.t3modal.it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `svc-it-${randomBytes(3).toString("hex")}`;

      let deployed: DeployedItController | null = null;
      let runningService: RunningService | null = null;
      let createdId: string | null = null;

      try {
        const tDeploy = Date.now();
        logIt("deploying t3modal-controller-it");
        deployed = await deployItController(adminToken);
        logIt(`controller deployed in ${((Date.now() - tDeploy) / 1000).toFixed(1)} s`);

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

        // 1. Create with --force: provisions and takes first checkpoint.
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
        expect(createIo.stdout()).toContain("Preparing image");
        expect(createIo.stdout()).toContain("Power: running");
        expect(createIo.stdout()).toContain("Size: small");
        expect(createIo.stdout()).toContain("Images: 1");
        expect(createIo.stdout()).not.toContain("_modal_connect_token");

        const store = new StateStore(stateDir);
        const saved = store.load().machines;
        expect(saved).toHaveLength(1);
        const record = saved[0]!;
        createdId = record.id;
        expect(record.environmentId).toBeTruthy();
        expect(record.images).toHaveLength(1);

        // Secrets exist in isolated Keychain and never in state.json.
        const storedMachineSecret = await keychain.get(secretKeys.machineSecret(record.id));
        const storedUpstreamToken = await keychain.get(secretKeys.upstreamToken(record.id));
        expect(storedMachineSecret).toBeTruthy();
        expect(storedUpstreamToken).toBeTruthy();
        const rawState = readFileSync(store.statePath, "utf8");
        expect(rawState).not.toContain(storedMachineSecret!);
        expect(rawState).not.toContain(storedUpstreamToken!);
        expect(rawState).not.toContain("_modal_connect_token");

        // 2. List and status show power, size, local URL and rollover countdown without tokens.
        const listIo = makeIo();
        expect(await runCli(["list"], { env: cliEnv, io: listIo.io })).toBe(0);
        expect(listIo.stdout()).toContain(machineName);
        expect(listIo.stdout()).toContain("running");
        expect(listIo.stdout()).toContain("small");
        expect(listIo.stdout()).toContain(`http://127.0.0.1:${record.port}`);
        expect(listIo.stdout()).not.toContain("_modal_connect_token");

        const statusIo = makeIo();
        expect(await runCli(["status", machineName], { env: cliEnv, io: statusIo.io })).toBe(0);
        expect(statusIo.stdout()).toContain("Power: running");
        expect(statusIo.stdout()).toContain("restarts in ");
        expect(statusIo.stdout()).not.toContain("_modal_connect_token");

        // 3. Terminate sandbox (keeping checkpoint image), verify stopped, then wake with --force.
        const cloud = new ControllerCloud({ baseUrl: deployed.url, adminToken });
        const tTerm = Date.now();
        await cloud.terminate(record.id);
        logIt(`terminate finished in ${((Date.now() - tTerm) / 1000).toFixed(1)} s`);

        const stoppedIo = makeIo();
        expect(await runCli(["status", machineName], { env: cliEnv, io: stoppedIo.io })).toBe(0);
        expect(stoppedIo.stdout()).toContain("Power: stopped");

        const tWake = Date.now();
        const wakeIo = makeIo();
        const wakeCode = await runCli(["wake", machineName, "--force"], { env: cliEnv, io: wakeIo.io });
        logIt(`wake exited ${wakeCode} in ${((Date.now() - tWake) / 1000).toFixed(1)} s`);
        if (wakeCode !== 0) {
          throw new Error(`wake failed: ${wakeIo.stderr()}`);
        }
        expect(wakeIo.stdout()).toContain("Power: running");
        expect(wakeIo.stdout()).toContain(`Environment: ${record.environmentId}`);
        expect(wakeIo.stdout()).toContain("restarts in ");
        expect(wakeIo.stdout()).not.toContain("_modal_connect_token");

        // 4. Delete removes controller machine, Keychain secrets and retires localhost port.
        const tDel = Date.now();
        const delIo = makeIo();
        const delCode = await runCli(["delete", machineName], { env: cliEnv, io: delIo.io });
        logIt(`delete exited ${delCode} in ${((Date.now() - tDel) / 1000).toFixed(1)} s`);
        if (delCode !== 0) {
          throw new Error(`delete failed: ${delIo.stderr()}`);
        }
        expect(delIo.stdout()).toContain(`Deleted ${machineName}.`);

        expect(await keychain.get(secretKeys.machineSecret(record.id))).toBeNull();
        expect(await keychain.get(secretKeys.upstreamToken(record.id))).toBeNull();
        expect(store.load().machines).toEqual([]);
        expect(store.load().retiredPorts).toContain(record.port);
        await expect(cloud.status(record.id)).rejects.toThrow(NotFoundError);

        const afterListIo = makeIo();
        expect(await runCli(["list"], { env: cliEnv, io: afterListIo.io })).toBe(0);
        expect(afterListIo.stdout()).toContain("No machines.");
      } finally {
        runningService?.stop();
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
