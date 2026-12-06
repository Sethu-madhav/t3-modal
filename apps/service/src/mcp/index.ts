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
  /** How long a tool call waits before it answers "still running" and goes on in the background. */
  waitMs?: number;
  log?: (line: string) => void;
  clock?: () => number;
};

/**
 * How long a tool call waits for its answer. Codex gives up on a tool call after 60 s, and
 * Claude Code's idle window for HTTP servers is 5 minutes.
 */
export const DEFAULT_WAIT_MS = 40_000;

/** Tools that don't start a second call while the same tool still runs for the same machine. */
const ONE_AT_A_TIME = new Set(["create_machine", "wake_machine", "resize_machine", "add_project"]);

/** How a tool call ended. text is what the tool says, already free of secrets. */
type Outcome = { ok: boolean; text: string };

/** How the last call that outlasted its wait ended, kept for the machine it was about. */
type BackgroundResult = { tool: string; endedAt: string; ok: boolean; message: string };

/** A kept result, and the machine as the agent named it in that call. */
type KeptResult = { label: string; result: BackgroundResult };

/** The most machines whose last background result is kept. The oldest goes first. */
const MAX_KEPT_RESULTS = 100;

/**
 * The machine a call is about. key is its id when the local API knows it, and the name a create
 * gives otherwise. name is its name when known. label is what the agent called it.
 */
type MachineRef = { key: string; name: string; label: string };

/** Ends when a request's wait runs out. One request, a batch included, shares one. */
type Deadline = { reached: Promise<null>; clear: () => void };

type JsonRpcId = string | number | null;
type JsonRpcError = { code: number; message: string };
type RpcAnswer = { result: Record<string, unknown> } | { error: JsonRpcError };

const INVALID_REQUEST: JsonRpcError = { code: -32600, message: "invalid request" };

export class McpServer {
  private readonly callApi: LocalApiCall;
  private readonly waitMs: number;
  private readonly log: (line: string) => void;
  private readonly clock: () => number;
  /** "tool key" for each call still running. */
  private readonly running = new Set<string>();
  /** The last background result per machine key, until a tool call on that machine reports it. */
  private readonly background = new Map<string, KeptResult>();

  constructor(opts: McpServerOptions) {
    this.callApi = opts.callApi;
    this.waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
    this.log = opts.log ?? (() => {});
    this.clock = opts.clock ?? (() => Date.now());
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
      const deadline = this.deadline();
      try {
        const all = await Promise.all(message.map((item) => this.answerMessage(item, deadline)));
        const answers = all.filter((answer) => answer !== null);
        return answers.length === 0 ? new Response(null, { status: 202 }) : json(200, answers);
      } finally {
        deadline.clear();
      }
    }

    const deadline = this.deadline();
    let answer: Record<string, unknown> | null;
    try {
      answer = await this.answerMessage(message, deadline);
    } finally {
      deadline.clear();
    }
    if (answer === null) {
      return new Response(null, { status: 202 });
    }
    const invalid = (answer.error as JsonRpcError | undefined)?.code === INVALID_REQUEST.code;
    return json(invalid ? 400 : 200, answer);
  }

  private deadline(): Deadline {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reached = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.waitMs);
    });
    return { reached, clear: () => clearTimeout(timer) };
  }

  /** The JSON-RPC answer to one message, or null for a notification or a client's reply. */
  private async answerMessage(message: unknown, deadline: Deadline): Promise<Record<string, unknown> | null> {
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
    const answer = await this.dispatch(message.method, message.params, deadline);
    if ("error" in answer) {
      return { jsonrpc: "2.0", id, error: answer.error };
    }
    return { jsonrpc: "2.0", id, result: answer.result };
  }

  private async dispatch(method: string, params: unknown, deadline: Deadline): Promise<RpcAnswer> {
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
      return this.callTool(params, deadline);
    }
    return { error: { code: -32601, message: "unknown method" } };
  }

  private async callTool(params: unknown, deadline: Deadline): Promise<RpcAnswer> {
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
    const machine = await this.machineRef(tool.name, args);
    const runKey = `${tool.name} ${machine.key}`;
    if (ONE_AT_A_TIME.has(tool.name) && this.running.has(runKey)) {
      return { result: toolResult(stillRunningText(tool.name, args), false) };
    }
    const earlier = this.takeBackgroundNotice(machine);

    this.running.add(runKey);
    const outcome = this.run(tool.name, args, machine).finally(() => this.running.delete(runKey));
    const first = await Promise.race([outcome, deadline.reached]);
    if (first !== null) {
      return { result: toolResult(earlier + first.text, !first.ok) };
    }
    void outcome.then(
      (ended) => this.recordBackground(tool.name, machine, ended),
      (err: unknown) => {
        // The type only, since a message could repeat what the request carried.
        const type = err instanceof Error ? err.name : typeof err;
        this.keep(tool.name, machine, { ok: false, text: "internal error" }, `with an internal error (${type})`);
      },
    );
    return { result: toolResult(earlier + stillRunningText(tool.name, args), false) };
  }

  /** The machine a call is about. A name and an id of one machine give the same key. */
  private async machineRef(tool: string, args: Record<string, unknown>): Promise<MachineRef> {
    if (tool === "list_machines") {
      return { key: "", name: "", label: "" };
    }
    if (tool === "create_machine") {
      const name = String(args.name);
      return { key: name, name, label: name };
    }
    const label = String(args.machine);
    // The machine passed its pattern, so it needs no encoding.
    const found = await this.callApi("GET", `/machines/${label}`);
    if (found.status === 200 && typeof found.body.id === "string") {
      return { key: found.body.id, name: String(found.body.name), label };
    }
    return { key: label, name: label, label };
  }

  /** Calls the local API for a tool and words its answer. */
  private async run(tool: string, args: Record<string, unknown>, machine: MachineRef): Promise<Outcome> {
    const request = apiRequest(tool, args);
    const answer = await this.callApi(request.method, request.path, request.body);
    // The local API answers 2xx on success and 4xx or 5xx otherwise.
    const ok = answer.status < 300;
    // The local API has already removed its token and any .env from the answer.
    if (!ok) {
      return { ok, text: errorText(tool, args, answer.body) };
    }
    if (tool === "list_machines") {
      const machines = answer.body.machines as Record<string, unknown>[];
      const ended = this.takeEndedElsewhere(machines);
      const listed = { machines: this.withBackground(machines), ...(ended.length > 0 ? { endedBackgroundCalls: ended } : {}) };
      return { ok, text: JSON.stringify(listed) };
    }
    if (tool === "delete_machine") {
      // A new machine may take the name, and must not hear about this one.
      this.background.delete(machine.key);
      this.background.delete(machine.name);
    }
    return { ok, text: successText(tool, args, answer.body) };
  }

  private recordBackground(tool: string, machine: MachineRef, ended: Outcome): void {
    const message = firstLine(ended.text);
    this.keep(tool, machine, ended, `${ended.ok ? "ok" : "with an error"}: ${message}`);
  }

  /** Keeps a background result under the machine's key, and logs how it ended. */
  private keep(tool: string, machine: MachineRef, ended: Outcome, how: string): void {
    const message = firstLine(ended.text);
    const endedAt = new Date(this.clock()).toISOString();
    // Set again at the end of the map's order, so the oldest entry is always first.
    this.background.delete(machine.key);
    this.background.set(machine.key, { label: machine.label, result: { tool, endedAt, ok: ended.ok, message } });
    for (const oldest of this.background.keys()) {
      if (this.background.size <= MAX_KEPT_RESULTS) {
        break;
      }
      this.background.delete(oldest);
    }
    this.log(`mcp: ${tool} on ${machine.label} ended in the background ${how}`);
  }

  /**
   * The sentence that reports a machine's last background result, which it then forgets. A create
   * keeps its result under the name, so that is the second place to look.
   */
  private takeBackgroundNotice(machine: MachineRef): string {
    const key = this.background.has(machine.key) ? machine.key : machine.name;
    const kept = this.background.get(key);
    if (kept === undefined) {
      return "";
    }
    this.background.delete(key);
    const { result } = kept;
    const how = result.ok ? "succeeded" : "failed";
    return `Earlier, ${result.tool} on ${kept.label} ran in the background and ${how} at ${result.endedAt}: ${result.message}\n\n`;
  }

  /**
   * The results kept for machines the list doesn't hold, which it then forgets. In practice that
   * is a create that failed in the background, so its machine never existed.
   */
  private takeEndedElsewhere(machines: Record<string, unknown>[]): Record<string, unknown>[] {
    const known = new Set(machines.flatMap((view) => [String(view.id), String(view.name)]));
    const ended: Record<string, unknown>[] = [];
    for (const [key, kept] of [...this.background.entries()]) {
      if (!known.has(key)) {
        this.background.delete(key);
        const { tool, ...rest } = kept.result;
        ended.push({ tool, name: kept.label, ...rest });
      }
    }
    return ended;
  }

  /** The machines with each one's last background result, found by id, or by name for a create. */
  private withBackground(machines: Record<string, unknown>[]): Record<string, unknown>[] {
    return machines.map((view) => {
      const kept = this.background.get(String(view.id)) ?? this.background.get(String(view.name));
      return kept === undefined ? view : { ...view, lastBackgroundCall: kept.result };
    });
  }
}

/** What a call that outlasted its wait says, and how the agent learns how it ended. */
function stillRunningText(tool: string, args: Record<string, unknown>): string {
  const m = args.machine;
  switch (tool) {
    case "create_machine":
      return `Still creating ${args.name}. Call list_machines to see when it is awake and how the create ended.`;
    case "wake_machine":
      return `Still waking ${m}. Call list_machines to see when it is awake and how the wake ended.`;
    case "sleep_machine":
      return `Still putting ${m} to sleep. Call list_machines to see when it is asleep and how the sleep ended.`;
    case "resize_machine":
      return `Still resizing ${m}. Call list_machines to see its size and how the resize ended.`;
    case "delete_machine":
      return `Still deleting ${m}. Call list_machines to see when it is gone.`;
    case "add_project":
      return `Still adding ${args.repo} to ${m}. A clone can take several minutes. Call list_machines to see how the add ended.`;
    default:
      return "Still listing the machines. Call list_machines again.";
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
    case "add_project":
      return { method: "POST", path: `${machine}/projects`, body: { repo: args.repo, env: args.env } };
    default:
      return { method: "GET", path: "/machines?refresh=1" };
  }
}

/** What a tool says when the local API answered 2xx. */
function successText(tool: string, args: Record<string, unknown>, answer: Record<string, unknown>): string {
  // Pairing stays a person's step, so the pairing link never reaches an agent.
  const { pairingLink: _link, ...body } = answer;
  const view = `${describeMachine(body)}\n${JSON.stringify(body)}`;
  switch (tool) {
    case "create_machine":
      return `Created ${body.name}. ${describeMachine(body)} Run \`t3modal pair ${body.name}\` to pair T3 Code.\n${JSON.stringify(body)}`;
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
    case "add_project": {
      const env = body.env as { path: string; bytes: number } | null;
      const wrote = env === null ? "" : ` Wrote ${env.path}, ${env.bytes} bytes, mode 0600.`;
      return `${projectSentence(args, body)}${wrote}`;
    }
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
  if (tool === "add_project") {
    return addProjectErrorText(args, body);
  }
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

/** Where the project is, as "Added" or "already on". */
function projectSentence(args: Record<string, unknown>, body: Record<string, unknown>): string {
  return body.existing === true
    ? `${args.repo} is already on ${args.machine} at ${body.path}.`
    : `Added ${args.repo} to ${args.machine} at ${body.path}.`;
}

/** A refused add_project, with how to finish it. The local API has removed the .env from body. */
function addProjectErrorText(args: Record<string, unknown>, body: Record<string, unknown>): string {
  const again = "Call add_project again with the same arguments";
  if (body.error === "budget_exceeded") {
    const sentence = budgetReachedSentence(Number(body.monthlyUsd), Number(body.spentUsd));
    return `${sentence} Call wake_machine with force true to wake ${args.machine} anyway, then call add_project again.`;
  }
  if (body.error === "env_not_written") {
    return `${projectSentence(args, body)} The .env was not written: ${body.reason}. ${again} to write it.`;
  }
  if (body.error === "clone_timeout") {
    return `The clone of ${args.repo} may still be running after 15 minutes. ${again}, which picks up the existing project.`;
  }
  const message = typeof body.message === "string" ? body.message : `add_project failed: ${body.error}`;
  if (body.cloneStarted === true) {
    return withSentence(message, `${again} to try again.`);
  }
  return message;
}

function firstLine(text: string): string {
  return text.split("\n")[0]!;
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
