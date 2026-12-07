/**
 * CLI frontend for the unified `t3modal` binary (implementation.md §8.2).
 * Talks to the local service on 127.0.0.1 with the bearer token from ~/.t3modal/api-token.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { BudgetReport, UsageReport } from "@t3modal/shared";
import { join } from "node:path";
import { validateClaudeToken, validateGithubToken } from "../accounts/index.ts";
import { redactSecrets } from "../cloud/index.ts";
import {
  LaunchdManager,
  defaultPlistPath,
  type LaunchctlRunner,
} from "../launchd/index.ts";
import type { MachineView, ResizeView, SettingsView } from "../machines/index.ts";
import { MAX_ENV_BYTES, envProblem, envSecrets } from "../projects/env.ts";
import type { AddProjectResult } from "../projects/index.ts";
import type { PairingLink } from "../proxy/hub.ts";
import type { RevokeResult } from "../proxy/tokens.ts";
import { resolveCliApiPort, resolveStateDir, runServiceUntilSignal } from "../service.ts";
import { readApiToken } from "../state/index.ts";
import { budgetReachedSentence, formatUsd, withSentence } from "../messages.ts";

const SANDBOX_LIMIT_MS = 24 * 3600_000;

export type CliIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

/** Asks the user one question and returns the answer. A secret answer is not echoed. */
export type CliPrompt = (question: string, opts: { secret: boolean }) => Promise<string>;

export type CliOptions = {
  env?: Record<string, string | undefined>;
  io?: CliIo;
  prompt?: CliPrompt;
  /** Whether stdin is a terminal. Defaults to process.stdin.isTTY. */
  stdinIsTTY?: boolean;
  clock?: () => number;
  launchctlRunner?: LaunchctlRunner;
  runService?: () => Promise<void>;
  /** For tests only. How long project add waits for the service. Defaults to 20 minutes. */
  projectAddDeadlineMs?: number;
  /** Puts text on the clipboard. Defaults to pbcopy. */
  clipboard?: (text: string) => Promise<void>;
};

const USAGE = `Usage: t3modal <command> [options]

Commands:
  t3modal create <name> [--size small|default|large] [--t3-version <ver>] [--force]
  t3modal list
  t3modal status [name]
  t3modal wake <name> [--force]
  t3modal sleep <name>
  t3modal resize <name> <size>
  t3modal settings <name> [--rerun-commands on|off]
  t3modal delete <name> [--anyway]
  t3modal pair <name> [--revoke]
  t3modal project add <name> <repo> [--env <file>]
  t3modal budget [usd]
  t3modal accounts claude
  t3modal accounts github [--git-identity github|laptop]
  t3modal service [install|uninstall]
  t3modal mcp [headers]
`;

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/** The service sent no answer before the request's deadline. */
class LocalApiDeadlineError extends Error {
  constructor() {
    super("the service got no answer within the deadline");
    this.name = "LocalApiDeadlineError";
  }
}

class LocalApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "LocalApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function runCli(argv: readonly string[], opts: CliOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const io: CliIo = opts.io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
  const clock = opts.clock ?? (() => Date.now());
  const command = argv[0];

  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    io.stdout(USAGE);
    return 0;
  }

  let parsedCommand: ParsedApiCommand | null = null;
  try {
    if (command === "service") {
      return await handleServiceCommand(argv.slice(1), env, io, opts);
    }
    if (command === "mcp") {
      return handleMcpCommand(argv.slice(1), env, io);
    }

    parsedCommand = parseApiCommand(command, argv.slice(1));
    const stateDir = resolveStateDir(env);
    const apiPort = resolveCliApiPort(stateDir, env);
    const apiToken = readApiToken(stateDir);
    const client = createLocalApiClient(`http://127.0.0.1:${apiPort}`, apiToken);

    if (parsedCommand.kind === "accounts-claude") {
      return await setUpClaude(
        client,
        env,
        io,
        opts.prompt ?? createTerminalPrompt(process.stdin, (t) => process.stderr.write(t)),
        opts.stdinIsTTY ?? process.stdin.isTTY === true,
      );
    }
    if (parsedCommand.kind === "accounts-github") {
      return await setUpGithub(
        client,
        parsedCommand.gitIdentity,
        env,
        io,
        opts.prompt ?? createTerminalPrompt(process.stdin, (t) => process.stderr.write(t)),
        opts.stdinIsTTY ?? process.stdin.isTTY === true,
      );
    }

    if (parsedCommand.kind === "project-add") {
      return await addProject(client, parsedCommand, io, opts.projectAddDeadlineMs ?? PROJECT_ADD_DEADLINE_MS);
    }

    if (parsedCommand.kind === "budget") {
      const report =
        parsedCommand.monthlyUsd === undefined
          ? await client.request<BudgetReport>("GET", "/budget")
          : await client.request<BudgetReport>("PUT", "/budget", { monthlyUsd: parsedCommand.monthlyUsd });
      io.stdout(formatBudget(report));
      return 0;
    }

    if (parsedCommand.kind === "create") {
      io.stdout("Preparing image\n");
      const created = await client.request<MachineView & { pairingLink?: PairingLink | null }>(
        "POST",
        "/machines",
        parsedCommand.body,
      );
      io.stdout(formatMachineDetail(created, clock()));
      if (created.pairingLink) {
        const copied = await copyLink(created.pairingLink.url, opts.clipboard);
        io.stdout(formatPairingLink(created.name, created.pairingLink.url, copied));
      } else {
        io.stdout(`${created.name} has no pairing link yet. Run "t3modal pair ${created.name}" to make one.\n`);
      }
      return 0;
    }

    if (parsedCommand.kind === "pair") {
      const path = `/machines/${encodeURIComponent(parsedCommand.name)}/pair`;
      if (parsedCommand.revoke) {
        const result = await client.request<RevokeResult>("DELETE", path);
        io.stdout(formatRevoke(parsedCommand.name, result));
        return 0;
      }
      const link = await client.request<PairingLink>("POST", path);
      const copied = await copyLink(link.url, opts.clipboard);
      io.stdout(formatPairingLink(parsedCommand.name, link.url, copied));
      return 0;
    }

    if (parsedCommand.kind === "list") {
      const res = await client.request<{ machines: MachineView[] }>("GET", "/machines?refresh=1");
      io.stdout(formatMachineList(res.machines, clock()));
      return 0;
    }

    if (parsedCommand.kind === "status") {
      if (parsedCommand.target === undefined) {
        const res = await client.request<{ machines: MachineView[] }>("GET", "/machines?refresh=1");
        const usage = await readUsage(client);
        if (usage instanceof Error) {
          io.stdout(formatMachineList(res.machines, clock(), undefined, { capture: true }));
          io.stdout(formatUsageUnavailable(usage));
          return 0;
        }
        io.stdout(formatMachineList(res.machines, clock(), usage, { capture: true }));
        io.stdout(formatCostTotal(usage, res.machines));
        io.stdout(formatControllerCost(usage));
        return 0;
      }
      const machine = await client.request<MachineView>(
        "GET",
        `/machines/${encodeURIComponent(parsedCommand.target)}?refresh=1`,
      );
      const usage = await readUsage(client);
      io.stdout(formatMachineDetail(machine, clock()));
      io.stdout(
        usage instanceof Error ? formatUsageUnavailable(usage) : `Cost this month: ${formatUsd(monthCost(usage, machine.id))}\n`,
      );
      return 0;
    }

    if (parsedCommand.kind === "wake") {
      const woken = await client.request<MachineView>(
        "POST",
        `/machines/${encodeURIComponent(parsedCommand.name)}/wake`,
        { force: parsedCommand.force },
      );
      io.stdout(formatMachineDetail(woken, clock()));
      return 0;
    }

    if (parsedCommand.kind === "sleep") {
      const slept = await client.request<MachineView>(
        "POST",
        `/machines/${encodeURIComponent(parsedCommand.name)}/sleep`,
      );
      io.stdout(formatMachineDetail(slept, clock()));
      return 0;
    }

    if (parsedCommand.kind === "settings") {
      const path = `/machines/${encodeURIComponent(parsedCommand.name)}/settings`;
      const change = parsedCommand.rerunCommands;
      const settings =
        change === undefined
          ? await client.request<SettingsView>("GET", path)
          : await client.request<SettingsView>("PUT", path, { rerunCommands: change });
      io.stdout(`Rerun terminal commands after a fresh boot: ${settings.rerunCommands ? "on" : "off"}\n`);
      if (change !== undefined) {
        const underWay = settings.starting ? " The boot under way keeps the old setting." : "";
        io.stdout(`This applies from the machine's next fresh boot.${underWay}\n`);
      }
      return 0;
    }

    if (parsedCommand.kind === "resize") {
      const resized = await client.request<ResizeView>(
        "POST",
        `/machines/${encodeURIComponent(parsedCommand.name)}/resize`,
        { size: parsedCommand.size },
      );
      io.stdout(formatMachineDetail(resized, clock()));
      if (resized.wakeSkipped !== undefined) {
        io.stdout(formatWakeSkippedNotice(resized.name, resized.wakeSkipped));
      }
      return 0;
    }

    const query = parsedCommand.anyway ? "?anyway=true" : "";
    await client.request<{ deleted: boolean }>(
      "DELETE",
      `/machines/${encodeURIComponent(parsedCommand.name)}${query}`,
    );
    io.stdout(`Deleted ${parsedCommand.name}.\n`);
    return 0;
  } catch (err) {
    io.stderr(`${formatCliError(err, parsedCommand)}\n`);
    return 1;
  }
}

type ParsedApiCommand =
  | { kind: "create"; body: { name: string; size?: string; t3Version?: string; force?: boolean } }
  | { kind: "list" }
  | { kind: "status"; target?: string }
  | { kind: "wake"; name: string; force: boolean }
  | { kind: "sleep"; name: string }
  | { kind: "resize"; name: string; size: string }
  | { kind: "settings"; name: string; rerunCommands?: boolean }
  | { kind: "delete"; name: string; anyway: boolean }
  | { kind: "pair"; name: string; revoke: boolean }
  | { kind: "budget"; monthlyUsd?: number }
  | ProjectAddCommand
  | { kind: "accounts-claude" }
  | { kind: "accounts-github"; gitIdentity: "github" | "laptop" };

function parseApiCommand(command: string, args: readonly string[]): ParsedApiCommand {
  if (command === "create") {
    return { kind: "create", body: parseCreateArgs(args) };
  }
  if (command === "list") {
    if (args.length > 0) {
      throw new CliUsageError(`Unexpected argument "${args[0]}" for list`);
    }
    return { kind: "list" };
  }
  if (command === "status") {
    if (args.length > 1) {
      throw new CliUsageError(`Unexpected argument "${args[1]}" for status`);
    }
    const target = args[0];
    if (target !== undefined && target.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${target}" for status`);
    }
    return { kind: "status", target };
  }
  if (command === "wake") {
    return { kind: "wake", ...parseWakeArgs(args) };
  }
  if (command === "sleep") {
    return { kind: "sleep", ...parseSleepArgs(args) };
  }
  if (command === "resize") {
    return { kind: "resize", ...parseResizeArgs(args) };
  }
  if (command === "settings") {
    return { kind: "settings", ...parseSettingsArgs(args) };
  }
  if (command === "delete") {
    return { kind: "delete", ...parseDeleteArgs(args) };
  }
  if (command === "pair") {
    return { kind: "pair", ...parsePairArgs(args) };
  }
  if (command === "accounts") {
    return parseAccountsArgs(args);
  }
  if (command === "budget") {
    return { kind: "budget", ...parseBudgetArgs(args) };
  }
  if (command === "project") {
    return parseProjectArgs(args);
  }
  throw new CliUsageError(`Unknown command "${command}". Run "t3modal --help" for usage.`);
}

/** The command an MCP client runs for its headers. Claude Code and Codex both run it in a shell. */
const MCP_HEADERS_COMMAND = "t3modal mcp headers";

/**
 * `t3modal mcp` prints how to add the MCP server to Claude Code and Codex (§8.3). `t3modal mcp
 * headers` prints the local API token as an Authorization header for those clients to run, so the
 * token never sits in their config files.
 */
function handleMcpCommand(args: readonly string[], env: Record<string, string | undefined>, io: CliIo): number {
  const stateDir = resolveStateDir(env);
  const sub = args[0];
  if (sub === "headers" && args.length === 1) {
    const tokenPath = join(stateDir, "api-token");
    // The header carries the token, so a file others could read or write gives nothing.
    if (existsSync(tokenPath) && (statSync(tokenPath).mode & 0o077) !== 0) {
      io.stderr(`The API token file at ${tokenPath} can be read or written by others. Run "chmod 600 ${tokenPath}" first.\n`);
      return 1;
    }
    let token: string;
    try {
      token = readApiToken(stateDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      io.stderr(`${message}. Start the service with "t3modal service install" first.\n`);
      return 1;
    }
    io.stdout(`${JSON.stringify({ Authorization: `Bearer ${token}` })}\n`);
    return 0;
  }
  if (sub !== undefined) {
    io.stderr(`Unknown mcp command "${args.join(" ")}". Run "t3modal mcp" or "t3modal mcp headers".\n`);
    return 1;
  }
  const url = `http://127.0.0.1:${resolveCliApiPort(stateDir, env)}/mcp`;
  const claude = JSON.stringify({ type: "http", url, headersHelper: MCP_HEADERS_COMMAND });
  io.stdout(
    "Add t3modal's MCP server to Claude Code:\n\n" +
      `  claude mcp add-json --scope user t3modal '${claude}'\n\n` +
      "Or to Codex, in ~/.codex/config.toml:\n\n" +
      `[mcp_servers.t3modal]\nurl = "${url}"\nhttp_headers_helper = "${MCP_HEADERS_COMMAND}"\n\n` +
      `Each runs "${MCP_HEADERS_COMMAND}" for the local API token, so the token stays out of their config. ` +
      "The t3modal binary must be on your PATH.\n",
  );
  return 0;
}

async function handleServiceCommand(
  args: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  opts: CliOptions,
): Promise<number> {
  const sub = args[0];
  if (sub === undefined) {
    if (opts.runService) {
      await opts.runService();
    } else {
      await runServiceUntilSignal({ env });
    }
    return 0;
  }
  if (args.length > 1) {
    throw new CliUsageError(`Unexpected argument "${args[1]}" for service ${sub}`);
  }
  if (sub !== "install" && sub !== "uninstall") {
    throw new CliUsageError(`Unknown service subcommand "${sub}". Expected install or uninstall.`);
  }

  const stateDir = resolveStateDir(env);
  const plistPath = env.T3MODAL_PLIST_PATH?.trim() || defaultPlistPath(homedir());
  const binaryPath = env.T3MODAL_BINARY_PATH?.trim() || process.execPath;
  const manager = new LaunchdManager({
    plistPath,
    binaryPath,
    logDir: join(stateDir, "logs"),
    run: opts.launchctlRunner,
  });

  if (sub === "install") {
    await manager.install();
    io.stdout(`Installed launchd service at ${plistPath}\n`);
    return 0;
  }

  await manager.uninstall();
  io.stdout(`Uninstalled launchd service at ${plistPath}\n`);
  return 0;
}

function parseCreateArgs(args: readonly string[]): {
  name: string;
  size?: string;
  t3Version?: string;
  force?: boolean;
} {
  let name: string | null = null;
  let size: string | undefined;
  let t3Version: string | undefined;
  let force: boolean | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--size") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError("--size requires a value (small, default, or large)");
      }
      size = value;
      i += 1;
    } else if (arg === "--t3-version") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError("--t3-version requires a version string");
      }
      t3Version = value;
      i += 1;
    } else if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for create`);
    } else if (name === null) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for create`);
    }
  }

  if (name === null) {
    throw new CliUsageError("create requires a machine name: t3modal create <name>");
  }
  return {
    name,
    ...(size !== undefined ? { size } : {}),
    ...(t3Version !== undefined ? { t3Version } : {}),
    ...(force !== undefined ? { force } : {}),
  };
}

const BUDGET_RE = /^[0-9]+(\.[0-9]+)?$/;

function parseBudgetArgs(args: readonly string[]): { monthlyUsd?: number } {
  if (args.length > 1) {
    throw new CliUsageError(`Unexpected argument "${args[1]}" for budget`);
  }
  const value = args[0];
  if (value === undefined) {
    return {};
  }
  if (!BUDGET_RE.test(value) || !Number.isFinite(Number(value))) {
    throw new CliUsageError(`Budget "${value}" must be a number of dollars, such as 5. Leave out the "$".`);
  }
  return { monthlyUsd: Number(value) };
}

function parseWakeArgs(args: readonly string[]): { name: string; force: boolean } {
  let name: string | null = null;
  let force = false;

  for (const arg of args) {
    if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for wake`);
    } else if (name === null) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for wake`);
    }
  }
  if (name === null) {
    throw new CliUsageError("wake requires a machine name: t3modal wake <name> [--force]");
  }
  return { name, force };
}

function parsePairArgs(args: readonly string[]): { name: string; revoke: boolean } {
  let name: string | null = null;
  let revoke = false;
  for (const arg of args) {
    if (arg === "--revoke") {
      revoke = true;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for pair`);
    } else if (name === null) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for pair`);
    }
  }
  if (name === null) {
    throw new CliUsageError("pair requires a machine name: t3modal pair <name> [--revoke]");
  }
  return { name, revoke };
}

const PASTE_HINT =
  'In T3 Code, open Settings, then Connections. Click "Add environment", choose "Remote link" and paste the link into Host.';

/** The pairing link, whether it reached the clipboard, and where to paste it. */
function formatPairingLink(name: string, url: string, copied: boolean): string {
  const clipboard = copied ? "It's on the clipboard." : "Copying it to the clipboard failed, so copy it from here.";
  return `Pairing link for ${name}:\n  ${url}\n${clipboard} It pairs one T3 Code install and expires in 15 minutes.\n${PASTE_HINT}\n`;
}

/** Copies the link, and says whether that worked. A failed copy never fails the command. */
async function copyLink(url: string, clipboard: ((text: string) => Promise<void>) | undefined): Promise<boolean> {
  try {
    await (clipboard ?? copyWithPbcopy)(url);
    return true;
  } catch {
    return false;
  }
}

function formatRevoke(name: string, result: RevokeResult): string {
  const again = "Each T3 Code install must pair again.";
  if (result.corrupt) {
    return `The saved pairings for ${name} were corrupt, so they are cleared. ${again}\n`;
  }
  if (result.removed === 0) {
    return `${name} had no pairings.\n`;
  }
  return `Removed ${result.removed} ${result.removed === 1 ? "pairing" : "pairings"} from ${name}. ${again}\n`;
}

/** Copies through pbcopy's stdin, so the link never sits on a command line. */
async function copyWithPbcopy(text: string): Promise<void> {
  const proc = Bun.spawn(["pbcopy"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  proc.stdin.write(text);
  await proc.stdin.end();
  if ((await proc.exited) !== 0) {
    throw new Error("pbcopy failed");
  }
}

function parseSleepArgs(args: readonly string[]): { name: string } {
  let name: string | null = null;

  for (const arg of args) {
    if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for sleep`);
    } else if (name === null) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for sleep`);
    }
  }
  if (name === null) {
    throw new CliUsageError("sleep requires a machine name: t3modal sleep <name>");
  }
  return { name };
}

function parseResizeArgs(args: readonly string[]): { name: string; size: string } {
  let name: string | null = null;
  let size: string | null = null;

  for (const arg of args) {
    if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for resize`);
    } else if (name === null) {
      name = arg;
    } else if (size === null) {
      size = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for resize`);
    }
  }
  if (name === null || size === null) {
    throw new CliUsageError("resize requires a machine name and size: t3modal resize <name> <size>");
  }
  return { name, size };
}

function parseSettingsArgs(args: readonly string[]): { name: string; rerunCommands?: boolean } {
  let name: string | null = null;
  let rerunCommands: boolean | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--rerun-commands") {
      const value = args[++i];
      if (value === undefined) throw new CliUsageError("--rerun-commands needs on or off");
      if (value !== "on" && value !== "off") throw new CliUsageError(`The value for --rerun-commands must be on or off, not "${value}"`);
      rerunCommands = value === "on";
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for settings`);
    } else if (name === null) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for settings`);
    }
  }
  if (name === null) {
    throw new CliUsageError("settings requires a machine name: t3modal settings <name> [--rerun-commands on|off]");
  }
  return rerunCommands === undefined ? { name } : { name, rerunCommands };
}

function parseDeleteArgs(args: readonly string[]): { name: string; anyway: boolean } {
  let name: string | null = null;
  let anyway = false;

  for (const arg of args) {
    if (arg === "--anyway") {
      anyway = true;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for delete`);
    } else if (name === null) {
      name = arg;
    } else {
      throw new CliUsageError(`Unexpected argument "${arg}" for delete`);
    }
  }
  if (name === null) {
    throw new CliUsageError("delete requires a machine name: t3modal delete <name> [--anyway]");
  }
  return { name, anyway };
}

function parseAccountsArgs(args: readonly string[]): ParsedApiCommand {
  const which = args[0];
  if (which === "github") {
    return { kind: "accounts-github", gitIdentity: parseGitIdentityArgs(args.slice(1)) };
  }
  if (which !== "claude") {
    throw new CliUsageError("accounts requires an account: t3modal accounts claude|github");
  }
  if (args.length > 1) {
    throw new CliUsageError(`Unexpected argument "${args[1]}" for accounts ${which}`);
  }
  return { kind: "accounts-claude" };
}

function parseGitIdentityArgs(args: readonly string[]): "github" | "laptop" {
  let gitIdentity: "github" | "laptop" = "github";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg !== "--git-identity") {
      throw new CliUsageError(`Unexpected argument "${arg}" for accounts github`);
    }
    const value = args[i + 1];
    if (value !== "github" && value !== "laptop") {
      throw new CliUsageError("--git-identity requires github or laptop");
    }
    gitIdentity = value;
    i += 1;
  }
  return gitIdentity;
}

type ProjectAddCommand = { kind: "project-add"; name: string; repo: string; envFile?: string };

const PROJECT_ADD_USAGE = "t3modal project add <name> <repo> [--env <file>]";

/**
 * How long project add waits for the service. It is longer than the service's longest wait: a
 * wake, a 90 s start, 15 minutes of polls and a 15 s .env write.
 */
const PROJECT_ADD_DEADLINE_MS = 20 * 60_000;

function parseProjectArgs(args: readonly string[]): ProjectAddCommand {
  if (args[0] !== "add") {
    throw new CliUsageError(`project needs a subcommand: ${PROJECT_ADD_USAGE}`);
  }
  const positional: string[] = [];
  let envFile: string | undefined;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--env") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError("--env requires a file");
      }
      if (envFile !== undefined) {
        throw new CliUsageError("--env can be given once");
      }
      envFile = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}" for project add`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 2) {
    throw new CliUsageError(`Unexpected argument "${positional[2]}" for project add`);
  }
  const [name, repo] = positional;
  if (name === undefined || repo === undefined) {
    throw new CliUsageError(`project add requires a machine name and a repo: ${PROJECT_ADD_USAGE}`);
  }
  return { kind: "project-add", name, repo, ...(envFile !== undefined ? { envFile } : {}) };
}

/** Reads a .env file and checks it as the machine will, so a bad file never starts a clone. */
function readEnvFile(file: string): string {
  let bytes: Buffer;
  try {
    const size = statSync(file).size;
    if (size > MAX_ENV_BYTES) {
      throw new Error(`${file} is ${size} bytes, and the limit is ${MAX_ENV_BYTES}`);
    }
    bytes = readFileSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw code === undefined ? err : new Error(`cannot read ${file}: ${code}`);
  }
  let contents: string;
  try {
    contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file} is not UTF-8 text`);
  }
  const problem = envProblem(contents);
  if (problem !== null) {
    throw new Error(`${file} can't be sent: ${problem}`);
  }
  return contents;
}

/** Quotes a word for a POSIX shell when it holds anything but plain characters. */
function shellQuote(word: string): string {
  return /^[A-Za-z0-9_\/.:@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function projectAddCommandLine(cmd: ProjectAddCommand): string {
  const words = ["t3modal", "project", "add", cmd.name, cmd.repo];
  if (cmd.envFile !== undefined) {
    words.push("--env", cmd.envFile);
  }
  return words.map(shellQuote).join(" ");
}

/**
 * Adds a project through the service and writes its .env (§8.2). The contents go in the request
 * body only, and every error has the contents, their lines and their values removed.
 */
async function addProject(client: LocalApiClient, cmd: ProjectAddCommand, io: CliIo, deadlineMs: number): Promise<number> {
  const env = cmd.envFile === undefined ? undefined : readEnvFile(cmd.envFile);
  const secrets = env === undefined ? [] : envSecrets(env);
  io.stdout(`Adding ${cmd.repo} to ${cmd.name}. A clone can take several minutes.\n`);
  let added: AddProjectResult;
  try {
    added = await client.request<AddProjectResult>(
      "POST",
      `/machines/${encodeURIComponent(cmd.name)}/projects`,
      { repo: cmd.repo, ...(env !== undefined ? { env } : {}) },
      secrets,
      deadlineMs,
    );
  } catch (err) {
    if (err instanceof LocalApiDeadlineError) {
      io.stderr(
        `${err.message}. The add may still finish on the machine.\nRun this to pick it up: ${projectAddCommandLine(cmd)}\n`,
      );
      return 1;
    }
    if (err instanceof LocalApiClientError && err.code === "env_not_written") {
      const { path, existing, reason } = err.details;
      io.stdout(formatProjectAdded(cmd, String(path), existing === true));
      io.stderr(
        `The .env was not written: ${redactSecrets(String(reason ?? err.message), secrets)}.\n` +
          `Run this to write it: ${projectAddCommandLine(cmd)}\n`,
      );
      return 1;
    }
    if (err instanceof LocalApiClientError && err.code === "clone_timeout") {
      io.stderr(`${err.message}.\nRun this to pick it up: ${projectAddCommandLine(cmd)}\n`);
      return 1;
    }
    if (err instanceof LocalApiClientError && err.details.cloneStarted === true) {
      io.stderr(`${err.message}.\nRun this to try again: ${projectAddCommandLine(cmd)}\n`);
      return 1;
    }
    throw err;
  }
  io.stdout(formatProjectAdded(cmd, added.path, added.existing));
  if (added.env !== null) {
    io.stdout(`Wrote ${added.env.path}, ${added.env.bytes} bytes, mode 0600.\n`);
  }
  return 0;
}

function formatProjectAdded(cmd: ProjectAddCommand, path: string, existing: boolean): string {
  return existing ? `${cmd.repo} is already on ${cmd.name} at ${path}.\n` : `Added ${cmd.repo} to ${cmd.name} at ${path}.\n`;
}

type LocalApiClient = ReturnType<typeof createLocalApiClient>;

/**
 * Runs `claude setup-token` on the user's terminal, where its localhost callback works, then asks
 * for the token it printed and stores it for all machines (§11.2). The token goes to the service in
 * a request body only, never in an argument list.
 */
async function setUpClaude(
  client: LocalApiClient,
  env: Record<string, string | undefined>,
  io: CliIo,
  prompt: CliPrompt,
  stdinIsTTY: boolean,
): Promise<number> {
  // The command is interactive only: claude setup-token needs a browser and the paste needs echo off.
  if (!stdinIsTTY) {
    throw new Error("t3modal accounts claude needs a terminal. Run it in one.");
  }
  // Fail before the sign-in if the service isn't running, so the user doesn't sign in for nothing.
  await client.request("GET", "/health");
  const claude = Bun.which("claude", { PATH: env.PATH ?? "" });
  if (claude === null) {
    throw new Error("claude is not on PATH. Install Claude Code, then run t3modal accounts claude again.");
  }
  const child = Bun.spawn([claude, "setup-token"], {
    env: env as Record<string, string>,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) {
    throw new Error(`claude setup-token exited with code ${code}. Nothing was stored.`);
  }
  const token = (await prompt("Paste the token that claude setup-token printed: ", { secret: true })).trim();
  if (token === "") {
    throw new Error("No token was pasted. Nothing was stored.");
  }
  validateClaudeToken(token);
  await client.request("PUT", "/accounts/claude", { token }, [token]);
  io.stdout("Stored the Claude Code token. Machines get it at their next create or wake.\n");
  return 0;
}

/**
 * Stores a GitHub token for all machines (§12.2). The token is pasted, or read from this laptop's
 * gh login after the user says yes. It goes to the service in a request body only.
 */
async function setUpGithub(
  client: LocalApiClient,
  gitIdentity: "github" | "laptop",
  env: Record<string, string | undefined>,
  io: CliIo,
  prompt: CliPrompt,
  stdinIsTTY: boolean,
): Promise<number> {
  if (!stdinIsTTY) {
    throw new Error("t3modal accounts github needs a terminal. Run it in one.");
  }
  await client.request("GET", "/health");
  // Read the laptop's identity before the token, so a missing value asks the user for nothing.
  const laptop =
    gitIdentity === "laptop"
      ? { name: await readGlobalGitConfig(env, "user.name"), email: await readGlobalGitConfig(env, "user.email") }
      : {};
  let token = (
    await prompt("Paste a fine-grained GitHub token, or press Enter to use this laptop's gh login: ", { secret: true })
  ).trim();
  if (token === "") {
    // Reading the laptop's gh login needs an explicit yes. The default answer is no.
    const answer = (await prompt("Read this laptop's GitHub login with gh auth token? [y/N] ", { secret: false }))
      .trim()
      .toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      throw new Error("No token was given. Nothing was stored.");
    }
    token = await readGhToken(env);
  }
  validateGithubToken(token);
  const stored = await client.request<{ login: string; name: string; email: string; expiresAt: number | null }>(
    "PUT",
    "/accounts/github",
    { token, gitIdentity, ...laptop },
    [token],
  );
  io.stdout(`Stored the GitHub token for ${stored.login}. Machines commit as ${stored.name} <${stored.email}>.\n`);
  io.stdout(
    stored.expiresAt === null
      ? "The token has no expiry date.\n"
      : `The token expires on ${new Date(stored.expiresAt).toISOString().slice(0, 10)}.\n`,
  );
  return 0;
}

/** Reads one value from the laptop's `git config --global`. */
async function readGlobalGitConfig(env: Record<string, string | undefined>, key: string): Promise<string> {
  const git = Bun.which("git", { PATH: env.PATH ?? "" });
  if (git === null) {
    throw new Error("git is not on PATH. Nothing was stored.");
  }
  const child = Bun.spawn([git, "config", "--global", "--get", key], {
    env: env as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const value = output.trim();
  if (code !== 0 || value === "") {
    throw new Error(`git config --global ${key} is not set. Set it, or leave out --git-identity laptop. Nothing was stored.`);
  }
  return value;
}

/** Runs `gh auth token` with its output on a pipe, so the token never reaches the terminal or a log. */
const GH_TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

async function readGhToken(env: Record<string, string | undefined>): Promise<string> {
  const gh = Bun.which("gh", { PATH: env.PATH ?? "" });
  if (gh === null) {
    throw new Error("gh is not on PATH. Paste a fine-grained token instead. Nothing was stored.");
  }
  // gh prints a token variable ahead of the laptop's own login, so the child runs without them.
  const childEnv = { ...env };
  for (const name of GH_TOKEN_VARIABLES) {
    delete childEnv[name];
  }
  const child = Bun.spawn([gh, "auth", "token"], {
    env: childEnv as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) {
    throw new Error(`gh auth token exited with code ${code}. Run gh auth login first. Nothing was stored.`);
  }
  const token = output.trim();
  if (token === "") {
    throw new Error("gh auth token printed no token. Nothing was stored.");
  }
  return token;
}

/** The parts of stdin the terminal prompt uses. */
export type PromptInput = NodeJS.EventEmitter & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  resume(): unknown;
  pause(): unknown;
};

const LINE_BREAK_IN_PASTE = "The paste held a line break. Copy the token as one line and try again.";

/**
 * Asks on the terminal and reads one line. A secret answer is read with echo off. Echo comes back
 * on at every exit: Enter, Ctrl-C, Ctrl-D, the end of stdin, a stdin error, or the process exiting.
 */
export function createTerminalPrompt(stdin: PromptInput, write: (text: string) => void): CliPrompt {
  return (question, { secret }) => {
    write(question);
    const raw = secret && stdin.isTTY === true && stdin.setRawMode !== undefined;
    const restoreEcho = () => {
      stdin.setRawMode?.(false);
    };
    if (raw) {
      stdin.setRawMode!(true);
      process.once("exit", restoreEcho);
    }
    return new Promise<string>((resolve, reject) => {
      let line = "";
      const finish = (err: Error | null) => {
        stdin.off("data", onData);
        stdin.off("end", onEnd);
        stdin.off("error", finish);
        stdin.pause();
        if (raw) {
          process.off("exit", restoreEcho);
          restoreEcho();
          write("\n");
        }
        if (err !== null) {
          reject(err);
        } else {
          resolve(line);
        }
      };
      const onData = (chunk: Buffer | string) => {
        const text = chunk.toString();
        for (let i = 0; i < text.length; i += 1) {
          const ch = text[i]!;
          if (ch === "\r" || ch === "\n") {
            // Text after the line break in one chunk means a pasted token was cut in two.
            const rest = text.slice(i + 1).replace(/^\r?\n/, "");
            finish(raw && rest !== "" ? new Error(LINE_BREAK_IN_PASTE) : null);
            return;
          }
          if (raw && (ch === "\u0003" || ch === "\u0004")) {
            finish(new Error("Cancelled. Nothing was stored."));
            return;
          }
          if (raw && (ch === "\u007f" || ch === "\b")) {
            line = line.slice(0, -1);
            continue;
          }
          line += ch;
        }
      };
      const onEnd = () => finish(null);
      stdin.on("data", onData);
      stdin.on("end", onEnd);
      stdin.once("error", finish);
      stdin.resume();
    });
  };
}

function createLocalApiClient(baseUrl: string, apiToken: string) {
  return {
    /** secrets are values the body carries, removed from any error along with the API token. */
    async request<T>(
      method: string,
      path: string,
      body?: unknown,
      secrets: readonly string[] = [],
      deadlineMs?: number,
    ): Promise<T> {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiToken}`,
      };
      // Turns off Bun's idle limit on the socket, so the deadline below is the only limit. A 330 s
      // check on loopback held the request without it, so no test fails when it is removed.
      const init: BunFetchRequestInit = { method, headers, timeout: false };
      if (deadlineMs !== undefined) {
        init.signal = AbortSignal.timeout(deadlineMs);
      }
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      let res: Response;
      let text: string;
      try {
        res = await fetch(`${baseUrl}${path}`, init);
        text = await res.text();
      } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError") {
          throw new LocalApiDeadlineError();
        }
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), [apiToken, ...secrets]);
        throw new Error(`cannot reach local t3modal service at ${baseUrl}: ${msg}`);
      }
      let parsed: Record<string, unknown> = {};
      if (text !== "") {
        try {
          const obj = JSON.parse(text);
          if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // Leave parsed empty.
        }
      }
      if (!res.ok) {
        const code = typeof parsed.error === "string" ? parsed.error : `http_${res.status}`;
        const rawMsg = typeof parsed.message === "string" ? parsed.message : text || `HTTP ${res.status}`;
        throw new LocalApiClientError(res.status, code, redactSecrets(rawMsg, [apiToken, ...secrets]), parsed);
      }
      return parsed as T;
    },
  };
}

function displayPower(power: MachineView["power"]): string {
  return power === "stopping" ? "saving" : power;
}

function formatRestartsIn(machine: MachineView, nowMs: number): string | null {
  if ((machine.power !== "running" && machine.power !== "standby") || machine.startedAt === null || machine.startedAt <= 0) {
    return null;
  }
  const remainingMs = Math.max(0, SANDBOX_LIMIT_MS - (nowMs - machine.startedAt));
  const hours = Math.round(remainingMs / 3600_000);
  return `restarts in ${hours} h`;
}

/** A machine's cost this month, reported plus estimated, or 0 when the controller lists none. */
function monthCost(usage: UsageReport, machineId: string): number {
  const entry = usage.machines.find((u) => u.id === machineId);
  return entry === undefined ? 0 : entry.reportedUsd + entry.estimatedUsd;
}

/** The month's usage, or the error that kept the controller from reporting it, so status can still list machines. */
async function readUsage(client: LocalApiClient): Promise<UsageReport | Error> {
  try {
    return await client.request<UsageReport>("GET", "/usage");
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function formatUsageUnavailable(err: Error): string {
  return `Cost this month is unavailable. ${err.message}\n`;
}

/** The controller's own cost, which Modal bills by the day, so it runs to yesterday and is outside the budget (§6.5). */
function formatControllerCost(usage: UsageReport): string {
  if (typeof usage.controllerUsd !== "number") {
    return "Controller cost is unavailable.\n";
  }
  return `Controller: about ${formatUsd(usage.controllerUsd)} this month to yesterday, outside the budget\n`;
}

/** The controller's total, naming the shares of deleted machines and of machines this laptop doesn't list. */
function formatCostTotal(usage: UsageReport, machines: readonly MachineView[]): string {
  const known = new Set(machines.map((m) => m.id));
  const share = (entries: UsageReport["machines"]) => entries.reduce((sum, u) => sum + u.reportedUsd + u.estimatedUsd, 0);
  const deleted = share(usage.machines.filter((u) => u.deleted));
  const other = share(usage.machines.filter((u) => !u.deleted && !known.has(u.id)));
  const parts = [
    ...(deleted > 0 ? [`${formatUsd(deleted)} for deleted machines`] : []),
    ...(other > 0 ? [`${formatUsd(other)} for other machines`] : []),
  ];
  const including = parts.length > 0 ? `, including ${parts.join(" and ")}` : "";
  return `Total this month: ${formatUsd(usage.totalUsd)}${including}\n`;
}

function formatMachineList(
  machines: readonly MachineView[],
  nowMs: number,
  usage?: UsageReport,
  opts: { capture?: boolean } = {},
): string {
  if (machines.length === 0) {
    return "No machines.\n";
  }
  const lines = machines.map((m) => {
    const sizeText = m.pendingSize !== null ? `${m.size} -> ${m.pendingSize}` : m.size;
    const parts = [m.name, displayPower(m.power), sizeText, m.localUrl];
    if (m.t3Url !== null) {
      parts.push(m.t3Url);
    }
    const restarts = formatRestartsIn(m, nowMs);
    if (restarts !== null) {
      parts.push(restarts);
    }
    if (opts.capture) {
      parts.push(`capture ${m.capture}`);
    }
    if (usage !== undefined) {
      parts.push(`${formatUsd(monthCost(usage, m.id))} this month`);
    }
    return parts.join("  ");
  });
  return `${lines.join("\n")}\n`;
}

function formatMachineDetail(machine: MachineView, nowMs: number): string {
  const lines = [
    `Name: ${machine.name}`,
    `ID: ${machine.id}`,
    `Power: ${displayPower(machine.power)}`,
    `Size: ${machine.size}`,
  ];
  if (machine.pendingSize !== null) {
    const when = machine.power === "stopped" ? "next wake" : "after next sleep";
    lines.push(`Pending size: ${machine.pendingSize} (${when})`);
  }
  lines.push(`Local URL: ${machine.localUrl}`);
  if (machine.t3Url !== null) {
    lines.push(`T3 URL: ${machine.t3Url}`);
  }
  if (machine.environmentId !== null) {
    lines.push(`Environment: ${machine.environmentId}`);
  }
  const restarts = formatRestartsIn(machine, nowMs);
  if (restarts !== null) {
    lines.push(`Rollover: ${restarts}`);
  }
  lines.push(`Images: ${machine.imageCount}`);
  // Fresh means T3 Code can read the machine while it sleeps, once #30 answers from the capture (§10.4).
  lines.push(`Capture: ${machine.capture}`);
  if (machine.error !== null) {
    lines.push(`Error: ${machine.error}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatBudget(report: BudgetReport): string {
  const spent = `Spent this month: ${formatUsd(report.spentUsd)}`;
  const lines = [
    `Budget: ${formatUsd(report.monthlyUsd)} a month`,
    // Floored, so the share reads 100% only once the budget blocks wakes.
    report.monthlyUsd > 0 ? `${spent}, ${Math.floor((report.spentUsd / report.monthlyUsd) * 100)}% of the budget` : spent,
  ];
  if (report.blockedAt !== null) {
    lines.push(`The budget refused a wake on ${new Date(report.blockedAt).toISOString().slice(0, 10)} UTC.`);
  }
  return `${lines.join("\n")}\n`;
}

function formatWakeSkippedNotice(name: string, reason: string): string {
  if (reason === "too_soon") {
    return `Wake skipped because this machine woke less than 10 minutes ago. Run "t3modal wake ${name}" when ready.\n`;
  }
  if (reason === "budget_exceeded") {
    return `Wake skipped because the monthly budget was reached. Run "t3modal wake ${name} --force" to override.\n`;
  }
  return `Wake skipped (${reason}). Run "t3modal wake ${name}" when ready.\n`;
}

/** The wake or create the budget refused, as the command that repeats it, without --force. */
function forcedCommand(command: ParsedApiCommand | null): { verb: string; name: string; args: string } | null {
  if (command?.kind === "wake") {
    return { verb: "wake", name: command.name, args: `wake ${command.name}` };
  }
  if (command?.kind === "project-add") {
    // project add has no --force in v1, so a forced wake comes first.
    return { verb: "wake", name: command.name, args: `wake ${command.name}` };
  }
  if (command?.kind === "create") {
    const { name, size, t3Version } = command.body;
    const options = [...(size !== undefined ? [`--size ${size}`] : []), ...(t3Version !== undefined ? [`--t3-version ${t3Version}`] : [])];
    return { verb: "create", name, args: ["create", name, ...options].join(" ") };
  }
  return null;
}

function formatCliError(err: unknown, command: ParsedApiCommand | null): string {
  if (err instanceof LocalApiClientError) {
    const { spentUsd, monthlyUsd } = err.details;
    const forced = forcedCommand(command);
    if (err.code === "budget_exceeded" && forced !== null && typeof spentUsd === "number" && typeof monthlyUsd === "number") {
      return (
        `${budgetReachedSentence(monthlyUsd, spentUsd)} ` +
        `Run "t3modal ${forced.args} --force" to ${forced.verb} ${forced.name} anyway` +
        (command?.kind === "project-add" ? ", then run this command again." : ".")
      );
    }
    if (err.code === "budget_exceeded" && !err.message.includes("--force")) {
      return `${err.message}. Pass --force to override the monthly budget for one ${forced?.verb ?? "wake"}.`;
    }
    if (command?.kind === "sleep" && (err.code === "busy" || err.code === "sleep_cancelled")) {
      return withSentence(err.message, `Run "t3modal sleep ${command.name}" again in a minute.`);
    }
    if (err.code === "agent_working" && !err.message.includes("--anyway")) {
      return `${err.message}. Pass --anyway to delete anyway.`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
