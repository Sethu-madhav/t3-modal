import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { BunKeychain, DEFAULT_KEYCHAIN_SERVICE, secretKeys } from "./index.ts";

function testServiceName(): string {
  return `dev.t3modal.test.${process.pid}.${randomBytes(6).toString("hex")}`;
}

describe("BunKeychain", () => {
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanup.length > 0) {
      const fn = cleanup.pop();
      if (fn) await fn();
    }
  });

  test("rejects an empty service name", () => {
    expect(() => new BunKeychain("")).toThrow();
    expect(() => new BunKeychain("   ")).toThrow();
  });

  test("uses dev.t3modal as the default service name and builds stable secret keys", () => {
    expect(DEFAULT_KEYCHAIN_SERVICE).toBe("dev.t3modal");
    expect(secretKeys.adminToken()).toBe("admin-token");
    expect(secretKeys.machineSecret("m_abc123")).toBe("machine:m_abc123:secret");
    expect(secretKeys.upstreamToken("m_abc123")).toBe("machine:m_abc123:upstream");
    expect(secretKeys.proxyTokens("m_abc123")).toBe("machine:m_abc123:proxy-tokens");
  });

  test("stores, reads, overwrites and deletes secrets in macOS Keychain under an isolated service name", async () => {
    const service = testServiceName();
    const keychain = new BunKeychain(service);
    const key = secretKeys.machineSecret("m_roundtrip");
    cleanup.push(async () => {
      await keychain.delete(key);
    });

    await keychain.set(key, "first-secret-value");
    expect(await keychain.get(key)).toBe("first-secret-value");

    await keychain.set(key, "updated-secret-value");
    expect(await keychain.get(key)).toBe("updated-secret-value");

    expect(await keychain.delete(key)).toBe(true);
    expect(await keychain.get(key)).toBeNull();
  });

  test("returns null for a missing secret and false when deleting a missing secret", async () => {
    const service = testServiceName();
    const keychain = new BunKeychain(service);
    const missingKey = secretKeys.upstreamToken("m_missing");

    expect(await keychain.get(missingKey)).toBeNull();
    expect(await keychain.delete(missingKey)).toBe(false);
  });

  test("isolates secrets across distinct service names", async () => {
    const first = new BunKeychain(testServiceName());
    const second = new BunKeychain(testServiceName());
    const key = secretKeys.adminToken();
    cleanup.push(async () => {
      await first.delete(key);
      await second.delete(key);
    });

    await first.set(key, "alpha-token");
    expect(await second.get(key)).toBeNull();
    expect(await first.get(key)).toBe("alpha-token");
  });

  test("rejects empty key names or empty secret values", async () => {
    const keychain = new BunKeychain(testServiceName());
    await expect(keychain.get("")).rejects.toThrow();
    await expect(keychain.set("", "val")).rejects.toThrow();
    await expect(keychain.set("admin-token", "")).rejects.toThrow();
    await expect(keychain.delete("")).rejects.toThrow();
  });
});
