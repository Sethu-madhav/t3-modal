/**
 * Reads the command a T3 terminal's shell runs in its foreground, from /proc (implementation.md
 * §4.4, mechanism 3). The terminal's foreground process group is field 8 of the shell's stat,
 * tpgid. When it is the shell's own group, field 5, the shell sits at its prompt. Otherwise the
 * group's leader, whose pid is the group id, is the command a person started.
 */
import { readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** What every foreground command reads as. comm is /proc/<pid>/comm, and shell is the shell's. */
type Leader = { pid: number; comm: string; shell: string; ageMs: number };

/**
 * The command in a terminal's foreground, and how long it has run. A command whose argv can't be
 * read back safely has skipped in place of argv and cwd, and only comm says what it was.
 */
export type ForegroundCommand = (Leader & { argv: string[]; cwd: string }) | (Leader & { skipped: SkipReason });

/**
 * "rewritten title" when the program wrote a title over its argv that isn't a package manager's
 * plain title. "not UTF-8" when the cmdline or the folder isn't valid UTF-8.
 */
export type SkipReason = "rewritten title" | "not UTF-8";

/** Package managers whose title, as Node's process.title writes it, is the command they ran. */
const TITLE_PROGRAMS = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
/** The characters a package manager's title may hold to be split back into its words. */
const PLAIN_TITLE = /^[A-Za-z0-9 ._:/@=+-]+$/;

/** Linux reports a process's start time in ticks of 1/100 s since boot. */
const TICKS_PER_SECOND = 100;

/** The stat fields used here, or null when the process is gone or its stat doesn't parse. */
function readStat(procRoot: string, pid: number): { pgrp: number; tpgid: number; startTicks: number } | null {
  let text: string;
  try {
    text = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  // The name in field 2 may hold spaces and parentheses, so fields 3 on start after the last ")".
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const rest = text.slice(close + 2).trim().split(" ");
  const pgrp = Number(rest[2]);
  const tpgid = Number(rest[5]);
  const startTicks = Number(rest[19]);
  if (!Number.isSafeInteger(pgrp) || !Number.isSafeInteger(tpgid) || !Number.isSafeInteger(startTicks)) return null;
  return { pgrp, tpgid, startTicks };
}

/**
 * The command in the foreground of the terminal whose shell is shellPid, or null when the shell
 * sits at its prompt or a process exits between reads.
 */
export function foregroundCommand(procRoot: string, shellPid: number): ForegroundCommand | null {
  const shell = readStat(procRoot, shellPid);
  if (shell === null || shell.tpgid <= 0 || shell.tpgid === shell.pgrp) return null;
  const pid = shell.tpgid;
  const leader = readStat(procRoot, pid);
  if (leader === null) return null;
  let cmdline: Buffer;
  let cwd: Buffer;
  let uptimeSecs: number;
  let comm: string;
  let shellComm: string;
  try {
    cmdline = readFileSync(join(procRoot, String(pid), "cmdline"));
    cwd = readlinkSync(join(procRoot, String(pid), "cwd"), { encoding: "buffer" });
    uptimeSecs = Number(readFileSync(join(procRoot, "uptime"), "utf8").split(" ")[0]);
    comm = readComm(procRoot, pid);
    shellComm = readComm(procRoot, shellPid);
  } catch {
    return null;
  }
  // A zombie or kernel thread has an empty cmdline. A command with no program name can't run again either.
  if (cmdline.length === 0 || cmdline[0] === 0 || !Number.isFinite(uptimeSecs)) return null;
  const leaderInfo = { pid, comm, shell: shellComm, ageMs: Math.round((uptimeSecs - leader.startTicks / TICKS_PER_SECOND) * 1000) };
  const text = decodeUtf8(cmdline);
  const cwdText = decodeUtf8(cwd);
  if (text === null || cwdText === null) return { ...leaderInfo, skipped: "not UTF-8" };
  const argv = readArgv(text);
  if (argv === null) return { ...leaderInfo, skipped: "rewritten title" };
  return { ...leaderInfo, argv, cwd: cwdText };
}

/**
 * The argv in a cmdline, which ends each argument with a NUL. A program that wrote a title over its
 * argv leaves the title then NULs, or a title with no NUL. Only a package manager's plain title
 * splits back into its words, and any other title is null.
 */
function readArgv(cmdline: string): string[] | null {
  const parts = (cmdline.endsWith("\0") ? cmdline.slice(0, -1) : cmdline).split("\0");
  const rewritten = parts.at(-1) === "" || (parts.length === 1 && parts[0]!.includes(" "));
  if (!rewritten) return parts;
  const title = parts[0]!;
  const words = title.split(" ").filter((w) => w !== "");
  if (!PLAIN_TITLE.test(title) || !TITLE_PROGRAMS.has(words[0]!) || parts.slice(1).some((p) => p !== "")) return null;
  return words;
}

/** The text in bytes, or null when they aren't valid UTF-8. */
function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** /proc/<pid>/comm without its newline, with control characters as "?" so a log line can hold it. */
function readComm(procRoot: string, pid: number): string {
  return readFileSync(join(procRoot, String(pid), "comm"), "utf8").replace(/\n$/, "").replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
}
