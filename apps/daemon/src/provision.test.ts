import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createProvisioner, type ProvisionOptions } from "./provision.ts";
import { cleanUp, machineFiles, tracker } from "./testkit.ts";

after(cleanUp);

/** A provisioner on a machine's files in a temporary folder. */
function provisioner(overrides: (files: ReturnType<typeof machineFiles>) => Partial<ProvisionOptions> = () => ({})) {
  const files = machineFiles();
  const logs: string[] = [];
  const p = createProvisioner({
    home: files.home,
    sourceDir: files.source,
    t3Bin: files.t3Bin,
    runningBundle: readFileSync(join(files.source, "daemon.mjs")),
    log: (line) => logs.push(line),
    ...overrides(files),
  });
  return { ...files, logs, provision: p.provision, provisioned: p.provisioned };
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

test("a first run turns on linked environments and keeps T3's other settings", async () => {
  const m = provisioner();
  writeFileSync(m.settingsPath, JSON.stringify({ theme: "dark", linkedEnvironmentsEnabled: false }));

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(readJson(m.settingsPath), { theme: "dark", linkedEnvironmentsEnabled: true });
});

test("a machine with no settings file gets one that turns on linked environments", async () => {
  const m = provisioner();

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(readJson(m.settingsPath), { linkedEnvironmentsEnabled: true });
});

for (const text of ["{ not json", "[1]", "null", "7"]) {
  test(`a settings file holding ${text} fails the run and is left as it was`, async () => {
    const m = provisioner();
    writeFileSync(m.settingsPath, text);

    await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }), /settings\.json/);

    assert.equal(readFileSync(m.settingsPath, "utf8"), text);
  });
}

const ISSUE_READ_ONLY = ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "3650d", "--label", "t3modal-daemon", "--token-only"];

test("a first run mints a read-only token for 10 years and keeps it in config.json with mode 0600", async () => {
  const m = provisioner();

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(m.calls().filter((c) => c[0] === "auth"), [ISSUE_READ_ONLY]);
  assert.match(String(readJson(m.configPath).t3Token), /^t3tok-[0-9a-f]{32}$/);
  assert.equal(statSync(m.configPath).mode & 0o777, 0o600);
});

test("the read-only token joins what config.json already holds", async () => {
  const m = provisioner();
  writeFileSync(m.configPath, JSON.stringify({ other: 1 }));

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(Object.keys(readJson(m.configPath)).sort(), ["other", "provisioned", "t3Token"]);
});

test("after provisioning, the idle tracker's T3 check sends the minted token", async () => {
  const m = provisioner();
  const t = await tracker({ configPath: m.configPath }, { token: null });
  await t.idle.tick();
  assert.equal(t.idle.status().agentsUnknown, false);
  assert.equal(t.t3.seen.length, 0);

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });
  await t.idle.tick();

  assert.equal(t.t3.seen.at(-1)?.authorization, `Bearer ${String(readJson(m.configPath).t3Token)}`);
});

/** Each file's contents and inode. A rewrite through a rename changes the inode even when the text stays. */
const snapshot = (paths: string[]) => paths.map((p) => [readFileSync(p, "utf8"), statSync(p).ino]);

test("a second run mints nothing and rewrites no file", async () => {
  const m = provisioner();
  await m.provision({ t3Version: "0.1.10", mintUpstream: false });
  const before = snapshot([m.settingsPath, m.configPath, m.daemonPath]);
  const calls = m.calls().filter((c) => c[0] === "auth").length;

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(snapshot([m.settingsPath, m.configPath, m.daemonPath]), before);
  assert.equal(m.calls().filter((c) => c[0] === "auth").length, calls);
});

/** The text of every file under dir. */
function allFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"));
}

test("mintUpstream mints a new full-scope proxy token, returns it with the environment id, and keeps it nowhere", async () => {
  const m = provisioner();

  const first = (await m.provision({ t3Version: "0.1.10", mintUpstream: true })).answer;
  const second = (await m.provision({ t3Version: "0.1.10", mintUpstream: true })).answer;

  const upstream = ["auth", "session", "issue", "--ttl", "3650d", "--label", "t3modal-proxy", "--token-only"];
  assert.deepEqual(m.calls().filter((c) => c.includes("t3modal-proxy")), [upstream, upstream]);
  assert.equal(first.environmentId, "env-1");
  assert.match(String(first.upstreamToken), /^t3tok-/);
  assert.notEqual(second.upstreamToken, first.upstreamToken);
  for (const token of [first.upstreamToken, second.upstreamToken]) {
    assert.ok(!allFiles(m.dir).some((text) => text.includes(String(token))));
    assert.ok(!m.logs.some((line) => line.includes(String(token))));
  }
});

test("without mintUpstream, the answer carries the environment id and no token", async () => {
  const m = provisioner();

  const got = (await m.provision({ t3Version: "0.1.10", mintUpstream: false })).answer;

  assert.equal(got.environmentId, "env-1");
  assert.equal("upstreamToken" in got, false);
  assert.equal(m.calls().some((c) => c.includes("t3modal-proxy")), false);
});

test("a first run installs the image's daemon under the home and needs no daemon restart, since that daemon already runs", async () => {
  const m = provisioner();

  const got = await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(readFileSync(m.daemonPath, "utf8"), "// daemon v1\n");
  assert.equal(got.restartDaemon, false);
});

test("a daemon bundle that differs from the running one is installed, and the daemon must restart", async () => {
  const m = provisioner(() => ({ runningBundle: Buffer.from("// daemon v0\n") }));
  writeFileSync(m.daemonPath, "// daemon v0\n");

  const got = await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(readFileSync(m.daemonPath, "utf8"), "// daemon v1\n");
  assert.equal(got.restartDaemon, true);
});

test("a daemon bundle that matches the running one is neither rewritten nor restarted", async () => {
  const m = provisioner(() => ({ runningBundle: Buffer.from("// daemon v1\n") }));
  writeFileSync(m.daemonPath, "// daemon v1\n");
  const before = snapshot([m.daemonPath]);

  const got = await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(snapshot([m.daemonPath]), before);
  assert.equal(got.restartDaemon, false);
});

test("a run records the installed T3 version and the image's revision, which provisioned() reports", async () => {
  const m = provisioner();
  writeFileSync(join(m.cli, "version"), "t3 v0.1.10\n");
  assert.equal(m.provisioned(), null);

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(m.provisioned(), { t3Version: "0.1.10", revision: "18" });
  assert.deepEqual(readJson(m.configPath).provisioned, { t3Version: "0.1.10", revision: "18" });
});

test("a run that fails records nothing", async () => {
  const m = provisioner();
  writeFileSync(join(m.cli, "fail-issue"), "");

  await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }));

  assert.equal(m.provisioned(), null);
});

for (const [label, token] of [["an empty token", ""], ["a token that isn't a string", 5]] as const) {
  test(`config.json with ${label} gets a new read-only token`, async () => {
    const m = provisioner();
    writeFileSync(m.configPath, JSON.stringify({ t3Token: token }));

    await m.provision({ t3Version: "0.1.10", mintUpstream: false });

    assert.match(String(readJson(m.configPath).t3Token), /^t3tok-/);
  });
}

test("a t3 that prints no token fails the run and stores no token", async () => {
  const m = provisioner();
  writeFileSync(join(m.cli, "issue-output"), "\n");

  await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }), /printed no token/);

  assert.equal(existsSync(m.configPath), false);
});

test("a pre-release T3 version is recorded in full", async () => {
  const m = provisioner();
  writeFileSync(join(m.cli, "version"), "0.1.11-nightly.20261120\n");

  await m.provision({ t3Version: "0.1.11-nightly.20261120", mintUpstream: false });

  assert.equal(m.provisioned()?.t3Version, "0.1.11-nightly.20261120");
});

test("a t3 --version with no version in it fails the run", async () => {
  const m = provisioner();
  writeFileSync(join(m.cli, "version"), "unknown\n");

  await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }), /printed no version/);
  assert.equal(m.provisioned(), null);
});

test("provisioned() reports nothing for a record without both fields", async () => {
  const m = provisioner();
  writeFileSync(m.configPath, JSON.stringify({ provisioned: { t3Version: "0.1.10" } }));

  assert.equal(m.provisioned(), null);
});

test("config.json gets mode 0600 even when a stale temporary file with a wider mode is in the way", async () => {
  const m = provisioner();
  // A token already there leaves one write to config.json, the record of the run.
  writeFileSync(m.configPath, JSON.stringify({ t3Token: "t3tok-old" }), { mode: 0o600 });
  writeFileSync(`${m.configPath}.${process.pid}.tmp`, "old", { mode: 0o644 });

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(statSync(m.configPath).mode & 0o777, 0o600);
});

test("T3's program gets only the home, PATH and locale, never the daemon's machine secret", async () => {
  const m = provisioner();
  process.env.T3MODAL_MACHINE_SECRET = "secret-for-test";
  try {
    await m.provision({ t3Version: "0.1.10", mintUpstream: false });
  } finally {
    delete process.env.T3MODAL_MACHINE_SECRET;
  }

  // macOS adds __CF_USER_TEXT_ENCODING to every process it starts.
  const names = (JSON.parse(readFileSync(join(m.cli, "env.json"), "utf8")) as string[]).filter((n) => !n.startsWith("__CF_"));
  assert.deepEqual(names, ["HOME", "LANG", "PATH"]);
});

test("a run that installs a new daemon records nothing, so the laptop runs it again under the new daemon", async () => {
  const m = provisioner(() => ({ runningBundle: Buffer.from("// daemon v0\n") }));
  writeFileSync(m.daemonPath, "// daemon v0\n");

  const got = await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(got.restartDaemon, true);
  assert.equal(m.provisioned(), null);
});

test("a bundle that changed on disk after the daemon started is new, even where the daemon runs from that file", async () => {
  const m = provisioner();
  writeFileSync(join(m.source, "daemon.mjs"), "// daemon v2\n");

  const got = await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(got.restartDaemon, true);
  assert.equal(readFileSync(m.daemonPath, "utf8"), "// daemon v2\n");
});
