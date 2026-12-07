/** Types and constants shared by the laptop service and the daemon. */

/** The tag key the controller puts on every sandbox, with the machine id as its value (implementation.md §6.4). */
export const SANDBOX_TAG: string = "t3modal";

/** The machine sizes t3modal offers (implementation.md §13). */
export type Size = "small" | "default" | "large";

/** Power states reported by the controller (implementation.md §6.2). */
export type ControllerPower = "starting" | "running" | "stopping" | "stopped";

/** Power states shown by the laptop service (implementation.md §9). */
export type MachinePower = "unknown" | "starting" | "running" | "standby" | "stopping" | "stopped" | "missing";

/** A Modal connect URL and its connect token for one sandbox port (ADR 0003). */
export type Endpoint = {
  url: string;
  token: string;
};

/** The two connect endpoints created for a running sandbox. */
export type MachineEndpoints = {
  t3: Endpoint;
  daemon: Endpoint;
};

/** One saved disk snapshot recorded on the controller and mirrored locally (§6.2). */
export type ImageRecord = {
  id: string;
  kind: "sleep" | "checkpoint";
  takenAt: number;
};

/** A sleep the controller committed: the daemon's sequence for it, and whether the laptop acked a capture. */
export type LastSleep = { sequence: number; acked: boolean };

/** Controller view of one machine from GET /machines/{id}, GET /machines, wake, endpoints and terminate. */
export type ControllerMachine = {
  id: string;
  name: string;
  size: Size;
  power: ControllerPower;
  sandboxId: string | null;
  endpoints: MachineEndpoints | null;
  images: ImageRecord[];
  failedImages: ImageRecord[];
  restoredFromPrevious: boolean;
  stoppedAt: number;
  error: string | null;
  lastHeartbeatAt: number;
  nextDueAt: number | null;
  keepAwakeUntil: number;
  memoryFallbacks: number;
  /** Sleeps in a row that saved nothing, takeovers included. Absent from controllers before revision 30. */
  sleepFailures?: number;
  /** When a running machine rolls over at the latest, ms since epoch, or null if it isn't running (§9.6). Absent from older controllers. */
  rolloverAt?: number | null;
  startedAt?: number;
  pendingSize?: Size | null;
  /** The sequence of the last committed sleep and whether the laptop acked its capture (§10.4). */
  lastSleep?: LastSleep | null;
  lastSleepOpId?: string | null;
  t3Version?: string;
  /** Whether a fresh boot reruns the recorded terminal commands (§4.4). Absent from older controllers. */
  rerunCommands?: boolean;
};

/** A machine's settings, as PUT /machines/{id}/settings takes them (§6.3). */
export type MachineSettings = { rerunCommands: boolean };

/** Status of a long-running controller operation from GET /ops/{opId} (§6.3). */
export type ControllerOp = {
  id: string;
  kind: "create" | "wake" | "sleep" | "checkpoint";
  machineId: string;
  status: "running" | "done" | "failed";
  error: string | null;
  startedAt?: number;
  endedAt?: number;
  mode?: "disk" | "memory";
  wakeOpId?: string | null;
  wakeSkipped?: string;
};

/** Response from POST /machines (§6.3). The only controller response that carries machineSecret. */
export type CreateMachineResponse = {
  id: string;
  opId: string;
  machineSecret: string;
};

/** Response from POST /machines/{id}/wake: already running (200) or operation id (202). */
export type WakeMachineResponse =
  | { status: "running"; machine: ControllerMachine }
  | { status: "starting"; opId: string };

/** Response from GET /version (§6.3). */
export type ControllerVersion = {
  revision: string;
  modal: string;
};

/** Per-machine spending entry from GET /usage (§6.3). */
export type UsageMachine = {
  id: string;
  name: string | null;
  deleted: boolean;
  costByDay: Record<string, number>;
  reportedUsd: number;
  estimatedUsd: number;
};

/** Response from GET /usage (§6.3). */
export type UsageReport = {
  statsUntil: number | null;
  machines: UsageMachine[];
  totalUsd: number;
  /** The controller's own cost through yesterday, from Modal's daily bill. Null when the bill can't be read or has no row yet. Absent from a controller before revision 26. */
  controllerUsd?: number | null;
};

/** Response from GET /budget and PUT /budget (§6.3). */
export type BudgetReport = {
  monthlyUsd: number;
  spentUsd: number;
  blockedAt: number | null;
};

/** Provisioning metadata reported by the daemon in GET /status (§7.4). */
export type DaemonProvisioned = {
  t3Version: string;
  revision: string;
};

/** Daemon phases reported in GET /status (§7.3). */
export type DaemonPhase = "active" | "standby" | "draining" | "quiescing" | "stopping";

/** The drain the daemon is in, from GET /status (§9.3). */
export type DaemonDrain = {
  sequence: number;
  mode: "memory" | "disk";
  wakeAfter: boolean;
  startedAt: number;
  deadlineAt: number;
  acked: boolean;
};

/** Response from the daemon's GET /status, POST /activity and POST /keep-awake (§7.3). */
export type DaemonStatus = {
  machineId: string;
  sandboxId: string;
  phase: DaemonPhase;
  startedAt: number;
  busy: boolean;
  cpuBusy: boolean;
  agentsUnknown: boolean;
  workingThreads: number;
  workingSubagents: number;
  waitingThreads: number;
  keepAwakeForever: boolean;
  keepAwakeSecs: number;
  idleSecs: number;
  nextDueAt: number | null;
  workDue: boolean;
  provisioned: DaemonProvisioned | null;
  /** The drain in progress, or null. Absent from daemons that don't report it. */
  drain?: DaemonDrain | null;
};

/** Response from the daemon's POST /provision (§7.4). */
export type ProvisionAnswer = {
  environmentId: string;
  upstreamToken?: string;
};

/** Response from T3's GET /.well-known/t3/environment (§9.2). */
export type T3EnvironmentDescriptor = {
  environmentId: string;
};
