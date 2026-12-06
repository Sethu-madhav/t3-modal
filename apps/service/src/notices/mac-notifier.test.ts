import { describe, expect, test } from "bun:test";
import { macNotifier, serviceNotifier, type Spawn } from "./index.ts";

describe("macOS notifier", () => {
  test("title and body reach osascript as arguments, never as script text", async () => {
    const calls: string[][] = [];
    const logLines: string[] = [];
    const notify = macNotifier({
      log: (line) => logLines.push(line),
      spawn: (argv) => {
        calls.push(argv);
        return { exited: Promise.resolve(0) };
      },
    });

    const body = 'dev said "hi" \\ back"; do shell script "touch /tmp/pwned" --\nnext\tline';
    notify("Budget 80% spent", body);
    await Bun.sleep(0);

    const clean = 'dev said "hi" \\ back"; do shell script "touch /tmp/pwned" -- next line';
    expect(calls).toEqual([
      [
        "osascript",
        "-e",
        "on run argv",
        "-e",
        "display notification (item 2 of argv) with title (item 1 of argv)",
        "-e",
        "end run",
        "--",
        "Budget 80% spent",
        clean,
      ],
    ]);
    expect(logLines).toEqual([`notice: Budget 80% spent: ${clean}`]);

    notify("t".repeat(121), "b".repeat(401));
    expect(calls[1]!.slice(-2)).toEqual(["t".repeat(120), "b".repeat(400)]);

    notify("a\u2028b\u2029c", "x\u202ay\u202ez\u2066w\u2069v\u200fu");
    expect(calls[2]!.slice(-2)).toEqual(["a b c", "x y z w v\u200fu"]);
  });

  test("a failed osascript falls back to the log", async () => {
    const logLines: string[] = [];
    const failures = [
      () => {
        throw new Error("spawn osascript ENOENT");
      },
      () => ({ exited: Promise.resolve(1) }),
      () => ({ exited: Promise.reject(new Error("killed")) }),
    ];
    for (const spawn of failures) {
      logLines.length = 0;
      const notify = macNotifier({ log: (line) => logLines.push(line), spawn });
      notify("Machine rolls over soon", "dev rolls over.");
      notify("Machine rolls over soon", "dev rolls over.");
      await Bun.sleep(0);
      expect(logLines.filter((l) => l.startsWith("notice: Machine rolls over soon: dev rolls over."))).toHaveLength(2);
      expect(logLines.filter((l) => l === "showing a macOS notification failed, so notices go only to this log")).toHaveLength(1);
      expect(logLines.join("\n")).not.toContain("ENOENT");
    }

    logLines.length = 0;
    macNotifier({ log: (line) => logLines.push(line), spawn: null })("Budget 80% spent", "x");
    await Bun.sleep(0);
    expect(logLines).toEqual(["notice: Budget 80% spent: x"]);
  });

  test("the service sends notices to osascript only on macOS, and only to the log with T3MODAL_NOTICES=log", async () => {
    const shownWith = (env: Record<string, string | undefined>, platform: string): number => {
      let spawned = 0;
      const spawn: Spawn = () => {
        spawned += 1;
        return { exited: Promise.resolve(0) };
      };
      const logLines: string[] = [];
      serviceNotifier({ env, log: (line) => logLines.push(line), platform, spawn })("Budget 80% spent", "x");
      expect(logLines).toEqual(["notice: Budget 80% spent: x"]);
      return spawned;
    };

    expect(shownWith({}, "darwin")).toBe(1);
    expect(shownWith({ T3MODAL_NOTICES: "macos" }, "darwin")).toBe(1);
    expect(shownWith({ T3MODAL_NOTICES: "log" }, "darwin")).toBe(0);
    expect(shownWith({}, "linux")).toBe(0);
  });
});
