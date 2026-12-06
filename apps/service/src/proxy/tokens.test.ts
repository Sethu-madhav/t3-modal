import { describe, expect, test } from "bun:test";
import { MemorySecrets } from "../api/fake-deps.ts";
import { ProxyTokens } from "./tokens.ts";

const MINUTE = 60_000;

function makeTokens(secrets = new MemorySecrets(), start = 1_000_000) {
  let now = start;
  const tokens = new ProxyTokens({ secrets, clock: () => now });
  return {
    tokens,
    secrets,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("proxy tokens", () => {
  test("a pairing code redeems once for a proxy token", async () => {
    const { tokens } = makeTokens();
    const { code } = tokens.newPairingCode("m_a");

    const token = await tokens.redeem("m_a", code);

    expect(token).not.toBeNull();
    expect(await tokens.verify("m_a", token!)).toBe(true);
    expect(await tokens.redeem("m_a", code)).toBeNull();
  });

  test("a pairing code fails one ms after its 15 minutes", async () => {
    const { tokens, advance } = makeTokens();
    const { code, expiresAt } = tokens.newPairingCode("m_a");
    expect(expiresAt).toBe(1_000_000 + 15 * MINUTE);

    advance(15 * MINUTE + 1);

    expect(await tokens.redeem("m_a", code)).toBeNull();
  });

  test("a pairing code still works at exactly 15 minutes", async () => {
    const { tokens, advance } = makeTokens();
    const { code } = tokens.newPairingCode("m_a");

    advance(15 * MINUTE);

    expect(await tokens.redeem("m_a", code)).not.toBeNull();
  });

  test("a code made for one machine fails on another machine", async () => {
    const { tokens } = makeTokens();
    const { code } = tokens.newPairingCode("m_a");

    expect(await tokens.redeem("m_b", code)).toBeNull();
  });

  test("the Keychain holds only token hashes, never the token or the code", async () => {
    const { tokens, secrets } = makeTokens();
    const { code } = tokens.newPairingCode("m_a");
    const token = (await tokens.redeem("m_a", code))!;

    const stored = await secrets.get("machine:m_a:proxy-tokens");
    expect(stored).not.toBeNull();
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(code);
    // The SHA-256 of the token, worked out independently of the store's own code.
    const expected = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    expect(JSON.parse(stored!)).toEqual([expected]);
  });

  test("a proxy token still works after a restart", async () => {
    const first = makeTokens();
    const token = (await first.tokens.redeem("m_a", first.tokens.newPairingCode("m_a").code))!;

    const restarted = makeTokens(first.secrets);

    expect(await restarted.tokens.verify("m_a", token)).toBe(true);
    expect(await restarted.tokens.verify("m_a", `${token}x`)).toBe(false);
    expect(await restarted.tokens.verify("m_b", token)).toBe(false);
  });

  test("revoke ends every token of the machine", async () => {
    const { tokens, secrets } = makeTokens();
    const first = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;
    const second = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;
    const other = (await tokens.redeem("m_b", tokens.newPairingCode("m_b").code))!;
    const unused = tokens.newPairingCode("m_a").code;
    const otherUnused = tokens.newPairingCode("m_b").code;

    expect(await tokens.revoke("m_a")).toBe(2);

    expect(await tokens.redeem("m_a", unused)).toBeNull();
    expect(await tokens.redeem("m_b", otherUnused)).not.toBeNull();

    expect(await tokens.verify("m_a", first)).toBe(false);
    expect(await tokens.verify("m_a", second)).toBe(false);
    expect(await secrets.get("machine:m_a:proxy-tokens")).toBeNull();
    expect(await tokens.verify("m_b", other)).toBe(true);
    expect(await tokens.revoke("m_a")).toBe(0);
  });

  test.each([
    ["not JSON", "{"],
    ["not a list", '{"a":1}'],
    ["a short hash", '["abc"]'],
    ["a hash that isn't hex", JSON.stringify(["z".repeat(64)])],
    ["a hash one character too long", JSON.stringify(["a".repeat(65)])],
    ["a hash inside a list", JSON.stringify([["a".repeat(64)]])],
  ])("a token entry holding %s fails pairing and stays as it was", async (_label, raw) => {
    const { tokens, secrets } = makeTokens();
    await secrets.set("machine:m_a:proxy-tokens", raw);
    const { code } = tokens.newPairingCode("m_a");

    await expect(tokens.redeem("m_a", code)).rejects.toThrow("machine:m_a:proxy-tokens is corrupt");
    await expect(tokens.verify("m_a", "anything")).rejects.toThrow("machine:m_a:proxy-tokens is corrupt");
    expect(await secrets.get("machine:m_a:proxy-tokens")).toBe(raw);
  });

  test("a valid entry with uppercase hex still verifies", async () => {
    const { tokens, secrets } = makeTokens();
    const hash = new Bun.CryptoHasher("sha256").update("tok").digest("hex").toUpperCase();
    await secrets.set("machine:m_a:proxy-tokens", JSON.stringify([hash]));

    expect(await tokens.verify("m_a", "tok")).toBe(true);
  });

  test("codes don't survive a restart", async () => {
    const first = makeTokens();
    const { code } = first.tokens.newPairingCode("m_a");

    const restarted = makeTokens(first.secrets);

    expect(await restarted.tokens.redeem("m_a", code)).toBeNull();
  });

  test("two installs pair with the same machine at once, and both tokens work", async () => {
    // Like the Keychain, each call finishes on a later turn, so a read and write that interleave lose a hash.
    class SlowSecrets extends MemorySecrets {
      override async get(k: string) {
        await Bun.sleep(1);
        return super.get(k);
      }
      override async set(k: string, v: string) {
        await Bun.sleep(1);
        return super.set(k, v);
      }
    }
    const { tokens } = makeTokens(new SlowSecrets());
    const codeA = tokens.newPairingCode("m_a").code;
    const codeB = tokens.newPairingCode("m_a").code;

    const [first, second] = await Promise.all([tokens.redeem("m_a", codeA), tokens.redeem("m_a", codeB)]);

    expect(await tokens.verify("m_a", first!)).toBe(true);
    expect(await tokens.verify("m_a", second!)).toBe(true);
  });
});
