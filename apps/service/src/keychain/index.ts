/**
 * Secret storage backed by macOS Keychain via Bun.secrets (implementation.md §8.5).
 * Bun.secrets calls macOS Security.framework directly and never puts secrets on a command line.
 */
import { secrets } from "bun";

export const DEFAULT_KEYCHAIN_SERVICE = "dev.t3modal";

/** Persistent secret store for admin tokens, machine secrets and upstream T3 tokens. */
export type SecretStore = {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
};

/** Stable Keychain entry names for t3modal secrets. */
export const secretKeys = {
  adminToken: (): string => "admin-token",
  machineSecret: (machineId: string): string => `machine:${machineId}:secret`,
  upstreamToken: (machineId: string): string => `machine:${machineId}:upstream`,
  /** A JSON list of the SHA-256 hashes of the machine's proxy tokens, never the tokens. */
  proxyTokens: (machineId: string): string => `machine:${machineId}:proxy-tokens`,
};

/** SecretStore implementation backed by Bun.secrets (macOS Keychain Services). */
export class BunKeychain implements SecretStore {
  readonly service: string;

  constructor(service: string = DEFAULT_KEYCHAIN_SERVICE) {
    if (service.trim() === "") {
      throw new Error("Keychain service name must not be empty");
    }
    this.service = service;
  }

  async get(name: string): Promise<string | null> {
    assertNonEmpty(name, "Secret name");
    return secrets.get({ service: this.service, name });
  }

  async set(name: string, value: string): Promise<void> {
    assertNonEmpty(name, "Secret name");
    assertNonEmpty(value, "Secret value");
    await secrets.set({ service: this.service, name, value });
  }

  async delete(name: string): Promise<boolean> {
    assertNonEmpty(name, "Secret name");
    return secrets.delete({ service: this.service, name });
  }
}

function assertNonEmpty(value: string, label: string): void {
  if (value.trim() === "") {
    throw new Error(`${label} must not be empty`);
  }
}
