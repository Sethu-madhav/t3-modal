import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
  });

  test("LaunchdManager.install writes the plist atomically, creates logDir, and runs bootout then bootstrap", async () => {
    const plistPath = join(dir, "LaunchAgents", "dev.t3modal.service.plist");
    const logDir = join(dir, "logs");
    const calls: string[][] = [];

    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir,
      uid: 501,
      run: async (args): Promise<LaunchctlCallResult> => {
        calls.push(args);
        if (args[0] === "bootout") {
          return { exitCode: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await manager.install();

    expect(existsSync(logDir)).toBe(true);
    expect(existsSync(plistPath)).toBe(true);
    expect(statSync(plistPath).mode & 0o777).toBe(0o644);
    expect(readFileSync(plistPath, "utf8")).toContain("<string>dev.t3modal.service</string>");
    expect(calls).toEqual([
      ["bootout", "gui/501", plistPath],
      ["bootstrap", "gui/501", plistPath],
    ]);
  });

  test("LaunchdManager.install throws when launchctl bootstrap fails", async () => {
    const plistPath = join(dir, "dev.t3modal.service.plist");
    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir: join(dir, "logs"),
      uid: 501,
      run: async (args) =>
        args[0] === "bootstrap"
          ? { exitCode: 1, stdout: "", stderr: "Bootstrap failed: 5" }
          : { exitCode: 0, stdout: "", stderr: "" },
    });

    await expect(manager.install()).rejects.toThrow(/Bootstrap failed: 5/);
  });

  test("LaunchdManager.uninstall runs bootout and removes the plist file", async () => {
    const plistPath = join(dir, "dev.t3modal.service.plist");
    const calls: string[][] = [];
    const manager = new LaunchdManager({
      plistPath,
      binaryPath: "/usr/local/bin/t3modal",
      logDir: join(dir, "logs"),
      uid: 501,
      run: async (args) => {
        calls.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await manager.install();
    expect(existsSync(plistPath)).toBe(true);

    calls.length = 0;
    await manager.uninstall();
    expect(existsSync(plistPath)).toBe(false);
    expect(calls).toEqual([["bootout", "gui/501", plistPath]]);
  });

  test("LaunchdManager rejects an empty plistPath", () => {
    expect(
      () =>
        new LaunchdManager({
          plistPath: "   ",
          binaryPath: "/usr/local/bin/t3modal",
          logDir: join(dir, "logs"),
        }),
    ).toThrow();
  });
});
