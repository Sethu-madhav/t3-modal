import { afterEach, describe, expect, test } from "bun:test";
import { MemorySecrets } from "../api/fake-deps.ts";
import { MachineAsleepError } from "../machines/index.ts";
import { startFakeT3, type FakeT3 } from "./fake-t3.ts";
import { startMachineProxy, type MachineProxy } from "./index.ts";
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

function setup(opts: { clock?: () => number; connectToken?: string } = {}): Harness {
  const t3 = startFakeT3({
    connectToken: CONNECT_TOKEN,
    upstreamToken: UPSTREAM_TOKEN,
    extraCookies: ["t3_session=abc; Path=/; HttpOnly"],
  });
  const secrets = new MemorySecrets();
  const tokens = new ProxyTokens({ secrets, ...(opts.clock ? { clock: opts.clock } : {}) });
  const logs: string[] = [];
  let awake = true;
  let upstreamError: Error | null = null;
  const proxy = startMachineProxy({
    machine: { id: "m_1", name: "box", port: 0 },
    machines: {
      async t3Upstream(machineId) {
        expect(machineId).toBe("m_1");
        if (upstreamError !== null) throw upstreamError;
        if (!awake) throw new MachineAsleepError("box");
        return { endpoint: { url: t3.url, token: opts.connectToken ?? CONNECT_TOKEN }, upstreamToken: UPSTREAM_TOKEN };
      },
    },
    tokens,
    log: (line) => logs.push(line),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  running.push(() => proxy.stop(), () => t3.stop());
  return {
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
  };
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

    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain("box");
    expect(h.logs[0]).not.toContain(code);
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

  test("a descriptor that Modal refuses reaches T3 Code as Modal's answer", async () => {
    const h = setup({ connectToken: "stale-connect-token" });

    const res = await fetch(`${h.base}/.well-known/t3/environment`);

    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized");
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
    expect(res.status).not.toBe(503);
  });

  test("an answer T3 compressed reaches T3 Code readable", async () => {
    const h = setup();
    const token = await h.pair();

    const res = await fetch(`${h.base}/api/big?fake_gzip=1`, { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.json()).toMatchObject({ echo: { path: "/api/big" } });
  });
});
