import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "./cli/index.ts";

const README = join(import.meta.dir, "..", "..", "..", "README.md");

/**
 * Subcommands that are part of the command's name, so `project add` and `accounts github` are two
 * commands. Add a new command group here when the CLI gets one.
 */
const GROUPS = new Set(["project", "accounts"]);

/**
 * Commands that implementation.md §8.2 plans and the CLI doesn't have yet. The README may name one
 * only in inline code, on lines that say it is not built. Remove a command from here once it's built.
 */
const PLANNED = new Set(["setup", "pair", "logs"]);

/** The commands in text such as "t3modal accounts github [--git-identity ...]", as "accounts github". */
function commandsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(/\bt3modal ([a-z]+)(?: ([a-z]+))?/g)) {
    const [, first, second] = m;
    found.add(GROUPS.has(first!) && second !== undefined ? `${first} ${second}` : first!);
  }
  return found;
}

/** The text inside markdown's inline code and fenced code blocks, where the README names commands. */
function codeIn(markdown: string): string {
  const fenced = [...markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const inline = [...markdown.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  return [...fenced, ...inline].join("\n");
}

/** The commands the markdown names that help lacks, less planned ones it marks not built on every line that names them. */
function unknownCommands(markdown: string, help: ReadonlySet<string>): string[] {
  const fenced = commandsIn([...markdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n"));
  const lines = markdown.replace(/```[\s\S]*?```/g, "").split("\n");
  const markedNotBuilt = (command: string) =>
    !fenced.has(command) && lines.every((line) => !commandsIn(codeIn(line)).has(command) || /not built/i.test(line));
  return [...commandsIn(codeIn(markdown))].filter((c) => !help.has(c) && !(PLANNED.has(c) && markedNotBuilt(c)));
}

async function helpCommands(): Promise<Set<string>> {
  let out = "";
  const code = await runCli(["--help"], { io: { stdout: (t) => (out += t), stderr: () => {} } });
  expect(code).toBe(0);
  return commandsIn(out);
}

describe("README commands", () => {
  test("every t3modal command the README names is listed in the CLI's help, or marked not built", async () => {
    expect(unknownCommands(readFileSync(README, "utf8"), await helpCommands())).toEqual([]);
  });

  test("no command the README marks not built is in the CLI's help", async () => {
    const help = await helpCommands();
    const named = commandsIn(codeIn(readFileSync(README, "utf8")));
    expect([...PLANNED].filter((c) => named.has(c) && help.has(c))).toEqual([]);
  });

  test("every command in the CLI's help appears in the README", async () => {
    const named = commandsIn(codeIn(readFileSync(README, "utf8")));
    const missing = [...(await helpCommands())].filter((c) => !named.has(c));
    expect(missing).toEqual([]);
  });
});

describe("how the README check reads commands", () => {
  test("a command in a fenced block or in inline code counts, and one in prose doesn't", () => {
    const markdown = "Run t3modal logs in prose.\n\n```sh\nt3modal wake dev\n```\n\nThen `t3modal sleep dev`.\n";
    expect([...commandsIn(codeIn(markdown))].sort()).toEqual(["sleep", "wake"]);
  });

  test("accounts and project take their subcommand into the command's name", () => {
    const text = "t3modal accounts claude\nt3modal accounts github\nt3modal project add dev o/r\nt3modal wake dev";
    expect([...commandsIn(text)].sort()).toEqual(["accounts claude", "accounts github", "project add", "wake"]);
  });

  test("a word that only ends in t3modal names no command", () => {
    expect([...commandsIn("myt3modal logs")]).toEqual([]);
  });

  test("accounts with no subcommand is its own command", () => {
    expect([...commandsIn("t3modal accounts")]).toEqual(["accounts"]);
  });
});

describe("planned commands in the README", () => {
  const help = new Set(["wake"]);

  test("a planned command passes when every line that names it says not built", () => {
    const markdown = "`t3modal pair <name>` is not built yet.\n\nRun `t3modal wake dev`. `t3modal logs` is Not built either.\n";
    expect(unknownCommands(markdown, help)).toEqual([]);
  });

  test("a planned command fails when one line names it without saying not built", () => {
    const markdown = "`t3modal pair <name>` is not built yet.\n\nThen run `t3modal pair dev`.\n";
    expect(unknownCommands(markdown, help)).toEqual(["pair"]);
  });

  test("a planned command in a fenced block fails, since a reader would run it", () => {
    const markdown = "`t3modal setup` is not built yet.\n\n```sh\nt3modal setup\n```\n";
    expect(unknownCommands(markdown, help)).toEqual(["setup"]);
  });

  test("a command outside the planned list fails even when marked not built", () => {
    expect(unknownCommands("`t3modal deploy` is not built yet.\n", help)).toEqual(["deploy"]);
  });
});
