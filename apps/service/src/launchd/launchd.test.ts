import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAUNCHD_LABEL,
  LaunchdManager,
  buildLaunchAgentPlist,
  defaultPlistPath,
  type LaunchctlCallResult,
} from "./index.ts";

describe("launchd plist and manager", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t3modal-launchd-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("defaultPlistPath points to ~/Library/LaunchAgents/dev.t3modal.service.plist", () => {
    expect(LAUNCHD_LABEL).toBe("dev.t3modal.service");
    expect(defaultPlistPath("/Users/alice")).toBe("/Users/alice/Library/LaunchAgents/dev.t3modal.service.plist");
  });

  test("buildLaunchAgentPlist produces valid XML with RunAtLoad, KeepAlive, escaped paths and log paths", () => {
    const xml = buildLaunchAgentPlist({
      binaryPath: `/opt/t3 & "bin"/<t3modal>`,
      logDir: `/Users/o'neil/.t3modal/logs`,
      env: { T3MODAL_STATE_DIR: "/Users/o'neil/.t3modal", A_KEY: "a&b" },
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain("<key>Label</key>\n  <string>dev.t3modal.service</string>");
    expect(xml).toContain("<string>/opt/t3 &amp; &quot;bin&quot;/&lt;t3modal&gt;</string>");
    expect(xml).toContain("<string>service</string>");
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(xml).toContain("<key>StandardOutPath</key>\n  <string>/Users/o&apos;neil/.t3modal/logs/service.log</string>");
    expect(xml).toContain("<key>StandardErrorPath</key>\n  <string>/Users/o&apos;neil/.t3modal/logs/service.log</string>");
    expect(xml).toContain("<key>EnvironmentVariables</key>");
    expect(xml).toContain("<key>A_KEY</key>\n    <string>a&amp;b</string>");
    expect(xml.indexOf("<key>A_KEY</key>")).toBeLessThan(xml.indexOf("<key>T3MODAL_STATE_DIR</key>"));
  });

  test("buildLaunchAgentPlist omits EnvironmentVariables when env is empty and rejects blank paths", () => {
    const xml = buildLaunchAgentPlist({ binaryPath: "/usr/local/bin/t3modal", logDir: "/tmp/logs" });
    expect(xml).not.toContain("EnvironmentVariables");

    expect(() => buildLaunchAgentPlist({ binaryPath: "", logDir: "/tmp/logs" })).toThrow();
    expect(() => buildLaunchAgentPlist({ binaryPath: "/usr/local/bin/t3modal", logDir: "   " })).toThrow();
    expect(() => buildLaunchAgentPlist({ binaryPath: "/usr/local/bin/t3modal", logDir: "/tmp/logs", label: "   " })).toThrow();
  });

  test("LaunchdManager.install boots out by service target before overwriting plist, then bootstraps", async () => {
    const plistPath = join(dir, "LaunchAgents", "dev.t3modal.service.plist");
    mkdirSync(join(dir, "LaunchAgents"), { recursive: true });
    writeFileSync(plistPath, "<old-plist/>");
    const logDir = join(dir, "logs");
    const calls: string[][] = [];
    let plistDuringBootout = "";

    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir,
      uid: 501,
      run: async (args): Promise<LaunchctlCallResult> => {
        calls.push(args);
        if (args[0] === "bootout") {
          plistDuringBootout = readFileSync(plistPath, "utf8");
          return { exitCode: 3, stdout: "", stderr: "No such process" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await manager.install();

    expect(plistDuringBootout).toBe("<old-plist/>");
    expect(existsSync(logDir)).toBe(true);
    expect(existsSync(plistPath)).toBe(true);
    expect(statSync(plistPath).mode & 0o777).toBe(0o644);
    expect(readFileSync(plistPath, "utf8")).toContain("<string>dev.t3modal.service</string>");
    expect(calls).toEqual([
      ["bootout", "gui/501/dev.t3modal.service"],
      ["bootstrap", "gui/501", plistPath],
    ]);
  });

  test("LaunchdManager.install retries transient bootstrap exit 5 after a successful bootout", async () => {
    const plistPath = join(dir, "dev.t3modal.service.plist");
    let bootstrapCalls = 0;
    const slept: number[] = [];

    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir: join(dir, "logs"),
      uid: 501,
      sleep: async (ms) => {
        slept.push(ms);
      },
      run: async (args) => {
        if (args[0] === "bootout") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        bootstrapCalls += 1;
        if (bootstrapCalls < 3) {
          return { exitCode: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await manager.install();
    expect(bootstrapCalls).toBe(3);
    expect(slept).toHaveLength(2);
  });

  test("LaunchdManager.install does not retry bootstrap exit 5 when bootout did not unload a running agent", async () => {
    const plistPath = join(dir, "dev.t3modal.service.plist");
    let bootstrapCalls = 0;
    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir: join(dir, "logs"),
      uid: 501,
      sleep: async () => {},
      run: async (args) => {
        if (args[0] === "bootout") {
          return { exitCode: 3, stdout: "", stderr: "No such process" };
        }
        bootstrapCalls += 1;
        return { exitCode: 5, stdout: "", stderr: "Bootstrap failed: 5" };
      },
    });

    await expect(manager.install()).rejects.toThrow(/Bootstrap failed: 5/);
    expect(bootstrapCalls).toBe(1);
  });

  test("LaunchdManager.install throws without retrying when launchctl bootstrap fails with a non-5 exit code", async () => {
    const plistPath = join(dir, "dev.t3modal.service.plist");
    let bootstrapCalls = 0;
    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir: join(dir, "logs"),
      uid: 501,
      sleep: async () => {},
      run: async (args) => {
        if (args[0] === "bootstrap") {
          bootstrapCalls += 1;
          return { exitCode: 1, stdout: "", stderr: "Bootstrap failed: 1" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await expect(manager.install()).rejects.toThrow(/Bootstrap failed: 1/);
    expect(bootstrapCalls).toBe(1);
  });

  test("LaunchdManager.uninstall runs bootout by service target before removing plist and tolerates absent plist", async () => {
    const plistPath = join(dir, "dev.t3modal.service.plist");
    const calls: string[][] = [];
    let existedDuringBootout = false;
    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir: join(dir, "logs"),
      uid: 501,
      run: async (args) => {
        calls.push(args);
        if (args[0] === "bootout") {
          existedDuringBootout = existsSync(plistPath);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await manager.install();
    expect(existsSync(plistPath)).toBe(true);

    calls.length = 0;
    await manager.uninstall();
    expect(existedDuringBootout).toBe(true);
    expect(existsSync(plistPath)).toBe(false);
    expect(calls).toEqual([["bootout", "gui/501/dev.t3modal.service"]]);

    // Calling uninstall again when plist is already absent succeeds cleanly.
    calls.length = 0;
    await manager.uninstall();
    expect(calls).toEqual([["bootout", "gui/501/dev.t3modal.service"]]);
  });

  test("LaunchdManager rejects an empty plistPath or blank label", () => {
    expect(
      () =>
        new LaunchdManager({
          plistPath: "   ",
          binaryPath: "/usr/local/bin/t3modal",
          logDir: join(dir, "logs"),
        }),
    ).toThrow();
    expect(
      () =>
        new LaunchdManager({
          plistPath: join(dir, "dev.t3modal.service.plist"),
          binaryPath: "/usr/local/bin/t3modal",
          logDir: join(dir, "logs"),
          label: "   ",
        }),
    ).toThrow();
  });
});
