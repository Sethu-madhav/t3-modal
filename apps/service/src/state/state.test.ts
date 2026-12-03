import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_API_PORT,
  DEFAULT_PROXY_BASE_PORT,
  DEFAULT_T3_VERSION,
  StateStore,
  ensureApiToken,
  readApiToken,
  resolveServiceConfig,
  writeAtomic,
  type LocalMachineRecord,
  type ServiceState,
} from "./index.ts";

describe("StateStore and api-token", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-state-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function sampleMachine(overrides: Partial<LocalMachineRecord> = {}): LocalMachineRecord {
    return {
      id: "m_abc123",
      name: "dev",
      size: "default",
      t3Version: "0.1.10",
      port: 4773,
      images: [],
      createdAt: 1_700_000_000_000,
      ...overrides,
    };
  }

  test("reads an empty state when state.json is absent", () => {
    const store = new StateStore(dir);
    expect(store.load()).toEqual({ machines: [], retiredPorts: [] });
  });

  test("writes updates atomically and leaves no temp files behind", () => {
    const store = new StateStore(dir);
    const machine = sampleMachine({
      environmentId: "env_1",
      images: [{ id: "im-1", kind: "checkpoint", takenAt: 1_700_000_001_000 }],
    });
    store.save({
      controllerUrl: "https://controller.example",
      t3Version: "0.1.11",
      apiPort: 3888,
      machines: [machine],
      retiredPorts: [4774],
    });

    const loaded = store.load();
    expect(loaded).toEqual({
      controllerUrl: "https://controller.example",
      t3Version: "0.1.11",
      apiPort: 3888,
      machines: [machine],
      retiredPorts: [4774],
    });
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(statSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
  });

  test("throws when state.json contains invalid JSON or a non-object", () => {
    const store = new StateStore(dir);
    writeFileSync(join(dir, "state.json"), "not-json");
    expect(() => store.load()).toThrow();

    writeFileSync(join(dir, "state.json"), "[]");
    expect(() => store.load()).toThrow();
  });

  test("assigns unique localhost ports starting at 4773 and never reuses active or retired ports", () => {
    const store = new StateStore(dir);
    expect(DEFAULT_PROXY_BASE_PORT).toBe(4773);

    const p1 = store.allocatePort();
    expect(p1).toBe(4773);
    store.upsertMachine(sampleMachine({ id: "m_1", name: "one", port: p1 }));

    const p2 = store.allocatePort();
    expect(p2).toBe(4774);
    store.upsertMachine(sampleMachine({ id: "m_2", name: "two", port: p2 }));

    store.deleteMachine("m_1");
    expect(store.load().retiredPorts).toEqual([4773]);

    const p3 = store.allocatePort();
    expect(p3).toBe(4775);

    // Deleting an unknown id changes nothing and retires no port.
    const missing = store.deleteMachine("m_unknown");
    expect(missing.removed).toBeNull();
    expect(store.load().retiredPorts).toEqual([4773]);
  });

  test("updates an existing machine record in place on upsert", () => {
    const store = new StateStore(dir);
    store.upsertMachine(sampleMachine({ id: "m_1", name: "dev", port: 4773 }));
    store.upsertMachine(sampleMachine({ id: "m_1", name: "dev", port: 4773, environmentId: "env_99" }));

    const loaded = store.load();
    expect(loaded.machines).toHaveLength(1);
    expect(loaded.machines[0]?.environmentId).toBe("env_99");
  });

  test("rejects saving connect tokens, endpoints or secrets in state.json", () => {
    const store = new StateStore(dir);
    const forbiddenFields = [
      { endpoints: { t3: { url: "https://x", token: "tok" } } },
      { token: "secret-tok" },
      { machineSecret: "sec" },
      { upstreamToken: "up" },
      { adminToken: "adm" },
      { _modal_connect_token: "ct" },
    ];
    for (const extra of forbiddenFields) {
      const badState = {
        machines: [{ ...sampleMachine(), ...extra }],
        retiredPorts: [],
      } as unknown as ServiceState;
      expect(() => store.save(badState)).toThrow(/secret|token|endpoint/i);
    }
    expect(existsSync(join(dir, "state.json"))).toBe(false);
  });

  test("removes a machine capture directory when deleting the machine record", () => {
    const store = new StateStore(dir);
    store.upsertMachine(sampleMachine({ id: "m_cap1", name: "cap", port: 4773 }));
    const capDir = store.capturePath("m_cap1");
    mkdirSync(capDir, { recursive: true });
    writeFileSync(join(capDir, "capture.json"), "{}");
    expect(existsSync(capDir)).toBe(true);

    const { removed } = store.deleteMachine("m_cap1");
    expect(removed?.id).toBe("m_cap1");
    expect(existsSync(capDir)).toBe(false);
  });

  test("rejects unsafe machine ids in capturePath", () => {
    const store = new StateStore(dir);
    expect(() => store.capturePath("../escape")).toThrow();
    expect(() => store.capturePath("a/b")).toThrow();
    expect(() => store.capturePath("")).toThrow();
  });

  test("ensureApiToken creates a 32-byte token with mode 0600, reuses it and tightens loose permissions", () => {
    const first = ensureApiToken(dir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    const tokenPath = join(dir, "api-token");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(readApiToken(dir)).toBe(first);

    // Reuses existing token unchanged.
    expect(ensureApiToken(dir)).toBe(first);

    // Tightens overly permissive file mode back to 0600.
    chmodSync(tokenPath, 0o644);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o644);
    expect(ensureApiToken(dir)).toBe(first);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);

    // Regenerates if file was truncated to empty.
    writeFileSync(tokenPath, "   \n");
    const regenerated = ensureApiToken(dir);
    expect(regenerated).toMatch(/^[0-9a-f]{64}$/);
    expect(regenerated).not.toBe(first);
    expect(readFileSync(tokenPath, "utf8").trim()).toBe(regenerated);
  });

  test("readApiToken throws when api-token is missing or empty", () => {
    expect(() => readApiToken(dir)).toThrow();
    writeFileSync(join(dir, "api-token"), "\n");
    expect(() => readApiToken(dir)).toThrow();
  });

  test("resolveServiceConfig applies defaults, state values and environment overrides", () => {
    expect(resolveServiceConfig({ machines: [], retiredPorts: [] }, {})).toEqual({
      controllerUrl: null,
      t3Version: DEFAULT_T3_VERSION,
      apiPort: DEFAULT_API_PORT,
    });
    expect(DEFAULT_API_PORT).toBe(3775);
    expect(DEFAULT_T3_VERSION).toBe("0.1.10");

    expect(
      resolveServiceConfig(
        { controllerUrl: "https://from-state", t3Version: "0.1.12", apiPort: 4000, machines: [], retiredPorts: [] },
        {},
      ),
    ).toEqual({
      controllerUrl: "https://from-state",
      t3Version: "0.1.12",
      apiPort: 4000,
    });

    expect(
      resolveServiceConfig(
        { controllerUrl: "https://from-state", t3Version: "0.1.12", apiPort: 4000, machines: [], retiredPorts: [] },
        { T3MODAL_CONTROLLER_URL: "https://from-env/", T3MODAL_T3_VERSION: "0.1.13", T3MODAL_API_PORT: "0" },
      ),
    ).toEqual({
      controllerUrl: "https://from-env",
      t3Version: "0.1.13",
      apiPort: 0,
    });

    expect(() =>
      resolveServiceConfig({ machines: [], retiredPorts: [] }, { T3MODAL_API_PORT: "70000" }),
    ).toThrow();
    expect(() =>
      resolveServiceConfig({ machines: [], retiredPorts: [] }, { T3MODAL_API_PORT: "not-a-port" }),
    ).toThrow();
    expect(() =>
      resolveServiceConfig({ machines: [], retiredPorts: [] }, { T3MODAL_API_PORT: "1e3" }),
    ).toThrow();
  });

  test("validates constructor bounds and exhausts port allocation cleanly at 65535", () => {
    expect(() => new StateStore("")).toThrow();
    expect(() => new StateStore(dir, { proxyBasePort: 0 })).toThrow();
    expect(() => new StateStore(dir, { proxyBasePort: 65536 })).toThrow();

    const store = new StateStore(dir, { proxyBasePort: 65535 });
    expect(store.allocatePort()).toBe(65535);
    store.upsertMachine(sampleMachine({ id: "m_last", name: "last", port: 65535 }));
    expect(() => store.allocatePort()).toThrow(/no free localhost ports/i);
  });

  test("load rejects corrupt machines, retiredPorts or out-of-range apiPort instead of wiping them", () => {
    const store = new StateStore(dir);

    writeFileSync(join(dir, "state.json"), JSON.stringify({ machines: "corrupt", retiredPorts: [] }));
    expect(() => store.load()).toThrow(/machines/i);

    writeFileSync(join(dir, "state.json"), JSON.stringify({ machines: [], retiredPorts: { bad: true } }));
    expect(() => store.load()).toThrow(/corrupt retiredPorts/i);

    for (const badPort of [-1, 65536, 3.5, "3775"]) {
      writeFileSync(join(dir, "state.json"), JSON.stringify({ machines: [], retiredPorts: [], apiPort: badPort }));
      expect(() => store.load()).toThrow(/apiPort/i);
    }
  });

  test("resolveServiceConfig rejects an invalid fallback apiPort from state", () => {
    expect(() =>
      resolveServiceConfig({ machines: [], retiredPorts: [], apiPort: 70000 }, {}),
    ).toThrow(/apiPort|port/i);
    expect(() =>
      resolveServiceConfig({ machines: [], retiredPorts: [], apiPort: -1 }, {}),
    ).toThrow(/apiPort|port/i);
  });

  test("upsertMachine rejects out-of-range, retired or colliding ports while allowing same-id updates", () => {
    const store = new StateStore(dir);
    expect(() => store.upsertMachine(sampleMachine({ id: "m_bad1", port: 0 }))).toThrow(/port/i);
    expect(() => store.upsertMachine(sampleMachine({ id: "m_bad2", port: 65536 }))).toThrow(/port/i);
    expect(() => store.upsertMachine(sampleMachine({ id: "m_bad3", port: 4773.5 }))).toThrow(/port/i);

    store.upsertMachine(sampleMachine({ id: "m_1", name: "one", port: 4773 }));
    // Updating m_1 with its own port succeeds.
    store.upsertMachine(sampleMachine({ id: "m_1", name: "one", port: 4773, environmentId: "env_1" }));
    // Assigning m_1's port to m_2 fails.
    expect(() => store.upsertMachine(sampleMachine({ id: "m_2", name: "two", port: 4773 }))).toThrow(/port/i);

    // Retiring m_1's port blocks reusing it for m_2.
    store.deleteMachine("m_1");
    expect(() => store.upsertMachine(sampleMachine({ id: "m_2", name: "two", port: 4773 }))).toThrow(/retired/i);
  });

  test("writeAtomic creates missing parent directories and cleans temp files when rename fails", () => {
    const nested = join(dir, "a", "b", "file.txt");
    writeAtomic(nested, "hello", 0o600);
    expect(readFileSync(nested, "utf8")).toBe("hello");
    expect(readdirSync(join(dir, "a", "b"))).toEqual(["file.txt"]);

    // Target is an existing directory, so renameSync fails with EISDIR/ENOTDIR and temp file is removed.
    const conflictDir = join(dir, "target-dir");
    mkdirSync(conflictDir);
    expect(() => writeAtomic(conflictDir, "oops", 0o600)).toThrow();
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
