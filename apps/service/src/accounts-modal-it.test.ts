/**
 * Real-Modal integration test for issue #31: `t3modal accounts claude` and `t3modal accounts github`
 * store their credentials with the deployed t3modal-controller-it through the laptop service.
 *
 * It creates no machine. The machine side is covered by the controller ITs from #16 and #17.
 * The tokens are placeholders, so a real Claude sign-in and a private-repo clone are not checked.
 * GitHub's GET /user is answered by a local fake. The test checks that the controller under test
 * is t3modal-controller-it before it writes anything, so its throwaway Secrets are
 * t3modal-claude-it and t3modal-github-it, never t3modal-claude or t3modal-github. It deletes them
 * in a finally block and checks that they are gone.
 *
 * Opt-in: T3MODAL_IT=1 bun test apps/service/src/accounts-modal-it.test.ts --timeout 900000
 * Never prints tokens or connect URLs.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliIo } from "./cli/index.ts";
import { GitHubClient } from "./github/index.ts";
import { BunKeychain, secretKeys } from "./keychain/index.ts";
import { startService, type RunningService } from "./service.ts";
import { StateStore } from "./state/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CONTROLLER_DIR = join(REPO_ROOT, "modal/controller");
const RUN_IT = process.env.T3MODAL_IT === "1";
const APP_NAME = "t3modal-controller-it";
const THROWAWAY_SECRETS = ["t3modal-claude-it", "t3modal-github-it"];

function logIt(msg: string): void {
  console.log(`[accounts-it] ${msg}`);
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
import json, os, secrets, subprocess, sys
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

const SECRETS_PRESENT = `
import json, sys
import modal
names = {s.info().name for s in modal.Secret.objects.list()}
print(json.dumps({n: n in names for n in sys.argv[1:]}))
`;

const DELETE_SECRETS = `
import json, sys
import modal
for n in sys.argv[1:]:
    modal.Secret.objects.delete(n, allow_missing=True)
names = {s.info().name for s in modal.Secret.objects.list()}
print(json.dumps({n: n in names for n in sys.argv[1:]}))
`;

const SWEEP = `
import json, sys, time
import modal
app_id = sys.argv[1]
modal.App.lookup("${APP_NAME}").stop()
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

describe("real-Modal accounts setup", () => {
  test.skipIf(!RUN_IT)(
    "accounts claude and accounts github store both credentials with t3modal-controller-it",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "t3modal-accounts-it-"));
      const stateDir = join(dir, "state");
      const bin = join(dir, "bin");
      const home = join(dir, "home");
      mkdirSync(bin);
      mkdirSync(home);
      const keychainService = `dev.t3modal.accounts-it.${process.pid}.${randomBytes(4).toString("hex")}`;
      const keychain = new BunKeychain(keychainService);
      const adminToken = randomBytes(32).toString("hex");
      const claudeToken = `sk-ant-oat01-placeholder-for-it-${randomBytes(8).toString("hex")}`;
      const githubToken = `github_pat_placeholder_for_it_${randomBytes(8).toString("hex")}`;

      const fakeGithub = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          if (req.headers.get("authorization") !== `Bearer ${githubToken}`) {
            return Response.json({ message: "Bad credentials" }, { status: 401 });
          }
          return Response.json(
            { id: 31, login: "t3modal-it", name: "t3modal IT" },
            { headers: { "github-authentication-token-expiration": "2027-12-01 00:00:00 UTC" } },
          );
        },
      });

      let deployed: { url: string; appId: string } | null = null;
      let service: RunningService | null = null;
      try {
        const tDeploy = Date.now();
        deployed = await python<{ url: string; appId: string }>(DEPLOY, [], `${adminToken}\n`);
        logIt(`controller deployed in ${((Date.now() - tDeploy) / 1000).toFixed(1)} s`);
        // The guard: write nothing unless the controller under test is the IT app.
        if (!/--t3modal-controller-it-api[.-]/.test(deployed.url)) {
          throw new Error("the controller under test is not t3modal-controller-it, so the test writes nothing");
        }

        await keychain.set(secretKeys.adminToken(), adminToken);
        service = await startService({
          notify: () => {}, // An IT run must never show a macOS notification
          env: {
            T3MODAL_STATE_DIR: stateDir,
            T3MODAL_CONTROLLER_URL: deployed.url,
            T3MODAL_API_PORT: "0",
            T3MODAL_KEYCHAIN_SERVICE: keychainService,
          },
          github: new GitHubClient({ apiBaseUrl: `http://127.0.0.1:${fakeGithub.port}` }),
          log: (l) => logIt(`service: ${l}`),
        });

        writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(bin, "claude"), 0o755);
        const cliEnv = { PATH: bin, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), T3MODAL_STATE_DIR: stateDir };
        const answers = [claudeToken, githubToken];
        const prompt = async () => answers.shift() ?? "";

        const tClaude = Date.now();
        const claudeIo = makeIo();
        const claudeCode = await runCli(["accounts", "claude"], { env: cliEnv, io: claudeIo.io, prompt, stdinIsTTY: true });
        logIt(`accounts claude exited ${claudeCode} in ${((Date.now() - tClaude) / 1000).toFixed(1)} s`);
        expect(claudeIo.stderr()).toBe("");
        expect(claudeCode).toBe(0);

        const tGithub = Date.now();
        const githubIo = makeIo();
        const githubCode = await runCli(["accounts", "github"], { env: cliEnv, io: githubIo.io, prompt, stdinIsTTY: true });
        logIt(`accounts github exited ${githubCode} in ${((Date.now() - tGithub) / 1000).toFixed(1)} s`);
        expect(githubIo.stderr()).toBe("");
        expect(githubCode).toBe(0);
        expect(githubIo.stdout()).toContain("t3modal IT <31+t3modal-it@users.noreply.github.com>");
        expect(githubIo.stdout()).toContain("expires on 2027-12-01");

        const res = await fetch(`${deployed.url}/credentials`, { headers: { Authorization: `Bearer ${adminToken}` } });
        const listed = ((await res.json()) as { credentials: Array<{ kind: string; setAt: number }> }).credentials;
        expect(listed.map((c) => c.kind).sort()).toEqual(["claude", "github"]);
        for (const c of listed) {
          expect(c.setAt).toBeGreaterThanOrEqual(tClaude - 60_000);
        }
        expect(await python<Record<string, boolean>>(SECRETS_PRESENT, THROWAWAY_SECRETS)).toEqual({
          "t3modal-claude-it": true,
          "t3modal-github-it": true,
        });
        expect(new StateStore(stateDir).load().githubTokenExpiresAt).toBe(Date.UTC(2027, 11, 1));

        const output = [claudeIo.stdout(), claudeIo.stderr(), githubIo.stdout(), githubIo.stderr()].join("\n");
        expect(output).not.toContain(claudeToken);
        expect(output).not.toContain(githubToken);
      } finally {
        service?.stop();
        fakeGithub.stop(true);
        await keychain.delete(secretKeys.adminToken()).catch(() => {});
        rmSync(dir, { recursive: true, force: true });
        if (deployed !== null) {
          const sweep = await python<{ before: number; after: number }>(SWEEP, [deployed.appId]);
          logIt(`teardown sweep: before=${sweep.before} after=${sweep.after}`);
          const left = await python<Record<string, boolean>>(DELETE_SECRETS, THROWAWAY_SECRETS);
          logIt(`throwaway Secrets still present: ${JSON.stringify(left)}`);
          expect(sweep.after).toBe(0);
          expect(left).toEqual({ "t3modal-claude-it": false, "t3modal-github-it": false });
        }
      }
    },
    900_000,
  );
});
