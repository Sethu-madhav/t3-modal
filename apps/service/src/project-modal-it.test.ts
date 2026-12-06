/**
 * Real-Modal integration test for issue #33: `t3modal project add <name> <repo> --env <file>`
 * clones a public repo through T3 on a real machine and writes its .env with mode 0600.
 *
 * It deploys t3modal-controller-it, creates one small machine, adds a small public repo with a
 * .env, then reads the file's mode, owner and SHA-256 inside the sandbox. It never reads the
 * contents back. A rerun of the same add must find the project and write the .env again. The
 * machine is deleted, and the app's sandboxes are swept, in a finally block.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/project-modal-it.test.ts --timeout 1200000
 * Never prints tokens, secrets, connect URLs or the .env contents.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { ControllerCloud } from "./cloud/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONTROLLER_DIR = join(REPO_ROOT, "modal/controller");
const T3_VERSION = process.env.T3MODAL_IT_T3_VERSION || "0.1.10";
const RUN_IT = process.env.T3MODAL_IT === "1";
const APP_NAME = "t3modal-controller-it";
/** A public repo of a few kilobytes. */
const REPO = "octocat/Hello-World";
const PROJECT_PATH = "/home/t3/projects/Hello-World";

function logIt(msg: string): void {
  console.log(`[project-it] ${msg}`);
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

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)} s`;
}

/** Runs a Python script in the controller's locked environment and returns its last stdout line as JSON. */
async function python<T>(script: string, args: string[] = [], stdin = ""): Promise<T> {
  const proc = Bun.spawn(["uv", "run", "--locked", "python", "-c", script, ...args], {
    cwd: CONTROLLER_DIR,
    env: { ...process.env, T3MODAL_NAME_SUFFIX: "-it" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(stdin);
  await proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`python step failed (exit ${code}): ${stderr.slice(-1500)}`);
  }
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as T;
}

const DEPLOY = `
import json, secrets, subprocess, sys
import modal

admin = sys.stdin.read().strip()
assert admin, "missing admin token on stdin"
modal.Secret.objects.delete("t3modal-admin-it", allow_missing=True)
modal.Secret.objects.create("t3modal-admin-it", {"ADMIN_TOKEN": admin})
modal.Secret.objects.delete("t3modal-hmac-it", allow_missing=True)
modal.Secret.objects.create("t3modal-hmac-it", {"HMAC_KEY": secrets.token_urlsafe(32)})
deploy = subprocess.run([sys.executable, "-m", "modal", "deploy", "app.py"], capture_output=True, text=True)
if deploy.returncode != 0:
    sys.stderr.write(deploy.stdout[-2000:] + deploy.stderr[-2000:])
    sys.exit(deploy.returncode)
url = modal.Function.from_name("${APP_NAME}", "api").get_web_url().rstrip("/")
print(json.dumps({"url": url, "appId": modal.App.lookup("${APP_NAME}").app_id}))
`;

/** Reads the .env's mode, owner and SHA-256, and whether git sees it, without printing the file. */
const INSPECT = `
import json, sys
import modal

sb = modal.Sandbox.from_id(sys.argv[1])
path = sys.argv[2]
def run(*cmd):
    p = sb.exec(*cmd)
    p.wait()
    return p.returncode, p.stdout.read().strip()
_, stat = run("stat", "-c", "%a %U", f"{path}/.env")
_, digest = run("sha256sum", f"{path}/.env")
_, untracked = run("setpriv", "--reuid=t3", "--regid=t3", "--init-groups", "env", "HOME=/home/t3", "git", "-C", path, "status", "--porcelain", "--untracked-files=all")
_, origin = run("setpriv", "--reuid=t3", "--regid=t3", "--init-groups", "env", "HOME=/home/t3", "git", "-C", path, "remote", "get-url", "origin")
print(json.dumps({"stat": stat, "sha256": digest.split(" ")[0], "untracked": untracked, "origin": origin}))
`;

/** Stops the IT app by name and ends its sandboxes. It runs even when the deploy failed. */
const SWEEP = `
import json, time
import modal
try:
    app = modal.App.lookup("${APP_NAME}")
except modal.exception.NotFoundError:
    print(json.dumps({"before": 0, "after": 0}))
    raise SystemExit(0)
app_id = app.app_id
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

describe("real-Modal project add", () => {
  test.skipIf(!RUN_IT)(
    "project add clones a public repo and writes its .env with mode 0600, and a rerun writes it again",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "t3modal-project-it-"));
      const stateDir = join(dir, "state");
      const keychainService = `dev.t3modal.project-it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `proj-it-${randomBytes(3).toString("hex")}`;
      const marker = `it-env-value-${randomBytes(8).toString("hex")}`;
      const envContents = `# t3modal project IT\nAPI_KEY=${marker}\nEMPTY=\n`;
      const envFile = join(dir, "app.env");
      writeFileSync(envFile, envContents);
      const envSha = createHash("sha256").update(envContents).digest("hex");
      const logLines: string[] = [];

      let deployed: { url: string; appId: string } | null = null;
      let runningService: RunningService | null = null;
      let createdId: string | null = null;
      const outputs: string[] = [];

      try {
        const tDeploy = Date.now();
        deployed = await python<{ url: string; appId: string }>(DEPLOY, [], `${adminToken}\n`);
        logIt(`controller deployed in ${seconds(tDeploy)}`);

        await keychain.set(secretKeys.adminToken(), adminToken);
        runningService = await startService({
          notify: () => {}, // An IT run must never show a macOS notification
          env: {
            T3MODAL_STATE_DIR: stateDir,
            T3MODAL_CONTROLLER_URL: deployed.url,
            T3MODAL_API_PORT: "0",
            T3MODAL_KEYCHAIN_SERVICE: keychainService,
            T3MODAL_T3_VERSION: T3_VERSION,
          },
          log: (l) => {
            logLines.push(l);
            logIt(`service: ${l}`);
          },
        });
        const cliEnv = { T3MODAL_STATE_DIR: stateDir };

        const tCreate = Date.now();
        const createIo = makeIo();
        const createCode = await runCli(
          ["create", machineName, "--size", "small", "--t3-version", T3_VERSION, "--force"],
          // create copies its pairing link, which must not land on the clipboard of whoever runs the test.
          { env: cliEnv, io: createIo.io, clipboard: async () => {} },
        );
        logIt(`create exited ${createCode} in ${seconds(tCreate)}`);
        if (createCode !== 0) {
          throw new Error(`create failed: ${createIo.stderr()}`);
        }
        createdId = new StateStore(stateDir).load().machines[0]!.id;

        const tAdd = Date.now();
        const addIo = makeIo();
        const addCode = await runCli(["project", "add", machineName, REPO, "--env", envFile], { env: cliEnv, io: addIo.io });
        logIt(`project add exited ${addCode} in ${seconds(tAdd)}`);
        outputs.push(addIo.stdout(), addIo.stderr());
        if (addCode !== 0) {
          throw new Error(`project add failed: ${addIo.stderr()}`);
        }
        expect(addIo.stdout()).toContain(`Added ${REPO} to ${machineName} at ${PROJECT_PATH}.`);
        expect(addIo.stdout()).toContain(`Wrote ${PROJECT_PATH}/.env, ${Buffer.byteLength(envContents)} bytes, mode 0600.`);

        const cloud = new ControllerCloud({ baseUrl: deployed.url, adminToken });
        const sandboxId = (await cloud.status(createdId)).sandboxId;
        expect(sandboxId).toBeTruthy();
        const tInspect = Date.now();
        const seen = await python<{ stat: string; sha256: string; untracked: string; origin: string }>(INSPECT, [
          sandboxId!,
          PROJECT_PATH,
        ]);
        logIt(`inspected the .env in ${seconds(tInspect)}: stat=${seen.stat} untracked=${JSON.stringify(seen.untracked)}`);
        expect(seen.stat).toBe("600 t3");
        expect(seen.sha256).toBe(envSha);
        expect(seen.untracked).toBe("");
        expect(seen.origin).toBe(`https://github.com/${REPO}`);

        const tRerun = Date.now();
        const rerunIo = makeIo();
        const rerunCode = await runCli(["project", "add", machineName, REPO, "--env", envFile], {
          env: cliEnv,
          io: rerunIo.io,
        });
        logIt(`rerun exited ${rerunCode} in ${seconds(tRerun)}`);
        outputs.push(rerunIo.stdout(), rerunIo.stderr());
        expect(rerunCode).toBe(0);
        expect(rerunIo.stdout()).toContain(`${REPO} is already on ${machineName} at ${PROJECT_PATH}.`);
        expect(rerunIo.stdout()).toContain(`Wrote ${PROJECT_PATH}/.env`);

        const tDel = Date.now();
        const delIo = makeIo();
        const delCode = await runCli(["delete", machineName, "--anyway"], { env: cliEnv, io: delIo.io });
        logIt(`delete exited ${delCode} in ${seconds(tDel)}`);
        expect(delCode).toBe(0);
        createdId = null;

        const everything = [...outputs, ...logLines].join("\n");
        expect(everything).not.toContain(marker);
        expect(everything).not.toContain("_modal_connect_token");
      } catch (err) {
        // Logged first, so a failing sweep below can't hide why the test failed.
        logIt(`failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        if (createdId !== null && runningService !== null) {
          await runCli(["delete", machineName, "--anyway"], { env: { T3MODAL_STATE_DIR: stateDir }, io: makeIo().io }).catch(
            () => 1,
          );
        }
        runningService?.stop();
        await keychain.delete(secretKeys.adminToken()).catch(() => {});
        const leftId = createdId ?? new StateStore(stateDir).load().machines[0]?.id;
        if (leftId !== undefined) {
          await keychain.delete(secretKeys.machineSecret(leftId)).catch(() => {});
          await keychain.delete(secretKeys.upstreamToken(leftId)).catch(() => {});
        }
        rmSync(dir, { recursive: true, force: true });
        const swept = await python<{ before: number; after: number }>(SWEEP);
        logIt(`teardown sweep: before=${swept.before} after=${swept.after}`);
        expect(swept.after).toBe(0);
      }
    },
    1_200_000,
  );
});
