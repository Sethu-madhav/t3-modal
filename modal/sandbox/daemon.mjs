// apps/daemon/src/main.ts
import { readFileSync as readFileSync9 } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join as join6 } from "node:path";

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
  let sandboxId = opts.sandboxId;
  async function beat() {
    const body = Buffer.from(JSON.stringify({ sandboxId, ...opts.schedule() }));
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
      return null;
    }
    if (!res.ok)
      opts.log(`heartbeat answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    else
      await res.body?.cancel().catch(() => {});
    return res.status;
  }
  function start(intervalMs = 60000) {
    beat();
    const timer = setInterval(() => void beat(), intervalMs);
    return () => clearInterval(timer);
  }
  function moveTo(newSandboxId) {
    sandboxId = newSandboxId;
  }
  async function beatRestored(retryMs = 2000) {
    const target = sandboxId;
    const status = await beat();
    if (status === 409 && sandboxId === target) {
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      if (sandboxId === target)
        await beat();
    }
  }
  return { beat, start, moveTo, beatRestored };
}

// apps/daemon/src/idle.ts
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
var LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
var UNKNOWN_BUSY_MS = 30 * 60000;
var CPU_BUSY_CORES = 0.5;
var CPU_HOLD_MS = 30 * 60000;
var RESUMED_GAP_MS = 30000;
var DB_BUSY_MS = 1000;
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
var SELF_SETTLED = ["auth_refresh", "dynamic_tool_call"];
var SELF_SETTLED_JSON = JSON.stringify(SELF_SETTLED);
var delegated = (thread) => thread.lineage?.relationshipToParent === "subagent" || thread.delegatedFrom != null;
function waitsOnPerson(thread) {
  const request = thread.pendingRuntimeRequest;
  if (request == null || request.blocking === false)
    return false;
  if (SELF_SETTLED.includes(request.kind ?? ""))
    return false;
  return !(delegated(thread) && request.kind === "user_input" && request.userOnly !== true);
}
var WORK_BESIDE_PROMPT = `WITH waiting(thread_id, provider_thread_id, run_id, request_id, delegated) AS (
    SELECT json_extract(value, '$.id'), json_extract(value, '$.activeProviderThreadId'),
      json_extract(value, '$.activeRunId'), json_extract(value, '$.requestId'), json_extract(value, '$.delegated')
    FROM json_each(?1)
  )
  SELECT waiting.thread_id AS threadId, item.type AS kind,
    json_extract(item.payload_json, '$.childThreadId') AS childThreadId
  FROM waiting
  JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = waiting.thread_id
  LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
  WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
    AND item.status IN ('pending', 'running', 'waiting')
    AND run.status IS NOT 'rolled_back'
    AND json_extract(item.payload_json, '$.input.persistent') IS NOT 1
    AND (item.type = 'subagent' OR NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
      JOIN orchestration_v2_projection_nodes AS gate ON gate.node_id = request.node_id
      WHERE request.thread_id = waiting.thread_id AND request.status = 'pending'
        AND request.kind NOT IN (SELECT value FROM json_each(?2))
        AND json_extract(request.payload_json, '$.responseCapability.type') IN ('live', 'not_resumable')
        AND (waiting.delegated IS NOT 1 OR request.kind <> 'user_input')
        AND (gate.parent_node_id = item.node_id
          OR request.provider_turn_id = item.provider_turn_id
            AND json_extract(request.payload_json, '$.nativeRequestRef.nativeId')
              = json_extract(item.payload_json, '$.nativeItemRef.nativeId'))
    ))
  UNION ALL
  SELECT waiting.thread_id, json_extract(task.value, '$.kind'), json_extract(task.value, '$.childThreadId')
  FROM waiting
  JOIN orchestration_v2_projection_provider_threads AS roster
    ON roster.thread_id = waiting.thread_id
    AND roster.provider_thread_id = COALESCE(waiting.provider_thread_id, roster.provider_thread_id)
  JOIN json_each(roster.payload_json, '$.pendingBackgroundTasks') AS task
  WHERE json_type(roster.payload_json, '$.pendingBackgroundTasks') = 'array'
    AND (substr(json_extract(task.value, '$.taskId'), 1, 19) IS NOT 'pull-request-watch:'
      OR json_extract(task.value, '$.awaited') IS 1)
  UNION ALL
  SELECT waiting.thread_id, 'run', NULL
  FROM waiting
  WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
      JOIN orchestration_v2_projection_nodes AS gate ON gate.node_id = request.node_id
      WHERE request.runtime_request_id = waiting.request_id AND request.status = 'pending'
        AND gate.run_id = waiting.run_id
    ) AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS card
      WHERE card.turn_item_id = waiting.request_id AND card.type = 'secret_request'
        AND card.status = 'waiting' AND card.run_id = waiting.run_id
    )`;
function tickDatabase(path) {
  let db = null;
  let error = null;
  return {
    get() {
      if (error !== null)
        throw error;
      if (db === null) {
        try {
          db = new DatabaseSync(path, { readOnly: true, timeout: DB_BUSY_MS });
          db.exec("BEGIN");
          db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
        } catch (e) {
          db?.close();
          db = null;
          error = e;
          throw e;
        }
      }
      return db;
    },
    close() {
      db?.close();
    }
  };
}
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
  let useSeq = 0;
  let working = { threads: 0, subagents: 0, waiting: 0 };
  const agentsWorking = () => working.threads + working.subagents > 0;
  let unknownSince = null;
  let t3Answered = false;
  const unknownBusy = (mono) => unknownSince !== null && mono - unknownSince < UNKNOWN_BUSY_MS;
  let lastUsedAt = opts.monotonic();
  function hold() {
    useSeq++;
    lastActivityAt = opts.monotonic();
  }
  function touch() {
    lastUsedAt = opts.monotonic();
    hold();
  }
  let lastPersonAt = opts.monotonic();
  function personUse() {
    lastPersonAt = opts.monotonic();
    touch();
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
  const cpuBusy = (mono) => cpuLoad > CPU_BUSY_CORES && mono - lastUsedAt < CPU_HOLD_MS;
  function t3Token() {
    try {
      const token = JSON.parse(readFileSync(opts.configPath, "utf8")).t3Token;
      return typeof token === "string" && token !== "" ? token : null;
    } catch {
      return null;
    }
  }
  async function checkWorking(t3db) {
    const token = t3Token();
    if (token === null)
      throw new Error("agents unknown: no T3 token yet");
    const res = await fetch(new URL("/api/orchestration/shell", opts.t3Url), {
      headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(1e4)
    });
    if (!res.ok)
      throw new Error(`shell snapshot: HTTP ${res.status}`);
    const threads = (await res.json()).threads;
    if (!Array.isArray(threads))
      throw new Error("shell snapshot: no threads list");
    const shell = threads;
    const here = new Set(shell.filter((t) => t.creationSource !== "provider").map((t) => t.id));
    const ownWork = (work) => !(work.kind === "subagent" && here.has(work.childThreadId ?? ""));
    const holds = (task) => ownWork(task) && !(task.taskId.startsWith("pull-request-watch:") && task.awaited !== true);
    const running = (t) => t.activeRunId != null || t.activityRunStatus != null || LIVE_STATUSES.has(t.status ?? "");
    const waiting = shell.filter((t) => running(t) && waitsOnPerson(t));
    const besidePrompt = workingBesidePrompt(waiting, ownWork, t3db);
    const live = shell.filter((t) => (t.pendingBackgroundTasks ?? []).some(holds) || running(t) && (!waiting.includes(t) || besidePrompt.has(t.id)));
    const subagents = live.filter((t) => t.lineage?.relationshipToParent === "subagent").length;
    return { threads: live.length - subagents, subagents, waiting: waiting.length };
  }
  const workCheck = failures(opts.log);
  function workingBesidePrompt(waiting, ownWork, t3db) {
    if (waiting.length === 0)
      return new Set;
    try {
      const threads = waiting.map((t) => ({
        id: t.id,
        activeProviderThreadId: t.activeProviderThreadId ?? null,
        activeRunId: t.activeRunId ?? null,
        requestId: t.pendingRuntimeRequest?.id ?? null,
        delegated: delegated(t)
      }));
      const rows = t3db.get().prepare(WORK_BESIDE_PROMPT).all(JSON.stringify(threads), SELF_SETTLED_JSON);
      workCheck.worked();
      return new Set(rows.filter(ownWork).map((r) => r.threadId));
    } catch (e) {
      workCheck.failed(`background work unavailable: ${e instanceof Error ? e.message : String(e)}`);
      return new Set(waiting.map((t) => t.id));
    }
  }
  const agentCheck = failures(opts.log);
  const stateCheck = failures(opts.log);
  async function refreshWorking(t3db) {
    try {
      working = await checkWorking(t3db);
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
  const dueAt = (now) => nextDueAt !== null && now - nextDueAt < OVERDUE_MS ? nextDueAt : null;
  const dueSoon = (now) => {
    const at = dueAt(now);
    return at !== null && at - now < DUE_SOON_MS;
  };
  function readT3State(now, t3db) {
    const db = t3db.get();
    let personActed = false;
    if (eventCursor === null) {
      eventCursor = Number(db.prepare("SELECT MAX(sequence) AS s FROM orchestration_events").get()?.s ?? 0);
    } else {
      const events = db.prepare(`SELECT MAX(sequence) AS last, SUM(event_type IN (${PERSON_EVENTS.map(() => "?").join(",")})
             OR event_type = 'runtime-request.updated' AND CASE WHEN json_valid(payload_json) THEN
               json_extract(payload_json, '$.status') = 'resolved'
                 AND json_extract(payload_json, '$.kind') NOT IN (SELECT value FROM json_each(?)) END) AS person
           FROM orchestration_events WHERE sequence > ?`).get(...PERSON_EVENTS, SELF_SETTLED_JSON, eventCursor);
      eventCursor = events?.last ?? eventCursor;
      personActed = Number(events?.person ?? 0) > 0;
    }
    const times = (sql, ...params) => {
      try {
        return db.prepare(sql).all(...params).map((r) => typeof r.t === "string" ? Date.parse(r.t) : Number(r.t ?? NaN));
      } catch {
        return [];
      }
    };
    const recovering = `FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1`;
    const due = [
      ...times(`SELECT next_run_at AS t FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'`),
      ...times(`SELECT MIN(due_at) AS t FROM scheduled_task_webhook_pending WHERE state = 'pending' AND due_at > ?`, now - OVERDUE_MS),
      ...times(`SELECT json_extract(payload_json, '$.limitRecovery.resetAt') AS t ${recovering}`),
      ...times(`SELECT json_extract(payload_json, '$.snoozedUntil') AS t ${recovering}`)
    ].filter((t) => Number.isFinite(t) && now - t < OVERDUE_MS);
    nextDueAt = due.length > 0 ? Math.min(...due) : null;
    return personActed;
  }
  let keepAwakeUntil = (() => {
    try {
      const [until, boot] = readFileSync(opts.keepAwakePath, "utf8").split(" ");
      return boot === opts.bootId ? Number(until) || 0 : 0;
    } catch {
      return 0;
    }
  })();
  const keptAwake = (now) => now < keepAwakeUntil;
  function saveKeepAwake(until) {
    keepAwakeUntil = until;
    try {
      writeFileSync(opts.keepAwakePath, `${keepAwakeUntil} ${opts.bootId}`);
    } catch (e) {
      opts.log(`keep-awake not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  sampleCpu();
  let startedAt = opts.startedAt;
  let lastSeenAt = opts.clock();
  function wallClock() {
    const now = opts.clock();
    if (now - lastSeenAt > RESUMED_GAP_MS) {
      opts.log(`resumed after ${Math.round((now - lastSeenAt) / 1000)} s, keep-awake ended`);
      saveKeepAwake(0);
      cpuLoad = 0;
      cpuPrev = null;
      personUse();
    }
    lastSeenAt = now;
    return now;
  }
  function keepAwake(minutes) {
    const now = wallClock();
    saveKeepAwake(minutes === null ? Infinity : minutes > 0 ? now + minutes * 60000 : 0);
    if (minutes !== 0)
      personUse();
  }
  function activity() {
    wallClock();
    personUse();
  }
  function restored(newStartedAt) {
    startedAt = newStartedAt;
    lastSeenAt = opts.clock();
    saveKeepAwake(0);
    cpuLoad = 0;
    cpuPrev = null;
    personUse();
  }
  function schedule() {
    const now = wallClock();
    return { nextDueAt: dueAt(now), keepAwakeUntil: keepAwakeUntil === Infinity ? startedAt + SANDBOX_LIFETIME_MS : keepAwakeUntil };
  }
  async function tick() {
    const now = wallClock();
    const kept = keptAwake(now);
    sampleCpu();
    const t3db = tickDatabase(opts.dbPath);
    let personActed = false;
    try {
      await refreshWorking(t3db);
      try {
        personActed = readT3State(now, t3db);
        stateCheck.worked();
      } catch (e) {
        stateCheck.failed(`T3 state unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      t3db.close();
    }
    if (personActed)
      return personUse();
    if (agentsWorking())
      return touch();
    if (kept)
      return touch();
    const mono = opts.monotonic();
    if (cpuBusy(mono))
      return hold();
    if (dueSoon(now))
      return hold();
  }
  function status() {
    const now = wallClock();
    const mono = opts.monotonic();
    const cpu = cpuBusy(mono);
    const unknown = unknownBusy(mono);
    const kept = keptAwake(now);
    const due = dueSoon(now);
    return {
      busy: agentsWorking() || unknown || cpu || kept || due,
      cpuBusy: cpu,
      agentsUnknown: unknown,
      workingThreads: working.threads,
      workingSubagents: working.subagents,
      waitingThreads: working.waiting,
      keepAwakeForever: keepAwakeUntil === Infinity,
      keepAwakeSecs: kept && Number.isFinite(keepAwakeUntil) ? Math.ceil((keepAwakeUntil - now) / 1000) : 0,
      idleSecs: Math.floor((mono - lastActivityAt) / 1000),
      nextDueAt: dueAt(now),
      workDue: due
    };
  }
  function idleMs() {
    wallClock();
    return opts.monotonic() - lastActivityAt;
  }
  function personIdleMs() {
    wallClock();
    return opts.monotonic() - lastPersonAt;
  }
  function activitySeq() {
    wallClock();
    return useSeq;
  }
  return { tick, status, activity, keepAwake, schedule, restored, idleMs, activitySeq, resetIdle: hold, startedAt: () => startedAt, personIdleMs };
}

// apps/daemon/src/projects.ts
import { execFile } from "node:child_process";
import { randomBytes as randomBytes2, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync as mkdirSync2,
  openSync,
  readFileSync as readFileSync3,
  realpathSync,
  renameSync as renameSync2,
  rmSync as rmSync2,
  statSync,
  writeFileSync as writeFileSync3,
  writeSync
} from "node:fs";
import { dirname as dirname2, join, normalize, relative } from "node:path";

// apps/daemon/src/server.ts
import { createHash as createHash2, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

// apps/daemon/src/restored.ts
import { mkdirSync, readFileSync as readFileSync2, renameSync, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname } from "node:path";
var SANDBOX_ID = /^sb-[0-9A-Za-z]{1,61}$/;
function saveRestored(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync2(tmp, JSON.stringify(state) + `
`, { mode: 384 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
function loadRestored(path, bootId) {
  let text;
  try {
    text = readFileSync2(path, "utf8");
  } catch {
    return null;
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    return null;
  const { sandboxId, startedAt, bootId: savedBoot } = doc;
  if (savedBoot !== bootId || typeof sandboxId !== "string" || !SANDBOX_ID.test(sandboxId))
    return null;
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0)
    return null;
  return { sandboxId, startedAt };
}
function sandboxStart(input) {
  if (input.saved)
    return input.saved.startedAt;
  const env = input.env !== undefined && /^[1-9][0-9]*$/.test(input.env) ? Number(input.env) : NaN;
  if (Number.isSafeInteger(env) && env <= input.now)
    return env;
  return Number.isFinite(input.uptimeMs) ? input.now - input.uptimeMs : input.now;
}

// apps/daemon/src/server.ts
var MAX_FAILURES = 20;
var FAILURE_WINDOW_MS = 60000;
var LOCKOUT_MS = 5 * 60000;
var MAX_BODY_BYTES = 64 * 1024;
var T3_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
var MAX_KEEP_AWAKE_MINUTES = 24 * 60;
var PASSIVE_SLEEPER = {
  status: () => ({ phase: "active", drain: null }),
  drain: () => ({ ok: false, error: "busy" }),
  rollover: () => ({ ok: false, error: "busy" }),
  sleepAck: () => ({ ok: false, error: "stale_sequence" }),
  notifyUse: () => {},
  beginMaintenance: () => () => {},
  checkpointBackup: async () => "busy",
  checkpointDone: () => false,
  restored: () => {}
};
function createDaemon(opts) {
  if (!opts.secret)
    throw new Error("createDaemon needs a machine secret");
  const sleeper = opts.sleeper ?? PASSIVE_SLEEPER;
  const expected = digest(`Bearer ${opts.secret}`);
  let failures = [];
  let lockedUntil = 0;
  const provisionRoute = provisionHandler(opts, sleeper);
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
    const status = () => ({
      machineId: opts.machineId,
      sandboxId: opts.sandboxId,
      ...sleeper.status(),
      startedAt: opts.startedAt,
      ...opts.idle.status(),
      provisioned: opts.provisioner.provisioned()
    });
    if (req.method === "GET" && path === "/status")
      return send(res, 200, status());
    if (req.method === "POST" && path === "/activity") {
      opts.idle.activity();
      sleeper.notifyUse();
      return send(res, 200, status());
    }
    if (req.method === "POST" && path === "/keep-awake") {
      return void readJson(req).then((body) => {
        if (body === undefined)
          return send(res, 400, { error: "bad_request" }, { connection: "close" });
        const minutes = typeof body === "object" && body !== null ? body.minutes : undefined;
        const valid = minutes === null || Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_KEEP_AWAKE_MINUTES;
        if (!valid)
          return send(res, 400, { error: "invalid_minutes" });
        opts.idle.keepAwake(minutes);
        if (minutes !== 0)
          sleeper.notifyUse();
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/drain") {
      return void readJson(req).then((body) => {
        if (body === undefined)
          return send(res, 400, { error: "bad_request" }, { connection: "close" });
        const request = drainRequest(body);
        if (request === null)
          return send(res, 400, { error: "invalid_drain" });
        const result = sleeper.drain(request);
        if (!result.ok)
          return send(res, 409, { error: result.error });
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/sleep-ack") {
      return void readJson(req).then((body) => {
        if (body === undefined)
          return send(res, 400, { error: "bad_request" }, { connection: "close" });
        const sequence = sleepAckSequence(body);
        if (sequence === null)
          return send(res, 400, { error: "invalid_sequence" });
        const result = sleeper.sleepAck(sequence);
        if (!result.ok)
          return send(res, 409, { error: result.error });
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/provision")
      return provisionRoute.provision(req, res);
    if (req.method === "POST" && path === "/restored")
      return void restored(req, res, opts, sleeper, status);
    if (req.method === "POST" && path === "/restart-t3")
      return provisionRoute.restartT3(res);
    if (req.method === "POST" && path === "/backup")
      return void checkpointBackup(res, opts, sleeper);
    if (req.method === "POST" && path === "/rollover") {
      const result = sleeper.rollover();
      return result.ok ? send(res, 200, { rollover: result.rollover }) : send(res, 409, { error: result.error });
    }
    if (req.method === "POST" && path === "/backup/done")
      return send(res, 200, { released: sleeper.checkpointDone() });
    if (opts.projects && (path === "/projects" || path.startsWith("/projects/")))
      return opts.projects(req, res, path);
    return send(res, 404, { error: "not_found" });
  });
}
async function restored(req, res, opts, sleeper, status) {
  const body = await readJson(req);
  if (body === undefined)
    return send(res, 400, { error: "bad_request" }, { connection: "close" });
  const { sandboxId, startedAt } = typeof body === "object" && body !== null ? body : {};
  if (typeof sandboxId !== "string" || !SANDBOX_ID.test(sandboxId) || !Number.isSafeInteger(startedAt) || startedAt <= 0) {
    return send(res, 400, { error: "invalid_restore" });
  }
  if (opts.restoredPath && opts.bootId) {
    try {
      saveRestored(opts.restoredPath, { sandboxId, startedAt, bootId: opts.bootId });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.log(`restored state not saved: ${message}`);
      return send(res, 500, { error: "restore_save_failed", message });
    }
  }
  opts.sandboxId = sandboxId;
  opts.startedAt = startedAt;
  opts.idle.restored?.(startedAt);
  sleeper.restored(sandboxId);
  let notified = false;
  const notify = () => {
    if (notified)
      return;
    notified = true;
    opts.onRestored?.(sandboxId, startedAt);
  };
  res.once("finish", notify);
  res.once("close", notify);
  send(res, 200, status());
}
async function checkpointBackup(res, opts, sleeper) {
  try {
    const result = await sleeper.checkpointBackup();
    if (result === "busy")
      return send(res, 409, { error: "busy" });
    send(res, 200, { backup: result });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    opts.log(`checkpoint backup failed: ${message}`);
    send(res, 500, { error: "backup_failed", message });
  }
}
function provisionHandler(opts, sleeper) {
  let provisioning = Promise.resolve();
  let restarting = false;
  let exited = false;
  const restartOnce = () => {
    if (exited)
      return;
    exited = true;
    opts.restartSelf();
  };
  const provision = (req, res) => void readJson(req).then((body) => {
    if (body === undefined)
      return send(res, 400, { error: "bad_request" }, { connection: "close" });
    const request = provisionRequest(body);
    if (request === null)
      return send(res, 400, { error: "invalid_provision" });
    const release = sleeper.beginMaintenance();
    if (release === null)
      return send(res, 409, { error: "busy" });
    opts.idle.activity();
    const run = provisioning.then(() => {
      if (restarting)
        return null;
      return opts.provisioner.provision(request).then((result) => {
        if (result.restartDaemon)
          restarting = true;
        return result;
      });
    }).finally(() => {
      if (!restarting)
        release();
    });
    provisioning = run.catch(() => {});
    run.then((result) => {
      if (result === null)
        return send(res, 503, { error: "restarting" }, { connection: "close" });
      const { answer, restartDaemon } = result;
      opts.log(`provisioned${answer.upstreamToken === undefined ? "" : " with a new upstream token"}${restartDaemon ? ", restarting for the new daemon" : ""}`);
      if (restartDaemon) {
        if (res.destroyed) {
          restartOnce();
          return;
        }
        res.once("finish", restartOnce);
        res.once("close", restartOnce);
        send(res, 200, answer, { connection: "close" });
        return;
      }
      send(res, 200, answer);
    }, (e) => {
      const message = e instanceof Error ? e.message : String(e);
      opts.log(`provision failed: ${message}`);
      send(res, 500, { error: "provision_failed", message });
    });
  });
  const restartT3 = (res) => {
    const release = sleeper.beginMaintenance();
    if (release === null)
      return send(res, 409, { error: "busy" });
    opts.idle.activity();
    const run = provisioning.then(() => restarting ? null : opts.restartT3()).finally(release);
    provisioning = run.catch(() => {});
    run.then((pid) => {
      if (pid === null)
        return send(res, 503, { error: "restarting" }, { connection: "close" });
      send(res, 200, { pid });
    }, (e) => {
      const message = e instanceof Error ? e.message : String(e);
      opts.log(`restart-t3 failed: ${message}`);
      send(res, 500, { error: "restart_failed", message });
    });
  };
  return { provision, restartT3 };
}
function drainRequest(body) {
  if (body === null)
    return { wakeAfter: false };
  if (typeof body !== "object" || Array.isArray(body))
    return null;
  const { wakeAfter = false, mode } = body;
  if (typeof wakeAfter !== "boolean")
    return null;
  if (mode !== undefined && mode !== "disk" && mode !== "memory")
    return null;
  return mode === undefined ? { wakeAfter } : { wakeAfter, mode };
}
function sleepAckSequence(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return null;
  const { sequence } = body;
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}
function provisionRequest(body) {
  if (typeof body !== "object" || body === null)
    return null;
  const { t3Version, mintUpstream = false } = body;
  if (typeof t3Version !== "string" || !T3_VERSION.test(t3Version) || typeof mintUpstream !== "boolean")
    return null;
  return { t3Version, mintUpstream };
}
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES)
        return resolve(undefined);
      chunks.push(chunk);
    });
    req.on("end", () => {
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

// apps/daemon/src/projects.ts
var HOLD_CAP_MS = 30 * 60000;
var MAX_ENV_BYTES = 16 * 1024;
var CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
function createProjects(opts) {
  const projectsDir = join(opts.home, "projects");
  const recordsDir = join(opts.home, ".t3modal", "clones");
  const clones = new Map;
  const running = new Map;
  const recordPath = (name) => join(recordsDir, `${name}.json`);
  function readRecord(name) {
    try {
      const parsed = JSON.parse(readFileSync3(recordPath(name), "utf8"));
      return { path: String(parsed.path), remoteUrl: String(parsed.remoteUrl), state: parsed.state === "complete" ? "complete" : "running" };
    } catch (e) {
      const code = e.code;
      return code === "ENOENT" || code === "ENOTDIR" ? null : { path: join(projectsDir, name), remoteUrl: "", state: "running" };
    }
  }
  function writeRecord(name, record) {
    mkdirSync2(recordsDir, { recursive: true });
    const temp = `${recordPath(name)}.tmp`;
    writeFileSync3(temp, `${JSON.stringify(record)}
`);
    renameSync2(temp, recordPath(name));
  }
  async function cleanUpClone(name, path) {
    try {
      if (await opts.t3.cloneRunning(path)) {
        opts.log(`T3 still clones ${name}, so its folder stays until the next add of it`);
        return "running";
      }
      const projectId = await opts.t3.findProject(path);
      if (projectId !== null)
        await opts.t3.deleteProject(projectId);
      rmSync2(path, { recursive: true, force: true });
      rmSync2(recordPath(name), { force: true });
      return "removed";
    } catch (e) {
      opts.log(`cleaning up the clone of ${name} failed, so the next add of it tries again: ${e instanceof Error ? e.message : String(e)}`);
      return "failed";
    }
  }
  async function add(req, res) {
    const body = await readJson(req);
    if (body === undefined)
      return send(res, 400, { error: "bad_request" }, { connection: "close" });
    const repo = parseRepo(typeof body === "object" && body !== null ? body.repo : undefined);
    if (repo === null)
      return send(res, 400, { error: "invalid_repo" });
    const { remoteUrl, name } = repo;
    const path = join(projectsDir, name);
    for (let inFlight = running.get(path);inFlight; inFlight = running.get(path)) {
      const clone = await inFlight;
      if (clone)
        return send(res, 202, { cloneId: clone.cloneId, projectId: clone.projectId, path });
    }
    let resolveSlot;
    running.set(path, new Promise((resolve) => resolveSlot = resolve));
    let clone = null;
    try {
      clone = await addUnlessRunning(res, remoteUrl, name, path);
    } finally {
      if (clone === null)
        running.delete(path);
      resolveSlot(clone);
    }
  }
  async function addUnlessRunning(res, remoteUrl, name, path) {
    await opts.t3.revokeLeftovers();
    let record = readRecord(name);
    if (record?.state === "running") {
      opts.log(`clone of ${name} never finished, so its project and folder are removed before it starts again`);
      const cleanup = await cleanUpClone(name, path);
      if (cleanup === "running") {
        send(res, 409, { error: "busy", message: `T3 is still running a clone into ${path}, so retry once it ends` });
        return null;
      }
      if (cleanup === "failed") {
        send(res, 502, { error: "clone_failed", message: `cleaning up an unfinished clone of ${name} failed` });
        return null;
      }
      record = null;
    }
    if (existsSync(path)) {
      if (record === null && !await isCompleteRepo(path)) {
        send(res, 409, { error: "incomplete_clone", message: `${path} holds no complete git checkout` });
        return null;
      }
      const projectId = await originOf(path) === remoteUrl ? await opts.t3.findProject(path) : null;
      if (projectId === null) {
        send(res, 409, { error: "project_exists", message: `${path} already exists` });
        return null;
      }
      excludeEnv(path, opts.log);
      rmSync2(recordPath(name), { force: true });
      send(res, 200, { existing: true, projectId, path });
      return null;
    }
    const untilRollover = opts.untilForcedRollover();
    if (untilRollover <= 0) {
      send(res, 409, { error: "busy", message: "the machine is about to roll over" });
      return null;
    }
    const capMs = Math.min(opts.holdCapMs ?? HOLD_CAP_MS, untilRollover);
    const hold = opts.beginMaintenance();
    if (hold === null) {
      send(res, 409, { error: "busy" });
      return null;
    }
    let held = true;
    const release = () => {
      if (held)
        hold();
      held = false;
    };
    try {
      mkdirSync2(projectsDir, { recursive: true });
      writeRecord(name, { path, remoteUrl, state: "running" });
    } catch (e) {
      release();
      const message = `recording the clone of ${name} failed: ${e.code ?? String(e)}`;
      opts.log(message);
      send(res, 500, { error: "clone_failed", message });
      return null;
    }
    let started;
    try {
      started = await opts.t3.startClone({ remoteUrl, destinationPath: path, title: name });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.log(`clone of ${name} failed to start: ${message}`);
      await cleanUpClone(name, path);
      release();
      send(res, 502, { error: "clone_failed", message });
      return null;
    }
    const clone = { cloneId: randomUUID(), projectId: started.projectId, path, state: "running", error: null };
    clones.set(clone.cloneId, clone);
    opts.log(`cloning ${name}`);
    const cap = setTimeout(() => {
      const why = capMs === untilRollover ? "at the forced rollover" : `after ${capMs / 60000} min`;
      opts.log(`clone of ${name} still running ${why}, so it no longer holds off sleep`);
      release();
    }, capMs);
    cap.unref();
    started.finished.catch((e) => ({ phase: "failed", error: e instanceof Error ? e.message : String(e) })).then(async (outcome) => {
      if (outcome.phase === "done") {
        excludeEnv(path, opts.log);
        try {
          writeRecord(name, { path, remoteUrl, state: "complete" });
          rmSync2(recordPath(name), { force: true });
        } catch (e) {
          opts.log(`closing the record of the clone of ${name} failed: ${e.code ?? String(e)}`);
        }
        opts.log(`cloned ${name}`);
      } else {
        opts.log(`clone of ${name} failed: ${outcome.error}`);
        await cleanUpClone(name, path);
      }
      clone.error = outcome.phase === "failed" ? outcome.error : null;
      clone.state = outcome.phase;
    }).finally(() => {
      clearTimeout(cap);
      running.delete(path);
      release();
    });
    send(res, 202, { cloneId: clone.cloneId, projectId: clone.projectId, path });
    return clone;
  }
  async function writeEnv(req, res) {
    const body = await readJson(req);
    if (body === undefined)
      return send(res, 400, { error: "bad_request" }, { connection: "close" });
    const { projectPath, contents } = typeof body === "object" && body !== null ? body : {};
    const folder = projectFolder(projectsDir, projectPath);
    if (folder === null)
      return send(res, 400, { error: "invalid_project_path" });
    if (typeof contents !== "string" || Buffer.byteLength(contents) > MAX_ENV_BYTES || CONTROL.test(contents)) {
      return send(res, 400, { error: "invalid_env", message: `contents must be text of at most ${MAX_ENV_BYTES} bytes, with no control characters but tab, LF and CR` });
    }
    const target = join(folder.path, ".env");
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile())
      return send(res, 409, { error: "env_not_a_file", message: `${target} is not a regular file` });
    const name = relative(projectsDir, folder.path);
    const temp = join(folder.path, `.env.t3modal-${randomBytes2(6).toString("hex")}`);
    let dir = null;
    try {
      dir = openSync(folder.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!sameFile(fstatSync(dir), folder))
        throw Object.assign(new Error("the folder changed"), { code: "EFOLDERCHANGED" });
      const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 384);
      try {
        writeSync(fd, contents);
        fchmodSync(fd, 384);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (!sameFile(lstatSync(folder.path), folder))
        throw Object.assign(new Error("the folder changed"), { code: "EFOLDERCHANGED" });
      renameSync2(temp, target);
      fsyncSync(dir);
    } catch (e) {
      rmSync2(temp, { force: true });
      const message = `writing .env for ${name} failed: ${e.code ?? "error"}`;
      opts.log(message);
      return send(res, 500, { error: "env_write_failed", message });
    } finally {
      if (dir !== null)
        closeSync(dir);
    }
    const repo = repoRoot(projectsDir, folder.path);
    if (repo !== null)
      excludeEnv(repo, opts.log);
    const bytes = Buffer.byteLength(contents);
    opts.log(`wrote .env for ${name} (${bytes} bytes)`);
    send(res, 200, { path: target, bytes });
  }
  return (req, res, path) => {
    if (req.method === "POST" && path === "/projects")
      return void add(req, res);
    if (req.method === "POST" && path === "/projects/env")
      return void writeEnv(req, res);
    const cloneMatch = /^\/projects\/clones\/([^/]+)$/.exec(path);
    if (req.method === "GET" && cloneMatch) {
      const clone = clones.get(cloneMatch[1]);
      if (!clone)
        return send(res, 404, { error: "unknown_clone" });
      return send(res, 200, { ...clone });
    }
    send(res, 404, { error: "not_found" });
  };
}
function projectFolder(projectsDir, projectPath) {
  if (typeof projectPath !== "string" || normalize(projectPath) !== projectPath)
    return null;
  if (projectPath.endsWith("/") || !projectPath.startsWith(`${projectsDir}/`))
    return null;
  try {
    const expected = join(realpathSync(projectsDir), relative(projectsDir, projectPath));
    if (realpathSync(projectPath) !== expected)
      return null;
    const stat = statSync(expected);
    return stat.isDirectory() ? { path: projectPath, dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function repoRoot(projectsDir, folder) {
  for (let dir = folder;dir.startsWith(`${projectsDir}/`); dir = dirname2(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory())
      return dir;
  }
  return null;
}
function git(dir, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, ...args], { env: { HOME: process.env.HOME ?? "/", PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" }, timeout: 30000 }, (error, stdout) => resolve(error ? null : stdout));
  });
}
async function isCompleteRepo(dir) {
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false }))
    return false;
  if (await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]) === null)
    return false;
  return await git(dir, ["ls-files", "--deleted"]) === "";
}
async function originOf(dir) {
  if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false }))
    return null;
  const out = await git(dir, ["config", "--get", "remote.origin.url"]);
  return out === null ? null : out.trim().replace(/\/$/, "").replace(/\.git$/, "");
}
function excludeEnv(path, log) {
  const exclude = join(path, ".git", "info", "exclude");
  try {
    const current = existsSync(exclude) ? readFileSync3(exclude, "utf8") : "";
    if (current.split(`
`).includes(".env"))
      return;
    mkdirSync2(join(path, ".git", "info"), { recursive: true });
    appendFileSync(exclude, `${current === "" || current.endsWith(`
`) ? "" : `
`}.env
`);
  } catch (e) {
    log(`adding .env to ${exclude} failed: ${e.code ?? String(e)}`);
  }
}
var SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
function parseRepo(repo) {
  if (typeof repo !== "string")
    return null;
  if (!repo.includes(":")) {
    const parts = repo.split("/");
    if (parts.length !== 2 || !parts.every((p) => SEGMENT.test(p)))
      return null;
    const name = parts[1].replace(/\.git$/, "");
    return { remoteUrl: `https://github.com/${parts[0]}/${name}`, name };
  }
  let url;
  try {
    url = new URL(repo);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    return null;
  const parts = url.pathname.replace(/\/$/, "").split("/").slice(1);
  if (parts.length < 2 || !parts.every((p) => SEGMENT.test(p)))
    return null;
  const last = parts.at(-1).replace(/\.git$/, "");
  parts[parts.length - 1] = last;
  return { remoteUrl: `https://${url.host}/${parts.join("/")}`, name: last };
}

// apps/daemon/src/provision.ts
import { execFile as execFile2, spawn } from "node:child_process";
import { chmodSync, existsSync as existsSync2, mkdirSync as mkdirSync3, readFileSync as readFileSync4, renameSync as renameSync3, rmSync as rmSync3, statSync as statSync2, writeFileSync as writeFileSync4 } from "node:fs";
import { dirname as dirname3, join as join2 } from "node:path";
var TOKEN_TTL = "3650d";
var INSTALL_TIMEOUT_MS = 10 * 60000;
var MAX_INSTALLER_BYTES = 1024 * 1024;
function createProvisioner(opts) {
  const settingsPath = join2(opts.home, ".t3", "userdata", "settings.json");
  const configPath = join2(opts.home, ".t3modal", "config.json");
  const daemonPath = join2(opts.home, ".t3modal", "daemon.mjs");
  const installerPath = join2(opts.home, ".t3modal", "t3-install.sh");
  const restartPendingPath = join2(opts.home, ".t3modal", "t3-restart-pending");
  const writeConfig = (config) => writeAtomic(configPath, JSON.stringify(config, null, 2) + `
`, 384);
  const baseEnv = () => ({ HOME: opts.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" });
  function t3(args) {
    return new Promise((resolve, reject) => {
      execFile2(opts.t3Bin, args, { env: baseEnv(), timeout: 60000 }, (error, stdout) => {
        if (error)
          reject(new Error(`t3 ${args.slice(0, 3).join(" ")} failed: ${error.code ?? error.signal}`));
        else
          resolve(stdout);
      });
    });
  }
  async function installT3(version) {
    const got = await fetch(opts.installUrl, { signal: AbortSignal.timeout(60000) });
    if (!got.ok)
      throw new Error(`downloading install.sh failed: HTTP ${got.status}`);
    const script = await readBounded(got, MAX_INSTALLER_BYTES);
    if (script.length === 0)
      throw new Error("downloading install.sh returned an empty script");
    mkdirSync3(dirname3(installerPath), { recursive: true });
    rmSync3(installerPath, { force: true });
    try {
      writeFileSync4(installerPath, script, { mode: 384 });
      await runInstaller(version);
    } finally {
      rmSync3(installerPath, { force: true });
    }
  }
  function runInstaller(version) {
    return new Promise((resolve, reject) => {
      const child = spawn("sh", [installerPath], {
        env: { ...baseEnv(), T3CODE_VERSION: version },
        cwd: opts.home,
        stdio: "ignore",
        detached: true
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, opts.installTimeoutMs ?? INSTALL_TIMEOUT_MS);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`installing T3 ${version} failed: ${error.code ?? error.message}`));
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (timedOut)
          reject(new Error(`installing T3 ${version} timed out`));
        else if (code === 0)
          resolve();
        else
          reject(new Error(`installing T3 ${version} failed: ${code ?? signal}`));
      });
    });
  }
  async function mint(scopes, label) {
    const scopeArgs = scopes.flatMap((s) => ["--scope", s]);
    const token = (await t3(["auth", "session", "issue", ...scopeArgs, "--ttl", TOKEN_TTL, "--label", label, "--token-only"])).trim();
    if (!/^\S+$/.test(token))
      throw new Error(`t3 auth session issue printed no token`);
    return token;
  }
  async function provision(req) {
    const installed = await installedT3Version();
    if (installed !== req.t3Version) {
      opts.log(`installing T3 ${req.t3Version} over ${installed}`);
      await installT3(req.t3Version);
      const now = await installedT3Version();
      if (now !== req.t3Version)
        throw new Error(`t3 --version reports ${now} after installing ${req.t3Version}`);
      writeAtomic(restartPendingPath, "", 384);
    }
    if (existsSync2(restartPendingPath)) {
      await opts.restartT3();
      rmSync3(restartPendingPath, { force: true });
    }
    const settings = readJsonFile(settingsPath);
    if (settings.linkedEnvironmentsEnabled !== true) {
      settings.linkedEnvironmentsEnabled = true;
      writeAtomic(settingsPath, JSON.stringify(settings, null, 2) + `
`, 384);
    }
    const config = readJsonFile(configPath);
    if (typeof config.t3Token !== "string" || config.t3Token === "") {
      config.t3Token = await mint(["orchestration:read"], "t3modal-daemon");
      writeConfig(config);
    } else if ((statSync2(configPath).mode & 511) !== 384) {
      chmodSync(configPath, 384);
    }
    const bundle = readFileSync4(join2(opts.sourceDir, "daemon.mjs"));
    const restartDaemon = !opts.runningBundle.equals(bundle);
    if (!readOrNull(daemonPath)?.equals(bundle))
      writeAtomic(daemonPath, bundle, 420);
    const environmentId = readFileSync4(join2(opts.home, ".t3", "userdata", "environment-id"), "utf8").trim();
    if (environmentId === "")
      throw new Error("environment-id is empty");
    const answer = { environmentId };
    if (req.mintUpstream)
      answer.upstreamToken = await mint([], "t3modal-proxy");
    if (restartDaemon)
      return { answer, restartDaemon };
    const revision = readFileSync4(join2(opts.sourceDir, "revision"), "utf8").trim();
    if (revision === "")
      throw new Error("revision is empty");
    const done = { t3Version: req.t3Version, revision };
    const latest = readJsonFile(configPath);
    const prev = latest.provisioned;
    if (prev?.t3Version !== done.t3Version || prev?.revision !== done.revision) {
      latest.provisioned = done;
      writeConfig(latest);
    }
    return { answer, restartDaemon };
  }
  async function installedT3Version() {
    const version = /[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?/.exec(await t3(["--version"]))?.[0];
    if (version === undefined)
      throw new Error("t3 --version printed no version");
    return version;
  }
  function provisioned() {
    try {
      const p = readJsonFile(configPath).provisioned ?? null;
      return p !== null && typeof p.t3Version === "string" && p.t3Version !== "" && typeof p.revision === "string" && p.revision !== "" ? { t3Version: p.t3Version, revision: p.revision } : null;
    } catch {
      return null;
    }
  }
  return { provision, provisioned };
}
function readJsonFile(path) {
  let text;
  try {
    text = readFileSync4(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT")
      return {};
    throw e;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${path} is not a JSON object`);
  return value;
}
function readOrNull(path) {
  try {
    return readFileSync4(path);
  } catch (e) {
    if (e.code === "ENOENT")
      return null;
    throw e;
  }
}
async function readBounded(res, maxBytes) {
  if (!res.body)
    return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`downloading install.sh failed: response over ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
function writeAtomic(path, text, mode) {
  mkdirSync3(dirname3(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync3(tmp, { force: true });
  try {
    writeFileSync4(tmp, text, { mode });
    renameSync3(tmp, path);
  } catch (e) {
    rmSync3(tmp, { force: true });
    throw e;
  }
}

// apps/daemon/src/restart.ts
import { mkdirSync as mkdirSync4, readFileSync as readFileSync5, rmSync as rmSync4, writeFileSync as writeFileSync5 } from "node:fs";
import { join as join3 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
var KILL_AFTER_MS = 1e4;
var START_TIMEOUT_MS = 65000;
var MAX_PID = 2147483647;
function createRestarter(opts) {
  const pidPath = join3(opts.stateDir, "t3.pid");
  const holdPath = join3(opts.stateDir, "t3.hold");
  const kill = opts.kill ?? ((pid, sig) => process.kill(pid, sig));
  let restarting = Promise.resolve();
  function readPid() {
    let text;
    try {
      text = readFileSync5(pidPath, "utf8");
    } catch (e) {
      if (e.code === "ENOENT")
        return null;
      throw e;
    }
    if (!/^[1-9][0-9]*\n?$/.test(text))
      return "unknown";
    const n = Number(text.trim());
    return Number.isSafeInteger(n) && n > 1 && n <= MAX_PID && n !== process.pid ? n : "unknown";
  }
  function signal(pid, sig) {
    try {
      kill(pid, sig);
      return true;
    } catch (e) {
      const code = e.code;
      if (code === "ESRCH")
        return true;
      if (code === "EPERM")
        return false;
      throw e;
    }
  }
  async function stop(abortSignal) {
    const termAt = new Map;
    const killed = new Set;
    let lastNew = performance.now();
    let goneSince = null;
    for (;; ) {
      const now = performance.now();
      const pid = readPid();
      if (pid === null) {
        goneSince ??= now;
        if (now - goneSince >= opts.settleMs)
          return;
      } else {
        goneSince = null;
        if (typeof pid === "number" && !termAt.has(pid)) {
          if (signal(pid, "SIGTERM")) {
            termAt.set(pid, now);
            lastNew = now;
          }
        } else if (typeof pid === "number" && !killed.has(pid) && now - termAt.get(pid) >= opts.killAfterMs) {
          if (signal(pid, "SIGKILL")) {
            killed.add(pid);
            opts.log(`T3 (pid ${pid}) ignored SIGTERM for ${opts.killAfterMs / 1000} s, sending SIGKILL`);
          }
        }
        if (now - lastNew >= opts.killAfterMs + opts.giveUpMs)
          throw new Error(`T3 did not stop within ${(opts.killAfterMs + opts.giveUpMs) / 1000} s`);
      }
      try {
        await sleep(opts.pollMs, undefined, abortSignal ? { signal: abortSignal } : undefined);
      } catch (e) {
        if (abortSignal?.aborted)
          throw new Error("stop aborted");
        throw e;
      }
    }
  }
  async function started() {
    const begun = performance.now();
    for (;; ) {
      const pid = readPid();
      if (typeof pid === "number")
        return pid;
      if (performance.now() - begun >= opts.startTimeoutMs)
        throw new Error(`T3 didn't start again within ${opts.startTimeoutMs / 1000} s`);
      await sleep(opts.pollMs);
    }
  }
  function enqueue(fn) {
    const run = restarting.then(fn);
    restarting = run.catch(() => {});
    return run;
  }
  function stopAndHold(abortSignal) {
    return enqueue(async () => {
      if (abortSignal?.aborted)
        throw new Error("stop aborted");
      mkdirSync4(opts.stateDir, { recursive: true });
      writeFileSync5(holdPath, "");
      try {
        await stop(abortSignal);
      } catch (e) {
        rmSync4(holdPath, { force: true });
        throw e;
      }
    });
  }
  function releaseAndStart() {
    return enqueue(async () => {
      rmSync4(holdPath, { force: true });
      const pid = await started();
      opts.log(`restarted T3, now pid ${pid}`);
      return pid;
    });
  }
  async function restartOnce() {
    mkdirSync4(opts.stateDir, { recursive: true });
    writeFileSync5(holdPath, "");
    try {
      await stop();
    } finally {
      rmSync4(holdPath, { force: true });
    }
    const pid = await started();
    opts.log(`restarted T3, now pid ${pid}`);
    return pid;
  }
  function restart() {
    return enqueue(restartOnce);
  }
  return { restart, stopAndHold, releaseAndStart };
}

// apps/daemon/src/sleep.ts
import { execFile as execFile3 } from "node:child_process";
import { randomBytes as randomBytes3 } from "node:crypto";
import { existsSync as existsSync4, mkdirSync as mkdirSync6, readFileSync as readFileSync6, renameSync as renameSync5, rmSync as rmSync6, writeFileSync as writeFileSync7 } from "node:fs";
import { dirname as dirname4 } from "node:path";
import { DatabaseSync as DatabaseSync3 } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

// apps/daemon/src/backup.ts
import { chmodSync as chmodSync2, existsSync as existsSync3, mkdirSync as mkdirSync5, readdirSync, renameSync as renameSync4, rmSync as rmSync5, writeFileSync as writeFileSync6 } from "node:fs";
import { join as join4 } from "node:path";
import { backup, DatabaseSync as DatabaseSync2 } from "node:sqlite";
var DB_BACKUP_NAME = "statev2.backup.sqlite";
var DB_BACKUP_MARKER_NAME = "db-backup.marker";
var DEFAULT_BACKUP_TIMEOUT_MS = 5000;
var TEMP_SUFFIX = /\.tmp(-journal|-wal|-shm)?$/;
async function backupDatabase(opts) {
  const backupPath = join4(opts.stateDir, DB_BACKUP_NAME);
  const markerPath = join4(opts.stateDir, DB_BACKUP_MARKER_NAME);
  rmSync5(markerPath, { force: true });
  let sourceDb;
  try {
    sourceDb = new DatabaseSync2(opts.dbPath, {
      readOnly: true,
      timeout: opts.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS
    });
  } catch (e) {
    if (existsSync3(opts.dbPath))
      throw e;
    clearDatabaseBackup(opts.stateDir);
    return "missing";
  }
  const backupTmp = join4(opts.stateDir, `${DB_BACKUP_NAME}.${process.pid}.tmp`);
  const markerTmp = join4(opts.stateDir, `${DB_BACKUP_MARKER_NAME}.${process.pid}.tmp`);
  const runBackup = opts.backupFn ?? ((db, destPath) => backup(db, destPath));
  let renamed = false;
  try {
    mkdirSync5(opts.stateDir, { recursive: true });
    removeWithSidecars(backupTmp);
    writeFileSync6(backupTmp, "", { mode: 384, flag: "wx" });
    chmodSync2(backupTmp, 384);
    await runBackup(sourceDb, backupTmp);
    chmodSync2(backupTmp, 384);
    renameSync4(backupTmp, backupPath);
    renamed = true;
    rmSync5(markerTmp, { force: true });
    writeFileSync6(markerTmp, `${DB_BACKUP_NAME}
`, { mode: 384 });
    renameSync4(markerTmp, markerPath);
    return "backed_up";
  } catch (e) {
    bestEffort(() => removeWithSidecars(backupTmp));
    if (renamed)
      bestEffort(() => removeWithSidecars(backupPath));
    bestEffort(() => rmSync5(markerTmp, { force: true }));
    bestEffort(() => rmSync5(markerPath, { force: true }));
    throw e;
  } finally {
    sourceDb.close();
  }
}
function removeWithSidecars(path) {
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    rmSync5(`${path}${suffix}`, { force: true });
}
function bestEffort(fn) {
  try {
    fn();
  } catch {}
}
function clearDatabaseBackup(stateDir) {
  rmSync5(join4(stateDir, DB_BACKUP_MARKER_NAME), { force: true });
  rmSync5(join4(stateDir, DB_BACKUP_NAME), { force: true });
  let entries;
  try {
    entries = readdirSync(stateDir);
  } catch {
    return;
  }
  const backupPrefix = `${DB_BACKUP_NAME}.`;
  const markerPrefix = `${DB_BACKUP_MARKER_NAME}.`;
  for (const name of entries) {
    if (TEMP_SUFFIX.test(name) && (name.startsWith(backupPrefix) || name.startsWith(markerPrefix))) {
      rmSync5(join4(stateDir, name), { force: true });
    }
  }
}

// apps/daemon/src/sleep.ts
var DEFAULT_IDLE_BEFORE_STANDBY_MS = 5 * 60000;
var DEFAULT_STANDBY_MS = 60 * 60000;
var DEFAULT_DRAIN_TIMEOUT_MS = 30000;
var MAX_DRAIN_TIMEOUT_SECS = 2147483;
var DEFAULT_OP_POLL_MS = 2000;
var DEFAULT_OP_TIMEOUT_MS = 20 * 60000;
var DEFAULT_STOPPING_RECOVERY_MS = 5 * 60000;
var DEFAULT_CHECKPOINT_HOLD_MS = 10 * 60000;
var ROLLOVER_SOFT_MS = 23 * 60 * 60000;
var ROLLOVER_FORCED_MS = (23 * 60 + 40) * 60000;
var DEFAULT_RECORD_TIMEOUT_MS = 1e4;
var DEFAULT_POST_RETRY_DELAYS_MS = [2000, 4000];
function defaultSync() {
  return new Promise((resolve, reject) => {
    execFile3("sync", [], { timeout: 60000 }, (error) => {
      if (error)
        reject(error);
      else
        resolve();
    });
  });
}
function defaultWalCheckpoint(dbPath, log) {
  if (!existsSync4(dbPath))
    return;
  const db = new DatabaseSync3(dbPath, { timeout: 5000 });
  try {
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (row && row.busy !== 0)
      log(`WAL checkpoint left busy=${row.busy}`);
  } finally {
    db.close();
  }
}
function createSleeper(opts) {
  const stateDir = opts.stateDir ?? dirname4(opts.sequencePath);
  const syncDisk = opts.sync ?? defaultSync;
  const checkpointWal = opts.walCheckpoint ?? ((path) => defaultWalCheckpoint(path, opts.log));
  const backupDb = opts.backupDb ?? (() => backupDatabase({ dbPath: opts.dbPath, stateDir }));
  const clearBackup = opts.clearBackup ?? (() => clearDatabaseBackup(stateDir));
  const opPollMs = opts.opPollMs ?? DEFAULT_OP_POLL_MS;
  const opTimeoutMs = opts.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  const stoppingRecoveryMs = opts.stoppingRecoveryMs ?? DEFAULT_STOPPING_RECOVERY_MS;
  const postRetryDelaysMs = opts.postRetryDelaysMs ?? DEFAULT_POST_RETRY_DELAYS_MS;
  let phase = "active";
  let sandboxId = opts.sandboxId;
  let standbySince = null;
  let standbyActivitySeq = 0;
  let activeDrain = null;
  let drainActivitySeq = 0;
  let drainKind = "sleep";
  let drainStartedMono = 0;
  let lastSequence = 0;
  let maintenanceDepth = 0;
  let checkpointHoldUntil = null;
  const checkpointHoldMs = opts.checkpointHoldMs ?? DEFAULT_CHECKPOINT_HOLD_MS;
  let runId = 0;
  let quiesceCancelled = false;
  let cancelController = null;
  let wakeDrain = null;
  let inFlightIdleTick = Promise.resolve();
  let closed = false;
  const closeController = new AbortController;
  const recordTimeoutMs = opts.recordTimeoutMs ?? DEFAULT_RECORD_TIMEOUT_MS;
  let recording = null;
  function startRecording() {
    dropRecording(false);
    if (!opts.terminals)
      return;
    const ac = new AbortController;
    const r = {
      ac,
      done: opts.terminals.record(ac.signal).catch(() => {}),
      timedOut: false,
      timer: setTimeout(() => {
        r.timedOut = true;
        ac.abort();
      }, recordTimeoutMs)
    };
    r.done.then(() => clearTimeout(r.timer));
    recording = r;
  }
  async function finishRecording() {
    const r = recording;
    if (!r)
      return;
    await Promise.race([r.done, new Promise((resolve) => r.ac.signal.addEventListener("abort", () => resolve(), { once: true }))]);
    clearTimeout(r.timer);
    if (r.timedOut) {
      opts.log(`recording terminal commands took over ${recordTimeoutMs / 1000} s, so the sleep goes on without them`);
      safeDiscard();
    }
  }
  function dropRecording(discard) {
    const r = recording;
    recording = null;
    if (r) {
      clearTimeout(r.timer);
      r.ac.abort();
    }
    if (discard && r)
      safeDiscard();
  }
  function safeDiscard() {
    try {
      opts.terminals?.discard();
    } catch (e) {
      opts.log(`removing the terminal record failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  function safeClearBackup() {
    try {
      clearBackup();
    } catch (e) {
      opts.log(`failed to clear database backup: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  function readConfig() {
    let idleBeforeStandbyMs = opts.timers?.idleBeforeStandbyMs ?? DEFAULT_IDLE_BEFORE_STANDBY_MS;
    let standbyMs = opts.timers?.standbyMs ?? DEFAULT_STANDBY_MS;
    let drainTimeoutMs = opts.timers?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    let memorySleep = opts.memorySleep ?? true;
    try {
      const parsed = JSON.parse(readFileSync6(opts.configPath, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const cfg = parsed;
        if (typeof cfg.idleBeforeStandbySecs === "number" && Number.isFinite(cfg.idleBeforeStandbySecs) && cfg.idleBeforeStandbySecs > 0) {
          idleBeforeStandbyMs = cfg.idleBeforeStandbySecs * 1000;
        }
        if (typeof cfg.standbySecs === "number" && Number.isFinite(cfg.standbySecs) && cfg.standbySecs >= 0) {
          standbyMs = cfg.standbySecs * 1000;
        }
        if (typeof cfg.drainTimeoutSecs === "number" && Number.isFinite(cfg.drainTimeoutSecs) && cfg.drainTimeoutSecs >= 0 && cfg.drainTimeoutSecs <= MAX_DRAIN_TIMEOUT_SECS) {
          drainTimeoutMs = cfg.drainTimeoutSecs * 1000;
        }
        if (typeof cfg.memorySleep === "boolean") {
          memorySleep = cfg.memorySleep;
        }
      }
    } catch {}
    return { idleBeforeStandbyMs, standbyMs, drainTimeoutMs, memorySleep };
  }
  function nextSequence() {
    let stored = 0;
    try {
      const text = readFileSync6(opts.sequencePath, "utf8").trim();
      if (/^[1-9][0-9]*$/.test(text)) {
        const parsed = Number(text);
        if (Number.isSafeInteger(parsed))
          stored = parsed;
      }
    } catch {}
    const next = Math.max(stored, lastSequence) + 1;
    lastSequence = next;
    try {
      mkdirSync6(dirname4(opts.sequencePath), { recursive: true });
      const tmp = `${opts.sequencePath}.${process.pid}.tmp`;
      rmSync6(tmp, { force: true });
      writeFileSync7(tmp, `${next}
`, { mode: 384 });
      renameSync5(tmp, opts.sequencePath);
    } catch (e) {
      opts.log(`sleep sequence not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
    return next;
  }
  async function waitMs(ms, signal) {
    if (ms <= 0)
      return;
    const signals = signal ? [closeController.signal, signal] : [closeController.signal];
    const combined = AbortSignal.any(signals);
    if (combined.aborted)
      return;
    try {
      await delay(ms, undefined, { signal: combined });
    } catch {}
  }
  async function signedFetch(method, path, payload, signal) {
    const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
    const timestamp = Math.floor(opts.clock() / 1000);
    const nonce = randomBytes3(16).toString("hex");
    const headers = {
      "x-t3modal-machine": opts.machineId,
      "x-t3modal-timestamp": String(timestamp),
      "x-t3modal-nonce": nonce,
      "x-t3modal-signature": sign(opts.secret, { method, path, timestamp, nonce, body })
    };
    if (payload !== undefined)
      headers["content-type"] = "application/json";
    const signals = signal ? [AbortSignal.timeout(30000), closeController.signal, signal] : [AbortSignal.timeout(30000), closeController.signal];
    return fetch(new URL(path, opts.controllerUrl), {
      method,
      body: payload === undefined ? undefined : body,
      headers,
      signal: AbortSignal.any(signals)
    });
  }
  function cancelToActive(reason) {
    if (drainKind === "forced" && (phase === "draining" || phase === "quiescing"))
      return;
    if (phase === "standby") {
      phase = "active";
      standbySince = null;
      opts.log(`cancelled standby: ${reason}`);
    } else if (phase === "draining") {
      runId++;
      cancelController?.abort();
      cancelController = null;
      const wake = wakeDrain;
      wakeDrain = null;
      wake?.();
      phase = "active";
      activeDrain = null;
      dropRecording(true);
      opts.log(`cancelled draining: ${reason}`);
    } else if (phase === "quiescing") {
      if (!quiesceCancelled) {
        quiesceCancelled = true;
        cancelController?.abort();
        opts.log(`cancelling quiescing: ${reason}`);
      }
    }
  }
  function syncCancellation() {
    if (phase === "standby") {
      const seq = opts.idle.activitySeq();
      if (maintenanceDepth > 0 || opts.idle.status().busy || seq !== standbyActivitySeq) {
        cancelToActive("machine became active");
      }
    } else if (phase === "draining") {
      if (drainCancelled(opts.idle.status(), opts.idle.activitySeq()))
        cancelToActive("machine became active");
    }
  }
  function agentsHold(idleStatus) {
    return idleStatus.workingThreads + idleStatus.workingSubagents > 0 || idleStatus.agentsUnknown || idleStatus.cpuBusy;
  }
  function drainCancelled(idleStatus, seq) {
    if (maintenanceDepth > 0)
      return true;
    if (drainKind === "rollover")
      return agentsHold(idleStatus) || opts.idle.personIdleMs() <= opts.monotonic() - drainStartedMono;
    return idleStatus.busy || seq !== drainActivitySeq;
  }
  async function recoverToActive(myRun, resetIdle, mode) {
    if (mode === "disk") {
      try {
        await opts.releaseAndStart();
      } catch (e) {
        opts.log(`failed to restart T3 after sleep recovery: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      safeClearBackup();
    }
    if (myRun !== runId || closed)
      return;
    dropRecording(true);
    if (resetIdle)
      opts.idle.resetIdle();
    cancelController = null;
    activeDrain = null;
    quiesceCancelled = false;
    phase = "active";
  }
  async function requestSleep(manifest, myRun, stopSignal) {
    const path = `/machines/${opts.machineId}/sleep`;
    const payload = {
      sandboxId,
      sequence: manifest.sequence,
      acked: manifest.acked,
      mode: manifest.mode,
      wakeAfter: manifest.wakeAfter
    };
    const attempts = postRetryDelaysMs.length + 1;
    for (let attempt = 0;attempt < attempts; attempt++) {
      if (myRun !== runId || closed)
        return null;
      try {
        const res = await signedFetch("POST", path, payload, stopSignal);
        if (res.status === 202) {
          const data = await res.json().catch(() => null);
          if (typeof data?.opId === "string" && data.opId !== "")
            return data.opId;
          opts.log("controller sleep answer had no opId");
          return null;
        }
        const text = (await res.text().catch(() => "")).slice(0, 200);
        opts.log(`controller sleep answered ${res.status}: ${text}`);
        if (res.status < 500 && res.status !== 429)
          return null;
      } catch (e) {
        if (myRun !== runId || closed)
          return null;
        opts.log(`controller sleep request failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (attempt < postRetryDelaysMs.length) {
        await waitMs(postRetryDelaysMs[attempt], stopSignal);
      }
    }
    return null;
  }
  async function waitForSleepOp(opId, myRun, mode, stopSignal) {
    const stoppingSince = opts.monotonic();
    let doneSince = null;
    const path = `/ops/${opId}`;
    while (myRun === runId && !closed) {
      try {
        const res = await signedFetch("GET", path, undefined, stopSignal);
        if (res.ok) {
          const op = await res.json().catch(() => null);
          if (op?.status === "failed") {
            opts.log(`sleep operation ${opId} failed: ${typeof op.error === "string" ? op.error : "unknown error"}`);
            await recoverToActive(myRun, true, mode);
            return;
          }
          if (op?.status === "done") {
            doneSince ??= opts.monotonic();
          }
        } else {
          const text = (await res.text().catch(() => "")).slice(0, 200);
          opts.log(`sleep operation ${opId} poll answered ${res.status}: ${text}`);
        }
      } catch (e) {
        if (myRun !== runId || closed)
          return;
        opts.log(`sleep operation poll failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (myRun !== runId || closed)
        return;
      if (doneSince !== null && opts.monotonic() - doneSince >= stoppingRecoveryMs) {
        opts.log(`sandbox still running ${stoppingRecoveryMs / 1000} s after sleep ${opId} finished, returning to active`);
        await recoverToActive(myRun, true, mode);
        return;
      }
      if (opts.monotonic() - stoppingSince >= opTimeoutMs) {
        opts.log(`sleep operation ${opId} timed out after ${opTimeoutMs / 1000} s, returning to active`);
        await recoverToActive(myRun, true, mode);
        return;
      }
      await waitMs(opPollMs, stopSignal);
    }
  }
  function startDrain(wakeAfter, mode, kind = "sleep") {
    const myRun = ++runId;
    drainKind = kind;
    drainStartedMono = opts.monotonic();
    const cfg = readConfig();
    const now = opts.clock();
    const sequence = nextSequence();
    const ac = new AbortController;
    cancelController = ac;
    quiesceCancelled = false;
    phase = "draining";
    drainActivitySeq = opts.idle.activitySeq();
    activeDrain = {
      sequence,
      mode,
      wakeAfter,
      startedAt: now,
      deadlineAt: now + cfg.drainTimeoutMs,
      acked: false
    };
    opts.log(`draining for ${mode} sleep sequence ${sequence}${wakeAfter ? " with wakeAfter" : ""}`);
    startRecording();
    runDrainAndSleep(myRun, cfg.drainTimeoutMs, ac);
  }
  async function runDrainAndSleep(myRun, drainTimeoutMs, ac) {
    if (drainTimeoutMs > 0) {
      await new Promise((resolve) => {
        let settled = false;
        const onAbort = () => done();
        const done = () => {
          if (settled)
            return;
          settled = true;
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", onAbort);
          closeController.signal.removeEventListener("abort", onAbort);
          if (wakeDrain === done)
            wakeDrain = null;
          resolve();
        };
        wakeDrain = done;
        const timer = setTimeout(done, drainTimeoutMs);
        ac.signal.addEventListener("abort", onAbort, { once: true });
        closeController.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (myRun !== runId || closed)
      return;
    await inFlightIdleTick;
    if (myRun !== runId || closed)
      return;
    syncCancellation();
    if (myRun !== runId || phase !== "draining" || activeDrain === null)
      return;
    let mode = activeDrain.mode;
    phase = "quiescing";
    opts.log(`quiescing for ${mode} sleep sequence ${activeDrain.sequence} (acked=${activeDrain.acked})`);
    try {
      await finishRecording();
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false, mode);
        return;
      }
      if (mode === "memory") {
        try {
          await backupDb();
        } catch (e) {
          if (drainKind !== "forced" || quiesceCancelled || myRun !== runId || closed)
            throw e;
          opts.log(`database backup failed, so the rollover sleeps to disk: ${e instanceof Error ? e.message : String(e)}`);
          mode = "disk";
          activeDrain = { ...activeDrain, mode };
        }
        if (quiesceCancelled || myRun !== runId || closed) {
          await recoverToActive(myRun, false, mode);
          return;
        }
      }
      if (mode === "disk") {
        await opts.stopAndHold(ac.signal);
        if (quiesceCancelled || myRun !== runId || closed) {
          await recoverToActive(myRun, false, mode);
          return;
        }
        checkpointWal(opts.dbPath);
        safeClearBackup();
        if (quiesceCancelled || myRun !== runId || closed) {
          await recoverToActive(myRun, false, mode);
          return;
        }
      }
      await syncDisk();
      if (quiesceCancelled || myRun !== runId || closed) {
        await recoverToActive(myRun, false, mode);
        return;
      }
    } catch (e) {
      if (!quiesceCancelled && !closed) {
        opts.log(`quiescing failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await recoverToActive(myRun, !quiesceCancelled, mode);
      return;
    }
    const manifest = { ...activeDrain };
    const stopAc = new AbortController;
    phase = "stopping";
    cancelController = stopAc;
    opts.log(`requesting ${manifest.mode} sleep sequence ${manifest.sequence} from controller`);
    const opId = await requestSleep(manifest, myRun, stopAc.signal);
    if (myRun !== runId || closed)
      return;
    if (opId === null) {
      await recoverToActive(myRun, true, manifest.mode);
      return;
    }
    await waitForSleepOp(opId, myRun, manifest.mode, stopAc.signal);
  }
  const isT3Paused = () => phase === "quiescing" || phase === "stopping";
  async function tick() {
    if (closed || isT3Paused())
      return;
    const run = opts.idle.tick();
    inFlightIdleTick = run.catch(() => {});
    await run;
    if (closed || isT3Paused())
      return;
    const idleStatus = opts.idle.status();
    const seq = opts.idle.activitySeq();
    const idleMs = opts.idle.idleMs();
    const cfg = readConfig();
    const defaultMode = cfg.memorySleep ? "memory" : "disk";
    const age = opts.clock() - opts.idle.startedAt();
    if (age >= ROLLOVER_FORCED_MS && maintenanceDepth === 0 && !checkpointHeld()) {
      if (phase === "draining" && drainKind === "rollover") {
        forceDrain();
        return;
      }
      if (phase === "draining" && drainKind === "sleep" && activeDrain !== null) {
        drainKind = "forced";
        opts.log(`keeping sleep sequence ${activeDrain.sequence} going even if the machine gets busy, since the sandbox is near its limit`);
        return;
      }
      if (phase === "active" || phase === "standby") {
        standbySince = null;
        opts.log("rolling over even if the machine is busy");
        startDrain(true, defaultMode, "forced");
        return;
      }
    }
    if ((phase === "active" || phase === "standby") && rolloverIsDue(idleStatus, cfg)) {
      standbySince = null;
      startDrain(idleStatus.keepAwakeForever || idleStatus.keepAwakeSecs > 0 || idleStatus.workDue, defaultMode, "rollover");
      return;
    }
    if (phase === "active") {
      if (maintenanceDepth === 0 && !idleStatus.busy && idleMs >= cfg.idleBeforeStandbyMs) {
        if (cfg.standbyMs > 0) {
          phase = "standby";
          standbySince = opts.monotonic();
          standbyActivitySeq = seq;
          opts.log("entered standby");
        } else if (!checkpointHeld()) {
          startDrain(false, defaultMode);
        }
      }
    } else if (phase === "standby") {
      if (maintenanceDepth > 0 || idleStatus.busy || seq !== standbyActivitySeq) {
        cancelToActive("machine became active");
      } else if (opts.monotonic() - standbySince >= cfg.standbyMs && !checkpointHeld()) {
        standbySince = null;
        startDrain(false, defaultMode);
      }
    } else if (phase === "draining") {
      if (drainCancelled(idleStatus, seq))
        cancelToActive("machine became active");
    }
  }
  function rolloverIsDue(idleStatus, cfg) {
    if (opts.clock() - opts.idle.startedAt() < ROLLOVER_SOFT_MS)
      return false;
    if (maintenanceDepth > 0 || checkpointHeld())
      return false;
    return !agentsHold(idleStatus) && opts.idle.personIdleMs() >= cfg.idleBeforeStandbyMs;
  }
  function drain(req = {}) {
    const wakeAfter = req.wakeAfter === true;
    syncCancellation();
    if (maintenanceDepth > 0 || checkpointHeld() || phase === "quiescing" || phase === "stopping") {
      return { ok: false, error: "busy" };
    }
    if (phase === "draining") {
      if (activeDrain) {
        const nextWakeAfter = wakeAfter ? true : activeDrain.wakeAfter;
        const nextMode = req.mode === "disk" ? "disk" : activeDrain.mode;
        if (nextWakeAfter !== activeDrain.wakeAfter || nextMode !== activeDrain.mode) {
          activeDrain = { ...activeDrain, wakeAfter: nextWakeAfter, mode: nextMode };
        }
      }
      return { ok: true };
    }
    if (opts.idle.status().busy) {
      return { ok: false, error: "busy" };
    }
    standbySince = null;
    const mode = req.mode ?? (readConfig().memorySleep ? "memory" : "disk");
    startDrain(wakeAfter, mode);
    return { ok: true };
  }
  function forceDrain() {
    if (activeDrain === null)
      return;
    drainKind = "forced";
    activeDrain = { ...activeDrain, wakeAfter: true };
    opts.log(`rolling over sequence ${activeDrain.sequence} even if the machine is busy`);
  }
  function rollover() {
    if (phase === "quiescing" || phase === "stopping")
      return { ok: true, rollover: "joined" };
    if (phase === "draining") {
      if (drainKind !== "forced")
        forceDrain();
      return { ok: true, rollover: "joined" };
    }
    if (maintenanceDepth > 0 || checkpointHeld())
      return { ok: false, error: "busy" };
    standbySince = null;
    opts.log("rolling over at the controller's request, even if the machine is busy");
    startDrain(true, readConfig().memorySleep ? "memory" : "disk", "forced");
    return { ok: true, rollover: "started" };
  }
  function sleepAck(sequence) {
    syncCancellation();
    if (phase !== "draining" || activeDrain === null || activeDrain.sequence !== sequence) {
      return { ok: false, error: "stale_sequence" };
    }
    activeDrain = { ...activeDrain, acked: true };
    const wake = wakeDrain;
    wakeDrain = null;
    wake?.();
    return { ok: true };
  }
  function notifyUse() {
    cancelToActive("activity");
  }
  function beginMaintenance() {
    if (phase === "quiescing" || phase === "stopping")
      return null;
    if (phase === "draining" && drainKind === "forced")
      return null;
    if (phase === "standby" || phase === "draining")
      cancelToActive("maintenance");
    maintenanceDepth++;
    let released = false;
    return () => {
      if (released)
        return;
      released = true;
      maintenanceDepth = Math.max(0, maintenanceDepth - 1);
    };
  }
  function checkpointHeld() {
    if (checkpointHoldUntil !== null && opts.monotonic() >= checkpointHoldUntil)
      checkpointHoldUntil = null;
    return checkpointHoldUntil !== null;
  }
  async function checkpointBackup() {
    syncCancellation();
    if (checkpointHeld() || phase !== "active" && phase !== "standby")
      return "busy";
    checkpointHoldUntil = opts.monotonic() + checkpointHoldMs;
    try {
      return await backupDb() ?? "backed_up";
    } catch (e) {
      checkpointHoldUntil = null;
      throw e;
    }
  }
  function checkpointDone() {
    const held = checkpointHeld();
    checkpointHoldUntil = null;
    return held;
  }
  function restored(newSandboxId) {
    sandboxId = newSandboxId;
    safeClearBackup();
    dropRecording(false);
    safeDiscard();
    if (phase === "stopping") {
      runId++;
      cancelController?.abort();
      cancelController = null;
      phase = "active";
      activeDrain = null;
      return;
    }
    cancelToActive("restored");
  }
  function status() {
    syncCancellation();
    return { phase, drain: activeDrain ? { ...activeDrain } : null };
  }
  function close() {
    closed = true;
    dropRecording(false);
    runId++;
    closeController.abort();
    cancelController?.abort();
    const wake = wakeDrain;
    wakeDrain = null;
    wake?.();
  }
  return { tick, drain, rollover, sleepAck, notifyUse, beginMaintenance, checkpointBackup, checkpointDone, restored, status, close };
}

// apps/daemon/src/t3projects.ts
import { randomUUID as randomUUID2 } from "node:crypto";

// apps/daemon/src/t3session.ts
import { execFile as execFile4 } from "node:child_process";
var ORCHESTRATION_PROTOCOL = "2";
function createT3Session(opts) {
  const env = () => ({ HOME: opts.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" });
  const live = new Set;
  function t3(args) {
    return new Promise((resolve, reject) => {
      execFile4(opts.t3Bin, args, { env: env(), timeout: 60000 }, (error, stdout) => {
        if (error)
          reject(new Error(`t3 ${args.slice(0, 3).join(" ")} failed: ${error.code ?? error.signal}`));
        else
          resolve(stdout);
      });
    });
  }
  async function mint(scopes) {
    const scopeArgs = scopes.flatMap((s) => ["--scope", s]);
    const out = await t3(["auth", "session", "issue", ...scopeArgs, "--ttl", opts.ttl, "--label", opts.label, "--json"]);
    let parsed;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error("t3 auth session issue printed no JSON");
    }
    const { sessionId, token } = parsed ?? {};
    if (typeof sessionId !== "string" || typeof token !== "string")
      throw new Error("t3 auth session issue printed no session");
    live.add(sessionId);
    return { sessionId, token };
  }
  function revoke(session) {
    return revokeId(session.sessionId).then(() => void live.delete(session.sessionId));
  }
  function revokeId(sessionId) {
    return t3(["auth", "session", "revoke", sessionId]).then(() => {}, (e) => opts.log(`revoking a T3 token failed: ${e instanceof Error ? e.message : String(e)}`));
  }
  async function revokeLeftovers() {
    let sessions;
    try {
      sessions = JSON.parse(await t3(["auth", "session", "list", "--json"]));
    } catch (e) {
      return opts.log(`listing T3's tokens failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!Array.isArray(sessions))
      return opts.log("t3 auth session list printed no list");
    for (const s of sessions) {
      if (s?.client?.label !== opts.label || typeof s.sessionId !== "string" || live.has(s.sessionId))
        continue;
      opts.log(`revoking a leftover T3 token from an earlier ${opts.leftoverFrom}`);
      await revokeId(s.sessionId);
    }
  }
  async function withSession(scopes, fn) {
    const session = await mint(scopes);
    try {
      return await fn(session.token);
    } finally {
      await revoke(session);
    }
  }
  async function http(token, method, path, body) {
    const res = await fetch(new URL(path, opts.t3Url), {
      method,
      headers: { authorization: `Bearer ${token}`, ...body === undefined ? {} : { "content-type": "application/json" } },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`T3 ${method} ${path} answered ${res.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`T3 ${method} ${path} answered with no JSON`);
    }
  }
  async function openSocket(token) {
    const ticketRes = await fetch(new URL("/api/auth/websocket-ticket", opts.t3Url), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000)
    });
    const ticketBody = await ticketRes.json().catch(() => ({}));
    if (!ticketRes.ok || typeof ticketBody.ticket !== "string")
      throw new Error(`T3's websocket ticket request answered ${ticketRes.status}`);
    const url = new URL("/ws", opts.t3Url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL);
    url.searchParams.set("wsTicket", ticketBody.ticket);
    return new WebSocket(url);
  }
  return { mint, revoke, revokeLeftovers, withSession, http, openSocket };
}
function failureDetail(exit) {
  const cause = exit && exit._tag === "Failure" && Array.isArray(exit.cause) ? exit.cause[0] : undefined;
  const error = cause?.error;
  if (typeof error?.detail === "string")
    return error.detail;
  if (typeof error?.message === "string")
    return error.message;
  return typeof error?._tag === "string" ? error._tag : "unknown error";
}
function failureTag(exit) {
  const cause = exit && exit._tag === "Failure" && Array.isArray(exit.cause) ? exit.cause[0] : undefined;
  const tag = cause?.error?._tag ?? cause?._tag;
  return typeof tag === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(tag) ? tag : "UnknownError";
}

// apps/daemon/src/t3projects.ts
var START_TIMEOUT_MS2 = 60000;
var CLONE_DEADLINE_MS = 60 * 60000;
var SESSION_TTL = "75m";
var CANCEL_WAIT_MS = 1e4;
function createT3Projects(opts) {
  const { mint, revoke, revokeLeftovers, withSession, http, openSocket } = createT3Session({
    t3Url: opts.t3Url,
    t3Bin: opts.t3Bin,
    home: opts.home,
    label: "t3modal-projects",
    ttl: SESSION_TTL,
    leftoverFrom: "project call",
    log: opts.log
  });
  async function startClone(req) {
    const session = await mint(["orchestration:read", "source-control:write"]);
    try {
      return await followClone(await openSocket(session.token), req, () => void revoke(session));
    } catch (e) {
      await revoke(session);
      throw e;
    }
  }
  function cloneRunning(destinationPath) {
    return withSession(["orchestration:read"], async (token) => {
      const ws = await openSocket(token);
      return await new Promise((resolve, reject) => {
        const end = (error, running = false) => {
          clearTimeout(timer);
          ws.onclose = ws.onerror = ws.onmessage = null;
          ws.close();
          if (error)
            reject(error);
          else
            resolve(running);
        };
        const timer = setTimeout(() => end(new Error("T3 timed out listing its clones")), 30000);
        ws.onopen = () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeProjectClones", payload: {}, headers: [] }));
        ws.onmessage = (event) => {
          let message;
          try {
            message = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (message._tag === "Ping")
            return ws.send(JSON.stringify({ _tag: "Pong" }));
          if (message._tag !== "Chunk" || message.requestId !== "1")
            return;
          const values = Array.isArray(message.values) ? message.values : [];
          const list = values.at(-1);
          if (!Array.isArray(list))
            return;
          end(null, list.some((s) => s.destinationPath === destinationPath && s.phase === "running"));
        };
        ws.onclose = () => end(new Error("the connection to T3 closed before it listed its clones"));
        ws.onerror = () => end(new Error("the connection to T3 failed"));
      });
    });
  }
  function followClone(ws, req, onEnd) {
    return new Promise((resolveStart, rejectStart) => {
      let projectId = null;
      let latest = [];
      let settle = null;
      const finished = new Promise((resolve) => settle = resolve);
      let done = false;
      const finish = (outcome) => {
        if (done)
          return;
        done = true;
        clearTimeout(timer);
        if (deadline !== null)
          clearTimeout(deadline);
        settle(outcome);
        ws.close();
        onEnd();
      };
      const timer = setTimeout(() => fail(new Error(`T3 timed out starting the clone after ${(opts.startTimeoutMs ?? START_TIMEOUT_MS2) / 1000} s`)), opts.startTimeoutMs ?? START_TIMEOUT_MS2);
      const deadlineMs = opts.cloneDeadlineMs ?? CLONE_DEADLINE_MS;
      let deadline = null;
      const fail = (error) => {
        if (projectId !== null)
          return finish({ phase: "failed", error: error.message });
        done = true;
        clearTimeout(timer);
        ws.close();
        rejectStart(error);
      };
      const pastDeadline = () => {
        const error = new Error(`the clone ran past its ${deadlineMs / 60000} min deadline, so it was cancelled`);
        cancelling = () => fail(error);
        ws.send(JSON.stringify({ _tag: "Request", id: "3", tag: "projectClone.cancel", payload: { projectId }, headers: [] }));
        setTimeout(() => fail(error), opts.cancelWaitMs ?? CANCEL_WAIT_MS).unref();
      };
      let cancelling = null;
      const check = () => {
        const snapshot = latest.find((s) => s.projectId === projectId);
        if (snapshot?.phase === "done")
          finish({ phase: "done" });
        else if (snapshot?.phase === "failed")
          finish({ phase: "failed", error: typeof snapshot.error === "string" ? snapshot.error : "the clone failed" });
        else if (snapshot?.phase === "cancelled")
          finish({ phase: "failed", error: "the clone was cancelled in T3" });
      };
      ws.onopen = () => {
        ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeProjectClones", payload: {}, headers: [] }));
        ws.send(JSON.stringify({
          _tag: "Request",
          id: "2",
          tag: "projectClone.start",
          payload: { projectId: randomUUID2(), title: req.title, createdAt: new Date().toISOString(), remoteUrl: req.remoteUrl, destinationPath: req.destinationPath },
          headers: []
        }));
      };
      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message._tag === "Ping")
          return ws.send(JSON.stringify({ _tag: "Pong" }));
        if (message._tag === "Chunk" && message.requestId === "1") {
          ws.send(JSON.stringify({ _tag: "Ack", requestId: "1" }));
          const values = Array.isArray(message.values) ? message.values : [];
          const last = values.at(-1);
          if (Array.isArray(last))
            latest = last;
          return check();
        }
        if (message._tag === "Exit" && message.requestId === "2") {
          const exit = message.exit;
          if (exit?._tag === "Success") {
            const id = exit.value?.projectId;
            if (typeof id !== "string")
              return fail(new Error("T3 started the clone without a project id"));
            projectId = id;
            clearTimeout(timer);
            deadline = setTimeout(pastDeadline, deadlineMs);
            deadline.unref();
            resolveStart({ projectId: id, finished });
            return check();
          }
          return fail(new Error(`T3 refused the clone: ${failureDetail(exit)}`));
        }
        if (message._tag === "Exit" && message.requestId === "3")
          return cancelling?.();
        if (message._tag === "Exit" && message.requestId === "1")
          fail(new Error("T3 ended the clone events"));
      };
      ws.onclose = () => fail(new Error("the connection to T3 closed before the clone ended"));
      ws.onerror = () => fail(new Error("the connection to T3 failed"));
    });
  }
  return {
    startClone,
    cloneRunning,
    revokeLeftovers,
    findProject: (workspaceRoot) => withSession(["orchestration:read"], async (token) => {
      const body = await http(token, "GET", "/api/projects");
      const found = (body.projects ?? []).find((p) => p.workspaceRoot === workspaceRoot && p.deletedAt == null && typeof p.id === "string");
      return found?.id ?? null;
    }),
    deleteProject: (projectId) => withSession(["orchestration:read", "orchestration:operate"], async (token) => {
      await http(token, "POST", "/api/projects/mutate", { type: "project.delete", commandId: randomUUID2(), projectId });
    })
  };
}

// apps/daemon/src/t3terminals.ts
class T3CallError extends Error {
  tag;
  constructor(tag, message) {
    super(message);
    this.tag = tag;
  }
}
var CALL_TIMEOUT_MS = 15000;
var SESSION_TTL2 = "15m";
var READ = "terminal:read";
var OPERATE = "terminal:operate";
function createT3Terminals(opts) {
  const session = createT3Session({
    t3Url: opts.t3Url,
    t3Bin: opts.t3Bin,
    home: opts.home,
    label: "t3modal-terminals",
    ttl: SESSION_TTL2,
    leftoverFrom: "terminal call",
    log: opts.log
  });
  const timeoutMs = opts.callTimeoutMs ?? CALL_TIMEOUT_MS;
  function timed(p, what) {
    let timer;
    const timeout = new Promise((_, reject) => timer = setTimeout(() => reject(new T3CallError("TimeoutError", `T3 timed out ${what}`)), timeoutMs));
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }
  async function connect(token) {
    const ws = await session.openSocket(token);
    const terminals = new Map;
    const key = (t) => `${t.threadId}\x00${t.terminalId}`;
    let firstSnapshot = null;
    let noSnapshot = null;
    const listed = new Promise((resolve, reject) => {
      firstSnapshot = resolve;
      noSnapshot = reject;
    });
    listed.catch(() => {});
    const pending = new Map;
    let closedError = null;
    let nextId = 1;
    const fail = (error) => {
      closedError ??= error;
      noSnapshot?.(error);
      for (const p of pending.values())
        p.reject(error);
      pending.clear();
    };
    const opened = new Promise((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => {
        reject(new Error("the connection to T3 failed"));
        fail(new Error("the connection to T3 failed"));
      };
      ws.onclose = () => {
        reject(new Error("the connection to T3 closed"));
        fail(new Error("the connection to T3 closed"));
      };
    });
    const send = (message) => ws.send(JSON.stringify(message));
    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message._tag === "Ping")
        return send({ _tag: "Pong" });
      if (message._tag === "Chunk" && message.requestId === "0") {
        send({ _tag: "Ack", requestId: "0" });
        for (const value of Array.isArray(message.values) ? message.values : [])
          apply(value);
        return;
      }
      if (message._tag === "Exit" && typeof message.requestId === "string") {
        const p = pending.get(message.requestId);
        if (!p)
          return;
        pending.delete(message.requestId);
        if (message.exit?._tag === "Success")
          p.resolve(message.exit.value);
        else
          p.reject(new T3CallError(failureTag(message.exit), failureDetail(message.exit)));
      }
    };
    function apply(value) {
      const event = value ?? {};
      if (event.type === "snapshot" && Array.isArray(event.terminals)) {
        terminals.clear();
        for (const t of event.terminals) {
          const summary = toSummary(t);
          if (summary)
            terminals.set(key(summary), summary);
        }
        firstSnapshot?.();
      } else if (event.type === "upsert") {
        const summary = toSummary(event.terminal);
        if (summary)
          terminals.set(key(summary), summary);
      } else if (event.type === "remove" && typeof event.threadId === "string" && typeof event.terminalId === "string") {
        terminals.delete(key({ threadId: event.threadId, terminalId: event.terminalId }));
      }
    }
    function call(tag, payload) {
      if (closedError)
        return Promise.reject(closedError);
      const id = String(nextId++);
      const answered = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      send({ _tag: "Request", id, tag, payload, headers: [] });
      return timed(answered, `answering ${tag}`).finally(() => pending.delete(id));
    }
    try {
      await timed(opened, "opening its WebSocket");
      send({ _tag: "Request", id: "0", tag: "subscribeTerminalMetadata", payload: {}, headers: [] });
    } catch (e) {
      ws.close();
      throw e;
    }
    return {
      async list() {
        await timed(listed, "listing its terminals");
        return [...terminals.values()];
      },
      async open(req) {
        await call("terminal.open", { threadId: req.threadId, terminalId: req.terminalId, cwd: req.cwd });
      },
      async write(req) {
        await call("terminal.write", { threadId: req.threadId, terminalId: req.terminalId, data: req.data });
      },
      close() {
        ws.onclose = ws.onerror = ws.onmessage = null;
        ws.close();
      }
    };
  }
  async function withOps(scopes, fn) {
    return session.withSession(scopes, async (token) => {
      const ops = await connect(token);
      try {
        return await fn(ops);
      } finally {
        ops.close();
      }
    });
  }
  return {
    list: () => withOps([READ], (ops) => ops.list()),
    operate: (fn) => withOps([READ, OPERATE], fn),
    revokeLeftovers: session.revokeLeftovers
  };
}
function toSummary(value) {
  const t = value ?? {};
  if (typeof t.threadId !== "string" || typeof t.terminalId !== "string" || typeof t.cwd !== "string" || typeof t.status !== "string")
    return null;
  return {
    threadId: t.threadId,
    terminalId: t.terminalId,
    cwd: t.cwd,
    status: t.status,
    pid: Number.isSafeInteger(t.pid) && t.pid > 0 ? t.pid : null,
    hasRunningSubprocess: t.hasRunningSubprocess === true
  };
}

// apps/daemon/src/terminals.ts
import { mkdirSync as mkdirSync7, readFileSync as readFileSync8, renameSync as renameSync6, rmSync as rmSync7, writeFileSync as writeFileSync8 } from "node:fs";
import { basename, dirname as dirname5 } from "node:path";
import { setTimeout as delay2 } from "node:timers/promises";

// apps/daemon/src/procfs.ts
import { readFileSync as readFileSync7, readlinkSync } from "node:fs";
import { join as join5 } from "node:path";
var TITLE_PROGRAMS = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
var PLAIN_TITLE = /^[A-Za-z0-9 ._:/@=+-]+$/;
var TICKS_PER_SECOND = 100;
function readStat(procRoot, pid) {
  let text;
  try {
    text = readFileSync7(join5(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  const close = text.lastIndexOf(")");
  if (close < 0)
    return null;
  const rest = text.slice(close + 2).trim().split(" ");
  const pgrp = Number(rest[2]);
  const tpgid = Number(rest[5]);
  const startTicks = Number(rest[19]);
  if (!Number.isSafeInteger(pgrp) || !Number.isSafeInteger(tpgid) || !Number.isSafeInteger(startTicks))
    return null;
  return { pgrp, tpgid, startTicks };
}
function foregroundCommand(procRoot, shellPid) {
  const shell = readStat(procRoot, shellPid);
  if (shell === null || shell.tpgid <= 0 || shell.tpgid === shell.pgrp)
    return null;
  const pid = shell.tpgid;
  const leader = readStat(procRoot, pid);
  if (leader === null)
    return null;
  let cmdline;
  let cwd;
  let uptimeSecs;
  let comm;
  let shellComm;
  try {
    cmdline = readFileSync7(join5(procRoot, String(pid), "cmdline"));
    cwd = readlinkSync(join5(procRoot, String(pid), "cwd"), { encoding: "buffer" });
    uptimeSecs = Number(readFileSync7(join5(procRoot, "uptime"), "utf8").split(" ")[0]);
    comm = readComm(procRoot, pid);
    shellComm = readComm(procRoot, shellPid);
  } catch {
    return null;
  }
  if (cmdline.length === 0 || cmdline[0] === 0 || !Number.isFinite(uptimeSecs))
    return null;
  const leaderInfo = { pid, comm, shell: shellComm, ageMs: Math.round((uptimeSecs - leader.startTicks / TICKS_PER_SECOND) * 1000) };
  const text = decodeUtf8(cmdline);
  const cwdText = decodeUtf8(cwd);
  if (text === null || cwdText === null)
    return { ...leaderInfo, skipped: "not UTF-8" };
  const argv = readArgv(text);
  if (argv === null)
    return { ...leaderInfo, skipped: "rewritten title" };
  return { ...leaderInfo, argv, cwd: cwdText };
}
function readArgv(cmdline) {
  const parts = (cmdline.endsWith("\x00") ? cmdline.slice(0, -1) : cmdline).split("\x00");
  const rewritten = parts.at(-1) === "" || parts.length === 1 && parts[0].includes(" ");
  if (!rewritten)
    return parts;
  const title = parts[0];
  const words = title.split(" ").filter((w) => w !== "");
  if (!PLAIN_TITLE.test(title) || !TITLE_PROGRAMS.has(words[0]) || parts.slice(1).some((p) => p !== ""))
    return null;
  return words;
}
function decodeUtf8(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
function readComm(procRoot, pid) {
  return readFileSync7(join5(procRoot, String(pid), "comm"), "utf8").replace(/\n$/, "").replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
}

// apps/daemon/src/terminals.ts
var MIN_COMMAND_AGE_MS = 60000;
var T3_WAIT_MS = 10 * 60000;
var T3_RETRY_MS = 2000;
var TERMINAL_WRITE_MAX_LENGTH = 65536;
var MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60000;
var CONTROL2 = /[\u0000-\u001f\u007f-\u009f]/;
var LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
function createTerminalCommands(opts) {
  let waitingRerun = null;
  function save(record) {
    mkdirSync7(dirname5(opts.recordPath), { recursive: true });
    const tmp = `${opts.recordPath}.${process.pid}.tmp`;
    rmSync7(tmp, { force: true });
    try {
      writeFileSync8(tmp, JSON.stringify(record) + `
`, { mode: 384 });
      renameSync6(tmp, opts.recordPath);
    } catch (e) {
      rmSync7(tmp, { force: true });
      throw e;
    }
  }
  function enabled() {
    try {
      const cfg = JSON.parse(readFileSync8(opts.configPath, "utf8"));
      if (typeof cfg === "object" && cfg !== null && typeof cfg.rerunCommands === "boolean") {
        return cfg.rerunCommands;
      }
    } catch {}
    return opts.rerunCommandsEnv !== "0";
  }
  function load() {
    let doc;
    try {
      doc = JSON.parse(readFileSync8(opts.recordPath, "utf8"));
    } catch {
      return null;
    }
    if (typeof doc !== "object" || doc === null || Array.isArray(doc))
      return null;
    const { bootId, recordedAt, terminals } = doc;
    if (typeof bootId !== "string" || !Array.isArray(terminals))
      return null;
    return { bootId, recordedAt: typeof recordedAt === "number" ? recordedAt : 0, terminals: terminals.filter(isRecordedCommand) };
  }
  function remove() {
    try {
      rmSync7(opts.recordPath, { force: true });
    } catch (e) {
      opts.log(`removing the terminal record failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  function removeIf(bootId) {
    if (load()?.bootId === bootId)
      remove();
  }
  function discard() {
    removeIf(opts.bootId);
  }
  async function record(signal) {
    if (!enabled()) {
      waitingRerun?.abort();
      return remove();
    }
    const saved = load();
    if (saved !== null && saved.bootId !== opts.bootId) {
      waitingRerun?.abort();
      return opts.log("the terminal commands recorded before the last fresh boot haven't run again yet, so this sleep keeps them");
    }
    try {
      await recordNow(signal);
    } catch (e) {
      opts.log(`recording terminal commands failed: ${e instanceof Error ? e.message : String(e)}`);
      discard();
    }
  }
  async function recordNow(signal) {
    const listed = await opts.t3.list();
    const terminals = [];
    for (const t of listed) {
      if (t.status !== "running" || t.pid === null)
        continue;
      const command = foregroundCommand(opts.procRoot, t.pid);
      if (command === null || command.ageMs < MIN_COMMAND_AGE_MS)
        continue;
      const skip = (why) => opts.log(`skipped terminal ${t.terminalId}, whose ${why}`);
      if ("skipped" in command) {
        skip(command.skipped === "rewritten title" ? `program ${command.comm} rewrote its title` : `program ${command.comm} has a command line or folder that isn't UTF-8`);
        continue;
      }
      const words = [command.cwd, ...command.argv];
      if (words.some((w) => CONTROL2.test(w))) {
        skip("command has control characters");
        continue;
      }
      if (command.shell === "fish" && words.some((w) => w.includes("\\"))) {
        skip("fish shell would read a backslash in its command differently");
        continue;
      }
      terminals.push({ threadId: t.threadId, terminalId: t.terminalId, cwd: command.cwd, argv: command.argv });
    }
    if (signal.aborted)
      return;
    save({ bootId: opts.bootId, recordedAt: opts.clock(), terminals });
    opts.log(`recorded ${terminals.length} terminal command${terminals.length === 1 ? "" : "s"} for the next fresh boot`);
  }
  async function rerunAfterBoot() {
    const saved = load();
    if (saved === null || saved.bootId === opts.bootId)
      return;
    const n = saved.terminals.length;
    const commands = `${n} recorded terminal command${n === 1 ? "" : "s"}`;
    if (!enabled()) {
      removeIf(saved.bootId);
      return opts.log(`rerunCommands is off, so ${commands} ${n === 1 ? "doesn't" : "don't"} run again`);
    }
    if (opts.clock() - saved.recordedAt > MAX_RECORD_AGE_MS) {
      removeIf(saved.bootId);
      return opts.log(`the ${commands} ${n === 1 ? "is" : "are"} over 7 days old, so ${n === 1 ? "it doesn't" : "they don't"} run again`);
    }
    const waiting = new AbortController;
    waitingRerun = waiting;
    const stopped = () => opts.log("a sleep began before T3 answered, so the recorded terminal commands wait for the next fresh boot");
    await opts.t3.revokeLeftovers();
    const waitMs = opts.t3WaitMs ?? T3_WAIT_MS;
    const retryMs = opts.t3RetryMs ?? T3_RETRY_MS;
    const deadline = performance.now() + waitMs;
    for (;; ) {
      if (waiting.signal.aborted)
        return stopped();
      let began = false;
      try {
        await opts.t3.operate(async (ops) => {
          const current = await ops.list();
          if (waiting.signal.aborted)
            return;
          began = true;
          removeIf(saved.bootId);
          for (const command of saved.terminals)
            await rerunOne(ops, current, command);
        });
        return began ? undefined : stopped();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (began)
          return opts.log(`rerunning terminal commands stopped: ${message}`);
        if (performance.now() + retryMs > deadline) {
          return opts.log(`T3 didn't answer within ${waitMs / 1000} s, so the recorded terminal commands didn't run again: ${message}`);
        }
        await delay2(retryMs, undefined, { signal: waiting.signal }).catch(() => {});
      }
    }
  }
  async function rerunOne(ops, current, command) {
    const id = { threadId: command.threadId, terminalId: command.terminalId };
    let data;
    try {
      data = `cd -- ${shellQuote(command.cwd)} && ${command.argv.map(shellQuote).join(" ")}\r`;
    } catch {
      return opts.log(`the command in terminal ${command.terminalId} has characters a terminal can't take, so it doesn't run again`);
    }
    if (data.length > TERMINAL_WRITE_MAX_LENGTH) {
      return opts.log(`the command in terminal ${command.terminalId} is too long for one write, so it doesn't run again`);
    }
    if (current.some((t) => t.threadId === id.threadId && t.terminalId === id.terminalId && t.hasRunningSubprocess)) {
      return opts.log(`terminal ${command.terminalId} already runs a command, so its recorded command doesn't run again`);
    }
    try {
      await ops.open({ ...id, cwd: command.cwd });
      await ops.write({ ...id, data });
    } catch (e) {
      if (e instanceof Error && /^the connection to T3 /.test(e.message))
        throw e;
      return opts.log(`rerunning the command in terminal ${command.terminalId} failed: ${e instanceof T3CallError ? e.tag : "unknown error"}`);
    }
    opts.log(`reran a command in terminal ${command.terminalId}: ${basename(command.argv[0])}, ${command.argv.length - 1} args`);
  }
  return { record, discard, rerunAfterBoot };
}
function shellQuote(arg) {
  if (CONTROL2.test(arg) || LONE_SURROGATE.test(arg))
    throw new Error("the argument has characters a terminal can't take");
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(arg))
    return arg;
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}
function isRecordedCommand(value) {
  const c = value ?? {};
  return typeof c.threadId === "string" && typeof c.terminalId === "string" && typeof c.cwd === "string" && Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every((a) => typeof a === "string");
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
var home = homedir();
var bootId = readFileSync9("/proc/sys/kernel/random/boot_id", "utf8").trim();
var restoredPath = join6(home, ".t3modal", "restored.json");
var savedRestore = loadRestored(restoredPath, bootId);
var sandboxId = savedRestore?.sandboxId ?? env.MODAL_SANDBOX_ID;
var startedAt = sandboxStart({
  saved: savedRestore,
  env: process.env.T3MODAL_STARTED_AT,
  now: Date.now(),
  uptimeMs: Number(readFileSync9("/proc/uptime", "utf8").split(" ")[0]) * 1000
});
var configPath = join6(home, ".t3modal", "config.json");
var dbPath = join6(home, ".t3", "userdata", "statev2.sqlite");
var idle = createIdle({
  clock: Date.now,
  monotonic: () => performance.now(),
  t3Url: "http://127.0.0.1:3773",
  configPath,
  dbPath,
  readProcStat: () => readFileSync9("/proc/stat", "utf8"),
  cpuCount: availableParallelism(),
  keepAwakePath: join6(home, ".t3modal", "keep-awake-until"),
  bootId,
  startedAt,
  log
});
var restarter = createRestarter({
  stateDir: join6(home, ".t3modal"),
  pollMs: 100,
  settleMs: 500,
  killAfterMs: KILL_AFTER_MS,
  giveUpMs: 5000,
  startTimeoutMs: START_TIMEOUT_MS,
  log
});
var terminalCommands = createTerminalCommands({
  recordPath: join6(home, ".t3modal", "terminals.json"),
  configPath,
  bootId,
  rerunCommandsEnv: process.env.T3MODAL_RERUN_COMMANDS,
  procRoot: "/proc",
  t3: createT3Terminals({ t3Url: "http://127.0.0.1:3773", t3Bin: join6(home, ".local", "bin", "t3"), home, log }),
  clock: Date.now,
  log
});
var sleeper = createSleeper({
  controllerUrl: env.T3MODAL_CONTROLLER_URL,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId,
  secret: env.T3MODAL_MACHINE_SECRET,
  clock: Date.now,
  monotonic: () => performance.now(),
  configPath,
  stateDir: join6(home, ".t3modal"),
  sequencePath: join6(home, ".t3modal", "sleep-sequence"),
  dbPath,
  idle,
  stopAndHold: restarter.stopAndHold,
  releaseAndStart: restarter.releaseAndStart,
  terminals: terminalCommands,
  log
});
var provisioner = createProvisioner({
  home,
  sourceDir: "/opt/t3modal",
  t3Bin: join6(home, ".local", "bin", "t3"),
  runningBundle: readFileSync9(process.argv[1]),
  installUrl: "https://t3.codes/install.sh",
  restartT3: restarter.restart,
  log
});
var projects = createProjects({
  home,
  t3: createT3Projects({ t3Url: "http://127.0.0.1:3773", t3Bin: join6(home, ".local", "bin", "t3"), home, log }),
  beginMaintenance: sleeper.beginMaintenance,
  untilForcedRollover: () => idle.startedAt() + ROLLOVER_FORCED_MS - Date.now(),
  log
});
var server = createDaemon({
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
  onRestored: (newSandboxId) => {
    heartbeat.moveTo(newSandboxId);
    heartbeat.beatRestored();
  }
});
server.listen(PORT, "0.0.0.0", () => log(`listening on ${PORT}`));
var heartbeat = createHeartbeat({
  controllerUrl: env.T3MODAL_CONTROLLER_URL,
  machineId: env.T3MODAL_MACHINE_ID,
  sandboxId,
  secret: env.T3MODAL_MACHINE_SECRET,
  clock: Date.now,
  log,
  schedule: idle.schedule
});
heartbeat.start();
async function loop() {
  await sleeper.tick().catch((e) => log(`tick failed: ${e instanceof Error ? e.message : String(e)}`));
  setTimeout(loop, TICK_MS);
}
loop();
terminalCommands.rerunAfterBoot().catch((e) => log(`rerunning terminal commands failed: ${e instanceof Error ? e.message : String(e)}`));
