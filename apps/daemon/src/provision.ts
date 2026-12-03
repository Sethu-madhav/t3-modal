/**
 * Provisioning (implementation.md §7.4). The daemon's POST /provision runs it, and running it twice
 * changes nothing the second time.
 */
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type ProvisionOptions = {
  /** The user t3's home. */
  home: string;
  /** The image's /opt/t3modal, which holds the daemon bundle and the controller's revision. */
  sourceDir: string;
  /** T3's program, ~/.local/bin/t3. */
  t3Bin: string;
  /**
   * The bytes of the bundle this daemon runs, read when it started. Its file, /opt/t3modal/daemon.mjs
   * before the first install and ~/.t3modal/daemon.mjs after, may change while it runs.
   */
  runningBundle: Buffer;
  /** T3's installer, https://t3.codes/install.sh. */
  installUrl: string;
  /** Restarts T3 through init.sh's loop, so it runs the version just installed. */
  restartT3: () => Promise<unknown>;
  /** How long install.sh may run before it is killed. Defaults to INSTALL_TIMEOUT_MS. */
  installTimeoutMs?: number;
  log: (line: string) => void;
};

export type ProvisionRequest = { t3Version: string; mintUpstream: boolean };

/** The upstream token is there only when the request asked for one. */
export type ProvisionAnswer = { environmentId: string; upstreamToken?: string };

/** What the last run set up: T3's installed version and the controller revision of the image it installed from. */
export type Provisioned = { t3Version: string; revision: string };

/** The answer for the caller, and whether the daemon must restart to run a bundle it installed. */
export type ProvisionResult = { answer: ProvisionAnswer; restartDaemon: boolean };

export type Provisioner = ReturnType<typeof createProvisioner>;

/**
 * How long T3 tokens last. T3's default is 30 days, and a machine lives for months. The daemon's
 * token is minted once, so a shorter one would quietly break the idle tracker.
 */
export const TOKEN_TTL = "3650d";

/** How long running install.sh may take. It downloads T3's release, about 100 MB. */
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** The largest install.sh download the provisioner will buffer. */
export const MAX_INSTALLER_BYTES = 1024 * 1024;

export function createProvisioner(opts: ProvisionOptions) {
  const settingsPath = join(opts.home, ".t3", "userdata", "settings.json");
  const configPath = join(opts.home, ".t3modal", "config.json");
  const daemonPath = join(opts.home, ".t3modal", "daemon.mjs");
  const installerPath = join(opts.home, ".t3modal", "t3-install.sh");
  const restartPendingPath = join(opts.home, ".t3modal", "t3-restart-pending");
  /** config.json holds the read-only token, so only the user t3 may read it. */
  const writeConfig = (config: Record<string, unknown>) => writeAtomic(configPath, JSON.stringify(config, null, 2) + "\n", 0o600);

  /** Only the user's home, PATH and locale reach T3's program and its installer, never the machine secret. */
  const baseEnv = () => ({ HOME: opts.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" });

  /** Runs T3's program and returns its stdout. */
  function t3(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(opts.t3Bin, args, { env: baseEnv(), timeout: 60_000 }, (error, stdout) => {
        // The error names the arguments and holds the exit code or signal, never stdout or stderr.
        if (error) reject(new Error(`t3 ${args.slice(0, 3).join(" ")} failed: ${error.code ?? error.signal}`));
        else resolve(stdout);
      });
    });
  }

  /**
   * Installs a T3 version with T3's installer, as the image build does (§7.1). The installer goes to
   * a file before sh runs it, so a broken download never runs as a partial script. It swaps the t3
   * command only once the release is in place, so a failed install leaves the old one.
   */
  async function installT3(version: string): Promise<void> {
    const got = await fetch(opts.installUrl, { signal: AbortSignal.timeout(60_000) });
    if (!got.ok) throw new Error(`downloading install.sh failed: HTTP ${got.status}`);
    const script = await readBounded(got, MAX_INSTALLER_BYTES);
    if (script.length === 0) throw new Error("downloading install.sh returned an empty script");
    mkdirSync(dirname(installerPath), { recursive: true });
    rmSync(installerPath, { force: true });
    try {
      writeFileSync(installerPath, script, { mode: 0o600 });
      await runInstaller(version);
    } finally {
      rmSync(installerPath, { force: true });
    }
  }

  /** Runs the downloaded install.sh with stdio ignored so verbose progress output never hits a buffer cap. */
  function runInstaller(version: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn("sh", [installerPath], {
        env: { ...baseEnv(), T3CODE_VERSION: version },
        cwd: opts.home,
        stdio: "ignore",
        detached: true,
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, opts.installTimeoutMs ?? INSTALL_TIMEOUT_MS);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`installing T3 ${version} failed: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error(`installing T3 ${version} timed out`));
        else if (code === 0) resolve();
        else reject(new Error(`installing T3 ${version} failed: ${code ?? signal}`));
      });
    });
  }

  /** Mints a T3 session token with the given scopes. The token comes back on stdout, never in argv. */
  async function mint(scopes: string[], label: string): Promise<string> {
    const scopeArgs = scopes.flatMap((s) => ["--scope", s]);
    const token = (await t3(["auth", "session", "issue", ...scopeArgs, "--ttl", TOKEN_TTL, "--label", label, "--token-only"])).trim();
    if (!/^\S+$/.test(token)) throw new Error(`t3 auth session issue printed no token`);
    return token;
  }

  async function provision(req: ProvisionRequest): Promise<ProvisionResult> {
    // T3 first, so no t3 command of a new version meets a T3 server of the old one.
    const installed = await installedT3Version();
    if (installed !== req.t3Version) {
      opts.log(`installing T3 ${req.t3Version} over ${installed}`);
      await installT3(req.t3Version);
      const now = await installedT3Version();
      if (now !== req.t3Version) throw new Error(`t3 --version reports ${now} after installing ${req.t3Version}`);
      writeAtomic(restartPendingPath, "", 0o600);
    }
    if (existsSync(restartPendingPath)) {
      await opts.restartT3();
      rmSync(restartPendingPath, { force: true });
    }

    // T3 watches settings.json and takes the change without a restart.
    const settings = readJsonFile(settingsPath);
    if (settings.linkedEnvironmentsEnabled !== true) {
      settings.linkedEnvironmentsEnabled = true;
      writeAtomic(settingsPath, JSON.stringify(settings, null, 2) + "\n", 0o600);
    }

    // The idle tracker reads t3Token from config.json at every check.
    const config = readJsonFile(configPath);
    if (typeof config.t3Token !== "string" || config.t3Token === "") {
      config.t3Token = await mint(["orchestration:read"], "t3modal-daemon");
      writeConfig(config);
    } else if ((statSync(configPath).mode & 0o777) !== 0o600) {
      chmodSync(configPath, 0o600);
    }

    // init.sh runs ~/.t3modal/daemon.mjs once it exists.
    const bundle = readFileSync(join(opts.sourceDir, "daemon.mjs"));
    const restartDaemon = !opts.runningBundle.equals(bundle);
    if (!readOrNull(daemonPath)?.equals(bundle)) writeAtomic(daemonPath, bundle, 0o644);

    const environmentId = readFileSync(join(opts.home, ".t3", "userdata", "environment-id"), "utf8").trim();
    if (environmentId === "") throw new Error("environment-id is empty");
    const answer: ProvisionAnswer = { environmentId };
    // The proxy acts for T3 Code, so its token has T3's standard client scopes, which T3 gives when
    // no --scope is named. It goes back once and is kept nowhere on the machine.
    if (req.mintUpstream) answer.upstreamToken = await mint([], "t3modal-proxy");

    // Recorded last, so a run that fails leaves the laptop a reason to run it again. A run that
    // installed a new daemon records nothing either: the new daemon's code hasn't run yet, so the
    // laptop calls again once it starts.
    if (restartDaemon) return { answer, restartDaemon };
    const revision = readFileSync(join(opts.sourceDir, "revision"), "utf8").trim();
    if (revision === "") throw new Error("revision is empty");
    // The T3 step above made the installed version the one asked for.
    const done: Provisioned = { t3Version: req.t3Version, revision };
    const latest = readJsonFile(configPath);
    const prev = latest.provisioned as { t3Version?: unknown; revision?: unknown } | null | undefined;
    if (prev?.t3Version !== done.t3Version || prev?.revision !== done.revision) {
      latest.provisioned = done;
      writeConfig(latest);
    }
    return { answer, restartDaemon };
  }

  /** The version `t3 --version` reports, such as 0.1.10 from "t3 v0.1.10". */
  async function installedT3Version(): Promise<string> {
    const version = /[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?/.exec(await t3(["--version"]))?.[0];
    if (version === undefined) throw new Error("t3 --version printed no version");
    return version;
  }

  /** What the last successful run recorded, or null before one. */
  function provisioned(): Provisioned | null {
    try {
      const p = (readJsonFile(configPath).provisioned ?? null) as Provisioned | null;
      return p !== null && typeof p.t3Version === "string" && p.t3Version !== "" && typeof p.revision === "string" && p.revision !== ""
        ? { t3Version: p.t3Version, revision: p.revision }
        : null;
    } catch {
      return null;
    }
  }

  return { provision, provisioned };
}

/** A JSON object from a file, or {} if the file is missing. Anything else that isn't an object throws. */
function readJsonFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} is not a JSON object`);
  return value as Record<string, unknown>;
}

/** A file's bytes, or null if it is missing. */
function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Reads a fetch response up to maxBytes while streaming, cancelling the stream if it passes the limit. */
async function readBounded(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`downloading install.sh failed: response over ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** Writes a file through a temporary file and a rename, so no reader sees half of it. */
function writeAtomic(path: string, text: string | Buffer, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true }); // the mode applies only to a new file
  try {
    writeFileSync(tmp, text, { mode });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
