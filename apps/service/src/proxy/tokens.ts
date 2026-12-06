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
};

export type PairingCode = { code: string; expiresAt: number };

export class ProxyTokens {
  private readonly secrets: SecretStore;
  private readonly clock: () => number;
  private readonly codes = new Map<string, { machineId: string; expiresAt: number }>();
  /** The last write to each machine's entry, so two writes never read the same list. */
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(opts: ProxyTokensOptions) {
    this.secrets = opts.secrets;
    this.clock = opts.clock ?? (() => Date.now());
  }

  /** A new pairing code for the machine, valid once for 15 minutes. */
  newPairingCode(machineId: string): PairingCode {
    const code = randomSecret();
    const expiresAt = this.clock() + PAIRING_CODE_TTL_MS;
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
      const hashes = await this.load(machineId);
      hashes.push(sha256Hex(token));
      await this.secrets.set(secretKeys.proxyTokens(machineId), JSON.stringify(hashes));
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

  /** Removes every proxy token of the machine and its unused pairing codes. Returns how many tokens it removed. */
  async revoke(machineId: string): Promise<number> {
    for (const [code, entry] of this.codes) {
      if (entry.machineId === machineId) {
        this.codes.delete(code);
      }
    }
    return this.serialize(machineId, async () => {
      const hashes = await this.load(machineId);
      await this.secrets.delete(secretKeys.proxyTokens(machineId));
      return hashes.length;
    });
  }

  private serialize<T>(machineId: string, write: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(machineId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    this.writes.set(machineId, next);
    return next;
  }

  private async load(machineId: string): Promise<string[]> {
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
      throw new Error(`Keychain entry ${key} is corrupt. Run "t3modal pair <name> --revoke" to clear it.`);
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
