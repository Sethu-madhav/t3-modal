import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonError } from "../daemon/index.ts";
import { FakeProjectsDaemon, makeFakeDeps } from "../api/fake-deps.ts";
import { startLocalApi, type LocalApiServer } from "../api/index.ts";
import { Projects } from "../projects/index.ts";
import { McpServer } from "./index.ts";

const TOKEN = "mcp-test-api-token-0123456789";

type RpcAnswer = { status: number; body: Record<string, any> | null; headers: Headers };

describe("MCP server", () => {
  let dir: string;
  let server: LocalApiServer | null = null;
  let deps: ReturnType<typeof makeFakeDeps>;
  let projectsDaemon: FakeProjectsDaemon;
  let logs: string[];

  /** Starts the local API, whose MCP server answers "still running" after mcpWaitMs. */
  function start(mcpWaitMs = 10_000): void {
    server?.stop();
    // The clone wait runs on its own clock, which each poll's sleep moves on.
    let now = 0;
    const projects = new Projects({
      runtime: deps.runtime,
      daemon: projectsDaemon,
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    server = startLocalApi({
      runtime: deps.runtime,
      projects,
      // A hub that always pairs, so every create's answer from the local API holds a link.
      proxies: {
        sync() {},
        pair: () => ({ url: "http://127.0.0.1:4773/pair#token=mcp-code-abcdef", expiresAt: 0 }),
        revoke: async () => ({ removed: 0, corrupt: false }),
        remove: async () => {},
      },
      apiToken: TOKEN,
      port: 0,
      mcpWaitMs,
      log: (line) => logs.push(line),
      clock: () => Date.UTC(2026, 11, 6, 12, 0, 0),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-mcp-"));
    deps = makeFakeDeps(dir);
    projectsDaemon = new FakeProjectsDaemon();
    logs = [];
    start();
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  function url(): string {
    return `http://127.0.0.1:${server!.port}/mcp`;
  }

  async function post(body: unknown, headers: Record<string, string> = {}): Promise<RpcAnswer> {
    const res = await fetch(url(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text), headers: res.headers };
  }

  async function rpc(method: string, params?: unknown): Promise<Record<string, any>> {
    const res = await post({ jsonrpc: "2.0", id: 7, method, ...(params !== undefined ? { params } : {}) });
    expect(res.status).toBe(200);
    expect(res.body!.jsonrpc).toBe("2.0");
    expect(res.body!.id).toBe(7);
    return res.body!;
  }

  test("initialize answers with the agreed protocol version, the tools capability and the t3modal server name", async () => {
    const answer = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(answer.result.protocolVersion).toBe("2025-03-26");
    expect(answer.result.capabilities).toEqual({ tools: {} });
    expect(answer.result.serverInfo.name).toBe("t3modal");
    expect(typeof answer.result.instructions).toBe("string");
  });

  test("initialize with an unknown version gets the default version", async () => {
    const answer = await rpc("initialize", { protocolVersion: "1999-01-01", capabilities: {} });
    expect(answer.result.protocolVersion).toBe("2025-06-18");
  });

  test("tools/list names the 7 tools with their input schemas", async () => {
    const answer = await rpc("tools/list");
    const tools = answer.result.tools as Array<Record<string, any>>;
    expect(tools.map((t) => t.name)).toEqual([
      "list_machines",
      "create_machine",
      "wake_machine",
      "sleep_machine",
      "resize_machine",
      "delete_machine",
      "add_project",
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(typeof tool.description).toBe("string");
    }
    expect(byName.list_machines.inputSchema.properties).toEqual({});
    expect(byName.sleep_machine.inputSchema.properties.machine).toEqual({
      type: "string",
      description: "Machine name or id, from list_machines",
      pattern: "^(?:m_[0-9a-z]{1,32}|[0-9a-z][0-9a-z-]{0,39})$",
    });
    expect(byName.create_machine.inputSchema.properties.name.pattern).toBe("^[0-9a-z][0-9a-z-]{0,39}$");
    expect(JSON.stringify(tools)).not.toContain("patternProblem");
    expect(byName.list_machines.annotations.readOnlyHint).toBe(true);
    expect(byName.create_machine.inputSchema.required).toEqual(["name"]);
    expect(byName.create_machine.inputSchema.properties.size.enum).toEqual(["small", "default", "large"]);
    expect(byName.create_machine.inputSchema.properties.force.type).toBe("boolean");
    expect(byName.wake_machine.inputSchema.required).toEqual(["machine"]);
    expect(byName.wake_machine.inputSchema.properties.force.type).toBe("boolean");
    expect(byName.sleep_machine.inputSchema.required).toEqual(["machine"]);
    expect(byName.resize_machine.inputSchema.required).toEqual(["machine", "size"]);
    expect(byName.delete_machine.inputSchema.required).toEqual(["machine"]);
    expect(byName.delete_machine.inputSchema.properties.discard.type).toBe("boolean");
    expect(byName.delete_machine.annotations.destructiveHint).toBe(true);
    expect(byName.add_project.inputSchema.required).toEqual(["machine", "repo"]);
    expect(byName.add_project.inputSchema.properties.env.type).toBe("string");
  });

  test("a request with a browser Origin is refused with 403", async () => {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "http://127.0.0.1:3000" });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "forbidden_origin" });
  });

  test("a request whose Host is not 127.0.0.1 or localhost at the API port is refused with 403, on /mcp and on the other routes", async () => {
    const port = server!.port;
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`, `localhost:${port}0`, `[::1]:${port}`]) {
      const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Host: host });
      expect({ host, status: res.status, body: res.body }).toEqual({ host, status: 403, body: { error: "forbidden_host" } });
      const health = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${TOKEN}`, Host: host } });
      expect({ host, status: health.status }).toEqual({ host, status: 403 });
    }
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Host: host });
      expect({ host, status: res.status }).toEqual({ host, status: 200 });
      const health = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${TOKEN}`, Host: host } });
      expect({ host, status: health.status }).toEqual({ host, status: 200 });
    }
  });

  test("a request without the API token is refused with 401", async () => {
    for (const authorization of [undefined, "Bearer wrong-token", TOKEN]) {
      const res = await fetch(url(), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(authorization !== undefined ? { Authorization: authorization } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
  });

  test("GET and DELETE on /mcp get 405", async () => {
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await fetch(url(), { method, headers: { Authorization: `Bearer ${TOKEN}`, Accept: "text/event-stream" } });
      expect({ method, status: res.status }).toEqual({ method, status: 405 });
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  test("a notification gets 202 with no body", async () => {
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(note.body).toBeNull();
    const reply = await post({ jsonrpc: "2.0", id: 3, result: {} });
    expect(reply.status).toBe(202);
    expect(reply.body).toBeNull();
  });

  test("malformed JSON, an unknown method and an unknown tool get JSON-RPC errors that never repeat the arguments", async () => {
    const malformed = await post("{not json");
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });

    for (const bad of ["null", "5", { id: 1, method: "ping" }, { jsonrpc: "2.0", id: 1, method: 5 }]) {
      const res = await post(bad);
      expect(res.status).toBe(400);
      expect(res.body!.error.code).toBe(-32600);
    }

    expect((await rpc("ping")).result).toEqual({});

    const unknown = await rpc("resources/list", { secret: "sk-ant-oat01-do-not-echo" });
    expect(unknown.error.code).toBe(-32601);
    expect(JSON.stringify(unknown)).not.toContain("sk-ant-oat01-do-not-echo");

    const tool = await rpc("tools/call", { name: "format_disk", arguments: { machine: "sk-ant-oat01-do-not-echo" } });
    expect(tool.error.code).toBe(-32602);
    expect(tool.error.message).toBe("unknown tool format_disk");

    const odd = await rpc("tools/call", { name: "sk-ant-oat01-do-not-echo" });
    expect(odd.error).toEqual({ code: -32602, message: "unknown tool" });
    expect(JSON.stringify(tool)).not.toContain("sk-ant-oat01-do-not-echo");

    const nameless = await rpc("tools/call", { arguments: {} });
    expect(nameless.error).toEqual({ code: -32602, message: "unknown tool" });
  });

  test("a body over 64 KiB gets 400 without reaching a tool", async () => {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_machine", arguments: { name: "x".repeat(70_000) } } });
    expect(res.status).toBe(400);
    expect(res.body!.error.code).toBe(-32600);
    expect(deps.runtime.list()).toEqual([]);
  });

  test("a header naming an unsupported MCP protocol version gets 400", async () => {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": "1999-01-01" });
    expect(res.status).toBe(400);
    expect(res.body!.error.code).toBe(-32600);
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const ok = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": version });
      expect({ version, status: ok.status }).toEqual({ version, status: 200 });
    }
  });

  async function call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const answer = await rpc("tools/call", { name, ...(args !== undefined ? { arguments: args } : {}) });
    expect(answer.error).toBeUndefined();
    const content = answer.result.content as Array<{ type: string; text: string }>;
    expect(content.length).toBe(1);
    expect(content[0]!.type).toBe("text");
    return { text: content[0]!.text, isError: answer.result.isError === true };
  }

  test("list_machines returns the machines", async () => {
    const empty = await call("list_machines");
    expect(empty.isError).toBe(false);
    expect(JSON.parse(empty.text)).toEqual({ machines: [] });

    await deps.runtime.create({ name: "dev", size: "small" });
    const listed = await call("list_machines", {});
    const machines = JSON.parse(listed.text).machines as Array<Record<string, unknown>>;
    expect(machines.map((m) => [m.name, m.size, m.power])).toEqual([["dev", "small", "running"]]);
    expect(listed.text).not.toContain("secret-connect");
  });

  test("create_machine creates a machine with its size and force", async () => {
    const created = await call("create_machine", { name: "dev", size: "large" });
    expect(created.isError).toBe(false);
    expect(created.text.split("\n")[0]).toBe(
      `Created dev. It is awake at size large. T3 Code reaches it at http://127.0.0.1:${deps.runtime.get("dev").port}. Run \`t3modal pair dev\` to pair T3 Code.`,
    );
    expect(JSON.parse(created.text.split("\n").slice(1).join("\n"))).toMatchObject({ name: "dev", size: "large", power: "running" });
    expect(created.text).not.toContain("secret-connect");

    deps.setBudgetBlock(true);
    const forced = await call("create_machine", { name: "big", force: true });
    expect(forced.isError).toBe(false);
    expect(deps.runtime.get("big").size).toBe("default");
  });

  test("create_machine never hands the pairing link to the agent, and says how a person pairs", async () => {
    const created = await call("create_machine", { name: "dev", size: "small" });
    const listed = await call("list_machines", {});
    const status = await call("wake_machine", { machine: "dev" });

    expect(created.isError).toBe(false);
    expect(created.text.split("\n")[0]).toEndWith("Run `t3modal pair dev` to pair T3 Code.");
    expect(JSON.parse(created.text.split("\n").slice(1).join("\n"))).not.toHaveProperty("pairingLink");
    for (const answer of [created, listed, status]) {
      expect(answer.text).not.toContain("/pair#token=");
      expect(answer.text).not.toContain("mcp-code-abcdef");
    }
  });

  test("create_machine refused by the budget returns a tool error with the spend and the force hint", async () => {
    deps.setBudgetBlock(true);
    const refused = await call("create_machine", { name: "dev", size: "small" });
    expect(refused).toEqual({
      isError: true,
      text:
        "The $20.00 monthly budget is reached, with $21.00 spent this month. " +
        "Call create_machine with force true to create dev anyway.",
    });
    expect(deps.runtime.list()).toEqual([]);
  });

  function firstLine(text: string): string {
    return text.split("\n")[0]!;
  }

  test("wake_machine passes force and returns the woken machine", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.sleep("dev");
    const port = deps.runtime.get("dev").port;

    deps.setBudgetBlock(true);
    const refused = await call("wake_machine", { machine: "dev" });
    expect(refused).toEqual({
      isError: true,
      text:
        "The $20.00 monthly budget is reached, with $21.00 spent this month. " +
        "Call wake_machine with force true to wake dev anyway.",
    });
    expect(deps.runtime.get("dev").power).toBe("stopped");

    const woken = await call("wake_machine", { machine: "dev", force: true });
    expect(woken.isError).toBe(false);
    expect(firstLine(woken.text)).toBe(`Woke dev. It is awake at size small. T3 Code reaches it at http://127.0.0.1:${port}.`);
    expect(JSON.parse(woken.text.split("\n").slice(1).join("\n"))).toMatchObject({ name: "dev", power: "running" });
  });

  test("sleep_machine sleeps the machine", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    const port = deps.runtime.get("dev").port;
    const slept = await call("sleep_machine", { machine: "dev" });
    expect(slept.isError).toBe(false);
    expect(firstLine(slept.text)).toBe(`Put dev to sleep. It is asleep at size small. T3 Code reaches it at http://127.0.0.1:${port}.`);
    expect(deps.runtime.get("dev").power).toBe("stopped");

    const missing = await call("sleep_machine", { machine: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("nope");
  });

  test("sleep_machine on a working machine says nothing was lost and to call again in a minute", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    deps.setWorkingThreads(1);
    expect(await call("sleep_machine", { machine: "dev" })).toEqual({
      isError: true,
      text: "dev was working, for example right after the last action or because an agent or a process was busy. The sleep was not done, and nothing was lost. Call sleep_machine again in a minute.",
    });
    expect(deps.runtime.get("dev").power).toBe("running");
  });

  test("resize_machine reports a skipped wake", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    const port = deps.runtime.get("dev").port;
    const resized = await call("resize_machine", { machine: "dev", size: "large" });
    expect(resized.isError).toBe(false);
    expect(firstLine(resized.text)).toBe(`Resized dev to large. It is awake at size large. T3 Code reaches it at http://127.0.0.1:${port}.`);

    deps.setWakeSkipped("budget_exceeded");
    const budget = await call("resize_machine", { machine: "dev", size: "small" });
    expect(budget.isError).toBe(false);
    expect(firstLine(budget.text)).toBe(
      `Resized dev to small. It is asleep at size large, and takes size small at its next wake. T3 Code reaches it at http://127.0.0.1:${port}. ` +
        "The wake onto the new size was skipped because the monthly budget is reached. Call wake_machine with force true to wake it anyway.",
    );

    await deps.runtime.wake("dev");
    deps.setWakeSkipped("too_soon");
    const soon = await call("resize_machine", { machine: "dev", size: "default" });
    expect(soon.text).toContain(
      "The wake onto the new size was skipped because the machine woke less than 10 minutes ago. Call wake_machine when it is needed.",
    );

    deps.setWakeSkipped("something_new");
    await deps.runtime.wake("dev");
    const other = await call("resize_machine", { machine: "dev", size: "small" });
    expect(other.text).toContain("The wake onto the new size was skipped (something_new). Call wake_machine when it is needed.");
  });

  test("delete_machine with discard deletes a machine an agent works on", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    deps.setWorkingThreads(1);
    const deleted = await call("delete_machine", { machine: "dev", discard: true });
    expect(deleted).toEqual({ isError: false, text: "Deleted dev." });
    expect(deps.runtime.list()).toEqual([]);
  });

  test("delete_machine without discard while an agent works says to pass discard", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    deps.setWorkingThreads(1);
    for (const args of [{ machine: "dev" }, { machine: "dev", discard: false }]) {
      const refused = await call("delete_machine", args);
      expect(refused).toEqual({
        isError: true,
        text: "An agent is working on dev, or t3modal could not check. Call delete_machine with discard true to delete it anyway and lose that work.",
      });
    }
    expect(deps.runtime.list().map((m) => m.name)).toEqual(["dev"]);

    deps.setWorkingThreads(0);
    expect(await call("delete_machine", { machine: "dev" })).toEqual({ isError: false, text: "Deleted dev." });
  });

  test("a tool call with a missing or mistyped argument returns a tool error without the value", async () => {
    const secret = "sk-ant-oat01-never-repeat-this";
    const cases: Array<[string, unknown, string]> = [
      ["wake_machine", {}, "machine is required"],
      ["wake_machine", { machine: 42 }, "machine must be a string"],
      ["wake_machine", { machine: "dev", force: secret }, "force must be a boolean"],
      ["create_machine", { name: "dev", size: secret }, "size must be one of small, default or large"],
      ["create_machine", { name: "dev", [secret]: true }, "create_machine takes no argument with that name"],
      ["list_machines", { verbose: true }, "list_machines takes no argument verbose"],
      ["sleep_machine", { machine: "dev", constructor: true }, "sleep_machine takes no argument constructor"],
      ["sleep_machine", [secret], "arguments must be an object"],
      ["resize_machine", { machine: "dev" }, "size is required"],
    ];
    for (const [name, args, text] of cases) {
      const answer = await rpc("tools/call", { name, arguments: args });
      expect({ name, result: answer.result }).toEqual({ name, result: { content: [{ type: "text", text }], isError: true } });
    }
    expect(deps.runtime.list()).toEqual([]);
  });

  test("an empty, dot or other malformed machine name is refused without reaching the local API", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    for (const machine of ["", ".", "..", "a/b", "Dev", "-dev", "x".repeat(41), "dev?x=1"]) {
      const answer = await call("delete_machine", { machine });
      expect({ machine, answer }).toEqual({
        machine,
        answer: { isError: true, text: "machine must be a machine name or id from list_machines" },
      });
    }
    for (const name of ["", ".", "..", "Dev", "a b"]) {
      const answer = await call("create_machine", { name });
      expect({ name, answer }).toEqual({
        name,
        answer: { isError: true, text: "name must be 1 to 40 lowercase letters, digits and hyphens, not starting with a hyphen" },
      });
    }
    expect(deps.runtime.list().map((m) => m.name)).toEqual(["dev"]);

    const id = deps.runtime.get("dev").id;
    expect((await call("sleep_machine", { machine: id })).text).toStartWith("Put dev to sleep.");
    expect((await call("wake_machine", { machine: "x".repeat(40) })).isError).toBe(true);
  });

  test("an id that is a boolean, an object, a fraction or null gets -32600 before dispatch", async () => {
    for (const id of [true, { n: 1 }, null, 1.5, [1]]) {
      const res = await post({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "create_machine", arguments: { name: "dev" } } });
      expect({ id, status: res.status, body: res.body }).toEqual({
        id,
        status: 400,
        body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
      });
    }
    expect(deps.runtime.list()).toEqual([]);
    expect((await post({ jsonrpc: "2.0", id: "abc", method: "ping" })).body).toEqual({ jsonrpc: "2.0", id: "abc", result: {} });
    expect((await post({ jsonrpc: "2.0", id: 0, method: "ping" })).body).toEqual({ jsonrpc: "2.0", id: 0, result: {} });
  });

  test("a request with no Host is refused with 403", async () => {
    const port = server!.port;
    const raw = await new Promise<string>((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `POST /mcp HTTP/1.0\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        );
      });
      let data = "";
      sock.setTimeout(2_000, () => {
        sock.destroy();
        reject(new Error("no answer"));
      });
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.on("end", () => resolve(data));
      sock.on("close", () => resolve(data));
      sock.on("error", reject);
    });
    expect(raw).toStartWith("HTTP/1.1 403");
    expect(raw).toContain('{"error":"forbidden_host"}');
  });

  test("an uppercase Host, and Origin null on /mcp, are refused with 403", async () => {
    const port = server!.port;
    for (const host of [`LOCALHOST:${port}`, `LocalHost:${port}`]) {
      const res = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Host: host });
      expect({ host, status: res.status, body: res.body }).toEqual({ host, status: 403, body: { error: "forbidden_host" } });
    }
    const nullOrigin = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "null" });
    expect(nullOrigin.status).toBe(403);
    expect(nullOrigin.body).toEqual({ error: "forbidden_origin" });
  });

  test("a 5xx refusal reaches the agent as a tool error without the API token", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.sleep("dev");
    deps.setWakeError(new Error(`controller exploded while holding ${TOKEN}`));
    const answer = await call("wake_machine", { machine: "dev" });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("controller exploded");
    expect(answer.text).not.toContain(TOKEN);
    expect(answer.text).not.toContain("undefined");
  });

  test("list_machines asks the controller for fresh state", async () => {
    const before = deps.listCalls();
    await call("list_machines");
    expect(deps.listCalls()).toBe(before + 1);
  });

  test("initialize with an MCP-Protocol-Version header answers as usual", async () => {
    const res = await post(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } },
      { "MCP-Protocol-Version": "2025-06-18" },
    );
    expect(res.status).toBe(200);
    expect(res.body!.result.protocolVersion).toBe("2025-11-25");
  });

  test("a batch is answered as an array without its notifications when the version is 2025-03-26 or not given", async () => {
    const batch = [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "b", method: "nope" },
      { jsonrpc: "2.0", id: 3, result: {} },
      "junk",
      { jsonrpc: "2.0", id: true, method: "ping" },
    ];
    const expected = [
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: "b", error: { code: -32601, message: "unknown method" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
    ];
    for (const headers of [{}, { "MCP-Protocol-Version": "2025-03-26" }] as Array<Record<string, string>>) {
      const res = await post(batch, headers);
      expect({ headers, status: res.status, body: res.body }).toEqual({ headers, status: 200, body: expected });
    }

    const notes = await post([{ jsonrpc: "2.0", method: "notifications/initialized" }]);
    expect(notes.status).toBe(202);
    expect(notes.body).toBeNull();

    const empty = await post([]);
    expect(empty.status).toBe(400);
    expect(empty.body).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });

    for (const version of ["2025-06-18", "2025-11-25"]) {
      const refused = await post([{ jsonrpc: "2.0", id: 1, method: "ping" }], { "MCP-Protocol-Version": version });
      expect({ version, status: refused.status, body: refused.body }).toEqual({
        version,
        status: 400,
        body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "batches need protocol version 2025-03-26" } },
      });
    }
  });

  const ENV = 'API_KEY=sk-live-0123456789abcdef\nDB_URL="postgres://user:hunter2-password@db/app"\n';
  const ENV_PIECES = ["sk-live-0123456789abcdef", "hunter2-password", "postgres://user:hunter2-password@db/app"];

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(check()).toBe(true);
  }

  function expectNoEnv(text: string): void {
    for (const piece of ENV_PIECES) {
      expect(text).not.toContain(piece);
    }
  }

  test("add_project returns the project path and the .env size", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    const added = await call("add_project", { machine: "dev", repo: "octocat/app", env: ENV });
    expect(added).toEqual({
      isError: false,
      text:
        "Added octocat/app to dev at /home/t3/projects/app. " +
        `Wrote /home/t3/projects/app/.env, ${Buffer.byteLength(ENV)} bytes, mode 0600.`,
    });
    expect(projectsDaemon.envWrites).toEqual([ENV]);

    projectsDaemon.addAnswer = { existing: true, projectId: "p1", path: "/home/t3/projects/app" };
    const again = await call("add_project", { machine: "dev", repo: "octocat/app" });
    expect(again).toEqual({ isError: false, text: "octocat/app is already on dev at /home/t3/projects/app." });
  });

  test("add_project never repeats the .env contents in a result, an error or a log line", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    projectsDaemon.envError = new DaemonError(500, "env_write_failed", `could not write ${ENV} or sk-live-0123456789abcdef`);
    const failed = await rpc("tools/call", { name: "add_project", arguments: { machine: "dev", repo: "octocat/app", env: ENV } });
    expect(failed.result.isError).toBe(true);
    expectNoEnv(JSON.stringify(failed));

    const invalid = await rpc("tools/call", { name: "add_project", arguments: { machine: "dev", repo: "not a repo", env: ENV } });
    expect(invalid.result.isError).toBe(true);
    expectNoEnv(JSON.stringify(invalid));

    const control = await rpc("tools/call", { name: "add_project", arguments: { machine: "dev", repo: "octocat/app", env: `${ENV}\u0001` } });
    expect(control.result.isError).toBe(true);
    expectNoEnv(JSON.stringify(control));

    start(0);
    await deps.runtime.sleep("dev");
    const release = deps.hold();
    const background = await call("add_project", { machine: "dev", repo: "octocat/app", env: ENV });
    expect(background.text).toStartWith("Still adding octocat/app to dev.");
    release();
    await until(() => logs.some((line) => line.startsWith("mcp: add_project on dev")));
    expectNoEnv(logs.join("\n"));
  });

  test("add_project whose .env was not written says the project was added and to call it again", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    projectsDaemon.envError = new DaemonError(413, "env_too_large", "the .env is too large for the daemon");
    const failed = await call("add_project", { machine: "dev", repo: "octocat/app", env: ENV });
    expect(failed).toEqual({
      isError: true,
      text:
        "Added octocat/app to dev at /home/t3/projects/app. The .env was not written: the .env is too large for the daemon. " +
        "Call add_project again with the same arguments to write it.",
    });
  });

  test("add_project refusals say how to finish the add", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.sleep("dev");
    deps.setBudgetBlock(true);
    expect(await call("add_project", { machine: "dev", repo: "octocat/app" })).toEqual({
      isError: true,
      text:
        "The $20.00 monthly budget is reached, with $21.00 spent this month. " +
        "Call wake_machine with force true to wake dev anyway, then call add_project again.",
    });
    deps.setBudgetBlock(false);

    projectsDaemon.cloneState = { state: "failed", error: "repository not found" };
    expect(await call("add_project", { machine: "dev", repo: "octocat/app" })).toEqual({
      isError: true,
      text: "the clone of octocat/app failed: repository not found. Call add_project again with the same arguments to try again.",
    });

    projectsDaemon.cloneState = { state: "running", error: null };
    expect(await call("add_project", { machine: "dev", repo: "octocat/app" })).toEqual({
      isError: true,
      text:
        "The clone of octocat/app may still be running after 15 minutes. " +
        "Call add_project again with the same arguments, which picks up the existing project.",
    });

    projectsDaemon.addAnswer = new DaemonError(409, "project_exists", "a different repo is already at /home/t3/projects/app");
    expect(await call("add_project", { machine: "dev", repo: "octocat/app" })).toEqual({
      isError: true,
      text: "a different repo is already at /home/t3/projects/app",
    });

    projectsDaemon.addAnswer = { existing: true, projectId: "p1", path: "/home/t3/projects/app" };
    projectsDaemon.envError = new DaemonError(500, "env_write_failed", "disk full");
    expect(await call("add_project", { machine: "dev", repo: "octocat/app", env: ENV })).toEqual({
      isError: true,
      text:
        "octocat/app is already on dev at /home/t3/projects/app. The .env was not written: disk full. " +
        "Call add_project again with the same arguments to write it.",
    });
  });

  test("a call that outlasts the wait answers still running, and its later result reaches the log", async () => {
    start(30);
    const release = deps.hold();
    const started = Date.now();
    const answer = await call("create_machine", { name: "dev", size: "small" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(answer).toEqual({
      isError: false,
      text: "Still creating dev. Call list_machines to see when it is awake and how the create ended.",
    });
    expect(logs).toEqual([]);

    release();
    await until(() => logs.length > 0);
    expect(logs).toEqual([
      `mcp: create_machine on dev ended in the background ok: Created dev. It is awake at size small. T3 Code reaches it at http://127.0.0.1:${deps.runtime.get("dev").port}. Run \`t3modal pair dev\` to pair T3 Code.`,
    ]);
  });

  test("a background call that fails is reported by list_machines and by the next tool call on that machine", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.create({ name: "other", size: "small" });
    await deps.runtime.sleep("dev");
    start(50);
    deps.setBudgetBlock(true);
    const release = deps.hold();
    expect((await call("wake_machine", { machine: "dev" })).text).toBe(
      "Still waking dev. Call list_machines to see when it is awake and how the wake ended.",
    );
    release();
    await until(() => logs.length > 0);
    const refusal =
      "The $20.00 monthly budget is reached, with $21.00 spent this month. Call wake_machine with force true to wake dev anyway.";
    expect(logs).toEqual([`mcp: wake_machine on dev ended in the background with an error: ${refusal}`]);

    const listed = JSON.parse((await call("list_machines")).text).machines as Array<Record<string, any>>;
    const byName = Object.fromEntries(listed.map((m) => [m.name, m]));
    expect(byName.dev.lastBackgroundCall).toEqual({
      tool: "wake_machine",
      endedAt: "2026-12-06T12:00:00.000Z",
      ok: false,
      message: refusal,
    });
    expect(byName.other.lastBackgroundCall).toBeUndefined();

    const elsewhere = await call("sleep_machine", { machine: "other" });
    expect(elsewhere.text).toStartWith("Put other to sleep.");

    deps.setBudgetBlock(false);
    const next = await call("sleep_machine", { machine: "dev" });
    expect(next.text).toStartWith(
      `Earlier, wake_machine on dev ran in the background and failed at 2026-12-06T12:00:00.000Z: ${refusal}\n\nPut dev to sleep.`,
    );
    const after = await call("sleep_machine", { machine: "dev" });
    expect(after.text).toStartWith("Put dev to sleep.");
    expect(JSON.parse((await call("list_machines")).text).machines[0].lastBackgroundCall).toBeUndefined();
  });

  test("a background call that succeeds is reported by list_machines and by the next tool call on that machine", async () => {
    start(50);
    const release = deps.hold();
    await call("create_machine", { name: "dev", size: "small" });
    release();
    await until(() => logs.length > 0);
    const port = deps.runtime.get("dev").port;
    const created = `Created dev. It is awake at size small. T3 Code reaches it at http://127.0.0.1:${port}. Run \`t3modal pair dev\` to pair T3 Code.`;

    const listed = JSON.parse((await call("list_machines")).text).machines;
    expect(listed[0].lastBackgroundCall).toEqual({ tool: "create_machine", endedAt: "2026-12-06T12:00:00.000Z", ok: true, message: created });

    const next = await call("wake_machine", { machine: "dev" });
    expect(next.text).toStartWith(
      `Earlier, create_machine on dev ran in the background and succeeded at 2026-12-06T12:00:00.000Z: ${created}\n\nWoke dev.`,
    );
    expect((await call("wake_machine", { machine: "dev" })).text).toStartWith("Woke dev.");
  });

  test("a second create, wake, resize or add_project while the same call runs answers still running without a second call", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.sleep("dev");
    start(300);
    const release = deps.hold();

    const first = call("wake_machine", { machine: "dev" });
    const firstAdd = call("add_project", { machine: "dev", repo: "octocat/app" });
    const firstCreate = call("create_machine", { name: "new", size: "small" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    for (const [name, args, text] of [
      ["wake_machine", { machine: "dev", force: true }, "Still waking dev. Call list_machines to see when it is awake and how the wake ended."],
      ["add_project", { machine: "dev", repo: "octocat/app" }, "Still adding octocat/app to dev. A clone can take several minutes. Call list_machines to see how the add ended."],
      ["create_machine", { name: "new" }, "Still creating new. Call list_machines to see when it is awake and how the create ended."],
    ] as const) {
      const started = Date.now();
      const answer = await call(name, args);
      expect({ name, answer, fast: Date.now() - started < 150 }).toEqual({ name, answer: { isError: false, text }, fast: true });
    }

    // A different tool on the same machine reaches the local API, which refuses it while the wake runs.
    const sleep = await call("sleep_machine", { machine: "dev" });
    expect(sleep.isError).toBe(true);

    await Promise.all([first, firstAdd, firstCreate]);
    release();
    await until(() => logs.length === 3);
    expect(projectsDaemon.addCalls).toBe(1);
    expect(deps.runtime.list().map((m) => m.name).sort()).toEqual(["dev", "new"]);

    // Once the calls end, the same tool runs again.
    const resize = await call("resize_machine", { machine: "dev", size: "large" });
    expect(resize.text).toContain("Resized dev to large.");
  });

  test("a second resize waits for the first, while a second sleep and a create of another machine reach the local API", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.create({ name: "two", size: "small" });
    start(300);
    const release = deps.hold();

    const firstResize = call("resize_machine", { machine: "dev", size: "large" });
    const firstSleep = call("sleep_machine", { machine: "two" });
    const firstCreate = call("create_machine", { name: "new" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    let started = Date.now();
    expect(await call("resize_machine", { machine: "dev", size: "large" })).toEqual({
      isError: false,
      text: "Still resizing dev. Call list_machines to see its size and how the resize ended.",
    });
    expect(Date.now() - started).toBeLessThan(150);

    // A second sleep isn't held back here. It reaches the runtime, which either refuses it or
    // holds it with the first, so it doesn't answer at once.
    started = Date.now();
    const secondSleep = await call("sleep_machine", { machine: "two" });
    expect(secondSleep.isError || Date.now() - started >= 250).toBe(true);

    // A create of another machine starts its own call, which the gate holds past the wait.
    started = Date.now();
    const other = await call("create_machine", { name: "other" });
    expect(other.text).toBe("Still creating other. Call list_machines to see when it is awake and how the create ended.");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);

    await Promise.all([firstResize, firstSleep, firstCreate]);
    release();
    await until(() => logs.length === 4);
    expect(deps.runtime.list().map((m) => m.name).sort()).toEqual(["dev", "new", "other", "two"]);
  });

  test("an earlier background result comes before a still-running answer, and list_machines finds a result kept under an id", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.sleep("dev");
    const id = deps.runtime.get("dev").id;
    start(50);
    deps.setBudgetBlock(true);
    let release = deps.hold();
    await call("wake_machine", { machine: id });
    release();
    await until(() => logs.length === 1);
    expect(logs[0]).toStartWith(`mcp: wake_machine on ${id} ended in the background with an error:`);

    const listed = JSON.parse((await call("list_machines")).text).machines;
    expect(listed[0].lastBackgroundCall).toMatchObject({ tool: "wake_machine", ok: false });

    deps.setBudgetBlock(false);
    release = deps.hold();
    const again = await call("wake_machine", { machine: id });
    expect(again.text).toStartWith(`Earlier, wake_machine on ${id} ran in the background and failed at 2026-12-06T12:00:00.000Z: `);
    expect(again.text).toEndWith(`\n\nStill waking ${id}. Call list_machines to see when it is awake and how the wake ended.`);
    release();
    await until(() => logs.length === 2);
  });

  test("a client that disconnects during a call doesn't stop the call", async () => {
    start(10_000);
    const release = deps.hold();
    const aborter = new AbortController();
    const pending = fetch(url(), {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_machine", arguments: { name: "dev" } } }),
      signal: aborter.signal,
    }).catch((err: Error) => err.name);
    await new Promise((resolve) => setTimeout(resolve, 30));
    aborter.abort();
    expect(await pending).toBe("AbortError");
    release();
    await until(() => deps.runtime.list().some((m) => m.name === "dev" && m.power === "running"));
  });

  test("a call by name and a call by id are the same machine for the running guard and the background notice", async () => {
    await deps.runtime.create({ name: "dev", size: "small" });
    await deps.runtime.sleep("dev");
    const id = deps.runtime.get("dev").id;
    start(50);
    const release = deps.hold();
    expect((await call("wake_machine", { machine: "dev" })).text).toBe(
      "Still waking dev. Call list_machines to see when it is awake and how the wake ended.",
    );
    const started = Date.now();
    expect((await call("wake_machine", { machine: id })).text).toBe(
      `Still waking ${id}. Call list_machines to see when it is awake and how the wake ended.`,
    );
    expect(Date.now() - started).toBeLessThan(40);
    release();
    await until(() => logs.length === 1);
    expect(logs[0]).toStartWith("mcp: wake_machine on dev ended in the background ok: Woke dev.");

    const slept = await call("sleep_machine", { machine: id });
    expect(slept.text).toStartWith(
      "Earlier, wake_machine on dev ran in the background and succeeded at 2026-12-06T12:00:00.000Z: Woke dev.",
    );
  });

  test("a failed background create is dropped by list_machines and by a delete, so a new machine of that name starts clean", async () => {
    start(50);
    deps.setBudgetBlock(true);
    let release = deps.hold();
    await call("create_machine", { name: "dev" });
    release();
    await until(() => logs.length === 1);
    expect(logs[0]).toStartWith("mcp: create_machine on dev ended in the background with an error:");

    // No machine is named dev, so list_machines reports the result once, then drops it.
    expect(JSON.parse((await call("list_machines")).text)).toEqual({
      machines: [],
      endedBackgroundCalls: [
        {
          tool: "create_machine",
          name: "dev",
          endedAt: "2026-12-06T12:00:00.000Z",
          ok: false,
          message:
            "The $20.00 monthly budget is reached, with $21.00 spent this month. Call create_machine with force true to create dev anyway.",
        },
      ],
    });
    expect(JSON.parse((await call("list_machines")).text)).toEqual({ machines: [] });
    deps.setBudgetBlock(false);
    await deps.runtime.create({ name: "dev", size: "small" });
    const again = JSON.parse((await call("list_machines")).text);
    expect(again.machines[0].lastBackgroundCall).toBeUndefined();
    expect(again.endedBackgroundCalls).toBeUndefined();

    // A call by id finds a failed create kept under the name, and the delete drops what is left.
    deps.setBudgetBlock(true);
    release = deps.hold();
    await call("create_machine", { name: "two" });
    release();
    await until(() => logs.length === 2);
    deps.setBudgetBlock(false);
    await deps.runtime.create({ name: "two", size: "small" });
    const twoId = deps.runtime.get("two").id;
    const deleted = (await call("delete_machine", { machine: twoId })).text;
    expect(deleted).toStartWith("Earlier, create_machine on two ran in the background and failed at 2026-12-06T12:00:00.000Z: The $20.00");
    expect(deleted).toEndWith(`\n\nDeleted ${twoId}.`);
    await deps.runtime.create({ name: "two", size: "small" });
    const listed = JSON.parse((await call("list_machines")).text).machines as Array<Record<string, any>>;
    expect(listed.find((m) => m.name === "two")!.lastBackgroundCall).toBeUndefined();
  });

  test("a batch starts its calls together and answers them all within one wait", async () => {
    start(300);
    const release = deps.hold();
    const started = Date.now();
    const res = await post([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_machine", arguments: { name: "one" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_machine", arguments: { name: "two" } } },
    ]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(550);
    expect(res.body!.map((a: Record<string, any>) => [a.id, a.result.content[0].text])).toEqual([
      [1, "Still creating one. Call list_machines to see when it is awake and how the create ended."],
      [2, "Still creating two. Call list_machines to see when it is awake and how the create ended."],
    ]);
    release();
    await until(() => logs.length === 2);
  });
});


describe("McpServer on its own", () => {
  test("an unexpected failure answers -32603 internal error and logs only the error's type", async () => {
    const logs: string[] = [];
    const mcp = new McpServer({
      callApi: async () => {
        throw new TypeError(`boom while holding ${TOKEN}`);
      },
      log: (line) => logs.push(line),
    });
    const res = await mcp.handle(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_machines" } }),
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "internal error" } });
    expect(logs).toEqual(["mcp: internal error (TypeError)"]);
  });

  test("only sleep_machine adds the call-again hint to a busy answer, with a period between", async () => {
    const mcp = new McpServer({
      callApi: async () => ({ status: 409, body: { error: "busy", message: "machine dev is starting" } }),
    });
    const text = async (name: string, args: Record<string, unknown>) => {
      const res = await mcp.handle(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        }),
      );
      const answer = (await res.json()) as { result: { content: { text: string }[] } };
      return answer.result.content[0]!.text;
    };
    expect(await text("sleep_machine", { machine: "dev" })).toBe("machine dev is starting. Call sleep_machine again in a minute.");
    expect(await text("resize_machine", { machine: "dev", size: "large" })).toBe("machine dev is starting");
  });

  async function toolCall(mcp: McpServer, name: string, args: Record<string, unknown> = {}) {
    const res = await mcp.handle(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const answer = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    return { isError: answer.result.isError, text: answer.result.content[0]!.text };
  }

  async function settle(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(check()).toBe(true);
  }

  test("a background call that throws after the wait is kept as an internal error and logs only the error's type", async () => {
    const logs: string[] = [];
    const mcp = new McpServer({
      waitMs: 20,
      log: (line) => logs.push(line),
      callApi: async (method, path) => {
        if (method === "GET" && path === "/machines/dev") {
          return { status: 200, body: { id: "m_1", name: "dev" } };
        }
        if (method === "GET") {
          return { status: 200, body: { machines: [{ id: "m_1", name: "dev" }] } };
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
        throw new TypeError(`boom while holding ${TOKEN}`);
      },
    });
    expect((await toolCall(mcp, "wake_machine", { machine: "dev" })).text).toStartWith("Still waking dev.");
    await settle(() => logs.length === 1);
    expect(logs).toEqual(["mcp: wake_machine on dev ended in the background with an internal error (TypeError)"]);
    const listed = JSON.parse((await toolCall(mcp, "list_machines")).text);
    expect(listed.machines[0].lastBackgroundCall).toEqual({
      tool: "wake_machine",
      endedAt: expect.any(String),
      ok: false,
      message: "internal error",
    });
  });

  test("a result for a machine that left the list names it as the call did", async () => {
    let listed: Record<string, unknown>[] = [];
    const mcp = new McpServer({
      waitMs: 1,
      clock: () => Date.UTC(2026, 11, 6, 12, 0, 0),
      callApi: async (method, path) => {
        if (method === "GET" && path === "/machines/dev") {
          return { status: 200, body: { id: "m_1", name: "dev" } };
        }
        if (method === "GET") {
          return { status: 200, body: { machines: listed } };
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { status: 200, body: { name: "dev", power: "running", size: "small", localUrl: "http://127.0.0.1:4773" } };
      },
    });
    await toolCall(mcp, "wake_machine", { machine: "dev" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(JSON.parse((await toolCall(mcp, "list_machines")).text).endedBackgroundCalls).toEqual([
      { tool: "wake_machine", name: "dev", endedAt: "2026-12-06T12:00:00.000Z", ok: true, message: "Woke dev. It is awake at size small. T3 Code reaches it at http://127.0.0.1:4773." },
    ]);
  });

  test("the background results keep the 100 newest machines", async () => {
    const names = Array.from({ length: 101 }, (_, i) => `m${i}`);
    const mcp = new McpServer({
      waitMs: 1,
      callApi: async (method, path) => {
        if (method === "GET" && path.startsWith("/machines/")) {
          const name = path.slice("/machines/".length);
          return { status: 200, body: { id: `m_${name}`, name } };
        }
        if (method === "GET") {
          return { status: 200, body: { machines: names.map((name) => ({ id: `m_${name}`, name })) } };
        }
        await new Promise((resolve) => setTimeout(resolve, 4));
        return { status: 200, body: { name: path.split("/")[2], power: "running", size: "small" } };
      },
    });
    for (const name of names) {
      await toolCall(mcp, "wake_machine", { machine: name });
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    const listed = JSON.parse((await toolCall(mcp, "list_machines")).text).machines as Array<Record<string, any>>;
    expect(listed[0].lastBackgroundCall).toBeUndefined();
    expect(listed[1].lastBackgroundCall.tool).toBe("wake_machine");
    expect(listed[100].lastBackgroundCall.tool).toBe("wake_machine");
  });

  test("a delete that ends after a create of that name failed drops the create's result", async () => {
    let releaseCreate!: () => void;
    let releaseDelete!: () => void;
    const createHeld = new Promise<void>((resolve) => (releaseCreate = resolve));
    const deleteHeld = new Promise<void>((resolve) => (releaseDelete = resolve));
    let createAnswer: { status: number; body: Record<string, unknown> } = {
      status: 409,
      body: { error: "name_taken", message: "a machine named dev already exists" },
    };
    const mcp = new McpServer({
      waitMs: 10,
      callApi: async (method, path) => {
        if (method === "GET") {
          return { status: 200, body: { id: "m_1", name: "dev" } };
        }
        if (method === "POST" && path === "/machines") {
          await createHeld;
          return createAnswer;
        }
        await deleteHeld;
        return { status: 200, body: {} };
      },
    });
    expect((await toolCall(mcp, "create_machine", { name: "dev" })).text).toStartWith("Still creating dev.");
    expect((await toolCall(mcp, "delete_machine", { machine: "dev" })).text).toStartWith("Still deleting dev.");
    releaseCreate();
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseDelete();
    await new Promise((resolve) => setTimeout(resolve, 10));

    createAnswer = { status: 201, body: { id: "m_2", name: "dev", power: "running", size: "small" } };
    expect((await toolCall(mcp, "create_machine", { name: "dev" })).text).toStartWith("Created dev.");
  });

  test("a machine whose result is kept again moves to the newest end, so the cap drops another one", async () => {
    let releaseResize!: () => void;
    const resizeHeld = new Promise<void>((resolve) => (releaseResize = resolve));
    const names = Array.from({ length: 101 }, (_, i) => `m${i}`);
    const mcp = new McpServer({
      waitMs: 1,
      callApi: async (method, path) => {
        if (method === "GET" && path.startsWith("/machines/")) {
          const name = path.slice("/machines/".length);
          return { status: 200, body: { id: `m_${name}`, name } };
        }
        if (method === "GET") {
          return { status: 200, body: { machines: names.map((name) => ({ id: `m_${name}`, name })) } };
        }
        if (path.endsWith("/resize")) {
          await resizeHeld;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 4));
        }
        return { status: 200, body: { name: path.split("/")[2], power: "running", size: "small" } };
      },
    });
    // m0's resize runs while its wake ends, so its result is kept twice with no call between.
    await toolCall(mcp, "resize_machine", { machine: "m0", size: "large" });
    for (const name of names.slice(0, 100)) {
      await toolCall(mcp, "wake_machine", { machine: name });
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    releaseResize();
    await new Promise((resolve) => setTimeout(resolve, 8));
    await toolCall(mcp, "wake_machine", { machine: "m100" });
    await new Promise((resolve) => setTimeout(resolve, 8));
    const listed = JSON.parse((await toolCall(mcp, "list_machines")).text).machines as Array<Record<string, any>>;
    expect(listed[0].lastBackgroundCall.tool).toBe("resize_machine");
    expect(listed[1].lastBackgroundCall).toBeUndefined();
    expect(listed[100].lastBackgroundCall.tool).toBe("wake_machine");
  });

  test("add_project puts one period before its hint, and names the error when there is no message", async () => {
    let answer: Record<string, unknown> = {};
    const mcp = new McpServer({ callApi: async () => ({ status: 502, body: answer }) });
    answer = { error: "clone_failed", message: "the clone failed.", cloneStarted: true };
    expect((await toolCall(mcp, "add_project", { machine: "dev", repo: "octocat/app" })).text).toBe(
      "the clone failed. Call add_project again with the same arguments to try again.",
    );
    answer = { error: "clone_failed", message: "the clone failed", cloneStarted: true };
    expect((await toolCall(mcp, "add_project", { machine: "dev", repo: "octocat/app" })).text).toBe(
      "the clone failed. Call add_project again with the same arguments to try again.",
    );
    answer = { error: "odd_failure" };
    expect((await toolCall(mcp, "add_project", { machine: "dev", repo: "octocat/app" })).text).toBe("add_project failed: odd_failure");
  });
});

