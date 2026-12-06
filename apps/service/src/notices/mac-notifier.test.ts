import { describe, expect, test } from "bun:test";
import { macNotifier } from "./index.ts";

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
});
