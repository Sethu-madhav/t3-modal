/**
 * Local HTTP API bound strictly to 127.0.0.1, authenticated by ~/.t3modal/api-token
 * and rejecting any request with a browser Origin header (implementation.md §8.2, §15.1).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Size } from "@t3modal/shared";
import {
  BadGatewayError,
  BudgetExceededError,
  ConflictError,
  NotFoundError,
  StateLockedError,
  UnauthorizedError,
  ValidationError,
  redactSecrets,
} from "../cloud/index.ts";
import { InvalidTokenError, validateClaudeToken, validateGithubToken, type Accounts } from "../accounts/index.ts";
import { DaemonError, DaemonLockedOutError } from "../daemon/index.ts";
import { GitHubError, GitHubTokenRejectedError } from "../github/index.ts";
import {
  AgentWorkingError,
  MachineNotFoundError,
  MachineValidationError,
  ResizeQueuedError,
  type MachineRuntime,
} from "../machines/index.ts";
import { envSecrets } from "../projects/env.ts";
import { ProjectEnvNotWrittenError, ProjectError, type Projects } from "../projects/index.ts";
import { McpServer } from "../mcp/index.ts";
import { ProxyNotRunningError, type PairingLink } from "../proxy/hub.ts";
import type { RevokeResult } from "../proxy/tokens.ts";
import { BodyTooLargeError, MAX_LOCAL_API_BODY_BYTES, readBodyText } from "./body.ts";

export { MAX_LOCAL_API_BODY_BYTES };

/** The machines' proxies, as the API uses them. ProxyHub implements it. */
export type LocalApiProxies = {
  /** Starts a proxy for each machine in state.json that lacks one. */
  sync(): void;
  pair(machineId: string): PairingLink;
  revoke(machineId: string): Promise<RevokeResult>;
  remove(machineId: string): Promise<void>;
};

export type LocalApiOptions = {
  runtime: MachineRuntime;
  proxies?: LocalApiProxies;
  accounts?: Accounts;
  projects?: Projects;
  apiToken: string;
  port: number;
  /** How long an MCP tool call waits before it answers "still running". Defaults to 40 s. */
  mcpWaitMs?: number;
  log?: (line: string) => void;
  clock?: () => number;
};

export type LocalApiServer = {
  readonly hostname: string;
  readonly port: number;
  stop(): void;
};

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

export function startLocalApi(opts: LocalApiOptions): LocalApiServer {
  if (opts.apiToken.trim() === "") {
    throw new Error("local API token must not be empty");
  }
  const expectedDigest = sha256(`Bearer ${opts.apiToken}`);
  const log = opts.log ?? (() => {});

  /**
   * A new machine's first pairing link, or null. A failed pairing never fails the create, and
   * `t3modal pair` makes a link later. The log names only the error's kind, never a code.
   */
  const firstPairingLink = (machineId: string, name: string): PairingLink | null => {
    if (opts.proxies === undefined) {
      return null;
    }
    try {
      opts.proxies.sync();
      return opts.proxies.pair(machineId);
    } catch (err) {
      const kind = err instanceof Error ? err.name : typeof err;
      log(`couldn't make a pairing link for ${name}: ${kind}. Run "t3modal pair ${name}" to try again.`);
      return null;
    }
  };

  /** Answers one request that already passed the Origin, Host and token checks. */
  const route = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method;
    // Values the request carries that no answer may repeat, such as a token being stored.
    const secrets = [opts.apiToken];

    try {
      if (method === "GET" && pathname === "/health") {
        return jsonResponse(200, { ok: true });
      }

      if (method === "GET" && pathname === "/machines") {
        if (url.searchParams.get("refresh") === "1") {
          await opts.runtime.pollControllerOnce();
          await opts.runtime.pollDaemonsOnce();
        }
        return jsonResponse(200, { machines: opts.runtime.list() });
      }

      if (method === "GET" && pathname === "/budget") {
        return jsonResponse(200, await opts.runtime.budget());
      }

      if (method === "GET" && pathname === "/usage") {
        return jsonResponse(200, await opts.runtime.usage());
      }

      if (method === "PUT" && pathname === "/budget") {
        const body = await readJsonObject(req, true);
        if (typeof body.monthlyUsd !== "number") {
          throw new BadRequestError("monthlyUsd must be a number");
        }
        return jsonResponse(200, await opts.runtime.setBudget(body.monthlyUsd));
      }

      if (method === "POST" && pathname === "/machines") {
        const body = await readJsonObject(req, true);
        if (typeof body.name !== "string") {
          throw new BadRequestError("name must be a string");
        }
        if (body.size !== undefined && typeof body.size !== "string") {
          throw new BadRequestError("size must be a string");
        }
        if (body.t3Version !== undefined && typeof body.t3Version !== "string") {
          throw new BadRequestError("t3Version must be a string");
        }
        if (body.force !== undefined && typeof body.force !== "boolean") {
          throw new BadRequestError("force must be a boolean");
        }
        const created = await opts.runtime.create({
          name: body.name,
          size: body.size as Size | undefined,
          t3Version: body.t3Version,
          force: body.force,
        });
        return jsonResponse(201, { ...created, pairingLink: firstPairingLink(created.id, created.name) });
      }

      const pairMatch = /^\/machines\/([^/]+)\/pair$/.exec(pathname);
      if ((method === "POST" || method === "DELETE") && pairMatch !== null && opts.proxies !== undefined) {
        const machine = opts.runtime.get(decodeSegment(pairMatch[1]!));
        if (method === "POST") {
          return jsonResponse(200, opts.proxies.pair(machine.id));
        }
        return jsonResponse(200, await opts.proxies.revoke(machine.id));
      }

      const wakeMatch = /^\/machines\/([^/]+)\/wake$/.exec(pathname);
      if (method === "POST" && wakeMatch !== null) {
        const nameOrId = decodeSegment(wakeMatch[1]!);
        const body = await readJsonObject(req, false);
        if (body.force !== undefined && typeof body.force !== "boolean") {
          throw new BadRequestError("force must be a boolean");
        }
        const woken = await opts.runtime.wake(nameOrId, { force: body.force });
        return jsonResponse(200, woken);
      }

      const sleepMatch = /^\/machines\/([^/]+)\/sleep$/.exec(pathname);
      if (method === "POST" && sleepMatch !== null) {
        const nameOrId = decodeSegment(sleepMatch[1]!);
        const slept = await opts.runtime.sleep(nameOrId);
        return jsonResponse(200, slept);
      }

      const resizeMatch = /^\/machines\/([^/]+)\/resize$/.exec(pathname);
      if (method === "POST" && resizeMatch !== null) {
        const nameOrId = decodeSegment(resizeMatch[1]!);
        const body = await readJsonObject(req, true);
        if (typeof body.size !== "string") {
          throw new BadRequestError("size must be a string");
        }
        const resized = await opts.runtime.resize(nameOrId, body.size);
        return jsonResponse(200, resized);
      }

      const settingsMatch = /^\/machines\/([^/]+)\/settings$/.exec(pathname);
      if ((method === "GET" || method === "PUT") && settingsMatch !== null) {
        const nameOrId = decodeSegment(settingsMatch[1]!);
        if (method === "GET") return jsonResponse(200, await opts.runtime.settings(nameOrId));
        const body = await readJsonObject(req, true);
        if (Object.keys(body).some((key) => key !== "rerunCommands")) {
          throw new BadRequestError("settings take only rerunCommands");
        }
        if (typeof body.rerunCommands !== "boolean") {
          throw new BadRequestError("rerunCommands must be a boolean");
        }
        return jsonResponse(200, await opts.runtime.settings(nameOrId, { rerunCommands: body.rerunCommands }));
      }

      const projectsMatch = /^\/machines\/([^/]+)\/projects$/.exec(pathname);
      if (method === "POST" && projectsMatch !== null && opts.projects !== undefined) {
        const machine = decodeSegment(projectsMatch[1]!);
        const body = await readJsonObject(req, true);
        if (body.env !== undefined && typeof body.env !== "string") {
          throw new BadRequestError("env must be a string");
        }
        if (typeof body.env === "string") {
          secrets.push(...envSecrets(body.env));
        }
        if (typeof body.repo !== "string") {
          throw new BadRequestError("repo must be a string");
        }
        const added = await opts.projects.add({ machine, repo: body.repo, env: body.env as string | undefined });
        return jsonResponse(200, added);
      }

      const machineMatch = /^\/machines\/([^/]+)$/.exec(pathname);
      if (machineMatch !== null) {
        const nameOrId = decodeSegment(machineMatch[1]!);
        if (method === "GET") {
          if (url.searchParams.get("refresh") === "1") {
            await opts.runtime.pollControllerOnce();
            await opts.runtime.pollDaemonsOnce();
          }
          return jsonResponse(200, opts.runtime.get(nameOrId));
        }
        if (method === "DELETE") {
          const body = await readJsonObject(req, false);
          if (body.anyway !== undefined && typeof body.anyway !== "boolean") {
            throw new BadRequestError("anyway must be a boolean");
          }
          const queryAnyway = url.searchParams.get("anyway");
          const anyway =
            body.anyway === true || queryAnyway === "true" || queryAnyway === "1";
          const { id, name } = opts.runtime.get(nameOrId);
          await opts.runtime.delete(nameOrId, { anyway });
          try {
            await opts.proxies?.remove(id);
          } catch (err) {
            // The machine is gone, so the delete stands. A restart's sync never starts its proxy again.
            const kind = err instanceof Error ? err.name : typeof err;
            log(`deleted ${name}, but stopping its proxy failed: ${kind}. Restart the service to stop it.`);
          }
          return jsonResponse(200, { deleted: true });
        }
      }

      if (method === "PUT" && pathname === "/accounts/claude" && opts.accounts !== undefined) {
        const body = await readJsonObject(req, true);
        const token = requireToken(body, validateClaudeToken);
        secrets.push(token);
        await opts.accounts.setClaude(token);
        return jsonResponse(200, {});
      }

      if (method === "PUT" && pathname === "/accounts/github" && opts.accounts !== undefined) {
        const body = await readJsonObject(req, true);
        const token = requireToken(body, validateGithubToken);
        secrets.push(token);
        const gitIdentity = body.gitIdentity ?? "github";
        let stored;
        if (gitIdentity === "github") {
          stored = await opts.accounts.setGithub({ token, gitIdentity });
        } else if (gitIdentity === "laptop") {
          if (typeof body.name !== "string" || typeof body.email !== "string") {
            throw new BadRequestError('name and email must be strings when gitIdentity is "laptop"');
          }
          stored = await opts.accounts.setGithub({ token, gitIdentity, name: body.name, email: body.email });
        } else {
          throw new BadRequestError('gitIdentity must be "github" or "laptop"');
        }
        return jsonResponse(200, stored);
      }

      return jsonResponse(404, { error: "not_found" });
    } catch (err) {
      return errorResponse(err, secrets);
    }
  };

  const mcp = new McpServer({
    // In process, so a tool gets the same status, code and redaction as the CLI, with no socket.
    async callApi(method, path, body) {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify(body);
      }
      const res = await route(new Request(`http://127.0.0.1${path}`, init));
      const text = await res.text();
      return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
    },
    ...(opts.mcpWaitMs !== undefined ? { waitMs: opts.mcpWaitMs } : {}),
    ...(opts.log !== undefined ? { log: opts.log } : {}),
    ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port,
    // Create and wake can take several minutes on a cold image build, so disable Bun's idle timeout.
    idleTimeout: 0,
    async fetch(req, self): Promise<Response> {
      if (req.headers.has("origin")) {
        return jsonResponse(403, { error: "forbidden_origin" });
      }
      // A page that rebinds its own DNS name to 127.0.0.1 still sends its name as the Host.
      const host = req.headers.get("host");
      if (host !== `127.0.0.1:${self.port}` && host !== `localhost:${self.port}`) {
        return jsonResponse(403, { error: "forbidden_host" });
      }
      const actualDigest = sha256(req.headers.get("authorization") ?? "");
      if (!timingSafeEqual(actualDigest, expectedDigest)) {
        return jsonResponse(401, { error: "unauthorized" });
      }
      if (new URL(req.url).pathname === "/mcp") {
        return mcp.handle(req);
      }
      return route(req);
    },
  });

  return {
    hostname: "127.0.0.1",
    port: server.port ?? opts.port,
    stop(): void {
      server.stop(true);
    },
  };
}

/** The body's token, after validate checks its shape. */
function requireToken(body: Record<string, unknown>, validate: (token: string) => void): string {
  if (typeof body.token !== "string") {
    throw new BadRequestError("token must be a string");
  }
  validate(body.token);
  return body.token;
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BadRequestError("invalid URL encoding");
  }
}

async function readJsonObject(req: Request, required: boolean): Promise<Record<string, unknown>> {
  const text = (await readBodyText(req)).trim();
  if (text === "") {
    if (required) {
      throw new BadRequestError("request body is required");
    }
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadRequestError("request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BadRequestError("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function errorResponse(err: unknown, secrets: readonly string[]): Response {
  if (err instanceof BodyTooLargeError) {
    return jsonResponse(400, { error: "body_too_large", message: err.message }, { Connection: "close" });
  }
  if (err instanceof GitHubTokenRejectedError) {
    return jsonResponse(400, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof GitHubError) {
    return jsonResponse(502, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof BadRequestError || err instanceof InvalidTokenError) {
    return jsonResponse(400, { error: "bad_request", message: err.message });
  }
  if (err instanceof MachineValidationError || err instanceof ValidationError) {
    return jsonResponse(400, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof ProjectEnvNotWrittenError) {
    return jsonResponse(err.status, {
      error: err.code,
      message: redactSecrets(err.message, secrets),
      envError: redactSecrets(err.envError, secrets),
      reason: redactSecrets(err.reason, secrets),
      projectId: err.projectId,
      path: err.path,
      existing: err.existing,
    });
  }
  if (err instanceof ProjectError) {
    return jsonResponse(err.status, {
      error: err.code,
      message: redactSecrets(err.message, secrets),
      ...(err.cloneStarted ? { cloneStarted: true } : {}),
    });
  }
  if (err instanceof BudgetExceededError) {
    return jsonResponse(402, {
      error: "budget_exceeded",
      message: redactSecrets(err.message, secrets),
      spentUsd: err.spentUsd,
      monthlyUsd: err.monthlyUsd,
    });
  }
  if (err instanceof MachineNotFoundError || err instanceof NotFoundError) {
    return jsonResponse(404, { error: "not_found", message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof ProxyNotRunningError) {
    return jsonResponse(409, { error: err.code, message: err.message });
  }
  if (err instanceof AgentWorkingError) {
    return jsonResponse(409, { error: "agent_working", message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof ConflictError) {
    return jsonResponse(409, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof UnauthorizedError) {
    return jsonResponse(502, {
      error: "controller_unauthorized",
      message: redactSecrets(err.message, secrets),
    });
  }
  if (err instanceof BadGatewayError) {
    return jsonResponse(502, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof ResizeQueuedError) {
    return jsonResponse(502, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof DaemonLockedOutError) {
    return jsonResponse(
      429,
      { error: err.code, message: redactSecrets(err.message, secrets) },
      { "Retry-After": String(err.retryAfterSecs) },
    );
  }
  if (err instanceof DaemonError) {
    return jsonResponse(502, { error: err.code, message: redactSecrets(err.message, secrets) });
  }
  if (err instanceof StateLockedError) {
    return jsonResponse(
      503,
      { error: "state_locked", message: redactSecrets(err.message, secrets) },
      { "Retry-After": String(err.retryAfterSecs) },
    );
  }
  const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
  return jsonResponse(500, { error: "internal_error", message });
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
