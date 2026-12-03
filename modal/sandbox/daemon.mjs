// apps/daemon/src/main.ts
import { readFileSync as readFileSync5 } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { join as join3 } from "node:path";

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
  let working = { threads: 0, subagents: 0, waiting: 0 };
  const agentsWorking = () => working.threads + working.subagents > 0;
  let unknownSince = null;
  let t3Answered = false;
  const unknownBusy = (mono) => unknownSince !== null && mono - unknownSince < UNKNOWN_BUSY_MS;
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
      touch();
    }
    lastSeenAt = now;
    return now;
  }
  function keepAwake(minutes) {
    const now = wallClock();
    saveKeepAwake(minutes === null ? Infinity : minutes > 0 ? now + minutes * 60000 : 0);
    if (minutes !== 0)
      touch();
  }
  function activity() {
    wallClock();
    touch();
  }
  function restored(newStartedAt) {
    startedAt = newStartedAt;
    lastSeenAt = opts.clock();
    saveKeepAwake(0);
    cpuLoad = 0;
    cpuPrev = null;
    touch();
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
    if (agentsWorking())
      return touch();
    if (personActed)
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
  return { tick, status, activity, keepAwake, schedule, restored };
}

// apps/daemon/src/provision.ts
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync as readFileSync2, renameSync, rmSync, statSync, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname, join } from "node:path";
var TOKEN_TTL = "3650d";
var INSTALL_TIMEOUT_MS = 10 * 60000;
var MAX_INSTALLER_BYTES = 1024 * 1024;
function createProvisioner(opts) {
  const settingsPath = join(opts.home, ".t3", "userdata", "settings.json");
  const configPath = join(opts.home, ".t3modal", "config.json");
  const daemonPath = join(opts.home, ".t3modal", "daemon.mjs");
  const installerPath = join(opts.home, ".t3modal", "t3-install.sh");
  const restartPendingPath = join(opts.home, ".t3modal", "t3-restart-pending");
  const writeConfig = (config) => writeAtomic(configPath, JSON.stringify(config, null, 2) + `
`, 384);
  const baseEnv = () => ({ HOME: opts.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" });
  function t3(args) {
    return new Promise((resolve, reject) => {
      execFile(opts.t3Bin, args, { env: baseEnv(), timeout: 60000 }, (error, stdout) => {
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
    mkdirSync(dirname(installerPath), { recursive: true });
    rmSync(installerPath, { force: true });
    try {
      writeFileSync2(installerPath, script, { mode: 384 });
      await runInstaller(version);
    } finally {
      rmSync(installerPath, { force: true });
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
    if (existsSync(restartPendingPath)) {
      await opts.restartT3();
      rmSync(restartPendingPath, { force: true });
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
    } else if ((statSync(configPath).mode & 511) !== 384) {
      chmodSync(configPath, 384);
    }
    const bundle = readFileSync2(join(opts.sourceDir, "daemon.mjs"));
    const restartDaemon = !opts.runningBundle.equals(bundle);
    if (!readOrNull(daemonPath)?.equals(bundle))
      writeAtomic(daemonPath, bundle, 420);
    const environmentId = readFileSync2(join(opts.home, ".t3", "userdata", "environment-id"), "utf8").trim();
    if (environmentId === "")
      throw new Error("environment-id is empty");
    const answer = { environmentId };
    if (req.mintUpstream)
      answer.upstreamToken = await mint([], "t3modal-proxy");
    if (restartDaemon)
      return { answer, restartDaemon };
    const revision = readFileSync2(join(opts.sourceDir, "revision"), "utf8").trim();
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
    text = readFileSync2(path, "utf8");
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
    return readFileSync2(path);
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
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync2(tmp, text, { mode });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// apps/daemon/src/restored.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync3, renameSync as renameSync2, rmSync as rmSync2, writeFileSync as writeFileSync3 } from "node:fs";
import { dirname as dirname2 } from "node:path";
var SANDBOX_ID = /^sb-[0-9A-Za-z]{1,61}$/;
function saveRestored(path, state) {
  mkdirSync2(dirname2(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync2(tmp, { force: true });
  try {
    writeFileSync3(tmp, JSON.stringify(state) + `
`, { mode: 384 });
    renameSync2(tmp, path);
  } catch (e) {
    rmSync2(tmp, { force: true });
    throw e;
  }
}
function loadRestored(path, bootId) {
  let text;
  try {
    text = readFileSync3(path, "utf8");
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

// apps/daemon/src/restart.ts
import { mkdirSync as mkdirSync3, readFileSync as readFileSync4, rmSync as rmSync3, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join2 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
var KILL_AFTER_MS = 1e4;
var START_TIMEOUT_MS = 65000;
var MAX_PID = 2147483647;
function createRestarter(opts) {
  const pidPath = join2(opts.stateDir, "t3.pid");
  const holdPath = join2(opts.stateDir, "t3.hold");
  const kill = opts.kill ?? ((pid, sig) => process.kill(pid, sig));
  let restarting = Promise.resolve();
  function readPid() {
    let text;
    try {
      text = readFileSync4(pidPath, "utf8");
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
  async function stop() {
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
      await sleep(opts.pollMs);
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
  async function restartOnce() {
    mkdirSync3(opts.stateDir, { recursive: true });
    writeFileSync4(holdPath, "");
    try {
      await stop();
    } finally {
      rmSync3(holdPath, { force: true });
    }
    const pid = await started();
    opts.log(`restarted T3, now pid ${pid}`);
    return pid;
  }
  function restart() {
    const run = restarting.then(restartOnce);
    restarting = run.catch(() => {});
    return run;
  }
  return { restart };
}

// apps/daemon/src/server.ts
import { createHash as createHash2, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
var MAX_FAILURES = 20;
var FAILURE_WINDOW_MS = 60000;
var LOCKOUT_MS = 5 * 60000;
var MAX_BODY_BYTES = 64 * 1024;
var T3_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
var MAX_KEEP_AWAKE_MINUTES = 24 * 60;
function createDaemon(opts) {
  if (!opts.secret)
    throw new Error("createDaemon needs a machine secret");
  const expected = digest(`Bearer ${opts.secret}`);
  let failures = [];
  let lockedUntil = 0;
  const provisionRoute = provisionHandler(opts);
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
      phase: "active",
      startedAt: opts.startedAt,
      ...opts.idle.status(),
      provisioned: opts.provisioner.provisioned()
    });
    if (req.method === "GET" && path === "/status")
      return send(res, 200, status());
    if (req.method === "POST" && path === "/activity") {
      opts.idle.activity();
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
        send(res, 200, status());
      });
    }
    if (req.method === "POST" && path === "/provision")
      return provisionRoute.provision(req, res);
    if (req.method === "POST" && path === "/restored")
      return void restored(req, res, opts, status);
    if (req.method === "POST" && path === "/restart-t3")
      return provisionRoute.restartT3(res);
    return send(res, 404, { error: "not_found" });
  });
}
async function restored(req, res, opts, status) {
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
function provisionHandler(opts) {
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
    const run = provisioning.then(() => {
      if (restarting)
        return null;
      return opts.provisioner.provision(request).then((result) => {
        if (result.restartDaemon)
          restarting = true;
        return result;
      });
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
    const run = provisioning.then(() => restarting ? null : opts.restartT3());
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
var bootId = readFileSync5("/proc/sys/kernel/random/boot_id", "utf8").trim();
var restoredPath = join3(home, ".t3modal", "restored.json");
var savedRestore = loadRestored(restoredPath, bootId);
var sandboxId = savedRestore?.sandboxId ?? env.MODAL_SANDBOX_ID;
var startedAt = savedRestore?.startedAt ?? Date.now();
var idle = createIdle({
  clock: Date.now,
  monotonic: () => performance.now(),
  t3Url: "http://127.0.0.1:3773",
  configPath: join3(home, ".t3modal", "config.json"),
  dbPath: join3(home, ".t3", "userdata", "statev2.sqlite"),
  readProcStat: () => readFileSync5("/proc/stat", "utf8"),
  cpuCount: availableParallelism(),
  keepAwakePath: join3(home, ".t3modal", "keep-awake-until"),
  bootId,
  startedAt,
  log
});
var restarter = createRestarter({
  stateDir: join3(home, ".t3modal"),
  pollMs: 100,
  settleMs: 500,
  killAfterMs: KILL_AFTER_MS,
  giveUpMs: 5000,
  startTimeoutMs: START_TIMEOUT_MS,
  log
});
var provisioner = createProvisioner({
  home,
  sourceDir: "/opt/t3modal",
  t3Bin: join3(home, ".local", "bin", "t3"),
  runningBundle: readFileSync5(process.argv[1]),
  installUrl: "https://t3.codes/install.sh",
  restartT3: restarter.restart,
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
  provisioner,
  restartT3: restarter.restart,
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
  await idle.tick().catch((e) => log(`tick failed: ${e instanceof Error ? e.message : String(e)}`));
  setTimeout(loop, TICK_MS);
}
loop();
