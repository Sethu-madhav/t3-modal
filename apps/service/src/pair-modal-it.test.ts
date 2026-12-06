/**
 * Real-Modal integration test for issue #27: pairs a scripted T3 Code with a machine's proxy and
 * chats over its WebSocket, against the deployed t3modal-controller-it app. Then it makes the same
 * calls straight through the connect URL, to show what Modal and T3 really send there.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/pair-modal-it.test.ts --timeout 900000
 * Never prints a token, a code, a ticket or a connect URL. Logs only facts and timings. Always stops
 * t3modal-controller-it and ends any remaining sandboxes on teardown.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { buildConnectUrl } from "./daemon/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONTROLLER_DIR = join(REPO_ROOT, "modal/controller");
const T3_VERSION = process.env.T3MODAL_IT_T3_VERSION || "0.1.10";
const RUN_IT = process.env.T3MODAL_IT === "1";
const ORIGIN = "t3code://app";
/** The parameters T3 Code 0.1.10 puts on its RPC socket, beside the ticket. */
const SOCKET_PARAMS = { connectionMethod: "direct", orchestrationProtocol: "2", frameParts: "1" };
const MODAL_COOKIE = /(^|,\s*)_modal_connect_token=/i;

type DeployedItController = { url: string; appId: string };

function logIt(msg: string): void {
  console.log(`[pair-it] ${msg}`);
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

/** Every Set-Cookie value of an answer. */
function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

/**
 * Opens a socket, sends server.getConfig and resolves with the raw text of every frame until its
 * Exit arrives. It answers T3's pings as T3 Code does.
 */
async function getConfigOver(url: string, headers: Record<string, string>): Promise<{ frames: string[]; exit: unknown }> {
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  const frames: string[] = [];
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no Exit for server.getConfig within 30 s")), 30_000);
      ws.onopen = () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "server.getConfig", payload: {}, headers: [] }));
      ws.onmessage = (event) => {
        const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
        frames.push(text);
        let message: { _tag?: unknown; requestId?: unknown; exit?: unknown };
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (message._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (message._tag === "Exit" && message.requestId === "1") {
          clearTimeout(timer);
          resolve({ frames, exit: message.exit });
        }
      };
      ws.onclose = (event) => {
        clearTimeout(timer);
        reject(new Error(`the socket closed with ${event.code} before getConfig answered`));
      };
    });
  } finally {
    ws.onclose = null;
    ws.close();
  }
}

/** Opens a socket from T3 Code's origin, with promises for its open and its close code. */
function openSocket(url: string): { ws: WebSocket; opened: Promise<void>; closed: Promise<number> } {
  const ws = new WebSocket(url, { headers: { Origin: ORIGIN } } as unknown as string[]);
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("close", () => reject(new Error("the socket closed before it opened")), { once: true });
  });
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
  return { ws, opened, closed };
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

describe("real-Modal pairing and chat through the proxy", () => {
  test.skipIf(!RUN_IT)(
    "a scripted T3 Code pairs with a machine's proxy, gets the config over its socket, and loses it on revoke",
    async () => {
      const stateDir = mkdtempSync(join(tmpdir(), "t3modal-it-state-"));
      const keychainService = `dev.t3modal.it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const machineName = `pair-it-${randomBytes(3).toString("hex")}`;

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
        // Service log lines can name a machine, never a token. They go through the same redaction as the rest.
        runningService = await startService({ env, log: (l) => logIt(`service: ${l}`), notify: () => {} });
        const cliEnv: Record<string, string> = { T3MODAL_STATE_DIR: stateDir };

        // 1. Create prints and copies a pairing link to the machine's proxy.
        const tCreate = Date.now();
        const createIo = makeIo();
        const createCopied: string[] = [];
        const createCode = await runCli(["create", machineName, "--size", "small", "--t3-version", T3_VERSION, "--force"], {
          env: cliEnv,
          io: createIo.io,
          clipboard: async (text) => void createCopied.push(text),
        });
        logIt(`create exited ${createCode} in ${since(tCreate)}`);
        if (createCode !== 0) throw new Error(`create failed: ${createIo.stderr()}`);
        const record = new StateStore(stateDir).load().machines[0]!;
        createdId = record.id;
        const base = `http://127.0.0.1:${record.port}`;
        const linkPattern = new RegExp(`${base.replaceAll(".", "\\.")}/pair#token=([A-Za-z0-9_-]{43})`);
        expect(linkPattern.test(createIo.stdout())).toBe(true);
        expect(createCopied).toHaveLength(1);
        expect(linkPattern.test(createCopied[0]!)).toBe(true);

        // 2. pair makes a new link and hands it to the clipboard. The create's link stays unused.
        const pairIo = makeIo();
        const copied: string[] = [];
        expect(
          await runCli(["pair", machineName], { env: cliEnv, io: pairIo.io, clipboard: async (text) => void copied.push(text) }),
        ).toBe(0);
        expect(copied).toHaveLength(1);
        const code = linkPattern.exec(copied[0]!)![1]!;

        // 3. T3 Code's sequence through the proxy.
        const proxyCookies: string[] = [];
        const tDescriptor = Date.now();
        const descriptorRes = await fetch(`${base}/.well-known/t3/environment`, { headers: { Origin: ORIGIN } });
        proxyCookies.push(...setCookies(descriptorRes));
        expect(descriptorRes.status).toBe(200);
        expect(descriptorRes.headers.get("access-control-allow-origin")).toBe(ORIGIN);
        const descriptor = (await descriptorRes.json()) as { environmentId: string; label: string };
        expect(descriptor.label).toBe(machineName);
        expect(descriptor.environmentId).toBe(record.environmentId!);
        logIt(`proxy descriptor in ${since(tDescriptor)}`);

        const tExchange = Date.now();
        const exchangeRes = await fetch(`${base}/oauth/token`, {
          method: "POST",
          headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: code,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
          }),
        });
        proxyCookies.push(...setCookies(exchangeRes));
        expect(exchangeRes.status).toBe(200);
        const proxyToken = ((await exchangeRes.json()) as { access_token: string }).access_token;
        logIt(`token exchange in ${since(tExchange)}`);
        const auth = { Origin: ORIGIN, Authorization: `Bearer ${proxyToken}` };

        const tSession = Date.now();
        const sessionRes = await fetch(`${base}/api/auth/session`, { headers: auth });
        proxyCookies.push(...setCookies(sessionRes));
        expect(sessionRes.status).toBe(200);
        expect(((await sessionRes.json()) as { authenticated: boolean }).authenticated).toBe(true);
        logIt(`proxy session in ${since(tSession)}`);

        const tTicket = Date.now();
        const ticketRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers: auth });
        proxyCookies.push(...setCookies(ticketRes));
        expect(ticketRes.status).toBe(200);
        const ticket = ((await ticketRes.json()) as { ticket: string }).ticket;
        logIt(`proxy ticket in ${since(tTicket)}`);

        const tSocket = Date.now();
        const proxySocketUrl = `ws://127.0.0.1:${record.port}/ws?${new URLSearchParams({ ...SOCKET_PARAMS, wsTicket: ticket })}`;
        const viaProxy = await getConfigOver(proxySocketUrl, { Origin: ORIGIN });
        expect((viaProxy.exit as { _tag?: string })._tag).toBe("Success");
        expect(viaProxy.frames.some((frame) => frame.includes("directEndpoints"))).toBe(false);
        logIt(`proxy socket getConfig in ${since(tSocket)}`);
        expect(proxyCookies.some((cookie) => MODAL_COOKIE.test(cookie))).toBe(false);

        // 4. The same calls straight through the connect URL, to show what Modal and T3 really send.
        const upstream = await runningService.runtime.t3Upstream(record.id);
        const directDescriptor = await fetch(buildConnectUrl(upstream.endpoint, "/.well-known/t3/environment"));
        const directSession = await fetch(buildConnectUrl(upstream.endpoint, "/api/auth/session"), {
          headers: { Authorization: `Bearer ${upstream.upstreamToken}` },
        });
        const directTicketRes = await fetch(buildConnectUrl(upstream.endpoint, "/api/auth/websocket-ticket/rpc"), {
          method: "POST",
          headers: { Authorization: `Bearer ${upstream.upstreamToken}` },
        });
        expect(directTicketRes.status).toBe(200);
        const directAnswers = { descriptor: directDescriptor, session: directSession, ticket: directTicketRes };
        const cookieOn = Object.entries(directAnswers).map(([name, res]) => `${name}=${setCookies(res).some((c) => MODAL_COOKIE.test(c))}`);
        const modalSetsCookie = Object.values(directAnswers).some((res) => setCookies(res).some((c) => MODAL_COOKIE.test(c)));
        logIt(`direct: Modal sent a _modal_connect_token Set-Cookie = ${modalSetsCookie} (${cookieOn.join(", ")})`);
        // Without this, the proxy's check that no answer carries the cookie would prove nothing.
        expect(modalSetsCookie).toBe(true);
        const directTicket = ((await directTicketRes.json()) as { ticket: string }).ticket;
        // Without frameParts, as the proxy itself asks, so every frame comes whole.
        const directParams = new URLSearchParams({ connectionMethod: "direct", orchestrationProtocol: "2", wsTicket: directTicket });
        const directSocketUrl = new URL(buildConnectUrl(upstream.endpoint, `/ws?${directParams}`));
        directSocketUrl.protocol = directSocketUrl.protocol === "https:" ? "wss:" : "ws:";
        const direct = await getConfigOver(directSocketUrl.toString(), {});
        expect((direct.exit as { _tag?: string })._tag).toBe("Success");
        const t3SendsDirectEndpoints = direct.frames.some((frame) => frame.includes("directEndpoints"));
        logIt(`direct: T3's getConfig held directEndpoints = ${t3SendsDirectEndpoints}`);
        // Without this, the proxy's check that no frame carries directEndpoints would prove nothing.
        expect(t3SendsDirectEndpoints).toBe(true);

        // 5. Revoke closes the open socket with 1008, and the token stops working.
        const ticket2 = ((await (await fetch(`${base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers: auth })).json()) as {
          ticket: string;
        }).ticket;
        const held = openSocket(`ws://127.0.0.1:${record.port}/ws?${new URLSearchParams({ ...SOCKET_PARAMS, wsTicket: ticket2 })}`);
        await held.opened;
        const revokeIo = makeIo();
        expect(await runCli(["pair", machineName, "--revoke"], { env: cliEnv, io: revokeIo.io })).toBe(0);
        expect(revokeIo.stdout()).toBe(`Removed 1 pairing from ${machineName}. Each T3 Code install must pair again.\n`);
        expect(await held.closed).toBe(1008);
        expect((await fetch(`${base}/api/auth/session`, { headers: auth })).status).toBe(401);

        // 6. Delete stops the proxy and clears its Keychain entry.
        const tDel = Date.now();
        const delIo = makeIo();
        const delCode = await runCli(["delete", machineName], { env: cliEnv, io: delIo.io });
        logIt(`delete exited ${delCode} in ${since(tDel)}`);
        if (delCode !== 0) throw new Error(`delete failed: ${delIo.stderr()}`);
        await expect(fetch(`${base}/.well-known/t3/environment`)).rejects.toThrow();
        expect(await keychain.get(secretKeys.proxyTokens(record.id))).toBeNull();
      } catch (err) {
        failure = err;
      }

      runningService?.stop();
      await keychain.delete(secretKeys.adminToken()).catch(() => {});
      if (createdId !== null) {
        for (const key of [secretKeys.machineSecret(createdId), secretKeys.upstreamToken(createdId), secretKeys.proxyTokens(createdId)]) {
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
