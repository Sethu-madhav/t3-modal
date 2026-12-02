// apps/daemon/src/main.ts
import { readFileSync as readFileSync2 } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";

// apps/daemon/src/heartbeat.ts
import { randomBytes } from "node:crypto";

// apps/daemon/src/signing.ts
import { createHash, createHmac } from "node:crypto";
function sign(secret, req) {
  const bodyHash = createHash("sha256").update(req.body).digest("hex");
  const signed = ["v1", req.method.toUpperCase(), req.path, String(req.timestamp), req.nonce, bodyHash].join(`
`);
  return createHmac("sha256", secret).update(signed).digest("hex");
}

// apps/daemon/src/heartbeat.ts
function createHeartbeat(opts) {
  const path = `/machines/${opts.machineId}/heartbeat`;
  async function beat() {
    const body = Buffer.from(JSON.stringify({ sandboxId: opts.sandboxId, ...opts.schedule() }));
    const timestamp = Math.floor(opts.clock() / 1000);
    const nonce = randomBytes(16).toString("hex");
    let res;
    try {
      res = await fetch(new URL(path, opts.controllerUrl), {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-t3modal-machine": opts.machineId,
          "x-t3modal-timestamp": String(timestamp),
          "x-t3modal-nonce": nonce,
          "x-t3modal-signature": sign(opts.secret, { method: "POST", path, timestamp, nonce, body })
        },
        signal: AbortSignal.timeout(30000)
      });
    } catch (e) {
      opts.log(`heartbeat failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!res.ok)
      opts.log(`heartbeat answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  }
  function start(intervalMs = 60000) {
    beat();
    const timer = setInterval(() => void beat(), intervalMs);
    return () => clearInterval(timer);
  }
  return { beat, start };
}

// apps/daemon/src/idle.ts
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
var LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
var UNKNOWN_BUSY_MS = 30 * 60000;
var CPU_BUSY_CORES = 0.5;
var CPU_HOLD_MS = 30 * 60000;
var RESUMED_GAP_MS = 30000;
var SANDBOX_LIFETIME_MS = 24 * 60 * 60000;
var DUE_SOON_MS = 5 * 60000;
var OVERDUE_MS = 2 * 60000;
var PERSON_EVENTS = [
  "thread.created",
  "thread.visit-recorded",
  "thread.visited",
  "thread.marked-unread",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.tags-updated",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated"
];
function failures(log) {
  let last = null;
  return {
    failed(message) {
      if (message !== last)
        log(message);
      last = message;
    },
    worked() {
      last = null;
    }
  };
}
function createIdle(opts) {
  let lastActivityAt = opts.monotonic();
  let working = { threads: 0, subagents: 0, waiting: 0 };
  const agentsWorking = () => working.threads + working.subagents > 0;
  let unknownSince = null;
  let t3Answered = false;
  const unknownBusy = () => unknownSince !== null && opts.monotonic() - unknownSince < UNKNOWN_BUSY_MS;
  const agentsBusy = () => agentsWorking() || unknownBusy();
  let lastUsedAt = opts.monotonic();
  function hold() {
    lastActivityAt = opts.monotonic();
  }
  function touch() {
    lastUsedAt = opts.monotonic();
    hold();
  }
  function readCpu() {
    const fields = opts.readProcStat().split(`
`)[0].trim().split(/\s+/).slice(1).map(Number);
    const idle = fields[3] + (fields[4] ?? 0);
    const total = fields.reduce((a, b) => a + b, 0);
    return { busy: total - idle, total };
  }
  const cpuCheck = failures(opts.log);
  let cpuLoad = 0;
  let cpuPrev = null;
  function sampleCpu() {
    try {
      const now = readCpu();
      if (cpuPrev !== null) {
        const total = now.total - cpuPrev.total;
        const usage = total > 0 ? (now.busy - cpuPrev.busy) / total * opts.cpuCount : 0;
        cpuLoad = cpuLoad * 0.8 + usage * 0.2;
      }
      cpuPrev = now;
      cpuCheck.worked();
    } catch (e) {
      cpuCheck.failed(`CPU load unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const cpuBusy = () => cpuLoad > CPU_BUSY_CORES && opts.monotonic() - lastUsedAt < CPU_HOLD_MS;
  function t3Token() {
    try {
      const token = JSON.parse(readFileSync(opts.configPath, "utf8")).t3Token;
      return typeof token === "string" && token !== "" ? token : null;
    } catch {
      return null;
    }
  }
  async function checkWorking() {
    const token = t3Token();
    if (token === null)
      throw new Error("agents unknown: no T3 token yet");
    const res = await fetch(new URL("/api/orchestration/shell", opts.t3Url), {
      headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(1e4)
    });
    if (!res.ok)
      throw new Error(`shell snapshot: HTTP ${res.status}`);
    const threads = (await res.json()).threads ?? [];
    const here = new Set(threads.filter((t) => t.creationSource !== "provider").map((t) => t.id));
    const ownWork = (task) => !(task.kind === "subagent" && here.has(task.childThreadId ?? ""));
    const holds = (task) => ownWork(task) && !(task.taskId.startsWith("pull-request-watch:") && task.awaited !== true);
    const running = (t) => t.activeRunId != null || t.activityRunStatus != null || LIVE_STATUSES.has(t.status ?? "");
    const live = threads.filter((t) => (t.pendingBackgroundTasks ?? []).some(holds) || running(t));
    const subagents = live.filter((t) => t.lineage?.relationshipToParent === "subagent").length;
    return { threads: live.length - subagents, subagents, waiting: 0 };
  }
  const agentCheck = failures(opts.log);
  const stateCheck = failures(opts.log);
  async function refreshWorking() {
    try {
      working = await checkWorking();
      agentCheck.worked();
      unknownSince = null;
      t3Answered = true;
    } catch (e) {
      working = { threads: 0, subagents: 0, waiting: 0 };
      if (t3Answered)
        unknownSince ??= opts.monotonic();
      agentCheck.failed(e instanceof Error ? e.message : String(e));
    }
  }
  let eventCursor = null;
  let nextDueAt = null;
  const dueSoon = () => nextDueAt !== null && nextDueAt - opts.clock() < DUE_SOON_MS;
  function readT3State() {
    const db = new DatabaseSync(opts.dbPath, { readOnly: true });
    try {
      const times = (sql) => {
        try {
          return db.prepare(sql).all().map((r) => typeof r.t === "string" ? Date.parse(r.t) : Number(r.t ?? NaN));
        } catch {
          return [];
        }
      };
      const recovering = `FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`;
      const now = opts.clock();
      const due = [
        ...times(`SELECT next_run_at AS t FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'`),
        ...times(`SELECT MIN(due_at) AS t FROM scheduled_task_webhook_pending WHERE state = 'pending'`),
        ...times(`SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS t ${recovering}`),
        ...times(`SELECT json_extract(payload_json, '$.snoozedUntil') AS t ${recovering}`)
      ].filter((t) => Number.isFinite(t) && now - t < OVERDUE_MS);
      nextDueAt = due.length > 0 ? Math.min(...due) : null;
      if (eventCursor === null) {
        eventCursor = Number(db.prepare("SELECT MAX(sequence) AS s FROM orchestration_events").get()?.s ?? 0);
        return false;
      }
      const events = db.prepare(`SELECT MAX(sequence) AS last, SUM(event_type IN (${PERSON_EVENTS.map(() => "?").join(",")})) AS person
           FROM orchestration_events WHERE sequence > ?`).get(...PERSON_EVENTS, eventCursor);
      eventCursor = events?.last ?? eventCursor;
      return Number(events?.person ?? 0) > 0;
    } finally {
      db.close();
    }
  }
  let keepAwakeUntil = (() => {
    try {
      const [until, boot] = readFileSync(opts.keepAwakePath, "utf8").split(" ");
      return boot === opts.bootId ? Number(until) || 0 : 0;
    } catch {
      return 0;
    }
  })();
  const keptAwake = () => opts.clock() < keepAwakeUntil;
  function keepAwake(minutes) {
    keepAwakeUntil = minutes === null ? Infinity : minutes > 0 ? opts.clock() + minutes * 60000 : 0;
    try {
      writeFileSync(opts.keepAwakePath, `${keepAwakeUntil} ${opts.bootId}`);
    } catch (e) {
      opts.log(`keep-awake not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (minutes !== 0)
      touch();
  }
  function schedule() {
    return { nextDueAt, keepAwakeUntil: keepAwakeUntil === Infinity ? opts.startedAt + SANDBOX_LIFETIME_MS : keepAwakeUntil };
  }
  sampleCpu();
  let lastTickAt = opts.clock();
  async function tick() {
    const now = opts.clock();
    if (now - lastTickAt > RESUMED_GAP_MS) {
      opts.log(`resumed after ${Math.round((now - lastTickAt) / 1000)} s, keep-awake ended`);
      keepAwake(0);
      touch();
    }
    lastTickAt = now;
    sampleCpu();
    await refreshWorking();
    let personActed = false;
    try {
      personActed = readT3State();
      stateCheck.worked();
    } catch (e) {
      stateCheck.failed(`T3 state unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (agentsWorking())
      return touch();
    if (personActed)
      return touch();
    if (keptAwake())
      return touch();
    if (cpuBusy())
      return hold();
    if (dueSoon())
      return hold();
  }
  function status() {
    return {
      busy: agentsBusy() || cpuBusy() || keptAwake() || dueSoon(),
      cpuBusy: cpuBusy(),
      agentsUnknown: unknownBusy(),
      workingThreads: working.threads,
      workingSubagents: working.subagents,
      waitingThreads: working.waiting,
      keepAwakeForever: keepAwakeUntil === Infinity,
      keepAwakeSecs: Number.isFinite(keepAwakeUntil) ? Math.max(0, Math.ceil((keepAwakeUntil - opts.clock()) / 1000)) : 0,
      idleSecs: Math.floor((opts.monotonic() - lastActivityAt) / 1000),
      nextDueAt,
      workDue: dueSoon()
    };
  }
  return { tick, status, activity: touch, keepAwake, schedule };
}

// apps/daemon/src/server.ts
import { createHash as createHash2, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
var MAX_FAILURES = 20;
var FAILURE_WINDOW_MS = 60000;
var LOCKOUT_MS = 5 * 60000;
var MAX_BODY_BYTES = 64 * 1024;
var MAX_KEEP_AWAKE_MINUTES = 24 * 60;
function createDaemon(opts) {
  if (!opts.secret)
    throw new Error("createDaemon needs a machine secret");
  const expected = digest(`Bearer ${opts.secret}`);
  let failures = [];
  let lockedUntil = 0;
  return createServer((req, res) => {
    const now = opts.clock();
    if (now < lockedUntil) {
      return send(res, 429, { error: "locked_out" }, { "retry-after": String(Math.ceil((lockedUntil - now) / 1000)) });
    }
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      failures = [...failures.filter((t) => t > now - FAILURE_WINDOW_MS), now];
      if (failures.length >= MAX_FAILURES) {
        lockedUntil = now + LOCKOUT_MS;
        opts.log(`${MAX_FAILURES} failed requests in ${FAILURE_WINDOW_MS / 1000} s, locked out for ${LOCKOUT_MS / 1000} s`);
      }
      return send(res, 401, { error: "unauthorized" });
    }
    const path = pathOf(req.url ?? "/");
    if (path === null)
      return send(res, 400, { error: "bad_request" });
    const status = () => ({ machineId: opts.machineId, sandboxId: opts.sandboxId, phase: "active", startedAt: opts.startedAt, ...opts.idle.status() });
    if (req.method === "GET" && path === "/status")
      return send(res, 200, status());
    if (req.method === "POST" && path === "/activity") {
      opts.idle.activity();
      return send(res, 200, status());
    }
    if (req.method === "POST" && path === "/keep-awake") {
      return void readJson(req).then((body) => {
        if (body === undefined)
          return send(res, 400, { error: "bad_request" });
        const minutes = typeof body === "object" && body !== null && !Array.isArray(body) ? body.minutes : undefined;
        const valid = minutes === null || Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_KEEP_AWAKE_MINUTES;
        if (!valid)
          return send(res, 400, { error: "invalid_minutes" });
        opts.idle.keepAwake(minutes);
        send(res, 200, status());
      });
    }
    return send(res, 404, { error: "not_found" });
  });
}
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES)
        chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES)
        return resolve(undefined);
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text === "" ? null : JSON.parse(text));
      } catch {
        resolve(undefined);
      }
    });
    req.on("error", () => resolve(undefined));
  });
}
function pathOf(target) {
  try {
    return new URL(target, "http://daemon").pathname;
  } catch {
    return null;
  }
}
function digest(text) {
  return createHash2("sha256").update(text).digest();
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

// apps/daemon/src/main.ts
var PORT = 3774;
var TICK_MS = 5000;
var NAMES = ["T3MODAL_MACHINE_ID", "T3MODAL_MACHINE_SECRET", "T3MODAL_CONTROLLER_URL", "MODAL_SANDBOX_ID"];
function log(line) {
  console.log(`${new Date().toISOString()} ${line}`);
}
var missing = NAMES.filter((name) => !process.env[name]);
if (missing.length > 0) {
  log(`missing ${missing.join(", ")}, exiting`);
  process.exit(1);
}
var env = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
var startedAt = Date.now();
var home = homedir();
var idle = createIdle({
  clock: Date.now,
  monotonic: () => performance.now(),
  t3Url: "http://127.0.0.1:3773",
  configPath: join(home, ".t3modal", "config.json"),
  dbPath: join(home, ".t3", "userdata", "statev2.sqlite"),
  readProcStat: () => readFileSync2("/proc/stat", "utf8"),
  cpuCount: availableParallelism(),
  keepAwakePath: join(home, ".t3modal", "keep-awake-until"),
  bootId: readFileSync2("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  startedAt,
  log
});
var server = createDaemon({
  secret: env.T3MODAL_MACHINE_SECRET,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId: env.MODAL_SANDBOX_ID,
  startedAt,
  clock: Date.now,
  log,
  idle
});
server.listen(PORT, "0.0.0.0", () => log(`listening on ${PORT}`));
createHeartbeat({
  controllerUrl: env.T3MODAL_CONTROLLER_URL,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId: env.MODAL_SANDBOX_ID,
  secret: env.T3MODAL_MACHINE_SECRET,
  clock: Date.now,
  log,
  schedule: idle.schedule
}).start();
async function loop() {
  await idle.tick().catch((e) => log(`tick failed: ${e instanceof Error ? e.message : String(e)}`));
  setTimeout(loop, TICK_MS);
}
loop();
