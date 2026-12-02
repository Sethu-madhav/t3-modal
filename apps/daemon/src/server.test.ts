import assert from "node:assert/strict";
import { connect, type AddressInfo } from "node:net";
import { after, test } from "node:test";
import { createDaemon } from "./server.ts";
import { cleanUp, runningThread, tracker } from "./testkit.ts";

const SECRET = "b3fb340d8e907cf8e3f170ae47ddae81133e3fe4de72f292a82333dfb7f25289";
const T0 = 1_763_600_000_000;

const servers: { close(): void }[] = [];
after(() => servers.forEach((s) => s.close()));
after(cleanUp);

/** A response whose JSON body is an object. */
type Answer = Omit<Response, "json"> & { json(): Promise<Record<string, unknown>> };

/** A daemon on a free port, with a clock the test moves and an idle tracker on fakes. */
async function daemon() {
  const clock = { now: T0 };
  const logs: string[] = [];
  const idle = await tracker();
  const server = createDaemon({
    secret: SECRET,
    machineId: "m_1",
    sandboxId: "sb-1",
    startedAt: T0,
    clock: () => clock.now,
    log: (line) => logs.push(line),
    idle: idle.idle,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, secret?: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` } });
  const post = (path: string, body?: string, secret = SECRET) =>
    fetch(base + path, { method: "POST", body, headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" } }) as Promise<Answer>;
  return { clock, logs, call, post, idle, port: (server.address() as AddressInfo).port };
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

test("POST /activity and /keep-awake need the secret", async () => {
  const { post } = await daemon();

  assert.equal((await post("/activity", undefined, "wrong")).status, 401);
  const r = await post("/keep-awake", JSON.stringify({ minutes: 5 }), "wrong");
  assert.equal(r.status, 401);
  assert.equal((await (await post("/activity")).json()).keepAwakeSecs, 0);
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
  assert.throws(() => createDaemon({ secret: "", machineId: "m_1", sandboxId: "sb-1", startedAt: T0, clock: () => T0, log: () => {}, idle }), /secret/);
});
