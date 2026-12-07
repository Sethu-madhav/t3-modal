/**
 * Machine runtime: lifecycle orchestration (create, wake, delete), power state tracking,
 * in-memory-only connect endpoints, and adaptive 60 s / 5 s polling (implementation.md §9).
 */
import type {
  BudgetReport,
  ControllerMachine,
  DaemonPhase,
  DaemonProvisioned,
  DaemonStatus,
  Endpoint,
  MachineEndpoints,
  MachinePower,
  MachineSettings,
  Size,
  UsageReport,
} from "@t3modal/shared";
import {
  CloudError,
  ConflictError,
  ControllerTransportError,
  NotFoundError,
  redactSecrets,
  type Cloud,
} from "../cloud/index.ts";
import {
  DaemonBusyError,
  DaemonError,
  DaemonRestartingError,
  DaemonUnauthorizedError,
  SandboxEndedError,
  type DaemonClient,
  type DaemonTarget,
} from "../daemon/index.ts";
import { secretKeys, type SecretStore } from "../keychain/index.ts";
import { captureFreshness, type CaptureFreshness, type PendingCapture } from "../proxy/capture-store.ts";
import type { T3Upstream, UpstreamCheck } from "../proxy/index.ts";
import { machineAsleepMessage, machineStartingMessage, sleepRefusedSentence } from "../messages.ts";
import { DEFAULT_T3_VERSION, type LocalMachineRecord, type StateStore } from "../state/index.ts";

export const SETTLED_POLL_MS = 60_000;
export const TRANSITION_POLL_MS = 5_000;
export const DAEMON_POLL_MS = 5_000;
/** How long a capture has from the moment the laptop sees `draining` (§10.4). The daemon waits 30 s. */
export const CAPTURE_BUDGET_MS = 20_000;

const VALID_SIZES = new Set<Size>(["small", "default", "large"]);
const MACHINE_NAME_RE = /^[0-9a-z][0-9a-z-]{0,39}$/;
const T3_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;

const DEFAULT_BOOT_POLL_MS = 2_000;
const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const DEFAULT_STOP_WAIT_POLL_MS = 2_000;
const DEFAULT_STOP_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_SLEEP_WAIT_POLL_MS = 2_000;
const DEFAULT_SLEEP_WAIT_TIMEOUT_MS = 12 * 60_000;
const DEFAULT_WAKE_AFTER_GRACE_MS = 15_000;

export class MachineValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MachineValidationError";
    this.code = code;
  }
}

export class MachineNotFoundError extends Error {
  constructor(nameOrId: string) {
    super(`machine ${nameOrId} not found`);
    this.name = "MachineNotFoundError";
  }
}

/** The machine has no running sandbox, so T3 Code can't reach its T3 environment now. */
export class MachineAsleepError extends Error {
  readonly machineName: string;

  constructor(machineName: string) {
    super(machineAsleepMessage(machineName));
    this.name = "MachineAsleepError";
    this.machineName = machineName;
  }
}

/** The controller last said the machine is starting, so its T3 has no URLs yet. */
export class MachineStartingError extends Error {
  readonly machineName: string;

  constructor(machineName: string) {
    super(machineStartingMessage(machineName));
    this.name = "MachineStartingError";
    this.machineName = machineName;
  }
}

export class AgentWorkingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentWorkingError";
  }
}

export type MachineDaemonSummary = {
  phase: DaemonPhase;
  busy: boolean;
  workingThreads: number;
  workingSubagents: number;
  waitingThreads: number;
  agentsUnknown: boolean;
  idleSecs: number;
  keepAwakeForever: boolean;
  keepAwakeSecs: number;
  provisioned: DaemonProvisioned | null;
};

/** Safe external view of a machine for the local API and CLI. Never contains connect tokens or secrets. */
export type MachineView = {
  id: string;
  name: string;
  size: Size;
  pendingSize: Size | null;
  t3Version: string;
  power: MachinePower;
  port: number;
  localUrl: string;
  t3Url: string | null;
  environmentId: string | null;
  sandboxId: string | null;
  startedAt: number | null;
  stoppedAt: number;
  imageCount: number;
  error: string | null;
  memoryFallbacks: number;
  daemon: MachineDaemonSummary | null;
  /** Whether the capture on disk answers for the machine now, from the controller's last answer (§10.4). */
  capture: CaptureFreshness;
};

/** One capture the runtime asks for during a drain. */
export type CaptureRequest = {
  machine: { id: string; name: string };
  sequence: number;
  upstream: T3Upstream;
  deadlineAt: number;
  signal: AbortSignal;
};

/** The runtime's view of the captures on disk (§10.4). */
export type RuntimeCaptures = {
  /** Makes a capture and writes it as pending. The runtime acks, then commits or discards it. */
  run(req: CaptureRequest): Promise<PendingCapture>;
  /** The committed capture's sequence, or null when there is none that reads whole. */
  sequence(machineId: string): number | null;
  /** Deletes the machine's capture. */
  remove(machineId: string): void;
};

/** A resize set pendingSize on the controller, but draining the idle machine to apply it now failed. */
export class ResizeQueuedError extends Error {
  readonly code = "resize_queued";

  constructor(name: string, size: Size, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`The new size ${size} is queued for ${name} and applies at its next sleep. Draining it now failed: ${detail}`);
    this.name = "ResizeQueuedError";
  }
}

/**
 * A machine's settings, from GET and PUT /machines/:name/settings. starting is true while a boot is
 * under way, which keeps the setting it started with.
 */
export type SettingsView = { name: string; rerunCommands: boolean; starting: boolean };

export type ResizeView = MachineView & {
  wakeSkipped?: string;
};

export type CreateOptions = {
  name: string;
  size?: Size;
  t3Version?: string;
  force?: boolean;
};

export type WakeOptions = {
  force?: boolean;
  /**
   * false skips the daemon's `POST /activity` at the end of the wake. The proxy's wake passes it and
   * calls `activity` itself only for a call, so a refresh wake doesn't count as use (#30).
   */
  activity?: boolean;
};

export type DeleteOptions = {
  anyway?: boolean;
};

export type MachineRuntimeOptions = {
  cloud: Cloud;
  daemon: DaemonClient;
  secrets: SecretStore;
  stateStore: StateStore;
  defaultT3Version?: string;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  bootPollMs?: number;
  bootTimeoutMs?: number;
  stopWaitPollMs?: number;
  stopWaitTimeoutMs?: number;
  sleepWaitPollMs?: number;
  sleepWaitTimeoutMs?: number;
  wakeAfterGraceMs?: number;
  log?: (line: string) => void;
  /** Gets the machines from each controller poll, for notifications (§8.4). */
  onControllerPoll?: (machines: readonly ControllerMachine[]) => void;
  /** Captures each drain. Without it, no capture runs and every view says "none". */
  captures?: RuntimeCaptures;
};

export function validateMachineName(name: string): void {
  if (!MACHINE_NAME_RE.test(name)) {
    throw new MachineValidationError(
      "invalid_name",
      `machine name "${name}" must be 1 to 40 lowercase letters, digits and hyphens, not starting with a hyphen`,
    );
  }
}

export function validateMachineSize(size: string): Size {
  if (!VALID_SIZES.has(size as Size)) {
    throw new MachineValidationError("unknown_size", `unknown size "${size}", expected small, default or large`);
  }
  return size as Size;
}

export function validateT3Version(version: string): void {
  if (!T3_VERSION_RE.test(version)) {
    throw new MachineValidationError("invalid_t3_version", `t3Version "${version}" is not a valid version such as 0.1.10`);
  }
}

/** Each machine's connect URLs, which tells a listener when a machine's URLs appear or go. */
class EndpointMap extends Map<string, MachineEndpoints> {
  private readonly changed: (machineId: string, awake: boolean) => void;

  constructor(changed: (machineId: string, awake: boolean) => void) {
    super();
    this.changed = changed;
  }

  override set(machineId: string, endpoints: MachineEndpoints): this {
    const had = this.has(machineId);
    super.set(machineId, endpoints);
    if (!had) this.changed(machineId, true);
    return this;
  }

  override delete(machineId: string): boolean {
    const had = super.delete(machineId);
    if (had) this.changed(machineId, false);
    return had;
  }
}

export class MachineRuntime {
  private readonly cloud: Cloud;
  private readonly daemon: DaemonClient;
  private readonly secrets: SecretStore;
  private readonly stateStore: StateStore;
  private readonly defaultT3Version: string;
  private readonly clock: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly setTimer: (fn: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly bootPollMs: number;
  private readonly bootTimeoutMs: number;
  private readonly stopWaitPollMs: number;
  private readonly stopWaitTimeoutMs: number;
  private readonly sleepWaitPollMs: number;
  private readonly sleepWaitTimeoutMs: number;
  private readonly wakeAfterGraceMs: number;
  private readonly log: (line: string) => void;
  private readonly onControllerPoll: (machines: readonly ControllerMachine[]) => void;
  private readonly captures: RuntimeCaptures | null;
  private captureEnabled = true;
  /** The capture running or waiting to run for each machine, with the drain's sequence. */
  private readonly runningCaptures = new Map<string, { sequence: number; abort: AbortController }>();
  /**
   * When each machine's last capture settles. A new capture waits for it, so a machine has one
   * capture at a time and an aborted one is done with its folder before the next one writes.
   */
  private readonly captureSettled = new Map<string, Promise<void>>();
  /** The last drain sequence a capture started for, per machine, so each drain gets one capture. */
  private readonly capturedSequences = new Map<string, number>();
  /**
   * The deadline of the first capture for each machine's latest drain sequence. A capture restarted
   * for the same sequence keeps it, since the daemon's wait started then.
   */
  private readonly captureDeadlines = new Map<string, { sequence: number; deadlineAt: number }>();
  /**
   * Each machine's committed capture sequence. It is read from disk once, then kept from this
   * runtime's commits and deletes, so a view never reads a capture.
   */
  private readonly captureSequences = new Map<string, number | null>();

  /** Who hears when a machine's connect URLs appear or go, such as the proxy (§10.4). */
  private readonly awakeListeners = new Set<(machineId: string, awake: boolean) => void>();
  /** Connect endpoints stay strictly in memory only (§8.5, ADR 0003). */
  private readonly endpoints = new EndpointMap((machineId, awake) => {
    for (const listener of [...this.awakeListeners]) {
      // A listener that throws must not skip the others or the caller's own update of the state.
      try {
        listener(machineId, awake);
      } catch (err) {
        const name = this.stateStore.load().machines.find((m) => m.id === machineId)?.name ?? machineId;
        this.log(`a listener for ${name}'s wake or sleep failed with ${errorName(err)}`);
      }
    }
  });
  private readonly controllerStates = new Map<string, ControllerMachine>();
  private readonly daemonStatuses = new Map<string, DaemonStatus>();
  private readonly missingIds = new Set<string>();
  private readonly activeOps = new Set<string>();
  private readonly creatingNames = new Set<string>();
  private readonly deletedIds = new Set<string>();
  private readonly transitioningCounts = new Map<string, number>();
  // Which of sleep and resize runs on each machine, so one can refuse while the other runs.
  private readonly powerCommands = new Map<string, { command: "sleep" | "resize"; count: number }>();
  /** The T3 connect-token refresh running for each machine, which refreshes that arrive meanwhile join. */
  private readonly t3Refreshes = new Map<string, Promise<Endpoint>>();
  /** The controller check running for each machine, which checks that arrive meanwhile join. */
  private readonly t3Checks = new Map<string, Promise<ControllerMachine>>();
  private readonly inflightWakes = new Map<string, { force: boolean; activity: boolean; promise: Promise<MachineView> }>();
  /** When this runtime last called the daemon's `POST /activity` for each machine. The refresh sleep reads it. */
  private readonly lastActivityAt = new Map<string, number>();

  private controllerRevision: string | null = null;
  private polling = false;
  private controllerTimer: unknown = null;
  private controllerTimerDelayMs: number | null = null;
  private daemonTimer: unknown = null;
  private controllerPollInFlight: Promise<MachineView[]> | null = null;
  private daemonPollInFlight: Promise<void> | null = null;

  constructor(opts: MachineRuntimeOptions) {
    this.cloud = opts.cloud;
    this.daemon = opts.daemon;
    this.secrets = opts.secrets;
    this.stateStore = opts.stateStore;
    this.defaultT3Version = opts.defaultT3Version ?? DEFAULT_T3_VERSION;
    this.clock = opts.clock ?? (() => Date.now());
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.bootPollMs = opts.bootPollMs ?? DEFAULT_BOOT_POLL_MS;
    this.bootTimeoutMs = opts.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    this.stopWaitPollMs = opts.stopWaitPollMs ?? DEFAULT_STOP_WAIT_POLL_MS;
    this.stopWaitTimeoutMs = opts.stopWaitTimeoutMs ?? DEFAULT_STOP_WAIT_TIMEOUT_MS;
    this.sleepWaitPollMs = opts.sleepWaitPollMs ?? DEFAULT_SLEEP_WAIT_POLL_MS;
    this.sleepWaitTimeoutMs = opts.sleepWaitTimeoutMs ?? DEFAULT_SLEEP_WAIT_TIMEOUT_MS;
    this.wakeAfterGraceMs = opts.wakeAfterGraceMs ?? DEFAULT_WAKE_AFTER_GRACE_MS;
    this.onControllerPoll = opts.onControllerPoll ?? (() => {});
    this.captures = opts.captures ?? null;
    this.log = opts.log ?? (() => {});
  }

  /** Lists all known machines with their derived power states and safe URLs. */
  list(): MachineView[] {
    const state = this.stateStore.load();
    return state.machines.map((record) => this.buildView(record));
  }

  /** Returns the view for one machine resolved by name or id. */
  get(nameOrId: string): MachineView {
    const record = this.resolveRecord(nameOrId);
    return this.buildView(record);
  }

  /** The monthly budget and the UTC month's spending, from the controller (§6.5). */
  budget(): Promise<BudgetReport> {
    return this.cloud.budget();
  }

  /** Each machine's cost this UTC month, deleted machines included, from the controller (§6.3). */
  usage(): Promise<UsageReport> {
    return this.cloud.usage();
  }

  /** Sets the monthly budget, which also clears the month's refused-wake mark (§6.5). */
  setBudget(monthlyUsd: number): Promise<BudgetReport> {
    return this.cloud.setBudget(monthlyUsd);
  }

  /** Creates a machine, provisions it and takes its first checkpoint (§9.1 minus pairing). */
  async create(opts: CreateOptions): Promise<MachineView> {
    validateMachineName(opts.name);
    const size = validateMachineSize(opts.size ?? "default");
    const t3Version = opts.t3Version ?? this.defaultT3Version;
    validateT3Version(t3Version);

    const existing = this.stateStore.load().machines;
    if (existing.some((m) => m.name === opts.name) || this.creatingNames.has(opts.name)) {
      throw new MachineValidationError("duplicate_name", `machine "${opts.name}" already exists`);
    }

    this.creatingNames.add(opts.name);
    let createdId: string | null = null;

    try {
      const created = await this.cloud.create({
        name: opts.name,
        size,
        t3Version,
        force: opts.force,
      });
      createdId = created.id;
      this.deletedIds.delete(created.id);

      // Persist secret and local record immediately so a later failure never orphans a live sandbox.
      await this.secrets.set(secretKeys.machineSecret(created.id), created.machineSecret);
      const port = this.stateStore.allocatePort();
      const record: LocalMachineRecord = {
        id: created.id,
        name: opts.name,
        size,
        t3Version,
        port,
        images: [],
        createdAt: this.clock(),
      };
      this.stateStore.upsertMachine(record);
      this.missingIds.delete(created.id);
      this.activeOps.add(created.id);
      this.rescheduleControllerPoll();

      await this.cloud.waitOp(created.opId);
      if (this.isDeleted(created.id)) {
        throw new MachineNotFoundError(created.id);
      }
      const machine = await this.cloud.status(created.id);
      if (this.isDeleted(created.id)) {
        throw new MachineNotFoundError(created.id);
      }
      this.applyControllerMachine(machine);
      if (machine.power !== "running" || machine.endpoints === null) {
        throw new Error(`machine ${created.id} is ${machine.power} after create operation finished`);
      }

      await this.waitForDaemonStatus(created.id, created.machineSecret);
      await this.waitForT3Environment(created.id, null);
      if (this.isDeleted(created.id)) {
        throw new MachineNotFoundError(created.id);
      }

      const answer = await this.daemon.provision(this.makeDaemonTarget(created.id, created.machineSecret), {
        t3Version,
        mintUpstream: true,
      });
      if (this.isDeleted(created.id)) {
        throw new MachineNotFoundError(created.id);
      }
      if (answer.upstreamToken !== undefined) {
        await this.secrets.set(secretKeys.upstreamToken(created.id), answer.upstreamToken);
      }
      this.updateLocalEnvironmentId(created.id, answer.environmentId);

      // If /provision upgraded the daemon bundle, retry follow-up /provision across 503 restarting.
      const revision = await this.getControllerRevision();
      const initialPostStatus = await this.waitForDaemonStatus(created.id, created.machineSecret);
      const postStatus = await this.ensureProvisioned(
        created.id,
        created.machineSecret,
        t3Version,
        revision,
        initialPostStatus,
      );
      if (this.isDeleted(created.id)) {
        throw new MachineNotFoundError(created.id);
      }
      this.daemonStatuses.set(created.id, postStatus);

      // First checkpoint saves the T3 environment id and tokens before any sleep (§9.1 step 5).
      const cp = await this.cloud.checkpoint(created.id);
      await this.cloud.waitOp(cp.opId);
      if (this.isDeleted(created.id)) {
        throw new MachineNotFoundError(created.id);
      }

      const finalMachine = await this.cloud.status(created.id);
      this.applyControllerMachine(finalMachine);
      return this.get(created.id);
    } finally {
      this.creatingNames.delete(opts.name);
      if (createdId !== null) {
        this.activeOps.delete(createdId);
        this.rescheduleControllerPoll();
      }
    }
  }

  /** Wakes a machine, coalescing racing wakes and recovering from a sleep during wake (§9.2). */
  async wake(nameOrId: string, opts: WakeOptions = {}): Promise<MachineView> {
    const record = this.resolveRecord(nameOrId);
    if (this.activeOps.has(record.id)) {
      throw new ConflictError("busy", `machine ${record.id} is currently starting`);
    }
    const force = Boolean(opts.force);
    const activity = opts.activity ?? true;

    const inflight = this.inflightWakes.get(record.id);
    if (inflight !== undefined) {
      let woken: MachineView;
      if (!force || inflight.force) {
        woken = await inflight.promise;
      } else {
        // Caller passed force: true while a non-forced wake is running; retry forced only on budget block.
        try {
          woken = await inflight.promise;
        } catch (err) {
          if (err instanceof Error && err.name === "BudgetExceededError") {
            return this.wake(record.id, { force: true });
          }
          throw err;
        }
      }
      // A joiner that counts as use tells the daemon itself when the wake it joined didn't, such as
      // the proxy's refresh wake. Otherwise the refresh sleep would put the machine back to sleep.
      if (!activity || inflight.activity) return woken;
      await this.activity(record.id);
      return this.get(record.id);
    }

    const promise = this.runWake(record, force, activity).finally(() => {
      if (this.inflightWakes.get(record.id)?.promise === promise) {
        this.inflightWakes.delete(record.id);
      }
      this.rescheduleControllerPoll();
    });
    this.inflightWakes.set(record.id, { force, activity, promise });
    this.rescheduleControllerPoll();
    return promise;
  }

  /**
   * The daemon of a machine this runtime has seen running, with its secret from the Keychain. Wake
   * the machine first, since the endpoint lives in memory only.
   */
  async daemonTarget(nameOrId: string): Promise<DaemonTarget> {
    const record = this.resolveRecord(nameOrId);
    const machineSecret = await this.secrets.get(secretKeys.machineSecret(record.id));
    if (machineSecret === null) {
      throw new Error(`machine secret for ${record.id} is missing from Keychain`);
    }
    return this.makeDaemonTarget(record.id, machineSecret);
  }

  /**
   * Where the proxy reaches the machine's T3 now: its connect endpoint and upstream token. A machine
   * this runtime holds no URLs for throws MachineStartingError when the controller last said starting,
   * and MachineAsleepError otherwise. #30 adds waking.
   */
  async t3Upstream(machineId: string): Promise<T3Upstream> {
    const record = this.resolveRecord(machineId);
    const ep = this.endpoints.get(record.id);
    if (ep === undefined) {
      throw this.notAwakeError(record);
    }
    return this.makeT3Upstream(record, ep.t3);
  }

  /**
   * Exists only for the real-Modal integration test of #28. It makes the runtime hold a T3 connect
   * token Modal won't accept, so the test can watch the proxy fetch a new one. No route, command or
   * tool reaches it, and it never logs the token.
   */
  replaceT3TokenForTest(machineId: string, token: string): void {
    const ep = this.endpoints.get(machineId);
    if (ep === undefined) {
      throw new Error(`no in-memory T3 endpoint for machine ${machineId}`);
    }
    this.endpoints.set(machineId, { ...ep, t3: { url: ep.t3.url, token } });
  }

  /**
   * Exists only for the real-Modal integration test of #29, which turns the capture off to stand in
   * for a laptop that is offline at a sleep. No route, command or tool reaches it.
   */
  setCaptureEnabledForTest(enabled: boolean): void {
    this.captureEnabled = enabled;
  }

  /** Keeps the daemon's answer, and starts, keeps or aborts the machine's capture from it. */
  private setDaemonStatus(record: LocalMachineRecord, st: DaemonStatus, machineSecret: string): void {
    this.daemonStatuses.set(record.id, st);
    const sequence = st.drain?.sequence ?? null;
    const running = this.runningCaptures.get(record.id);
    // A cancelled drain clears it, and a new drain changes it. Quiescing and stopping keep it.
    if (running !== undefined && running.sequence !== sequence) {
      running.abort.abort();
      this.runningCaptures.delete(record.id);
      // A status with no drain may be an answer the daemon gave just before the drain, arriving
      // late. Forgetting the sequence lets a later draining sighting restart its capture.
      if (sequence === null) this.capturedSequences.delete(record.id);
    }
    // Only draining waits for the ack. Seen later, the daemon is already past it.
    if (st.phase !== "draining" || sequence === null || this.captures === null || !this.captureEnabled) return;
    if (this.capturedSequences.get(record.id) === sequence) return;
    this.capturedSequences.set(record.id, sequence);
    const entry = { sequence, abort: new AbortController() };
    this.runningCaptures.set(record.id, entry);
    // The budget starts when the laptop first sees the drain, even while an old capture settles.
    const first = this.captureDeadlines.get(record.id);
    const deadlineAt = first?.sequence === sequence ? first.deadlineAt : this.clock() + CAPTURE_BUDGET_MS;
    this.captureDeadlines.set(record.id, { sequence, deadlineAt });
    const captures = this.captures;
    const before = this.captureSettled.get(record.id) ?? Promise.resolve();
    const settled = before.then(() => this.runCapture(captures, record, entry, deadlineAt, machineSecret));
    this.captureSettled.set(record.id, settled);
    void settled.then(() => {
      if (this.captureSettled.get(record.id) === settled) this.captureSettled.delete(record.id);
    });
  }

  /**
   * Captures the machine for one drain, acks it, and commits it unless the daemon says the drain is
   * over. A capture that fails or is aborted sends no ack, so the daemon sleeps after its wait and
   * the capture is stale. An ack with no answer still commits, since the controller's `acked` decides.
   */
  private async runCapture(
    captures: RuntimeCaptures,
    record: LocalMachineRecord,
    entry: { sequence: number; abort: AbortController },
    deadlineAt: number,
    machineSecret: string,
  ): Promise<void> {
    const { sequence } = entry;
    const signal = entry.abort.signal;
    let pending: PendingCapture | null = null;
    try {
      // Aborted while an old capture settled, so it never starts.
      if (signal.aborted) return;
      const upstream = await this.t3Upstream(record.id);
      pending = await captures.run({ machine: { id: record.id, name: record.name }, sequence, upstream, deadlineAt, signal });
      if (signal.aborted) {
        pending.discard();
        return;
      }
      let answer: "acked" | "stale" | "unknown" = "unknown";
      try {
        answer = await this.daemon.sleepAck(this.makeDaemonTarget(record.id, machineSecret), sequence);
      } catch (err) {
        this.log(`acking the capture of ${record.name} for sleep ${sequence} got no answer: ${errorName(err)}`);
      }
      if (answer === "stale" || signal.aborted) {
        if (answer === "stale") this.log(`the drain of ${record.name} for sleep ${sequence} was cancelled, so its capture was discarded`);
        pending.discard();
        return;
      }
      pending.commit();
      this.captureSequences.set(record.id, sequence);
    } catch (err) {
      pending?.discard();
      // The capture logs its own failures. This names only what else went wrong.
      if (pending !== null || !isCaptureError(err)) this.log(`the capture of ${record.name} for sleep ${sequence} wasn't saved: ${errorName(err)}`);
    } finally {
      if (this.runningCaptures.get(record.id) === entry) this.runningCaptures.delete(record.id);
    }
  }

  /** The machine's committed capture sequence, read from disk the first time only. */
  private captureSequence(machineId: string): number | null {
    if (this.captures === null) return null;
    if (!this.captureSequences.has(machineId)) this.captureSequences.set(machineId, this.captures.sequence(machineId));
    return this.captureSequences.get(machineId) ?? null;
  }

  /** Why the proxy can't reach a machine the runtime holds no URLs for, from the controller's last answer. */
  private notAwakeError(record: LocalMachineRecord): Error {
    return this.controllerStates.get(record.id)?.power === "starting"
      ? new MachineStartingError(record.name)
      : new MachineAsleepError(record.name);
  }

  /** The proxy's handle on one T3 endpoint. Its refresh and check remember that endpoint. */
  private async makeT3Upstream(record: LocalMachineRecord, endpoint: Endpoint): Promise<T3Upstream> {
    const upstreamToken = await this.secrets.get(secretKeys.upstreamToken(record.id));
    if (upstreamToken === null) {
      throw new Error(`the upstream T3 token for ${record.name} is missing from the Keychain`);
    }
    return {
      endpoint,
      upstreamToken,
      refresh: async () => this.makeT3Upstream(record, await this.refreshT3Once(record.id, endpoint)),
      check: async () => this.checkT3(record, endpoint),
    };
  }

  /**
   * The capture's freshness and sequence for the proxy (§10.4), from the controller's last answer
   * and the sequence this runtime keeps. It never reads a capture.
   */
  captureState(machineId: string): { freshness: CaptureFreshness; sequence: number | null } {
    const sequence = this.captureSequence(machineId);
    return { freshness: captureFreshness(sequence === null ? null : { sequence }, this.controllerStates.get(machineId) ?? null), sequence };
  }

  /**
   * Calls the listener each time a machine's connect URLs appear, with `awake` true, or go. The
   * proxy closes the sockets the capture answers when a machine wakes. Answers a function that stops the calls.
   */
  onAwakeChange(listener: (machineId: string, awake: boolean) => void): () => void {
    this.awakeListeners.add(listener);
    return () => this.awakeListeners.delete(listener);
  }

  /** Tells the machine's daemon about a call, as the end of a wake does, so the call counts as use (§9.2). */
  async activity(machineId: string): Promise<void> {
    const target = await this.daemonTarget(machineId);
    this.lastActivityAt.set(machineId, this.clock());
    this.daemonStatuses.set(machineId, await this.daemon.activity(target));
  }

  /**
   * The refresh sleep (decision 10 on #30). Sleeps the machine only when no agent runs, nothing
   * through this runtime counted as use since the refresh wake started, and the daemon has been idle
   * since it ended. The daemon floors `idleSecs`, so 1 s of slack is allowed. Answers whether it
   * slept. The sleep's drain refreshes the capture.
   */
  async refreshSleep(machineId: string, wake: { startedAt: number; endedAt: number }): Promise<boolean> {
    if ((this.lastActivityAt.get(machineId) ?? -Infinity) >= wake.startedAt) return false;
    const st = await this.daemon.status(await this.daemonTarget(machineId));
    const working = st.busy || st.agentsUnknown || st.workingThreads > 0 || st.workingSubagents > 0;
    if (working || (st.idleSecs + 1) * 1000 < this.clock() - wake.endedAt) return false;
    await this.sleep(machineId);
    return true;
  }

  /** Asks the daemon to drain now and waits until the controller reports stopped (§9.3). */
  async sleep(nameOrId: string): Promise<MachineView> {
    const record = this.resolveRecord(nameOrId);
    if (this.activeOps.has(record.id) || this.inflightWakes.has(record.id)) {
      throw new ConflictError("busy", `machine ${record.id} is currently starting`);
    }

    this.beginPowerCommand(record, "sleep");
    try {
      const remote = await this.cloud.status(record.id);
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      this.applyControllerMachine(remote);

      if (remote.power === "stopped") {
        return this.get(record.id);
      }
      if (remote.power === "starting") {
        throw new ConflictError("busy", `machine ${record.id} is starting`);
      }

      const machineSecret = await this.secrets.get(secretKeys.machineSecret(record.id));
      if (remote.power === "stopping") {
        await this.waitForSleepToFinish(record, machineSecret);
        return this.get(record.id);
      }

      if (machineSecret === null) {
        throw new Error(`machine secret for ${record.id} is missing from Keychain`);
      }
      if (remote.endpoints === null) {
        throw new Error(`machine ${record.id} has no connect endpoints`);
      }

      try {
        const drained = await this.daemon.drain(this.makeDaemonTarget(record.id, machineSecret), { wakeAfter: false });
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        this.setDaemonStatus(record, drained, machineSecret);
        this.rescheduleControllerPoll();
      } catch (err) {
        if (err instanceof DaemonBusyError) {
          let st: DaemonStatus;
          try {
            st = await this.daemon.status(this.makeDaemonTarget(record.id, machineSecret));
          } catch (statusErr) {
            if (statusErr instanceof SandboxEndedError) {
              this.endpoints.delete(record.id);
              this.daemonStatuses.delete(record.id);
              await this.waitForSleepToFinish(record, machineSecret);
              return this.get(record.id);
            }
            throw new ConflictError("busy", sleepRefusedSentence(record.name));
          }
          this.setDaemonStatus(record, st, machineSecret);
          if (st.phase !== "quiescing" && st.phase !== "stopping") {
            throw new ConflictError("busy", sleepRefusedSentence(record.name));
          }
        } else if (err instanceof SandboxEndedError) {
          this.endpoints.delete(record.id);
          this.daemonStatuses.delete(record.id);
        } else {
          throw err;
        }
      }

      await this.waitForSleepToFinish(record, machineSecret);
      return this.get(record.id);
    } finally {
      this.endPowerCommand(record.id);
    }
  }

  /**
   * Sets pendingSize on the controller: a sleeping machine gets it at next wake, an idle running
   * machine sleeps with wakeAfter and wakes at the new size, and a working machine gets it after
   * its next sleep (§9.5).
   */
  async resize(nameOrId: string, rawSize: string): Promise<ResizeView> {
    const targetSize = validateMachineSize(rawSize);
    const record = this.resolveRecord(nameOrId);

    this.beginPowerCommand(record, "resize");
    try {
      const updated = await this.cloud.resize(record.id, targetSize);
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      this.applyControllerMachine(updated);

      if (
        updated.pendingSize === null ||
        updated.power !== "running" ||
        updated.sandboxId === null ||
        updated.endpoints === null
      ) {
        return this.get(record.id);
      }

      const machineSecret = await this.secrets.get(secretKeys.machineSecret(record.id));
      if (machineSecret === null) {
        throw new Error(`machine secret for ${record.id} is missing from Keychain`);
      }

      const oldSandboxId = updated.sandboxId;
      const prevSleepOpId = updated.lastSleepOpId ?? null;

      try {
        const drained = await this.daemon.drain(this.makeDaemonTarget(record.id, machineSecret), { wakeAfter: true });
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        this.setDaemonStatus(record, drained, machineSecret);
        this.rescheduleControllerPoll();
      } catch (err) {
        if (err instanceof DaemonBusyError) {
          try {
            const st = await this.daemon.status(this.makeDaemonTarget(record.id, machineSecret));
            if (!this.isDeleted(record.id)) {
              this.setDaemonStatus(record, st, machineSecret);
            }
          } catch {
            // Keep the queued pendingSize view even if the best-effort status check fails.
          }
          return this.get(record.id);
        }
        if (err instanceof SandboxEndedError) {
          this.endpoints.delete(record.id);
          this.daemonStatuses.delete(record.id);
          const fresh = await this.cloud.status(record.id);
          this.applyControllerMachine(fresh);
          return this.get(record.id);
        }
        if (err instanceof MachineNotFoundError) {
          throw err;
        }
        throw new ResizeQueuedError(record.name, targetSize, err);
      }

      return await this.waitForResizeCycle(record, machineSecret, oldSandboxId, prevSleepOpId);
    } finally {
      this.endPowerCommand(record.id);
    }
  }

  /**
   * Reads a machine's settings from the controller, or changes them when change is given. A
   * controller from before the setting reruns commands, so a missing rerunCommands reads as true.
   */
  async settings(nameOrId: string, change?: MachineSettings): Promise<SettingsView> {
    const record = this.resolveRecord(nameOrId);
    const remote = change === undefined ? await this.cloud.status(record.id) : await this.cloud.setSettings(record.id, change);
    this.applyControllerMachine(remote);
    return { name: record.name, rerunCommands: remote.rerunCommands ?? true, starting: remote.power === "starting" };
  }

  /** Deletes a machine, refusing while an agent works unless anyway is true (§9.8). */
  async delete(nameOrId: string, opts: DeleteOptions = {}): Promise<void> {
    const record = this.resolveRecord(nameOrId);
    const anyway = Boolean(opts.anyway);

    let remote: ControllerMachine | null = null;
    try {
      remote = await this.cloud.status(record.id);
      this.applyControllerMachine(remote);
    } catch (err) {
      if (!(err instanceof NotFoundError)) {
        throw err;
      }
    }

    if (!anyway && remote !== null && (remote.power === "running" || (remote.power === "starting" && remote.endpoints !== null))) {
      await this.assertSafeToDelete(record.id);
    }

    try {
      await this.cloud.delete(record.id);
    } catch (err) {
      if (!(err instanceof NotFoundError)) {
        throw err;
      }
    }

    this.deletedIds.add(record.id);
    this.runningCaptures.get(record.id)?.abort.abort();
    this.runningCaptures.delete(record.id);
    this.capturedSequences.delete(record.id);
    this.captureDeadlines.delete(record.id);
    this.captureSequences.delete(record.id);
    this.captures?.remove(record.id);
    await this.secrets.delete(secretKeys.machineSecret(record.id));
    await this.secrets.delete(secretKeys.upstreamToken(record.id));
    // T3 Code's pairings die with the machine, even when the delete didn't come through the API.
    await this.secrets.delete(secretKeys.proxyTokens(record.id));
    this.endpoints.delete(record.id);
    this.controllerStates.delete(record.id);
    this.daemonStatuses.delete(record.id);
    this.missingIds.delete(record.id);
    this.stateStore.deleteMachine(record.id);
    this.rescheduleControllerPoll();
  }

  /** Starts the adaptive controller polling loop (60 s / 5 s) and 5 s daemon polling loop (§9.9). */
  startPolling(): void {
    if (this.polling) {
      return;
    }
    this.polling = true;
    this.scheduleControllerPoll();
    this.scheduleDaemonPoll();
  }

  /** Stops all polling timers cleanly. */
  stopPolling(): void {
    this.polling = false;
    for (const running of this.runningCaptures.values()) running.abort.abort();
    this.runningCaptures.clear();
    if (this.controllerTimer !== null) {
      this.clearTimer(this.controllerTimer);
      this.controllerTimer = null;
      this.controllerTimerDelayMs = null;
    }
    if (this.daemonTimer !== null) {
      this.clearTimer(this.daemonTimer);
      this.daemonTimer = null;
    }
  }

  /** Runs one controller poll across all locally known machines and updates adaptive timer cadence. */
  async pollControllerOnce(): Promise<MachineView[]> {
    if (this.controllerPollInFlight !== null) {
      return this.controllerPollInFlight;
    }
    const run = (async (): Promise<MachineView[]> => {
      const localIds = this.stateStore.load().machines.map((m) => m.id);
      const result = await this.cloud.list(localIds);
      for (const machine of result.machines) {
        this.applyControllerMachine(machine);
      }
      for (const missingId of result.missingIds) {
        if (this.isDeleted(missingId)) {
          continue;
        }
        this.missingIds.add(missingId);
        this.controllerStates.delete(missingId);
        this.endpoints.delete(missingId);
        this.daemonStatuses.delete(missingId);
      }
      try {
        this.onControllerPoll(result.machines);
      } catch {
        // A notices bug must never break polling. The error could quote a notice, so it isn't logged.
        this.log("checking the machines for notices failed");
      }
      return this.list();
    })();

    this.controllerPollInFlight = run;
    try {
      return await run;
    } finally {
      if (this.controllerPollInFlight === run) {
        this.controllerPollInFlight = null;
      }
      this.rescheduleControllerPoll();
    }
  }

  /** Polls daemon GET /status for every currently running machine. */
  async pollDaemonsOnce(): Promise<void> {
    if (this.daemonPollInFlight !== null) {
      return this.daemonPollInFlight;
    }
    const run = (async (): Promise<void> => {
      const state = this.stateStore.load();
      let needsControllerRefresh = false;

      for (const record of state.machines) {
        if (this.isDeleted(record.id)) {
          continue;
        }
        const remote = this.controllerStates.get(record.id);
        const ep = this.endpoints.get(record.id);
        if (remote === undefined || remote.power !== "running" || ep === undefined) {
          continue;
        }
        const machineSecret = await this.secrets.get(secretKeys.machineSecret(record.id));
        if (machineSecret === null || this.isDeleted(record.id)) {
          continue;
        }
        try {
          const st = await this.daemon.status(this.makeDaemonTarget(record.id, machineSecret));
          if (!this.isDeleted(record.id)) {
            this.setDaemonStatus(record, st, machineSecret);
          }
        } catch (err) {
          if (err instanceof SandboxEndedError) {
            this.endpoints.delete(record.id);
            this.daemonStatuses.delete(record.id);
            needsControllerRefresh = true;
          } else {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err), [machineSecret, ep.daemon.token]);
            this.log(`daemon poll failed for ${record.id}: ${msg}`);
          }
        }
      }

      if (needsControllerRefresh) {
        await this.pollControllerOnce();
      } else {
        this.rescheduleControllerPoll();
      }
    })();

    this.daemonPollInFlight = run;
    try {
      await run;
    } finally {
      if (this.daemonPollInFlight === run) {
        this.daemonPollInFlight = null;
      }
    }
  }

  /** Computes the controller poll interval: 5 s while any machine changes state, else 60 s (§9.9). */
  controllerPollIntervalMs(): number {
    if (this.activeOps.size > 0 || this.inflightWakes.size > 0 || this.transitioningCounts.size > 0) {
      return TRANSITION_POLL_MS;
    }
    for (const remote of this.controllerStates.values()) {
      if (remote.power === "starting" || remote.power === "stopping") {
        return TRANSITION_POLL_MS;
      }
    }
    for (const d of this.daemonStatuses.values()) {
      if (d.phase === "draining" || d.phase === "quiescing" || d.phase === "stopping") {
        return TRANSITION_POLL_MS;
      }
    }
    return SETTLED_POLL_MS;
  }

  /** Refuses with busy while the other of sleep and resize runs on the machine. */
  private beginPowerCommand(record: LocalMachineRecord, command: "sleep" | "resize"): void {
    const running = this.powerCommands.get(record.id);
    if (running !== undefined && running.command !== command) {
      throw new ConflictError("busy", `machine ${record.name} is busy with a ${running.command} right now`);
    }
    this.powerCommands.set(record.id, { command, count: (running?.count ?? 0) + 1 });
    this.beginTransition(record.id);
  }

  private endPowerCommand(machineId: string): void {
    const running = this.powerCommands.get(machineId);
    if (running !== undefined && running.count > 1) {
      this.powerCommands.set(machineId, { ...running, count: running.count - 1 });
    } else {
      this.powerCommands.delete(machineId);
    }
    this.endTransition(machineId);
  }

  private beginTransition(machineId: string): void {
    this.transitioningCounts.set(machineId, (this.transitioningCounts.get(machineId) ?? 0) + 1);
    this.rescheduleControllerPoll();
  }

  private endTransition(machineId: string): void {
    const count = (this.transitioningCounts.get(machineId) ?? 0) - 1;
    if (count <= 0) {
      this.transitioningCounts.delete(machineId);
    } else {
      this.transitioningCounts.set(machineId, count);
    }
    this.rescheduleControllerPoll();
  }

  private async pollTransient<T>(fn: () => Promise<T>, startedAt: number): Promise<{ ok: true; value: T } | { ok: false }> {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      if (!isTransientControllerPollError(err)) {
        throw err;
      }
      const elapsed = this.clock() - startedAt;
      if (elapsed >= this.sleepWaitTimeoutMs) {
        throw err;
      }
      await this.sleepFn(Math.min(this.sleepWaitPollMs, this.sleepWaitTimeoutMs - elapsed));
      return { ok: false };
    }
  }

  private async waitForSleepToFinish(record: LocalMachineRecord, machineSecret: string | null): Promise<void> {
    const startedAt = this.clock();
    for (;;) {
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      const polled = await this.pollTransient(() => this.cloud.status(record.id), startedAt);
      if (!polled.ok) {
        continue;
      }
      const current = polled.value;
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      this.applyControllerMachine(current);

      if (current.power === "stopped") {
        return;
      }
      if (current.power === "starting") {
        throw new ConflictError("sleep_cancelled", `machine ${record.name} started waking instead of sleeping`);
      }
      if (current.power === "running" && current.endpoints !== null && machineSecret !== null) {
        try {
          const st = await this.daemon.status(this.makeDaemonTarget(record.id, machineSecret));
          if (this.isDeleted(record.id)) {
            throw new MachineNotFoundError(record.id);
          }
          this.setDaemonStatus(record, st, machineSecret);
          if (st.phase === "active" || st.phase === "standby") {
            throw new ConflictError("sleep_cancelled", sleepRefusedSentence(record.name));
          }
        } catch (err) {
          if (err instanceof SandboxEndedError) {
            this.endpoints.delete(record.id);
            this.daemonStatuses.delete(record.id);
          } else {
            throw err;
          }
        }
      }

      const elapsed = this.clock() - startedAt;
      if (elapsed >= this.sleepWaitTimeoutMs) {
        throw new Error(`machine ${record.id} did not finish sleeping within ${this.sleepWaitTimeoutMs} ms`);
      }
      await this.sleepFn(Math.min(this.sleepWaitPollMs, this.sleepWaitTimeoutMs - elapsed));
    }
  }

  private async waitForResizeCycle(
    record: LocalMachineRecord,
    machineSecret: string,
    oldSandboxId: string,
    prevSleepOpId: string | null,
  ): Promise<ResizeView> {
    const startedAt = this.clock();
    let stoppedWithoutOpSince: number | null = null;
    for (;;) {
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      const polled = await this.pollTransient(() => this.cloud.status(record.id), startedAt);
      if (!polled.ok) {
        continue;
      }
      const current = polled.value;
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      this.applyControllerMachine(current);

      if (
        current.power === "running" &&
        current.sandboxId !== null &&
        current.sandboxId !== oldSandboxId &&
        current.endpoints !== null
      ) {
        const env = await this.waitForT3Environment(record.id, record.environmentId ?? null);
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        if (record.environmentId === undefined) {
          record = this.updateLocalEnvironmentId(record.id, env.environmentId);
        }
        const revision = await this.getControllerRevision();
        const initialStatus = await this.waitForDaemonStatus(record.id, machineSecret);
        await this.ensureProvisioned(record.id, machineSecret, record.t3Version, revision, initialStatus);
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        const activeStatus = await this.daemon.activity(this.makeDaemonTarget(record.id, machineSecret));
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        this.daemonStatuses.set(record.id, activeStatus);
        return this.get(record.id);
      }

      if (current.power === "stopped") {
        if (current.lastSleepOpId && current.lastSleepOpId !== prevSleepOpId) {
          const opId = current.lastSleepOpId;
          const opPolled = await this.pollTransient(() => this.cloud.op(opId), startedAt);
          if (!opPolled.ok) {
            continue;
          }
          const sleepOp = opPolled.value;
          if (sleepOp.status === "done") {
            if (sleepOp.wakeOpId) {
              await this.cloud.waitOp(sleepOp.wakeOpId);
              continue;
            }
            return {
              ...this.get(record.id),
              ...(sleepOp.wakeSkipped ? { wakeSkipped: sleepOp.wakeSkipped } : {}),
            };
          }
          if (sleepOp.status === "failed") {
            throw new Error(`sleep for machine ${record.id} failed: ${sleepOp.error ?? "unknown error"}`);
          }
        } else if (current.error !== null) {
          throw new Error(`machine ${record.id} failed to wake after resize: ${current.error}`);
        } else {
          stoppedWithoutOpSince ??= this.clock();
          if (this.clock() - stoppedWithoutOpSince >= this.wakeAfterGraceMs) {
            return this.get(record.id);
          }
        }
      } else {
        stoppedWithoutOpSince = null;
        if (current.power === "running" && current.sandboxId === oldSandboxId && current.endpoints !== null) {
          try {
            const st = await this.daemon.status(this.makeDaemonTarget(record.id, machineSecret));
            if (this.isDeleted(record.id)) {
              throw new MachineNotFoundError(record.id);
            }
            this.setDaemonStatus(record, st, machineSecret);
            if (st.phase === "active" || st.phase === "standby") {
              return this.get(record.id);
            }
          } catch (err) {
            if (err instanceof SandboxEndedError) {
              this.endpoints.delete(record.id);
              this.daemonStatuses.delete(record.id);
            } else {
              throw err;
            }
          }
        }
      }

      const elapsed = this.clock() - startedAt;
      if (elapsed >= this.sleepWaitTimeoutMs) {
        throw new Error(`machine ${record.id} did not finish resizing within ${this.sleepWaitTimeoutMs} ms`);
      }
      await this.sleepFn(Math.min(this.sleepWaitPollMs, this.sleepWaitTimeoutMs - elapsed));
    }
  }

  private async runWake(record: LocalMachineRecord, force: boolean, activity: boolean): Promise<MachineView> {
    const machineSecret = await this.secrets.get(secretKeys.machineSecret(record.id));
    if (machineSecret === null) {
      throw new Error(`machine secret for ${record.id} is missing from Keychain`);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      const machine = await this.startOrAdoptMachine(record.id, force);
      if (this.isDeleted(record.id)) {
        throw new MachineNotFoundError(record.id);
      }
      this.applyControllerMachine(machine);

      if (machine.power !== "running" || machine.endpoints === null) {
        if (attempt === 0 && (machine.power === "stopping" || machine.power === "stopped")) {
          if (machine.power === "stopping") {
            await this.waitUntilNotStopping(record.id);
          }
          continue;
        }
        throw new Error(`machine ${record.id} is ${machine.power} after wake`);
      }

      try {
        const env = await this.waitForT3Environment(record.id, record.environmentId ?? null);
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        if (record.environmentId === undefined) {
          record = this.updateLocalEnvironmentId(record.id, env.environmentId);
        }

        const revision = await this.getControllerRevision();
        const initialStatus = await this.waitForDaemonStatus(record.id, machineSecret);
        await this.ensureProvisioned(record.id, machineSecret, record.t3Version, revision, initialStatus);
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }

        if (activity) this.lastActivityAt.set(record.id, this.clock());
        const activeStatus = activity ? await this.daemon.activity(this.makeDaemonTarget(record.id, machineSecret)) : initialStatus;
        if (this.isDeleted(record.id)) {
          throw new MachineNotFoundError(record.id);
        }
        this.daemonStatuses.set(record.id, activeStatus);
        return this.get(record.id);
      } catch (err) {
        if (err instanceof SandboxEndedError && attempt === 0) {
          this.endpoints.delete(record.id);
          this.daemonStatuses.delete(record.id);
          await this.waitUntilNotStopping(record.id);
          continue;
        }
        throw err;
      }
    }

    throw new Error(`machine ${record.id} could not stay running after wake`);
  }

  private async ensureProvisioned(
    machineId: string,
    machineSecret: string,
    t3Version: string,
    revision: string | null,
    initialStatus: DaemonStatus,
  ): Promise<DaemonStatus> {
    let status = initialStatus;
    const startedAt = this.clock();

    while (needsProvision(status.provisioned, t3Version, revision)) {
      if (this.isDeleted(machineId)) {
        throw new MachineNotFoundError(machineId);
      }
      try {
        await this.daemon.provision(this.makeDaemonTarget(machineId, machineSecret), {
          t3Version,
          mintUpstream: false,
        });
      } catch (err) {
        const isPermanentDaemon4xx =
          err instanceof DaemonError && !(err instanceof DaemonRestartingError) && err.status >= 400 && err.status < 500;
        if (err instanceof SandboxEndedError || err instanceof DaemonUnauthorizedError || isPermanentDaemon4xx) {
          throw err;
        }
        const elapsed = this.clock() - startedAt;
        if (elapsed >= this.bootTimeoutMs) {
          throw err;
        }
        await this.sleepFn(Math.min(this.bootPollMs, this.bootTimeoutMs - elapsed));
        status = await this.waitForDaemonStatus(machineId, machineSecret);
        continue;
      }

      status = await this.waitForDaemonStatus(machineId, machineSecret);
      if (!needsProvision(status.provisioned, t3Version, revision)) {
        return status;
      }
      const elapsed = this.clock() - startedAt;
      if (elapsed >= this.bootTimeoutMs) {
        return status;
      }
      await this.sleepFn(Math.min(this.bootPollMs, this.bootTimeoutMs - elapsed));
    }

    return status;
  }

  private async startOrAdoptMachine(machineId: string, force: boolean): Promise<ControllerMachine> {
    for (let tries = 0; tries < 2; tries += 1) {
      let wakeRes;
      try {
        wakeRes = await this.cloud.wake(machineId, { force });
      } catch (err) {
        if (err instanceof ConflictError && err.code === "busy" && tries === 0) {
          const settled = await this.waitUntilNotStopping(machineId);
          if (settled.power === "running") {
            return settled;
          }
          continue;
        }
        throw err;
      }

      if (wakeRes.status === "running") {
        return wakeRes.machine;
      }
      await this.cloud.waitOp(wakeRes.opId);
      return this.cloud.status(machineId);
    }
    throw new Error(`machine ${machineId} remained busy while waking`);
  }

  private async waitUntilNotStopping(machineId: string): Promise<ControllerMachine> {
    const startedAt = this.clock();
    for (;;) {
      const m = await this.cloud.status(machineId);
      this.applyControllerMachine(m);
      if (m.power !== "stopping") {
        return m;
      }
      const elapsed = this.clock() - startedAt;
      if (elapsed >= this.stopWaitTimeoutMs) {
        throw new Error(`machine ${machineId} stayed stopping for more than ${this.stopWaitTimeoutMs} ms`);
      }
      await this.sleepFn(Math.min(this.stopWaitPollMs, this.stopWaitTimeoutMs - elapsed));
    }
  }

  private async waitForDaemonStatus(machineId: string, machineSecret: string): Promise<DaemonStatus> {
    const startedAt = this.clock();
    for (;;) {
      try {
        return await this.daemon.status(this.makeDaemonTarget(machineId, machineSecret));
      } catch (err) {
        if (err instanceof SandboxEndedError || err instanceof DaemonUnauthorizedError) {
          throw err;
        }
        const elapsed = this.clock() - startedAt;
        if (elapsed >= this.bootTimeoutMs) {
          throw err;
        }
        await this.sleepFn(Math.min(this.bootPollMs, this.bootTimeoutMs - elapsed));
      }
    }
  }

  private async waitForT3Environment(machineId: string, expectedEnvId: string | null): Promise<{ environmentId: string }> {
    const startedAt = this.clock();
    for (;;) {
      try {
        const env = await this.daemon.t3Environment(this.makeT3Target(machineId));
        if (expectedEnvId === null || env.environmentId === expectedEnvId) {
          return env;
        }
      } catch (err) {
        if (err instanceof SandboxEndedError) {
          throw err;
        }
        if (err instanceof DaemonRestartingError) {
          // Transient while T3/daemon restarts; keep waiting until bootTimeoutMs.
        }
      }
      const elapsed = this.clock() - startedAt;
      if (elapsed >= this.bootTimeoutMs) {
        throw new Error(`T3 environment for machine ${machineId} did not become ready within ${this.bootTimeoutMs} ms`);
      }
      await this.sleepFn(Math.min(this.bootPollMs, this.bootTimeoutMs - elapsed));
    }
  }

  private async assertSafeToDelete(machineId: string): Promise<void> {
    const machineSecret = await this.secrets.get(secretKeys.machineSecret(machineId));
    const ep = this.endpoints.get(machineId);
    if (machineSecret === null || ep === undefined) {
      throw new AgentWorkingError(
        `cannot verify whether an agent is working on machine ${machineId}; pass --anyway to delete it`,
      );
    }
    let st: DaemonStatus;
    try {
      st = await this.daemon.status(this.makeDaemonTarget(machineId, machineSecret));
    } catch (err) {
      if (err instanceof SandboxEndedError) {
        return;
      }
      throw new AgentWorkingError(
        `cannot reach daemon on machine ${machineId} to confirm no agent is working; pass --anyway to delete it`,
      );
    }
    if (st.workingThreads > 0 || st.workingSubagents > 0 || st.agentsUnknown) {
      throw new AgentWorkingError(
        `an agent is still working on machine ${machineId}; wait for it to finish or pass --anyway`,
      );
    }
  }

  private makeDaemonTarget(machineId: string, machineSecret: string) {
    const ep = this.endpoints.get(machineId);
    if (ep === undefined) {
      throw new Error(`no in-memory daemon endpoint for machine ${machineId}`);
    }
    return {
      endpoint: ep.daemon,
      machineSecret,
      onTokenExpired: async (): Promise<Endpoint> => {
        const refreshed = await this.cloud.endpoints(machineId);
        this.applyControllerMachine(refreshed);
        if (refreshed.endpoints === null) {
          throw new SandboxEndedError("machine has no connect endpoints after refresh");
        }
        return refreshed.endpoints.daemon;
      },
    };
  }

  private makeT3Target(machineId: string) {
    const ep = this.endpoints.get(machineId);
    if (ep === undefined) {
      throw new Error(`no in-memory T3 endpoint for machine ${machineId}`);
    }
    return {
      endpoint: ep.t3,
      onTokenExpired: () => this.refreshT3Endpoint(machineId),
    };
  }

  /**
   * Asks the controller where the machine's T3 is now, after Modal said the sandbox at `seen` is gone
   * or gave no answer there (§9.4).
   */
  private async checkT3(record: LocalMachineRecord, seen: Endpoint): Promise<UpstreamCheck> {
    // Sockets that drop together at a sleep share one call to the controller.
    let inflight = this.t3Checks.get(record.id);
    if (inflight === undefined) {
      inflight = this.cloud
        .status(record.id)
        .then((remote) => {
          this.applyControllerMachine(remote);
          return remote;
        })
        .finally(() => this.t3Checks.delete(record.id));
      this.t3Checks.set(record.id, inflight);
    }
    const remote = await inflight;
    const current = this.endpoints.get(record.id)?.t3;
    if (current === undefined) {
      return { state: remote.power === "starting" ? "starting" : "asleep" };
    }
    if (current.url === seen.url) {
      return { state: "same" };
    }
    return { state: "moved", upstream: await this.makeT3Upstream(record, current) };
  }

  /**
   * T3's endpoint after Modal refused `seen`. Refreshes that arrive together share one call to the
   * controller, and a refresh for a token the runtime already replaced makes none.
   */
  private async refreshT3Once(machineId: string, seen: Endpoint): Promise<Endpoint> {
    const current = this.endpoints.get(machineId)?.t3;
    if (current !== undefined && !sameEndpoint(current, seen)) {
      return current;
    }
    let inflight = this.t3Refreshes.get(machineId);
    if (inflight === undefined) {
      inflight = this.refreshT3Endpoint(machineId)
        .catch((err: unknown) => {
          // The sandbox ended, so later calls answer asleep from memory without asking Modal.
          if (err instanceof ConflictError && err.code === "not_running") {
            this.forgetEndpoints(machineId);
            throw new MachineAsleepError(this.resolveRecord(machineId).name);
          }
          throw err;
        })
        .finally(() => this.t3Refreshes.delete(machineId));
      this.t3Refreshes.set(machineId, inflight);
    }
    return inflight;
  }

  /** Asks the controller for new connect tokens after Modal refused one, and returns T3's. */
  private async refreshT3Endpoint(machineId: string): Promise<Endpoint> {
    const refreshed = await this.cloud.endpoints(machineId);
    this.applyControllerMachine(refreshed);
    if (refreshed.endpoints === null) {
      throw new SandboxEndedError("machine has no connect endpoints after refresh");
    }
    return refreshed.endpoints.t3;
  }

  private async getControllerRevision(): Promise<string | null> {
    if (this.controllerRevision !== null) {
      return this.controllerRevision;
    }
    try {
      const info = await this.cloud.version();
      this.controllerRevision = info.revision;
      return this.controllerRevision;
    } catch {
      return null;
    }
  }

  private isDeleted(machineId: string): boolean {
    if (this.deletedIds.has(machineId)) {
      return true;
    }
    return !this.stateStore.load().machines.some((m) => m.id === machineId);
  }

  private updateLocalEnvironmentId(machineId: string, environmentId: string): LocalMachineRecord {
    if (this.deletedIds.has(machineId)) {
      throw new MachineNotFoundError(machineId);
    }
    const fresh = this.stateStore.load().machines.find((m) => m.id === machineId);
    if (fresh === undefined) {
      throw new MachineNotFoundError(machineId);
    }
    const updated: LocalMachineRecord = { ...fresh, environmentId };
    this.stateStore.upsertMachine(updated);
    return updated;
  }

  private forgetEndpoints(machineId: string): void {
    this.endpoints.delete(machineId);
    this.daemonStatuses.delete(machineId);
  }

  private applyControllerMachine(machine: ControllerMachine): void {
    if (this.isDeleted(machine.id)) {
      return;
    }
    this.missingIds.delete(machine.id);
    this.controllerStates.set(machine.id, machine);
    if (machine.power === "running" && machine.endpoints !== null) {
      this.endpoints.set(machine.id, machine.endpoints);
    } else if (machine.power !== "running") {
      this.endpoints.delete(machine.id);
      this.daemonStatuses.delete(machine.id);
    }

    const state = this.stateStore.load();
    const local = state.machines.find((m) => m.id === machine.id);
    if (local !== undefined) {
      const imagesChanged = JSON.stringify(local.images) !== JSON.stringify(machine.images);
      const sizeChanged = local.size !== machine.size;
      const nameChanged = local.name !== machine.name;
      if (imagesChanged || sizeChanged || nameChanged) {
        this.stateStore.upsertMachine({
          ...local,
          name: machine.name,
          size: machine.size,
          images: machine.images,
        });
      }
    }
  }

  private resolveRecord(nameOrId: string): LocalMachineRecord {
    const state = this.stateStore.load();
    const found = state.machines.find((m) => m.id === nameOrId || m.name === nameOrId);
    if (found === undefined) {
      throw new MachineNotFoundError(nameOrId);
    }
    return found;
  }

  private buildView(record: LocalMachineRecord): MachineView {
    const remote = this.controllerStates.get(record.id);
    const daemonStatus = this.daemonStatuses.get(record.id);
    const ep = this.endpoints.get(record.id);
    const power = this.derivePower(record.id, remote, daemonStatus);
    const isAwake = power === "running" || power === "standby";
    const captured = this.captureSequence(record.id);

    return {
      id: record.id,
      name: record.name,
      size: remote?.size ?? record.size,
      pendingSize: remote?.pendingSize ?? null,
      t3Version: record.t3Version,
      power,
      port: record.port,
      localUrl: `http://127.0.0.1:${record.port}`,
      t3Url: isAwake && ep !== undefined ? stripConnectUrl(ep.t3.url) : null,
      environmentId: record.environmentId ?? null,
      sandboxId: remote?.sandboxId ?? null,
      startedAt: daemonStatus?.startedAt ?? remote?.startedAt ?? null,
      stoppedAt: remote?.stoppedAt ?? 0,
      imageCount: remote?.images.length ?? record.images.length,
      error: remote?.error ?? null,
      memoryFallbacks: remote?.memoryFallbacks ?? 0,
      daemon:
        daemonStatus === undefined
          ? null
          : {
              phase: daemonStatus.phase,
              busy: daemonStatus.busy,
              workingThreads: daemonStatus.workingThreads,
              workingSubagents: daemonStatus.workingSubagents,
              waitingThreads: daemonStatus.waitingThreads,
              agentsUnknown: daemonStatus.agentsUnknown,
              idleSecs: daemonStatus.idleSecs,
              keepAwakeForever: daemonStatus.keepAwakeForever,
              keepAwakeSecs: daemonStatus.keepAwakeSecs,
              provisioned: daemonStatus.provisioned,
            },
      capture: captureFreshness(captured === null ? null : { sequence: captured }, remote ?? null),
    };
  }

  private derivePower(
    machineId: string,
    remote: ControllerMachine | undefined,
    daemonStatus: DaemonStatus | undefined,
  ): MachinePower {
    if (this.missingIds.has(machineId)) {
      return "missing";
    }
    if (remote === undefined) {
      return this.activeOps.has(machineId) || this.inflightWakes.has(machineId) ? "starting" : "unknown";
    }
    if (remote.power !== "running") {
      return remote.power;
    }
    if (daemonStatus?.phase === "standby") {
      return "standby";
    }
    if (daemonStatus?.phase === "stopping") {
      return "stopping";
    }
    return "running";
  }

  private rescheduleControllerPoll(): void {
    if (!this.polling || this.controllerPollInFlight !== null) {
      return;
    }
    const desired = this.controllerPollIntervalMs();
    if (this.controllerTimer !== null && this.controllerTimerDelayMs === desired) {
      return;
    }
    this.scheduleControllerPoll(desired);
  }

  private scheduleControllerPoll(delayMs = this.controllerPollIntervalMs()): void {
    if (this.controllerTimer !== null) {
      this.clearTimer(this.controllerTimer);
      this.controllerTimer = null;
      this.controllerTimerDelayMs = null;
    }
    if (!this.polling) {
      return;
    }
    this.controllerTimerDelayMs = delayMs;
    this.controllerTimer = this.setTimer(() => {
      this.controllerTimer = null;
      this.controllerTimerDelayMs = null;
      void this.pollControllerOnce().catch((err) => {
        this.log(`controller poll failed: ${err instanceof Error ? err.message : String(err)}`);
        this.rescheduleControllerPoll();
      });
    }, delayMs);
  }

  private scheduleDaemonPoll(): void {
    if (this.daemonTimer !== null) {
      this.clearTimer(this.daemonTimer);
      this.daemonTimer = null;
    }
    if (!this.polling) {
      return;
    }
    this.daemonTimer = this.setTimer(() => {
      this.daemonTimer = null;
      void this.pollDaemonsOnce()
        .catch((err) => {
          this.log(`daemon poll loop error: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          this.scheduleDaemonPoll();
        });
    }, DAEMON_POLL_MS);
  }
}

function needsProvision(
  provisioned: DaemonProvisioned | null,
  desiredT3Version: string,
  controllerRevision: string | null,
): boolean {
  if (provisioned === null) {
    return true;
  }
  if (provisioned.t3Version !== desiredT3Version) {
    return true;
  }
  if (controllerRevision !== null && provisioned.revision !== controllerRevision) {
    return true;
  }
  return false;
}

/** Only a network failure or an HTTP 5xx from the controller is worth polling again. */
function isTransientControllerPollError(err: unknown): boolean {
  return err instanceof ControllerTransportError || (err instanceof CloudError && err.status >= 500);
}

/** Strips any query parameters and hash from a Modal connect URL so no token is ever exposed. */
export function stripConnectUrl(rawUrl: string): string {
  const url = new URL(rawUrl.trim());
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function sameEndpoint(a: Endpoint, b: Endpoint): boolean {
  return a.url === b.url && a.token === b.token;
}

/** An error's class name, which holds no payload, URL or token. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "unknown error";
}

/** Errors the capture itself logged before it threw them. */
function isCaptureError(err: unknown): boolean {
  return err instanceof Error && (err.name === "CaptureFailedError" || err.name === "CaptureAbortedError");
}
