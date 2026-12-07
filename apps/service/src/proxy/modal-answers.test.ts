/**
 * The proxy against a fake Modal edge in front of a fake T3: what it does with each of Modal's
 * answers (implementation.md §9.4, §10.2, §10.3). The machine state behind the proxy is a small
 * stub that acts as MachineRuntime does. machines.test.ts tests the runtime's own side.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { connect as connectTcp } from "node:net";
import { MemorySecrets } from "../api/fake-deps.ts";
import type { Endpoint } from "@t3modal/shared";
import { MachineAsleepError, MachineStartingError } from "../machines/index.ts";
import { startFakeEdge, type FakeEdge } from "./fake-edge.ts";
import { startFakeT3, type FakeT3 } from "./fake-t3.ts";
import { startMachineProxy, type MachineProxy, type MachineProxyOptions, type T3Upstream } from "./index.ts";
import { ProxyTokens } from "./tokens.ts";

const T3_CONNECT_TOKEN = "t3-side-connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";

const MIB = 1024 * 1024;

const UPSTREAM_UNAVAILABLE = {
  error: "upstream_unavailable",
  message: "Modal refused the connection to box. Try again in a moment.",
};

type Power = "running" | "starting" | "stopped";

type Harness = {
  t3: FakeT3;
  /** The edge for the sandbox the machine runs in now. */
  edge: FakeEdge;
  proxy: MachineProxy;
  base: string;
  logs: string[];
  token: string;
  /** Calls to refresh() and check() the proxy made. */
  refreshes: number;
  checks: number;
  /** When set, check() waits for it. */
  checkGate: Promise<void> | null;
  /** When set, check() throws it. */
  checkError: Error | null;
  /** When set, refresh() throws it. */
  refreshError: Error | null;
  /** The endpoint the runtime holds, or null once a check found the machine not running. */
  known: Endpoint | null;
  /** The controller's view of the machine. */
  power: Power;
  /** Sleeps and wakes the machine elsewhere, so it runs behind a new edge the proxy doesn't know yet. */
  wakeElsewhere(): FakeEdge;
  /** Ends the sandbox, as a sleep does. The runtime still holds its URLs until a check. */
  sleep(power?: Exclude<Power, "running">): void;
  get(path: string, init?: RequestInit): Promise<Response>;
};

const running: Array<() => void> = [];

afterEach(() => {
  while (running.length > 0) running.pop()!();
});

async function setup(opts: Partial<Omit<MachineProxyOptions, "machine" | "machines" | "tokens" | "log">> = {}): Promise<Harness> {
  const t3 = startFakeT3({ connectToken: T3_CONNECT_TOKEN, upstreamToken: UPSTREAM_TOKEN });
  const firstEdge = startFakeEdge({ t3, t3ConnectToken: T3_CONNECT_TOKEN });
  const edges = new Map<string, FakeEdge>([[firstEdge.url, firstEdge]]);
  running.push(() => t3.stop(), () => firstEdge.stop());
  const tokens = new ProxyTokens({ secrets: new MemorySecrets() });
  const logs: string[] = [];
  /** Where the machine really runs now, as the controller knows it. */
  let actual: Endpoint | null = { url: firstEdge.url, token: firstEdge.issueToken() };

  const upstreamFor = (endpoint: Endpoint): T3Upstream => {
    const upstream: T3Upstream = {
      endpoint,
      upstreamToken: UPSTREAM_TOKEN,
      async refresh() {
        h.refreshes += 1;
        if (h.refreshError !== null) throw h.refreshError;
        // As the controller's 409 not_running does, a refresh for a machine that isn't running forgets its URLs.
        if (h.power !== "running") {
          h.known = null;
          throw new MachineAsleepError("box");
        }
        // As the runtime does, a refresh for a token already replaced answers the current one.
        if (h.known !== null && h.known.url === endpoint.url && h.known.token === endpoint.token) {
          h.known = { url: endpoint.url, token: edges.get(endpoint.url)!.issueToken() };
          if (actual?.url === endpoint.url) actual = h.known;
        }
        if (h.known === null) throw new MachineAsleepError("box");
        return upstreamFor(h.known);
      },
      async check() {
        h.checks += 1;
        await h.checkGate;
        if (h.checkError !== null) throw h.checkError;
        if (h.power !== "running" || actual === null) {
          h.known = null;
          return { state: h.power === "starting" ? "starting" : "asleep" };
        }
        h.known = actual;
        return actual.url === endpoint.url ? { state: "same" } : { state: "moved", upstream: upstreamFor(actual) };
      },
    };
    return upstream;
  };

  const proxy = startMachineProxy({
    machine: { id: "m_1", name: "box", port: 0 },
    machines: {
      async t3Upstream() {
        if (h.known === null) {
          throw h.power === "starting" ? new MachineStartingError("box") : new MachineAsleepError("box");
        }
        return upstreamFor(h.known);
      },
    },
    tokens,
    log: (line) => logs.push(line),
    noAnswerRetryMs: 10,
    ...opts,
  });
  running.push(() => proxy.stop());
  const base = `http://127.0.0.1:${proxy.port}`;
  const pairing = await fetch(`${base}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: tokens.newPairingCode("m_1").code,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  const token = ((await pairing.json()) as { access_token: string }).access_token;

  const h: Harness = {
    t3,
    edge: firstEdge,
    proxy,
    base,
    logs,
    token,
    refreshes: 0,
    checks: 0,
    checkGate: null,
    checkError: null,
    refreshError: null,
    known: actual,
    power: "running",
    wakeElsewhere() {
      h.edge.end();
      h.edge.dropSockets();
      const next = startFakeEdge({ t3, t3ConnectToken: T3_CONNECT_TOKEN });
      running.push(() => next.stop());
      edges.set(next.url, next);
      actual = { url: next.url, token: next.issueToken() };
      h.edge = next;
      return next;
    },
    sleep(power = "stopped") {
      h.edge.end();
      h.edge.dropSockets();
      actual = null;
      h.power = power;
    },
    get(path, init = {}) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(`${base}${path}`, { ...init, headers });
    },
  };
  return h;
}

/** Requests that reached T3 itself on this path. */
function reachedT3(h: Harness, path: string): number {
  return h.t3.requests.filter((r) => r.path === path).length;
}

describe("the proxy and Modal's 401", () => {
  test("a request whose connect token Modal refuses gets new tokens and is retried once, and the retry reaches T3", async () => {
    const h = await setup();
    h.edge.expire(h.known!.token);

    const res = await h.get("/api/projects?x=1");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ echo: { method: "GET", path: "/api/projects" } });
    expect(h.refreshes).toBe(1);
    expect(reachedT3(h, "/api/projects")).toBe(1);
  });

  test("a Modal 401 for a machine the controller finds stopped answers 503 machine_asleep", async () => {
    const h = await setup();
    h.edge.script("modal401");
    h.power = "stopped";

    const res = await h.get("/api/projects");

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("machine_asleep");
    expect(h.known).toBeNull();
  });

  test("a second Modal 401 after the retry answers 502 upstream_unavailable", async () => {
    const h = await setup();
    h.edge.script("modal401", "modal401");

    const res = await h.get("/api/projects");

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(UPSTREAM_UNAVAILABLE);
    expect(h.refreshes).toBe(1);
    expect(h.edge.seen).toEqual(["/api/projects", "/api/projects"]);
    expect(reachedT3(h, "/api/projects")).toBe(0);
  });

  test("3 requests refused together each call the stub's refresh once and retry once, and all 3 reach T3", async () => {
    // This counts the proxy's calls to the stub. machines.test.ts shows the runtime shares them as 1 controller call.
    const h = await setup();
    h.edge.expire(h.known!.token);

    const answers = await Promise.all([h.get("/api/a"), h.get("/api/b"), h.get("/api/c")]);

    expect(answers.map((res) => res.status)).toEqual([200, 200, 200]);
    expect(h.refreshes).toBe(3);
    expect([...h.edge.seen].sort()).toEqual(["/api/a", "/api/a", "/api/b", "/api/b", "/api/c", "/api/c"]);
    expect(h.t3.requests.map((r) => r.path).sort()).toEqual(["/api/a", "/api/b", "/api/c"]);
  });

  test("a POST body of exactly 1 MiB is retried whole after a Modal 401", async () => {
    const h = await setup();
    h.edge.script("modal401");
    const body = "b".repeat(MIB);

    const res = await h.get("/api/upload", { method: "POST", body });

    expect(res.status).toBe(200);
    const seen = h.t3.requests.filter((r) => r.path === "/api/upload");
    expect(seen.map((r) => r.body.length)).toEqual([MIB]);
    expect(seen[0]!.body).toBe(body);
  });

  test("a body 1 byte over 1 MiB streams to T3, gets no retry, and answers 502 after a Modal 401", async () => {
    const h = await setup();
    h.edge.script("modal401");

    const res = await h.get("/api/upload", { method: "POST", body: "b".repeat(MIB + 1) });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(UPSTREAM_UNAVAILABLE);
    expect(h.edge.seen).toEqual(["/api/upload"]);
    expect(reachedT3(h, "/api/upload")).toBe(0);
  });

  test("a body that declares over 1 MiB streams to T3 at once, before 1 MiB of it arrives", async () => {
    const h = await setup();
    const socket = connectTcp(h.proxy.port, "127.0.0.1");
    running.push(() => socket.destroy());
    let answer = "";
    socket.on("data", (chunk) => {
      answer += chunk.toString("latin1");
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));

    // Only the first 11 bytes of the declared 2 MiB are ever sent.
    socket.write(
      `POST /fake/first-chunk HTTP/1.1\r\nHost: 127.0.0.1:${h.proxy.port}\r\nAuthorization: Bearer ${h.token}\r\n` +
        `Content-Length: ${2 * MIB}\r\n\r\nfirst-chunk`,
    );

    const deadline = Date.now() + 2_000;
    while (!answer.includes("first-chunk") && Date.now() < deadline) await Bun.sleep(10);
    expect(answer).toStartWith("HTTP/1.1 200");
    expect(answer).toContain('{"first":"first-chunk"}');
  });

  test("a streamed body over 1 MiB that takes longer than the answer deadline to send still reaches T3", async () => {
    const h = await setup({ answerTimeoutMs: 100 });
    h.edge.script("slowRead");

    const res = await h.get("/api/upload", { method: "POST", body: "b".repeat(MIB + 1) });

    expect(res.status).toBe(200);
    expect(h.t3.requests.filter((r) => r.path === "/api/upload").map((r) => r.body.length)).toEqual([MIB + 1]);
    expect(h.checks).toBe(0);
  });

  test("a body of 1 MiB or less keeps the answer deadline, so a slow edge counts as no answer", async () => {
    const h = await setup({ answerTimeoutMs: 100 });
    h.edge.script("slowRead");

    const res = await h.get("/api/upload", { method: "POST", body: "b".repeat(MIB) });

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("upstream_unreachable");
    expect(h.checks).toBe(1);
  });

  test("a chunked body that ends within 1 MiB is retried whole after a Modal 401", async () => {
    const h = await setup();
    h.edge.script("modal401");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("part-one,"));
        controller.enqueue(new TextEncoder().encode("part-two"));
        controller.close();
      },
    });

    const res = await h.get("/api/upload", { method: "POST", body, duplex: "half" } as RequestInit);

    expect(res.status).toBe(200);
    expect(h.t3.requests.filter((r) => r.path === "/api/upload").map((r) => r.body)).toEqual(["part-one,part-two"]);
  });
});

describe("the proxy and no answer", () => {
  test("a GET whose headers don't arrive in time counts as no answer, and is retried after the retry delay", async () => {
    const h = await setup({ answerTimeoutMs: 50, noAnswerRetryMs: 150 });
    h.edge.script("stall");
    const started = Date.now();

    const res = await h.get("/api/projects");

    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(h.edge.seen).toEqual(["/api/projects", "/api/projects"]);
    expect(reachedT3(h, "/api/projects")).toBe(1);
    expect(h.checks).toBe(0);
  });

  test("a HEAD that gets no answer is retried too", async () => {
    const h = await setup({ answerTimeoutMs: 50 });
    h.edge.script("stall");

    const res = await h.get("/api/projects", { method: "HEAD" });

    expect(res.status).toBe(200);
    expect(h.edge.seen).toEqual(["/api/projects", "/api/projects"]);
  });

  test("an answer whose headers arrive in time keeps streaming its body past the deadline", async () => {
    const h = await setup({ answerTimeoutMs: 100 });

    const res = await h.get("/fake/slow-body?ms=300");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("first,last");
    expect(h.edge.seen).toEqual(["/fake/slow-body"]);
  });

  test("a POST that gets no answer isn't retried, and at the same URLs answers 502 upstream_unreachable", async () => {
    const h = await setup({ answerTimeoutMs: 50 });
    h.edge.script("stall");

    const res = await h.get("/api/send", { method: "POST", body: "hello" });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "upstream_unreachable", message: "box didn't answer. Try again in a moment." });
    expect(h.edge.seen).toEqual(["/api/send"]);
    expect(h.checks).toBe(1);
  });

  test("a POST that gets no answer is sent again at the new URLs when the controller reports them", async () => {
    const h = await setup({ answerTimeoutMs: 50 });
    const old = h.edge;
    const next = h.wakeElsewhere();
    old.script("stall");

    const res = await h.get("/api/send", { method: "POST", body: "hello" });

    expect(res.status).toBe(200);
    expect(old.seen).toEqual(["/api/send"]);
    expect(next.seen).toEqual(["/api/send"]);
    expect(h.t3.requests.filter((r) => r.path === "/api/send").map((r) => r.body)).toEqual(["hello"]);
  });

  test("a request runs at most 1 check after no answer, so no answer at the new URLs answers 502", async () => {
    const h = await setup({ answerTimeoutMs: 50 });
    const old = h.edge;
    const next = h.wakeElsewhere();
    old.script("stall", "stall");
    next.script("stall");

    const res = await h.get("/api/projects");

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("upstream_unreachable");
    expect(next.seen).toEqual(["/api/projects"]);
    expect(h.checks).toBe(1);
  });

  test("a GET that gets no answer twice runs the check, and a machine found asleep answers 503 machine_asleep", async () => {
    const h = await setup({ answerTimeoutMs: 50 });
    h.sleep();
    h.edge.script("stall", "stall");

    const res = await h.get("/api/projects");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "machine_asleep", message: 'box is asleep. Run "t3modal wake box", then try again.' });
    expect(h.edge.seen).toEqual(["/api/projects", "/api/projects"]);
    expect(h.checks).toBe(1);
  });
});

describe("the proxy and Modal's 404", () => {
  test("a Modal 404 with the machine running at the same URLs passes back unchanged", async () => {
    const h = await setup();
    h.edge.script("modal404");

    const res = await h.get("/api/projects");

    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Sandbox not found");
    expect(h.checks).toBe(1);
  });

  test("a Modal 404 after a wake elsewhere is sent again at the new URLs, and T3's answer comes back", async () => {
    const h = await setup();
    const next = h.wakeElsewhere();

    const res = await h.get("/api/send", { method: "POST", body: "hi" });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ echo: { method: "POST", path: "/api/send", body: "hi" } });
    expect(next.seen).toEqual(["/api/send"]);
    expect(h.logs.some((line) => line.includes("box moved to a new sandbox"))).toBe(true);
  });

  test("a Modal 404 for a starting machine answers 503 machine_starting", async () => {
    const h = await setup();
    h.sleep("starting");

    const res = await h.get("/api/projects");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "machine_starting", message: "box is waking. Try again in a moment." });
  });

  test("a Modal 404 for a stopped machine answers 503 machine_asleep, and the next request answers it without reaching the edge", async () => {
    const h = await setup();
    h.sleep();

    const first = await h.get("/api/projects");
    const second = await h.get("/api/projects");

    for (const res of [first, second]) {
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("machine_asleep");
    }
    expect(h.edge.seen).toEqual(["/api/projects"]);
    expect(h.checks).toBe(1);
  });

  test.each([["Sandbox not found"], ["null"], ['"gone"'], ["42"], [""]])(
    "a 404 with the body %p isn't T3's JSON, so it runs the check",
    async (body) => {
      const h = await setup();
      const query = new URLSearchParams({ status: "404", body });

      const res = await h.get(`/fake/reply?${query}`);

      expect(res.status).toBe(404);
      expect(h.checks).toBe(1);
    },
  );

  test("T3's own JSON 404 passes through without a check", async () => {
    const h = await setup();
    const query = new URLSearchParams({ status: "404", body: '{"error":"not_found"}' });

    const res = await h.get(`/fake/reply?${query}`);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(h.checks).toBe(0);
  });

  test.each([["application/json"], ["application/json; charset=utf-8"], ["Application/JSON"], ["application/json ;charset=utf-8"]])(
    "a HEAD 404 with the Content-Type %s is T3's own, since a HEAD answer has no body to read",
    async (type) => {
      const h = await setup();
      const query = new URLSearchParams({ status: "404", body: '{"error":"not_found"}', type });

      const res = await h.get(`/fake/reply?${query}`, { method: "HEAD" });

      expect(res.status).toBe(404);
      expect(h.checks).toBe(0);
    },
  );

  test("Modal's plain-text 404 to a HEAD still runs the check", async () => {
    const h = await setup();
    h.edge.script("modal404");

    const res = await h.get("/api/projects", { method: "HEAD" });

    expect(res.status).toBe(404);
    expect(h.checks).toBe(1);
  });

  test("a check that fails answers 502 upstream_unavailable and logs only the error's name", async () => {
    const h = await setup();
    h.edge.script("modal404");
    h.checkError = new TypeError(`controller down ${h.known!.token}`);

    const res = await h.get("/api/projects");

    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: "upstream_unavailable",
      message: "t3modal couldn't check on box. Try again in a moment.",
    });
    const logs = h.logs.join("\n");
    expect(logs).toContain("TypeError");
    expect(logs).not.toContain("controller down");
  });

  test("a request runs at most 1 check, so a Modal 404 at the new URLs passes back unchanged", async () => {
    const h = await setup();
    const next = h.wakeElsewhere();
    next.script("modal404");

    const res = await h.get("/api/projects");

    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Sandbox not found");
    expect(h.checks).toBe(1);
  });

  test("a body over 1 MiB can't be sent again, so a Modal 404 after a wake elsewhere answers 502", async () => {
    const h = await setup();
    const next = h.wakeElsewhere();

    const res = await h.get("/api/upload", { method: "POST", body: "b".repeat(MIB + 1) });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: "upstream_unreachable",
      message: "box moved to a new sandbox. Try again in a moment.",
    });
    expect(next.seen).toEqual([]);
  });

  test("a body over 1 MiB that gets no answer isn't sent again at new URLs", async () => {
    const h = await setup();
    const old = h.edge;
    const next = h.wakeElsewhere();
    // A streamed body has no answer deadline, so its no answer here is a refused connection.
    old.stop();

    const res = await h.get("/api/upload", { method: "POST", body: "b".repeat(MIB + 1) });

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("upstream_unreachable");
    expect(next.seen).toEqual([]);
  });
});

describe("the proxy keeps Modal's URLs and tokens to itself", () => {
  test("no answer or log line after a 401, a 404 or no answer holds a connect URL or token", async () => {
    const h = await setup({ answerTimeoutMs: 50 });
    const texts: string[] = [];
    h.edge.script("modal401", "modal401");
    texts.push(await (await h.get("/api/a")).text());
    h.edge.script("stall", "stall");
    texts.push(await (await h.get("/api/b")).text());
    const firstUrl = h.edge.url;
    const firstToken = h.known!.token;
    h.wakeElsewhere();
    texts.push(await (await h.get("/api/c")).text());
    h.sleep();
    texts.push(await (await h.get("/api/d")).text());

    // The fake T3 echoes the token the edge itself uses toward it, which the proxy never holds.
    const all = [...texts, ...h.logs].join("\n");
    for (const secret of [firstUrl, h.edge.url, firstToken, h.known?.token ?? "none", UPSTREAM_TOKEN, "127.0.0.1"]) {
      expect(all).not.toContain(secret);
    }
    expect(h.logs.length).toBeGreaterThan(3);
  });
});

type ClientSocket = {
  /** Resolves true when the socket opens, or false when it closes first. */
  opened: Promise<boolean>;
  closed: Promise<{ code: number; reason: string }>;
  ws: WebSocket;
};

/** Gets a proxy ticket and opens T3 Code's RPC socket with it, as T3 Code does. */
async function openSocket(h: Harness): Promise<ClientSocket> {
  const res = await h.get("/api/auth/websocket-ticket/rpc", { method: "POST" });
  expect(res.status).toBe(200);
  const { ticket } = (await res.json()) as { ticket: string };
  const url = new URL(`ws://127.0.0.1:${h.proxy.port}/ws`);
  url.search = new URLSearchParams({ orchestrationProtocol: "2", wsTicket: ticket }).toString();
  const ws = new WebSocket(url.toString(), { headers: { Origin: "t3code://app" } } as unknown as string[]);
  running.push(() => ws.close());
  let wasOpen = false;
  const opened = new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => {
      wasOpen = true;
      resolve(true);
    });
    ws.addEventListener("close", () => resolve(wasOpen));
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
  });
  return { opened, closed, ws };
}

/** Sends a frame from T3 Code and waits until T3 has it, which shows the upstream socket is open. */
async function roundTrip(h: Harness, client: ClientSocket, frame: string): Promise<void> {
  const socket = h.t3.sockets.at(-1) ?? (await h.t3.nextSocket());
  client.ws.send(frame);
  const deadline = Date.now() + 2_000;
  while (!socket.received.includes(frame)) {
    if (Date.now() > deadline) throw new Error(`T3 never got ${frame}`);
    await Bun.sleep(5);
  }
}

describe("the proxy's sockets and Modal's answers", () => {
  test("a ticket request Modal refuses gets new tokens, and the socket opens on the retry", async () => {
    const h = await setup();
    const client = await openSocket(h);
    h.edge.expire(h.known!.token);

    expect(await client.opened).toBe(true);
    await roundTrip(h, client, "hello");
    expect(h.refreshes).toBe(1);
    expect(h.t3.sockets).toHaveLength(1);
  });

  test("a ticket request Modal refuses twice closes T3 Code's socket with 1012", async () => {
    const h = await setup();
    h.edge.script("modal401", "modal401");
    const client = await openSocket(h);

    expect((await client.closed).code).toBe(1012);
    expect(h.refreshes).toBe(1);
    expect(h.t3.sockets).toHaveLength(0);
  });

  test("an upstream socket open refused with 401 gets new tokens and a new ticket, and opens on the retry", async () => {
    const h = await setup();
    // The ticket request passes, and Modal refuses the socket's open.
    h.edge.script("pass", "modal401");
    const client = await openSocket(h);

    await roundTrip(h, client, "hello");
    expect(h.refreshes).toBe(1);
    expect(h.edge.seen).toEqual(["/api/auth/websocket-ticket/rpc", "/ws", "/api/auth/websocket-ticket/rpc", "/ws"]);
  });

  test("a ticket request that gets a Modal 404 runs the check, and the socket opens at the new URLs", async () => {
    const h = await setup();
    const old = h.edge;
    const next = h.wakeElsewhere();
    const client = await openSocket(h);

    await roundTrip(h, client, "hello");
    expect(h.checks).toBe(1);
    expect(old.seen).toEqual(["/api/auth/websocket-ticket/rpc"]);
    expect(next.seen).toEqual(["/api/auth/websocket-ticket/rpc", "/ws"]);
  });

  test("an upstream socket that gets no answer twice runs the check, and opens at the new URLs", async () => {
    const h = await setup({ socketOpenTimeoutMs: 50 });
    const old = h.edge;
    const next = h.wakeElsewhere();
    old.script("stall", "stall");
    const client = await openSocket(h);

    await roundTrip(h, client, "hello");
    expect(h.checks).toBe(1);
    expect(next.seen).toEqual(["/api/auth/websocket-ticket/rpc", "/ws"]);
  });

  test("a socket runs at most 1 check, so a Modal 404 at the new URLs closes it with 1012", async () => {
    const h = await setup();
    const next = h.wakeElsewhere();
    next.script("modal404");
    const client = await openSocket(h);

    expect((await client.closed).code).toBe(1012);
    expect(h.checks).toBe(1);
  });

  test.each([
    ["the ticket request", ["modal502"]],
    ["the socket open", ["pass", "modal502"]],
  ] as const)("a Modal 502 to %s closes with 1012, with no retry and no check", async (_label, answers) => {
    const h = await setup();
    h.edge.script(...answers);
    const client = await openSocket(h);

    expect(await client.closed).toEqual({ code: 1012, reason: "the machine's T3 isn't reachable" });
    expect(h.edge.seen).toHaveLength(answers.length);
    expect(h.checks).toBe(0);
    expect(h.refreshes).toBe(0);
  });

  test("a socket whose refresh fails closes with 1012 and logs that Modal refused it", async () => {
    const h = await setup();
    h.edge.script("modal401");
    h.refreshError = new TypeError("controller down");
    const client = await openSocket(h);

    expect((await client.closed).code).toBe(1012);
    expect(h.logs.some((line) => line.includes("couldn't open a socket to box: ModalRefusedError"))).toBe(true);
  });

  test("a socket T3 Code closed before Modal refused its ticket fetches no new tokens", async () => {
    const h = await setup();
    h.edge.script("slow401");
    const client = await openSocket(h);
    await client.opened;
    client.ws.close(1000);

    await Bun.sleep(200);
    expect(h.edge.seen).toEqual(["/api/auth/websocket-ticket/rpc"]);
    expect(h.refreshes).toBe(0);
  });

  test("a socket open that gets a Modal 404 runs the check too", async () => {
    const h = await setup();
    h.edge.script("pass", "modal404");
    const client = await openSocket(h);

    expect(await client.closed).toEqual({ code: 1012, reason: "the machine's T3 isn't reachable" });
    expect(h.checks).toBe(1);
  });

  test.each([
    ["stopped", 'Machine is asleep. Run "t3modal wake box".'],
    ["starting", "box is waking. Try again in a moment."],
  ] as const)("a Modal 404 when the check finds the machine %s closes T3 Code's socket with 1012 and says so", async (power, reason) => {
    const h = await setup();
    const client = await openSocket(h);
    h.sleep(power);

    expect(await client.closed).toEqual({ code: 1012, reason });
    expect(h.checks).toBe(1);
  });
});

describe("the proxy when an upstream socket drops", () => {
  test("it runs the check before closing T3 Code's socket with 1012, so T3 Code's reconnect meets a machine found asleep", async () => {
    const h = await setup();
    const client = await openSocket(h);
    await roundTrip(h, client, "hello");
    let release!: () => void;
    h.checkGate = new Promise((resolve) => {
      release = resolve;
    });
    let closedAt = 0;
    void client.closed.then(() => {
      closedAt = Date.now();
    });

    h.sleep();
    await Bun.sleep(50);
    expect(h.checks).toBe(1);
    expect(closedAt).toBe(0);
    const releasedAt = Date.now();
    release();

    expect(await client.closed).toEqual({ code: 1012, reason: 'Machine is asleep. Run "t3modal wake box".' });
    expect(closedAt).toBeGreaterThanOrEqual(releasedAt);
    const ticket = await h.get("/api/auth/websocket-ticket/rpc", { method: "POST" });
    expect(ticket.status).toBe(503);
    expect(((await ticket.json()) as { error: string }).error).toBe("machine_asleep");
    expect(h.checks).toBe(1);
  });

  test("a drop when the check finds the machine starting closes with the waking reason", async () => {
    const h = await setup();
    const client = await openSocket(h);
    await roundTrip(h, client, "hello");

    h.sleep("starting");

    expect(await client.closed).toEqual({ code: 1012, reason: "box is waking. Try again in a moment." });
  });

  test("a drop whose check fails still closes with 1012, and logs only the error's name", async () => {
    const h = await setup();
    const client = await openSocket(h);
    await roundTrip(h, client, "hello");
    h.checkError = new TypeError(`down ${h.known!.token}`);
    const token = h.known!.token;

    h.sleep();

    expect(await client.closed).toEqual({ code: 1012, reason: "the machine's T3 closed the socket" });
    expect(h.logs.some((line) => line.includes("TypeError"))).toBe(true);
    expect(h.logs.join("\n")).not.toContain(token);
  });

  test("a check on a drop that takes too long doesn't hold the close", async () => {
    const h = await setup({ dropCheckTimeoutMs: 100 });
    const client = await openSocket(h);
    await roundTrip(h, client, "hello");
    h.checkGate = new Promise(() => {});
    const started = Date.now();

    h.sleep();

    expect((await client.closed).code).toBe(1012);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(90);
    expect(took).toBeLessThan(1_000);
  });

  test("when T3 Code closes its own socket, the upstream close that follows runs no check", async () => {
    const h = await setup();
    const client = await openSocket(h);
    await roundTrip(h, client, "hello");
    const upstream = h.t3.sockets[0]!;

    client.ws.close(1000);
    await upstream.closed;
    await Bun.sleep(50);

    expect(h.checks).toBe(0);
  });
});
