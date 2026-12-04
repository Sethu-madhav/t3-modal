import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createTerminalPrompt, type PromptInput } from "./index.ts";

/** A stdin stand-in that says it is a terminal and records each raw mode change. */
function fakeTty(): PassThrough & PromptInput & { rawModes: boolean[] } {
  const stream = new PassThrough() as PassThrough & PromptInput & { rawModes: boolean[] };
  stream.isTTY = true;
  stream.rawModes = [];
  stream.setRawMode = (mode: boolean) => {
    stream.rawModes.push(mode);
    return stream;
  };
  return stream;
}

function ask(stdin: ReturnType<typeof fakeTty>, secret = true) {
  let written = "";
  const prompt = createTerminalPrompt(stdin, (t) => {
    written += t;
  });
  const answer = prompt("Token: ", { secret });
  return { answer, written: () => written };
}

describe("the terminal prompt", () => {
  test("a secret answer is read with echo off, and Enter turns echo back on", async () => {
    const stdin = fakeTty();
    const exitHooks = process.listenerCount("exit");
    const { answer, written } = ask(stdin);
    expect(process.listenerCount("exit")).toBe(exitHooks + 1);

    stdin.write("sk-ant-abc");
    stdin.write("\r");

    expect(await answer).toBe("sk-ant-abc");
    expect(stdin.rawModes).toEqual([true, false]);
    expect(written()).toBe("Token: \n");
    expect(process.listenerCount("exit")).toBe(exitHooks);
  });

  test("backspace removes the last character", async () => {
    const stdin = fakeTty();
    const { answer } = ask(stdin);

    stdin.write("abx\u007f");
    stdin.write("c\b\bbc\r");

    expect(await answer).toBe("abc");
  });

  test("a paste with a line break is refused and echo turns back on", async () => {
    const stdin = fakeTty();
    const { answer } = ask(stdin);

    stdin.write("abc\ndef");

    const err = await answer.catch((e: unknown) => e);
    expect((err as Error).message).toBe("The paste held a line break. Copy the token as one line and try again.");
    expect((err as Error).message).not.toContain("abc");
    expect(stdin.rawModes).toEqual([true, false]);
  });

  test("a line ending of CR LF counts as one Enter", async () => {
    const stdin = fakeTty();
    const { answer } = ask(stdin);

    stdin.write("abc\r\n");

    expect(await answer).toBe("abc");
  });

  for (const [label, key] of [
    ["Ctrl-C", "\u0003"],
    ["Ctrl-D", "\u0004"],
  ] as const) {
    test(`${label} cancels and turns echo back on`, async () => {
      const stdin = fakeTty();
      const exitHooks = process.listenerCount("exit");
      const { answer } = ask(stdin);

      stdin.write(`abc${key}`);

      expect(((await answer.catch((e: unknown) => e)) as Error).message).toContain("Cancelled");
      expect(stdin.rawModes).toEqual([true, false]);
      expect(process.listenerCount("exit")).toBe(exitHooks);
    });
  }

  test("the end of stdin and a stdin error each turn echo back on", async () => {
    const ended = fakeTty();
    const first = ask(ended);
    ended.write("abc");
    ended.end();
    expect(await first.answer).toBe("abc");
    expect(ended.rawModes).toEqual([true, false]);

    const broken = fakeTty();
    const exitHooks = process.listenerCount("exit");
    const second = ask(broken);
    broken.emit("error", new Error("EIO"));
    expect(((await second.answer.catch((e: unknown) => e)) as Error).message).toBe("EIO");
    expect(broken.rawModes).toEqual([true, false]);
    expect(process.listenerCount("exit")).toBe(exitHooks);
  });

  test("the exit hook turns echo back on if the process exits mid-prompt", () => {
    const stdin = fakeTty();
    const before = process.listeners("exit");
    void ask(stdin).answer.catch(() => {});
    const hook = process.listeners("exit").find((l) => !before.includes(l))!;

    hook.call(process, 0);

    expect(stdin.rawModes).toEqual([true, false]);
    process.off("exit", hook);
  });

  test("a question that isn't secret leaves echo alone", async () => {
    const stdin = fakeTty();
    const { answer } = ask(stdin, false);

    stdin.write("y\n");

    expect(await answer).toBe("y");
    expect(stdin.rawModes).toEqual([]);
  });
});
