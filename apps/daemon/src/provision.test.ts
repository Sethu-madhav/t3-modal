import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createProvisioner, MAX_INSTALLER_BYTES, type ProvisionOptions } from "./provision.ts";
import { cleanUp, fakeInstallSite, installs, machineFiles, tracker } from "./testkit.ts";

after(cleanUp);

/** A provisioner on a machine's files in a temporary folder. */
function provisioner(overrides: (files: ReturnType<typeof machineFiles>) => Partial<ProvisionOptions> = () => ({})) {
  const files = machineFiles();
  const logs: string[] = [];
  /** For each T3 restart, how many calls the stand-in t3 had had by then. */
  const restarts: number[] = [];
  const p = createProvisioner({
    home: files.home,
    sourceDir: files.source,
    t3Bin: files.t3Bin,
    runningBundle: readFileSync(join(files.source, "daemon.mjs")),
    // Nothing listens there, so a run that downloads install.sh without a test's site fails.
    installUrl: "http://127.0.0.1:9/install.sh",
    restartT3: async () => {
      restarts.push(files.calls().length);
      return 4242;
    },
    log: (line) => logs.push(line),
    ...overrides(files),
  });
  return { ...files, logs, restarts, provision: p.provision, provisioned: p.provisioned };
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

test("upgrading from an existing provisioned record keeps the old revision and token until the new daemon runs", async () => {
  const files = machineFiles();
  writeFileSync(files.daemonPath, "// daemon v0\n");
  writeFileSync(files.configPath, JSON.stringify({ t3Token: "t3tok-keep", provisioned: { t3Version: "0.1.10", revision: "17" } }), { mode: 0o600 });
  const shared = {
    home: files.home,
    sourceDir: files.source,
    t3Bin: files.t3Bin,
    installUrl: "http://127.0.0.1:9/install.sh",
    restartT3: async () => 4242,
    log: () => {},
  };
  const oldDaemon = createProvisioner({ ...shared, runningBundle: Buffer.from("// daemon v0\n") });

  const first = await oldDaemon.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(first.restartDaemon, true);
  assert.deepEqual(oldDaemon.provisioned(), { t3Version: "0.1.10", revision: "17" });
  assert.equal(readJson(files.configPath).t3Token, "t3tok-keep");
  assert.deepEqual(files.calls().filter((c) => c[0] === "auth"), []);

  const newDaemon = createProvisioner({ ...shared, runningBundle: Buffer.from("// daemon v1\n") });

  const second = await newDaemon.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(second.restartDaemon, false);
  assert.deepEqual(newDaemon.provisioned(), { t3Version: "0.1.10", revision: "18" });
  assert.equal(readJson(files.configPath).t3Token, "t3tok-keep");
});

for (const text of ["{ not json", "[1]", "null", "7"]) {
  test(`a config.json holding ${text} fails the run without overwriting it or minting a token`, async () => {
    const m = provisioner();
    writeFileSync(m.configPath, text);

    await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }), /config\.json/);

    assert.equal(readFileSync(m.configPath, "utf8"), text);
    assert.deepEqual(m.calls().filter((c) => c[0] === "auth"), []);
  });
}

test("provisioning creates missing parent directories before writing files", async () => {
  const m = provisioner();
  rmSync(join(m.home, ".t3modal"), { recursive: true, force: true });

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(existsSync(m.configPath), true);
  assert.equal(existsSync(m.daemonPath), true);
  assert.equal(statSync(m.configPath).mode & 0o777, 0o600);
});

test("a failed atomic write removes its temporary file", async () => {
  const m = provisioner((files) => {
    // A stand-in t3 that puts a directory at config.json while minting, so renameSync fails after writeFileSync.
    const sabotageBin = join(files.cli, "t3-sabotage");
    writeFileSync(
      sabotageBin,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "--version") {
  process.stdout.write("0.1.10\\n");
} else {
  fs.mkdirSync(${JSON.stringify(files.configPath)});
  process.stdout.write("t3tok-0123456789abcdef0123456789abcdef\\n");
}
`,
      { mode: 0o755 },
    );
    return { t3Bin: sabotageBin };
  });

  await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }));

  const leftover = readdirSync(join(m.home, ".t3modal")).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftover, []);
});

for (const [label, content] of [["an empty", ""], ["a whitespace-only", "  \n"]] as const) {
  test(`${label} environment-id fails the run and records nothing`, async () => {
    const m = provisioner();
    writeFileSync(join(m.home, ".t3", "userdata", "environment-id"), content);

    await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }), /environment-id/);

    assert.equal(m.provisioned(), null);
  });

  test(`${label} revision file fails the run and records nothing`, async () => {
    const m = provisioner();
    writeFileSync(join(m.source, "revision"), content);

    await assert.rejects(m.provision({ t3Version: "0.1.10", mintUpstream: false }), /revision/);

    assert.equal(m.provisioned(), null);
  });
}

for (const [label, record] of [
  ["an empty t3Version", { t3Version: "", revision: "18" }],
  ["an empty revision", { t3Version: "0.1.10", revision: "" }],
] as const) {
  test(`provisioned() reports nothing for ${label}`, () => {
    const m = provisioner();
    writeFileSync(m.configPath, JSON.stringify({ provisioned: record }));

    assert.equal(m.provisioned(), null);
  });
}

test("an existing config.json with a wide mode is tightened to 0600 even when nothing else changes", async () => {
  const m = provisioner();
  await m.provision({ t3Version: "0.1.10", mintUpstream: false });
  chmodSync(m.configPath, 0o644);
  const inoBefore = statSync(m.configPath).ino;

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.equal(statSync(m.configPath).mode & 0o777, 0o600);
  assert.equal(statSync(m.configPath).ino, inoBefore);
});

test("provisioned record comparison ignores JSON key order and updates when either field changes", async () => {
  const m = provisioner();
  writeFileSync(m.configPath, JSON.stringify({ t3Token: "t3tok-keep", provisioned: { revision: "18", t3Version: "0.1.10" } }), { mode: 0o600 });
  const before = snapshot([m.configPath]);

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(snapshot([m.configPath]), before);

  writeFileSync(join(m.cli, "version"), "0.1.11\n");
  await m.provision({ t3Version: "0.1.11", mintUpstream: false });
  assert.deepEqual(m.provisioned(), { t3Version: "0.1.11", revision: "18" });
});

test("a pre-release T3 version stops before a trailing dot or empty identifier", async () => {
  const m = provisioner();
  writeFileSync(join(m.cli, "version"), "t3 v0.1.11-rc.1.\n");

  await m.provision({ t3Version: "0.1.11-rc.1", mintUpstream: false });

  assert.equal(m.provisioned()?.t3Version, "0.1.11-rc.1");
});

test("the daemon's read-only token never reaches the log or a failure error", async () => {
  const m = provisioner();
  writeFileSync(join(m.source, "revision"), "\n");

  let err: unknown;
  try {
    await m.provision({ t3Version: "0.1.10", mintUpstream: false });
  } catch (e) {
    err = e;
  }

  assert.ok(err instanceof Error);
  const token = String(readJson(m.configPath).t3Token);
  assert.match(token, /^t3tok-/);
  assert.ok(!err.message.includes(token));
  assert.ok(!m.logs.some((line) => line.includes(token)));
});

test("when T3's installed version is the one asked for, nothing is installed and T3 keeps running", async () => {
  const m = provisioner();

  await m.provision({ t3Version: "0.1.10", mintUpstream: false });

  assert.deepEqual(m.restarts, []);
  assert.equal(existsSync(join(m.cli, "installs")), false);
});

/** A provisioner whose install.sh comes from a stand-in site, with T3 0.1.10 installed. */
async function upgradable() {
  const site = await fakeInstallSite();
  return { site, m: provisioner(() => ({ installUrl: site.url })) };
}

test("a new T3 version is installed, then T3 restarts, before any token is minted, and the run records it", async () => {
  const { m } = await upgradable();

  await m.provision({ t3Version: "0.1.11", mintUpstream: false });

  assert.deepEqual(installs(m.cli), ["0.1.11"]);
  assert.equal(m.restarts.length, 1);
  const firstMint = m.calls().findIndex((c) => c[0] === "auth");
  assert.ok(m.restarts[0]! <= firstMint, `restarted after call ${m.restarts[0]}, first mint is call ${firstMint}`);
  assert.deepEqual(m.provisioned(), { t3Version: "0.1.11", revision: "18" });
});

test("a second run after an upgrade installs nothing more", async () => {
  const { m } = await upgradable();
  await m.provision({ t3Version: "0.1.11", mintUpstream: false });

  await m.provision({ t3Version: "0.1.11", mintUpstream: false });

  assert.deepEqual(installs(m.cli), ["0.1.11"]);
  assert.equal(m.restarts.length, 1);
});

test("install.sh gets only the home, PATH, locale and the version, and is removed after", async () => {
  const { m } = await upgradable();
  process.env.T3MODAL_MACHINE_SECRET = "secret-for-test";
  try {
    await m.provision({ t3Version: "0.1.11", mintUpstream: false });
  } finally {
    delete process.env.T3MODAL_MACHINE_SECRET;
  }

  // The shell adds PWD, SHLVL and _ itself, and macOS adds __CF_USER_TEXT_ENCODING.
  const shell = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
  const names = readFileSync(join(m.cli, "install-env"), "utf8").trim().split("\n").filter((n) => !shell.has(n) && !n.startsWith("__CF_"));
  assert.deepEqual(names, ["HOME", "LANG", "PATH", "T3CODE_VERSION"]);
  assert.deepEqual(readdirSync(join(m.home, ".t3modal")).filter((n) => n.includes("install")), []);
});

test("a failed install leaves T3 running on its old version, records nothing, and fails the run", async () => {
  const { m } = await upgradable();
  await m.provision({ t3Version: "0.1.10", mintUpstream: false });
  writeFileSync(join(m.cli, "fail-install"), "");

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /installing T3 0\.1\.11 failed/);

  assert.deepEqual(m.restarts, []);
  assert.deepEqual(m.provisioned(), { t3Version: "0.1.10", revision: "18" });
});

test("an install that leaves another version fails the run and doesn't restart T3", async () => {
  const { m } = await upgradable();
  writeFileSync(join(m.cli, "install-nothing"), "");

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /reports 0\.1\.10 after installing 0\.1\.11/);

  assert.deepEqual(m.restarts, []);
});

test("install.sh that can't be downloaded fails the run, and nothing runs", async () => {
  const { m, site } = await upgradable();
  site.status = 503;

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /downloading install\.sh failed: HTTP 503/);

  assert.deepEqual(installs(m.cli), []);
  assert.deepEqual(m.restarts, []);
});

test("an empty install.sh response fails the run without restarting T3", async () => {
  const site = await fakeInstallSite({ body: "" });
  const m = provisioner(() => ({ installUrl: site.url }));

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /empty script/);

  assert.deepEqual(installs(m.cli), []);
  assert.deepEqual(m.restarts, []);
});

test("a T3 restart that fails fails the run and records nothing, and retrying finishes the restart without reinstalling", async () => {
  const site = await fakeInstallSite();
  let failRestart = true;
  let restartCalls = 0;
  const m = provisioner(() => ({
    installUrl: site.url,
    restartT3: async () => {
      restartCalls++;
      if (failRestart) throw new Error("T3 did not stop within 15 s");
      return 4242;
    },
  }));

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /did not stop/);
  assert.equal(m.provisioned(), null);
  assert.equal(existsSync(join(m.home, ".t3modal", "t3-restart-pending")), true);

  failRestart = false;
  await m.provision({ t3Version: "0.1.11", mintUpstream: false });

  assert.deepEqual(installs(m.cli), ["0.1.11"]);
  assert.equal(restartCalls, 2);
  assert.equal(existsSync(join(m.home, ".t3modal", "t3-restart-pending")), false);
  assert.deepEqual(m.provisioned(), { t3Version: "0.1.11", revision: "18" });

  // A subsequent run does not restart T3 again once the pending marker is gone.
  await m.provision({ t3Version: "0.1.11", mintUpstream: false });
  assert.equal(restartCalls, 2);
});

test("an install.sh over 1 MiB is rejected while streaming without running sh or restarting T3", async () => {
  const site = await fakeInstallSite({ body: "#!/bin/sh\n" + "#".repeat(MAX_INSTALLER_BYTES) });
  const m = provisioner(() => ({ installUrl: site.url }));

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /over 1048576 bytes/);

  assert.deepEqual(installs(m.cli), []);
  assert.deepEqual(m.restarts, []);
});

test("an install.sh of exactly 1 MiB and one that prints over 1 MiB both succeed", async () => {
  const base = `#!/bin/sh
cli="$HOME/../cli"
printf '%s\\n' "$T3CODE_VERSION" >>"$cli/installs"
printf '%s\\n' "$T3CODE_VERSION" >"$cli/version"
dd if=/dev/zero bs=65536 count=24 2>/dev/null | tr '\\0' 'x'
`;
  const pad = "#".repeat(MAX_INSTALLER_BYTES - Buffer.byteLength(base));
  const site = await fakeInstallSite({ body: base + pad });
  const m = provisioner(() => ({ installUrl: site.url }));

  await m.provision({ t3Version: "0.1.11", mintUpstream: false });

  assert.deepEqual(installs(m.cli), ["0.1.11"]);
  assert.equal(m.restarts.length, 1);
});

test("an install.sh that hangs past installTimeoutMs is killed, cleaned up, and fails without restarting T3", async () => {
  const site = await fakeInstallSite({ body: "#!/bin/sh\nexec sleep 30\n" });
  const m = provisioner(() => ({ installUrl: site.url, installTimeoutMs: 150 }));

  await assert.rejects(m.provision({ t3Version: "0.1.11", mintUpstream: false }), /timed out/);

  assert.deepEqual(m.restarts, []);
  assert.deepEqual(readdirSync(join(m.home, ".t3modal")).filter((n) => n.includes("install")), []);
});
