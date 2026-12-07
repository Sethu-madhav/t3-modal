/**
 * Foreground laptop service runner invoked by launchd or `t3modal service`
 * (implementation.md §8.1, §8.2, §8.5).
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Accounts, type ExpiryTimers } from "./accounts/index.ts";
import { startLocalApi, type LocalApiServer } from "./api/index.ts";
import { ControllerCloud, type Cloud } from "./cloud/index.ts";
import { HttpDaemonClient, type DaemonClient, type ProjectsDaemon } from "./daemon/index.ts";
import { Projects } from "./projects/index.ts";
import type { GitHubClient } from "./github/index.ts";
import { BunKeychain, DEFAULT_KEYCHAIN_SERVICE, secretKeys, type SecretStore } from "./keychain/index.ts";
import { MachineRuntime } from "./machines/index.ts";
import { Notices, serviceNotifier, type Notifier } from "./notices/index.ts";
import { captureMachine } from "./proxy/capture.ts";
import { readCapture, readCaptureSequence, removeCapture } from "./proxy/capture-store.ts";
import { ProxyHub } from "./proxy/hub.ts";
import { ProxyTokens } from "./proxy/tokens.ts";
import {
  DEFAULT_API_PORT,
  ensureApiToken,
  resolveServiceConfig,
  StateStore,
  writeAtomic,
} from "./state/index.ts";

export type RunningService = {
  readonly port: number;
  readonly stateDir: string;
  readonly runtime: MachineRuntime;
  stop(): void;
};

export type StartServiceOptions = {
  env?: Record<string, string | undefined>;
  secrets?: SecretStore;
  cloud?: Cloud;
  daemon?: DaemonClient;
  /** The daemon's project routes. Defaults to the HTTP client the service uses for daemons. */
  projectsDaemon?: ProjectsDaemon;
  /** For tests only, to answer GitHub's GET /user locally. The service never reads it from env. */
  github?: GitHubClient;
  log?: (line: string) => void;
  /** Shows each notice. Defaults to macOS notifications plus the log. Tests pass a fake. */
  notify?: Notifier;
  /** The timers for the daily GitHub expiry check and the 15-minute budget check. Tests pass their own. */
  timers?: ExpiryTimers;
};

const BUDGET_CHECK_MS = 15 * 60_000;

const defaultTimers: ExpiryTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export function resolveStateDir(env: Record<string, string | undefined> = process.env): string {
  const custom = env.T3MODAL_STATE_DIR?.trim();
  if (custom) {
    return custom;
  }
  return join(homedir(), ".t3modal");
}

export function resolveCliApiPort(stateDir: string, env: Record<string, string | undefined> = process.env): number {
  if (env.T3MODAL_API_PORT !== undefined && env.T3MODAL_API_PORT.trim() !== "") {
    return resolveServiceConfig({ machines: [], retiredPorts: [] }, env).apiPort;
  }
  const portFile = join(stateDir, "api-port");
  if (existsSync(portFile)) {
    const raw = readFileSync(portFile, "utf8").trim();
    if (/^[0-9]+$/.test(raw)) {
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        return parsed;
      }
    }
  }
  const state = new StateStore(stateDir).load();
  return state.apiPort ?? DEFAULT_API_PORT;
}

export async function startService(opts: StartServiceOptions = {}): Promise<RunningService> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => process.stderr.write(`[t3modal] ${line}\n`));
  const stateDir = resolveStateDir(env);
  const stateStore = new StateStore(stateDir);
  const state = stateStore.load();
  const config = resolveServiceConfig(state, env);
  const apiToken = ensureApiToken(stateDir);

  const keychainService = env.T3MODAL_KEYCHAIN_SERVICE?.trim() || DEFAULT_KEYCHAIN_SERVICE;
  const secrets = opts.secrets ?? new BunKeychain(keychainService);

  let cloud = opts.cloud;
  if (cloud === undefined) {
    if (config.controllerUrl === null) {
      throw new Error("controllerUrl is not configured in state.json or T3MODAL_CONTROLLER_URL");
    }
    const adminToken = await secrets.get(secretKeys.adminToken());
    if (adminToken === null || adminToken.trim() === "") {
      throw new Error(`admin token not found in Keychain service ${keychainService}`);
    }
    cloud = new ControllerCloud({ baseUrl: config.controllerUrl, adminToken });
  }

  const notices = new Notices({
    path: join(stateDir, "notices.json"),
    notify: opts.notify ?? serviceNotifier({ env, log }),
    log,
  });
  const timers = opts.timers ?? defaultTimers;

  const httpDaemon = new HttpDaemonClient();
  const daemon = opts.daemon ?? httpDaemon;
  const runtime = new MachineRuntime({
    cloud,
    daemon,
    secrets,
    stateStore,
    defaultT3Version: config.t3Version,
    log,
    onControllerPoll: (machines) => notices.observeMachines(machines),
    // Each drain refreshes the capture in ~/.t3modal/captures (§10.4).
    captures: {
      run: (req) => captureMachine({ ...req, stateDir, log }),
      sequence: (machineId) => readCaptureSequence(stateDir, machineId),
      remove: (machineId) => removeCapture(stateDir, machineId),
    },
  });

  const accounts = new Accounts({ cloud, log, stateStore, notices, ...(opts.github ? { github: opts.github } : {}) });
  const projects = new Projects({ runtime, daemon: opts.projectsDaemon ?? httpDaemon, log });
  // One proxy per machine, each on the machine's own port, for T3 Code (§10.2).
  const proxies = new ProxyHub({
    list: () => stateStore.load().machines.map(({ id, name, port }) => ({ id, name, port })),
    machines: runtime,
    tokens: new ProxyTokens({ secrets, log }),
    // A sleeping machine's proxy answers T3 Code from its capture (§10.4).
    captures: { read: (machineId) => readCapture(stateDir, machineId) },
    log,
  });
  proxies.sync();
  const server: LocalApiServer = startLocalApi({ runtime, accounts, projects, proxies, apiToken, port: config.apiPort, log });
  const portFile = join(stateDir, "api-port");
  writeAtomic(portFile, `${server.port}\n`, 0o600);

  // Best-effort initial sync before starting periodic polling.
  try {
    await runtime.pollControllerOnce();
  } catch (err) {
    log(`initial controller sync failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  runtime.startPolling();
  const stopExpiryChecks = accounts.startExpiryChecks(timers);
  let stopped = false;
  const budgetCloud = cloud;
  const checkBudget = () => {
    budgetCloud
      .budget()
      .then((report) => {
        if (!stopped) {
          notices.observeBudget(report);
        }
      })
      // A fixed line, since the controller's error text could hold a URL or a token.
      .catch(() => log("budget check failed, so budget notices wait for the next check"));
  };
  checkBudget();
  const budgetTimer = timers.setInterval(checkBudget, BUDGET_CHECK_MS);

  return {
    port: server.port,
    stateDir,
    runtime,
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      runtime.stopPolling();
      stopExpiryChecks();
      timers.clearInterval(budgetTimer);
      server.stop();
      proxies.stop();
      try {
        rmSync(portFile, { force: true });
      } catch {
        // Ignore cleanup failure on shutdown.
      }
    },
  };
}

/** Runs the service in the foreground until SIGINT or SIGTERM. */
export async function runServiceUntilSignal(opts: StartServiceOptions = {}): Promise<void> {
  let running: RunningService | null = null;
  let signalReceived = false;
  let resolveDone: (() => void) | null = null;

  const shutdown = () => {
    signalReceived = true;
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    running?.stop();
    resolveDone?.();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    running = await startService(opts);
  } catch (err) {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    throw err;
  }

  if (signalReceived) {
    running.stop();
    return;
  }

  const log = opts.log ?? ((line: string) => process.stderr.write(`[t3modal] ${line}\n`));
  log(`service listening on 127.0.0.1:${running.port}`);

  await new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
}
