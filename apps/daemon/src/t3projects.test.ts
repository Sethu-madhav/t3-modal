import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createT3Projects } from "./t3projects.ts";
import { cleanUp, fakeT3Projects, machineFiles } from "./testkit.ts";

after(cleanUp);

/** A client on a fake T3 whose tokens are the ones the stand-in t3 mints. */
async function client(opts: { startTimeoutMs?: number; cloneDeadlineMs?: number; cancelWaitMs?: number } = {}) {
  const files = machineFiles();
  const t3 = await fakeT3Projects();
  const logs: string[] = [];
  // T3 accepts the tokens the stand-in t3 minted, as the real one does.
  t3.accept = (token) => files.sessions().some((s) => s.token === token);
  const projects = createT3Projects({
    t3Url: t3.url,
    t3Bin: files.t3Bin,
    home: files.home,
    log: (line) => logs.push(line),
    ...opts,
  });
  const revoked = () => files.calls().filter((c) => c.slice(0, 3).join(" ") === "auth session revoke").map((c) => c[3]);
  return { files, t3, logs, projects, revoked };
}

/** Waits until check() holds, for events the client handles after a promise settles. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check());
}

const REQ = { remoteUrl: "https://github.com/octocat/Hello-World", destinationPath: "/home/t3/projects/Hello-World", title: "Hello-World" };

test("It sends projectClone.start with a ticket and waits for the clone's done event", async () => {
  const c = await client();
  const started = await c.projects.startClone(REQ);
  assert.equal(started.projectId, "proj-1");
  const start = c.t3.received.find((m) => m.tag === "projectClone.start")!;
  assert.deepEqual(
    { remoteUrl: start.payload!.remoteUrl, destinationPath: start.payload!.destinationPath, title: start.payload!.title },
    { remoteUrl: REQ.remoteUrl, destinationPath: REQ.destinationPath, title: REQ.title },
  );
  assert.equal(typeof start.payload!.projectId, "string");
  assert.equal(typeof start.payload!.createdAt, "string");
  assert.ok(c.t3.received.some((m) => m.tag === "subscribeProjectClones"));
  assert.equal(c.t3.wsQueries[0]!.get("wsTicket"), "ticket-1");
  let settled = false;
  void started.finished.then(() => (settled = true));
  c.t3.clone("running");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(settled, false);
  c.t3.clone("done");
  assert.deepEqual(await started.finished, { phase: "done" });
  // Each stream chunk is acknowledged, as T3's RPC client does.
  assert.ok(c.t3.received.some((m) => m._tag === "Ack"));
});

test("The clone's write token has only the scopes it needs, and is revoked once the clone ends", async () => {
  const c = await client();
  const started = await c.projects.startClone(REQ);
  const issue = c.files.calls().find((a) => a.slice(0, 3).join(" ") === "auth session issue")!;
  const scopes = issue.flatMap((a, i) => (issue[i - 1] === "--scope" ? [a] : []));
  assert.deepEqual(scopes.sort(), ["orchestration:read", "source-control:write"]);
  assert.ok(issue.includes("--ttl") && issue.includes("--json"));
  assert.deepEqual(c.revoked(), []);
  c.t3.clone("done");
  await started.finished;
  await until(() => c.revoked().length === 1);
  assert.deepEqual(c.revoked(), [c.files.sessions()[0]!.sessionId]);
});

test("A failed event becomes a failed outcome with T3's message", async () => {
  const c = await client();
  const started = await c.projects.startClone(REQ);
  c.t3.clone("failed", "fatal: repository not found");
  assert.deepEqual(await started.finished, { phase: "failed", error: "fatal: repository not found" });
  await until(() => c.revoked().length === 1);
});

test("A cancelled clone is a failed outcome", async () => {
  const c = await client();
  const started = await c.projects.startClone(REQ);
  c.t3.clone("cancelled");
  assert.deepEqual(await started.finished, { phase: "failed", error: "the clone was cancelled in T3" });
});

test("A closed socket before the clone ends is a failed outcome", async () => {
  const c = await client();
  const started = await c.projects.startClone(REQ);
  c.t3.dropSockets();
  const outcome = await started.finished;
  assert.equal(outcome.phase, "failed");
  await until(() => c.revoked().length === 1);
});

test("The clone's token lives 75 minutes, longer than the clone's deadline", async () => {
  const c = await client();
  await c.projects.startClone(REQ);
  const issue = c.files.calls().find((a) => a.slice(0, 3).join(" ") === "auth session issue")!;
  assert.equal(issue[issue.indexOf("--ttl") + 1], "75m");
});

test("A clone past its deadline is cancelled in T3, ends failed and revokes its token", async () => {
  // T3 answers the cancel at once, so the clone ends long before the 10 s the daemon would wait.
  const c = await client({ cloneDeadlineMs: 50 });
  const started = await c.projects.startClone(REQ);
  const begun = Date.now();
  const outcome = await started.finished;
  assert.ok(Date.now() - begun < 2_000);
  assert.equal(outcome.phase, "failed");
  assert.match((outcome as { error: string }).error, /deadline/);
  const cancel = c.t3.received.find((m) => m.tag === "projectClone.cancel");
  assert.deepEqual(cancel?.payload, { projectId: "proj-1" });
  await until(() => c.revoked().length === 1);
  await until(() => c.t3.sockets.every((s) => s.destroyed || !s.writable));
});

test("A clone past its deadline whose cancel T3 never answers still ends failed", async () => {
  const c = await client({ cloneDeadlineMs: 30, cancelWaitMs: 30 });
  c.t3.silentCancel = true;
  const started = await c.projects.startClone(REQ);
  assert.equal((await started.finished).phase, "failed");
  await until(() => c.revoked().length === 1);
});

test("A clone that ends before its deadline is never cancelled", async () => {
  const c = await client({ cloneDeadlineMs: 80 });
  const started = await c.projects.startClone(REQ);
  c.t3.clone("done");
  assert.deepEqual(await started.finished, { phase: "done" });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.t3.received.some((m) => m.tag === "projectClone.cancel"), false);
});

test("cloneRunning says whether T3 runs a clone into a folder now, with a read-only token it revokes", async () => {
  const c = await client();
  assert.equal(await c.projects.cloneRunning(REQ.destinationPath), false);
  const started = await c.projects.startClone(REQ);
  assert.equal(await c.projects.cloneRunning(REQ.destinationPath), true);
  assert.equal(await c.projects.cloneRunning("/home/t3/projects/other"), false);
  c.t3.clone("failed", "boom");
  await started.finished;
  assert.equal(await c.projects.cloneRunning(REQ.destinationPath), false);
  const scopes = c.files.calls().filter((a) => a[2] === "issue").map((a) => a.flatMap((x, i) => (a[i - 1] === "--scope" ? [x] : [])));
  assert.deepEqual(scopes.filter((s) => s.length === 1), [["orchestration:read"], ["orchestration:read"], ["orchestration:read"], ["orchestration:read"]]);
  await until(() => c.revoked().length === 5);
});

test("cloneRunning skips a chunk that holds no list and answers from the next one", async () => {
  const c = await client();
  await c.projects.startClone(REQ);
  c.t3.junkChunkFirst = true;
  assert.equal(await c.projects.cloneRunning(REQ.destinationPath), true);
});

test("cloneRunning throws when T3 can't list its clones", async () => {
  const c = await client();
  c.t3.ticketStatus = 503;
  await assert.rejects(c.projects.cloneRunning(REQ.destinationPath), /503/);
  await until(() => c.revoked().length === 1);
});

test("revokeLeftovers revokes the project tokens no call uses and keeps every other token", async () => {
  const c = await client();
  const issue = (label: string) =>
    execFileSync(c.files.t3Bin, ["auth", "session", "issue", "--scope", "orchestration:read", "--label", label, "--json"], { env: { HOME: c.files.home, PATH: process.env.PATH } });
  issue("t3modal-projects");
  issue("someone-else");
  const leftover = c.files.sessions()[0]!.sessionId;
  const started = await c.projects.startClone(REQ);
  await c.projects.revokeLeftovers();
  assert.deepEqual(c.revoked(), [leftover]);
  c.t3.clone("done");
  await started.finished;
  await until(() => c.revoked().length === 2);
  await c.projects.revokeLeftovers();
  assert.equal(c.revoked().length, 2);
});

test("revokeLeftovers revokes a finished clone's token whose revoke failed", async () => {
  const c = await client();
  writeFileSync(join(c.files.cli, "fail-revoke"), "");
  const started = await c.projects.startClone(REQ);
  c.t3.clone("done");
  await started.finished;
  await until(() => c.logs.some((l) => l.includes("revoking a T3 token failed")));
  rmSync(join(c.files.cli, "fail-revoke"));
  const before = c.revoked().length;
  await c.projects.revokeLeftovers();
  assert.deepEqual(c.revoked().slice(before), [c.files.sessions()[0]!.sessionId]);
});

test("revokeLeftovers logs a list that fails or isn't a list, and never throws", async () => {
  const c = await client();
  writeFileSync(join(c.files.cli, "fail-list"), "");
  await c.projects.revokeLeftovers();
  assert.ok(c.logs.some((l) => l.includes("listing T3's tokens failed")), c.logs.join("\n"));
  rmSync(join(c.files.cli, "fail-list"));
  writeFileSync(join(c.files.cli, "list-output"), JSON.stringify({ sessions: [] }));
  await c.projects.revokeLeftovers();
  assert.ok(c.logs.some((l) => l.includes("printed no list")), c.logs.join("\n"));
});

test("A clone T3 refuses to start throws T3's message and revokes the token", async () => {
  const c = await client();
  c.t3.startFailure = "Destination path already exists and is not empty.";
  await assert.rejects(c.projects.startClone(REQ), /Destination path already exists and is not empty\./);
  await until(() => c.revoked().length === 1);
});

test("A refused start closes the socket", async () => {
  const c = await client();
  c.t3.startFailure = "nope";
  await assert.rejects(c.projects.startClone(REQ), /nope/);
  await until(() => c.t3.sockets.length === 1 && c.t3.sockets.every((s) => s.destroyed || !s.writable));
});

test("A start answer with no project id throws and revokes the token", async () => {
  const c = await client();
  c.t3.startWithoutId = true;
  await assert.rejects(c.projects.startClone(REQ), /without a project id/);
  await until(() => c.revoked().length === 1);
});

test("A clone T3 reports done before it answers the start still ends done", async () => {
  const c = await client();
  c.t3.doneBeforeExit = true;
  const started = await c.projects.startClone(REQ);
  assert.deepEqual(await started.finished, { phase: "done" });
});

test("A clone that runs past the start timeout still ends done", async () => {
  const c = await client({ startTimeoutMs: 50 });
  const started = await c.projects.startClone(REQ);
  await new Promise((r) => setTimeout(r, 120));
  c.t3.clone("done");
  assert.deepEqual(await started.finished, { phase: "done" });
});

test("A clone-events chunk that holds no snapshot list is skipped", async () => {
  const c = await client();
  const started = await c.projects.startClone(REQ);
  c.t3.rawChunk([{ projectId: "proj-1", phase: "failed" }]);
  c.t3.rawChunk("junk");
  c.t3.clone("done");
  assert.deepEqual(await started.finished, { phase: "done" });
});

test("A refused ticket throws and revokes the token", async () => {
  const c = await client();
  c.t3.ticketStatus = 403;
  await assert.rejects(c.projects.startClone(REQ), /websocket ticket.*403/i);
  await until(() => c.revoked().length === 1);
});

test("A mint that prints no session throws without calling T3", async () => {
  const c = await client();
  writeFileSync(join(c.files.cli, "issue-output"), JSON.stringify({ sessionId: "s-1" }));
  await assert.rejects(c.projects.startClone(REQ), /printed no session/);
  assert.equal(c.t3.ticketRequests.length, 0);
});

test("Finding a project throws when T3 refuses the token, and revokes it", async () => {
  const c = await client();
  c.t3.accept = () => false;
  await assert.rejects(c.projects.findProject("/home/t3/projects/app"), /GET \/api\/projects answered 401/);
  await until(() => c.revoked().length === 1);
});

test("A failed mint throws without calling T3", async () => {
  const c = await client();
  writeFileSync(join(c.files.cli, "fail-issue"), "");
  await assert.rejects(c.projects.startClone(REQ), /auth session issue/);
  assert.equal(c.t3.ticketRequests.length, 0);
});

test("A start T3 never answers times out, closes the socket and revokes the token", async () => {
  const c = await client({ startTimeoutMs: 50 });
  c.t3.silentStart = true;
  await assert.rejects(c.projects.startClone(REQ), /timed out/);
  await until(() => c.revoked().length === 1);
  await until(() => c.t3.sockets.every((s) => s.destroyed || !s.writable));
});

test("Finding a project reads T3's project list with a read-only token and revokes it", async () => {
  const c = await client();
  c.t3.projects.push(
    { id: "gone", workspaceRoot: "/home/t3/projects/app", deletedAt: "2026-01-01T00:00:00.000Z" },
    { id: "live", workspaceRoot: "/home/t3/projects/app", deletedAt: null },
  );
  assert.equal(await c.projects.findProject("/home/t3/projects/app"), "live");
  assert.equal(await c.projects.findProject("/home/t3/projects/other"), null);
  const scopes = c.files.calls().filter((a) => a[2] === "issue").map((a) => a.flatMap((x, i) => (a[i - 1] === "--scope" ? [x] : [])));
  assert.deepEqual(scopes, [["orchestration:read"], ["orchestration:read"]]);
  await until(() => c.revoked().length === 2);
});

test("Deleting a project sends project.delete and revokes the token", async () => {
  const c = await client();
  c.t3.projects.push({ id: "p1", workspaceRoot: "/home/t3/projects/app", deletedAt: null });
  await c.projects.deleteProject("p1");
  assert.deepEqual(
    c.t3.mutations.map((m) => ({ type: m.type, projectId: m.projectId })),
    [{ type: "project.delete", projectId: "p1" }],
  );
  assert.equal(typeof c.t3.mutations[0]!.commandId, "string");
  await until(() => c.revoked().length === 1);
});

test("No token or ticket reaches the log or an error", async () => {
  const c = await client();
  c.t3.startFailure = "nope";
  const errors: string[] = [];
  await c.projects.startClone(REQ).catch((e: Error) => errors.push(e.message));
  c.t3.startFailure = null;
  c.t3.ticketStatus = 500;
  await c.projects.startClone(REQ).catch((e: Error) => errors.push(e.message));
  await until(() => c.revoked().length === 2);
  const secrets = [...c.files.sessions().map((s) => s.token), ...c.t3.tickets.keys()];
  assert.ok(secrets.length >= 3);
  for (const text of [...errors, ...c.logs]) for (const secret of secrets) assert.ok(!text.includes(secret), text);
});
