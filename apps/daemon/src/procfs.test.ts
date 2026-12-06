import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { foregroundCommand } from "./procfs.ts";
import { cleanUp, fakeProc } from "./testkit.ts";

after(cleanUp);

test("reads the foreground leader of a shell's terminal, even with spaces and parentheses in its name", () => {
  const proc = fakeProc(1000);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 200, startTicks: 1000 });
  proc.add({ pid: 200, comm: "odd (name) x", pgrp: 200, tpgid: 200, startTicks: 40_000, argv: ["node", "server.js", "--port", "3000", ""], cwd: "/home/t3/projects/app" });
  assert.deepEqual(foregroundCommand(proc.root, 100), { pid: 200, argv: ["node", "server.js", "--port", "3000", ""], cwd: "/home/t3/projects/app", ageMs: 600_000 });
});

test("a shell at its prompt has no foreground command", () => {
  const proc = fakeProc(1000);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 100, startTicks: 1000, argv: ["bash", "-l"], cwd: "/home/t3" });
  proc.add({ pid: 101, comm: "bash", pgrp: 101, tpgid: -1, startTicks: 1000, argv: ["bash", "-l"], cwd: "/home/t3" });
  proc.add({ pid: 102, comm: "bash", pgrp: 102, tpgid: 0, startTicks: 1000, argv: ["bash", "-l"], cwd: "/home/t3" });
  assert.equal(foregroundCommand(proc.root, 100), null);
  assert.equal(foregroundCommand(proc.root, 101), null);
  assert.equal(foregroundCommand(proc.root, 102), null);
});

test("returns nothing when the shell or the leader exits between reads", () => {
  const proc = fakeProc(1000);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 200, startTicks: 1000 });
  assert.equal(foregroundCommand(proc.root, 100), null, "no leader");
  proc.add({ pid: 200, comm: "node", pgrp: 200, tpgid: 200, startTicks: 1000, argv: ["node", "x.js"] });
  assert.equal(foregroundCommand(proc.root, 100), null, "no cwd");
  rmSync(join(proc.root, "200"), { recursive: true });
  proc.add({ pid: 200, comm: "node", pgrp: 200, tpgid: 200, startTicks: 1000, cwd: "/home/t3" });
  assert.equal(foregroundCommand(proc.root, 100), null, "no cmdline");
  writeFileSync(join(proc.root, "200", "cmdline"), "");
  assert.equal(foregroundCommand(proc.root, 100), null, "empty cmdline, as a zombie has");
  assert.equal(foregroundCommand(proc.root, 999), null, "no shell");
  writeFileSync(join(proc.root, "200", "cmdline"), "\0x.js\0");
  assert.equal(foregroundCommand(proc.root, 100), null, "no program name");
  writeFileSync(join(proc.root, "200", "cmdline"), "node\0x.js\0");
  assert.notEqual(foregroundCommand(proc.root, 100), null, "the leader reads again");
  writeFileSync(join(proc.root, "200", "stat"), "garbage");
  assert.equal(foregroundCommand(proc.root, 100), null, "unparsable stat");
});

test("returns nothing when a stat field it reads or the uptime isn't a number", () => {
  const proc = fakeProc(1000);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 200, startTicks: 1000 });
  proc.add({ pid: 200, comm: "node", pgrp: 200, tpgid: 200, startTicks: 1000, argv: ["node", "x.js"], cwd: "/home/t3" });
  assert.notEqual(foregroundCommand(proc.root, 100), null);
  // Field 5, the shell's group.
  writeFileSync(join(proc.root, "100", "stat"), "100 (bash) S 1 x 100 34816 200 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1000 1000 200\n");
  assert.equal(foregroundCommand(proc.root, 100), null, "pgrp");
  writeFileSync(join(proc.root, "100", "stat"), "100 (bash) S 1 100 100 34816 200 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1000 1000 200\n");
  assert.notEqual(foregroundCommand(proc.root, 100), null);
  // Field 22, the leader's start time.
  writeFileSync(join(proc.root, "200", "stat"), "200 (node) S 1 200 200 34816 200 4194304 0 0 0 0 0 0 0 0 20 0 1 0 x 1000 200\n");
  assert.equal(foregroundCommand(proc.root, 100), null, "starttime");
  writeFileSync(join(proc.root, "200", "stat"), "200 (node) S 1 200 200 34816 200 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1000 1000 200\n");
  assert.notEqual(foregroundCommand(proc.root, 100), null);
  writeFileSync(join(proc.root, "uptime"), "soon\n");
  assert.equal(foregroundCommand(proc.root, 100), null, "uptime");
});
