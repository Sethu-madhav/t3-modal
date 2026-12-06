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
  proc.add({ pid: 200, comm: "odd (name) x", pgrp: 200, tpgid: 200, startTicks: 40_000, argv: ["node", "server.js", "--port", "3000", "a b"], cwd: "/home/t3/projects/app" });
  assert.deepEqual(foregroundCommand(proc.root, 100), {
    pid: 200,
    comm: "odd (name) x",
    shell: "bash",
    ageMs: 600_000,
    argv: ["node", "server.js", "--port", "3000", "a b"],
    cwd: "/home/t3/projects/app",
  });
});

/** The foreground command of shell 100 whose leader, pid 200, has this raw cmdline. */
function withCmdline(cmdline: string | Buffer, cwd: string | Buffer = "/home/t3/projects/app") {
  const proc = fakeProc(1000);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 200, startTicks: 1000 });
  proc.add({ pid: 200, comm: "npm run dev", pgrp: 200, tpgid: 200, startTicks: 40_000, cmdline, cwd });
  return foregroundCommand(proc.root, 100);
}

test("a title a package manager wrote over its NUL-padded argv reads back as its words", () => {
  // Node's process.title writes "npm run dev" over the original argv and pads it with NULs.
  const command = withCmdline("npm run dev\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0");
  assert.deepEqual(command && "argv" in command ? command.argv : command, ["npm", "run", "dev"]);
  for (const title of ["pnpm dev", "yarn start", "bun run dev --port=3000", "npx vite --host 0.0.0.0", "npm run dev:web -- @scope/app_1+x"]) {
    const read = withCmdline(`${title}\0\0\0`);
    assert.deepEqual(read && "argv" in read ? read.argv : read, title.split(" "), title);
  }
});

test("a program whose path holds a space keeps its argv when it has other arguments", () => {
  const command = withCmdline("/opt/my app/run\0--port\u00003000\0");
  assert.deepEqual(command && "argv" in command ? command.argv : command, ["/opt/my app/run", "--port", "3000"]);
});

test("a control character in comm reads as ?", () => {
  const proc = fakeProc(1000);
  proc.add({ pid: 100, comm: "bash", pgrp: 100, tpgid: 200, startTicks: 1000 });
  proc.add({ pid: 200, comm: "evil\u001b[2Jx", pgrp: 200, tpgid: 200, startTicks: 40_000, cmdline: "evil title\0\0", cwd: "/home/t3" });
  assert.deepEqual(foregroundCommand(proc.root, 100), { pid: 200, comm: "evil?[2Jx", shell: "bash", ageMs: 600_000, skipped: "rewritten title" });
});

test("a title with no trailing NUL reads back too, and runs of spaces split once", () => {
  const command = withCmdline("npm  run   dev");
  assert.deepEqual(command && "argv" in command ? command.argv : command, ["npm", "run", "dev"]);
});

test("another program's rewritten title, or a package manager's title with other characters, is skipped", () => {
  for (const cmdline of [
    "node server\0\0\0",
    "postgres: writer\0\0",
    "npm run dev\0--secret\0\0",
    "npm run dev ${X}\0\0",
    "npm run 'dev'\0\0",
    "npm run dev;rm\0\0",
    "npm,run\0\0",
    "npmx run dev\0\0",
    "/usr/bin/npm run dev\0\0",
    "node\0server.js\0\0",
    "npm run dev\ttab\0\0",
  ]) {
    const command = withCmdline(cmdline);
    assert.deepEqual(command, { pid: 200, comm: "npm run dev", shell: "bash", ageMs: 600_000, skipped: "rewritten title" }, JSON.stringify(cmdline));
  }
});

test("a cmdline that isn't valid UTF-8 is skipped, and so is a folder that isn't", () => {
  const bad = Buffer.concat([Buffer.from("node\0caf"), Buffer.from([0xe9]), Buffer.from("\0")]);
  assert.deepEqual(withCmdline(bad), { pid: 200, comm: "npm run dev", shell: "bash", ageMs: 600_000, skipped: "not UTF-8" });
  assert.deepEqual(withCmdline("node\0x.js\0", Buffer.concat([Buffer.from("/home/t3/caf"), Buffer.from([0xe9])])), { pid: 200, comm: "npm run dev", shell: "bash", ageMs: 600_000, skipped: "not UTF-8" });
  const good = withCmdline("node\0café\0", "/home/t3/café");
  assert.deepEqual(good && "argv" in good ? [good.argv, good.cwd] : good, [["node", "café"], "/home/t3/café"]);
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
