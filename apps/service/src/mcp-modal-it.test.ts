/**
 * Real-Modal integration test for issue #36: an agent's MCP client drives a machine through the
 * laptop service's /mcp endpoint. It creates a machine, adds a small public repo with a .env,
 * sleeps it, resizes it while it sleeps, wakes it onto the new size and deletes it. It also checks
 * that a wrong Host and a browser Origin are refused.
 *
 * A call that outlasts the server's 40 s wait answers "still running". The test then polls
 * list_machines until the machine's lastBackgroundCall shows how that call ended, as an agent would.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/mcp-modal-it.test.ts --timeout 1500000
 * Never prints tokens, secrets, connect URLs or the .env contents.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HttpDaemonClient } from "./daemon/index.ts";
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
  console.log(`[mcp-it] ${msg}`);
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

type ToolAnswer = { text: string; isError: boolean };

/** An MCP client over Streamable HTTP, as an agent's would be. */
function mcpClient(port: number, token: string) {
  const url = `http://127.0.0.1:${port}/mcp`;
  let nextId = 1;
  const send = async (message: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(message),
      // Bun's idle limit would cut a call that waits up to 40 s.
      timeout: false,
    } as RequestInit);
  return {
    send,
    async request(method: string, params?: unknown): Promise<Record<string, any>> {
      const res = await send({ jsonrpc: "2.0", id: nextId++, method, ...(params !== undefined ? { params } : {}) });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, any>;
    },
    async call(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
      const answer = await this.request("tools/call", { name, arguments: args });
      expect(answer.error).toBeUndefined();
      return { text: answer.result.content[0].text, isError: answer.result.isError === true };
    },
  };
}

describe("real-Modal MCP tools", () => {
  test.skipIf(!RUN_IT)(
    "an agent creates, adds a project to, sleeps, resizes, wakes and deletes a machine over MCP",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "t3modal-mcp-it-"));
      const stateDir = join(dir, "state");
      const keychainService = `dev.t3modal.mcp-it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `mcp-it-${randomBytes(3).toString("hex")}`;
      const marker = `it-env-value-${randomBytes(8).toString("hex")}`;
      const envContents = `# t3modal MCP IT\nAPI_KEY=${marker}\n`;
      const logLines: string[] = [];
      const answers: string[] = [];

      let runningService: RunningService | null = null;
      let mcp: ReturnType<typeof mcpClient> | null = null;
      let created = false;

      /** Calls a tool and, when it answers "still running", polls until the machine's background call ends. */
      const callToEnd = async (name: string, args: Record<string, unknown>): Promise<ToolAnswer> => {
        const started = Date.now();
        const first = await mcp!.call(name, args);
        answers.push(first.text);
        // The first call on a machine after a background call reports how that one ended.
        if (first.text.startsWith("Earlier, ")) {
          const split = first.text.indexOf("\n\n");
          logIt(`${name} reported first: ${first.text.slice(0, split)}`);
          first.text = first.text.slice(split + 2);
        }
        if (!first.text.startsWith("Still ")) {
          logIt(`${name} answered in ${seconds(started)}, isError=${first.isError}`);
          if (first.isError) {
            logIt(`${name} said: ${first.text}`);
          }
          return first;
        }
        logIt(`${name} answered "still running" after ${seconds(started)}`);
        for (;;) {
          await Bun.sleep(5_000);
          const machines = JSON.parse((await mcp!.call("list_machines")).text).machines as Array<Record<string, any>>;
          const result = machines.find((m) => m.name === machineName)?.lastBackgroundCall;
          if (result?.tool === name) {
            logIt(`${name} ended in the background after ${seconds(started)}, ok=${result.ok}`);
            answers.push(result.message);
            return { text: result.message, isError: !result.ok };
          }
          if (Date.now() - started > 20 * 60_000) {
            throw new Error(`${name} did not end within 20 minutes`);
          }
        }
      };

      try {
        const tDeploy = Date.now();
        const deployed = await python<{ url: string; appId: string }>(DEPLOY, [], `${adminToken}\n`);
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
        const port = runningService.port;
        mcp = mcpClient(port, readFileSync(join(stateDir, "api-token"), "utf8").trim());

        const init = await mcp.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t3modal-it", version: "1" },
        });
        expect(init.result.serverInfo.name).toBe("t3modal");
        expect((await mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
        const tools = (await mcp.request("tools/list")).result.tools.map((t: { name: string }) => t.name);
        expect(tools).toEqual([
          "list_machines",
          "create_machine",
          "wake_machine",
          "sleep_machine",
          "resize_machine",
          "delete_machine",
          "add_project",
        ]);

        const ping = { jsonrpc: "2.0", id: 99, method: "ping" };
        expect((await mcp.send(ping, { Host: `t3modal.example:${port}` })).status).toBe(403);
        expect((await mcp.send(ping, { Origin: "https://example.com" })).status).toBe(403);
        logIt("a wrong Host and a browser Origin were refused with 403");

        const tCreate = Date.now();
        created = true;
        const create = await callToEnd("create_machine", { name: machineName, size: "small", force: true });
        logIt(`create_machine took ${seconds(tCreate)}`);
        expect(create.isError).toBe(false);
        expect(create.text).toStartWith(`Created ${machineName}. It is awake at size small.`);

        const tAdd = Date.now();
        const add = await callToEnd("add_project", { machine: machineName, repo: REPO, env: envContents });
        logIt(`add_project took ${seconds(tAdd)}`);
        expect(add).toEqual({
          isError: false,
          text: `Added ${REPO} to ${machineName} at ${PROJECT_PATH}. Wrote ${PROJECT_PATH}/.env, ${Buffer.byteLength(envContents)} bytes, mode 0600.`,
        });

        /** Logs the daemon's busy fields, which decide whether it drains or cancels a drain. */
        const logDaemonStatus = async (when: string) => {
          const st = await new HttpDaemonClient().status(await runningService!.runtime.daemonTarget(machineName));
          const { phase, busy, cpuBusy, workingThreads, workingSubagents, waitingThreads, agentsUnknown, keepAwakeForever, keepAwakeSecs, idleSecs, workDue } = st;
          logIt(
            `daemon status ${when}: ${JSON.stringify({ phase, busy, cpuBusy, workingThreads, workingSubagents, waitingThreads, agentsUnknown, keepAwakeForever, keepAwakeSecs, idleSecs, workDue })}`,
          );
        };
        await logDaemonStatus("before the sleep");

        // Right after a clone the daemon may still count the machine as busy, and an agent would try again.
        const tSleep = Date.now();
        let slept = await callToEnd("sleep_machine", { machine: machineName });
        const refusedForNow = (text: string) => text.includes("Call sleep_machine again in a minute.");
        while (slept.isError && refusedForNow(slept.text) && Date.now() - tSleep < 5 * 60_000) {
          await logDaemonStatus("at the refusal");
          await Bun.sleep(10_000);
          slept = await callToEnd("sleep_machine", { machine: machineName });
        }
        logIt(`sleep_machine took ${seconds(tSleep)}`);
        expect(slept.isError).toBe(false);
        expect(slept.text).toStartWith(`Put ${machineName} to sleep. It is asleep at size small.`);

        const tResize = Date.now();
        const resized = await callToEnd("resize_machine", { machine: machineName, size: "default" });
        logIt(`resize_machine took ${seconds(tResize)}`);
        expect(resized.isError).toBe(false);
        expect(resized.text).toStartWith(
          `Resized ${machineName} to default. It is asleep at size small, and takes size default at its next wake.`,
        );

        const tWake = Date.now();
        const woken = await callToEnd("wake_machine", { machine: machineName, force: true });
        logIt(`wake_machine took ${seconds(tWake)}`);
        expect(woken.isError).toBe(false);
        expect(woken.text).toStartWith(`Woke ${machineName}. It is awake at size default.`);

        const tDelete = Date.now();
        const deleted = await callToEnd("delete_machine", { machine: machineName, discard: true });
        logIt(`delete_machine took ${seconds(tDelete)}`);
        expect(deleted).toEqual({ isError: false, text: `Deleted ${machineName}.` });
        created = false;
        expect(JSON.parse((await mcp.call("list_machines")).text).machines).toEqual([]);

        const everything = [...answers, ...logLines].join("\n");
        expect(everything).not.toContain(marker);
        expect(everything).not.toContain("_modal_connect_token");
      } catch (err) {
        // Logged first, so a failing sweep below can't hide why the test failed.
        logIt(`failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        if (created && mcp !== null) {
          await mcp.call("delete_machine", { machine: machineName, discard: true }).catch(() => null);
        }
        try {
          runningService?.stop();
          await keychain.delete(secretKeys.adminToken()).catch(() => {});
          const leftId = new StateStore(stateDir).load().machines[0]?.id;
          if (leftId !== undefined) {
            await keychain.delete(secretKeys.machineSecret(leftId)).catch(() => {});
            await keychain.delete(secretKeys.upstreamToken(leftId)).catch(() => {});
          }
          rmSync(dir, { recursive: true, force: true });
        } finally {
          // The sweep runs even when the cleanup above throws, so no sandbox outlives the run.
          const swept = await python<{ before: number; after: number }>(SWEEP);
          logIt(`teardown sweep: before=${swept.before} after=${swept.after}`);
          expect(swept.after).toBe(0);
        }
      }
    },
    1_500_000,
  );
});
