import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFakeDeps } from "../api/fake-deps.ts";
import { startLocalApi, type LocalApiServer } from "../api/index.ts";
import { McpServer } from "./index.ts";

const TOKEN = "mcp-test-api-token-0123456789";

type RpcAnswer = { status: number; body: Record<string, any> | null; headers: Headers };

describe("MCP server", () => {
  let dir: string;
  let server: LocalApiServer | null = null;
  let deps: ReturnType<typeof makeFakeDeps>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-mcp-"));
    deps = makeFakeDeps(dir);
    server = startLocalApi({ runtime: deps.runtime, apiToken: TOKEN, port: 0 });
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

  test("tools/list names the machine tools with their input schemas", async () => {
    const answer = await rpc("tools/list");
    const tools = answer.result.tools as Array<Record<string, any>>;
    expect(tools.map((t) => t.name)).toEqual([
      "list_machines",
      "create_machine",
      "wake_machine",
      "sleep_machine",
      "resize_machine",
      "delete_machine",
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
    expect(created.text.split("\n")[0]).toBe(`Created dev. It is awake at size large. T3 Code reaches it at http://127.0.0.1:${deps.runtime.get("dev").port}.`);
    expect(JSON.parse(created.text.split("\n").slice(1).join("\n"))).toMatchObject({ name: "dev", size: "large", power: "running" });
    expect(created.text).not.toContain("secret-connect");

    deps.setBudgetBlock(true);
    const forced = await call("create_machine", { name: "big", force: true });
    expect(forced.isError).toBe(false);
    expect(deps.runtime.get("big").size).toBe("default");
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
});
