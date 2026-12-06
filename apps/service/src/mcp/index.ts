/**
 * The MCP server agents on the laptop use to manage machines (implementation.md §8.3). It speaks
 * Streamable HTTP in its stateless form: each POST to /mcp carries one JSON-RPC message and gets
 * one JSON answer, with no SSE stream and no session. Every tool calls the local API.
 */
import { BodyTooLargeError, readBodyText } from "../api/body.ts";
import { budgetReachedSentence, withSentence } from "../messages.ts";
import { TOOLS, toolList, type ToolSpec } from "./tools.ts";

/** Protocol versions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
/** The version offered when a client asks for one this server doesn't speak. */
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const INSTRUCTIONS =
  "t3modal runs the user's cloud machines for T3 Code on Modal. A machine sleeps when no agent works " +
  "and wakes when used. The user pays for the time it is awake, within a monthly budget. " +
  "Address a machine by its name or id from list_machines.";

/** One call to the local API, answered with its status and JSON body. */
export type LocalApiCall = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: Record<string, unknown> }>;

export type McpServerOptions = {
  callApi: LocalApiCall;
  log?: (line: string) => void;
};

type JsonRpcId = string | number | null;
type JsonRpcError = { code: number; message: string };
type RpcAnswer = { result: Record<string, unknown> } | { error: JsonRpcError };

const INVALID_REQUEST: JsonRpcError = { code: -32600, message: "invalid request" };

export class McpServer {
  private readonly opts: McpServerOptions;
  private readonly log: (line: string) => void;

  constructor(opts: McpServerOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
  }

  /** Answers one HTTP request to /mcp. The Origin, Host and token checks have already passed. */
  async handle(req: Request): Promise<Response> {
    try {
      return await this.answerRequest(req);
    } catch (err) {
      // The type only, since a message could repeat what the request carried.
      this.log(`mcp: internal error (${err instanceof Error ? err.name : typeof err})`);
      return rpcError(null, { code: -32603, message: "internal error" }, 500);
    }
  }

  private async answerRequest(req: Request): Promise<Response> {
    if (req.method !== "POST") {
      // This server opens no SSE stream and keeps no session to end.
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const version = req.headers.get("mcp-protocol-version");
    if (version !== null && !(PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
      return rpcError(null, { code: -32600, message: "unsupported MCP protocol version" }, 400);
    }
    let text: string;
    try {
      text = await readBodyText(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return rpcError(null, { code: -32600, message: err.message }, 400);
      }
      throw err;
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return rpcError(null, { code: -32700, message: "parse error" }, 400);
    }

    if (Array.isArray(message)) {
      // 2025-03-26 allows batches, and a request with no version header is taken to be 2025-03-26.
      if (version !== null && version !== "2025-03-26") {
        return rpcError(null, { code: -32600, message: "batches need protocol version 2025-03-26" }, 400);
      }
      if (message.length === 0) {
        return rpcError(null, INVALID_REQUEST, 400);
      }
      const answers: Record<string, unknown>[] = [];
      for (const item of message) {
        const answer = await this.answerMessage(item);
        if (answer !== null) {
          answers.push(answer);
        }
      }
      return answers.length === 0 ? new Response(null, { status: 202 }) : json(200, answers);
    }

    const answer = await this.answerMessage(message);
    if (answer === null) {
      return new Response(null, { status: 202 });
    }
    const invalid = (answer.error as JsonRpcError | undefined)?.code === INVALID_REQUEST.code;
    return json(invalid ? 400 : 200, answer);
  }

  /** The JSON-RPC answer to one message, or null for a notification or a client's reply. */
  private async answerMessage(message: unknown): Promise<Record<string, unknown> | null> {
    if (!isObject(message) || message.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: null, error: INVALID_REQUEST };
    }
    if (!("id" in message)) {
      return null;
    }
    if (typeof message.method !== "string" && ("result" in message || "error" in message)) {
      // A reply to a request this server never sends.
      return null;
    }
    if (!isId(message.id)) {
      return { jsonrpc: "2.0", id: null, error: INVALID_REQUEST };
    }
    const id = message.id;
    if (typeof message.method !== "string") {
      return { jsonrpc: "2.0", id, error: INVALID_REQUEST };
    }
    const answer = await this.dispatch(message.method, message.params);
    if ("error" in answer) {
      return { jsonrpc: "2.0", id, error: answer.error };
    }
    return { jsonrpc: "2.0", id, result: answer.result };
  }

  private async dispatch(method: string, params: unknown): Promise<RpcAnswer> {
    if (method === "initialize") {
      return { result: initialize(params) };
    }
    if (method === "ping") {
      return { result: {} };
    }
    if (method === "tools/list") {
      return { result: { tools: toolList() } };
    }
    if (method === "tools/call") {
      return this.callTool(params);
    }
    return { error: { code: -32601, message: "unknown method" } };
  }

  private async callTool(params: unknown): Promise<RpcAnswer> {
    const name = isObject(params) ? params.name : undefined;
    const tool = TOOLS.find((t) => t.name === name);
    if (tool === undefined) {
      const known = typeof name === "string" && isPlainName(name);
      return { error: { code: -32602, message: known ? `unknown tool ${name}` : "unknown tool" } };
    }
    const raw = isObject(params) ? params.arguments : undefined;
    if (raw !== undefined && !isObject(raw)) {
      return { result: toolResult("arguments must be an object", true) };
    }
    const args = raw ?? {};
    const problem = argumentProblem(tool, args);
    if (problem !== null) {
      return { result: toolResult(problem, true) };
    }
    const request = apiRequest(tool.name, args);
    const answer = await this.opts.callApi(request.method, request.path, request.body);
    // The local API answers 2xx on success and 4xx or 5xx otherwise.
    const ok = answer.status < 300;
    const text = ok ? successText(tool.name, args, answer.body) : errorText(tool.name, args, answer.body);
    // The local API has already removed its token from any message.
    return { result: toolResult(text, !ok) };
  }
}

/** Why arguments don't fit a tool's schema, or null when they do. Never quotes a value. */
function argumentProblem(tool: ToolSpec, args: Record<string, unknown>): string | null {
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(tool.properties, key)) {
      return isPlainName(key) ? `${tool.name} takes no argument ${key}` : `${tool.name} takes no argument with that name`;
    }
  }
  for (const key of tool.required) {
    if (args[key] === undefined) {
      return `${key} is required`;
    }
  }
  for (const [key, spec] of Object.entries(tool.properties)) {
    const value = args[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== spec.type) {
      return `${key} must be a ${spec.type}`;
    }
    if (spec.enum !== undefined && !spec.enum.includes(value as string)) {
      return `${key} must be one of ${spec.enum.slice(0, -1).join(", ")} or ${spec.enum.at(-1)}`;
    }
    if (spec.pattern !== undefined && !new RegExp(spec.pattern).test(value as string)) {
      return spec.patternProblem!;
    }
  }
  return null;
}

type ApiRequest = { method: string; path: string; body?: unknown };

/** The local API call a tool makes. Arguments have passed the tool's schema. */
function apiRequest(tool: string, args: Record<string, unknown>): ApiRequest {
  // The machine passed its pattern, so it needs no encoding.
  const machine = `/machines/${args.machine}`;
  switch (tool) {
    case "create_machine":
      return { method: "POST", path: "/machines", body: { name: args.name, size: args.size, force: args.force } };
    case "wake_machine":
      return { method: "POST", path: `${machine}/wake`, body: { force: args.force } };
    case "sleep_machine":
      return { method: "POST", path: `${machine}/sleep` };
    case "resize_machine":
      return { method: "POST", path: `${machine}/resize`, body: { size: args.size } };
    case "delete_machine":
      return { method: "DELETE", path: machine, body: { anyway: args.discard === true } };
    default:
      return { method: "GET", path: "/machines?refresh=1" };
  }
}

/** What a tool says when the local API answered 2xx. */
function successText(tool: string, args: Record<string, unknown>, body: Record<string, unknown>): string {
  const view = `${describeMachine(body)}\n${JSON.stringify(body)}`;
  switch (tool) {
    case "create_machine":
      return `Created ${body.name}. ${view}`;
    case "wake_machine":
      return `Woke ${body.name}. ${view}`;
    case "sleep_machine":
      return `Put ${body.name} to sleep. ${view}`;
    case "resize_machine": {
      const skipped = typeof body.wakeSkipped === "string" ? ` ${wakeSkippedText(body.wakeSkipped)}` : "";
      return `Resized ${body.name} to ${args.size}. ${describeMachine(body)}${skipped}\n${JSON.stringify(body)}`;
    }
    case "delete_machine":
      return `Deleted ${args.machine}.`;
    default:
      return JSON.stringify(body);
  }
}

/** The glossary's words for a machine's power state. */
const POWER_WORDS: Record<string, string> = {
  running: "awake",
  standby: "awake in standby",
  starting: "waking",
  stopping: "going to sleep",
  stopped: "asleep",
};

/** Two sentences on a machine's state, from its view. */
function describeMachine(view: Record<string, unknown>): string {
  const power = POWER_WORDS[String(view.power)] ?? String(view.power);
  const pending = typeof view.pendingSize === "string" ? `, and takes size ${view.pendingSize} at its next wake` : "";
  return `It is ${power} at size ${view.size}${pending}. T3 Code reaches it at ${view.localUrl}.`;
}

/** Why a resize didn't wake the machine onto its new size, and what the agent can do. */
function wakeSkippedText(reason: string): string {
  if (reason === "budget_exceeded") {
    return "The wake onto the new size was skipped because the monthly budget is reached. Call wake_machine with force true to wake it anyway.";
  }
  if (reason === "too_soon") {
    return "The wake onto the new size was skipped because the machine woke less than 10 minutes ago. Call wake_machine when it is needed.";
  }
  return `The wake onto the new size was skipped (${reason}). Call wake_machine when it is needed.`;
}

/** What a tool says when the local API refused, with the hint an agent can act on. */
function errorText(tool: string, args: Record<string, unknown>, body: Record<string, unknown>): string {
  if (body.error === "budget_exceeded") {
    const verb = tool === "create_machine" ? "create" : "wake";
    const name = tool === "create_machine" ? args.name : args.machine;
    const sentence = budgetReachedSentence(Number(body.monthlyUsd), Number(body.spentUsd));
    return `${sentence} Call ${tool} with force true to ${verb} ${name} anyway.`;
  }
  if (tool === "sleep_machine" && (body.error === "busy" || body.error === "sleep_cancelled")) {
    return withSentence(String(body.message), "Call sleep_machine again in a minute.");
  }
  if (body.error === "agent_working") {
    return (
      `An agent is working on ${args.machine}, or t3modal could not check. ` +
      "Call delete_machine with discard true to delete it anyway and lose that work."
    );
  }
  return typeof body.message === "string" ? body.message : `${tool} failed: ${body.error}`;
}

function toolResult(text: string, isError: boolean): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError };
}

/** True for a name fit to repeat in an error, made only of the characters tool and argument names use. */
function isPlainName(name: string): boolean {
  return /^[a-z_]{1,40}$/.test(name);
}

/** A request id this server answers: a string or an integer. */
function isId(value: unknown): value is string | number {
  return typeof value === "string" || Number.isInteger(value);
}

function initialize(params: unknown): Record<string, unknown> {
  const asked = isObject(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
  const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : DEFAULT_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "t3modal", version: "0.1.0" },
    instructions: INSTRUCTIONS,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(id: JsonRpcId, error: JsonRpcError, status = 200): Response {
  return json(status, { jsonrpc: "2.0", id, error });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
