import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createT3Terminals, T3CallError } from "./t3terminals.ts";
import { cleanUp, fakeT3Projects, machineFiles } from "./testkit.ts";

after(cleanUp);

/** A terminal client on a fake T3 whose tokens are the ones the stand-in t3 mints. */
async function client(opts: { callTimeoutMs?: number } = {}) {
  const files = machineFiles();
  const t3 = await fakeT3Projects();
  const logs: string[] = [];
  t3.accept = (token) => files.sessions().some((s) => s.token === token);
  const terminals = createT3Terminals({ t3Url: t3.url, t3Bin: files.t3Bin, home: files.home, log: (line) => logs.push(line), ...opts });
  const revoked = () => files.calls().filter((c) => c.slice(0, 3).join(" ") === "auth session revoke").map((c) => c[3]);
  const scopes = (n: number) => {
    const issue = files.calls().filter((a) => a.slice(0, 3).join(" ") === "auth session issue")[n]!;
    return issue.flatMap((a, i) => (issue[i - 1] === "--scope" ? [a] : [])).sort();
  };
  return { files, t3, logs, terminals, revoked, scopes };
}

const RUNNING = {
  threadId: "thread-1",
  terminalId: "term-1",
  cwd: "/home/t3/projects/app",
  worktreePath: null,
  status: "running",
  pid: 4242,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: true,
  label: "node",
  updatedAt: "2026-12-06T00:00:00.000Z",
};

test("list reads T3's terminals with a terminal:read token and revokes it", async () => {
  const c = await client();
  c.t3.terminals = [RUNNING];
  const listed = await c.terminals.list();
  assert.deepEqual(listed, [{ threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3/projects/app", status: "running", pid: 4242, hasRunningSubprocess: true }]);
  assert.deepEqual(c.scopes(0), ["terminal:read"]);
  const session = c.files.sessions()[0]!;
  assert.equal(session.label, "t3modal-terminals");
  assert.deepEqual(c.revoked(), [session.sessionId]);
  assert.ok(c.t3.received.some((m) => m._tag === "Ack"));
});

test("operate opens and writes with a terminal:read and terminal:operate token, sees the new terminal, and revokes the token", async () => {
  const c = await client();
  const seen = await c.terminals.operate(async (ops) => {
    assert.deepEqual(await ops.list(), []);
    await ops.open({ threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3/projects/app" });
    await ops.write({ threadId: "thread-1", terminalId: "term-1", data: "npm run dev\r" });
    for (let i = 0; i < 100 && (await ops.list()).length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    return ops.list();
  });
  assert.deepEqual(seen.map((t) => [t.threadId, t.terminalId, t.cwd, t.status]), [["thread-1", "term-1", "/home/t3/projects/app", "running"]]);
  assert.deepEqual(c.scopes(0), ["terminal:operate", "terminal:read"]);
  const open = c.t3.received.find((m) => m.tag === "terminal.open")!;
  assert.deepEqual(open.payload, { threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3/projects/app" });
  const write = c.t3.received.find((m) => m.tag === "terminal.write")!;
  assert.deepEqual(write.payload, { threadId: "thread-1", terminalId: "term-1", data: "npm run dev\r" });
  assert.deepEqual(c.revoked(), [c.files.sessions()[0]!.sessionId]);
});

test("A refused open rejects with T3's message and error tag, and the token is still revoked", async () => {
  const c = await client();
  c.t3.terminalOpenFailure = "Terminal cwd does not exist: /gone";
  await assert.rejects(
    c.terminals.operate((ops) => ops.open({ threadId: "thread-1", terminalId: "term-1", cwd: "/gone" })),
    (e) => e instanceof T3CallError && e.tag === "TerminalCwdError" && e.message === "Terminal cwd does not exist: /gone",
  );
  assert.equal(c.revoked().length, 1);
});

test("A call T3 doesn't answer times out, closes the socket and revokes the token", async () => {
  const c = await client({ callTimeoutMs: 100 });
  c.t3.silentTerminal = true;
  const started = Date.now();
  await assert.rejects(
    c.terminals.operate((ops) => ops.open({ threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3" })),
    (e) => e instanceof T3CallError && e.tag === "TimeoutError" && /T3 timed out answering terminal\.open/.test(e.message),
  );
  assert.ok(Date.now() - started < 2_000);
  assert.equal(c.revoked().length, 1);
  for (let i = 0; i < 100 && !c.t3.sockets.every((s) => s.destroyed || s.writableEnded); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(c.t3.sockets.every((s) => s.destroyed || s.writableEnded));
});

test("A socket that closes mid-call rejects the call at once", async () => {
  const c = await client({ callTimeoutMs: 5_000 });
  c.t3.silentTerminal = true;
  const started = Date.now();
  await assert.rejects(
    c.terminals.operate(async (ops) => {
      const opening = ops.open({ threadId: "thread-1", terminalId: "term-1", cwd: "/home/t3" });
      setTimeout(() => c.t3.dropSockets(), 50);
      await opening;
    }),
    /the connection to T3 (closed|failed)/,
  );
  assert.ok(Date.now() - started < 2_000);
});

test("operate throws before fn runs when T3 can't be reached, and revokes the token", async () => {
  const c = await client();
  c.t3.ticketStatus = 503;
  let ran = false;
  await assert.rejects(c.terminals.operate(async () => void (ran = true)), /websocket ticket request answered 503/);
  assert.equal(ran, false);
  assert.equal(c.revoked().length, 1);
});

test("revokeLeftovers revokes leftover t3modal-terminals tokens and keeps project tokens", async () => {
  const c = await client();
  const projectSession = { sessionId: "sess-proj", method: "bearer-access-token", client: { label: "t3modal-projects" } };
  const terminalSession = { sessionId: "sess-term", method: "bearer-access-token", client: { label: "t3modal-terminals" } };
  writeFileSync(join(c.files.cli, "list-output"), JSON.stringify([projectSession, terminalSession]));
  await c.terminals.revokeLeftovers();
  assert.deepEqual(c.revoked(), ["sess-term"]);
  assert.ok(c.logs.some((l) => l === "revoking a leftover T3 token from an earlier terminal call"));
});

test("The session follows T3's terminal events: a new snapshot replaces the list, and a remove drops one", async () => {
  const c = await client();
  c.t3.terminals = [RUNNING, { ...RUNNING, terminalId: "term-2" }];
  const seen = await c.terminals.operate(async (ops) => {
    const lists: string[][] = [(await ops.list()).map((t) => t.terminalId)];
    const settle = async (n: number) => {
      for (let i = 0; i < 100 && (await ops.list()).length !== n; i++) await new Promise((r) => setTimeout(r, 5));
    };
    c.t3.terminalEvent({ type: "remove", threadId: "thread-1", terminalId: "term-1" });
    await settle(1);
    lists.push((await ops.list()).map((t) => t.terminalId));
    c.t3.terminalEvent({ type: "snapshot", terminals: [{ ...RUNNING, terminalId: "term-3" }, { ...RUNNING, terminalId: "term-4" }] });
    await new Promise((r) => setTimeout(r, 30));
    lists.push((await ops.list()).map((t) => t.terminalId));
    return lists;
  });
  assert.deepEqual(seen, [["term-1", "term-2"], ["term-2"], ["term-3", "term-4"]]);
});

test("A terminal T3 reports oddly reads safely: a bad pid is null, a missing status drops it, and only true is a running subprocess", async () => {
  const c = await client();
  c.t3.terminals = [
    { ...RUNNING, terminalId: "pid-0", pid: 0 },
    { ...RUNNING, terminalId: "pid-text", pid: "12" },
    { ...RUNNING, terminalId: "no-status", status: undefined },
    { ...RUNNING, terminalId: "sub-text", hasRunningSubprocess: "yes" },
  ];
  const listed = await c.terminals.list();
  assert.deepEqual(
    listed.map((t) => [t.terminalId, t.pid, t.hasRunningSubprocess]),
    [
      ["pid-0", null, true],
      ["pid-text", null, true],
      ["sub-text", 4242, false],
    ],
  );
});

test("It answers T3's Ping with a Pong", async () => {
  const c = await client();
  c.t3.pingFirst = true;
  await c.terminals.list();
  assert.ok(c.t3.received.some((m) => m._tag === "Pong"));
});

test("A socket that closes before T3 lists its terminals rejects the list at once", async () => {
  const c = await client({ callTimeoutMs: 5_000 });
  c.t3.noTerminalSnapshot = true;
  const started = Date.now();
  await assert.rejects(
    c.terminals.operate(async (ops) => {
      setTimeout(() => c.t3.dropSockets(), 50);
      await ops.list();
    }),
    /the connection to T3 (closed|failed)/,
  );
  assert.ok(Date.now() - started < 2_000);
});

test("A call after the socket closed rejects at once", async () => {
  const c = await client({ callTimeoutMs: 5_000 });
  const started = Date.now();
  await assert.rejects(
    c.terminals.operate(async (ops) => {
      await ops.list();
      c.t3.dropSockets();
      await new Promise((r) => setTimeout(r, 100));
      await ops.write({ threadId: "thread-1", terminalId: "term-1", data: "x" });
    }),
    /the connection to T3 (closed|failed)/,
  );
  assert.ok(Date.now() - started < 2_000);
});
