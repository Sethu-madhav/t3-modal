/**
 * Pairing codes and proxy tokens for the proxy's own auth server (implementation.md §10.2).
 * A pairing code lives in memory only, works once and lasts 15 minutes. A proxy token never
 * expires on its own. The Keychain keeps only each token's SHA-256 hash, one entry per machine.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { secretKeys, type SecretStore } from "../keychain/index.ts";

export const PAIRING_CODE_TTL_MS = 15 * 60_000;

const SHA256_HEX = /^[0-9a-f]{64}$/i;

export type ProxyTokensOptions = {
  secrets: SecretStore;
  clock?: () => number;
  log?: (line: string) => void;
};

/** What a revoke did. `corrupt` says the entry couldn't be read and was cleared, so its count is unknown. */
export type RevokeResult = { removed: number; corrupt: boolean };

export class CorruptEntryError extends Error {
  constructor(key: string) {
    super(`Keychain entry ${key} is corrupt. Run "t3modal pair <name> --revoke" to clear it.`);
    this.name = "CorruptEntryError";
  }
}

export type PairingCode = { code: string; expiresAt: number };

export class ProxyTokens {
  private readonly secrets: SecretStore;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly codes = new Map<string, { machineId: string; expiresAt: number }>();
  /** Each machine's hashes as last read or written, so verify doesn't read the Keychain on every request. */
  private readonly cache = new Map<string, readonly string[]>();
  /** The one Keychain read verify has in flight for each machine. */
  private readonly reads = new Map<string, Promise<readonly string[]>>();
  /** The last write to each machine's entry, so two writes never read the same list. */
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(opts: ProxyTokensOptions) {
    this.secrets = opts.secrets;
    this.clock = opts.clock ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
  }

  /** A new pairing code for the machine, valid once for 15 minutes. */
  newPairingCode(machineId: string): PairingCode {
    // Expired codes that were never used would otherwise stay in memory until a restart.
    const now = this.clock();
    for (const [stale, entry] of this.codes) {
      if (now > entry.expiresAt) {
        this.codes.delete(stale);
      }
    }
    const code = randomSecret();
    const expiresAt = now + PAIRING_CODE_TTL_MS;
    this.codes.set(code, { machineId, expiresAt });
    return { code, expiresAt };
  }

  /** Spends a pairing code and returns a new proxy token, or null if the code isn't valid here. */
  async redeem(machineId: string, code: string): Promise<string | null> {
    const entry = this.codes.get(code);
    if (entry === undefined || entry.machineId !== machineId) {
      return null;
    }
    this.codes.delete(code);
    if (this.clock() > entry.expiresAt) {
      return null;
    }
    const token = randomSecret();
    await this.serialize(machineId, async () => {
      const hashes = [...(await this.read(machineId)), sha256Hex(token)];
      await this.secrets.set(secretKeys.proxyTokens(machineId), JSON.stringify(hashes));
      // Only a saved hash reaches memory.
      this.remember(machineId, hashes);
    });
    return token;
  }

  /** Whether the token is one of the machine's proxy tokens. */
  async verify(machineId: string, token: string): Promise<boolean> {
    const presented = Buffer.from(sha256Hex(token), "hex");
    let found = false;
    // Every stored hash is compared, each in constant time, so the timing shows nothing about a match.
    for (const hash of await this.load(machineId)) {
      if (timingSafeEqual(presented, Buffer.from(hash, "hex"))) {
        found = true;
      }
    }
    return found;
  }

  /**
   * Removes every proxy token of the machine and its unused pairing codes. A corrupt entry is
   * cleared too, since revoking is how the user resets it.
   */
  async revoke(machineId: string): Promise<RevokeResult> {
    for (const [code, entry] of this.codes) {
      if (entry.machineId === machineId) {
        this.codes.delete(code);
      }
    }
    return this.serialize(machineId, async () => {
      const key = secretKeys.proxyTokens(machineId);
      let result: RevokeResult;
      try {
        result = { removed: (await this.read(machineId)).length, corrupt: false };
      } catch (err) {
        if (!(err instanceof CorruptEntryError)) {
          throw err;
        }
        // A fixed line. The entry's contents never reach the log.
        this.log(`cleared the corrupt Keychain entry ${key}`);
        result = { removed: 0, corrupt: true };
      }
      await this.secrets.delete(key);
      this.remember(machineId, []);
      return result;
    });
  }

  private serialize<T>(machineId: string, write: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(machineId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    this.writes.set(machineId, next);
    return next;
  }

  /**
   * The machine's hashes for verify: from memory, or from one Keychain read shared by every verify
   * that arrives while it is out. Every write fills the cache, so a read that a write overtook finds
   * the cache full and drops its stale answer.
   */
  private async load(machineId: string): Promise<readonly string[]> {
    const cached = this.cache.get(machineId);
    if (cached !== undefined) {
      return cached;
    }
    let read = this.reads.get(machineId);
    if (read === undefined) {
      read = this.read(machineId).finally(() => this.reads.delete(machineId));
      this.reads.set(machineId, read);
    }
    const hashes = await read;
    if (!this.cache.has(machineId)) {
      this.cache.set(machineId, hashes);
    }
    return this.cache.get(machineId)!;
  }

  /** Keeps a write's result in memory, where it wins over any read that was already out. */
  private remember(machineId: string, hashes: readonly string[]): void {
    this.cache.set(machineId, hashes);
  }

  private async read(machineId: string): Promise<readonly string[]> {
    const key = secretKeys.proxyTokens(machineId);
    const raw = await this.secrets.get(key);
    if (raw === null) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    // A corrupt entry is never rewritten, so a later fix can still recover the hashes it held.
    if (!Array.isArray(parsed) || !parsed.every((hash) => typeof hash === "string" && SHA256_HEX.test(hash))) {
      throw new CorruptEntryError(key);
    }
    return parsed as string[];
  }
}

function randomSecret(): string {
  return randomBytes(32).toString("base64url");
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
