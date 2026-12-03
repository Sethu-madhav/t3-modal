/**
 * macOS launchd agent plist generation and launchctl installation
 * (implementation.md §8.1, §14).
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../state/index.ts";

export const LAUNCHD_LABEL = "dev.t3modal.service";

export type LaunchAgentOptions = {
  binaryPath: string;
  logDir: string;
  label?: string;
  args?: string[];
  env?: Record<string, string>;
};

export type LaunchctlCallResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type LaunchctlRunner = (args: string[]) => Promise<LaunchctlCallResult>;

export type LaunchdManagerOptions = {
  plistPath: string;
  binaryPath: string;
  logDir: string;
  uid?: number;
  label?: string;
  args?: string[];
  env?: Record<string, string>;
  run?: LaunchctlRunner;
  sleep?: (ms: number) => Promise<void>;
};

const BOOTSTRAP_RETRY_ATTEMPTS = 4;
const BOOTSTRAP_RETRY_DELAY_MS = 250;

/** Default launchd agent plist path under the user's home directory (§8.1). */
export function defaultPlistPath(homeDir: string): string {
  return join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

/** Builds a valid macOS launchd PropertyList XML string for the laptop service. */
export function buildLaunchAgentPlist(opts: LaunchAgentOptions): string {
  if (opts.binaryPath.trim() === "") {
    throw new Error("binaryPath must not be empty");
  }
  if (opts.logDir.trim() === "") {
    throw new Error("logDir must not be empty");
  }
  const label = (opts.label ?? LAUNCHD_LABEL).trim();
  if (label === "") {
    throw new Error("launchd label must not be empty");
  }
  const programArgs = [opts.binaryPath, ...(opts.args ?? ["service"])];
  const logPath = join(opts.logDir, "service.log");
  const envEntries = opts.env ? Object.entries(opts.env).sort(([a], [b]) => a.localeCompare(b)) : [];

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
  ];

  if (envEntries.length > 0) {
    lines.push("  <key>EnvironmentVariables</key>", "  <dict>");
    for (const [key, value] of envEntries) {
      lines.push(`    <key>${escapeXml(key)}</key>`, `    <string>${escapeXml(value)}</string>`);
    }
    lines.push("  </dict>");
  }

  lines.push("</dict>", "</plist>", "");
  return lines.join("\n");
}

export class LaunchdManager {
  readonly plistPath: string;
  readonly binaryPath: string;
  readonly logDir: string;
  private readonly uid: number;
  private readonly label: string;
  private readonly args: string[] | undefined;
  private readonly env: Record<string, string> | undefined;
  private readonly run: LaunchctlRunner;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: LaunchdManagerOptions) {
    if (opts.plistPath.trim() === "") {
      throw new Error("plistPath must not be empty");
    }
    const label = (opts.label ?? LAUNCHD_LABEL).trim();
    if (label === "") {
      throw new Error("launchd label must not be empty");
    }
    this.plistPath = opts.plistPath;
    this.binaryPath = opts.binaryPath;
    this.logDir = opts.logDir;
    this.uid = opts.uid ?? (process.getuid ? process.getuid() : 0);
    this.label = label;
    this.args = opts.args;
    this.env = opts.env;
    this.run = opts.run ?? defaultLaunchctlRunner;
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private domain(): string {
    return `gui/${this.uid}`;
  }

  private serviceTarget(): string {
    return `${this.domain()}/${this.label}`;
  }

  async install(): Promise<void> {
    mkdirSync(this.logDir, { recursive: true });
    const xml = buildLaunchAgentPlist({
      binaryPath: this.binaryPath,
      logDir: this.logDir,
      label: this.label,
      args: this.args,
      env: this.env,
    });
    const unloaded = await this.run(["bootout", this.serviceTarget()]);
    writeAtomic(this.plistPath, xml, 0o644);

    const maxAttempts = unloaded.exitCode === 0 ? BOOTSTRAP_RETRY_ATTEMPTS : 1;
    let loaded: LaunchctlCallResult = { exitCode: 1, stdout: "", stderr: "" };
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      loaded = await this.run(["bootstrap", this.domain(), this.plistPath]);
      if (loaded.exitCode === 0) {
        return;
      }
      if (loaded.exitCode !== 5 || attempt === maxAttempts) {
        break;
      }
      await this.sleepFn(BOOTSTRAP_RETRY_DELAY_MS);
    }
    const detail = (loaded.stderr || loaded.stdout || `exit code ${loaded.exitCode}`).trim();
    throw new Error(`launchctl bootstrap failed: ${detail}`);
  }

  async uninstall(): Promise<void> {
    await this.run(["bootout", this.serviceTarget()]);
    rmSync(this.plistPath, { force: true });
  }
}

async function defaultLaunchctlRunner(args: string[]): Promise<LaunchctlCallResult> {
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
