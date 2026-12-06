/**
 * The daemon's entry point. init.sh runs it as the user t3 and restarts it when it exits (§7.2).
 * bun run build:daemon bundles it into modal/sandbox/daemon.mjs, which the machine image copies.
 */
import { readFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import { createHeartbeat } from "./heartbeat.ts";
import { createIdle } from "./idle.ts";
import { createProjects } from "./projects.ts";
import { createProvisioner } from "./provision.ts";
import { loadRestored, sandboxStart } from "./restored.ts";
import { createRestarter, KILL_AFTER_MS, START_TIMEOUT_MS } from "./restart.ts";
import { createDaemon } from "./server.ts";
import { createSleeper, ROLLOVER_FORCED_MS } from "./sleep.ts";
import { createT3Projects } from "./t3projects.ts";
import { createT3Terminals } from "./t3terminals.ts";
import { createTerminalCommands } from "./terminals.ts";

const PORT = 3774;
/** The idle tracker looks at T3 and the CPU this often. */
const TICK_MS = 5_000;
const NAMES = ["T3MODAL_MACHINE_ID", "T3MODAL_MACHINE_SECRET", "T3MODAL_CONTROLLER_URL", "MODAL_SANDBOX_ID"] as const;

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

const missing = NAMES.filter((name) => !process.env[name]);
if (missing.length > 0) {
  log(`missing ${missing.join(", ")}, exiting`);
  process.exit(1);
}
const env = Object.fromEntries(NAMES.map((name) => [name, process.env[name]!])) as Record<(typeof NAMES)[number], string>;

const home = homedir();
const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const restoredPath = join(home, ".t3modal", "restored.json");
// A daemon restart on a restored sandbox keeps the restored sandbox id and start time (§4.4).
const savedRestore = loadRestored(restoredPath, bootId);
const sandboxId = savedRestore?.sandboxId ?? env.MODAL_SANDBOX_ID;
// Every rollover check counts from this, so a daemon restart never makes the machine look younger (§9.6).
const startedAt = sandboxStart({
  saved: savedRestore,
  env: process.env.T3MODAL_STARTED_AT,
  now: Date.now(),
  uptimeMs: Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000,
});
const configPath = join(home, ".t3modal", "config.json");
const dbPath = join(home, ".t3", "userdata", "statev2.sqlite");
const idle = createIdle({
  clock: Date.now,
  monotonic: () => performance.now(),
  t3Url: "http://127.0.0.1:3773",
  configPath,
  dbPath,
  readProcStat: () => readFileSync("/proc/stat", "utf8"),
  cpuCount: availableParallelism(),
  keepAwakePath: join(home, ".t3modal", "keep-awake-until"),
  bootId,
  startedAt,
  log,
});

const restarter = createRestarter({
  stateDir: join(home, ".t3modal"),
  pollMs: 100,
  settleMs: 500,
  killAfterMs: KILL_AFTER_MS,
  giveUpMs: 5_000,
  startTimeoutMs: START_TIMEOUT_MS,
  log,
});

// Records T3's terminal commands before each sleep and reruns them after a fresh boot (§4.4).
const terminalCommands = createTerminalCommands({
  recordPath: join(home, ".t3modal", "terminals.json"),
  configPath,
  bootId,
  // The controller's setting for this fresh boot. A memory restore keeps the variable from it (§4.4).
  rerunCommandsEnv: process.env.T3MODAL_RERUN_COMMANDS,
  procRoot: "/proc",
  t3: createT3Terminals({ t3Url: "http://127.0.0.1:3773", t3Bin: join(home, ".local", "bin", "t3"), home, log }),
  clock: Date.now,
  log,
});

const sleeper = createSleeper({
  controllerUrl: env.T3MODAL_CONTROLLER_URL,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId,
  secret: env.T3MODAL_MACHINE_SECRET,
  clock: Date.now,
  monotonic: () => performance.now(),
  configPath,
  stateDir: join(home, ".t3modal"),
  sequencePath: join(home, ".t3modal", "sleep-sequence"),
  dbPath,
  idle,
  stopAndHold: restarter.stopAndHold,
  releaseAndStart: restarter.releaseAndStart,
  terminals: terminalCommands,
  log,
});

const provisioner = createProvisioner({
  home,
  sourceDir: "/opt/t3modal",
  t3Bin: join(home, ".local", "bin", "t3"),
  // init.sh runs node with the bundle's path. Read now, since provisioning may replace the file.
  runningBundle: readFileSync(process.argv[1]!),
  installUrl: "https://t3.codes/install.sh",
  restartT3: restarter.restart,
  log,
});

const projects = createProjects({
  home,
  t3: createT3Projects({ t3Url: "http://127.0.0.1:3773", t3Bin: join(home, ".local", "bin", "t3"), home, log }),
  beginMaintenance: sleeper.beginMaintenance,
  untilForcedRollover: () => idle.startedAt() + ROLLOVER_FORCED_MS - Date.now(),
  log,
});

const server = createDaemon({
  secret: env.T3MODAL_MACHINE_SECRET,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId,
  startedAt,
  restoredPath,
  bootId,
  clock: Date.now,
  log,
  idle,
  sleeper,
  provisioner,
  restartT3: restarter.restart,
  projects,
  restartSelf: () => {
    log("exiting, so init.sh starts the daemon provisioning installed");
    process.exit(0);
  },
  // Tells the controller after sending 200, retrying once on 409 if started() hasn't committed yet.
  onRestored: (newSandboxId) => {
    heartbeat.moveTo(newSandboxId);
    void heartbeat.beatRestored();
  },
});
server.listen(PORT, "0.0.0.0", () => log(`listening on ${PORT}`));

const heartbeat = createHeartbeat({
  controllerUrl: env.T3MODAL_CONTROLLER_URL,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId,
  secret: env.T3MODAL_MACHINE_SECRET,
  clock: Date.now,
  log,
  schedule: idle.schedule,
});
heartbeat.start();

// One tick at a time, so a slow T3 check never overlaps the next tick.
async function loop(): Promise<void> {
  await sleeper.tick().catch((e: unknown) => log(`tick failed: ${e instanceof Error ? e.message : String(e)}`));
  setTimeout(loop, TICK_MS);
}
void loop();
// After a fresh boot, the commands recorded before the last sleep run again in T3's terminals.
void terminalCommands.rerunAfterBoot().catch((e: unknown) => log(`rerunning terminal commands failed: ${e instanceof Error ? e.message : String(e)}`));
