import { afterEach, describe, expect, test } from "bun:test";
import { connect as connectTcp, type Socket } from "node:net";
import { MemorySecrets } from "../api/fake-deps.ts";
import { MachineAsleepError } from "../machines/index.ts";
import { startFakeT3, startStalledUpstream, type FakeT3 } from "./fake-t3.ts";
import { startMachineProxy, type MachineProxy, type T3Upstream } from "./index.ts";
import { ProxyTokens } from "./tokens.ts";

const CONNECT_TOKEN = "connect-token-abcdefgh";
const UPSTREAM_TOKEN = "upstream-token-abcdefgh";

type Harness = {
  t3: FakeT3;
  proxy: MachineProxy;
  tokens: ProxyTokens;
  secrets: MemorySecrets;
  base: string;
  logs: string[];
  /** Pairs like T3 Code and returns the proxy token. */
  pair(): Promise<string>;
  setAwake(awake: boolean): void;
  /** Makes t3Upstream throw this error. */
  failUpstream(err: Error): void;
  /** How many times the proxy asked for a new connect token. */
  refreshes(): number;
  /** How many of the next t3Upstream calls give an endpoint where nothing answers. */
  deadCalls: number;
  /** How many times the proxy asked for the machine's upstream. */
  upstreamCalls: number;
};

const running: Array<() => void> = [];

/** The form T3 Code's pairing sends, from bootstrapRemoteBearerSession in T3 v0.1.10. */
function exchangeForm(code: string, overrides: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: code,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    client_label: "T3 Code",
    client_device_type: "desktop",
    ...overrides,
  });
}

function exchange(h: Harness, form: URLSearchParams): Promise<Response> {
  return fetch(`${h.base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "t3code://app" },
    body: form,
  });
}

afterEach(() => {
  while (running.length > 0) running.pop()!();
});

function setup(
  opts: {
    clock?: () => number;
    connectToken?: string;
    upstreamToken?: string;
    refreshError?: Error;
    ticketUses?: boolean;
    ticketGate?: Promise<void>;
    /** Where t3Upstream points instead of the fake T3. */
    upstreamUrl?: string;
    noAnswerRetryMs?: number;
    socketOpenTimeoutMs?: number;
    backpressureBytes?: number;
  } = {},
): Harness {
  const t3 = startFakeT3({
    ...(opts.ticketUses === undefined ? {} : { ticketUses: opts.ticketUses }),
    ...(opts.ticketGate === undefined ? {} : { ticketGate: opts.ticketGate }),
    connectToken: CONNECT_TOKEN,
    upstreamToken: UPSTREAM_TOKEN,
    extraCookies: ["t3_session=abc; Path=/; HttpOnly"],
  });
  const secrets = new MemorySecrets();
  const tokens = new ProxyTokens({ secrets, ...(opts.clock ? { clock: opts.clock } : {}) });
  const logs: string[] = [];
  let awake = true;
  let upstreamError: Error | null = null;
  let refreshes = 0;
  const proxy = startMachineProxy({
    machine: { id: "m_1", name: "box", port: 0 },
    machines: {
      async t3Upstream(machineId) {
        expect(machineId).toBe("m_1");
        harness.upstreamCalls += 1;
        if (harness.deadCalls > 0) {
          harness.deadCalls -= 1;
          const dead: T3Upstream = {
            endpoint: { url: "http://127.0.0.1:1", token: CONNECT_TOKEN },
            upstreamToken: UPSTREAM_TOKEN,
            refresh: async () => dead,
            check: async () => ({ state: "same" }),
          };
          return dead;
        }
        if (upstreamError !== null) throw upstreamError;
        if (!awake) throw new MachineAsleepError("box");
        // The machine never moves here, and a refresh gives the same token back.
        const upstream: T3Upstream = {
          endpoint: { url: opts.upstreamUrl ?? t3.url, token: opts.connectToken ?? CONNECT_TOKEN },
          upstreamToken: opts.upstreamToken ?? UPSTREAM_TOKEN,
          async refresh() {
            refreshes += 1;
            if (opts.refreshError !== undefined) throw opts.refreshError;
            return upstream;
          },
          check: async () => ({ state: "same" }),
        };
        return upstream;
      },
    },
    tokens,
    log: (line) => logs.push(line),
    ...(opts.clock ? { clock: opts.clock } : {}),
    noAnswerRetryMs: opts.noAnswerRetryMs ?? 10,
    ...(opts.socketOpenTimeoutMs === undefined ? {} : { socketOpenTimeoutMs: opts.socketOpenTimeoutMs }),
    ...(opts.backpressureBytes === undefined ? {} : { backpressureBytes: opts.backpressureBytes }),
  });
  running.push(() => proxy.stop(), () => t3.stop());
  const harness: Harness = {
    t3,
    proxy,
    tokens,
    secrets,
    base: `http://127.0.0.1:${proxy.port}`,
    logs,
    async pair() {
      const res = await exchange(this, exchangeForm(tokens.newPairingCode("m_1").code));
      return ((await res.json()) as { access_token: string }).access_token;
    },
    setAwake(value) {
      awake = value;
    },
    failUpstream(err) {
      upstreamError = err;
    },
    refreshes: () => refreshes,
    deadCalls: 0,
    upstreamCalls: 0,
  };
  return harness;
}

describe("machine proxy over HTTP", () => {
  test.each([["t3code://app"], ["t3code-dev://app"], [null]])("accepts the origin %p", async (origin) => {
    const h = setup();
    const headers: Record<string, string> = origin === null ? {} : { Origin: origin };

    const res = await fetch(`${h.base}/.well-known/t3/environment`, { headers });

    expect(res.status).toBe(200);
  });

  test.each([["http://evil.example"], ["t3code://app.evil"], ["null"], [""]])(
    "refuses the browser origin %p with 403",
    async (origin) => {
      const h = setup();

      const res = await fetch(`${h.base}/.well-known/t3/environment`, { headers: { Origin: origin } });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden_origin" });
      expect(h.t3.requests).toHaveLength(0);
    },
  );

  test.each([["t3code://app"], ["t3code-dev://app"]])(
    "answers a preflight from %s with 204 and T3's CORS headers, without a token or the machine",
    async (origin) => {
      const h = setup();
      h.setAwake(false);

      const res = await fetch(`${h.base}/api/projects`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type",
        },
      });

      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(res.headers.get("access-control-allow-headers")).toBe(
        "authorization,b3,traceparent,content-type,dpop,x-t3-orchestration-protocol",
      );
      expect(res.headers.get("access-control-max-age")).toBe("600");
      expect(res.headers.get("vary")).toBe("Origin");
      expect(h.t3.requests).toHaveLength(0);
    },
  );

  test("refuses a preflight from another origin with 403 and no CORS headers", async () => {
    const h = setup();

    const res = await fetch(`${h.base}/api/projects`, {
      method: "OPTIONS",
      headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" },
    });

    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(h.t3.requests).toHaveLength(0);
  });

  test("every answer to T3 Code's origin carries its CORS headers once", async () => {
    const h = setup();
    const origin = "t3code://app";
    const res = await exchange(h, exchangeForm(h.tokens.newPairingCode("m_1").code));
    const token = ((await res.json()) as { access_token: string }).access_token;
    const forwarded = await fetch(`${h.base}/api/projects`, { headers: { Origin: origin, Authorization: `Bearer ${token}` } });
    h.setAwake(false);
    const asleep = await fetch(`${h.base}/api/projects`, { headers: { Origin: origin, Authorization: `Bearer ${token}` } });
    const unpaired = await fetch(`${h.base}/api/projects`, { headers: { Origin: origin } });

    for (const [answer, status] of [[res, 200], [forwarded, 200], [asleep, 503], [unpaired, 401]] as const) {
      expect(answer.status).toBe(status);
      expect(answer.headers.get("access-control-allow-origin")).toBe(origin);
      expect(answer.headers.get("vary")).toBe("Origin");
    }
  });

  test("an answer to a request without an Origin carries no CORS headers", async () => {
    const h = setup();

    const res = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("accepts the Host localhost:<port>", async () => {
    const h = setup();

    const res = await fetch(`${h.base}/.well-known/t3/environment`, {
      headers: { Host: `localhost:${h.proxy.port}` },
    });

    expect(res.status).toBe(200);
  });

  test.each([["evil.example"], ["127.0.0.1"], ["127.0.0.1:1"], ["localhost"], ["evil.localhost:PORT"]])(
    "refuses the Host %p with 403",
    async (host) => {
      const h = setup();

      const res = await fetch(`${h.base}/.well-known/t3/environment`, {
        headers: { Host: host.replace("PORT", String(h.proxy.port)) },
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden_host" });
      expect(h.t3.requests).toHaveLength(0);
    },
  );

  test("serves the descriptor with label set to the machine name, and needs no token for it", async () => {
    const h = setup();

    const res = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.label).toBe("box");
    expect(body.environmentId).toBe("env_fake");
    expect(body.serverVersion).toBe("0.1.10");
    expect(body.orchestrationProtocolVersion).toBe(2);
  });

  test("a token exchange with a valid code answers a Bearer proxy token that lasts 10 years", async () => {
    const h = setup();
    const { code } = h.tokens.newPairingCode("m_1");

    const res = await exchange(h, exchangeForm(code));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.issued_token_type).toBe("urn:ietf:params:oauth:token-type:access_token");
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(315_360_000);
    expect(typeof body.scope).toBe("string");
    expect((body.scope as string).split(" ")).toContain("orchestration:operate");
    expect(await h.tokens.verify("m_1", body.access_token as string)).toBe(true);
    expect(h.t3.requests).toHaveLength(0);
  });

  test("a token exchange with a bad, used or expired code answers T3's invalid credential error", async () => {
    let now = 1_000_000;
    const h = setup({ clock: () => now });
    const used = h.tokens.newPairingCode("m_1").code;
    expect((await exchange(h, exchangeForm(used))).status).toBe(200);
    const expired = h.tokens.newPairingCode("m_1").code;
    const otherMachine = h.tokens.newPairingCode("m_2").code;
    now += 15 * 60_000 + 1;

    for (const code of ["not-a-code", used, expired, otherMachine]) {
      const res = await exchange(h, exchangeForm(code));
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "invalid_credential" });
      expect(typeof body.traceId).toBe("string");
    }
  });

  test.each([
    ["grant_type", "authorization_code"],
    ["subject_token_type", "urn:other"],
    ["requested_token_type", "urn:other"],
    ["subject_token", "   "],
  ])("a token exchange with a wrong %s answers 400 and spends no code", async (field, value) => {
    const h = setup();
    const { code } = h.tokens.newPairingCode("m_1");

    const res = await exchange(h, exchangeForm(code, { [field]: value }));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect((await exchange(h, exchangeForm(code))).status).toBe(200);
  });

  test("a failed exchange logs one line that names the machine and holds no code", async () => {
    const h = setup();
    const code = "secret-looking-pairing-code-123";

    await exchange(h, exchangeForm(code));

    // Besides the call log's line for the request.
    const lines = h.logs.filter((line) => !line.startsWith("T3 Code called "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("box");
    for (const line of h.logs) expect(line).not.toContain(code);
  });

  test("a token exchange with a body over 64 KiB answers 400", async () => {
    const h = setup();
    const { code } = h.tokens.newPairingCode("m_1");

    const res = await exchange(h, exchangeForm(code, { client_label: "x".repeat(70 * 1024) }));

    expect(res.status).toBe(400);
    expect((await exchange(h, exchangeForm(code))).status).toBe(200);
  });

  test.each([["/api/auth/websocket-ticket/rpc"], ["/api/auth/websocket-ticket/media"], ["/api/auth/websocket-ticket"]])(
    "%s issues a proxy ticket for a valid proxy token, without asking the machine",
    async (path) => {
      const now = 1_000_000;
      const h = setup({ clock: () => now });
      const token = await h.pair();

      const res = await fetch(`${h.base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { ticket: string; expiresAt: string };
      expect(body.ticket.length).toBeGreaterThanOrEqual(32);
      expect(body.ticket).not.toBe(token);
      expect(body.expiresAt).toBe(new Date(now + 60_000).toISOString());
      expect(h.t3.requests).toHaveLength(0);
    },
  );

  test("issuing a ticket drops the tickets that expired, and keeps one at its last moment", async () => {
    let now = 1_000_000;
    const h = setup({ clock: () => now });
    const token = await h.pair();
    const issue = () =>
      fetch(`${h.base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });

    await issue();
    await issue();
    now += 30_000;
    await issue();
    expect(h.proxy.openTickets).toBe(3);

    now += 30_000;
    await issue();
    expect(h.proxy.openTickets).toBe(4);

    now += 1;
    await issue();
    expect(h.proxy.openTickets).toBe(3);
  });

  test.each([["bearer"], ["BEARER"], ["BeArEr"]])("accepts the scheme written as %s", async (scheme) => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { Authorization: `${scheme} ${token}` },
    });

    expect(res.status).toBe(200);
  });

  test.each([
    ["no Authorization", undefined, "missing_credential"],
    ["a token that was never issued", "Bearer not-a-token", "invalid_credential"],
    ["a non-Bearer scheme", "Basic abc", "missing_credential"],
    ["text before Bearer", "Token Bearer abc", "missing_credential"],
  ])("a ticket request with %s answers T3's 401 and issues nothing", async (_label, authorization, reason) => {
    const h = setup();
    const headers: Record<string, string> = authorization === undefined ? {} : { Authorization: authorization };

    const res = await fetch(`${h.base}/api/auth/websocket-ticket/rpc`, { method: "POST", headers });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason });
    expect(h.t3.requests).toHaveLength(0);
  });

  test("a forwarded request reaches T3 with the upstream bearer and the connect token, never T3 Code's token", async () => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}`, Origin: "t3code://app" } });

    expect(res.status).toBe(200);
    expect(h.t3.requests).toHaveLength(1);
    const seen = h.t3.requests[0]!;
    expect(seen.path).toBe("/api/projects");
    expect(seen.headers.get("authorization")).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    expect(seen.query.get("_modal_connect_token")).toBe(CONNECT_TOKEN);
    for (const [, value] of seen.headers) expect(value).not.toContain(token);
    expect(seen.query.toString()).not.toContain(token);
  });

  test("a forwarded request keeps T3 Code's method, query parameters, body and content type", async () => {
    const h = setup();
    const token = await h.pair();
    const body = JSON.stringify({ title: "two words", emoji: "\u{1F600}" });

    const res = await fetch(`${h.base}/api/threads?limit=5&q=two%20words&tag=a&tag=b&_modal_connect_token=forged`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Trace": "t-1" },
      body,
    });

    expect(res.status).toBe(200);
    const seen = h.t3.requests[0]!;
    expect(seen.method).toBe("PUT");
    expect(seen.query.get("limit")).toBe("5");
    expect(seen.query.get("q")).toBe("two words");
    expect(seen.query.getAll("tag")).toEqual(["a", "b"]);
    expect(seen.query.getAll("_modal_connect_token")).toEqual([CONNECT_TOKEN]);
    expect(seen.body).toBe(body);
    expect(seen.headers.get("content-type")).toBe("application/json");
    expect(seen.headers.get("x-trace")).toBe("t-1");
    expect(await res.json()).toMatchObject({ echo: { method: "PUT", path: "/api/threads", body } });
  });

  test("T3 Code's cookies and Origin stay with the proxy", async () => {
    const h = setup();
    const token = await h.pair();

    await fetch(`${h.base}/api/projects`, {
      headers: { Authorization: `Bearer ${token}`, Cookie: "t3_session=local", Origin: "t3code://app" },
    });

    const seen = h.t3.requests[0]!;
    expect(seen.headers.get("cookie")).toBeNull();
    expect(seen.headers.get("origin")).toBeNull();
  });

  test.each([["/api/projects"], ["/.well-known/t3/environment"]])(
    "Modal's _modal_connect_token Set-Cookie never reaches T3 Code from %s, and T3's own cookies do",
    async (path) => {
      const h = setup();
      const token = await h.pair();

      const res = await fetch(`${h.base}${path}`, { headers: { Authorization: `Bearer ${token}` } });

      expect(res.status).toBe(200);
      const cookies = res.headers.getSetCookie();
      expect(cookies.some((cookie) => cookie.includes("_modal_connect_token"))).toBe(false);
      expect(cookies.join("\n")).not.toContain(CONNECT_TOKEN);
      if (path === "/api/projects") expect(cookies).toEqual(["t3_session=abc; Path=/; HttpOnly"]);
    },
  );

  test("/api/auth/session is forwarded to T3", async () => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/auth/session`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ authenticated: true, sessionMethod: "bearer-access-token" });
    expect(h.t3.requests.map((r) => r.path)).toEqual(["/api/auth/session"]);
  });

  test.each([["bearer"], ["BEARER"], ["BeArEr"]])("accepts the scheme written as %s", async (scheme) => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { Authorization: `${scheme} ${token}` },
    });

    expect(res.status).toBe(200);
  });

  test.each([
    ["no Authorization", undefined, "missing_credential"],
    ["a token that was never issued", "Bearer not-a-token", "invalid_credential"],
    ["the upstream token itself", `Bearer ${UPSTREAM_TOKEN}`, "invalid_credential"],
  ])("a forwarded route with %s gets T3's 401 and never reaches T3", async (_label, authorization, reason) => {
    const h = setup();
    const headers: Record<string, string> = authorization === undefined ? {} : { Authorization: authorization };

    for (const path of ["/api/projects", "/api/auth/session", "/attachments/a.png"]) {
      const res = await fetch(`${h.base}${path}`, { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ _tag: "EnvironmentAuthInvalidError", reason });
    }
    expect(h.t3.requests).toHaveLength(0);
  });

  test("a revoked proxy token stops working", async () => {
    const h = setup();
    const token = await h.pair();
    await h.tokens.revoke("m_1");

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(401);
  });

  test("a machine that gives no answer gets 502 with a message that holds no URL or token", async () => {
    const h = setup();
    const token = await h.pair();
    h.t3.stop();

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: "upstream_unreachable" });
    expect(text).toContain("box");
    for (const secret of [CONNECT_TOKEN, UPSTREAM_TOKEN, "127.0.0.1"]) expect(text).not.toContain(secret);
    expect(h.logs.join("\n")).not.toContain(CONNECT_TOKEN);
  });

  test.each([
    ["the descriptor", "GET", "/.well-known/t3/environment"],
    ["a forwarded route", "GET", "/api/projects"],
    ["the rpc ticket route", "POST", "/api/auth/websocket-ticket/rpc"],
    ["the bare ticket route", "POST", "/api/auth/websocket-ticket"],
  ])("a sleeping machine answers %s with 503 machine_asleep naming t3modal wake, and wakes nothing", async (_label, method, path) => {
    const h = setup();
    const token = await h.pair();
    h.setAwake(false);

    const res = await fetch(`${h.base}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "machine_asleep",
      message: 'box is asleep. Run "t3modal wake box", then try again.',
    });
    expect(h.t3.requests).toHaveLength(0);
  });

  test("an unpaired request to a sleeping machine still gets 401", async () => {
    const h = setup();
    h.setAwake(false);

    const res = await fetch(`${h.base}/api/projects`);

    expect(res.status).toBe(401);
  });

  test("a corrupt token entry answers 500 with a fixed message naming pair --revoke, and the proxy keeps serving", async () => {
    const h = setup();
    const raw = '["entry-contents-that-must-not-leak"]';
    await h.secrets.set("machine:m_1:proxy-tokens", raw);

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: "Bearer anything" } });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: "proxy_tokens_corrupt",
      message: 'The saved pairings for box are corrupt. Run "t3modal pair box --revoke", then pair again.',
    });
    expect(text).not.toContain("entry-contents");
    expect(h.logs.join("\n")).not.toContain("entry-contents");
    expect(h.t3.requests).toHaveLength(0);
    const descriptor = await fetch(`${h.base}/.well-known/t3/environment`);
    expect(descriptor.status).toBe(200);
  });

  test("an unexpected failure answers 500 with a fixed message and holds no detail", async () => {
    const h = setup();
    const token = await h.pair();
    h.failUpstream(new Error(`boom ${CONNECT_TOKEN}`));

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "internal_error", message: "The t3modal proxy for box failed. See the service log." });
    expect(h.logs.join("\n")).not.toContain(CONNECT_TOKEN);
    expect(h.logs.some((line) => line.includes("box") && line.includes("Error"))).toBe(true);
  });

  const UPSTREAM_UNAVAILABLE = {
    error: "upstream_unavailable",
    message: "Modal refused the connection to box. Try again in a moment.",
  };

  test("a request Modal refuses answers 502 and fetches a new connect token", async () => {
    const h = setup({ connectToken: "stale-connect-token" });
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(UPSTREAM_UNAVAILABLE);
    expect(h.refreshes()).toBe(1);
    expect(h.logs.join("\n")).not.toContain("stale-connect-token");
    expect(h.logs.some((line) => line.includes("Modal refused") && line.includes("box"))).toBe(true);
  });

  test("a descriptor that Modal refuses answers 502 too", async () => {
    const h = setup({ connectToken: "stale-connect-token" });

    const res = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(UPSTREAM_UNAVAILABLE);
    expect(h.refreshes()).toBe(1);
  });

  test("a refresh that fails still answers 502 and logs only the error's name", async () => {
    const h = setup({ connectToken: "stale-connect-token", refreshError: new TypeError(`no ${CONNECT_TOKEN}`) });
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual(UPSTREAM_UNAVAILABLE);
    expect(h.logs.join("\n")).not.toContain(CONNECT_TOKEN);
    expect(h.logs.some((line) => line.includes("box") && line.includes("TypeError"))).toBe(true);
  });

  test.each([["Unauthorized"], ['{"error":"unauthorized"}'], ['{"_tag":"OtherError"}'], ["not json {"]])(
    "a 401 with the body %s is Modal's, so it answers 502",
    async (body) => {
      const h = setup();
      const token = await h.pair();
      const query = new URLSearchParams({ status: "401", body });

      const res = await fetch(`${h.base}/fake/reply?${query}`, { headers: { Authorization: `Bearer ${token}` } });

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual(UPSTREAM_UNAVAILABLE);
      expect(h.refreshes()).toBe(1);
    },
  );

  test("T3's own 401 reaches T3 Code unchanged, with no refresh", async () => {
    const h = setup({ upstreamToken: "wrong-upstream-token" });
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ _tag: "EnvironmentAuthInvalidError", code: "auth_invalid" });
    expect(h.refreshes()).toBe(0);
  });

  test.each([
    ["GET", "/api/auth/websocket-ticket/rpc"],
    ["POST", "/api/auth/websocket-ticket/rpc/extra"],
    ["POST", "/api/auth/websocket-ticket/other"],
  ])("%s %s is forwarded, not answered with a proxy ticket", async (method, path) => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });

    expect(h.t3.requests.map((r) => r.path)).toEqual([path]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ echo: { method, path } });
  });

  test("a request body over 1 MiB streams to T3 before T3 Code finishes sending it", async () => {
    const h = setup();
    const token = await h.pair();
    let sentAll = false;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Over 1 MiB, so the proxy can't keep it for a retry and must stream it.
        controller.enqueue(new TextEncoder().encode("first-chunk".padEnd(1024 * 1024 + 1, "x")));
        // The rest comes only after the answer, or after 2 s so a buffering proxy fails instead of hanging.
        await Promise.race([finished, Bun.sleep(2_000)]);
        controller.enqueue(new TextEncoder().encode("rest"));
        sentAll = true;
        controller.close();
      },
    });

    const res = await fetch(`${h.base}/fake/first-chunk`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body,
      duplex: "half",
    } as RequestInit);
    const sentAllBeforeAnswer = sentAll;
    finish();

    expect(res.status).toBe(200);
    expect(((await res.json()) as { first: string }).first).toStartWith("first-chunk");
    expect(sentAllBeforeAnswer).toBe(false);
  });

  test("an answer T3 compressed reaches T3 Code readable", async () => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/big?fake_gzip=1`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.json()).toMatchObject({ echo: { path: "/api/big" } });
  });

  test.each([
    ["an absolute URL on the machine's host", "UPSTREAM/next?_modal_connect_token=CT&a=1", "/next?a=1"],
    ["a relative URL", "/rel?_modal_connect_token=CT", "/rel"],
    ["a URL with a fragment", "/frag?_modal_connect_token=CT#top", "/frag#top"],
    ["a URL on another host", "https://example.com/x?b=2&_modal_connect_token=CT", "https://example.com/x?b=2"],
    ["a URL without the token", "https://example.com/y?c=3", "https://example.com/y?c=3"],
    ["a URL without the token that URL parsing would change", "HTTPS://Example.com", "HTTPS://Example.com"],
  ])("a redirect to %s reaches T3 Code without the connect token", async (_label, target, expected) => {
    const h = setup();
    const token = await h.pair();
    const to = target.replace("UPSTREAM", h.t3.url).replace("CT", CONNECT_TOKEN);
    const query = new URLSearchParams({ to, cl: to });

    const res = await fetch(`${h.base}/fake/redirect?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(expected);
    expect(res.headers.get("content-location")).toBe(expected);
  });
});

/** The query T3 Code v0.1.10 puts on its RPC socket, besides the ticket. */
const T3_SOCKET_PARAMS = { connectionMethod: "direct", orchestrationProtocol: "2", frameParts: "1" };

type ClientSocket = {
  ws: WebSocket;
  /** Resolves true when the socket opens, or false when it closes first. */
  opened: Promise<boolean>;
  received: Array<string | ArrayBuffer>;
  closed: Promise<{ code: number; reason: string }>;
};

/** A ticket from the proxy, as T3 Code asks for one. */
async function proxyTicket(h: Harness, token: string, path = "/api/auth/websocket-ticket/rpc"): Promise<string> {
  const res = await fetch(`${h.base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { ticket: string }).ticket;
}

function openClient(h: Harness, path: string, params: Record<string, string>): ClientSocket {
  const url = new URL(`ws://127.0.0.1:${h.proxy.port}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const ws = new WebSocket(url.toString(), { headers: { Origin: "t3code://app" } } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const received: Array<string | ArrayBuffer> = [];
  ws.onmessage = (event) => received.push(event.data as string | ArrayBuffer);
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
  running.push(() => ws.close());
  return { ws, opened, received, closed };
}

/** Waits until check passes, for at most 2 s. */
async function eventually(check: () => void): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await Bun.sleep(5);
    }
  }
}

describe("machine proxy over WebSocket", () => {
  test("a socket opens with a fresh proxy ticket, and the same ticket never opens a second one", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());

    const first = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    expect(await first.opened).toBe(true);

    const second = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    expect(await second.opened).toBe(false);
  });

  test.each([
    ["no ticket", null],
    ["a ticket the proxy never issued", "not-a-ticket"],
  ])("a socket with %s never opens", async (_label, ticket) => {
    const h = setup();
    const params: Record<string, string> = ticket === null ? { ...T3_SOCKET_PARAMS } : { ...T3_SOCKET_PARAMS, wsTicket: ticket };

    expect(await openClient(h, "/ws", params).opened).toBe(false);
    expect(h.t3.requests).toHaveLength(0);
  });

  test("a ticket one ms past its 60 s never opens a socket, and one at exactly 60 s does", async () => {
    let now = 1_000_000;
    const h = setup({ clock: () => now });
    const token = await h.pair();
    const late = await proxyTicket(h, token);
    const onTime = await proxyTicket(h, token);

    now += 60_000;
    expect(await openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: onTime }).opened).toBe(true);
    now += 1;
    expect(await openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: late }).opened).toBe(false);
  });

  test("an rpc ticket opens only /ws, a media ticket only other paths, and a bare-path ticket either", async () => {
    const h = setup();
    const token = await h.pair();
    const rpc = "/api/auth/websocket-ticket/rpc";
    const media = "/api/auth/websocket-ticket/media";
    const bare = "/api/auth/websocket-ticket";

    expect(await openClient(h, "/ws", { wsTicket: await proxyTicket(h, token, media) }).opened).toBe(false);
    expect(await openClient(h, "/speech", { wsTicket: await proxyTicket(h, token, rpc) }).opened).toBe(false);
    expect(await openClient(h, "/ws", { wsTicket: await proxyTicket(h, token, rpc) }).opened).toBe(true);
    expect(await openClient(h, "/speech", { wsTicket: await proxyTicket(h, token, media) }).opened).toBe(true);
    expect(await openClient(h, "/ws", { wsTicket: await proxyTicket(h, token, bare) }).opened).toBe(true);
    expect(await openClient(h, "/speech", { wsTicket: await proxyTicket(h, token, bare) }).opened).toBe(true);
  });

  test("the upstream socket gets its own ticket through the connect URL, T3 Code's parameters and no frameParts", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    const upstream = h.t3.nextSocket();

    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket, clientLabel: "T3 Code" });
    expect(await client.opened).toBe(true);
    const socket = await upstream;

    expect(socket.path).toBe("/ws");
    expect(socket.query.get("wsTicket")).toBe("upstream-ticket-1");
    expect(socket.query.getAll("_modal_connect_token")).toEqual([CONNECT_TOKEN]);
    expect(socket.query.get("connectionMethod")).toBe("direct");
    expect(socket.query.get("orchestrationProtocol")).toBe("2");
    expect(socket.query.get("clientLabel")).toBe("T3 Code");
    expect(socket.query.has("frameParts")).toBe(false);
    expect(socket.query.toString()).not.toContain(ticket);
    expect(h.t3.ticketUses).toEqual(["rpc"]);
    const ticketRequest = h.t3.requests.find((r) => r.path === "/api/auth/websocket-ticket/rpc")!;
    expect(ticketRequest.headers.get("authorization")).toBe(`Bearer ${UPSTREAM_TOKEN}`);
    expect(ticketRequest.query.get("_modal_connect_token")).toBe(CONNECT_TOKEN);
  });

  test("a media socket gets a media ticket upstream, at its own path", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair(), "/api/auth/websocket-ticket/media");
    const upstream = h.t3.nextSocket();

    expect(await openClient(h, "/speech", { wsTicket: ticket }).opened).toBe(true);

    expect((await upstream).path).toBe("/speech");
    expect(h.t3.ticketUses).toEqual(["media"]);
  });

  test("a T3 without ticket uses gets asked at the bare path", async () => {
    const h = setup({ ticketUses: false });
    const ticket = await proxyTicket(h, await h.pair());
    const upstream = h.t3.nextSocket();

    expect(await openClient(h, "/ws", { wsTicket: ticket }).opened).toBe(true);

    expect((await upstream).query.get("wsTicket")).toBe("upstream-ticket-1");
    expect(h.t3.ticketUses).toEqual(["bare"]);
  });

  /** A paired client socket on /ws and the fake T3's end of the upstream. */
  async function connected(h: Harness) {
    const ticket = await proxyTicket(h, await h.pair());
    const upstream = h.t3.nextSocket();
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    expect(await client.opened).toBe(true);
    return { client, socket: await upstream };
  }

  test("frames from T3 Code reach T3 unchanged and in order, including ones sent before the upstream opens", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    const upstream = h.t3.nextSocket();
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    await client.opened;
    const early = ['{"_tag":"Ping"}', '{ "_tag" : "Request", "id":"1", "directEndpoints": [] }'];
    for (const frame of early) client.ws.send(frame);

    const socket = await upstream;
    client.ws.send(new Uint8Array([1, 2, 3]));
    client.ws.send('{"_tag":"Request","id":"2"}');

    await eventually(() => expect(socket.received).toHaveLength(4));
    expect(socket.received).toEqual([...early, new Uint8Array([1, 2, 3]), '{"_tag":"Request","id":"2"}']);
  });

  test("directEndpoints is removed from frames from T3 at any depth, and other frames pass byte for byte", async () => {
    const h = setup();
    const { client, socket } = await connected(h);
    const snapshot = {
      _tag: "Chunk",
      requestId: "3",
      values: [{ version: 1, type: "snapshot", config: { cwd: "/home/t3", directEndpoints: [{ url: "http://10.0.0.5:3773" }] } }],
    };
    const untouched = [
      '{ "_tag" : "Pong" }',
      '{"name": "directEndpoints"}',
      'not json "directEndpoints": [1]',
      '{"note":"see \\"directEndpoints\\""}',
    ];

    socket.send(JSON.stringify({ directEndpoints: ["top"], keep: 1 }));
    socket.send(JSON.stringify(snapshot));
    for (const frame of untouched) socket.send(frame);
    socket.send(new Uint8Array([9, 8, 7]));

    await eventually(() => expect(client.received).toHaveLength(7));
    expect(client.received[0]).toBe('{"keep":1}');
    expect(JSON.parse(client.received[1] as string)).toEqual({
      ...snapshot,
      values: [{ version: 1, type: "snapshot", config: { cwd: "/home/t3" } }],
    });
    expect(client.received.slice(2, 6)).toEqual(untouched);
    expect(new Uint8Array(client.received[6] as ArrayBuffer)).toEqual(new Uint8Array([9, 8, 7]));
    for (const frame of client.received.slice(0, 2)) expect(frame).not.toContain("10.0.0.5");
  });

  test("when the upstream drops, T3 Code's socket closes with 1012", async () => {
    const h = setup();
    const { client, socket } = await connected(h);

    socket.close(1001, "going away");

    expect((await client.closed).code).toBe(1012);
  });

  test("when T3 Code closes, the upstream closes", async () => {
    const h = setup();
    const { client, socket } = await connected(h);

    client.ws.close(1000);

    expect((await socket.closed).code).toBe(1000);
  });

  test("when T3 Code closes before the upstream opens, the upstream closes as soon as it opens", async () => {
    let release!: () => void;
    const h = setup({ ticketGate: new Promise<void>((resolve) => (release = resolve)) });
    const ticket = await proxyTicket(h, await h.pair());
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    expect(await client.opened).toBe(true);

    client.ws.close();
    await client.closed;
    const upstream = h.t3.nextSocket();
    release();

    expect((await (await upstream).closed).code).toBe(1000);
  });

  test("an upstream that gives no answer is tried once more, and frames sent meanwhile still arrive", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    h.deadCalls = 1;
    const upstream = h.t3.nextSocket();

    const client = openClient(h, "/ws", { wsTicket: ticket });
    await client.opened;
    client.ws.send('{"_tag":"Ping"}');
    const socket = await upstream;

    await eventually(() => expect(socket.received).toEqual(['{"_tag":"Ping"}']));
    expect(h.upstreamCalls).toBe(3);
  });

  test("an upstream that gives no answer twice closes T3 Code's socket with 1012 and logs no token", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    h.deadCalls = 2;

    const client = openClient(h, "/ws", { wsTicket: ticket });

    expect((await client.closed).code).toBe(1012);
    expect(h.upstreamCalls).toBe(3);
    expect(h.t3.sockets).toHaveLength(0);
    expect(h.logs.some((line) => line.includes("box"))).toBe(true);
    expect(h.logs.join("\n")).not.toContain(CONNECT_TOKEN);
  });

  test("an upstream that refuses is not tried again", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    h.failUpstream(new MachineAsleepError("box"));

    const client = openClient(h, "/ws", { wsTicket: ticket });

    expect(await client.closed).toEqual({ code: 1012, reason: 'Machine is asleep. Run "t3modal wake box".' });
    expect(h.upstreamCalls).toBe(2);
  });

  test("a ticket request Modal refuses fetches new connect tokens, then closes T3 Code's socket with 1012", async () => {
    const h = setup({ connectToken: "stale-connect-token" });
    const ticket = await proxyTicket(h, await h.pair());

    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });

    expect((await client.closed).code).toBe(1012);
    expect(h.refreshes()).toBe(1);
    expect(h.t3.sockets).toHaveLength(0);
    expect(h.logs.join("\n")).not.toContain("stale-connect-token");
  });

  test("a ticket request T3 itself refuses closes with 1012 and fetches no connect tokens", async () => {
    const h = setup({ upstreamToken: "wrong-upstream-token" });
    const ticket = await proxyTicket(h, await h.pair());

    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });

    expect((await client.closed).code).toBe(1012);
    expect(h.refreshes()).toBe(0);
  });

  test("a ticket issued before a revoke never opens a socket after it", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());

    h.proxy.revoke();

    expect(h.proxy.openTickets).toBe(0);
    expect(await openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket }).opened).toBe(false);
    expect(h.t3.sockets).toHaveLength(0);
  });

  test("revoke closes an open socket with 1008, and its upstream", async () => {
    const h = setup();
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: await proxyTicket(h, await h.pair()) });
    const upstream = await h.t3.nextSocket();
    await client.opened;

    h.proxy.revoke();

    expect((await client.closed).code).toBe(1008);
    expect((await upstream.closed).code).toBe(1000);
  });

  test("a revoke while the upstream is still opening closes T3 Code's socket, then the upstream as it opens", async () => {
    let release!: () => void;
    const h = setup({ ticketGate: new Promise<void>((resolve) => (release = resolve)) });
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: await proxyTicket(h, await h.pair()) });
    expect(await client.opened).toBe(true);

    h.proxy.revoke();
    expect((await client.closed).code).toBe(1008);
    const upstream = h.t3.nextSocket();
    release();

    expect((await (await upstream).closed).code).toBe(1000);
  });

  test("an upstream ticket request with no answer in time counts as no answer, so it is tried once more", async () => {
    const h = setup({ ticketGate: new Promise<void>(() => {}), socketOpenTimeoutMs: 50 });
    const ticket = await proxyTicket(h, await h.pair());

    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });

    expect((await client.closed).code).toBe(1012);
    expect(h.upstreamCalls).toBe(3);
    expect(h.logs.some((line) => line.includes("NoAnswerError"))).toBe(true);
  });

  test("an upstream socket that never opens counts as no answer, so it is tried once more", async () => {
    const stalled = await startStalledUpstream({ accept: false });
    running.push(() => stalled.stop());
    const h = setup({ upstreamUrl: stalled.url, socketOpenTimeoutMs: 100 });
    const ticket = await proxyTicket(h, await h.pair());

    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });

    expect((await client.closed).code).toBe(1012);
    expect(h.upstreamCalls).toBe(3);
  });

  test("T3 Code closing during the wait before the retry stops the retry", async () => {
    const h = setup({ noAnswerRetryMs: 200 });
    const ticket = await proxyTicket(h, await h.pair());
    h.deadCalls = 1;

    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    await client.opened;
    await eventually(() => expect(h.upstreamCalls).toBe(2));
    await Bun.sleep(50);
    client.ws.close();
    await client.closed;
    await Bun.sleep(300);

    expect(h.upstreamCalls).toBe(2);
    expect(h.t3.sockets).toHaveLength(0);
  });

  const MIB = 1024 * 1024;
  test.each([
    ["1,000 frames are kept", Array<number>(1_000).fill(10), true],
    ["1,001 frames close the socket", Array<number>(1_001).fill(10), false],
    ["8 MiB is kept", [4 * MIB, 4 * MIB], true],
    ["8 MiB and 1 byte close the socket", [4 * MIB, 4 * MIB, 1], false],
  ])("%s while the upstream opens", async (_label, sizes, kept) => {
    let release!: () => void;
    const h = setup({ ticketGate: new Promise<void>((resolve) => (release = resolve)) });
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: await proxyTicket(h, await h.pair()) });
    await client.opened;

    for (const size of sizes) client.ws.send(new Uint8Array(size));

    if (kept) {
      release();
      const upstream = await h.t3.nextSocket();
      await eventually(() => expect(upstream.received).toHaveLength(sizes.length));
      const bytes = upstream.received.reduce((sum, f) => sum + (typeof f === "string" ? f.length : f.byteLength), 0);
      expect(bytes).toBe(sizes.reduce((a, b) => a + b, 0));
    } else {
      expect((await client.closed).code).toBe(1012);
      release();
    }
  });

  test("a T3 Code that stops reading gets its socket closed with 1012, and the upstream closes", async () => {
    const h = setup({ backpressureBytes: 1024 * 1024 });
    const ticket = await proxyTicket(h, await h.pair());
    const raw = await openPausedClient(h, `/ws?${new URLSearchParams({ ...T3_SOCKET_PARAMS, wsTicket: ticket })}`);
    const upstream = await h.t3.nextSocket();

    const big = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 40; i += 1) upstream.send(big);

    expect((await upstream.closed).code).toBe(1000);
    raw.destroy();
  });

  test("a T3 Code that reads slowly but stays under the limit keeps its socket and gets every byte", async () => {
    const h = setup({ backpressureBytes: 8 * 1024 * 1024 });
    const ticket = await proxyTicket(h, await h.pair());
    const raw = await openPausedClient(h, `/ws?${new URLSearchParams({ ...T3_SOCKET_PARAMS, wsTicket: ticket })}`);
    const upstream = await h.t3.nextSocket();
    let upstreamClosed = false;
    void upstream.closed.then(() => (upstreamClosed = true));

    const frame = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 4; i += 1) upstream.send(frame);
    await Bun.sleep(200);
    expect(upstreamClosed).toBe(false);

    let bytes = 0;
    raw.on("data", (chunk: Buffer) => (bytes += chunk.length));
    raw.resume();
    // 4 frames of 1 MiB, each with a 10-byte header.
    await eventually(() => expect(bytes).toBe(4 * (1024 * 1024 + 10)));
    expect(upstreamClosed).toBe(false);
  });

  test("an upstream that stops reading gets T3 Code's socket closed with 1012", async () => {
    const stalled = await startStalledUpstream({ accept: true });
    running.push(() => stalled.stop());
    const h = setup({ upstreamUrl: stalled.url, backpressureBytes: 1024 * 1024 });
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: await proxyTicket(h, await h.pair()) });
    await client.opened;
    await Bun.sleep(100);

    const big = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 40; i += 1) client.ws.send(big);

    expect((await client.closed).code).toBe(1012);
  });
});

/**
 * A T3 Code socket over raw TCP that completes the upgrade and then never reads, so the proxy's
 * sends to it back up.
 */
function openPausedClient(h: Harness, pathAndQuery: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp(h.proxy.port, "127.0.0.1", () => {
      socket.write(
        `GET ${pathAndQuery} HTTP/1.1\r\nHost: 127.0.0.1:${h.proxy.port}\r\nOrigin: t3code://app\r\nUpgrade: websocket\r\n` +
          "Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    socket.on("error", () => {});
    socket.once("data", (buf) => {
      if (!buf.toString("latin1").startsWith("HTTP/1.1 101")) reject(new Error("the upgrade failed"));
      socket.pause();
      resolve(socket);
    });
    running.push(() => socket.destroy());
  });
}

describe("the proxy's call log", () => {
  test("each socket logs its RPC methods once, in first-seen order, when it closes, without pings, payloads or ids", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    const upstream = h.t3.nextSocket();
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    await client.opened;
    const frames = [
      '{"_tag":"Request","id":"1","tag":"subscribeServerConfig","payload":{"secret":"payload-text-123"},"headers":[]}',
      '{"_tag":"Ping"}',
      // A batch of messages in one frame, as Effect RPC may send.
      '[{"_tag":"Request","id":"2","tag":"orchestration.subscribeThread","payload":{"threadId":"thread-xyz-789"},"headers":[]},{"_tag":"Ack","requestId":"1"}]',
      '{"_tag":"Request","id":"3","tag":"subscribeServerConfig","payload":{},"headers":[]}',
      '{"_tag":"Ping"}',
      "not json {",
      '{"_tag":"Request","id":"4","tag":"server.probe","payload":{},"headers":[]}',
      // Neither names a method: a request without a tag, and an ack that carries one.
      '{"_tag":"Request","id":"5","payload":{}}',
      '[{"_tag":"Ack","requestId":"1","tag":"not-a-method"},{"_tag":"Request","id":"6","tag":"server.probe","payload":{}}]',
    ];
    for (const frame of frames) client.ws.send(frame);
    const socket = await upstream;
    await eventually(() => expect(socket.received).toHaveLength(frames.length));
    expect(h.logs.filter((line) => line.includes("subscribeServerConfig"))).toEqual([]);
    client.ws.close();
    await eventually(() => expect(h.logs.some((line) => line.includes("methods"))).toBe(true));
    const lines = h.logs.filter((line) => line.includes("methods"));
    expect(lines).toEqual(["T3 Code's socket /ws on box closed after the methods subscribeServerConfig, orchestration.subscribeThread, server.probe"]);
    for (const line of h.logs) {
      expect(line).not.toContain("payload-text-123");
      expect(line).not.toContain("thread-xyz-789");
      expect(line).not.toContain(ticket);
    }
  });

  test("a socket that sent no request logs that it called no methods", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair());
    const upstream = h.t3.nextSocket();
    const client = openClient(h, "/ws", { ...T3_SOCKET_PARAMS, wsTicket: ticket });
    await client.opened;
    await upstream;
    client.ws.close();
    await eventually(() => expect(h.logs).toContain("T3 Code's socket /ws on box closed after no methods"));
  });

  test.each([
    ["GET", "/api/orchestration/threads/3f2a9c1e-0b7d-4c55-9d1e-2a7b6c4d8e90/bounded?limit=5", "GET /api/orchestration/threads/:id/bounded"],
    ["GET", "/api/orchestration/shell", "GET /api/orchestration/shell"],
    ["POST", "/api/auth/websocket-ticket/rpc", "POST /api/auth/websocket-ticket/rpc"],
    ["GET", "/.well-known/t3/environment", "GET /.well-known/t3/environment"],
    ["GET", "/api/hooks/hook-abc/token-secret-xyz", "GET /api/hooks/:id/:id"],
    ["GET", "/attachments/thread-xyz/image.png", "GET /attachments/:id/:id"],
  ])("a %s to %s logs %s, with ids and the query left out", async (method, path, expected) => {
    const h = setup();
    const token = await h.pair();
    await fetch(`${h.base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, Origin: "t3code://app" } });
    expect(h.logs).toContain(`T3 Code called ${expected} on box`);
    for (const line of h.logs) {
      expect(line).not.toContain("3f2a9c1e");
      expect(line).not.toContain("secret");
      expect(line).not.toContain("thread-xyz");
      expect(line).not.toContain("limit=");
    }
  });

  test("a socket's own path is logged with ids left out", async () => {
    const h = setup();
    const ticket = await proxyTicket(h, await h.pair(), "/api/auth/websocket-ticket/media");
    const upstream = h.t3.nextSocket();
    const client = openClient(h, "/voice/session-abc-123", { wsTicket: ticket });
    await client.opened;
    await upstream;
    client.ws.close();
    await eventually(() => expect(h.logs).toContain("T3 Code's socket /voice/:id on box closed after no methods"));
  });
});
