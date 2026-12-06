/**
 * Reads the command a T3 terminal's shell runs in its foreground, from /proc (implementation.md
 * §4.4, mechanism 3). The terminal's foreground process group is field 8 of the shell's stat,
 * tpgid. When it is the shell's own group, field 5, the shell sits at its prompt. Otherwise the
 * group's leader, whose pid is the group id, is the command a person started.
 */
import { readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** The command in a terminal's foreground, and how long it has run. */
export type ForegroundCommand = { pid: number; argv: string[]; cwd: string; ageMs: number };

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
  let argv: string[];
  let cwd: string;
  let uptimeSecs: number;
  try {
    const cmdline = readFileSync(join(procRoot, String(pid), "cmdline"), "utf8");
    argv = cmdline.endsWith("\0") ? cmdline.slice(0, -1).split("\0") : cmdline.split("\0");
    cwd = readlinkSync(join(procRoot, String(pid), "cwd"));
    uptimeSecs = Number(readFileSync(join(procRoot, "uptime"), "utf8").split(" ")[0]);
  } catch {
    return null;
  }
  if (isEmptyCmdline(argv) || !Number.isFinite(uptimeSecs)) return null;
  const ageMs = Math.round((uptimeSecs - leader.startTicks / TICKS_PER_SECOND) * 1000);
  return { pid, argv, cwd, ageMs };
}

/** A zombie or kernel thread has an empty cmdline. A command with no program name can't run again either. */
function isEmptyCmdline(argv: string[]): boolean {
  return argv[0] === "";
}
