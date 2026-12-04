import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { after, test } from "node:test";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_BACKUP_MARKER_NAME, DB_BACKUP_NAME } from "./backup.ts";
import { createProvisioner } from "./provision.ts";
import { loadRestored, saveRestored } from "./restored.ts";
import { createRestarter } from "./restart.ts";
import type { ProvisionRoutes, SleepRoutes } from "./server.ts";
import { createDaemon } from "./server.ts";
import { createSleeper, type SleepOptions } from "./sleep.ts";
import { alive, cleanUp, fakeInstallSite, fakeSupervisor, machineFiles, runningThread, tempDir, tracker } from "./testkit.ts";

const SECRET = "b3fb340d8e907cf8e3f170ae47ddae81133e3fe4de72f292a82333dfb7f25289";
const T0 = 1_763_600_000_000;

const servers: { close(): void }[] = [];
after(() => servers.forEach((s) => s.close()));
after(cleanUp);

/** A response whose JSON body is an object. */
type Answer = Omit<Response, "json"> & { json(): Promise<Record<string, unknown>> };

/**
 * A daemon on a free port, with a clock the test moves, an idle tracker on fakes and a provisioner
 * on a machine's files. `runsInstalled` makes it run from ~/.t3modal/daemon.mjs, as after an install.
 * Its restart ends every connection at once, as the process exiting would.
 */
async function daemon(
  opts: {
    runsInstalled?: boolean;
    provisioner?: ProvisionRoutes;
    closeOnRestart?: boolean;
    installUrl?: string;
    restartT3?: () => Promise<number>;
    restoredPath?: string;
    bootId?: string;
    onRestored?: (sandboxId: string, startedAt: number) => void;
    onStatus?: () => void;
    sleeper?: SleepRoutes;
    sleepOverrides?: Partial<SleepOptions>;
    controllerUrl?: string;
  } = {},
) {
  const clock = { now: T0 };
  const logs: string[] = [];
  const idle = await tracker();
  const files = machineFiles();
  const t3Restarts = { count: 0 };
  const restartT3 =
    opts.restartT3 ??
    (async () => {
      t3Restarts.count++;
      return 4242 + t3Restarts.count;
    });
  const provisioner =
    opts.provisioner ??
    createProvisioner({
      home: files.home,
      sourceDir: files.source,
      t3Bin: files.t3Bin,
      runningBundle: opts.runsInstalled ? Buffer.from("// daemon v0\n") : readFileSync(join(files.source, "daemon.mjs")),
      installUrl: opts.installUrl ?? "http://127.0.0.1:9/install.sh",
      restartT3,
      log: (line) => logs.push(line),
    });
  const restarts = { count: 0 };
  const restores: [string, number][] = [];
  const restoredPath = opts.restoredPath ?? join(files.home, ".t3modal", "restored.json");
  const bootId = opts.bootId ?? "boot-1";
  const idleRoutes = opts.onStatus
    ? { ...idle.idle, status: () => { opts.onStatus!(); return idle.idle.status(); } }
    : idle.idle;
  const sleepStateDir = tempDir();
  const realSleeper = opts.sleeper
    ? null
    : createSleeper({
        controllerUrl: opts.controllerUrl ?? "http://127.0.0.1:9",
        machineId: "m_1",
        sandboxId: "sb-1",
        secret: SECRET,
        clock: () => idle.clock.wall,
        monotonic: () => idle.clock.mono,
        configPath: idle.options.configPath,
        stateDir: sleepStateDir,
        sequencePath: join(sleepStateDir, "sleep-sequence"),
        dbPath: idle.db.path,
        idle: idle.idle,
        stopAndHold: async () => {},
        releaseAndStart: async () => 4242,
        sync: async () => {},
        opPollMs: 15,
        opTimeoutMs: 60_000,
        stoppingRecoveryMs: 60_000,
        postRetryDelaysMs: [],
        log: (line) => logs.push(line),
        ...opts.sleepOverrides,
      });
  if (realSleeper) servers.push({ close: () => realSleeper.close() });
  const server: Server = createDaemon({
    onRestored: (sandboxId, startedAt) => {
      restores.push([sandboxId, startedAt]);
      opts.onRestored?.(sandboxId, startedAt);
    },
    restoredPath,
    bootId,
    secret: SECRET,
    machineId: "m_1",
    sandboxId: "sb-1",
    startedAt: T0,
    clock: () => clock.now,
    log: (line) => logs.push(line),
    idle: idleRoutes,
    sleeper: opts.sleeper ?? realSleeper!,
    provisioner,
    restartT3,
    restartSelf: () => {
      restarts.count++;
      if (opts.closeOnRestart !== false) server.closeAllConnections();
    },
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, secret?: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` } });
  const post = (path: string, body?: string, secret = SECRET) =>
    fetch(base + path, { method: "POST", body, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" } }) as Promise<Answer>;
  return { clock, logs, call, post, idle, sleeper: realSleeper, sleepStateDir, files, restarts, restores, restoredPath, t3Restarts, port: (server.address() as AddressInfo).port };
}

/** Sends request bytes as written, for a request target that fetch refuses to build. */
function raw(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let reply = "";
    const socket = connect(port, "127.0.0.1", () => socket.end(request));
    socket.on("data", (chunk) => (reply += chunk));
    socket.on("end", () => resolve(reply));
    socket.on("error", reject);
  });
}

test("GET /status with the machine secret describes the machine and whether it is busy", async () => {
  const { call, idle } = await daemon();
  idle.t3.threads = [runningThread("thread-1")];
  await idle.after(5_000);

  const r = await call("/status", SECRET);

  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    machineId: "m_1",
    sandboxId: "sb-1",
    phase: "active",
    drain: null,
    startedAt: T0,
    busy: true,
    cpuBusy: false,
    agentsUnknown: false,
    workingThreads: 1,
    workingSubagents: 0,
    waitingThreads: 0,
    keepAwakeForever: false,
    keepAwakeSecs: 0,
    idleSecs: 0,
    nextDueAt: null,
    workDue: false,
    provisioned: null,
  });
});

test("POST /activity restarts the idle time and answers with the status", async () => {
  const { post, idle } = await daemon();
  await idle.after(60_000);

  const r = await post("/activity");

  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.idleSecs, 0);
  assert.equal(body.machineId, "m_1");
});

test("POST /keep-awake keeps the machine busy for its minutes", async () => {
  const { post } = await daemon();

  const r = await post("/keep-awake", JSON.stringify({ minutes: 30 }));

  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.busy, true);
  assert.equal(body.keepAwakeSecs, 1800);
});

test("POST /keep-awake takes null for until the sandbox ends, and 0 to end it", async () => {
  const { post } = await daemon();

  assert.equal((await (await post("/keep-awake", JSON.stringify({ minutes: null }))).json()).keepAwakeForever, true);
  const ended = await (await post("/keep-awake", JSON.stringify({ minutes: 0 }))).json();
  assert.equal(ended.keepAwakeForever, false);
  assert.equal(ended.busy, false);
});

test("POST /keep-awake takes up to 1440 minutes", async () => {
  const { post } = await daemon();

  assert.equal((await (await post("/keep-awake", JSON.stringify({ minutes: 1440 }))).json()).keepAwakeSecs, 86_400);
});

for (const [label, body] of [
  ["minutes over 1440", JSON.stringify({ minutes: 1441 })],
  ["negative minutes", JSON.stringify({ minutes: -1 })],
  ["fractional minutes", JSON.stringify({ minutes: 1.5 })],
  ["minutes as text", JSON.stringify({ minutes: "10" })],
  ["no minutes", JSON.stringify({})],
  ["no body", undefined],
  ["a body that isn't an object", JSON.stringify([10])],
] as const) {
  test(`POST /keep-awake with ${label} gets 400 and changes nothing`, async () => {
    const { post } = await daemon();
    await post("/keep-awake", JSON.stringify({ minutes: 5 }));

    const r = await post("/keep-awake", body);

    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: "invalid_minutes" });
    assert.equal((await (await post("/activity")).json()).keepAwakeSecs, 300);
  });
}

test("POST /keep-awake with a body that isn't JSON gets 400", async () => {
  const { post } = await daemon();

  const r = await post("/keep-awake", "{minutes");

  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: "bad_request" });
});

test("a body over 64 KB gets 400, and the daemon keeps answering", async () => {
  const { post, call } = await daemon();

  const r = await post("/keep-awake", JSON.stringify({ minutes: 5, pad: "x".repeat(64 * 1024) }));

  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: "bad_request" });
  assert.equal((await call("/status", SECRET)).status, 200);
});

test("a body that runs past 64 KB gets 400 at once, without waiting for the rest of it", async () => {
  const { port } = await daemon();
  const head = `POST /keep-awake HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: ${10 * 1024 * 1024}\r\n\r\n`;

  // The client sends 70 KB of a 10 MB body and then waits, so only the daemon can end the exchange.
  const reply = await new Promise<string>((resolve, reject) => {
    let got = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(head + "x".repeat(70 * 1024)));
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer within 2 s, got ${JSON.stringify(got)}`));
    }, 2_000);
    socket.on("data", (chunk) => (got += chunk));
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(got);
    });
    socket.on("error", () => {});
  });

  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.match(reply, /\r\nconnection: close\r\n/i);
});

test("a body of exactly 64 KB is read, and one byte more isn't", async () => {
  const { post } = await daemon();
  const body = (size: number) => {
    const json = JSON.stringify({ minutes: 5 });
    return json + " ".repeat(size - json.length);
  };

  assert.equal((await post("/keep-awake", body(64 * 1024))).status, 200);
  assert.equal((await post("/keep-awake", body(64 * 1024 + 1))).status, 400);
});

test("POST /restored takes the sandbox id and start time of a memory restore, and /status reports them", async () => {
  const { post, call, restores, idle, restoredPath } = await daemon();
  await post("/keep-awake", JSON.stringify({ minutes: 30 }));

  const r = await post("/restored", JSON.stringify({ sandboxId: "sb-2", startedAt: T0 + 60_000 }));

  assert.equal(r.status, 200);
  const reply = await r.json();
  assert.equal(reply.keepAwakeSecs, 0);
  assert.deepEqual(restores, [["sb-2", T0 + 60_000]]);
  const status = (await (await call("/status", SECRET)).json()) as Record<string, unknown>;
  assert.deepEqual([status.sandboxId, status.startedAt], ["sb-2", T0 + 60_000]);
  // Indefinite keep-awake after restore counts from the restored start time, not the initial boot.
  await post("/keep-awake", JSON.stringify({ minutes: null }));
  assert.equal(idle.idle.schedule().keepAwakeUntil, T0 + 60_000 + 24 * 60 * 60_000);
  // Persisted to restored.json so a daemon restart on the same boot keeps the restored identity.
  assert.deepEqual(loadRestored(restoredPath, "boot-1"), { sandboxId: "sb-2", startedAt: T0 + 60_000 });
  assert.equal(loadRestored(restoredPath, "boot-2"), null);
});

test("POST /restored writes the 200 answer before calling onRestored", async () => {
  const order: string[] = [];
  const { post } = await daemon({
    onStatus: () => order.push("status"),
    onRestored: () => order.push("onRestored"),
  });

  const r = await post("/restored", JSON.stringify({ sandboxId: "sb-2", startedAt: T0 + 60_000 }));
  assert.equal(r.status, 200);
  await r.json();

  assert.deepEqual(order, ["status", "onRestored"]);
});

test("POST /restored returns 500 and keeps the old sandbox id if saving restored.json fails", async () => {
  const dir = join(machineFiles().home, "blocked-dir");
  mkdirSync(dir, { recursive: true });
  const { post, call, restores } = await daemon({ restoredPath: dir });

  const r = await post("/restored", JSON.stringify({ sandboxId: "sb-2", startedAt: T0 + 60_000 }));

  assert.equal(r.status, 500);
  assert.equal((await r.json()).error, "restore_save_failed");
  assert.deepEqual(restores, []);
  assert.equal(((await (await call("/status", SECRET)).json()) as Record<string, unknown>).sandboxId, "sb-1");
});

test("loadRestored ignores missing, malformed or invalid restored.json files", async () => {
  const { restoredPath } = await daemon();
  assert.equal(loadRestored(restoredPath, "boot-1"), null);

  saveRestored(restoredPath, { sandboxId: "sb-9", startedAt: T0, bootId: "boot-1" });
  assert.deepEqual(loadRestored(restoredPath, "boot-1"), { sandboxId: "sb-9", startedAt: T0 });
  assert.equal(loadRestored(restoredPath, "boot-2"), null);

  for (const bad of [
    "{not json",
    JSON.stringify(["sb-9", T0, "boot-1"]),
    JSON.stringify({ sandboxId: "im-9", startedAt: T0, bootId: "boot-1" }),
    JSON.stringify({ sandboxId: "sb-9", startedAt: 0, bootId: "boot-1" }),
    JSON.stringify({ sandboxId: "sb-9", startedAt: T0 + 0.5, bootId: "boot-1" }),
  ]) {
    writeFileSync(restoredPath, bad);
    assert.equal(loadRestored(restoredPath, "boot-1"), null);
  }
});

for (const [label, body] of [
  ["no sandbox id", JSON.stringify({ startedAt: T0 })],
  ["an empty sandbox id", JSON.stringify({ sandboxId: "", startedAt: T0 })],
  ["a sandbox id that isn't text", JSON.stringify({ sandboxId: 2, startedAt: T0 })],
  ["a sandbox id that isn't Modal's", JSON.stringify({ sandboxId: "sb-2\nx", startedAt: T0 })],
  ["a sandbox id without the sb- prefix", JSON.stringify({ sandboxId: "im-2", startedAt: T0 })],
  ["a sandbox id with nothing after sb-", JSON.stringify({ sandboxId: "sb-", startedAt: T0 })],
  ["a sandbox id with a second hyphen", JSON.stringify({ sandboxId: "sb-2-3", startedAt: T0 })],
  ["a sandbox id over 64 characters", JSON.stringify({ sandboxId: "sb-" + "a".repeat(62), startedAt: T0 })],
  ["no start time", JSON.stringify({ sandboxId: "sb-2" })],
  ["a fractional start time", JSON.stringify({ sandboxId: "sb-2", startedAt: T0 + 0.5 })],
  ["a start time of 0", JSON.stringify({ sandboxId: "sb-2", startedAt: 0 })],
  ["a negative start time", JSON.stringify({ sandboxId: "sb-2", startedAt: -1 })],
  ["a start time past MAX_SAFE_INTEGER", JSON.stringify({ sandboxId: "sb-2", startedAt: Number.MAX_SAFE_INTEGER + 1 })],
  ["a start time as text", JSON.stringify({ sandboxId: "sb-2", startedAt: String(T0) })],
  ["a body that isn't an object", JSON.stringify(["sb-2", T0])],
  ["no body", undefined],
] as const) {
  test(`POST /restored with ${label} gets 400 and changes nothing`, async () => {
    const { post, call, restores } = await daemon();

    const r = await post("/restored", body);

    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: "invalid_restore" });
    assert.deepEqual(restores, []);
    assert.equal(((await (await call("/status", SECRET)).json()) as Record<string, unknown>).sandboxId, "sb-1");
  });
}

test("POST /restored with a body that isn't JSON gets 400 bad_request and changes nothing", async () => {
  const { post, call, restores } = await daemon();

  const r = await post("/restored", "{sandboxId");

  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: "bad_request" });
  assert.deepEqual(restores, []);
  assert.equal(((await (await call("/status", SECRET)).json()) as Record<string, unknown>).sandboxId, "sb-1");
});

test("POST /restored takes a sandbox id of 64 characters", async () => {
  const { post } = await daemon();

  assert.equal((await post("/restored", JSON.stringify({ sandboxId: "sb-" + "a".repeat(61), startedAt: 1 }))).status, 200);
});

test("POST /activity and /keep-awake need the secret", async () => {
  const { post } = await daemon();

  assert.equal((await post("/activity", undefined, "wrong")).status, 401);
  const r = await post("/keep-awake", JSON.stringify({ minutes: 5 }), "wrong");
  assert.equal(r.status, 401);
  assert.equal((await (await post("/activity")).json()).keepAwakeSecs, 0);
  assert.equal((await post("/restored", JSON.stringify({ sandboxId: "sb-2", startedAt: T0 }), "wrong")).status, 401);
});

for (const [label, secret] of [
  ["no secret", undefined],
  ["a wrong secret", "0".repeat(64)],
  ["a prefix of the secret", SECRET.slice(0, 32)],
  ["the secret with extra text", SECRET + "0"],
] as const) {
  test(`a request with ${label} is refused`, async () => {
    const { call } = await daemon();

    const r = await call("/status", secret);

    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), { error: "unauthorized" });
  });
}

test("an unknown route needs the secret first, then answers 404", async () => {
  const { call } = await daemon();

  assert.equal((await call("/nope")).status, 401);
  assert.equal((await call("/nope", SECRET)).status, 404);
  assert.equal((await call("/status", SECRET, { method: "POST" })).status, 404);
});

async function fail(call: (path: string, secret?: string) => Promise<Response>, times: number) {
  for (let i = 0; i < times; i++) assert.equal((await call("/status", "wrong")).status, 401);
}

test("20 failures in a minute lock the daemon for 5 minutes, even for the right secret", async () => {
  const { clock, logs, call } = await daemon();
  await fail(call, 20);

  const locked = await call("/status", SECRET);
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get("retry-after"), "300");
  assert.deepEqual(await locked.json(), { error: "locked_out" });
  assert.equal(logs.filter((l) => l.includes("locked out")).length, 1);

  clock.now += 5 * 60_000 - 1;
  assert.equal((await call("/status", SECRET)).status, 429);
  clock.now += 1;
  assert.equal((await call("/status", SECRET)).status, 200);
});

test("19 failures don't lock the daemon", async () => {
  const { call } = await daemon();
  await fail(call, 19);

  assert.equal((await call("/status", SECRET)).status, 200);
});

test("failures more than a minute old don't count toward the lockout", async () => {
  const { clock, call } = await daemon();
  await fail(call, 10);
  clock.now += 60_000;
  await fail(call, 10);

  assert.equal((await call("/status", SECRET)).status, 200);
});

test("Retry-After counts down the time left in the lockout", async () => {
  const { clock, call } = await daemon();
  await fail(call, 20);
  clock.now += 100_500;

  assert.equal((await call("/status", SECRET)).headers.get("retry-after"), "200");
});

test("requests during a lockout don't extend it", async () => {
  const { clock, call } = await daemon();
  await fail(call, 20);
  clock.now += 4 * 60_000;
  for (let i = 0; i < 30; i++) await call("/status", "wrong");
  clock.now += 60_000;

  assert.equal((await call("/status", SECRET)).status, 200);
});

test("GET /status answers when the request has a query string", async () => {
  const { call } = await daemon();

  const r = await call("/status?_modal_connect_token=tok-1", SECRET);

  assert.equal(r.status, 200);
});

test("a request target that isn't a URL gets 400, and the daemon keeps answering", async () => {
  const { call, port } = await daemon();

  const reply = await raw(port, `GET http://[bad HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${SECRET}\r\nConnection: close\r\n\r\n`);

  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.match(reply, /\{"error":"bad_request"\}/);
  assert.equal((await call("/status", SECRET)).status, 200);
});

test("an empty secret is refused at startup", () => {
  const idle = { status: () => ({}), activity: () => {}, keepAwake: () => {} };
  const provisioner = { provision: () => Promise.reject(new Error("unused")), provisioned: () => null };
  assert.throws(
    () =>
      createDaemon({
        secret: "",
        machineId: "m_1",
        sandboxId: "sb-1",
        startedAt: T0,
        clock: () => T0,
        log: () => {},
        idle,
        provisioner,
        restartT3: () => Promise.reject(new Error("unused")),
        restartSelf: () => {},
      }),
    /secret/,
  );
});

const PROVISION = JSON.stringify({ t3Version: "0.1.10", name: "dev", mintUpstream: true });

test("POST /provision answers with the environment id and the upstream token, and /status then reports what it set up", async () => {
  const { post, call } = await daemon();

  const r = await post("/provision", PROVISION);

  assert.equal(r.status, 200);
  const body = (await r.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["environmentId", "upstreamToken"]);
  assert.equal(body.environmentId, "env-1");
  const status = (await (await call("/status", SECRET)).json()) as { provisioned: unknown };
  assert.deepEqual(status.provisioned, { t3Version: "0.1.10", revision: "18" });
});

for (const [label, body] of [
  ["no t3Version", JSON.stringify({ mintUpstream: true })],
  ["a t3Version that isn't a version", JSON.stringify({ t3Version: "0.1.10; reboot" })],
  ["a t3Version with a prefix", JSON.stringify({ t3Version: "v0.1.10" })],
  ["a t3Version that isn't a string", JSON.stringify({ t3Version: 10 })],
  ["a t3Version in a list, which reads as a version once made a string", JSON.stringify({ t3Version: ["0.1.10"] })],
  ["a mintUpstream that isn't a boolean", JSON.stringify({ t3Version: "0.1.10", mintUpstream: "yes" })],
  ["a list", JSON.stringify(["0.1.10"])],
  ["no body", undefined],
] as const) {
  test(`POST /provision with ${label} gets 400 and runs nothing`, async () => {
    const { post, files } = await daemon();

    const r = await post("/provision", body);

    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: "invalid_provision" });
    assert.deepEqual(files.calls(), []);
  });
}

test("POST /provision takes a pre-release version and leaves out mintUpstream as false", async () => {
  const { post, files } = await daemon();
  writeFileSync(join(files.cli, "version"), "0.1.11-nightly.20261120\n");

  const r = await post("/provision", JSON.stringify({ t3Version: "0.1.11-nightly.20261120" }));

  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(await r.json()), ["environmentId"]);
});

test("POST /provision with a body that isn't JSON gets 400", async () => {
  const { post, files } = await daemon();

  const r = await post("/provision", "{ nope");

  assert.equal(r.status, 400);
  assert.deepEqual(files.calls(), []);
});

test("POST /provision needs the secret", async () => {
  const { post, files } = await daemon();

  const r = await post("/provision", PROVISION, "wrong");

  assert.equal(r.status, 401);
  assert.deepEqual(files.calls(), []);
});

test("POST /provision answers in full before the daemon exits to run a new bundle", async () => {
  const { post, files, restarts } = await daemon({ runsInstalled: true });
  writeFileSync(files.daemonPath, "// daemon v0\n");

  const r = await post("/provision", PROVISION);

  assert.equal(r.status, 200);
  assert.equal(r.headers.get("connection"), "close");
  assert.match(String((await r.json()).upstreamToken), /^t3tok-/);
  assert.equal(restarts.count, 1);
});

test("POST /provision doesn't restart a daemon that already runs the image's bundle", async () => {
  const { post, restarts } = await daemon();

  assert.equal((await post("/provision", PROVISION)).status, 200);

  assert.equal(restarts.count, 0);
});

test("the upstream token never reaches the daemon's log", async () => {
  const { post, logs } = await daemon();

  const token = String((await (await post("/provision", PROVISION)).json()).upstreamToken);

  assert.ok(logs.length > 0);
  assert.ok(!logs.some((line) => line.includes(token)));
});

test("a run that fails answers 500 with the reason, logs it, and doesn't restart the daemon", async () => {
  const { post, files, logs, restarts } = await daemon({ runsInstalled: true });
  writeFileSync(files.daemonPath, "// daemon v0\n");
  writeFileSync(join(files.cli, "fail-issue"), "");

  const r = await post("/provision", PROVISION);

  assert.equal(r.status, 500);
  const body = await r.json();
  assert.equal(body.error, "provision_failed");
  assert.match(String(body.message), /t3 auth session issue failed/);
  assert.ok(logs.some((line) => line.includes("t3 auth session issue failed")));
  assert.equal(restarts.count, 0);
});

test("two POST /provision calls at once run one after the other, so only the first mints the daemon's token", async () => {
  const { post, files } = await daemon();
  const body = JSON.stringify({ t3Version: "0.1.10" });

  const answers = await Promise.all([post("/provision", body), post("/provision", body)]);

  assert.deepEqual(answers.map((a) => a.status), [200, 200]);
  assert.equal(files.calls().filter((c) => c.includes("t3modal-daemon")).length, 1);
});

test("a POST /provision that fails doesn't hold up the next one", async () => {
  const { post, files } = await daemon();
  writeFileSync(join(files.cli, "fail-issue"), "");
  assert.equal((await post("/provision", PROVISION)).status, 500);
  rmSync(join(files.cli, "fail-issue"));

  assert.equal((await post("/provision", PROVISION)).status, 200);
});

test("queued and subsequent POST /provision calls get 503 restarting when a run triggers a daemon upgrade", async () => {
  let calls = 0;
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>((r) => (firstStarted = r));
  const gate = new Promise<void>((r) => (releaseFirst = r));
  const { post, restarts } = await daemon({
    closeOnRestart: false,
    provisioner: {
      provision: async () => {
        calls++;
        firstStarted();
        await gate;
        return { answer: { environmentId: "env-1" }, restartDaemon: true };
      },
      provisioned: () => null,
    },
  });

  const first = post("/provision", PROVISION);
  await started;
  const queued = post("/provision", PROVISION);
  // Let the queued request reach the handler and wait behind the first run.
  await new Promise((r) => setTimeout(r, 30));
  releaseFirst();

  const [r1, r2] = await Promise.all([first, queued]);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("connection"), "close");
  assert.equal(r2.status, 503);
  assert.equal(r2.headers.get("connection"), "close");
  assert.deepEqual(await r2.json(), { error: "restarting" });

  const later = await post("/provision", PROVISION);
  assert.equal(later.status, 503);
  assert.equal(later.headers.get("connection"), "close");
  assert.deepEqual(await later.json(), { error: "restarting" });
  assert.equal(calls, 1);
  assert.equal(restarts.count, 1);
});

test("the daemon still restarts when the client disconnects mid-POST /provision", async () => {
  let release!: () => void;
  let startedResolve!: () => void;
  const started = new Promise<void>((r) => (startedResolve = r));
  const gate = new Promise<void>((r) => (release = r));
  const { port, restarts } = await daemon({
    closeOnRestart: false,
    provisioner: {
      provision: async () => {
        startedResolve();
        await gate;
        return { answer: { environmentId: "env-1" }, restartDaemon: true };
      },
      provisioned: () => null,
    },
  });

  const body = JSON.stringify({ t3Version: "0.1.10" });
  const req = `POST /provision HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const socket = connect(port, "127.0.0.1", () => socket.write(req));
  await started;
  socket.destroy();
  await new Promise((r) => setTimeout(r, 30));
  release();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(restarts.count, 1);
});

test("the daemon's read-only token never reaches logs or a 500 error body", async () => {
  const { post, files, logs } = await daemon();
  writeFileSync(join(files.source, "revision"), "\n");

  const r = await post("/provision", JSON.stringify({ t3Version: "0.1.10" }));

  assert.equal(r.status, 500);
  const body = await r.text();
  const token = String((JSON.parse(readFileSync(files.configPath, "utf8")) as Record<string, unknown>).t3Token);
  assert.match(token, /^t3tok-/);
  assert.ok(!body.includes(token));
  assert.ok(!logs.some((line) => line.includes(token)));
});

test("POST /restart-t3 needs the secret", async () => {
  const { post, t3Restarts } = await daemon();

  const r = await post("/restart-t3", undefined, "wrong");

  assert.equal(r.status, 401);
  assert.equal(t3Restarts.count, 0);
});

test("POST /restart-t3 stops T3 through the hold file, removes the hold, and answers 200 with the new PID", async () => {
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  const restarter = createRestarter({
    stateDir: sup.stateDir,
    pollMs: 10,
    settleMs: 120,
    killAfterMs: 300,
    giveUpMs: 300,
    startTimeoutMs: 2_000,
    log: () => {},
  });
  const { post } = await daemon({ restartT3: restarter.restart });

  const r = await post("/restart-t3");

  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(alive(first!), false);
  assert.equal(body.pid, sup.started[1]);
  assert.equal(existsSync(sup.holdPath), false);
});

test("POST /restart-t3 removes the hold and answers 500 when stopping fails", async () => {
  const sup = fakeSupervisor();
  sup.keepPidFile();
  await sup.startedCount(1);
  const restarter = createRestarter({
    stateDir: sup.stateDir,
    pollMs: 10,
    settleMs: 100,
    killAfterMs: 60,
    giveUpMs: 60,
    startTimeoutMs: 500,
    log: () => {},
  });
  const { post, logs } = await daemon({ restartT3: restarter.restart });

  const r = await post("/restart-t3");

  assert.equal(r.status, 500);
  const body = await r.json();
  assert.equal(body.error, "restart_failed");
  assert.match(String(body.message), /did not stop/);
  assert.ok(logs.some((line) => line.includes("restart-t3 failed")));
  assert.equal(existsSync(sup.holdPath), false);
});

test("POST /restart-t3 answers 503 restarting once a daemon upgrade is exiting", async () => {
  const { post, files, t3Restarts } = await daemon({ runsInstalled: true, closeOnRestart: false });
  writeFileSync(files.daemonPath, "// daemon v0\n");
  assert.equal((await post("/provision", PROVISION)).status, 200);

  const r = await post("/restart-t3");

  assert.equal(r.status, 503);
  assert.equal(r.headers.get("connection"), "close");
  assert.deepEqual(await r.json(), { error: "restarting" });
  assert.equal(t3Restarts.count, 0);
});

test("POST /restart-t3 queued behind a daemon-upgrading POST /provision gets 503 restarting and never runs", async () => {
  let releaseProvision!: () => void;
  let provisionStarted!: () => void;
  const started = new Promise<void>((r) => (provisionStarted = r));
  const gate = new Promise<void>((r) => (releaseProvision = r));
  const { post, t3Restarts } = await daemon({
    closeOnRestart: false,
    provisioner: {
      provision: async () => {
        provisionStarted();
        await gate;
        return { answer: { environmentId: "env-1" }, restartDaemon: true };
      },
      provisioned: () => null,
    },
  });

  const p = post("/provision", PROVISION);
  await started;
  const r = post("/restart-t3");
  await new Promise((res) => setTimeout(res, 30));
  releaseProvision();

  const [rp, rr] = await Promise.all([p, r]);
  assert.equal(rp.status, 200);
  assert.equal(rr.status, 503);
  assert.equal(rr.headers.get("connection"), "close");
  assert.deepEqual(await rr.json(), { error: "restarting" });
  assert.equal(t3Restarts.count, 0);
});

test("a daemon-upgrading POST /provision waits for an in-flight POST /restart-t3 to finish before starting or exiting", async () => {
  const events: string[] = [];
  let releaseRestart!: () => void;
  let restartStarted!: () => void;
  const started = new Promise<void>((r) => (restartStarted = r));
  const gate = new Promise<void>((r) => (releaseRestart = r));
  const { post, restarts } = await daemon({
    closeOnRestart: false,
    restartT3: async () => {
      events.push("restart-start");
      restartStarted();
      await gate;
      events.push("restart-end");
      return 4321;
    },
    provisioner: {
      provision: async () => {
        events.push("provision-start");
        return { answer: { environmentId: "env-1" }, restartDaemon: true };
      },
      provisioned: () => null,
    },
  });

  const rr = post("/restart-t3");
  await started;
  const rp = post("/provision", PROVISION);
  await new Promise((res) => setTimeout(res, 30));
  assert.deepEqual(events, ["restart-start"]);
  assert.equal(restarts.count, 0);
  releaseRestart();

  const [resRestart, resProvision] = await Promise.all([rr, rp]);
  assert.equal(resRestart.status, 200);
  assert.deepEqual(await resRestart.json(), { pid: 4321 });
  assert.equal(resProvision.status, 200);
  assert.deepEqual(events, ["restart-start", "restart-end", "provision-start"]);
  assert.equal(restarts.count, 1);
});

test("a failed POST /restart-t3 does not block the next POST /provision", async () => {
  const { post } = await daemon({
    restartT3: () => Promise.reject(new Error("T3 did not stop within 15 s")),
  });

  assert.equal((await post("/restart-t3")).status, 500);
  assert.equal((await post("/provision", PROVISION)).status, 200);
});

test("POST /provision upgrades T3 through the installer and restarts T3", async () => {
  const site = await fakeInstallSite();
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  const restarter = createRestarter({
    stateDir: sup.stateDir,
    pollMs: 10,
    settleMs: 100,
    killAfterMs: 300,
    giveUpMs: 300,
    startTimeoutMs: 2_000,
    log: () => {},
  });
  const { post, call } = await daemon({ installUrl: site.url, restartT3: restarter.restart });

  const r = await post("/provision", JSON.stringify({ t3Version: "0.1.11" }));

  assert.equal(r.status, 200);
  assert.equal(alive(first!), false);
  assert.equal(sup.started.length, 2);
  const status = (await (await call("/status", SECRET)).json()) as { provisioned: unknown };
  assert.deepEqual(status.provisioned, { t3Version: "0.1.11", revision: "18" });
});

test("POST /provision with a failed T3 install leaves T3 running and answers 500", async () => {
  const site = await fakeInstallSite();
  const sup = fakeSupervisor();
  const [first] = await sup.startedCount(1);
  const restarter = createRestarter({
    stateDir: sup.stateDir,
    pollMs: 10,
    settleMs: 100,
    killAfterMs: 300,
    giveUpMs: 300,
    startTimeoutMs: 2_000,
    log: () => {},
  });
  const { post, files } = await daemon({ installUrl: site.url, restartT3: restarter.restart });
  writeFileSync(join(files.cli, "fail-install"), "");

  const r = await post("/provision", JSON.stringify({ t3Version: "0.1.11" }));

  assert.equal(r.status, 500);
  assert.equal((await r.json()).error, "provision_failed");
  assert.equal(alive(first!), true);
  assert.equal(sup.started.length, 1);
});

async function sleepController() {
  const bodies: Record<string, unknown>[] = [];
  let notify!: (b: Record<string, unknown>) => void;
  const firstSleep = new Promise<Record<string, unknown>>((resolve) => (notify = resolve));
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && req.url?.endsWith("/sleep")) {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        bodies.push(body);
        if (bodies.length === 1) notify(body);
        res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ opId: "op_1" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "op_1", status: "running" }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  servers.push(srv);
  return { bodies, firstSleep, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
}

test("POST /drain starts draining at once, upgrades wakeAfter while draining, and POST /sleep-ack sends sleep to the controller", async () => {
  const ctrl = await sleepController();
  const { post } = await daemon({ controllerUrl: ctrl.url, sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  const d1 = await post("/drain");
  assert.equal(d1.status, 200);
  const s1 = await d1.json();
  assert.equal(s1.phase, "draining");
  assert.equal((s1.drain as { sequence: number; wakeAfter: boolean }).sequence, 1);
  assert.equal((s1.drain as { wakeAfter: boolean }).wakeAfter, false);

  const d2 = await post("/drain", JSON.stringify({ wakeAfter: true }));
  assert.equal(d2.status, 200);
  assert.equal(((await d2.json()).drain as { wakeAfter: boolean }).wakeAfter, true);

  const ack = await post("/sleep-ack", JSON.stringify({ sequence: 1 }));
  assert.equal(ack.status, 200);

  const sent = await ctrl.firstSleep;
  assert.deepEqual(sent, { sandboxId: "sb-1", sequence: 1, acked: true, mode: "memory", wakeAfter: true });
});

test("POST /drain defaults to memory or config memorySleep false, accepts explicit modes, and upgrades memory to disk", async () => {
  const ctrl = await sleepController();
  const { post, idle } = await daemon({ controllerUrl: ctrl.url, sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  const d1 = await post("/drain", JSON.stringify({ mode: "memory" }));
  assert.equal(d1.status, 200);
  assert.equal(((await d1.json()).drain as { mode: string }).mode, "memory");

  const d2 = await post("/drain", JSON.stringify({ mode: "disk" }));
  assert.equal(d2.status, 200);
  assert.equal(((await d2.json()).drain as { mode: string }).mode, "disk");

  assert.equal((await post("/activity")).status, 200);
  writeFileSync(idle.options.configPath, JSON.stringify({ t3Token: "tok", memorySleep: false }));

  const d3 = await post("/drain");
  assert.equal(d3.status, 200);
  assert.equal(((await d3.json()).drain as { mode: string }).mode, "disk");

  const ack = await post("/sleep-ack", JSON.stringify({ sequence: 2 }));
  assert.equal(ack.status, 200);
  const sent = await ctrl.firstSleep;
  assert.equal(sent.mode, "disk");
});

test("POST /drain returns 409 busy when the machine is busy, quiescing, or stopping", async () => {
  const { post, idle } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });
  idle.t3.threads = [runningThread("t1")];
  await idle.after(5_000);

  const busy = await post("/drain");
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), { error: "busy" });

  // Also refused when kept awake.
  idle.t3.threads = [];
  await idle.after(5_000);
  await post("/keep-awake", JSON.stringify({ minutes: 5 }));
  assert.equal((await post("/drain")).status, 409);
  await post("/keep-awake", JSON.stringify({ minutes: 0 }));

  // Refused during quiescing.
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => (releaseSync = resolve));
  let enteredQuiesce!: () => void;
  const inQuiesce = new Promise<void>((resolve) => (enteredQuiesce = resolve));
  const d = await daemon({
    sleepOverrides: {
      timers: { drainTimeoutMs: 60_000 },
      sync: async () => {
        enteredQuiesce();
        await syncGate;
      },
    },
  });
  assert.equal((await d.post("/drain")).status, 200);
  assert.equal((await d.post("/sleep-ack", JSON.stringify({ sequence: 1 }))).status, 200);
  await inQuiesce;
  assert.equal((await d.post("/drain")).status, 409);
  releaseSync();
});

test("POST /drain and POST /sleep-ack reject malformed or invalid bodies with 400 and stale acks with 409", async () => {
  const { post } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  for (const body of ["[]", JSON.stringify({ wakeAfter: "yes" }), JSON.stringify({ mode: null }), JSON.stringify({ mode: "bogus" })]) {
    const r = await post("/drain", body);
    assert.equal(r.status, 400, body);
    assert.deepEqual(await r.json(), { error: "invalid_drain" });
  }
  assert.equal((await post("/drain", "{ bad json")).status, 400);

  for (const body of ["", "[]", "{}", JSON.stringify({ sequence: 0 }), JSON.stringify({ sequence: -1 }), JSON.stringify({ sequence: 1.5 }), JSON.stringify({ sequence: "1" })]) {
    const r = await post("/sleep-ack", body);
    assert.equal(r.status, 400, body);
    assert.deepEqual(await r.json(), { error: "invalid_sequence" });
  }
  assert.equal((await post("/sleep-ack", "{ bad json")).status, 400);

  const stale = await post("/sleep-ack", JSON.stringify({ sequence: 1 }));
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "stale_sequence" });
});

test("POST /activity and non-zero POST /keep-awake cancel draining while keep-awake 0 does not", async () => {
  const { post } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  assert.equal((await post("/drain")).status, 200);
  const k0 = await post("/keep-awake", JSON.stringify({ minutes: 0 }));
  assert.equal((await k0.json()).phase, "draining");

  const act = await post("/activity");
  assert.equal((await act.json()).phase, "active");

  assert.equal((await post("/drain")).status, 200);
  const k5 = await post("/keep-awake", JSON.stringify({ minutes: 5 }));
  assert.equal((await k5.json()).phase, "active");
});

test("POST /provision and POST /restart-t3 cancel draining and return 409 busy during quiescing", async () => {
  const { post, call } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });
  assert.equal((await post("/drain")).status, 200);
  assert.equal((await post("/restart-t3")).status, 200);
  assert.equal(((await (await call("/status", SECRET)).json()) as { phase: string }).phase, "active");

  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => (releaseSync = resolve));
  let enteredQuiesce!: () => void;
  const inQuiesce = new Promise<void>((resolve) => (enteredQuiesce = resolve));
  const d = await daemon({
    sleepOverrides: {
      timers: { drainTimeoutMs: 60_000 },
      sync: async () => {
        enteredQuiesce();
        await syncGate;
      },
    },
  });
  assert.equal((await d.post("/drain")).status, 200);
  assert.equal((await d.post("/sleep-ack", JSON.stringify({ sequence: 1 }))).status, 200);
  await inQuiesce;

  const prov = await d.post("/provision", PROVISION);
  assert.equal(prov.status, 409);
  assert.deepEqual(await prov.json(), { error: "busy" });
  const rest = await d.post("/restart-t3");
  assert.equal(rest.status, 409);
  assert.deepEqual(await rest.json(), { error: "busy" });
  releaseSync();
});

test("POST /restored updates the sleeper sandboxId, clears pre-sleep backup files, and returns active", async () => {
  const ctrl = await sleepController();
  const { post, sleepStateDir } = await daemon({ controllerUrl: ctrl.url, sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  const markerPath = join(sleepStateDir, DB_BACKUP_MARKER_NAME);
  const backupPath = join(sleepStateDir, DB_BACKUP_NAME);
  writeFileSync(markerPath, `${DB_BACKUP_NAME}\n`);
  writeFileSync(backupPath, "copy");

  const r = await post("/restored", JSON.stringify({ sandboxId: "sb-restored", startedAt: T0 + 10_000 }));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.phase, "active");
  assert.equal(body.sandboxId, "sb-restored");
  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(backupPath), false);

  assert.equal((await post("/drain")).status, 200);
  assert.equal((await post("/sleep-ack", JSON.stringify({ sequence: 1 }))).status, 200);

  const sent = await ctrl.firstSleep;
  assert.equal(sent.sandboxId, "sb-restored");
});

test("POST /drain and POST /sleep-ack require the machine secret", async () => {
  const { call, post } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  for (const path of ["/drain", "/sleep-ack"]) {
    assert.equal((await call(path, undefined, { method: "POST" })).status, 401);
    assert.equal((await post(path, "{}", "wrong-secret")).status, 401);
  }
});

test("POST /provision daemon upgrade keeps maintenance held until exit so POST /drain gets 409 busy", async () => {
  const { post, restarts } = await daemon({ runsInstalled: true, closeOnRestart: false });

  const prov = await post("/provision", PROVISION);
  assert.equal(prov.status, 200);
  assert.equal(restarts.count, 1);

  const drained = await post("/drain");
  assert.equal(drained.status, 409);
  assert.deepEqual(await drained.json(), { error: "busy" });
});

test("POST /backup copies T3's database and writes the marker while T3 keeps running, for a checkpoint", async () => {
  const { post, idle, sleepStateDir } = await daemon();
  idle.db.event("thread.message-sent");
  idle.db.event("thread.message-sent");

  const r = await post("/backup");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { backup: "backed_up" });
  assert.equal(readFileSync(join(sleepStateDir, DB_BACKUP_MARKER_NAME), "utf8"), `${DB_BACKUP_NAME}\n`);
  const copy = new DatabaseSync(join(sleepStateDir, DB_BACKUP_NAME), { readOnly: true });
  const rows = (copy.prepare("SELECT COUNT(*) AS n FROM orchestration_events").get() as { n: number }).n;
  copy.close();
  assert.equal(rows, 2);
});

test("POST /backup returns 409 busy and writes nothing while a sleep drains or quiesces, and leaves the drain running", async () => {
  const { post, call, sleepStateDir } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });
  assert.equal((await post("/drain")).status, 200);
  const draining = await post("/backup");
  assert.equal(draining.status, 409);
  assert.deepEqual(await draining.json(), { error: "busy" });
  assert.equal(existsSync(join(sleepStateDir, DB_BACKUP_MARKER_NAME)), false);
  assert.equal(((await (await call("/status", SECRET)).json()) as { phase: string }).phase, "draining");

  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => (releaseSync = resolve));
  let enteredQuiesce!: () => void;
  const inQuiesce = new Promise<void>((resolve) => (enteredQuiesce = resolve));
  const d = await daemon({
    sleepOverrides: {
      memorySleep: false,
      timers: { drainTimeoutMs: 60_000 },
      sync: async () => {
        enteredQuiesce();
        await syncGate;
      },
    },
  });
  assert.equal((await d.post("/drain")).status, 200);
  assert.equal((await d.post("/sleep-ack", JSON.stringify({ sequence: 1 }))).status, 200);
  await inQuiesce;
  const quiescing = await d.post("/backup");
  assert.equal(quiescing.status, 409);
  assert.deepEqual(await quiescing.json(), { error: "busy" });
  assert.equal(existsSync(join(d.sleepStateDir, DB_BACKUP_MARKER_NAME)), false);
  releaseSync();
});

test("POST /drain or a second POST /backup during a checkpoint returns 409 busy, and both go ahead after POST /backup/done", async () => {
  let finishBackup!: () => void;
  const gate = new Promise<void>((resolve) => (finishBackup = resolve));
  let started!: () => void;
  const inBackup = new Promise<void>((resolve) => (started = resolve));
  const { post } = await daemon({
    sleepOverrides: {
      timers: { drainTimeoutMs: 60_000 },
      backupDb: async () => {
        started();
        await gate;
        return "backed_up";
      },
    },
  });
  const backup = post("/backup");
  await inBackup;
  const during = await post("/drain");
  assert.equal(during.status, 409);
  assert.deepEqual(await during.json(), { error: "busy" });
  const second = await post("/backup");
  assert.equal(second.status, 409);
  finishBackup();
  assert.equal((await backup).status, 200);
  // The hold lasts until the controller's snapshot ends.
  assert.equal((await post("/drain")).status, 409);
  const done = await post("/backup/done");
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { released: true });
  assert.equal((await post("/backup")).status, 200);
  assert.equal((await post("/backup/done")).status, 200);
  assert.equal((await post("/drain")).status, 200);
});

test("POST /backup that fails answers 500 backup_failed and leaves no marker from an earlier backup", async () => {
  const dbDir = tempDir();
  const { post, sleepStateDir } = await daemon({ sleepOverrides: { dbPath: dbDir } });
  writeFileSync(join(sleepStateDir, DB_BACKUP_MARKER_NAME), `${DB_BACKUP_NAME}\n`);
  writeFileSync(join(sleepStateDir, DB_BACKUP_NAME), "older copy");

  const r = await post("/backup");
  assert.equal(r.status, 500);
  assert.equal((await r.json()).error, "backup_failed");
  assert.equal(existsSync(join(sleepStateDir, DB_BACKUP_MARKER_NAME)), false);
});


test("POST /backup/done with no checkpoint hold answers 200 and changes nothing", async () => {
  const { post, call } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  const r = await post("/backup/done");

  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { released: false });
  assert.equal(((await (await call("/status", SECRET)).json()) as { phase: string }).phase, "active");
  assert.equal((await post("/drain")).status, 200);
});

test("POST /backup/done requires the machine secret", async () => {
  const { post } = await daemon();
  assert.equal((await post("/backup")).status, 200);

  assert.equal((await post("/backup/done", undefined, "wrong")).status, 401);
  assert.equal((await post("/drain")).status, 409);
});

test("POST /rollover starts a forced rollover and a second call joins it", async () => {
  const { post, sleeper } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });

  const first = await post("/rollover");
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { rollover: "started" });
  assert.equal(sleeper!.status().drain?.wakeAfter, true);

  const second = await post("/rollover");
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { rollover: "joined" });
});

test("POST /rollover answers 409 busy during a checkpoint hold", async () => {
  const { post } = await daemon({ sleepOverrides: { timers: { drainTimeoutMs: 60_000 } } });
  assert.equal((await post("/backup")).status, 200);

  const r = await post("/rollover");

  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { error: "busy" });
});

test("POST /rollover requires the machine secret", async () => {
  const { post, sleeper } = await daemon();

  assert.equal((await post("/rollover", undefined, "wrong")).status, 401);
  assert.equal(sleeper!.status().phase, "active");
});
