import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { join } from "node:path";
import { createProjects, type ProjectsOptions } from "./projects.ts";
import { createDaemon } from "./server.ts";
import type { CloneOutcome, T3Projects } from "./t3projects.ts";
import { cleanUp, tempDir } from "./testkit.ts";

const SECRET = "b3fb340d8e907cf8e3f170ae47ddae81133e3fe4de72f292a82333dfb7f25289";
const T0 = 1_763_600_000_000;

const servers: { close(): void }[] = [];
after(() => servers.forEach((s) => s.close()));
after(cleanUp);

type Answer = Omit<Response, "json"> & { json(): Promise<Record<string, unknown>> };

/** Makes a git repository at dir with origin set to remote, as a finished clone leaves it. */
function gitRepo(dir: string, remote: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
}

/**
 * A stand-in for T3's project calls. Each clone waits until the test calls finish(), which makes the
 * folder a git repository on "done", as T3's clone does.
 */
function fakeT3Projects() {
  const clones: { remoteUrl: string; destinationPath: string; title: string; settle: (o: CloneOutcome) => void }[] = [];
  const projects = new Map<string, string>();
  const deleted: string[] = [];
  const state = {
    startError: null as Error | null,
    /** Adds the project and its folder before the start fails, as a start that timed out may. */
    addBeforeError: false,
    deleteError: null as Error | null,
    nextId: 1,
  };
  const t3: T3Projects = {
    async startClone(req) {
      if (state.startError && !state.addBeforeError) throw state.startError;
      const projectId = `proj-${state.nextId++}`;
      if (state.startError) {
        projects.set(req.destinationPath, projectId);
        mkdirSync(join(req.destinationPath, ".git"), { recursive: true });
        throw state.startError;
      }
      projects.set(req.destinationPath, projectId);
      let settle!: (o: CloneOutcome) => void;
      const finished = new Promise<CloneOutcome>((resolve) => (settle = resolve));
      clones.push({ ...req, settle });
      return { projectId, finished };
    },
    async findProject(workspaceRoot) {
      return projects.get(workspaceRoot) ?? null;
    },
    async deleteProject(projectId) {
      if (state.deleteError) throw state.deleteError;
      deleted.push(projectId);
      for (const [root, id] of projects) if (id === projectId) projects.delete(root);
    },
  };
  const finish = (index: number, outcome: CloneOutcome) => {
    const clone = clones[index]!;
    if (outcome.phase === "done") gitRepo(clone.destinationPath, clone.remoteUrl);
    else mkdirSync(clone.destinationPath, { recursive: true });
    clone.settle(outcome);
  };
  return { t3, clones, projects, deleted, state, finish };
}

/** A daemon on a free port with only the project routes wired to real handlers. */
async function daemon(overrides: Partial<ProjectsOptions> = {}) {
  const logs: string[] = [];
  const home = overrides.home ?? tempDir();
  const fake = fakeT3Projects();
  const holds = { taken: 0, released: 0, refuse: false };
  const projects = createProjects({
    home,
    t3: fake.t3,
    beginMaintenance: () => {
      if (holds.refuse) return null;
      holds.taken++;
      return () => void holds.released++;
    },
    log: (line) => logs.push(line),
    untilForcedRollover: () => 60 * 60_000,
    ...overrides,
  });
  const server = createDaemon({
    secret: SECRET,
    machineId: "m_1",
    sandboxId: "sb-1",
    startedAt: T0,
    clock: () => T0,
    log: (line) => logs.push(line),
    idle: { status: () => ({}), activity: () => {}, keepAwake: () => {} },
    provisioner: { provision: async () => Promise.reject(new Error("unused")), provisioned: () => null },
    restartT3: async () => 1,
    restartSelf: () => {},
    projects,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, secret = SECRET) =>
    fetch(base + path, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    }) as Promise<Answer>;
  const get = (path: string, secret = SECRET) => fetch(base + path, { headers: { authorization: `Bearer ${secret}` } }) as Promise<Answer>;
  /** Asks for the clone's state until it isn't running. */
  const settled = async (cloneId: string) => {
    for (;;) {
      const body = await (await get(`/projects/clones/${cloneId}`)).json();
      if (body.state !== "running") return body;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { home, logs, post, get, settled, holds, ...fake, projectsDir: join(home, "projects") };
}

test("Adding a project clones the repo through T3 into ~/projects/<repo> and answers with its id and path", async () => {
  const d = await daemon();
  const res = await d.post("/projects", { repo: "octocat/Hello-World" });
  assert.equal(res.status, 202);
  const body = await res.json();
  const path = join(d.projectsDir, "Hello-World");
  assert.deepEqual({ projectId: body.projectId, path: body.path }, { projectId: "proj-1", path });
  assert.equal(typeof body.cloneId, "string");
  assert.deepEqual(
    d.clones.map((c) => ({ remoteUrl: c.remoteUrl, destinationPath: c.destinationPath, title: c.title })),
    [{ remoteUrl: "https://github.com/octocat/Hello-World", destinationPath: path, title: "Hello-World" }],
  );
  assert.equal((await (await d.get(`/projects/clones/${body.cloneId}`)).json()).state, "running");
  d.finish(0, { phase: "done" });
  assert.deepEqual(await d.settled(body.cloneId as string), {
    cloneId: body.cloneId,
    projectId: "proj-1",
    path,
    state: "done",
    error: null,
  });
});

test("Adding a project takes an https URL on any host, with or without .git, and names the folder after the repo", async () => {
  const d = await daemon();
  const cases: [string, string, string][] = [
    ["https://github.com/octocat/Spoon-Knife.git", "https://github.com/octocat/Spoon-Knife", "Spoon-Knife"],
    ["https://gitlab.com/group/sub/my.repo/", "https://gitlab.com/group/sub/my.repo", "my.repo"],
    ["owner-1/repo_2.js", "https://github.com/owner-1/repo_2.js", "repo_2.js"],
  ];
  for (const [repo, remoteUrl, folder] of cases) {
    const res = await d.post("/projects", { repo });
    assert.equal(res.status, 202, repo);
    assert.equal((await res.json()).path, join(d.projectsDir, folder));
    assert.equal(d.clones.at(-1)!.remoteUrl, remoteUrl);
    assert.equal(d.clones.at(-1)!.title, folder);
  }
});

test("Adding a project refuses a URL with credentials, ssh, file or ext, or a bad folder name, with 400 invalid_repo", async () => {
  const d = await daemon();
  const refused: unknown[] = [
    "https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r",
    "https://user@github.com/o/r",
    "https://:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r",
    "http://github.com/o/r",
    "ssh://git@github.com/o/r",
    "git@github.com:o/r.git",
    "file:///etc/passwd",
    "ext::sh -c touch% /tmp/x",
    "https://github.com/o/r?x=1",
    "https://github.com/o/r#frag",
    "https://github.com/onlyone",
    "https://github.com/o/..",
    "https://github.com/o/.git",
    "https://github.com/o/-rf",
    "o/..",
    "o/r/extra",
    "-o/r",
    "o/r s",
    "",
    "o/" + "a".repeat(101),
    42,
    null,
  ];
  for (const repo of refused) {
    const res = await d.post("/projects", { repo });
    assert.equal(res.status, 400, String(repo));
    assert.equal((await res.json()).error, "invalid_repo", String(repo));
  }
  const broken = await d.post("/projects", "{");
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).error, "bad_request");
  assert.equal(d.clones.length, 0);
  assert.ok(!d.logs.join("\n").includes("ghp_"), "no credential reaches the log");
});

test("Adding a project whose folder holds a clone of the same repo answers 200 existing with T3's project id", async () => {
  const d = await daemon();
  const path = join(d.projectsDir, "Hello-World");
  gitRepo(path, "https://github.com/octocat/Hello-World.git");
  d.projects.set(path, "proj-old");
  const res = await d.post("/projects", { repo: "https://github.com/octocat/Hello-World" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { existing: true, projectId: "proj-old", path });
  assert.equal(d.clones.length, 0);
  assert.equal(d.holds.taken, 0);
});

test("Adding a project whose folder exists with another remote, no git repo or no T3 project answers 409 project_exists", async () => {
  const d = await daemon();
  const other = join(d.projectsDir, "other");
  gitRepo(other, "https://github.com/someone/other");
  d.projects.set(other, "proj-other");
  mkdirSync(join(d.projectsDir, "plain"), { recursive: true });
  const unlisted = join(d.projectsDir, "unlisted");
  gitRepo(unlisted, "https://github.com/octocat/unlisted");
  // A plain folder inside a git repo with the same origin is not a clone of that repo.
  gitRepo(d.projectsDir, "https://github.com/octocat/nested");
  mkdirSync(join(d.projectsDir, "nested"));
  d.projects.set(join(d.projectsDir, "nested"), "proj-nested");
  for (const repo of ["octocat/other", "octocat/plain", "octocat/unlisted", "octocat/nested"]) {
    const res = await d.post("/projects", { repo });
    assert.equal(res.status, 409, repo);
    assert.equal((await res.json()).error, "project_exists", repo);
  }
  assert.equal(d.clones.length, 0);
});

test("Adding a project while its clone still runs answers 202 with that clone", async () => {
  const d = await daemon();
  const first = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  const again = await d.post("/projects", { repo: "https://github.com/octocat/Hello-World.git" });
  assert.equal(again.status, 202);
  assert.deepEqual(await again.json(), first);
  assert.equal(d.clones.length, 1);
});

test("A clone T3 can't start answers 502 clone_failed with T3's message and releases the hold", async () => {
  const d = await daemon();
  d.state.startError = new Error("T3 refused the clone: Destination path already exists and is not empty.");
  const res = await d.post("/projects", { repo: "octocat/Hello-World" });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "clone_failed", message: "T3 refused the clone: Destination path already exists and is not empty." });
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
});

test("A failed clone reports T3's message, removes T3's project and the empty folder, and releases the hold", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 0]);
  d.finish(0, { phase: "failed", error: "fatal: could not read Username for 'https://github.com'" });
  const body = await d.settled(cloneId as string);
  assert.deepEqual([body.state, body.error], ["failed", "fatal: could not read Username for 'https://github.com'"]);
  assert.deepEqual(d.deleted, ["proj-1"]);
  assert.equal(existsSync(join(d.projectsDir, "Hello-World")), false);
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
  // The same command now starts a fresh clone.
  assert.equal((await d.post("/projects", { repo: "octocat/Hello-World" })).status, 202);
  assert.equal(d.clones.length, 2);
});

test("A failed clone removes the folder with what it cloned, so the same add starts clean", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  gitRepo(join(d.projectsDir, "Hello-World"), "https://github.com/octocat/Hello-World");
  writeFileSync(join(d.projectsDir, "Hello-World", "partial"), "x");
  d.finish(0, { phase: "failed", error: "boom" });
  await d.settled(cloneId as string);
  assert.equal(existsSync(join(d.projectsDir, "Hello-World")), false);
  assert.equal(existsSync(record(d, "Hello-World")), false);
  assert.equal((await d.post("/projects", { repo: "octocat/Hello-World" })).status, 202);
});

/** The clone record the daemon keeps on disk for a clone it hasn't seen finish. */
function record(d: { home: string }, name: string): string {
  return join(d.home, ".t3modal", "clones", name);
}

test("A running clone has a record on disk, and a finished one doesn't", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  assert.equal(readFileSync(record(d, "Hello-World"), "utf8"), "https://github.com/octocat/Hello-World\n");
  d.finish(0, { phase: "done" });
  await d.settled(cloneId as string);
  assert.equal(existsSync(record(d, "Hello-World")), false);
  // The finished clone is a project now, so the same add finds it.
  assert.equal((await d.post("/projects", { repo: "octocat/Hello-World" })).status, 200);
});

test("After a sandbox ended during a clone, the same add removes T3's project and the partial folder and clones again", async () => {
  // What the wake finds: the record, T3's project and a partial clone whose origin is already set.
  const home = tempDir();
  const path = join(home, "projects", "Hello-World");
  gitRepo(path, "https://github.com/octocat/Hello-World");
  writeFileSync(join(path, "partial"), "x");
  mkdirSync(join(home, ".t3modal", "clones"), { recursive: true });
  writeFileSync(join(home, ".t3modal", "clones", "Hello-World"), "https://github.com/octocat/Hello-World\n");
  const d = await daemon({ home });
  d.projects.set(path, "proj-cut");
  const res = await d.post("/projects", { repo: "octocat/Hello-World" });
  assert.equal(res.status, 202);
  assert.deepEqual(d.deleted, ["proj-cut"]);
  assert.equal(existsSync(join(path, "partial")), false);
  assert.equal(d.clones.length, 1);
  assert.ok(d.logs.some((l) => l.includes("Hello-World") && l.includes("never finished")), d.logs.join("\n"));
});

test("An unfinished clone whose cleanup fails answers 502 and keeps its record, so the next add tries again", async () => {
  const home = tempDir();
  const path = join(home, "projects", "Hello-World");
  gitRepo(path, "https://github.com/octocat/Hello-World");
  mkdirSync(join(home, ".t3modal", "clones"), { recursive: true });
  writeFileSync(join(home, ".t3modal", "clones", "Hello-World"), "https://github.com/octocat/Hello-World\n");
  const d = await daemon({ home });
  d.projects.set(path, "proj-cut");
  d.state.deleteError = new Error("T3 POST /api/projects/mutate answered 503");
  const res = await d.post("/projects", { repo: "octocat/Hello-World" });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "clone_failed");
  assert.deepEqual([existsSync(path), existsSync(record(d, "Hello-World")), d.clones.length], [true, true, 0]);
  d.state.deleteError = null;
  assert.equal((await d.post("/projects", { repo: "octocat/Hello-World" })).status, 202);
  assert.equal(existsSync(join(path, ".git")), false);
});

test("A failed clone whose project T3 can't remove keeps its record, and the next add removes it", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  d.state.deleteError = new Error("the connection to T3 failed");
  d.finish(0, { phase: "failed", error: "boom" });
  await d.settled(cloneId as string);
  assert.equal(existsSync(record(d, "Hello-World")), true);
  d.state.deleteError = null;
  assert.equal((await d.post("/projects", { repo: "octocat/Hello-World" })).status, 202);
  assert.deepEqual(d.deleted, ["proj-1"]);
});

test("A start that fails after T3 added the project removes the project, the folder and the record", async () => {
  const d = await daemon();
  d.state.startError = new Error("T3 timed out starting the clone after 60 s");
  d.state.addBeforeError = true;
  assert.equal((await d.post("/projects", { repo: "octocat/Hello-World" })).status, 502);
  assert.deepEqual(d.deleted, ["proj-1"]);
  assert.deepEqual([existsSync(join(d.projectsDir, "Hello-World")), existsSync(record(d, "Hello-World"))], [false, false]);
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
});

test("A clone that can't be recorded answers 500 and starts nothing", async () => {
  const d = await daemon();
  writeFileSync(join(d.home, ".t3modal"), "not a folder");
  const res = await d.post("/projects", { repo: "octocat/Hello-World" });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "clone_failed");
  assert.deepEqual([d.clones.length, d.holds.taken, d.holds.released], [0, 1, 1]);
});

test("Adding a project holds the machine awake until the clone ends", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 0]);
  d.finish(0, { phase: "done" });
  await d.settled(cloneId as string);
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
});

test("Adding a project answers 409 busy while the machine is going to sleep", async () => {
  const d = await daemon();
  d.holds.refuse = true;
  const res = await d.post("/projects", { repo: "octocat/Hello-World" });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "busy");
  assert.equal(d.clones.length, 0);
});

test("A clone that runs past the hold cap releases the hold and logs it, and still finishes", async () => {
  const d = await daemon({ holdCapMs: 20 });
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
  assert.ok(d.logs.some((l) => l.includes("Hello-World") && l.includes("still running")), d.logs.join("\n"));
  d.finish(0, { phase: "done" });
  assert.equal((await d.settled(cloneId as string)).state, "done");
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
});

test("A clone holds off sleep only until the forced rollover, so it never stops the daemon's rollover", async () => {
  const d = await daemon({ untilForcedRollover: () => 20 });
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([d.holds.taken, d.holds.released], [1, 1]);
  assert.ok(d.logs.some((l) => l.includes("Hello-World") && l.includes("at the forced rollover")), d.logs.join("\n"));
  d.finish(0, { phase: "done" });
  assert.equal((await d.settled(cloneId as string)).state, "done");
});

test("Adding a project once the forced rollover is due answers 409 busy and starts nothing", async () => {
  for (const ms of [0, -1]) {
    const d = await daemon({ untilForcedRollover: () => ms });
    const res = await d.post("/projects", { repo: "octocat/Hello-World" });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, "busy");
    assert.deepEqual([d.clones.length, d.holds.taken], [0, 0]);
  }
});

test("A finished clone lists .env in the repo's .git/info/exclude once", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  d.finish(0, { phase: "done" });
  await d.settled(cloneId as string);
  const exclude = join(d.projectsDir, "Hello-World", ".git", "info", "exclude");
  const lines = readFileSync(exclude, "utf8").split("\n");
  assert.equal(lines.filter((l) => l === ".env").length, 1);
  assert.ok(d.logs.some((l) => l.includes("cloned Hello-World")), d.logs.join("\n"));
});

test("A finished clone whose exclude already lists .env leaves it as it is", async () => {
  const d = await daemon();
  const { cloneId } = await (await d.post("/projects", { repo: "octocat/Hello-World" })).json();
  const exclude = join(d.projectsDir, "Hello-World", ".git", "info", "exclude");
  mkdirSync(join(d.projectsDir, "Hello-World", ".git", "info"), { recursive: true });
  writeFileSync(exclude, "# mine\n.env\n");
  d.finish(0, { phase: "done" });
  await d.settled(cloneId as string);
  assert.equal(readFileSync(exclude, "utf8"), "# mine\n.env\n");
});

test("An unknown clone id answers 404 unknown_clone", async () => {
  const d = await daemon();
  const res = await d.get("/projects/clones/nope");
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "unknown_clone");
});

/** An env file's contents that tests look for in logs and answers. */
const ENV = "API_KEY=sk-test-RECOGNISABLE-5f2a9c\nDATABASE_URL=postgres://u:pw-RECOGNISABLE@db/x\n";

/** A project folder under ~/projects, as a finished clone leaves it. */
function projectFolder(d: { projectsDir: string }, name = "app"): string {
  const path = join(d.projectsDir, name);
  mkdirSync(path, { recursive: true });
  return path;
}

test("Writing an env creates .env with mode 0600 and the exact contents", async () => {
  const d = await daemon();
  const path = projectFolder(d);
  const res = await d.post("/projects/env", { projectPath: path, contents: ENV });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { path: join(path, ".env"), bytes: Buffer.byteLength(ENV) });
  assert.equal(readFileSync(join(path, ".env"), "utf8"), ENV);
  assert.equal(statSync(join(path, ".env")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path), [".env"]);
});

test("Writing an env sets mode 0600 whatever the daemon's umask", async () => {
  const d = await daemon();
  const path = projectFolder(d);
  // A umask that strips the owner's write bit would leave the new file read-only without fchmod.
  const previous = process.umask(0o277);
  try {
    assert.equal((await d.post("/projects/env", { projectPath: path, contents: ENV })).status, 200);
  } finally {
    process.umask(previous);
  }
  assert.equal(statSync(join(path, ".env")).mode & 0o777, 0o600);
});

test("Writing an env replaces an existing .env and keeps mode 0600", async () => {
  const d = await daemon();
  const path = projectFolder(d);
  writeFileSync(join(path, ".env"), "OLD=1\n", { mode: 0o644 });
  chmodSync(join(path, ".env"), 0o644);
  assert.equal((await d.post("/projects/env", { projectPath: path, contents: ENV })).status, 200);
  assert.equal(readFileSync(join(path, ".env"), "utf8"), ENV);
  assert.equal(statSync(join(path, ".env")).mode & 0o777, 0o600);
});

test("Writing an env works in a folder below the project and with empty contents", async () => {
  const d = await daemon();
  const path = projectFolder(d, "app/packages/web");
  assert.equal((await d.post("/projects/env", { projectPath: path, contents: "" })).status, 200);
  assert.equal(readFileSync(join(path, ".env"), "utf8"), "");
});

test("Writing an env refuses a relative path, a path with .., a path outside ~/projects and a path through a symlink", async () => {
  const d = await daemon();
  const inside = projectFolder(d);
  const outside = join(d.home, "elsewhere");
  mkdirSync(outside);
  symlinkSync(outside, join(d.projectsDir, "link"));
  symlinkSync(join(d.projectsDir, "app"), join(d.projectsDir, "alias"));
  writeFileSync(join(inside, "file.txt"), "x");
  const refused: unknown[] = [
    "projects/app",
    "app",
    `${d.projectsDir}/app/../app`,
    `${inside}/`,
    `${d.projectsDir}//app`,
    d.projectsDir,
    outside,
    join(d.home, ".t3modal"),
    join(d.projectsDir, "link"),
    join(d.projectsDir, "alias"),
    join(d.projectsDir, "missing"),
    join(inside, "file.txt"),
    "",
    42,
    null,
  ];
  for (const projectPath of refused) {
    const res = await d.post("/projects/env", { projectPath, contents: ENV });
    assert.equal(res.status, 400, String(projectPath));
    assert.equal((await res.json()).error, "invalid_project_path", String(projectPath));
  }
  const broken = await d.post("/projects/env", "{");
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).error, "bad_request");
  assert.equal(existsSync(join(outside, ".env")), false);
  assert.equal(existsSync(join(inside, ".env")), false);
});

test("Writing an env refuses a .env that is a symlink or a directory, and the symlink's target stays unchanged", async () => {
  const d = await daemon();
  const linked = projectFolder(d, "linked");
  const target = join(d.home, "target");
  writeFileSync(target, "UNCHANGED\n");
  symlinkSync(target, join(linked, ".env"));
  const dir = projectFolder(d, "dir");
  mkdirSync(join(dir, ".env"));
  for (const projectPath of [linked, dir]) {
    const res = await d.post("/projects/env", { projectPath, contents: ENV });
    assert.equal(res.status, 409, projectPath);
    assert.equal((await res.json()).error, "env_not_a_file", projectPath);
  }
  assert.equal(readFileSync(target, "utf8"), "UNCHANGED\n");
  assert.equal(lstatSync(join(linked, ".env")).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(linked), [".env"]);
});

test("Writing an env refuses contents over 16 KiB or with control characters", async () => {
  const d = await daemon();
  const path = projectFolder(d);
  const atLimit = "A=" + "x".repeat(16 * 1024 - 2);
  assert.equal((await d.post("/projects/env", { projectPath: path, contents: atLimit })).status, 200);
  // é is 2 bytes, so 1 more character goes past the limit counted in bytes.
  const refused: unknown[] = ["A=" + "x".repeat(16 * 1024 - 3) + "é", "A=1\u0000", "A=\u001b[31m", "A=\u001f", "A=\u007f", "A=\u0085", "A=\u000b", 7, null];
  for (const contents of refused) {
    const res = await d.post("/projects/env", { projectPath: path, contents });
    assert.equal(res.status, 400, JSON.stringify(contents).slice(0, 20));
    assert.equal((await res.json()).error, "invalid_env", JSON.stringify(contents).slice(0, 20));
  }
  assert.equal((await d.post("/projects/env", { projectPath: path, contents: "A=1\tB\r\nC=2\n" })).status, 200);
});

test("Env contents never appear in the daemon log or in any answer, even when the write fails", async () => {
  const d = await daemon();
  const path = projectFolder(d);
  const answers: string[] = [];
  answers.push(await (await d.post("/projects/env", { projectPath: path, contents: ENV })).text());
  chmodSync(path, 0o500);
  try {
    const failed = await d.post("/projects/env", { projectPath: path, contents: ENV });
    assert.equal(failed.status, 500);
    const text = await failed.text();
    assert.equal(JSON.parse(text).error, "env_write_failed");
    answers.push(text);
  } finally {
    chmodSync(path, 0o700);
  }
  answers.push(await (await d.post("/projects/env", { projectPath: join(d.projectsDir, "missing"), contents: ENV })).text());
  answers.push(await (await d.post("/projects/env", { projectPath: path, contents: ENV + "\u0000" })).text());
  for (const text of [...answers, ...d.logs]) assert.ok(!text.includes("RECOGNISABLE"), text);
  assert.ok(d.logs.some((l) => l === `wrote .env for app (${Buffer.byteLength(ENV)} bytes)`), d.logs.join("\n"));
  assert.deepEqual(readdirSync(path), [".env"], "a failed write leaves no temporary file");
});

test("The project routes need the machine secret", async () => {
  const d = await daemon();
  const path = projectFolder(d);
  for (const res of [
    await d.post("/projects", { repo: "octocat/Hello-World" }, "wrong"),
    await d.post("/projects/env", { projectPath: path, contents: ENV }, "wrong"),
    await d.get("/projects/clones/x", "wrong"),
  ]) {
    assert.equal(res.status, 401);
  }
  assert.equal(d.clones.length, 0);
  assert.equal(existsSync(join(path, ".env")), false);
});
