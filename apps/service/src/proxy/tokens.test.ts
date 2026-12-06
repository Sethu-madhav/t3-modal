import { describe, expect, test } from "bun:test";
import { MemorySecrets } from "../api/fake-deps.ts";
import { ProxyTokens } from "./tokens.ts";

const MINUTE = 60_000;

/** Like the Keychain, each call finishes on a later turn, so a read and write that interleave lose a hash. */
class SlowSecrets extends MemorySecrets {
  /** How many of the next set calls fail. */
  failSets = 0;
  override async get(k: string) {
    await Bun.sleep(1);
    return super.get(k);
  }
  override async set(k: string, v: string) {
    await Bun.sleep(1);
    if (this.failSets > 0) {
      this.failSets -= 1;
      throw new Error("Keychain write failed");
    }
    return super.set(k, v);
  }
  override async delete(k: string) {
    await Bun.sleep(1);
    return super.delete(k);
  }
}

function makeTokens(secrets = new MemorySecrets(), start = 1_000_000) {
  let now = start;
  const logs: string[] = [];
  const tokens = new ProxyTokens({ secrets, clock: () => now, log: (line) => logs.push(line) });
  return {
    tokens,
    secrets,
    logs,
    advance(ms: number) {
      now += ms;
    },
  };
}

/** A store whose next get reads the entry at once but answers only when released, like a slow Keychain read. */
class HeldSecrets extends MemorySecrets {
  private gate: Promise<void> | null = null;
  holdNextGet(): { release: () => void } {
    let release!: () => void;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release };
  }
  override async get(k: string) {
    const value = await super.get(k);
    const gate = this.gate;
    if (gate !== null) {
      this.gate = null;
      await gate;
    }
    return value;
  }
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

  test("making a new code at exactly 15 minutes keeps an older code usable", async () => {
    const { tokens, advance } = makeTokens();
    const { code } = tokens.newPairingCode("m_a");
    advance(15 * MINUTE);

    tokens.newPairingCode("m_b");

    expect(await tokens.redeem("m_a", code)).not.toBeNull();
  });

  test("a code made for one machine fails on another machine", async () => {
    const { tokens } = makeTokens();
    const { code } = tokens.newPairingCode("m_a");

    expect(await tokens.redeem("m_b", code)).toBeNull();
    expect(await tokens.redeem("m_a", code)).not.toBeNull();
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

    expect(await tokens.revoke("m_a")).toEqual({ removed: 2, corrupt: false });

    expect(await tokens.redeem("m_a", unused)).toBeNull();
    expect(await tokens.redeem("m_b", otherUnused)).not.toBeNull();

    expect(await tokens.verify("m_a", first)).toBe(false);
    expect(await tokens.verify("m_a", second)).toBe(false);
    expect(await secrets.get("machine:m_a:proxy-tokens")).toBeNull();
    expect(await tokens.verify("m_b", other)).toBe(true);
    expect(await tokens.revoke("m_a")).toEqual({ removed: 0, corrupt: false });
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

  test("revoke clears a corrupt entry and its unused links, logs a fixed line, and pairing works again", async () => {
    const { tokens, secrets, logs } = makeTokens();
    const raw = '["leaked-looking-entry-contents"]';
    await secrets.set("machine:m_a:proxy-tokens", raw);
    const unused = tokens.newPairingCode("m_a").code;

    expect(await tokens.revoke("m_a")).toEqual({ removed: 0, corrupt: true });

    expect(await secrets.get("machine:m_a:proxy-tokens")).toBeNull();
    expect(await tokens.redeem("m_a", unused)).toBeNull();
    expect(logs).toEqual(["cleared the corrupt Keychain entry machine:m_a:proxy-tokens"]);
    const token = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;
    expect(await tokens.verify("m_a", token)).toBe(true);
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
    const { tokens } = makeTokens(new SlowSecrets());
    const codeA = tokens.newPairingCode("m_a").code;
    const codeB = tokens.newPairingCode("m_a").code;

    const [first, second] = await Promise.all([tokens.redeem("m_a", codeA), tokens.redeem("m_a", codeB)]);

    expect(await tokens.verify("m_a", first!)).toBe(true);
    expect(await tokens.verify("m_a", second!)).toBe(true);
  });

  test("a revoke that starts while a redemption writes still ends the new token", async () => {
    const { tokens, secrets } = makeTokens(new SlowSecrets());
    const code = tokens.newPairingCode("m_a").code;

    const [token, revoked] = await Promise.all([tokens.redeem("m_a", code), tokens.revoke("m_a")]);

    expect(revoked).toEqual({ removed: 1, corrupt: false });
    expect(await tokens.verify("m_a", token!)).toBe(false);
    expect(await secrets.get("machine:m_a:proxy-tokens")).toBeNull();
  });

  test("a redemption that starts after a revoke gets nothing", async () => {
    const { tokens } = makeTokens(new SlowSecrets());
    const code = tokens.newPairingCode("m_a").code;

    const [revoked, token] = await Promise.all([tokens.revoke("m_a"), tokens.redeem("m_a", code)]);

    expect(revoked).toEqual({ removed: 0, corrupt: false });
    expect(token).toBeNull();
  });

  test("a failed Keychain write fails that pairing, and the next pairing works", async () => {
    const secrets = new SlowSecrets();
    const { tokens } = makeTokens(secrets);
    secrets.failSets = 1;

    await expect(tokens.redeem("m_a", tokens.newPairingCode("m_a").code)).rejects.toThrow("Keychain write failed");

    const token = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;
    expect(await tokens.verify("m_a", token)).toBe(true);
    expect(JSON.parse((await secrets.get("machine:m_a:proxy-tokens"))!)).toHaveLength(1);
  });

  test("a revoke whose Keychain read fails throws and deletes nothing", async () => {
    class UnreadableSecrets extends MemorySecrets {
      override async get(_k: string): Promise<string | null> {
        throw new Error("Keychain locked");
      }
    }
    const secrets = new UnreadableSecrets();
    await secrets.set("machine:m_a:proxy-tokens", "[]");
    const { tokens, logs } = makeTokens(secrets);

    await expect(tokens.revoke("m_a")).rejects.toThrow("Keychain locked");

    expect(await MemorySecrets.prototype.get.call(secrets, "machine:m_a:proxy-tokens")).toBe("[]");
    expect(logs).toEqual([]);
  });

  test("verify never reads the Keychain after a pairing or a revoke, which keep its copy current", async () => {
    class CountingSecrets extends MemorySecrets {
      gets = 0;
      override async get(k: string) {
        this.gets += 1;
        return super.get(k);
      }
    }
    const secrets = new CountingSecrets();
    const { tokens } = makeTokens(secrets);
    const first = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;
    const second = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;

    let before = secrets.gets;
    for (let i = 0; i < 5; i += 1) expect(await tokens.verify("m_a", first)).toBe(true);
    expect(await tokens.verify("m_a", second)).toBe(true);
    expect(secrets.gets).toBe(before);

    await tokens.revoke("m_a");
    before = secrets.gets;
    expect(await tokens.verify("m_a", first)).toBe(false);
    expect(await tokens.verify("m_a", second)).toBe(false);
    expect(secrets.gets).toBe(before);
  });

  test("after a restart, verify reads the Keychain once and then answers from memory", async () => {
    class CountingSecrets extends MemorySecrets {
      gets = 0;
      override async get(k: string) {
        this.gets += 1;
        return super.get(k);
      }
    }
    const secrets = new CountingSecrets();
    const first = makeTokens(secrets);
    const token = (await first.tokens.redeem("m_a", first.tokens.newPairingCode("m_a").code))!;
    const restarted = makeTokens(secrets);
    secrets.gets = 0;

    for (let i = 0; i < 5; i += 1) expect(await restarted.tokens.verify("m_a", token)).toBe(true);

    expect(secrets.gets).toBe(1);
  });

  test("a cold read that answers after a revoke never brings the revoked token back", async () => {
    const secrets = new HeldSecrets();
    const first = makeTokens(secrets);
    const token = (await first.tokens.redeem("m_a", first.tokens.newPairingCode("m_a").code))!;
    const { tokens } = makeTokens(secrets);
    const held = secrets.holdNextGet();

    const slowVerify = tokens.verify("m_a", token);
    await Bun.sleep(1);
    await tokens.revoke("m_a");
    held.release();
    await slowVerify;

    expect(await tokens.verify("m_a", token)).toBe(false);
  });

  test("a cold read that answers after a pairing never drops the new token", async () => {
    const secrets = new HeldSecrets();
    const { tokens } = makeTokens(secrets);
    const held = secrets.holdNextGet();

    const slowVerify = tokens.verify("m_a", "some-other-token");
    await Bun.sleep(1);
    const token = (await tokens.redeem("m_a", tokens.newPairingCode("m_a").code))!;
    held.release();
    expect(await slowVerify).toBe(false);

    expect(await tokens.verify("m_a", token)).toBe(true);
  });

  test("verifies that arrive together on a cold cache share one Keychain read", async () => {
    class CountingSecrets extends SlowSecrets {
      gets = 0;
      override async get(k: string) {
        this.gets += 1;
        return super.get(k);
      }
    }
    const secrets = new CountingSecrets();
    const first = makeTokens(secrets);
    const token = (await first.tokens.redeem("m_a", first.tokens.newPairingCode("m_a").code))!;
    const { tokens } = makeTokens(secrets);
    secrets.gets = 0;

    const answers = await Promise.all(Array.from({ length: 5 }, () => tokens.verify("m_a", token)));

    expect(answers).toEqual([true, true, true, true, true]);
    expect(secrets.gets).toBe(1);
  });

  test("a Keychain read that fails leaves the next verify free to read again", async () => {
    class FlakySecrets extends MemorySecrets {
      failNext = false;
      override async get(k: string) {
        if (this.failNext) {
          this.failNext = false;
          throw new Error("Keychain locked");
        }
        return super.get(k);
      }
    }
    const secrets = new FlakySecrets();
    const first = makeTokens(secrets);
    const token = (await first.tokens.redeem("m_a", first.tokens.newPairingCode("m_a").code))!;
    const { tokens } = makeTokens(secrets);
    secrets.failNext = true;

    await expect(tokens.verify("m_a", token)).rejects.toThrow("Keychain locked");

    expect(await tokens.verify("m_a", token)).toBe(true);
  });
});
