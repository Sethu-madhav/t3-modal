# t3modal: implementation plan

t3modal runs cloud machines for T3 Code on [Modal](https://modal.com) Sandboxes. A machine sleeps when no one uses it and wakes when someone does, so it costs money only while it works. The idea comes from [t3boat](https://github.com/paukraft/t3boat), which does the same on [Boat](https://boat.dev). t3modal is our own code. t3boat is a reference only.

How to read this document:
- [GLOSSARY.md](GLOSSARY.md) defines the words used here. "Agent" always means a coding agent such as Claude Code. t3modal's own process on each machine is the "daemon".
- Architecture decisions are recorded in [docs/adr/](docs/adr/).
- Sections 1 to 3 cover scope, t3boat and how Modal differs from Boat.
- Sections 4 to 14 are the design.
- Section 15 is the security model.
- Section 16 orders the work into phases.
- Section 18 lists what Phase 0 answered and what is still open.

Revised 2026-11-18 after a design review. The main changes from the earlier draft:
- We build our own code instead of forking t3boat (ADR 0001).
- The laptop side is a TypeScript service, and the controller stays Python (ADR 0002).
- The sign-in relay is gone.
- There is a monthly budget.
- The tray, T3 Connect and the early wake move to later.

Revised again on 2026-11-18 after Phase 0. The measurements are in [docs/phase-0-findings.md](docs/phase-0-findings.md), and what docs and source code say is in [docs/phase-0-research.md](docs/phase-0-research.md). The main changes:
- Every machine runs on `runtime="vm"`, so Docker works.
- Connect-token URLs replace public tunnels.
- Sizing mode B, with small requests and limits by size.
- Memory sleeps ship on.
- Costs come from Modal's per-tag stats.
- v1 supports one provider, Claude Code. Antigravity moves to later.

Revised on 2026-11-19 after experiment 8 and the grilling round. The main changes:
- Every machine runs on the VM runtime with no fallback (ADR 0004), and `dockerd` starts at boot.
- Connect tokens are tested on the VM runtime with two ports (ADR 0003). The controller keeps them and refreshes them after a 401.
- The proxy tells an ended sandbox, an expired token and a network error apart, and it sends no keepalive pings.
- The budget counts gross sandbox cost, with a 7-day average for hours the stats don't cover yet.
- The git identity comes from the GitHub Secret at every boot.

---

## 1. Goals and scope

t3modal is a personal tool first. It runs in the user's own Modal workspace with the user's own Modal login. It has no backend of its own.

**v1 goals**
- Create, resize and delete machines from the `t3modal` command or the MCP server.
- T3 Code pairs with a stable `http://localhost:<port>` address per machine.
- A message to a sleeping machine wakes it.
- A machine finishes its work and then sleeps, even with the laptop closed.
- Scheduled work in T3 wakes a sleeping machine even when the laptop is off.
- Add projects and their `.env` files.
- GitHub access for machines.
- Sign machines in to Claude Code.
- Docker inside machines.
- Show costs and enforce a monthly budget.
- macOS notifications for rollovers, failures and budget warnings.

**Later, not in v1**
- A Tauri tray app on the same local API (§8.2).
- T3 Connect, for reaching machines from a phone.
- The early wake: waking a machine when one of its chats is open and focused in T3 Code.
- Codex and OpenCode. T3 already has its own ChatGPT sign-in, which may work on machines as it is.
- Antigravity. T3's Google sign-in failed on a machine with no screen in Phase 0. A Gemini API key was not tested (§11.2).
- Windows and Linux laptops.
- A marketing website.

**Non-goals**
- GPU machines. Modal supports GPU sandboxes only on its default runtime, and every machine runs on the VM runtime (ADR 0004).
- Supporting several cloud providers at runtime.

---

## 2. What we take from t3boat

t3boat is MIT-licensed. We read its code and docs and write our own (ADR 0001). The README credits it. Any piece we copy keeps its notice.

What t3boat teaches us:

| t3boat part | What we learn from it | What we do differently |
|---|---|---|
| `apps/desktop/docs/t3-protocol.md` | How T3 Code talks to a T3 server over WebSocket: pairing, auth, the calls it makes, `directEndpoints` | We reuse T3's own TypeScript types instead of rewriting them (§10) |
| `proxy/*`, about 3,000 lines of Rust | A localhost proxy per machine can serve T3 Code while the machine sleeps | v1 captures only the reads T3 Code makes at startup (§10) |
| `machine/watchdog.mjs` | Idle detection: running agents, actions by a person in T3's SQLite, CPU load, keep-awake, `nextDueAt`, drain with a manifest and acknowledgement | The daemon keeps this logic but sleeps through the controller (§7.3) |
| `machine/signin.rs` | Agent sign-in by running the login on the machine | Modal has no port forwarding. We use `claude setup-token` and code paste (§11) |
| `machine/provision.rs`, `provision.sh` | Pinning T3's version to the laptop's T3 Code, minting T3 tokens, `linkedEnvironmentsEnabled` | No systemd on Modal (§7.2). The daemon provisions in TypeScript, with no shell script (§7.4) |
| `machine/mod.rs` | Power states, wake and sleep races, resize policy | Boat's stop and resume, disk expiry and keep-alive wakes don't apply |

---

## 3. Boat compared with Modal

### 3.1 Concept mapping

| Boat | Modal | Consequence for t3modal |
|---|---|---|
| A sandbox with a persistent disk | A gVisor container by default, or a VM with `runtime="vm"`. Either loses its disk when it ends | Every machine runs on `runtime="vm"` (§7.1). Snapshots are the only persistence (§4.1) |
| `boat stop` and `boat resume` keep the same sandbox | Only `terminate()` | A sleep saves a snapshot and ends the sandbox. A wake starts a new sandbox. The sandbox id changes at every wake |
| `boat snapshot self` as a backup | `sb.snapshot_filesystem(ttl=None)` returns an image kept forever. The default TTL is 30 days | Snapshots never expire, so no keep-alive wakes |
| Disk deleted after 14 days stopped | None | No restore path |
| `boat host <port> --public`, one URL per sandbox | Public tunnels with `encrypted_ports`, or `sb.create_connect_token(port=...)`, which returns a URL that Modal guards with a token | Connect-token URLs, new at every wake (§10.2) |
| `boat exec`, `boat scp` | `sb.exec`, `sb.filesystem.*`, in the SDKs only | The daemon exposes a fixed list of operations over HTTPS (§7.3) |
| `boat forward` | None | Sign-in without port forwarding (§11) |
| No lifetime limit | At most 24 hours | Rollover before the limit (§9.6) |
| systemd services | No systemd | A startup script supervises T3, the daemon and `dockerd` (§7.2) |
| Docker | Works only on `runtime="vm"` | Supported, because every machine uses the VM runtime |
| Sizes small, default, large | Any `cpu` and `memory` at create | t3modal defines sizes (§13) |
| `boat usage` in dollars | `app.sandboxes.stats(group_by_tags=...)`, cost per tag over at most 7 days | Costs from per-tag stats, summed per machine every hour (§6.4) |
| Boat signs sandboxes in to GitHub | Nothing | §12 |
| `boat onboard` | `modal token new` writes `~/.modal.toml` | `t3modal setup` (§14) |
| Scheduled wakes only while the laptop app runs | Scheduled functions | The controller wakes machines on schedule (§6.4) |

### 3.2 Drawbacks of Modal, and how the plan handles each

The Boat side comes only from t3boat's code and docs, not from Boat's own documentation.

| # | Drawback | Modal feature that helps | What t3modal builds | What remains |
|---|---|---|---|---|
| 1 | An awake machine costs about 13 times Boat's hourly price when it uses its full size limit | Billing is the larger of requested and used resources | Small requests, standby, fast sleep, a budget (§4.4, §13) | Modal sets the rates |
| 2 | No pause and resume | Disk snapshots, memory snapshots in alpha | Layered sleep (§4.4) | A slower fresh boot about once a week |
| 3 | Sandboxes end after 24 hours | Snapshots make restarts possible | Rollover (§9.6) | An occasional interrupted long turn |
| 4 | The snapshot is the only copy, so a crash loses work since the last sleep | Snapshots without ending the sandbox | Checkpoints while busy (§9.7) | A shorter loss window, not zero |
| 5 | No systemd. Docker and `sudo` fail on the default runtime | `runtime="vm"`, where both work | Startup script (§7.2), VM runtime for every machine | Solved |
| 6 | A sandbox can't snapshot or end itself | Deployed functions and web endpoints | The controller (§6) | Solved |
| 7 | No GitHub login | Modal Secrets | §12 | Solved |
| 8 | No port forwarding for sign-in | Modal Secrets | §11 | Solved |
| 9 | New URLs at every wake | Connect tokens guard each URL | The proxy hides them (§10) | Solved |
| 10 | No per-sandbox cost report on Starter | `app.sandboxes.stats()` per tag | The controller sums it per machine every hour (§6.4) | Ignores credits. Stats lag a few minutes |
| 11 | More setup | None | `t3modal setup` (§14) | One more component to maintain |

t3modal fixes 6 of these fully (5 to 10), reduces 4 (1, 2, 4, 11) and works around 1 (3). Three limits belong to Modal's platform: the rates, the lack of a true pause and the 24-hour limit.

### 3.3 Benefits of Modal

1. Machines sleep, and wake for scheduled work, with the laptop closed.
2. Snapshots kept with `ttl=None` never expire.
3. Any CPU and memory size. GPUs need the default runtime, so t3modal doesn't use them (ADR 0004).
4. No daily limit on starts.
5. A Python SDK out of beta.
6. $30 of credits a month on the Starter plan. Starter also limits a workspace to 5 deployed crons and 1 day of logs.
7. Images with T3 and the agents already installed, so creating a machine skips the install.
8. Modal allows one running sandbox per name, so two wakes can't start two copies of a machine.
9. Modal Secrets attach credentials at each wake, so one sign-in can cover every machine.
10. Memory snapshots make a pause-and-resume style wake possible. Phase 0 measured 0.9 to 1.7 s from restore to T3 answering.

---

## 4. Main design decisions

### 4.1 Persistence through snapshots of the whole disk

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| `snapshot_filesystem()` of the whole disk at every sleep. The next wake starts from that image | Keeps everything: system packages, toolchains, agent logins, git worktrees, Docker images, T3's SQLite database | One image per sleep. Snapshot time grows with the number of changed files. After a fresh boot, Modal loads file contents lazily, at about 44 MB/s on first read | **Chosen**. A 50-image chain showed no slowdown in Phase 0 |
| `snapshot_directory("/home/t3")` on a fresh base image | Clean upgrades. Smaller snapshots | Anything installed outside `/home` is lost at every sleep | Rejected. Phase 0 found no slowdown in a 50-image chain |
| A Modal Volume at `/home/t3` | No snapshot step | A network filesystem. Slow for `node_modules` and git, risky for SQLite | Rejected for machines. Used for controller state |
| Memory snapshots | Processes keep running. Wake takes 0.9 to 1.7 s | Alpha. Expire after 7 days. Modal recommends `runtime="vm"` | Memory sleeps on top of disk snapshots (§4.4). Never the only copy |

Every snapshot call passes an explicit `timeout` of 600 seconds. The default of 55 seconds is too short. Phase 0 measured 15 s for 20 GB of new data and 199 s for 200,000 new files of 4 KB, so file count sets the time. A sleep after a large `npm install` can take minutes.

A disk snapshot must hold a consistent T3 database:
- **Disk sleep.** Stop T3, run `PRAGMA wal_checkpoint(TRUNCATE)` on its database, run `sync`, then snapshot.
- **Memory sleep and checkpoints.** Keep T3 running. Copy the database with SQLite's online backup, which stays consistent while T3 writes. A fresh boot from that image restores the copy before T3 starts (§4.4).

The controller keeps each machine's two newest images and deletes older ones with `modal.experimental.image_delete`. If a wake fails from the newest image, it tries the older one and the laptop shows a notification. It never falls back to the base image (§6.6).

### 4.2 A controller in the user's Modal workspace

Nothing inside a sandbox can snapshot or end that sandbox, and machines must sleep and wake with the laptop closed. So a small Python app, `t3modal-controller`, runs in the user's workspace. Only Modal's Python SDK can deploy an app with web endpoints and a schedule (ADR 0002).

The controller has three parts:
- An HTTPS API that the laptop service and each daemon call.
- A function that runs every minute for scheduled wakes, rollovers, budget checks and cleanup.
- State in a Modal Volume named `t3modal-state`, one JSON file per machine. It doesn't use `modal.Dict`, because Dict entries expire after 7 days unused.

The controller creates every sandbox inside its own deployed app. That allows named sandboxes, `m-<machineId>`, and Modal allows one running sandbox per name.

### 4.3 Our own code, in TypeScript

| Component | Where it runs | Language | Notes |
|---|---|---|---|
| Laptop service | The user's Mac, started at login by launchd | TypeScript on Bun, compiled to one `t3modal` binary | Proxy, local API, CLI, MCP server, notifications (§8) |
| Daemon | Each machine | TypeScript bundled into one JavaScript file, run by Node 22 | Node is already on the machine for T3 (§7.3) |
| Controller | The user's Modal workspace | Python | §6 |
| Shared types | Laptop service and daemon | TypeScript | Our own API types, plus T3's types from its `contracts` package (§10) |

The laptop service talks to Modal only through the controller. It needs Modal's Python CLI only during setup, to sign in and deploy (§14).

The service's machine code depends on a `Cloud` interface in `apps/service/src/cloud`. Its methods are `version`, `create`, `wake`, `checkpoint`, `endpoints`, `resize`, `terminate`, `delete`, `status`, `list`, `op`, `waitOp`, `usage`, `budget`, `setBudget`, `putCredential` and `setSettings`. It has no `sleep`, because the laptop sleeps a machine through its daemon (§9.3). The real version, `ControllerCloud`, calls the controller. Tests use a fake one.

### 4.4 Getting close to pause and resume

Boat's pause keeps the disk and the running processes, and it wakes fast. Disk snapshots alone keep only the disk. t3modal combines three mechanisms. Phase 0 confirmed the Modal behaviour that mechanisms 1 and 2 depend on. Mechanism 3 is our own code.

Memory sleeps matter more than first planned. A fresh boot reads file contents at about 44 MB/s the first time, so a large repo's first build after a disk sleep is slow. Disk sleeps should stay rare.

| State | When | What happens | Wake |
|---|---|---|---|
| Awake | In use | Normal | Not needed |
| Standby, mechanism 2 | Idle for 5 minutes | The sandbox stays up. Billing drops close to its small request | Instant |
| Memory sleep, mechanism 1 | In standby for 1 hour. The memory chain is under 6 days old and no resize is pending | Disk snapshot first, then a memory snapshot, which ends the sandbox | Memory restore. Processes continue |
| Disk sleep | The chain is 6 days old or more, a resize is pending, a memory snapshot failed, or memory sleeps are off | Quiesce, disk snapshot, end the sandbox | Fresh boot. Recorded commands rerun, mechanism 3 |

#### Mechanism 1: memory sleep

The API is in alpha, so the names may change. These are the calls in Modal SDK 1.6.4, the pinned version:
- Create every sandbox with `runtime="vm"` and `_experimental_enable_snapshot=True`.
- Sleep with `sb._experimental_snapshot()`, which saves the sandbox and ends it. It takes no timeout. Modal waits up to 55 s for it and raises after that. Phase 0 measured 3.4 s.
- Wake with `modal.Sandbox._experimental_from_snapshot(modal.SandboxSnapshot.from_id(id), name=...)`.
- SDK 1.6.4 has no call to delete a memory snapshot. A fresh boot and a delete only drop the stored id, and the snapshot expires 7 days after its chain began.

Limits from Modal's docs:
- **A snapshot expires 7 days after creation.** A snapshot taken from a restored sandbox keeps the original expiry, so a whole chain expires 7 days after its first snapshot. The controller stores `memoryChainStartedAt`, the time of the first memory snapshot since the last fresh boot. A memory restore keeps it, and a fresh boot clears it. Once a chain is 6 days old, the next sleep is a disk sleep and the next wake is a fresh boot.
- **Open TCP connections close.** The proxy reconnects to the new connect URL. A sleep happens only when no agent is working, so no call to a model's API is cut off.
- **A restore uses the same machine type.** A pending resize forces a disk sleep, and a wake with a resize pending is a fresh boot.
- **No `exec` may run at snapshot time.** t3modal doesn't use `exec`.

What Phase 0 measured on a VM sandbox:
- T3 and other processes kept their PIDs, and the boot ID stayed the same. The VM's clock paused while it slept.
- T3 answered 0.9 to 1.7 s after a restore, in two runs, with the same environment id.
- A restore gets a new full timeout, counted from the restore.
- `snapshot_filesystem` works on a running VM sandbox, in 3.8 s for a small disk.

Memory sleep order:
1. The daemon drains, as t3boat's watchdog does. It publishes the manifest. The laptop service refreshes the capture and acknowledges. If the laptop is offline, the daemon continues without the acknowledgement, and the old capture is marked stale (§10.4).
2. The daemon copies T3's database with `node:sqlite`'s `backup()` through a temp file to `~/.t3modal/statev2.backup.sqlite`, writes `~/.t3modal/db-backup.marker` naming `statev2.backup.sqlite`, and runs `sync`. T3 stays running. The daemon clears the marker and backup copy on `POST /restored`, on memory-sleep cancellation or recovery, before starting a new backup, and during disk-sleep quiescing.
3. The daemon asks for `POST /sleep {mode: "memory"}`. The controller runs `snapshot_filesystem(ttl=None)` while the sandbox still runs.
4. The controller writes the new image id to the machine's state and commits the Volume. The machine stays `stopping`, so no wake adopts the sandbox and Cleanup doesn't end it. In the same write, the controller turns the sleep into a disk sleep if the chain is 6 days old or a resize is pending, and ends the sandbox as a disk sleep does.
5. The controller runs `_experimental_snapshot()`, which ends the sandbox, then marks the machine `stopped` and stores `memorySnapshotId`.

The sleep operation's result has `mode`, `"memory"` or `"disk"`, so the daemon and the laptop see which sleep happened.

If step 5 fails, the controller marks the machine `stopped` and ends the sandbox anyway, because step 3 already saved the disk. The operation ends done with `mode: "disk"`, and the next wake is a fresh boot. If the state write after step 5 fails, the sandbox has already ended. The operation fails with `memorySnapshotId` in its result, and the machine keeps its `stopping` mark until it expires (§6.6).

The memory snapshot calls are alpha. The controller pins the Modal SDK version, and only a t3modal release upgrades it. Any error from a memory snapshot or restore falls back to a disk sleep or a fresh boot. Each fallback adds 1 to the machine's `memoryFallbacks`, and a memory snapshot or restore that succeeds sets it to 0. `GET /machines/{id}` reports it, and the laptop shows a notification when it reaches 3.

Wake order:
1. If `memorySnapshotId` exists, its chain is under 6 days old, no resize is pending, and no credential or credential mode changed since the machine's last fresh boot, do a memory restore. A restore keeps the process environment from that boot and attaches no Secrets, so a credential changed after it would never reach the machine. Each fresh boot stores `bootCredentials`, the time each credential Secret was set, and a restore needs the same Secrets with the same times. Credential mode comes with per-machine sign-in (§11.3).
2. The restore passes the machine's name, makes connect tokens, and calls the daemon's `POST /restored` with the new sandbox id and start time. It retries for up to 30 s until the daemon answers 200, which also shows the daemon runs.
3. If the restore raises, or the daemon doesn't answer within 30 s, the controller ends the restored sandbox, clears `memorySnapshotId` and adds 1 to `memoryFallbacks`. The failed restore is never tried again, even if the fresh boot fails too. If ending the restored sandbox fails, the wake fails rather than falling through to a fresh boot that could adopt the broken sandbox.
4. Otherwise, or after a failed restore, do a fresh boot from `images[0]`, falling back to `images[1]` as usual (§6.6). A failed restore never moves an image to `failedImages`. If the image carries the backup marker, `init.sh` replaces `statev2.sqlite` with the backup before T3 starts.

After a memory restore, the daemon sees its clock jump. t3boat's watchdog treats a tick more than 30 seconds late as a resume and ends any keep-awake. The daemon does the same.

The daemon still holds the old sandbox's `MODAL_SANDBOX_ID` and start time after a restore. Right after the restore, the controller sends the daemon its new sandbox id and start time, because a due wake runs while the laptop may be closed. The daemon writes them atomically with the kernel's `boot_id` to `~/.t3modal/restored.json`, so a daemon restart on that restored sandbox keeps them and a fresh boot ignores them. Without the new id, every heartbeat and sleep request gets 409. Without the new start time, the rollover at 23 hours 40 minutes and any indefinite keep-awake count from the first boot. Phase 0 showed that a restore gets a new 24-hour timeout.

Phase 0 showed the wall clock jumps across a memory sleep, while the monotonic clock, such as `/proc/uptime` or `performance.now()`, pauses. The daemon detects a resume from the wall-clock jump and measures idle time with the monotonic clock, so a sleep never counts as active time. Its lockout stays on the wall clock, so a lockout that began before a sleep has run out by the wake, and the controller's call with the new sandbox id gets through.

Phase 0 didn't check whether a restored sandbox keeps its tags and name. Cost stats and cleanup find sandboxes by tag (§6.4), so the memory wake's integration test checks both. `_experimental_from_snapshot` takes a name but no tags, so the wake passes the name and calls `set_tags` if Modal drops the tags.

#### Mechanism 2: standby

Standby is cheap only if a sandbox requests little CPU and memory and can use more while an agent works. Each size then requests 0.25 cores and 1 GiB, with limits of 2, 4 or 8 cores and 4, 8 or 16 GiB.

Phase 0 confirmed this. A sandbox created with `cpu=(0.25, 4)` and `memory=(1024, 8192)` used 4.00 cores and allocated 6 GiB on the VM runtime. Modal billed the larger of request and use, sampled over time, and idle time billed at the 0.25-core request.

Cost of standby, if an idle T3 uses about 0.5 GiB:
- CPU at the 0.25-core request: about $0.035 an hour.
- Memory at the 1 GiB request: about $0.024 an hour.
- Total: about $0.06 an hour, so about $0.06 per sleep.

The standby period is a setting, 1 hour by default. Setting it to 0 turns standby off.

#### Mechanism 3: rerun recorded commands after a fresh boot

Before each sleep, the daemon records the commands running in T3's terminals. After a fresh boot, it opens the same T3 terminals and runs the commands again, so they show in T3 Code. Memory restores skip this, because the processes still run. The code is in `apps/daemon/src/terminals.ts`.

What a sleep records:
- The daemon lists T3's terminals with `subscribeTerminalMetadata`. Each one names its shell's PID.
- Field 8 of the shell's `/proc/<pid>/stat` is the terminal's foreground process group. When that is the shell's own group, field 5, the shell sits at its prompt, and the terminal is skipped. A terminal whose status isn't `running`, a background job and a stopped job are skipped too.
- Otherwise the group's leader is the command a person started. The daemon reads its argv from `/proc/<pid>/cmdline` and its working directory from `/proc/<pid>/cwd`.
- A program may write a title over its argv. Node's `process.title` does, so `npm run dev` leaves the cmdline `npm run dev` followed by NULs. The daemon takes a cmdline as a title when the split on NUL ends in empty strings, or when it has one argument holding a space. T3 0.1.10 doesn't keep the command a person typed. A terminal's `label` is the basename of the program's name, at most 128 characters, and its `history` is raw terminal output. So the daemon reads the title itself. It keeps a title only when the first word is `npm`, `pnpm`, `yarn`, `bun` or `npx` and the whole title matches `^[A-Za-z0-9 ._:/@=+-]+$`, and then splits it on spaces. It skips any other title and logs only the program's `/proc/<pid>/comm`, never the title.
- A command is skipped when its cmdline or folder isn't valid UTF-8, or when an argument or the folder holds a C0 or C1 control character or DEL, a newline included. The terminal's line editor would act on those instead of typing them. The log line says only that the terminal was skipped.
- A command must have run for at least 60 s, or it isn't recorded. Its start time is field 22 of its stat, in ticks of 1/100 s since boot, which the daemon compares with `/proc/uptime`. So dev servers and watchers rerun, and a one-off such as a migration or a `git push` that happened to be running doesn't.
- The daemon writes `~/.t3modal/terminals.json` with mode 0600, through a temp file and a rename. It holds `{bootId, recordedAt, terminals: [{threadId, terminalId, cwd, argv}]}`. The file is on the disk, so it goes into every snapshot and outlives a daemon restart.

What the rerun can't keep:
- Variables set before the command, as in `FOO=x npm run dev`, aren't in `cmdline`, so they are lost. No secret from them reaches the record.
- Only the first command of a pipeline is kept.
- A script started through its shebang is kept as the kernel recorded it, such as `node /home/t3/bin/serve.js`. It reruns the same way. A package manager that wrote its title is kept as its title, as above.
- The rerun quotes for a POSIX shell, such as bash, the `t3` user's login shell. fish reads `\\` and `\'` inside single quotes as escapes. So when the terminal's shell, read from its `/proc/<pid>/comm`, is `fish`, a command with a backslash in an argument or its folder is skipped.

When it records:
- Before every sleep, memory sleeps included. The controller can turn a memory sleep into a disk sleep, and a failed restore falls back to a fresh boot from the sleep's disk image.
- The recording starts with the drain, so it runs while the drain waits for the laptop. Quiescing waits for it at most 10 s after it started. One that runs over is aborted, its record removed, and the sleep goes on. A failed recording logs one line and never blocks the sleep. With the 10 s limit, a forced rollover still ends well before the controller takes over at 23 hours 50 minutes (§9.6).
- A drain that is cancelled or fails, and `POST /restored`, remove the record this boot wrote. A record from an earlier boot that hasn't run yet stays.
- While the record holds an earlier boot's commands that haven't run again, a sleep records nothing and keeps that record. A rerun still waiting for T3 stops, so the next fresh boot reruns those commands. A new record would lose them. The record is removed only once a rerun has begun, and only while it still holds the boot that rerun read.
- Checkpoints don't record.

When it reruns:
- When the daemon starts, if `terminals.json` names another kernel boot. A memory restore keeps the boot id, and a new machine has no record, so neither reruns anything.
- A record whose `recordedAt` is more than 7 days old is removed without running, and the daemon logs that it was skipped. A record with no `recordedAt` counts as old.
- The daemon waits for T3, trying every 2 s for up to 10 minutes, since provisioning may upgrade T3 on that boot. A call that gets T3's terminal list shows T3 is up. Then the daemon removes the record, and only then opens the first terminal. So a daemon restart never reruns a command twice, and a restart during the wait waits again. When T3 doesn't answer within 10 minutes, the record stays for the next daemon start.
- For each command, it calls `terminal.open` with the recorded `threadId` and `terminalId` and the command's working directory, so the terminal shows in the same thread in T3 Code. Then `terminal.write` types `cd -- <folder> && <argv>`, each word quoted for the shell, followed by a carriage return. An open terminal keeps the folder its shell is in, so the `cd` comes first.
- A terminal that T3 already shows running a command is skipped, as when the person opened it first. A recorded command with a control character or text that isn't valid UTF-16 is skipped too. An open or write that fails logs one line with only T3's error tag, such as `TerminalCwdNotFoundError`, and the next terminal goes on.

Token scopes, checked against T3 0.1.10: `subscribeTerminalMetadata` needs `terminal:read`, and `terminal.open` and `terminal.write` need `terminal:operate`. Recording mints a token with `terminal:read` only, and the rerun one with both. Each call mints its token labelled `t3modal-terminals` with a 15-minute lifetime and revokes it when it ends, as the project calls do (§7.3). A rerun first revokes any `t3modal-terminals` token a crashed daemon left. T3 accepts a terminal for a thread id it doesn't know, and after T3 restarts it lists no terminals until something opens them.

No log line holds a command line, a title or a folder, since an argument such as `--password x` may be a secret. A rerun logs the terminal id, the program's name and the argument count, such as `reran a command in terminal term-1: node, 3 args`.

The behaviour is a per-machine setting, on by default. `t3modal settings <name> --rerun-commands off` calls `PUT /machines/{id}/settings`, which saves `rerunCommands` in the machine's state file (§6.2, §6.3). The controller gives it to each fresh boot as `T3MODAL_RERUN_COMMANDS`, `1` or `0`, and `init.sh` passes it to the daemon. Every sleep records, whatever the setting. The setting only decides whether a fresh boot reruns the record, so a change either way applies from the machine's next fresh boot, whether the machine runs or sleeps when it changes. A boot already under way keeps the setting it started with, and `t3modal settings` says so when it changes a starting machine. `rerunCommands` in `~/.t3modal/config.json`, true or false, overrides the variable on that machine. When the setting is off, a fresh boot removes the record without running it and logs one line.

#### Rejected

- **A checkpoint tool such as CRIU inside the sandbox.** Memory snapshots already do this job. On the VM runtime CRIU might work, but nobody tested it.
- **One sandbox kept up forever at a small size.** Modal can't resize a running sandbox, and the 24-hour limit still applies.

---

## 5. Architecture

`~/.t3modal/venv` isn't built yet (#25). The README lists what works today.

```
                  User's Mac                                        User's Modal workspace
┌─────────────────────────────────────────────┐        ┌──────────────────────────────────────────────────┐
│ T3 Code ──ws──> t3modal service (launchd)   │  https │ t3modal-controller, a deployed Python app        │
│                  ├ proxy: one localhost     │───────>│  HTTPS API: machines, credentials, budget, ops   │
│                  │ port per machine, capture│        │  Every minute: due wakes, rollovers, cleanup     │
│                  ├ local API ← t3modal CLI  │        │  Volume t3modal-state: machines/<id>.json        │
│                  ├ MCP server               │        │  Secrets: t3modal-admin, -hmac, -github, -claude │
│                  └ notifications, Keychain  │        └──────────────┬───────────────────────────────────┘
│ ~/.t3modal/venv: modal CLI, setup only      │                       │ creates, snapshots, ends
└──────────────────┼──────────────────────────┘                       ▼
                   │ https/wss through connect-token URLs, new at each wake
                   ▼
         ┌──────────────────────────────────────────────────────────────────┐
         │ Sandbox m-<machineId>, runtime vm, latest snapshot, 24 h timeout │
         │  tini → /opt/t3modal/init.sh                                     │
         │   ├─ t3 serve as user t3 on :3773          ← connect URL A       │
         │   ├─ daemon on :3774 (Node 22)             ← connect URL B       │
         │   └─ dockerd as root                                             │
         └──────────────────────────────────────────────────────────────────┘
```

---

## 6. The controller: `modal/controller/app.py`

### 6.1 Deployment

- `t3modal setup` isn't built yet (#25). Until then, the README's install steps run `modal deploy app.py` by hand. `t3modal setup` runs `modal deploy modal/controller/app.py --name t3modal-controller` from the managed Python environment. It runs it again whenever the bundled `CONTROLLER_REVISION` differs from `GET /version`. The revision goes up by 1 with every change to what the deploy carries. That includes the daemon bundle, `init.sh` and the machine image's build, because the image copies `modal/sandbox` in at deploy.
- The controller source ships inside the `t3modal` binary. Deploying never downloads controller code.
- Setup creates these resources, only if absent:
  - The Secret `t3modal-admin`, holding `ADMIN_TOKEN`, 32 random bytes. The laptop keeps a copy in the Keychain.
  - The Secret `t3modal-hmac`, holding the key the controller derives machine secrets from (§6.7).
  - The Volume `t3modal-state`, version 2.
  - The Dicts `t3modal-ops`, for long operations, `t3modal-nonces`, for signed requests (§6.7), and `t3modal-leases`, for state writes (§6.2). The controller creates them on first use.
- The HTTPS API is one FastAPI app served with `@modal.asgi_app()`, with `scaledown_window` around 300 seconds and `@modal.concurrent(max_inputs=20)`. `min_containers=0` keeps the idle cost at zero. The first request after a deploy, which meets a cold container with FastAPI and the Modal client loaded, took 2.6 s to 6.7 s in 4 of 5 runs in #7 and #8, and 17.9 s in the fifth. A warm request took 0.2 to 0.3 s (§18).
- The timer is one of the 5 deployed crons Starter allows.

### 6.2 State

One file per machine, `/state/machines/<machineId>.json`:

```jsonc
{
  "id": "m_4f2a…",                 // stable machine id
  "name": "dev", "size": "default",
  "pendingSize": null,             // applied at the next wake
  "rerunCommands": true,           // a fresh boot reruns the recorded terminal commands (§4.4). Missing reads as true
  "power": "stopped",              // starting, running, stopping or stopped
  "stoppingSince": null, "checkpointingSince": null, // ms since epoch, set while a sleep or checkpoint snapshot runs
  "checkpointTriedAt": null,       // ms since epoch of the last checkpoint begun. The timer waits 15 minutes after it (§9.7)
  "startOpId": null,               // the create or wake operation, while starting. A second wake joins it
  "images": [                      // newest first. [] means the base image
    {"id": "im-new", "kind": "checkpoint", "takenAt": 0},
    {"id": "im-prev", "kind": "sleep", "takenAt": 0}  // a takeover whose marker removal failed adds "dbBackupStale": true (§9.6)
  ],
  "failedImages": [],              // images a wake couldn't boot. Kept, but never booted, counted or pruned
  "restoredFromPrevious": false,   // the last wake fell back to images[1]. The next sleep clears it
  "memorySnapshotId": null, "memoryChainStartedAt": null, // the memory sleep a wake can restore, and its chain's first snapshot (§4.4)
  "bootCredentials": {"claude": 0}, // each credential Secret's set time at the last fresh boot. A restore needs the same
  "memoryFallbacks": 0,            // memory snapshots and restores that failed in a row. The laptop notifies at 3
  "sleepFailures": 0,              // sleeps that saved nothing in a row, takeovers included. A sleep that saves the disk sets it to 0. The laptop notifies at 3
  "baseImage": "t3-<t3Version>-<revision>",
  "sandboxId": null, "startedAt": 0, "stoppedAt": 0, // startedAt is when the start's operation began. The sandbox gets it as T3MODAL_STARTED_AT
  "endpoints": {"t3": {"url": "https://…", "token": "…"}, "daemon": {"url": "https://…", "token": "…"}}, // connect URLs and tokens, made at each wake (ADR 0003)
  "lastSleep": {"sequence": 4812, "acked": true},
  "lastSleepOpId": null,           // operation id of the last committed sleep, cleared on terminate
  "nextDueAt": null,               // ms since epoch: next automation, held webhook or limit reset
  "lastHeartbeatAt": 0, "keepAwakeUntil": 0, // ms since epoch, from the daemon's last heartbeat
  "credentialMode": {"github": "all", "claude": "all"},
  "wakeLog": [0, 0],               // the timer's 2 most recent due wakes, newest first, for the 15-minute limit
  "wakeAfterLog": [0, 0],          // the 2 most recent wakeAfter wakes, newest first, for the 10-minute limit
  "runs": [{"sandboxId": "sb-…", "start": 0, "end": 0, "cpuLimit": 4, "memLimitGiB": 8}], // end stays 0 until a sleep, terminate or delete
  "costByDay": {"2026-11-18": 0.21}, // UTC day to dollars, from per-tag stats (§6.4)
  "statsUntil": null               // ms since epoch: the end of the stats in costByDay, null before any (§6.5)
}
```

A second file, `/state/budget.json`, holds `{monthlyUsd, blockedAt}`. `blockedAt` is the time of the first wake the budget refused in the month, or since the last `PUT /budget`, in ms since epoch (§6.5). A missing or null `monthlyUsd` means the $20 default. Writes to it take a lease named `budget`. The laptop tracks the 80% warning itself, from `GET /budget`.

A third file, `/state/usage.json`, holds `{statsUntil}`: the end of the hours the timer has read stats for every machine, in ms since epoch (§6.4).

Deleting a machine leaves `/state/deleted/<machineId>.json`, holding `{id, name, deletedAt, costByDay, statsUntil, runs}`, so its spending still counts (§9.8). The delete writes it in the same commit that removes the state file, and closes the open run at `deletedAt`. Stats for a tag that no state file or record holds go into a record with `name: null`, deleted at the time they arrived, so they count too. Only stats make such a record, so a timer run never brings back a record that an overlapping run pruned.

Rules:
- Every read first calls `volume.reload()`. Every write goes to a temporary file, is renamed into place, and is followed by `volume.commit()`.
- Modal Volume v2 can show a file as empty right after another container commits it. A state file that doesn't parse is reloaded and read again after 50, 100, 200 and 400 ms, and then the read raises. Each retry logs 1 line with the file name.
- A per-machine lease guards every state write, from the API, `run_op` and the timer. The lease is the key `lock:<id>` in the Dict `t3modal-leases`, holding `{owner, at}`. A writer adds it with `put(skip_if_exists=True)`, reads, writes and commits, then removes it if the owner is still its own. A write holds it for about 1 second.
- A writer that finds the lease held retries every 100 ms for up to 30 seconds. Then the API answers 503 `state_locked` with `Retry-After: 2`, and a write in `run_op` counts as a failed state write (§6.6).
- A lease expires 2 minutes after `at`. The Dict has no compare-and-swap, so a writer takes over an expired lease only if it is first to add the claim `takeover:<id>:<old owner>`, holding `{owner, at}`. It then reads the lease again and replaces it only if nothing changed. If the claim's writer died before replacing the lease, its claim expires 2 minutes later, and the next writer claims `takeover:<id>:<that writer>`. A holder that stalls for more than 2 minutes can still overlap with the writer that took over.
- If the Dict fails while a writer releases the lease, the write has already committed, so the controller logs the error and the lease expires.
- Operations are ordered by the power marks below, not by the lease. The lease makes each mark's check and write one step across containers. If leasing fails, sandbox names still prevent two copies of a machine.
- A machine is `stopping` while a sleep's snapshot runs, and stays `running` with `checkpointingSince` set while a checkpoint's snapshot runs. Terminate and delete mark the machine `stopping` before they end the sandbox. A sleep, wake, checkpoint, terminate or delete on a machine that is `starting`, `stopping` or checkpointing gets 409 `busy`. There are 2 exceptions. A wake during a checkpoint answers 200 with the connect URLs and tokens, because a checkpoint doesn't change them. A wake of a `starting` machine answers 202 with its `startOpId`, so both callers poll the same operation. If that operation has already ended without writing the machine, the wake starts a new one in its place. A `stoppingSince` or `checkpointingSince` older than 20 minutes means its worker died, and the next operation treats the machine as `running`. A delete that ended the sandbox but can't remove the state marks the machine `stopped`. If its sandbox took more than 20 minutes to end and another operation marked the machine `stopping` meanwhile, the delete leaves that mark alone.
- The laptop keeps a copy of each machine's image records in `state.json`. If a state file is lost, `POST /machines/{id}/import` rebuilds it. That route isn't built yet, and no issue covers it.
- Once an hour, the timer prunes `costByDay` days, ended `runs` and deleted-machine records from before the start of the UTC month two months back. In November it keeps September and October whole. A record goes only once none of its days remain.

### 6.3 API

Long operations return `202 {opId}`. The caller polls `GET /ops/{opId}`, because Modal web requests time out after about 150 seconds.

Authentication:
- The laptop service sends `Authorization: Bearer <ADMIN_TOKEN>`.
- The daemon signs each request with its machine secret (§6.7).

| Method and path | Caller | What it does |
|---|---|---|
| `GET /version` | laptop | Controller revision and Modal SDK version |
| `POST /machines` `{name, size, t3Version, force}` | laptop | Registers the machine, builds or reuses the base image (§7.1), and wakes it. Returns `{id, opId, machineSecret}`. No other answer carries the secret. Over the budget, answers 402 `budget_exceeded` and writes nothing, unless `force` is true (§6.5) |
| `POST /machines/{id}/wake` `{force}` | laptop, timer | If running, answers 200 with the connect URLs and tokens. If starting, answers 202 with the running create's or wake's `opId`, or starts a new wake if that operation has ended. A wake records its operation before it marks the machine `starting`. If stopped, checks the budget (§6.5), starts a sandbox (§9.2) and answers 202 `{opId}`. A new wake over the budget answers 402 `budget_exceeded` with `spentUsd` and `monthlyUsd`, unless `force` is true. Only the admin token can call this route, so a machine secret can't set `force` |
| `POST /machines/{id}/checkpoint` | laptop, timer | Asks the daemon for a database backup, then takes a disk snapshot without ending the sandbox (§9.7). Without the backup it takes no snapshot, and the operation fails. Answers 202 `{opId}`. A machine that isn't running gets 409 `not_running` |
| `POST /machines/{id}/sleep` `{sandboxId, sequence, acked, mode, wakeAfter}` | daemon | Snapshots and ends the sandbox (§9.3). `mode` is `"disk"` or `"memory"`, and any other gets 400 `invalid_mode`. A non-positive or non-integer `sequence` gets 400 `invalid_sequence`. Records `lastSleep` with `sequence` and `acked`, or clears it when `sequence` is omitted. Retrying with the same `sandboxId` and `sequence` while that sleep operation still runs joins it and answers 202 with its `opId`. When `wakeAfter` is true and the sandbox ended, starts a wake through `begin_wake` subject to the monthly budget and the 10-minute per-machine limit, recording `wakeOpId` or `wakeSkipped` on the sleep operation. The operation's result names the sleep that happened in `mode`, since a memory sleep can turn into a disk sleep (§4.4). Answers 202 `{opId}`. A `sandboxId` that isn't the machine's current one gets 409 `stale_sandbox` |
| `POST /machines/{id}/heartbeat` `{sandboxId, nextDueAt, keepAwakeUntil}` | daemon, every 60 s | Liveness for cleanup and schedule data for the timer |
| `GET /machines/{id}` | laptop | One machine's name, size, `pendingSize`, power state, sandbox id, connect URLs and tokens, images and failed images, `restoredFromPrevious`, `stoppedAt`, `error`, `lastHeartbeatAt`, `nextDueAt`, `keepAwakeUntil`, `memoryFallbacks`, `sleepFailures`, `lastSleep`, `lastSleepOpId`, `rerunCommands` and `rolloverAt`. `rolloverAt` is `startedAt` plus 23 hours 40 minutes while running, and null otherwise (§9.6). An unknown machine gets 404 `not_found` |
| `GET /machines` | laptop | Not built yet. It would answer every machine's view, as `GET /machines/{id}` gives it. Until it exists, FastAPI answers it 405, because `POST /machines` exists, and the laptop falls back to `GET /machines/{id}` for each machine it knows after a 404 or 405 (§9.9) |
| `POST /machines/{id}/endpoints` | laptop | Makes fresh connect tokens for the running sandbox, stores them and answers 200 with the machine. The old tokens keep working. The laptop calls it after a 401 from Modal. A stopped machine gets 409 `not_running`. A `starting` or `stopping` machine gets 409 `busy`, and so does one that moved to another sandbox while the tokens were made. If Modal won't make a token for the sandbox the machine still runs in, answers 502 `connect_failed` and keeps the old tokens |
| `POST /machines/{id}/resize` `{size}` | laptop | Sets `pendingSize` and answers 200 with the machine. Clears `pendingSize` when `size` matches the current size, except while starting with an earlier `pendingSize` in flight. An unknown size gets 400 `unknown_size` and an unknown machine gets 404 `not_found`. On wake, a fresh boot uses `pendingSize` when set, updates `size` and clears `pendingSize` if unchanged since boot began |
| `PUT /machines/{id}/settings` `{rerunCommands}` | laptop | Saves the machine's settings and answers 200 with the machine. The body must be an object whose only key is `rerunCommands`, a boolean, or it gets 400 `invalid_settings`. An unknown machine gets 404 `not_found`. The next fresh boot gets the setting as `T3MODAL_RERUN_COMMANDS` (§4.4) |
| `POST /machines/{id}/terminate` | laptop | Ends the sandbox without a snapshot, for "delete anyway" or a stuck sandbox. Keeps the images. Marks the machine `stopping`, ends the sandbox, then marks it `stopped`. Answers 200 when done, and 200 with nothing changed for a stopped machine. If the sandbox won't end, returns the machine to `running` and answers 502 `terminate_failed` |
| `DELETE /machines/{id}` | laptop | Marks the machine `stopping`, ends the sandbox, and deletes its images, failed images and state. Modal SDK 1.6.4 can't delete a memory snapshot, so it expires 7 days after its chain began (§4.4). Answers 200 when done. The machine stays `stopping` until its state is deleted, so a wake meanwhile gets 409 `busy`. It deletes the state before the images. If the sandbox won't end, returns the machine to `running`. If the state won't go, marks the machine `stopped`. If the sandbox won't end or the state won't go, answers 502 `delete_failed` and deletes no image. If another operation took the machine after its `stopping` mark expired, answers 409 `busy` and keeps the state. An image that fails to delete is logged and skipped, so an image that is already gone can't block a delete |
| `POST /machines/{id}/import` `{images}` | laptop | Not built yet. It would rebuild a lost state file from the laptop's copy of the image records |
| `GET /usage?since=<unix>` | laptop | Dollars per machine from `costByDay` for the UTC days from `since`, by default the start of the UTC month, plus an estimate for awake time the stats don't cover yet (§6.5). Answers `{statsUntil, machines, totalUsd, controllerUsd}`. `controllerUsd` is the controller's own cost, which §6.5 describes. Each machine has `id`, `name`, `deleted`, `costByDay`, `reportedUsd` and `estimatedUsd`. Includes machines deleted since `since`, and a machine deleted earlier that cost something on a day from `since`. A `since` before 0 or after the year 9999 gets 400 `invalid_since` |
| `GET /budget`, `PUT /budget` `{monthlyUsd}` | laptop | Reads or sets the monthly budget. Both answer `{monthlyUsd, spentUsd, blockedAt}`, where `spentUsd` is the UTC month's spending and `blockedAt` is null unless the budget refused a wake this month. A `monthlyUsd` that isn't a number from 0 to 100,000 gets 400 `invalid_budget`. A `PUT` clears `blockedAt` |
| `PUT /credentials/{kind}` `{values}` | laptop | Creates or replaces the Secret `t3modal-<kind>`, where kind is `github` or `claude`. `values` must hold exactly the kind's keys. For `claude` that is `CLAUDE_CODE_OAUTH_TOKEN`, which must be printable ASCII with no spaces. A token copied from a wrapped terminal line holds spaces, and Anthropic refuses it. For `github` it is `GH_TOKEN`, under the same rule, with the commit name and email in `GIT_USER_NAME` and `GIT_USER_EMAIL` (§12.2). Values travel in the HTTPS body, never on a command line. An unknown kind gets 404 and a bad body gets 400, and neither answer repeats the body |
| `DELETE /credentials/{kind}` | laptop | Deletes that Secret, or answers 404 if it isn't set |
| `GET /credentials` | laptop | Which kinds exist and when they were set. Never returns values |
| `GET /ops/{opId}` | laptop, daemon | Status of a long operation. A daemon may read only its own machine's operations |

### 6.4 The timer: `@app.function(schedule=modal.Period(minutes=1))`

1. **Due wakes.** A sleeping machine with `nextDueAt` at most 2 minutes away, and later than its `stoppedAt`, gets a wake. At most one due wake per machine every 15 minutes (§15.2). Under the machine's lease, the timer checks again that the work is still due, checks the limit and writes `wakeLog`, so a machine that changed since the timer read it, or 2 overlapping timer runs, can't cause an extra wake. Wakes from the laptop don't count toward the limit, and neither does a due wake whose operation couldn't start. A wake that fails to boot keeps the machine's `stoppedAt` from its sleep, so the timer tries again every 15 minutes while the work is at most 1 hour overdue. That is 5 tries at most. A wake that fails for one machine is logged, and the run goes on to the next. Due wakes obey the budget. A refused one is logged and doesn't count toward the limit (§6.5).
2. **Rollovers.** Before checkpoints, a running sandbox from 23 hours 45 minutes up to 25 hours old, with no sleep or checkpoint in progress, gets a call to the daemon's `/rollover`. From 23 hours 50 minutes, the controller rolls a machine that still runs over itself, whatever the daemon answered, and a checkpoint in progress doesn't hold it off (§9.6). A rollover that fails for one machine is logged, and the run goes on to the next.
3. **Checkpoints.** After due wakes, a running machine with 2 hours or more since its last snapshot gets a checkpoint (§9.7). A sandbox 23 hours or older gets none, because its rollover is near. Under the machine's lease, the timer checks again that one is due and marks it checkpointing, so 2 overlapping timer runs begin one checkpoint. A machine whose checkpoint failed waits 15 minutes for the next try. A checkpoint that fails for one machine is logged, and the run goes on to the next.
4. **Cleanup.** `Sandbox.list(app_id=...)` yields the app's running sandboxes, and those with a `t3modal` tag are compared with the state files. A running sandbox that no state file names as current is ended, unless its machine is `starting`, because a create or wake saves the sandbox id only after the sandbox starts. These come from interrupted creates. When a wake could adopt the sandbox, because the machine exists and isn't running, the timer checks again under the machine's lease before it ends one. A wake that marked the machine `starting` meanwhile keeps the sandbox it adopts, and a wake that arrives during the end waits and then boots a fresh sandbox. Item 5 fails an operation stuck in `starting`, which stops its machine, and runs first, so Cleanup ends that sandbox in the same run. Cleanup runs before due wakes (item 1), so a due wake boots a fresh sandbox rather than adopt one a failed sleep or start left running. A running machine with no heartbeat for 15 minutes is only logged, because its daemon may be stuck while an agent works. The 24-hour timeout bounds its cost. A sandbox whose end failed after a sleep is ended here too, because the sleep already marked its machine `stopped`. A sandbox that won't end is logged, and the next run tries again.
5. **Stuck operations.** `run_op` has a 15-minute timeout. A worker that hits it, or is killed, never records how its operation ended, so the operation stays `running` and the machine stays `starting`. Each operation records `startedAt`, and the timer fails an operation still running 20 minutes after it started. A failed create or wake stops its machine, a failed sleep returns it to `running`, and a failed checkpoint clears its mark. A failed operation changes its machine only while the machine still carries that operation's mark. A sleep's or a checkpoint's mark expires after 20 minutes too, so a newer operation may hold the machine by the time the timer runs. An operation recorded before operations had `startedAt` counts as stuck at the first run. Cleanup then ends the sandbox of a stopped machine, if it has one (item 4). The timer removes an operation a day after it ended, because reading an entry may keep it from expiring. A run that failed to start a machine but couldn't write the state leaves it `starting` with an operation that has ended. The timer marks that machine `stopped` with the operation's error, so a wake can start it again.
6. **Costs.** Once an hour, the timer reads `app.sandboxes.stats(since, until, group_by_tags=["t3modal"])`. It runs after Cleanup and before due wakes, so a due wake checks the budget against the newest stats. It makes one call per UTC day, from midnight to the end of the day or the start of the current hour, and puts that day's total in each machine's `costByDay`. In the same write, the machine's own `statsUntil` moves to the current hour.
   - Each run reads again from the midnight before `statsUntil` in `usage.json` minus 2 hours. So it reads today again every hour, and yesterday too in the first 2 hours after midnight. Stats that arrive late still land.
   - A day's total and a machine's `statsUntil` only grow, so a write keeps the larger of the stored value and the new one. A run that read older stats and writes after a later run then leaves the later run's values in place. Machine and record writes take the machine's lease.
   - `usage.json` has no lease. A run moves its `statsUntil` forward only, after reading it again. A later run that writes between that read and the write can move it back 1 hour. The next run then reads some days again, which changes nothing, since each machine's estimate counts from its own `statsUntil`.
   - A machine whose write fails, for example because another container holds its lease, is logged, and the run goes on to the next machine. That machine keeps its old costs and `statsUntil`, so its estimate still covers those hours. `usage.json` moves only after every call and write succeeds. A failed run is logged, the due wakes still run, and the next run reads the same days again.
   - A run reads at most 7 days back, the longest range one call allows, so a timer that was down longer loses the older days.
   - A tag that isn't a machine id is logged and skipped. The stats ignore credits.
   - In #15's real-Modal test, the stats held a running sandbox's cost 16 s after it booted. A call over 7 days took 0.4 s. The stats cover one app id. A redeploy keeps the id, but a stopped app gets a new one at its next deploy, so the stopped app's costs drop out of the stats. The real-Modal tests stop the test app at teardown, so each run sees only its own costs. `t3modal setup` must never stop the real controller.

The test deploy, `t3modal-controller-it`, has no schedule. A schedule there would run the timer during the other real-Modal tests, at times they don't control, and would take one of Starter's 5 crons while deployed. The real-Modal tests call the timer directly.

### 6.5 Budget

- The budget is a monthly dollar amount, $20 by default, set with `t3modal budget <usd>`.
- Spending is the UTC month's gross sandbox cost. That is `costByDay`, plus an estimate for the machine's awake time after its own `statsUntil`, taken from `runs`. When the stats arrive, they replace it.
- The estimate charges the machine's average cost per awake hour over the 7 UTC days through its `statsUntil`. It charges $0.10 an hour for a machine with no stats yet, one awake less than 1 hour in those days, and one whose stats show no cost there yet. Modal can list a sandbox before its cost.
- A run whose `end` is still 0 counts until now, but never past the next run's start or 24 hours after its own start, when Modal ends the sandbox. A stopped machine's open run counts until `stoppedAt`. Runs stay open only in state files from before runs ended at sleep, or when Modal ended a sandbox the controller didn't.
- Credits, snapshot storage and the controller's own runs are outside the budget. `t3modal status` shows the controller's cost as a separate estimate.
- `GET /usage` reads the controller's cost from Modal's daily billing report, `Workspace.billing.report`, with the deployed function's own credentials. The report has one row per app per UTC day.
  - The controller takes the rows whose app name is its own, so a stopped app's earlier ids still count. It assumes one Modal environment per workspace runs an app of that name, since the rows don't say which environment they came from. A row's start with no time zone counts as UTC, as the report's days are. It then subtracts its sandboxes' `costByDay` on those days. The subtraction assumes the app's row includes the sandboxes it runs. That is inferred from Phase 0's sandbox-only app, whose row held its sandboxes' cost, and is not proven. #34's real-Modal test checks that a past day's bill is at least that day's sandbox stats, and skips when no day has both. In its run, no day had both. The result never goes below 0, since the bill and the per-tag stats are separate reports.
  - Modal bills a day only once it ends, so the cost runs to yesterday. A day's row can arrive later still. So on the 1st of each month, the controller's cost is unavailable until the first row of the month arrives.
  - A failed read, a range over Modal's 31-day limit, or a report with no row yet answers `controllerUsd: null`. `GET /usage` still answers 200 with the rest.
  - Each API container makes one read an hour for the same first day, failures included, and keeps the result in memory. This holds for concurrent requests too. The first request to find the bill stale claims the read under a lock, and only then starts it. Requests that arrive during the read use the bill already held for that day, or answer null, and never start a second read.
  - The read runs in its own thread. The request waits at most 5 s for it, then answers `controllerUsd: null`. A late result still fills the cache for the next request.
  - Each read logs the bill and the sandbox costs it subtracts, in rounded dollars. A failed read logs only the error's type, since Modal's messages can name object ids.
  - In #34's real-Modal tests, the first `GET /usage` after a deploy took 11.9 s and 14.5 s with a cold container. Later ones took 1.7 s to 5.2 s.
- At 80%, the laptop service shows a notification once a month.
- At 100%, the controller refuses new wakes with 402 `budget_exceeded`. Spending exactly equal to the budget blocks. That covers wakes from the laptop, due wakes and the wake half of a rollover. A wake that joins a starting machine's operation, or finds the machine running, boots nothing and is never refused. Running machines finish their work and sleep as usual.
- A create boots a sandbox as a wake does, so it is refused the same way.
- Spending takes one pass over the state files and deleted records, so it can't be read under the machine's lease. `begin_wake` first tries the wake under the lease with no spending. `waking()` stops it only when it would start a new operation. Only then does `begin_wake` read spending, outside the lease, and try again. A wake that joins an operation, finds the machine running, or is refused as too soon or not due never reads spending. The timer reads it at most once per run, and only for a due wake that would boot. In #15's real-Modal tests, a refused wake took 2 to 2.5 times as long as a forced one, which reads no spending. That was 2.69 s against 1.22 s in one run, and 14.87 s against 5.93 s in another on a slower day. If the machine count grows enough to matter, the timer can save the month's reported total in `usage.json` each hour, and a wake then adds only the estimate.
- The budget is a soft limit, checked at each wake. 2 wakes that read spending at the same time can both boot, and so can a wake that reads it just before the stats for a running machine arrive. Each one boots at most one sandbox, which Modal ends within 24 hours.
- A machine refused a due wake stays asleep, and the timer logs it. The refusal doesn't count toward the 15-minute limit, so the first run after the budget is raised wakes the machine. The first refused wake in a month sets `blockedAt` in `budget.json`, and the laptop shows a notification when it sees it in `GET /budget`. A later refusal reads `budget.json` first and takes no lease once `blockedAt` is in the month. `PUT /budget` clears `blockedAt`, so the next refused wake records it again.
- `t3modal wake --force` and the MCP tool's `force` flag override the block for one wake, and `force` on a create overrides it for that create. A machine secret can never set `force`.

### 6.6 Failure handling

| Failure | What happens |
|---|---|
| The disk snapshot fails | The controller doesn't end the sandbox. The operation fails. The daemon restarts T3, returns to active and tries again after the next idle period. Each failed sleep adds 1 to `sleepFailures`, and a sleep that saves the disk sets it to 0. After 3 failures in a row, the laptop shows a notification |
| Writing the state file fails after a snapshot | The controller doesn't end the sandbox, and tries to return the machine to `running`. The image id and the error go into the operation's result and the log. Nothing else records the image, so its storage leaks. Snapshot storage is outside the budget |
| Ending the sandbox fails after the snapshot and state write | The state already marks the machine `stopped`, so Cleanup ends the sandbox within a minute (§6.4). If someone uses the machine meanwhile, the daemon sees the sleep didn't finish after 5 minutes, restarts T3 and returns to active. A wake adopts that sandbox, and its next sleep saves a newer snapshot |
| The controller crashes during an operation | A crash during a state write leaves the lease held until it expires 2 minutes later. A crash between writes leaves the machine's mark, which expires after 20 minutes (§6.2). The daemon times out on the operation and returns to active |
| The controller is unreachable during a sleep | The daemon sends the sleep request 3 times, 2 s and then 4 s apart. It then returns to active, restarting T3 if a disk sleep stopped it, and tries again after the next idle period, or at the next tick for a forced rollover. Cost continues. After 23 hours 40 minutes, the daemon keeps retrying the forced rollover. If the controller stays unreachable until 24 hours, Modal ends the sandbox without a snapshot, and the disk since the last snapshot is lost. It needs Modal's own API to be down for hours |
| The daemon doesn't answer the timer's `/rollover` call | From 23 hours 50 minutes, the controller rolls the machine over itself. It takes a disk snapshot with no database backup, records it as a sleep image, ends the sandbox and wakes the machine (§9.6). If the snapshot fails, the sandbox keeps running and the timer tries again a minute later. If removing the backup marker fails twice, the log names the machine and the takeover goes ahead. The image records `dbBackupStale`, so the wake tells `init.sh` to delete the marker and keep the live database |
| A wake fails from `images[0]` | A wake fails if creating the sandbox or its connect tokens raises, or if the daemon's `/status` doesn't answer through its connect URL within 60 seconds. The controller ends that sandbox and retries from `images[1]`. If that boots, the failed image moves to `failedImages` and the wake sets `restoredFromPrevious`, and the laptop shows a notification. Moving the image keeps a sleep after the fallback from pruning the good one |
| A credential Secret disappears during a wake | A `PUT /credentials` deletes the Secret before it creates it again, and a `DELETE` removes it, so the create can meet a Secret the wake listed a moment before. A missing Secret never counts against the image. The controller lists the Secrets again and tries the same image once more. If a Secret is missing again, the wake fails and every image stays where it was |
| Every image fails to boot | The wake fails and the machine stays `stopped` with the error and its images unchanged, so a later wake tries them again. The controller never falls back to the base image, which would hide that the files are missing |
| A checkpoint's database backup fails | The checkpoint takes no snapshot and fails. The sandbox keeps running, and the timer tries again 15 minutes later (§9.7) |
| A checkpoint's controller dies after the backup | The daemon holds off sleeps for 10 minutes, then drops the hold by itself (§9.7) |
| A sleep's or checkpoint's worker dies | The machine keeps its `stopping` or checkpointing mark for 20 minutes, then the next operation treats it as `running` (§6.2). A dead sleep that saved no disk adds 1 to `sleepFailures`. Cleanup ends any sandbox left behind |
| A wake finds a sandbox with the same name running | The controller adopts it, makes fresh connect tokens and returns its URLs and tokens |
| A create's worker is lost after `Sandbox.create`, and Modal runs the create again | The sandbox name is taken, so the create adopts the running sandbox. The operation ends done with one sandbox |
| A laptop wake and a timer wake race | The lease makes the first wake's `starting` mark one step. The second wake finds the machine `starting` and joins its operation, or finds it running and gets its URLs. A timer wake that comes second finds no work due and does nothing |
| A memory snapshot or restore fails | The controller falls back to a disk sleep, or to a fresh boot from `images[0]`. A failed memory snapshot still ends the sandbox, since the disk is saved. A failed restore ends any sandbox it started. Each fallback adds 1 to `memoryFallbacks`, and the laptop shows a notification at 3 (§4.4) |
| Writing the state fails after a memory snapshot | The memory snapshot has ended the sandbox, and the image is already recorded. The operation fails with `memorySnapshotId` in its result. The machine keeps its `stopping` mark for 20 minutes, then counts as `running` with a sandbox that has ended |
| A VM sandbox can't start | The wake fails with a clear error. There is no fallback to the default runtime (ADR 0004) |

### 6.7 How machines authenticate

Each machine has a secret: an HMAC of its id under the controller's `t3modal-hmac` key. The controller passes it to the sandbox at create in an ephemeral Secret (`modal.Secret.from_dict`). The laptop gets it once from `POST /machines` and keeps it in the Keychain.

The machine secret is used in two places:
- The daemon's API requires `Authorization: Bearer <secret>`, compared in constant time.
- Requests from the daemon to the controller are signed as `HMAC(secret, method, path, timestamp, nonce, body)`. The controller rejects timestamps more than 60 seconds off and any nonce the machine has used before.

The secret is the hex HMAC-SHA256 of the machine id. The controller derives it whenever it needs it and never stores it. A signed request carries the headers `X-T3modal-Machine`, `X-T3modal-Timestamp` in unix seconds, `X-T3modal-Nonce` of 16 to 64 hex characters, and `X-T3modal-Signature`. The signature is the hex HMAC-SHA256 of these lines joined by newlines: `v1`, the method, the path with its query string, the timestamp, the nonce, and the hex SHA-256 of the body. `packages/shared/fixtures/signed-request.json` holds a test vector that the controller and the daemon both check. The controller records each nonce in the Dict `t3modal-nonces` with `put(skip_if_exists=True)`, so two containers can't both accept one nonce. A refusal answers 401 with a `reason`: `malformed`, `clock_skew`, `bad_signature` or `reused_nonce`.

The sandbox gets `T3MODAL_MACHINE_ID`, `T3MODAL_MACHINE_SECRET`, `T3MODAL_CONTROLLER_URL`, `T3MODAL_STARTED_AT` and `T3MODAL_RERUN_COMMANDS` (§4.4) in its environment. A boot from an image marked `dbBackupStale` also gets `T3MODAL_DB_BACKUP_STALE=1` (§9.6). `init.sh` passes T3 only the credential variables (§11.3), so T3 doesn't inherit them.

A machine secret allows actions on that machine only: sleep, heartbeat and reading its own operations. It can't wake machines, read credentials, change the budget or delete anything. The controller lists the routes a machine secret may call and answers 403 on every other route, so a new route stays closed to machines unless it is added to that list.

A heartbeat answers 409 `stale_sandbox` unless the machine is running in the sandbox the heartbeat names. The daemon can start before the create operation records the sandbox as running, so its first heartbeat may get 409. The daemon treats 409 as "try again at the next heartbeat" and doesn't shut down. Every state write takes the per-machine lease, so writes from different containers, such as a heartbeat and a sleep operation, can't overwrite each other (§6.2).

---

## 7. Inside the sandbox

### 7.1 Base image

The controller builds the base image, and Modal caches it:

```python
base = (modal.Image.debian_slim(python_version="3.12")
  .apt_install("git", "curl", "ca-certificates", "build-essential", "sqlite3", "ripgrep", "jq",
               "unzip", "openssh-client", "tini", "sudo", "procps", "gh", "docker.io")
  .run_commands(
     "curl -fsSL -o /tmp/nodesource.sh https://deb.nodesource.com/setup_22.x && bash /tmp/nodesource.sh && rm /tmp/nodesource.sh",
     f'apt-get install -y nodejs={node_version}-1nodesource1 && test "$(node --version)" = v{node_version}',  # node:sqlite needs 22.5 or later
     "useradd -m -s /bin/bash t3 && echo 't3 ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/t3",
     "usermod -aG docker t3",                     # docker without sudo
     "su - t3 -c 'curl -fsSL -o /tmp/t3-install.sh https://t3.codes/install.sh'",
     f"su - t3 -c 'T3CODE_VERSION={t3_version} sh /tmp/t3-install.sh && rm /tmp/t3-install.sh && ~/.local/bin/t3 --version'",
     f"npm i -g @anthropic-ai/claude-code@{claude_version}",
     "git config --system user.name t3modal && git config --system user.email t3modal@localhost")
  .add_local_dir("sandbox/", "/opt/t3modal", copy=True)    # init.sh, daemon.mjs
  .run_commands(f"printf '%s\\n' {revision} >/opt/t3modal/revision"))  # the controller's REVISION, for provisioning
```

- Every sandbox runs with `runtime="vm"`. `sudo`, Docker and cgroup CPU stats work only on it, and Modal recommends it for memory snapshots. There is no fallback to the default runtime (ADR 0004). On the default runtime, `sudo` fails because the container sets "no new privileges", and Docker fails on iptables.
- T3 runs as the user `t3`, not root. Claude Code refuses its skip-permissions mode as root.
- The image sets a placeholder git identity in the system git config, because T3 can't make a project's first commit without one. `init.sh` replaces it at every boot (§12.2).
- The image includes Docker, and `init.sh` starts `dockerd` at boot (§7.2). An idle `dockerd` uses about 40 MB and almost no CPU, which fits inside the 1 GiB request that Modal bills anyway.
- Each t3modal release pins the versions of Node, T3 and Claude Code. The image is keyed by T3 version and the controller's `REVISION`, which the build writes to `/opt/t3modal/revision`.
- Every download goes to a file before a shell runs it. A failed download piped into `sh` gives it an empty or partial script, which can exit 0 and leave an image with Debian's older Node or no T3. The build also checks the Node version and runs `t3 --version`, so a broken install fails the build.

### 7.2 `init.sh`, the supervisor

`init.sh` runs under `tini` as the sandbox's first process:

1. On a fresh boot from an image with `~/.t3modal/db-backup.marker`, it validates the marker as a plain regular filename inside `~/.t3modal`, moves the backup copy over `statev2.sqlite`, deletes stale `-wal`, `-shm`, and `-journal` files, sets `t3:t3` ownership, and removes the marker before T3 starts (§4.4). With `T3MODAL_DB_BACKUP_STALE=1`, it deletes the marker instead and keeps the live database (§9.6).
2. It writes `/etc/machine-info` with the machine's name.
3. It exports credentials from the attached Secrets, following the machine's credential modes (§11, §12). It writes the commit name and email from the GitHub Secret to `/etc/gitconfig`, or writes the placeholder back without the Secret, and runs `gh auth setup-git` as `t3` (§12.2).
4. It runs three supervised loops. The first two run as the user `t3`:
   - `t3 serve --host 0.0.0.0 --port 3773`. Both flags are required. Without `--port`, T3 picks the first free port from 3773, and without `--host` it doesn't listen on the container's interface. The loop doesn't restart T3 while `~/.t3modal/t3.hold` exists, which lets the daemon stop T3 for a disk sleep.
   - `node ~/.t3modal/daemon.mjs`, or `/opt/t3modal/daemon.mjs` before the first provisioning. It restarts on exit, so an upgraded daemon replaces itself without restarting T3.
   - `dockerd`, as root, in the background, with only `PATH` from the supervisor's environment. T3 doesn't wait for it. The user `t3` is in the `docker` group.

   Each loop records its process's PID in `~/.t3modal/<name>.pid`. The daemon gets only the variables it reads from the supervisor's environment: `T3MODAL_MACHINE_ID`, `T3MODAL_MACHINE_SECRET`, `T3MODAL_CONTROLLER_URL`, `T3MODAL_STARTED_AT`, `T3MODAL_RERUN_COMMANDS` and Modal's `MODAL_SANDBOX_ID`. Neither token reaches it, so a sign-in the daemon runs, such as `gh auth login` in #32, never meets `GH_TOKEN`. T3 gets none of the supervisor's environment except `CLAUDE_CODE_OAUTH_TOKEN` and `GH_TOKEN` (§11.3, §12.2), so its agents don't get the machine secret by accident. They run as `t3` with `sudo`, so this isn't a security boundary. The supervisor never puts a secret in a command's arguments.

`init.sh` never exits, because the sandbox ends without a snapshot when its first process exits. A crashing loop retries with backoff. The 24-hour timeout bounds the cost.

The daemon stops T3 by the PID the loop records, never by matching command text. In Phase 0, `pkill -f 't3 serve'` also matched the sandbox's own start command and ended the sandbox.

T3 never gets `ANTHROPIC_API_KEY`, even if a Secret sets it, because it outranks `CLAUDE_CODE_OAUTH_TOKEN` in Claude Code. `init.sh` sets `LANG=C.UTF-8`, which Debian ships, for T3 and the daemon. Without it, T3 would have no locale, because it gets none of the supervisor's variables but the tokens.

A disk sleep, a checkpoint (§9.7) and the disk snapshot before a memory sleep all save the filesystem while `dockerd` and the daemon still run. A fresh boot can start from any of these images. `init.sh` handles these at every boot:
- Removes stale `~/.t3modal/*.hold`, `~/.t3modal/*.pid`, `~/.t3modal/*.pid.tmp`, `~/.t3modal/statev2.backup.sqlite.*.tmp`, and `~/.t3modal/db-backup.marker.*.tmp` files so T3 starts after a disk sleep.
- Removes `/var/run/docker.pid` before it starts `dockerd`.
- Keeps the last 1 MiB of each log in `/var/log/t3modal`.
- Writes PID files to a temporary file and renames them into place.
- The quiesce step checks the PID again after it creates the hold file, so a process started just before the hold is stopped too.

### 7.3 The daemon: `apps/daemon`

The daemon keeps t3boat's idle logic: running agents, actions by a person seen in T3's SQLite, CPU load, keep-awake, `nextDueAt`, the cap on "can't tell" states, and drain with manifest and acknowledgement. It adds standby, memory and disk sleeps through the controller, heartbeats, rollover timing, database backups, and recording terminal commands to rerun after a fresh boot (§4.4).

Phases: `active`, `standby`, `draining`, `quiescing`, `stopping`. During `stopping`, `t3modal status` shows "saving", because a snapshot after a large install can take minutes.

Operations, all requiring the machine secret:
- Idle logic: `GET /status`, `POST /activity`, `POST /drain`, `POST /keep-awake`, `POST /sleep-ack`.
- Setup: `POST /provision`, `POST /restart-t3`, `POST /rollover`.
- Memory restore (§4.4): `POST /restored {sandboxId, startedAt}` gives the daemon its new sandbox id and start time.
- Claude Code sign-in (§11): `POST /login/start` returns `{url, needsPaste}`. Also `POST /login/input {text}`, `GET /login/status`, `POST /login/cancel`.
- GitHub (§12): `POST /github/login/start` returns `{url, code}`. Also `GET /github/status`.
- Projects: `POST /projects {repo}` clones a repo through T3. `GET /projects/clones/:id` reports the clone. `POST /projects/env {projectPath, contents}` writes a `.env` file with mode 0600. See "Projects" below.

There is no endpoint that runs arbitrary commands in release builds. Development builds add `POST /exec` behind a build flag.

Every request carries the machine secret as `Authorization: Bearer <secret>`, next to Modal's connect token in the query string (ADR 0003). T3 doesn't listen on 3774, so the header is free. The daemon compares SHA-256 digests of the header and the expected value with `timingSafeEqual`, so the time doesn't depend on the input. A missing or wrong secret gets 401 `{"error":"unauthorized"}`, and an unknown route gets 404 only after the secret checks out.

After 20 failed authentication attempts in a minute, the daemon refuses all requests for 5 minutes, even ones with the right secret, and logs the event. It answers 429 `{"error":"locked_out"}` with `Retry-After` in seconds, so the laptop can tell a lockout from a wrong secret.

#### Projects

T3 runs the clone, not the daemon. `init.sh` gives `GH_TOKEN` to T3 and never to the daemon (§12.2), so a private repo clones with the machine's GitHub access while the daemon never sees the token. T3's HTTP API can only register a folder that already exists, so the daemon calls T3's WebSocket RPC on `127.0.0.1:3773`, as T3 Code's own "add project" dialog does. Each call mints a token labelled `t3modal-projects` with `t3 auth session issue --scope … --ttl 75m --json`, and revokes it with `t3 auth session revoke` when the call ends. The clone gets only `orchestration:read` and `source-control:write`. Each add first lists T3's tokens with `t3 auth session list --json`, and revokes every `t3modal-projects` token no call of this daemon still uses. That covers a token a crashed daemon left, or one minted when the printed session couldn't be read. No write token stays on the machine, and no token or WebSocket ticket reaches a log line or an error.

- `POST /projects {repo}` takes `owner/repo`, which means GitHub, or an `https://` URL on any host, with or without `.git`. A URL with a user or password part, any other scheme, a query or a fragment gets 400 `{"error":"invalid_repo"}`, so no token travels in a URL. The folder is `~/projects/<repo>`, where `<repo>` is the URL's last segment without `.git`. It holds letters, digits, `.`, `_` and `-`, and doesn't start with `.` or `-`.
  - The daemon calls T3's `subscribeProjectClones`, then `projectClone.start`. T3 adds the project at once and shows the clone's progress in T3 Code. Once T3 answers, the daemon answers 202 `{cloneId, projectId, path}` and follows the clone's events in the background, so the clone doesn't depend on the laptop staying connected. A start T3 refuses, or doesn't answer within 60 s, gets 502 `{"error":"clone_failed", message}` with T3's message, and is cleaned up as below, since T3 may have added the project already. A clone still running after 60 minutes is cancelled with `projectClone.cancel`, ends failed and is cleaned up. The token's 75 minutes outlive that deadline.
  - A clone holds off every sleep, as provisioning does, and 409 `busy` answers while the machine is `quiescing` or `stopping` or in a forced rollover's drain. The hold ends with the clone, after 30 minutes, or when the sandbox reaches 23 hours 40 minutes, whichever comes first, and the daemon logs a hold it ends early. So a clone never puts off the forced rollover, and a clone still running then may be cut off. From 23 hours 40 minutes, `POST /projects` answers 409 `busy` and starts nothing.
  - A finished clone gets `.env` in its `.git/info/exclude`, so an agent can't commit the file. The repo itself is unchanged.
  - Before a clone starts, the daemon writes a clone record, `~/.t3modal/clones/<repo>.json` holding `{path, remoteUrl, state: "running"}`. The record is on disk, so it outlives a daemon restart and goes into every snapshot. A finished clone marks its record `complete`, then deletes it.
  - A clone that fails to start, fails, is cancelled, or loses its connection to T3 is cleaned up. A closed socket doesn't show that T3's git has stopped, so the daemon first asks T3, through `subscribeProjectClones`, whether a clone into that folder still runs. Only when T3 says none does, it deletes T3's project at that folder, then the folder and everything in it, then the record. A clone never starts into a folder that exists, so everything in the folder came from that clone. When T3 still clones there, can't be asked, or a step fails, the record stays and the next add tries again.
  - A clone cut off by a rollover may end with the sandbox before any cleanup runs. Or T3 stops under it, so the cleanup can't reach T3. Either way, the open record is on the disk the wake restores. The next add of that repo finds an open record with no clone running and cleans up as above before it clones again. A cleanup that fails, or can't reach T3, answers 502 `clone_failed` and keeps the record. A daemon restart while T3 still clones also leaves an open record. While T3 says a clone still runs into that folder, an add answers 409 `{"error":"busy", message}` saying so and to retry later, and the folder stays.
  - A rerun is safe. While an add of the same folder is under way, the daemon waits for it and answers 202 with its clone. An existing folder answers 200 `{existing: true, projectId, path}` only when its clone is proven complete and T3 lists a project there whose `origin` is the same URL. Proven complete means a record marked `complete`, or no record and a checkout of its own where `git rev-parse --verify HEAD` succeeds and `git ls-files --deleted` prints nothing. `git clone` sets `origin` before it fetches, so `origin` alone proves nothing. The 200 also adds `.env` to the exclude. A folder with no record and no complete checkout gets 409 `{"error":"incomplete_clone"}` and is never deleted, since the daemon can't show it made it. Any other existing folder gets 409 `{"error":"project_exists"}`.
- `GET /projects/clones/:id` answers `{cloneId, projectId, path, state, error}`, where `state` is `running`, `done` or `failed`, and `error` is T3's message for a failed clone. An unknown id gets 404 `{"error":"unknown_clone"}`. Clones are kept in memory, so a daemon restart forgets them.
- `POST /projects/env {projectPath, contents}` writes `<projectPath>/.env`. `projectPath` must be an absolute, normalized path to an existing folder inside `~/projects`, reached with no symlink below `~/projects`, or the answer is 400 `{"error":"invalid_project_path"}`. `contents` is at most 16 KiB of UTF-8 with no control characters but tab, LF and CR, or the answer is 400 `{"error":"invalid_env"}`. That bound keeps the JSON body under the 64 KB limit. A `.env` that is a symlink or not a regular file gets 409 `{"error":"env_not_a_file"}`, and its target is never touched. The daemon opens the folder with `O_DIRECTORY` and `O_NOFOLLOW` and checks that its device and inode are the ones it resolved. It writes a new temporary file with `O_EXCL` and `O_NOFOLLOW` and mode 0600, and syncs it. It checks the folder's device and inode again, then renames the temporary file over `.env`, so an existing file is replaced in one step, and syncs the folder. Node has no `openat` or `renameat`, so that second check narrows a swap of the folder to the gap before the rename. When the folder is in a git repository below `~/projects`, `.env` goes in that repository's exclude too. It answers 200 `{path, bytes}` and logs only the folder and the byte count. A failed write answers 500 `{"error":"env_write_failed", message}`, where the message names the folder and the error code only. The contents never reach a log line or an answer.

#### Busy and idle

The daemon checks the machine every 5 s, one check at a time. A machine is busy when something holds it awake. Each cause has its own field in `GET /status`:
- **Agents.** T3's `GET /api/orchestration/shell` lists the threads. A thread with a run in flight counts unless the run waits on a person, as below. So does a thread with a pending background task. A watched pull request counts only while T3 awaits its checks. `workingThreads` and `workingSubagents` count them. The check sends the read-only T3 token from `~/.t3modal/config.json`. An answer without a `threads` list counts as a failed check.
- **Waiting on a person.** A run stopped at a prompt only a person answers doesn't hold the machine, so nobody pays while the person is away. `waitingThreads` counts these runs. Such a prompt is an approval or a blocking question. These don't count as one:
  - a question T3 marks `blocking: false`, because the run works past it
  - the `auth_refresh` and `dynamic_tool_call` kinds, which T3 settles itself
  - a link card, whose agent asked without waiting and works on
  - a question from a subagent or a delegated thread, which goes to the agent that delegated it. A secret card there goes to a person, so it counts once T3 marks it `userOnly`. T3's main branch doesn't send that field yet, as of 315b06c5ec, so until it does, such a card counts as working.

  The shell lists a secret or link card as a `user_input` request whose id is the card's turn item. A secret card counts as waiting while it waits in the thread's active run. A link card never does.

  A waiting run still holds the machine while something works beside the prompt. T3's shell lists none of that while a run is active, so the daemon reads it from T3's database, read-only and only when a run is waiting. That work is:
  - a command, dynamic tool or subagent still running in any run except a rolled-back one, less a persistent tool and less a tool a prompt holds up
  - a task in the provider thread's roster, such as Claude's background commands, less a pull-request watch nothing awaits, as in the shell
  - the run itself, unless the shell's prompt is still pending in the thread's active run. So a prompt answered since the shell listed it, one from another run, one the database doesn't show, and a shell with no `activeRunId` all count as working.

  A prompt holds up the tool its node hangs under, or the tool in its provider turn with the same native id. Only a pending prompt that stops its run until a person answers holds a tool up. It is blocking, so its `responseCapability` is `live` or `not_resumable`, its kind isn't one T3 settles, and in a delegated thread it isn't a question. A subagent always counts. If the read fails, as on a row that isn't JSON, every waiting run counts as working, and the failure is logged once.
- **Can't tell.** After T3 has answered once, a failed check counts as busy for at most 30 minutes, so a broken T3 can't keep the machine billing. `agentsUnknown` shows it. A failed check before T3's first answer, or with no token yet, isn't "can't tell", because no agent can be mid-turn.
- **CPU load.** `/proc/stat` gives the cores in use, averaged over about 30 s. More than 0.5 cores holds the machine for at most 30 minutes after the last use by an agent, a person or a keep-awake. `cpuBusy` shows it.
- **Keep-awake.** `POST /keep-awake {minutes}` holds the machine for 1 to 1440 minutes. `null` holds it until the sandbox ends, and 0 ends it. Anything else gets 400 `{"error":"invalid_minutes"}`. A body over 64 KB gets 400 as soon as it passes the limit, and the connection closes. The time is on the machine's wall clock. It is kept in `~/.t3modal/keep-awake-until` with the boot id, so it outlives a daemon restart, and a new boot voids it. `keepAwakeSecs` and `keepAwakeForever` show it.
- **Work due.** `nextDueAt` is the earliest of T3's enabled scheduled tasks, held webhooks, and usage-limit resets and snoozes on threads that resume on their own. Times more than 2 minutes overdue don't count, and a held webhook that late doesn't hide a later one. That rule also applies to the last known time while T3's database can't be read, so the machine never waits on work that isn't coming. Work due within 5 minutes holds the machine. `workDue` shows it.

A person's event in T3's database, such as `thread.created` or `thread.visited`, restarts the idle time but isn't a cause of busy. A `runtime-request.updated` event that resolves a prompt counts too, unless T3 settled it itself. A question an agent answers counts the same, which only keeps the machine up longer. `POST /activity` does the same and takes no body. The daemon opens T3's database read-only once per check, after T3's shell answers, and closes it before the check ends, so T3 never meets a lock held by the daemon. All of a check's reads share one transaction. A lock T3 holds on the database makes the first read wait up to 1 s, blocking the daemon. Then every read in that check fails at once, so a lock stalls a check by 1 s at most. The check counts waiting runs as working and keeps the last `nextDueAt` and event position. After the first read nothing can meet a lock, so a due-time read that fails means a table this T3 version lacks or a row it can't parse. Only that source drops out.

The daemon measures idle time with the monotonic clock and reports it as `idleSecs`. A wall-clock read more than 30 s after the last one means a memory restore. It ends any keep-awake, counts as use, and starts the CPU average over. Every check, `GET /status`, `POST /activity`, `POST /keep-awake` and each heartbeat looks for it first, so none acts on state from before the freeze. A keep-awake in force when a check starts counts for that check. A check that fails is logged once until its message changes or it works again.

`GET /status` returns `{machineId, sandboxId, phase, drain, startedAt}`, the fields above, and `provisioned`. `provisioned` is `{t3Version, revision}` from the last provisioning run that succeeded, or null before one (§7.4). `phase` is `active`, `standby`, `draining`, `quiescing`, or `stopping`. `drain` is `{sequence, mode, wakeAfter, startedAt, deadlineAt, acked}` during `draining`, `quiescing`, and `stopping`, and null otherwise. `POST /activity`, `POST /keep-awake`, `POST /drain`, and `POST /sleep-ack` answer 200 with the same body. Optional `idleBeforeStandbySecs`, `standbySecs`, `drainTimeoutSecs`, and `memorySleep` fields in `~/.t3modal/config.json` override the default 5-minute idle period, 1-hour standby period, 30-second drain timeout, and `true` memory-sleep default, with `standbySecs` of 0 skipping standby and `memorySleep` of `false` switching automatic sleeps and omitted-mode drains to disk sleep. `rerunCommands` of `false` turns off recording and rerunning terminal commands (§4.4). Each drain increments a monotonic sequence stored atomically in `~/.t3modal/sleep-sequence`. `POST /drain` takes optional `mode` of `"memory"` or `"disk"` and optional `wakeAfter`, returns 409 `busy` while the machine is busy, `quiescing`, or `stopping`, and upgrades `wakeAfter` to `true` or `mode` from `"memory"` to `"disk"` when already `draining`. `POST /sleep-ack {sequence}` returns 409 `stale_sequence` unless the sequence matches the active drain. `POST /provision` and `POST /restart-t3` cancel `standby` or `draining` and return 409 `busy` during `quiescing` or `stopping`. `POST /backup` writes the database backup and marker for a checkpoint while T3 keeps running, and answers 200 `{backup}`, where `backup` is `"backed_up"`, or `"missing"` when T3 has no database yet (§9.7). It answers 409 `busy` during `draining`, `quiescing` and `stopping`, and while another checkpoint holds the machine, because a sleep writes or clears the same files. A 200 leaves the checkpoint hold in place, and a drain gets 409 `busy` until `POST /backup/done` or 10 minutes pass. An idle sleep that comes due during the hold starts at the first tick after it. `POST /backup/done` ends the hold and answers 200 `{released}`, which is false when there was no hold. A failed backup answers 500 `{"error":"backup_failed", message}` and leaves no marker. `POST /rollover` starts the forced rollover and answers 200 `{rollover}`, where `rollover` is `"started"`, or `"joined"` during `draining`, `quiescing` and `stopping`. A drain under way becomes the forced rollover. It answers 409 `busy` during provisioning and while a checkpoint holds the machine (§9.6).

The daemon sends a signed heartbeat (§6.7) at start and every 60 s after. It carries `nextDueAt` and `keepAwakeUntil`, both ms since epoch. A keep-awake until the sandbox ends goes as `startedAt` plus 24 hours, because JSON has no infinity. It names its sandbox with `MODAL_SANDBOX_ID`. A heartbeat that fails or gets 409 is logged, and the next one tries again. A memory restore starts a new sandbox but keeps the daemon's old environment, so the memory sleep work must give the daemon its new sandbox id.

`apps/daemon` is TypeScript. `bun run build:daemon` bundles it into `modal/sandbox/daemon.mjs`, which is committed, and `bun run test` fails if the bundle is stale. The machine image copies it to `/opt/t3modal`.

### 7.4 Provisioning: `apps/daemon/src/provision.ts`

The daemon's `POST /provision {t3Version, mintUpstream}` runs it. Running it twice changes nothing the second time. Calls run one at a time, so a second call finds the first one's work done. `t3Version` must look like `0.1.10`, with an optional pre-release part, or the call gets 400 `{"error":"invalid_provision"}`. `mintUpstream` is false when left out, and other keys, such as the machine's name, are ignored. A run:
- Checks `t3 --version`. If it differs from `t3Version`, downloads `https://t3.codes/install.sh` to `~/.t3modal/t3-install.sh`, capped at 1 MiB, runs it with `T3CODE_VERSION` and only `HOME`, `PATH` and `LANG`, removes the installer file, verifies `t3 --version`, writes `~/.t3modal/t3-restart-pending`, and restarts T3 through the hold file before minting any tokens. The pending marker is removed only after the restart succeeds, so a retry after a failed restart still restarts T3. A failed download or install leaves the old T3 running and records nothing.
- Sets `linkedEnvironmentsEnabled` to true in T3's `settings.json` and keeps the other settings. T3 watches the file, so this needs no restart. A `settings.json` that isn't a JSON object fails the run and stays as it was.
- Mints the daemon's read-only T3 token once, with only the `orchestration:read` scope, and keeps it as `t3Token` in `~/.t3modal/config.json` with mode 0600. The idle tracker reads it there at every check (§7.3).
- Copies `/opt/t3modal/daemon.mjs` to `~/.t3modal/daemon.mjs` when they differ. The daemon reads its own bundle when it starts, because the file may change while it runs. If that bundle differs from the image's, the daemon answers first with `Connection: close` and then exits, and `init.sh` starts the new one. Any queued or later `/provision` or `/restart-t3` call before exit gets 503 `{"error":"restarting"}`. T3 keeps running.
- When asked, mints the proxy's upstream token with T3's standard client scopes and returns `{environmentId, upstreamToken}`. Each call mints a new token labelled `t3modal-proxy`, and older ones stay valid. The token goes back once over the daemon's connect URL. It is never logged and never stored on the machine. Without `mintUpstream`, the answer is `{environmentId}`.
- Records `{t3Version, revision}` in `config.json` last, so a run that fails leaves `provisioned` as it was. `t3Version` is the version now installed, and `revision` comes from `/opt/t3modal/revision`. A run that installs a new daemon records nothing, because the new daemon's code hasn't run yet. The laptop then sees the old record and calls `/provision` again, and the new daemon records it.

`POST /restart-t3` shares the same queue as `POST /provision` (`apps/daemon/src/restart.ts`). It creates `~/.t3modal/t3.hold`, sends `SIGTERM` to every PID `init.sh` records in `~/.t3modal/t3.pid`, escalates to `SIGKILL` after 10 s, and waits until `t3.pid` stays gone for 0.5 s. It treats an empty, malformed, out-of-range, PID 1, or self PID file as still running and retries `EPERM` briefly while a newly forked process drops privileges. It always removes `t3.hold` before returning, waits up to 65 s for `init.sh` to record a new PID, and answers 200 `{"pid": <pid>}`, 500 `{"error":"restart_failed", message}`, or 503 `{"error":"restarting"}`.

A failed `/provision` answers 500 `{"error":"provision_failed", message}` and logs the message. No message holds a token.

Tokens come from `t3 auth session issue --ttl 3650d --label <label> --token-only`. T3's default lifetime is 30 days, and a machine lives for months. The daemon reads each token from the command's stdout, so no token is ever on a command line. `t3` gets only `HOME`, `PATH` and `LANG`, never the machine secret.

In #12's real-Modal test, a first run with the upstream token took 3.1 s, and a second run 0.9 s. After a run that installed a new bundle, the new daemon answered 2.6 s after the call, and T3 kept its process. `POST /restart-t3` answered in 2.4 s and T3 answered 2.3 s later. Upgrading T3 from 0.1.10 to 0.1.11 took 10.2 s, and T3 answered 2.3 s later with the same environment id.

Provisioning installs only the daemon that `/opt/t3modal` holds. A machine that wakes from its own snapshot still has the `/opt/t3modal` from its first boot, so a new deploy's daemon doesn't reach it yet. Issue #59 covers getting new files to existing machines and revoking old upstream tokens.

---

## 8. The laptop service: `apps/service`

### 8.1 Parts

One Bun process, started at login by a launchd agent, `~/Library/LaunchAgents/dev.t3modal.service.plist`. It holds:
- The **proxy**, with one localhost port per machine (§10). T3 Code pairs with it and chats through it while the machine is awake. It tells Modal's answers apart from T3's (§9.4). It saves a capture at every drain, answers T3 Code from the capture while the machine sleeps, and wakes the machine for a call that needs it (§10.4).
- The **machine runtime**: power states, wake, sleep, resize, polling (§9).
- The **local API** on `127.0.0.1`, used by the CLI and the MCP server, and later by the tray.
- The **MCP server**.
- **Notifications** through macOS's notification center, from the controller polls, a budget check and the GitHub expiry check (§8.4).
- **Secrets** in the Keychain (§8.5).

State that isn't secret lives in `~/.t3modal/state.json`, written atomically.

### 8.2 Local API and CLI

The local API listens on `127.0.0.1` only, defaulting to port `3775` and writing its bound port to `~/.t3modal/api-port` while running. Every request needs a token from `~/.t3modal/api-token`, mode 0600. Requests with a browser `Origin` header get 403 `forbidden_origin`, so web pages can't call it. A `Host` other than `127.0.0.1:<port>` or `localhost:<port>` gets 403 `forbidden_host`, which stops a page that points its own DNS name at `127.0.0.1`.

The `t3modal` binary is both the service and the CLI. `t3modal --help` lists the commands built so far. `setup` and `logs` below aren't built yet. A machine name is one word, because commands take it as an argument. It has 1 to 40 lowercase letters, digits and hyphens, and doesn't start with a hyphen. The controller refuses any other name with 400 `invalid_name`. Commands:

| Command | What it does |
|---|---|
| `t3modal setup` | Setup and upgrades (§14). Not built yet, #25 |
| `t3modal create <name> [--size small\|default\|large] [--t3-version <ver>] [--force]` | Creates a machine. `--t3-version` overrides the T3 version from `state.json`, 0.1.10 by default. `--force` overrides the budget block. It prints the new machine's pairing link and copies it, as `pair` does. A failed pairing never fails the create, and the CLI then says to run `t3modal pair <name>` |
| `t3modal list` | Power state, size, URLs, "restarts in X h" |
| `t3modal status [name]` | What `list` shows, plus each machine's cost this month from `GET /usage`. That cost is the reported stats plus the estimate. Without a name, it ends with the controller's total for the month. That total counts deleted machines, and `status` names their share and the share of machines this laptop doesn't list. A last line gives the controller's own cost as an estimate outside the budget, or says it is unavailable. If the controller can't report usage, it still shows the machines and says the cost is unavailable. Each machine's row adds `capture fresh`, `capture stale` or `capture none`. With a name, `status` adds a line `Capture: fresh`, `Capture: stale` or `Capture: none`, as `wake` and `sleep` do (§10.4) |
| `t3modal wake <name> [--force]` | Wakes a machine. `--force` overrides the budget block. A refused wake names the budget, the spend this month and the `--force` command. A refused create does the same |
| `t3modal sleep <name>` | Asks the daemon to drain now |
| `t3modal resize <name> <size>` | §9.5 |
| `t3modal settings <name> [--rerun-commands on\|off]` | Shows the machine's settings, or changes them, through the local API's `GET` and `PUT /machines/:name/settings`. A change calls the controller's `PUT /machines/{id}/settings` and applies from the machine's next fresh boot (§4.4). A value other than `on` or `off` exits 1 before any call |
| `t3modal delete <name> [--anyway]` | §9.8 |
| `t3modal pair <name> [--revoke]` | Prints a new pairing link, valid for 15 minutes and 1 pairing, and copies it to the clipboard through `pbcopy`'s stdin. When the copy fails, it still prints the link. `--revoke` ends every pairing of the machine and closes T3 Code's open sockets to it (§10.2) |
| `t3modal project add <name> <repo> [--env <file>]` | Clones a repo through T3 and writes its `.env` |
| `t3modal accounts github\|claude` | §11, §12 |
| `t3modal budget [usd]` | Shows or sets the monthly budget, with the spend this month and its share of the budget. It shows the UTC day of the month's first refused wake, if any. `usd` must be digits with an optional decimal part, such as `5` or `7.50`. The CLI refuses anything else, including `$5`, before it calls the service. The shell turns `$5` into an empty word |
| `t3modal logs [name]` | Service logs, or a machine's daemon log. Not built yet, and no issue covers it. The service logs to `~/.t3modal/logs/service.log` |
| `t3modal service [install\|uninstall]` | Runs the foreground laptop service, or installs and removes its launchd agent |
| `t3modal mcp [headers]` | Prints how to add the MCP server to Claude Code and Codex. `headers` prints the local API token as an `Authorization` header, for those clients to run (§8.3) |

`t3modal project add` and the local API route `POST /machines/:name/projects {repo, env}` share one step, `Projects.add` in `apps/service/src/projects`, which the MCP server's `add_project` reaches through the same route (§8.3):
- `env` is optional. It must be at most 16 KiB of UTF-8 with no control characters but tab, LF and CR, the daemon's own rule (§7.3). A `.env` that breaks it gets 400 `invalid_env` before anything wakes. The CLI checks the file the same way, refuses a file that isn't UTF-8 or can't be read, and calls nothing.
- `repo` must have the shape the daemon takes (§7.3), or the answer is 400 `invalid_repo` and nothing wakes, so a typo costs nothing. The service copies the daemon's rule, and both pass one table in `packages/shared/fixtures/repo-cases.json`. The daemon stays the final check.
- The step wakes the machine first, as `t3modal wake` does. A budget refusal comes back as it is, 402 `budget_exceeded`, and the CLI says to run `t3modal wake <name> --force` first. `project add` has no `--force` in v1.
- It calls the daemon's `POST /projects`. The daemon's 400 and 409 answers, `invalid_repo`, `project_exists`, `incomplete_clone` and `busy`, keep their status and code. A 200 `{existing: true}` counts as success, so a rerun goes on to the `.env`.
- After a 202 it asks `GET /projects/clones/:id` every 2 s, for at most 15 minutes.
  - A poll that fails on the network, times out or gets a 5xx is tried again. The wait doubles after each failed poll, up to 30 s, and goes back to 2 s after a poll that works. No wait runs past the 15 minutes.
  - A 4xx, such as 404 `unknown_clone` after a daemon restart, ends the wait at once with that error.
  - A `failed` clone answers 502 `clone_failed` with T3's message.
  - At 15 minutes it stops and answers 504 `clone_timeout`, saying the clone may still be running. Running the same command again picks up the existing project, or waits for the clone if it still runs.
- Any failure after the daemon starts the clone carries `cloneStarted: true`, and the CLI prints the exact command to run again. A failure before that, such as `project_exists`, prints none.
- Then it writes the `.env` through `POST /projects/env`. When that fails, the project stays, and the answer is 502 `env_not_written` with `projectId`, `path`, `existing`, the daemon's code as `envError` and the reason. The CLI prints that the project was added, says the `.env` wasn't written and why, prints the exact command to rerun, quoted for the shell, and exits 1.
- On success it answers 200 `{machine, projectId, path, existing, env}`, where `env` is `{path, bytes}` or null. The CLI prints the project's path and the `.env`'s path, size and mode.
- The CLI waits at most 20 minutes for the answer, longer than the service's longest wait. It turns off Bun's idle limit on the socket, so that deadline is the only one. When it passes, the CLI says the add may still finish on the machine and prints the command to run again.
- The contents never reach a log line, an error or an answer. The service logs the folder and the byte count only. Every layer removes the whole contents, each line and each value from its errors, counting a line or value only at 8 characters or more, so short ones don't blank out common words. A value is also taken cut off at an inline ` #` comment and without its quotes. Each of these is also removed in its JSON-escaped form. The daemon client, `Projects.add`, the local API and the CLI each do this. When `Projects.add` removes something from an error, it throws a new error of the same kind, so the old stack, which repeats the message, goes nowhere.

Pairing goes through 2 routes of the local API, which the hub of proxies in `apps/service/src/proxy/hub.ts` answers:
- `POST /machines/:name/pair` answers `{url, expiresAt}`. A machine whose proxy couldn't take its port answers 409 `proxy_not_running`, naming the port.
- `DELETE /machines/:name/pair` answers `{removed, corrupt}`.
- `POST /machines` adds `pairingLink`, which is `{url, expiresAt}` or null. A failed pairing logs the error's kind and never fails the create.
- `DELETE /machines/:name` stops the machine's proxy after the runtime deletes the machine. When that fails, the delete still answers success, because the machine is gone, and the log gets a fixed line.
- The MCP server's `create_machine` leaves `pairingLink` out and says to run `t3modal pair <name>`. Pairing stays a person's step, so no agent gets a link.

A Tauri tray later becomes another client of the same local API.

### 8.3 MCP server

The MCP server keeps t3boat's tool names, so agents' prompts carry over: `create_machine`, `list_machines`, `wake_machine`, `sleep_machine`, `resize_machine`, `delete_machine`, `add_project`. `add_project` takes the machine, the repo and the `.env` contents, and calls `POST /machines/:name/projects` (§8.2).

The server is `apps/service/src/mcp`. It answers `POST /mcp` on the local API's own port, behind the same `Origin`, `Host` and token checks (§8.2):
- It speaks MCP's Streamable HTTP transport in its stateless form. Each POST carries one JSON-RPC message and gets one JSON answer. It opens no SSE stream and keeps no session, so GET and DELETE get 405.
- It speaks protocol versions `2025-11-25`, `2025-06-18` and `2025-03-26`. `initialize` offers `2025-06-18` to a client that asks for another one. A request whose `MCP-Protocol-Version` header names another version gets 400.
- A notification, or a reply from the client, gets 202 with no body. Malformed JSON gets 400 with JSON-RPC error -32700. A message that isn't JSON-RPC 2.0, or whose `id` isn't a string or an integer, gets 400 with -32600 before anything runs. An unknown method gets -32601, and an unknown tool gets -32602. No error repeats an argument's value, and an odd tool or argument name isn't repeated either.
- A JSON array is a batch, which version `2025-03-26` allows. The server takes a request with no `MCP-Protocol-Version` header to be `2025-03-26`, as that version says. It answers a batch with an array that leaves out notifications and replies, or with 202 when nothing is left. An empty batch gets 400 with -32600. Under the later versions, which dropped batches, a batch gets 400 with -32600.
- A batch's calls start together and share one 40 s wait, so a batch of long calls answers within 40 s too.
- An unexpected failure gets 500 with -32603 `internal error` and no detail. The log names only the error's type, since its message could repeat what the request carried.
- The server is written by hand, with no MCP SDK. The SDK would add 17 packages to a service that has none (§15.3).

Each tool checks its arguments against its input schema, then calls the local API in the same process, so it gets the same status, code and redaction as the CLI. A missing, mistyped or unknown argument is a tool error that names the argument but never its value. `machine` must be a machine name or a controller id such as `m_0123456789ab`, and `name` must be a machine name (§8.2). So an empty name, `.` or `..` never becomes a different route. A refusal with no message says which tool failed and the local API's code.

| Tool | Arguments | Local API call |
|---|---|---|
| `list_machines` | none | `GET /machines?refresh=1` |
| `create_machine` | `name`, `size`, `force` | `POST /machines` |
| `wake_machine` | `machine`, `force` | `POST /machines/:name/wake` |
| `sleep_machine` | `machine` | `POST /machines/:name/sleep` |
| `resize_machine` | `machine`, `size` | `POST /machines/:name/resize` |
| `delete_machine` | `machine`, `discard` | `DELETE /machines/:name`, with `anyway` set from `discard` |
| `add_project` | `machine`, `repo`, `env` | `POST /machines/:name/projects` |

`machine` is a name or an id. `size` is `small`, `default` or `large`. A success answers with a sentence on the machine's state and its view as JSON. `list_machines` answers with the views as JSON. `add_project` answers with the project's path, and the `.env`'s path, size and mode when it wrote one.

A refusal is a tool result with `isError` set and a plain message:
- A budget refusal starts with the same sentence the CLI prints, from `apps/service/src/messages.ts`. It ends by telling the agent to call the same tool with `force` true. For `add_project`, it says to call `wake_machine` with `force` true first.
- An `add_project` whose `.env` wasn't written says the project was added and to call it again with the same arguments. So do a clone that may still run after 15 minutes and any failure after the clone started. No answer, error or log line repeats the `.env`, since the local API has already removed it (§8.2).
- The redaction removes each `.env` line and value of 8 characters or more, `MIN_SECRET_LENGTH` in `apps/service/src/projects/env.ts`. A shorter value, such as `PORT=3000` or `DEBUG=true`, can show in an error. Removing every short string would blank out common words like `true` from every message. The CLI and the daemon client use the same rule.
- A resize whose wake was skipped says why, and when to call `wake_machine`.
- A sleep the daemon refused or cancelled because the machine was working gives the CLI's sentence from `messages.ts` (§9.3). It ends by telling the agent to call `sleep_machine` again in a minute.
- `delete_machine` carries MCP's `destructiveHint`, and its description tells the agent to ask the user first. It takes no confirming argument, since an agent could fill one in as easily as it calls the tool. While an agent works on the machine, it refuses and says to pass `discard` true, t3boat's name for the CLI's `--anyway`.

Calls that take minutes, such as a create, a wake or an `add_project`, would outlast some clients. Codex gives up on a tool call after 60 s, and Claude Code's idle window for HTTP servers is 5 minutes. So a call waits at most 40 s:
- When its answer comes in time, the tool answers as usual.
- Otherwise it answers "still running" and says to call `list_machines`. The call goes on in the service.
- When it ends, the service logs how it ended. It keeps the result in memory for that machine. The result holds the tool, when it ended, and whether it worked, with its first line of text. A call that throws is kept as `internal error`, and the log names only the error's type. `list_machines` shows the result as the machine's `lastBackgroundCall`. The next tool call on that machine starts its answer with the result, then forgets it.
- While a `create_machine`, `wake_machine`, `resize_machine` or `add_project` runs for a machine, the same tool on the same machine answers "still running" at once and starts nothing. Other tools on that machine reach the local API, which refuses what conflicts.
- Before a call runs, the server asks the local API for the machine, so a call by name and a call by id find the same running call and the same result. Results are kept under the machine's id. A create's result is kept under the name it gave, which later calls also look under.
- A successful `delete_machine` drops what is kept for that machine. So a new machine that takes the name starts with nothing.
- `list_machines` reports a result whose machine it doesn't list once, in `endedBackgroundCalls`, then drops it. Each entry has the tool, the machine as the call named it, when it ended, and whether it worked, with its first line of text. In practice that is a create that failed in the background, so its machine never existed. The create's "still running" answer points at `list_machines`, and this is where the agent learns how it ended. The server keeps results for at most 100 machines and drops the oldest first. A restart of the service forgets every result.

MCP clients send the local API token. `t3modal mcp headers` prints it as `{"Authorization":"Bearer …"}`. Claude Code runs that command through the `headersHelper` field of its MCP config, at each connection, as documented at https://code.claude.com/docs/en/mcp under "Use dynamic headers for custom authentication". Codex runs it through its `http_headers_helper` key, a string command it runs in a shell. So the token never sits in a client's config file, and the 0600 token file still keeps other macOS users from calling the server. When the token file has any group or other permission bit set, `t3modal mcp headers` prints nothing and says to run `chmod 600` on it. `t3modal mcp` prints both configs with the service's port.

### 8.4 Notifications

The service shows a macOS notification when:
- A machine will roll over in 20 minutes while kept awake (§9.6).
- A sleep failed 3 times in a row. A failed takeover counts too (§9.6). A controller before revision 30 doesn't report `sleepFailures`, so the service counts it as 0.
- Memory sleeps or memory restores fell back 3 times in a row (§4.4).
- A wake fell back to the previous image.
- Spending reached 80% of the budget, or the budget blocked a wake.
- A GitHub token expires within 7 days, or has expired.

Where each notice comes from:
- **Machines.** Each controller poll (§9.9) passes the machines it read to the notices. The controller has no `GET /machines` route yet, so `ControllerCloud.list` reads `GET /machines/{id}` for each machine. If checking them throws, the poll logs a fixed line and goes on. The rollover notice shows when `keepAwakeUntil` is still ahead and the time is between `rolloverAt` minus 20 minutes and `rolloverAt`. A poll runs every 60 seconds, so the notice comes at most 1 minute late. The fallback notices read `memoryFallbacks` and `restoredFromPrevious`.
- **Budget.** The service reads `GET /budget` at start and every 15 minutes. A faster poll would make the controller read every state file each time (§6.5). The 80% notice needs a budget above $0. It compares `spentUsd × 5` with `monthlyUsd × 4`, so floating point can't move the line. A budget of $0 gets only the blocked notice. A failed check logs a fixed line without the controller's error text, which could hold a URL or a token. An answer that arrives after the service stops shows nothing.
- **GitHub.** The daily expiry check (§12.2) passes the saved expiry to the notices.

Each event notifies once. `~/.t3modal/notices.json`, mode 0600 and written atomically, records what was shown, so a restart doesn't repeat it:
- The rollover notice keeps the `rolloverAt` it named, so the next sandbox's rollover notifies again.
- The memory fallback notice keeps a mark while the count stays at 3 or more. A count below 3 clears the mark, so a new run of 3 notifies again. Failed sleeps work the same way. A run that ends and reaches 3 again between 2 polls, as while the laptop sleeps, shows no second notice.
- The fallback wake notice keeps the sandbox id, since `restoredFromPrevious` stays true until the next sleep.
- The 80% notice keeps the UTC month, so it shows once a month. The month comes from the laptop's clock, because `GET /budget` doesn't say which month it summed, so a laptop clock that is wrong at the turn of a month can put the notice in the wrong month.
- The blocked notice keeps `blockedAt`. `PUT /budget` clears it, and the next refused wake sets a new one.
- The GitHub notices keep the expiry and the time of each notice. Each expiry gets 2 notices at most, one within 7 days and one once it has passed. A new token with a new expiry starts again.
- A machine that a poll no longer returns loses its records.

The service saves a record before it shows the notice, so a crash between the two loses that notice rather than repeating it. If `notices.json` isn't JSON, the service starts with no records. A field of the wrong type is dropped. Either way, some notices may show again. A failed read or save logs a fixed line that names the file.

An event that starts and ends while the service is down never notifies. For example, a fallback wake whose sandbox slept again before the next poll shows nothing.

Delivery:
- The service runs `osascript` with the title and body as arguments after `--`. Its script reads them from `argv`, so no shell and no AppleScript parser reads the text, and nothing needs escaping.
- Control characters, line and paragraph separators, and bidi controls become spaces. The title is cut at 120 characters and the body at 400.
- Each notice also goes to the service log as `notice: <title>: <body>`.
- The text comes from fixed templates. It names the machine, dates and dollar amounts, and never an error string, a URL or a token.
- Off macOS, or with `T3MODAL_NOTICES=log`, notices go only to the log. Tests that start the service as a process set it. If `osascript` fails to start or exits with an error, the log says so once.

### 8.5 Secrets on the laptop

The Keychain holds the controller's admin token, each machine secret, each upstream T3 token and each machine's proxy token hashes (§10.2). Connect tokens change at every wake, so the service keeps them in memory only. After a 401 from Modal, it gets fresh ones from `POST /machines/{id}/endpoints` (ADR 0003). Phase 3 chose Bun's built-in `Bun.secrets` API, which calls macOS Keychain Services through the Security framework directly with 0 external dependencies and never runs the `security` command with a secret on a command line. Later, on Linux, the fallback is a file in `~/.t3modal/` with mode 0600.

---

## 9. Machine lifecycle

Power states: `unknown`, `starting`, `running`, `standby`, `stopping`, `stopped`, `missing`. Their sources are the controller's `GET /machines/{id}` and the daemon's status.

### 9.1 Create

1. `POST /machines {name, size, t3Version}`. The CLI shows "Preparing image". The first machine on a new T3 version takes 1 to 3 minutes for the image build. Later ones reuse the cached image. As soon as `POST /machines` returns `{id, opId, machineSecret}`, the service stores `machineSecret` in Keychain, assigns the next free localhost port starting at `4773`, and saves the local machine record so a failure during provisioning or the first checkpoint never orphans a live sandbox.
2. Poll the operation until the machine runs and its URLs are known.
3. `POST {daemonUrl}/provision {t3Version, mintUpstream: true}`, which returns `{environmentId, upstreamToken}` (§7.4).
4. Apply per-machine sign-ins if the user chose "this machine" mode, such as a GitHub device code or a Claude Code code paste (§11.3, §12.2). Credentials for all machines and the git identity come from the attached Secrets at every boot (§7.2).
5. `POST /machines/{id}/checkpoint`. Until the first sleep, this snapshot is the only saved copy of the machine's T3 environment id and tokens.
6. Start the machine's proxy on its port, and print the proxy's pairing link and copy it to the clipboard. The service assigned the port in step 1. The link lasts 15 minutes, and `t3modal pair` makes a new one and copies it. The user pastes it into T3 Code under Settings, Connections, "Add environment", "Remote link" (§10.2). In Phase 0, the `t3code://pair?pairingUrl=` deep link did nothing in T3 Code 0.1.11, so v1 doesn't use it.

### 9.2 Wake

1. `POST /machines/{id}/wake`, then wait for the operation. The controller:
   - marks the machine `starting` under the lease, unless the budget refuses the wake (§6.5);
   - does a memory restore if valid (§4.4), or else starts a sandbox from `images[0]`, falling back to `images[1]` (§6.6);
   - starts it with `name="m-<id>"`, `runtime="vm"`, `_experimental_enable_snapshot=True`, the size's `(request, limit)` pairs, `timeout=24h` and the entrypoint `init.sh`, with no `encrypted_ports`;
   - attaches the machine's ephemeral Secret and each `t3modal-<kind>` Secret that exists;
   - tags it `{"t3modal": id}`;
   - creates connect tokens for ports 3773 and 3774, stores the URLs and tokens, and opens a new entry in `runs`;
   - after a memory restore, calls the daemon's `/restored` with the new sandbox id and start time (§4.4);
   - ends the operation when the daemon's `GET /status` answers through its connect URL, within 60 seconds.
2. Keep the new connect URLs and tokens in memory. They never go to the state file or the Keychain (§8.5).
3. Poll `GET {t3Url}/.well-known/t3/environment` until the environment id matches.
4. If the daemon's `provisioned` in `GET /status` names another T3 version or revision, call `/provision`. A run that upgrades the daemon records nothing, so the laptop calls `/provision` again once the new daemon answers (§7.4).
5. Tell the daemon about the activity that caused the wake with `POST /activity`, then send any messages the proxy held (§10.4). The proxy's wake passes `activity: false` and calls `POST /activity` itself, once, only for a call. So a refresh wake doesn't count as use. A wake that counts as use and joins one that didn't, such as `t3modal wake` joining a refresh wake, calls `POST /activity` itself once the shared wake ends.

In Phase 0, T3 answered 0.9 to 1.7 s after a memory restore. A fresh boot on the VM runtime took 4.2 to 11.0 s, 5.1 s typical. The controller's cold start, usually 3 to 7 s, and the provisioning check come on top. The proxy holds T3 Code's message meanwhile, so the user doesn't resend it.

### 9.3 Sleep, decided on the machine

Disk sleep:

```
daemon: idle for 5 minutes → standby for 1 hour
  → draining: publish the manifest and record terminal commands (§4.4); the laptop refreshes the capture and acknowledges
  → quiescing: wait up to 10 s for the recording, create t3.hold, stop T3, checkpoint the database, sync
  → POST /sleep {mode: "disk"} to the controller; phase becomes stopping
controller: mark the machine stopping → snapshot_filesystem(ttl=None) → write state and commit → end the sandbox
laptop: sees stopping, then the controller reports stopped
```

A memory sleep follows §4.4 and keeps T3 running.

Rules carried over from t3boat:
- Any use during `standby` or `draining` cancels the sleep.
- Use during `quiescing` restarts T3 and cancels the sleep.
- Use during `stopping` is too late. The proxy waits for `stopped`, then wakes the machine.
- `t3modal sleep` calls the daemon's `POST /drain` and waits until the controller reports `stopped`. It returns 200 idempotently on an already stopped machine, joins an in-progress sleep when already `stopping` or `quiescing`, and returns 409 if the machine is busy or new activity cancels the drain. A busy machine gets `busy`, and a cancelled drain gets `sleep_cancelled`. Both carry the same message from `messages.ts`. It says the machine was working, for example right after the last action or because an agent or a process was busy, and that the sleep was not done and nothing was lost. The CLI adds `Run "t3modal sleep <name>" again in a minute.` and `sleep_machine` adds `Call sleep_machine again in a minute.` The daemon backs off on purpose, to protect running work. A sleep right after `add_project` can meet it. The MCP IT met it in 2 of 6 runs.

### 9.4 Detecting a sleeping machine in the proxy

Modal's edge can answer a request to a connect URL in three ways. The proxy tells them apart from T3's own answers, whose bodies are T3's JSON (ADR 0003). The checks below never wake a machine. A machine they find asleep or starting answers from the capture, and a call that needs the machine wakes it (§10.4).

| Answer | Meaning | What the proxy does |
|---|---|---|
| 401 whose body isn't T3's `EnvironmentAuthInvalidError` | The connect token is missing or no longer valid | Gets fresh tokens from `POST /machines/{id}/endpoints` and sends the request once more. A second 401 answers 502 `upstream_unavailable` |
| 404 whose body isn't T3's JSON | The sandbox has ended. Phase 0 saw this within 2 s of the end | Runs the controller check below. The proxy doesn't match the text "Sandbox not found" |
| No answer | A network error, or no headers within 10 s for a request whose body is 1 MiB or less | GET, HEAD and the proxy's own upstream ticket requests try once more after 2 s. Then the proxy runs the controller check |

**Fresh tokens.** 401s that arrive together share one refresh. The first starts it, the rest wait for it, then each retries once. A refresh for a token the runtime already replaced makes no call. A request body of 1 MiB or less is kept, so it can be sent again. A larger body streams, gets no retry and answers 502 after a 401. A refresh the controller answers 409 `not_running` forgets the machine's URLs and answers 503 `machine_asleep`.

**The controller check.** `T3Upstream.check()` calls `GET /machines/{id}`, the runtime takes in what it answers, and the proxy gets one of four results. Checks that arrive together share one call. A request runs at most one check.
- **Same URLs.** The machine runs where the proxy already sent the request. A 404 passes back unchanged. After no answer, the proxy answers 502 `upstream_unreachable`.
- **New URLs**, for example after a wake from another laptop or the timer. The proxy takes them and sends the request again. A request that skipped the no-answer retry is sent again only here, because the old sandbox has ended. A streamed body can't be sent again, so it answers 502 `upstream_unreachable`.
- **Starting.** 503 `machine_starting`, "<name> is waking. Try again in a moment." Later calls answer the same from memory until a check or poll changes the state.
- **Stopping or stopped.** 503 `machine_asleep`, naming `t3modal wake <name>`. The runtime forgets its connect URLs at once, so later calls answer from memory without touching Modal or the controller.

A check that fails answers 502 `upstream_unavailable` and logs only the error's name. T3 Code treats 502 and 503 as temporary and tries again, backing off from 250 ms to 5 minutes.

URLs change at every wake, including a memory restore.

### 9.5 Resize

Modal fixes a sandbox's size at create. `t3modal resize` calls `POST /machines/{id}/resize` on the controller to set `pendingSize`:
- A sleeping machine gets the new size at its next wake.
- An idle running or standby machine drains with `wakeAfter: true` and wakes at the new size, which takes about a minute. The laptop service checks `lastSleepOpId` on `GET /ops/{opId}` to tell an in-flight sandbox termination apart from a skipped `wakeAfter`. If the 10-minute rate limit or monthly budget skips the wake, `t3modal resize` exits 0 with the stopped machine view, `Pending size` set and a notice telling the user to run `t3modal wake`. So an idle machine resized within 10 minutes of a `wakeAfter` wake stays asleep until its next wake.
- If the drain fails for any reason other than `busy`, `pendingSize` stays queued. `t3modal resize` exits 1 and says the new size applies at the next sleep, followed by the drain error. The local API answers 502 `resize_queued`.
- A working machine gets 409 `busy` from `POST /drain`, keeps running with `pendingSize` queued and applies the new size after its next sleep.
- Resizing to the current size clears `pendingSize` without sleeping the machine.
- `t3modal sleep` and `t3modal resize` refuse with 409 `busy` while the other runs on the same machine.

A pending resize forces a disk sleep, because a memory restore must use the same size.

### 9.6 Rollover

Modal ends a sandbox at its timeout without a snapshot, so t3modal rolls machines over first. Every check counts from `startedAt`, the time the start's operation began. The controller gives it to the sandbox as `T3MODAL_STARTED_AT`, and a memory restore sends a new one (§4.4). The daemon reads `restored.json` first, then the variable, then the kernel's uptime.
- **From 23 hours,** the daemon sleeps the machine once no agent holds it and no person has used it for the idle period, 5 minutes by default. A running turn or subagent, a "can't tell" state or CPU load holds it. Keep-awake doesn't, and the sleep skips standby. If the machine is kept awake or has work due, the sleep uses `wakeAfter: true`. A person's use or an agent's work cancels the drain.
- **At 23 hours 40 minutes,** the daemon rolls over even if an agent is working. The drain uses `wakeAfter: true`, and nothing cancels it. It waits for a provisioning run or a checkpoint hold to end, and new provisioning gets 409 `busy` while it runs. A rollover's drain already under way becomes this one. A person's sleep already under way keeps its own `wakeAfter`, and nothing cancels it either, because it ends the sandbox anyway. The laptop shows a notification 20 minutes earlier, at `rolloverAt` minus 20 minutes. The sleep uses the machine's normal mode, memory by default.
  - A memory sleep doesn't stop T3. The turn carries on in the restored sandbox, though its open network connections drop.
  - A disk sleep stops T3, which interrupts the running turn. T3 marks it as interrupted, and the user can resume it.
  - If the memory sleep's database backup fails, the daemon falls back to a disk sleep.
- **The timer** calls `/rollover` every minute on a running sandbox 23 hours 45 minutes or older, in case the daemon stopped working. It skips a machine with a sleep or checkpoint in progress. It starts no checkpoint on a sandbox 23 hours or older. From 25 hours Modal has ended the sandbox, so the timer leaves it to Cleanup and the reconcile.
- **The controller takes over** from 23 hours 50 minutes while the machine still runs, whatever the daemon answered. A 200 means the daemon's drain has begun, but a drain that never finishes would still meet the limit. A checkpoint mark doesn't hold the takeover off past 23 hours 50 minutes, because the takeover clears it under the lease. The takeover starts a disk sleep operation with `wakeAfter: true`.
  - The operation first removes the database backup marker, so a fresh boot keeps the live database rather than an older checkpoint's backup.
  - A failed removal is tried once more. If it fails again, the log names the machine, and the snapshot goes ahead. The sleep image records `dbBackupStale: true`. A fresh boot from it gets `T3MODAL_DB_BACKUP_STALE=1`, and `init.sh` then deletes any marker and keeps the live database.
  - The daemon may write a fresh marker after a successful removal and before the snapshot, if a drain or a backup still runs. The image then holds a backup only seconds old, and `init.sh` restores it. That loses at most the writes made since. With the flag set, `init.sh` deletes even such a fresh marker and keeps the crash-consistent live database.
  - The operation then takes a disk snapshot with no backup, records it as a sleep image, ends the sandbox and marks the machine stopped. The image replaces older ones as a sleep's does. The wake goes through the `wakeAfter` path, so the budget and the 10-minute limit apply. The snapshot is crash-consistent, which SQLite in WAL mode survives. The log names the machine and the daemon's answer, never a URL or token. If the snapshot fails, the sandbox keeps running and the timer tries again a minute later.
- `t3modal status` shows "restarts in X h" for a machine kept awake for long periods.

Phase 0 showed that a memory restore starts a new full timeout. A machine that sleeps at least once a day therefore never reaches the limit.

### 9.7 Checkpoints while busy

A sandbox that dies unexpectedly loses everything since the last snapshot. So the timer checkpoints a machine that has run for 2 hours since its last snapshot, and every 2 hours after:
1. The controller calls the daemon's `POST /backup`, which writes the database backup and marker as a memory sleep does (§4.4). T3 keeps running.
2. The controller takes a disk snapshot without ending the sandbox.
3. The controller calls the daemon's `POST /backup/done`, whether the snapshot succeeded or failed.

The controller measures the 2 hours itself, from the later of the sandbox's start and its newest image. A memory restore sets the start, so the 2 hours count from the restore. The daemon doesn't report busy time. An idle machine sleeps within about 65 minutes, after 5 idle minutes and 1 hour of standby. So a machine awake for 2 hours with no snapshot has been busy for most of them. A kept-awake idle machine also gets checkpoints, which costs only a snapshot.

From `POST /backup` until `POST /backup/done`, the daemon holds off sleeps. A drain from the laptop, the controller or a rollover gets 409 `busy`, so the sandbox can't end during the snapshot and the image holds the backup. The daemon's own idle sleep waits and starts at its first tick after the hold ends. If the controller dies, the daemon drops the hold by itself after 10 minutes. The controller also calls `POST /backup/done` after a backup call that failed, since the daemon may have taken the hold before the answer was lost.

If the daemon doesn't answer 200 within 120 seconds, the checkpoint takes no snapshot and fails, and the sandbox keeps running. Each try waits at most for the time left. An image without the backup could hold a torn database. The daemon answers 409 `busy` while a sleep is under way, because that sleep saves the disk itself. The checkpoint then fails at once and clears its mark, so the sleep can finish. `checkpointTriedAt` records when each checkpoint began, and the timer waits 15 minutes after it before trying again. The laptop's checkpoint after a create (§9.1) takes the same backup. A machine whose daemon predates `POST /backup` answers 404. Its checkpoint fails at once with an error that says the daemon is too old to back up, so its checkpoints save nothing until it gets the new daemon (#59).

A fresh boot from a checkpoint restores the database from the backup. The marker and backup stay on the running machine's disk after the checkpoint. The next memory sleep or checkpoint replaces them, and a disk sleep removes them while it quiesces, before its snapshot. So an image from a later disk sleep never restores the checkpoint's older copy.

Checkpoints count toward the two-image limit. The newest checkpoint replaces the older image, never the last sleep's image. Each image records its kind, so the controller knows which one the last sleep took. With 2 checkpoints and no sleep image, a new checkpoint drops the oldest. The controller deletes the image it drops.

In #21's real-Modal test, the image was recorded 62.8 s after the test called the timer, which includes the timer's own run. A terminate and fresh boot from the checkpoint took 14.2 s. The database passed `PRAGMA integrity_check`, held the row written before the checkpoint, and lacked the row written after it.

### 9.8 Delete

If an agent is working, `t3modal delete` refuses unless given `--anyway`. Then it calls `DELETE /machines/{id}`, removes the machine's capture and Keychain items, and keeps its port retired so T3 Code never reaches a different machine at an old address. Spending from deleted machines stays in the month's totals, from the record the delete leaves (§6.2).

### 9.9 Polling

- `GET /machines` every 60 seconds, and every 5 seconds while a machine is changing state. That route isn't built yet (§6.3). Until it is, the controller answers it 405, and `ControllerCloud.list` falls back to `GET /machines/{id}` for each machine in `state.json` after a 404 or 405.
- The daemon's `/status` every 5 seconds while a machine runs.

---

## 10. Proxy, pairing and capture

#27 built pairing and forwarding while a machine is awake. #28 added Modal's answers (§9.4). #29 added the capture refresh. #30's part A answers from the capture, and its part B wakes a machine from T3 Code. The code is in `apps/service/src/proxy`:
- `index.ts` is one machine's proxy, for HTTP and WebSockets.
- `tokens.ts` holds pairing codes and proxy tokens.
- `hub.ts` runs one proxy per machine. The service starts it at startup and stops it at shutdown.
- `capture.ts` makes the capture's calls, and `capture-store.ts` keeps captures on disk and decides freshness (§10.4).
- `rpc-client.ts` is a small client for T3's RPC socket, enough to read the first items of a stream.
- `replay.ts` decides the capture's answer to each RPC call, and `replay-socket.ts` speaks RPC on a socket the capture answers.

### 10.1 T3's protocol

t3boat's `docs/t3-protocol.md` describes how T3 Code talks to a T3 server. We use it as a reference. For types, we use T3's own `contracts` package, so a T3 update that changes a call shows up as a type error. The package, `@t3tools/contracts`, is private and not on npm. So `packages/t3-contracts` holds a copy of its sources from T3's tag `v0.1.10`, without T3's tests. Its `VERSION` file names the tag and commit.
- `packages/t3-contracts/scripts/sync.sh <tag> [commit]` copies the sources again for a new T3 version. It clones the tag shallowly, runs nothing from it, checks the commit when given one, and swaps the copy in only after its file count matches.
- `bun run typecheck` checks the copy with T3's own compiler options, `exactOptionalPropertyTypes` among them.
- The service imports its types only. `effect` 4.1.3, the version in T3's catalog at that tag, is a dev dependency, so nothing from it reaches the `t3modal` binary. `bun run check:contracts` fails on any value import of the package outside test files. `bun run check:binary` compiles the binary and bundles the proxy, and fails if either holds Effect or the contracts' sources. It looks for the module path comments Bun leaves in an unminified build, and for Effect's `~effect/` keys, which a minified build keeps too. Both checks run in `bun run test`.
- The proxy's tests run against a fake T3 server, `apps/service/src/proxy/fake-t3.ts`, whose answers have these types.

### 10.2 Pairing and auth

**Who can reach the proxy**
- Each machine's proxy listens on `127.0.0.1:<port>`, the port the service gave it at create. A port that is in use is logged, and the other machines' proxies still start.
- `Origin` must be missing, `t3code://app` or `t3code-dev://app`. Any other origin gets 403 `forbidden_origin`, so a web page can't call the proxy.
- `Host` must be `127.0.0.1:<port>` or `localhost:<port>`. Any other host gets 403 `forbidden_host`, which stops a page that points its own DNS name at `127.0.0.1`.
- T3 Code's renderer calls the proxy across origins, so the proxy answers CORS as T3 v0.1.10 does. A preflight gets 204 with T3's allowed methods and headers, without a token or a trip to the machine. Every answer to an allowed origin carries that origin in `Access-Control-Allow-Origin`, plus `Vary: Origin`.

**Pairing**
- T3 Code pairs with the proxy, not the machine. The proxy runs its own small auth server and issues T3 Code its own tokens, as t3boat does.
- The pairing link is `http://127.0.0.1:<port>/pair#token=<code>`. T3 Code cuts the URL back to its root and sends the code in the token exchange, `POST /oauth/token`.
- A code is 32 random bytes in base64url. It works once and lasts 15 minutes. Unused codes live only in memory, so a service restart ends them.
- The exchange answers a proxy token with `expires_in` of 10 years and T3's standard client scopes. A bad, used or expired code gets T3's own 401 `EnvironmentAuthInvalidError`. The log line names the machine and never holds the code.
- The Keychain entry `machine:<id>:proxy-tokens` holds a JSON list of SHA-256 hashes, so a pairing survives a restart and the Keychain never holds a token. Several T3 Code installs can pair with one machine. The proxy compares hashes in constant time, keeps the list in memory after the first read, and serializes writes to the entry.
- `t3modal pair <name> --revoke` removes every token, unused code and unspent ticket of the machine, and closes its open sockets with 1008. Deleting the machine does the same and stops its proxy. A corrupt entry is never overwritten by a pairing. The proxy answers 500 `proxy_tokens_corrupt`, naming `--revoke`, which clears it.

**Routes**
- The descriptor, `GET /.well-known/t3/environment`, and `POST /oauth/token` need no token. The descriptor's `label` becomes the machine's name, which T3 Code shows.
- Every other route needs a valid proxy token as `Bearer`, in any case. Without one, T3's own 401 answers and nothing reaches the machine.
- `POST /api/auth/websocket-ticket/rpc`, `/media` and the bare path answer the proxy's own ticket, which lasts 60 s and opens one socket. An `rpc` ticket opens only `/ws`, a `media` ticket only other paths, and a bare-path ticket either.
- A sleeping or starting machine with a capture gets the capture's answers (§10.4). Without one, it gets 503 `machine_asleep`, whose message says to run `t3modal wake <name>`, or 503 `machine_starting` while a wake runs. A write and the first connect can wake it (§10.4).

**Forwarding**
- The proxy talks to the machine with the upstream token from provisioning, through the machine's connect URL. T3 Code's `Authorization`, `Cookie`, `Origin`, `Host` and hop-by-hop headers stay at the proxy.
- The proxy adds Modal's connect token to every upstream request as the `_modal_connect_token` query parameter. It can't use the `Authorization` header, because T3 uses that header for its own bearer token, and Phase 0 showed T3 then sees no session.
- Modal answers a request that has the token in its query with a `_modal_connect_token` Set-Cookie. #27's real-Modal test saw it on direct calls. The proxy removes it, so T3 Code never holds Modal's token. T3's own cookies pass. It also removes the token from any `Location` or `Content-Location` header. A URL on the machine's own host there becomes relative, so T3 Code follows it to the proxy.
- The proxy passes T3 Code's own query parameters through unchanged. T3's `/ws` answers 426 without `orchestrationProtocol=2`. A request body of 1 MiB or less is kept whole so it can be sent again (§9.4). A larger one streams through, so it never sits whole in the service's memory.
- A 401 from the connect URL whose body isn't T3's `EnvironmentAuthInvalidError` is Modal refusing its token. The proxy then fetches new connect tokens from the controller and sends the request once more (§9.4). T3's own 401 reaches T3 Code unchanged.
- A machine that gives no answer, after the retry and the controller check of §9.4, gets 502 `upstream_unreachable`. Headers that don't come within 10 s count as no answer. A body that streams after them has no deadline. A request whose body is over 1 MiB has no deadline either, because sending it can take longer than 10 s and T3 may take it. Only a refused or dropped connection counts as no answer for it. No answer or log line holds a URL, a token, a ticket or a code.

### 10.3 While the machine is awake

- A WebSocket upgrade on any path needs an unused proxy ticket for that path in `wsTicket`. A socket can't send headers, so the ticket stands in for the proxy token.
- For each socket from T3 Code, the proxy asks T3 for its own ticket of the same use, through the connect URL. A T3 without ticket uses gets asked at the bare path after a 404. Then the proxy opens its own socket to the same path, with T3 Code's other parameters, the connect token and no `frameParts`. T3 then sends each frame whole.
- Frames from T3 Code go to T3 unchanged and in order. Frames that arrive before the upstream socket opens wait for it, up to 1,000 frames or 8 MiB. One more closes T3 Code's socket with 1012.
- Frames from T3 go to T3 Code whole. T3 0.1.10 sends `directEndpoints` in its config, which #27's real-Modal test saw through a connect URL. The proxy removes it at any depth, so T3 Code never bypasses the proxy for an address that changes at every wake. Other frames pass byte for byte.
- When the upstream socket drops, the proxy runs the controller check of §9.4, then closes T3 Code's socket with 1012. T3 Code reconnects about 250 ms later and subscribes again, so the check first lets that reconnect meet the right state. The check gets 5 s, and a check that runs out closes the socket anyway. When T3 Code closes its socket, the proxy closes the upstream one with 1000, whatever code T3 Code used, and runs no check.
- No frame is dropped silently. Each side may hold 8 MiB that hasn't gone out. Past that, toward T3 Code or toward T3, the proxy closes T3 Code's socket with 1012. A frame from T3 Code while the upstream socket is closing is dropped, and that close then closes T3 Code's socket with 1012.
- In Phase 0, a connect URL once gave no answer right after a socket closed. So an upstream open that gets no answer is tried once more after 2 s, unless T3 Code closed meanwhile. The upstream ticket request and the socket's open each have 10 s, and running out counts as no answer. A second no answer runs the controller check of §9.4.
- A Modal 401 to the ticket request or the socket's open fetches new connect tokens and tries once more with a new ticket. Bun's WebSocket client shows only the status of a refused upgrade, never its body. So a 401 on the socket's open counts as Modal's. T3 issued the ticket moments before, so T3 refusing it is close to impossible.
- A Modal 404 to the ticket request or the socket's open runs the controller check. New URLs open the socket there. A T3 without ticket uses answers its own JSON 404, which still means the bare path. Any other refusal isn't tried again.
- A machine that falls asleep between T3 Code's ticket and its socket closes the socket with 1012 and the reason `Machine is asleep. Run "t3modal wake <name>".` A starting machine closes it with `<name> is waking. Try again in a moment.` T3 Code backs off and tries again. A capture answers the socket instead (§10.4).
- The proxy logs what T3 Code calls, to answer open question 15 (§18). Each request logs one line with its method and its path, such as `GET /api/orchestration/threads/:id/bounded`. Each socket logs one line when it closes, listing the RPC methods T3 Code called on it once each, in first-seen order. Pings and acks aren't methods, so T3 Code's ping every 5 s adds nothing. A path keeps only the words of T3's routes and shows every other segment as `:id`. No line holds a query, a payload, a token or an id.
- In Phase 0, an idle WebSocket through a connect URL stayed open for 30 minutes and then answered a ping, so the proxy sends no protocol pings either way. T3 Code sends an RPC ping every 5 s, which flows through. A client that sends nothing for 120 s is dropped.
- The proxy switches T3 Code between the capture and the live machine by closing its socket with 1012 (decision 12 on #30). T3 Code reconnects about 250 ms later and subscribes again with the sequences it holds.
  - A sleep or rollover under a live socket drops the upstream, which closes T3 Code's socket as above. Its reconnect meets the capture once the controller reports `stopped` with a fresh capture.
  - A wake closes every socket the capture answers, once the woken T3 listens. A socket with held calls is skipped, and closes itself once T3 answered them (§10.4). The runtime's `onAwakeChange` tells the proxy when it holds the machine's connect URLs, which the controller reports before T3 may listen. So the capture keeps answering, and the proxy asks for the descriptor through the new URL every 1 s. It closes the capture's sockets once the descriptor names the capture's environment id, or after 60 s. Another wake during the wait starts it again, and a sleep cancels it. That covers `t3modal wake`, a due wake, a wake from another laptop and part B's wakes.
  - The runtime calls each listener in a try/catch, so a listener that throws skips neither the others nor its own update of `state.json`. It logs 1 line naming the machine.

### 10.4 While the machine sleeps

The capture holds the answers to the read calls T3 Code makes when it connects. The decisions on #29 set what it holds and when it counts as fresh. #29 builds the capture, and #30 answers from it.

**What T3 Code calls.** T3 Code v0.1.10's source makes these calls on connect, in order:
1. the descriptor
2. a ticket
3. `subscribeServerConfig`
4. HTTP `GET /api/orchestration/shell`
5. `orchestration.subscribeShell`, `subscribeServerLifecycle`, `subscribeAuthAccess` and `subscribeTerminalMetadata`
6. per thread on view, `orchestration.subscribeThread` and `subscribeVcsStatus`
7. `server.probe` on foreground and network changes

It doesn't call `GET /api/auth/session` for a remote environment. The proxy's call log (§10.3) records a real connect to check this list.

**What the capture holds.** The proxy makes every call itself and doesn't record T3 Code's traffic. It uses HTTP for the descriptor and the shell. For the streams it asks T3 for an `rpc` ticket and opens its own socket with T3 Code's query, `orchestrationProtocol=2` and `clientCapabilities=settingsSecretReferences`. With that capability, T3 sends a saved secret as its reference, and it empties every sensitive value either way. The capture keeps what T3 sent. It sends Effect RPC requests, acks each chunk so T3 sends the next, and interrupts each stream once it has what it needs. Then it closes the socket. A capture holds 7 parts:
1. the descriptor, with T3's own label
2. the first `subscribeServerConfig` item, subscribed with T3 Code's flags `environmentThemes`, `usageLimitSources`, `usageLimitsCommand` and `workspaceSnapshotsOnDemand`, with `directEndpoints` removed at any depth
3. the HTTP shell snapshot, with its `snapshotSequence`
4. the `subscribeServerLifecycle` events up to and including `ready`
5. the first `subscribeAuthAccess` item
6. the first `subscribeTerminalMetadata` item
7. the threads

The first items of the config, auth access and terminal metadata streams must be snapshots, or the capture fails. `server.probe` and `subscribeVcsStatus` aren't captured. The proxy answers the probe with success and keeps git status open with no items.

**Threads.** The capture takes the 10 most recently updated threads that aren't archived, by the shell's `updatedAt`. It fetches them 4 at a time with `orchestration.subscribeThread` and the flags T3 Code v0.1.10 sends on a cold open: `requestCompletionMarker`, `acceptBoundedSnapshot`, `acceptDeferredWork`, `acceptCompactTurnItems`, `acceptCompactIds` and `acceptDedupedBodies`. It keeps each thread's items up to and including `synchronized`, so #30 can replay them as T3 sent them. That is at most about 10 MiB per machine. A thread T3 can't load is left out.

**Time.** The capture gets 20 s from the moment the laptop sees `draining`. The other 6 parts must arrive within it, or the capture fails and saves nothing. Threads still loading at the end are left out, and the capture is saved with the rest. A Modal 401 gets new connect tokens once per capture. Failing to get them, or a second Modal 401, fails the capture. A `Defect` from T3 names no request, so it fails every stream at once. Any other failure fails the capture, because 20 s leaves no room for the proxy's 2 s retry and controller check. A capture never counts as a person's use. Reading the shell or subscribing to a thread adds no `thread.visited` event, which only T3 Code's explicit `thread.visit` command makes, so it can't cancel the drain.

**Storage.** A capture is written to `~/.t3modal/captures/<machineId>.<sequence>.tmp/`, holding `capture.json` and `threads/<threadId>.json`, with each file fsynced. Thread ids are escaped as file names, so none leaves the folder. A commit then moves the old `captures/<machineId>/` aside to `.old`, renames its own `.tmp` folder into its place and deletes `.old`, in one synchronous step that no other read in the service sees halfway. A commit or a discard touches only its own `.tmp` folder. Folders are 0700 and files 0600, with no encryption. Only the newest capture is kept.

Writing a capture first deletes the machine's `.tmp` folders of every sequence, and the `.old` folder when `captures/<machineId>/` exists. So a capture whose folder a newer one deleted can't commit. Its commit throws and changes nothing. A crash between a commit's 2 renames leaves the capture in `.old` alone. `readCapture(stateDir, machineId)` then reads `.old`, and that folder stays until the next commit replaces it. `readCapture` gives #30 the parts, the threads and the sequence, or null when there is no capture or it can't be read whole.

**Privacy.** The capture holds the user's project and thread text. It holds what T3 sends T3 Code, so sensitive settings values are already blank, and an environment value the user didn't mark sensitive stays as T3 sent it. Its log lines name only the machine, the sleep's sequence, the thread count and the bytes. Its errors hold no payload, id, URL or token.

**Fresh capture.** A capture is fresh only when all of these hold:
- the controller reports the machine `stopped`
- `lastSleep.sequence` equals the capture's sequence
- `lastSleep.acked` is true
- `lastSleepOpId` is set

No clocks are compared. t3boat compared the controller's `stoppedAt` with the capture's time, which clock skew can break. Its rule also counted a capture as fresh after a wake, a run and a crash, because Cleanup keeps `lastSleep`. A crash or a takeover ends the sandbox without a sleep and clears `lastSleepOpId`, so the capture goes stale. Freshness is computed when needed and never stored.

**When it runs.** Every drain gets a capture and an ack, in memory, disk and rollover sleeps alike. The runtime starts it the first time it sees the daemon in `draining` with a drain sequence. That is usually the 5 s daemon poll. For `t3modal sleep` and a resize, it is the answer to `POST /drain`. Each sequence gets 1 capture, unless a status with no drain aborts it. That status may be an answer the daemon gave just before the drain, arriving late. So the runtime forgets that sequence, and a later `draining` sighting of it restarts the capture within the first capture's 20 s. A daemon seen only in `quiescing` or later gets none, because it no longer waits. The controller's takeover has no drain, so it leaves the capture stale.

**The ack.** The order is:
1. The capture is written to `.tmp` in full and fsynced.
2. The laptop sends `POST /sleep-ack {sequence}`.
3. The `.tmp` folder replaces the capture, unless the daemon answered 409 `stale_sequence`.

That 409 means a person's use cancelled the drain, so the new capture is discarded and the old one stays. An ack with no answer still commits, because the controller's `lastSleep.acked` decides freshness. A capture that fails or runs out of time sends no ack. The daemon then sleeps after its 30 s wait with `acked: false`, and the capture is stale. An ack ends the daemon's wait at once, so a sleep can be up to 30 s faster.

**Abandoning a capture.** A daemon status with no drain, or with another sequence, aborts the running capture. So do deleting the machine and stopping the service. An aborted capture sends no ack and leaves nothing on disk. `t3modal delete` removes the machine's capture folder. A machine has one capture at a time. A new drain's capture waits until the aborted one settles, and its 20 s still count from when the laptop saw `draining`. A capture aborted while it waits never starts.

**Restarts.** The runtime keeps its drain state in memory only, so a service restart mid-drain has 2 known gaps:
- A restart between the ack and the commit leaves the new capture uncommitted. The controller records the ack, but the capture on disk has the old sequence, so status says stale.
- A restart while the daemon drains starts a new capture with a fresh 20 s. The daemon's 30 s wait started earlier, so it may sleep before that capture acks. The capture is then stale.

**Status.** Freshness is computed for each view from the controller's last answer and the capture's sequence. The runtime reads each machine's sequence once, from `capture.json` alone, and then keeps it from its own commits and deletes. So a view never parses a capture's threads. `t3modal status` shows freshness (§8.2).

**Answering from the capture.** #30's part A answers T3 Code for a machine that sleeps with a fresh capture (decisions 1 to 5 on #30). The rules follow T3 v0.1.10's own resume rules in `apps/server/src/ws.ts`, so T3 Code can't tell the capture from a machine with nothing new.
- **Which capture.** The proxy asks the runtime's `captureState` on each call. It gives the freshness and sequence from memory, so no call reads a file. The proxy reads the capture with `readCapture` once per sequence. It lets the capture go when the runtime no longer knows one and when the last socket it answers closes. So a connect after a sleep parses up to about 10 MiB once, synchronously. A fresh capture and a stale one both answer, while the machine sleeps and while it wakes. A stale one also starts a refresh wake, below. With no capture, the machine answers 503 `machine_asleep`, or 1012 with the asleep reason.
- **HTTP.** The descriptor answers with the machine's name as its label and no asleep marker. Tickets are issued. `GET /api/orchestration/shell` answers the captured shell, or `{resumable: true}` when `resumeFrom` equals its `snapshotSequence`, whatever omit flags T3 Code sends. Every other request answers 503 `machine_asleep`, including the bounded thread snapshot. T3 Code then counts the thread as unavailable over HTTP and subscribes on the socket, which the capture answers.
- **The socket.** It speaks Effect RPC as T3 does. A stream sends one item per chunk, and the next waits for T3 Code's ack. An interrupt ends a stream. A ping gets a pong, since T3 Code drops a socket that sends nothing for 15 s.
  - `subscribeServerConfig`, `subscribeServerLifecycle`, `subscribeAuthAccess` and `subscribeTerminalMetadata` send their captured items and stay open with nothing more.
  - `server.probe` answers success with an empty object.
  - `orchestration.subscribeShell` with no cursor sends the captured shell and `synchronized`. A cursor at the shell's `snapshotSequence` gets only `synchronized`. Any other cursor gets `snapshot-required` and an end, when T3 Code asked with `httpSnapshotFallback`, and the shell and `synchronized` otherwise.
  - `orchestration.subscribeThread` for a captured thread sends its captured items. A cursor at the thread's `snapshotSequence` gets only `synchronized`. `synchronized` goes only to a subscribe that asked for `requestCompletionMarker`. T3 Code v0.1.10's desktop app sends every `accept*` flag the capture used, on cold and warm opens alike. A subscribe that lacks one of them needs the machine, since it can't read the captured items.
  - `thread.visit` answers `{sequence}` with the shell's `snapshotSequence`, and is dropped.
  - Every other stream, such as `subscribeVcsStatus`, stays open with no items.
  - A call that needs the machine is one part B wakes it for. These are every `orchestration.dispatchCommand` but `thread.visit`, `orchestration.subscribeThread` for a thread the capture can't serve, and these methods from T3 v0.1.10's `rpc.ts`: `orchestration.launchThread`, `projects.mutate`, `server.updateSettings`, `assets.persistChatAttachments`, `terminal.open`, `terminal.write`, `terminal.resize`, `terminal.clear` and `terminal.close`.
  - Every other call is refused and never wakes the machine, such as `orchestration.getTurnItem`, the `pullRequests` reads and `orchestration.searchThreadStream`. A method that is new in a later T3 is refused too, so it can't wake a machine.
  - A refusal answers in the request's own exit and keeps the socket up. A command fails with T3's `OrchestrationV2DispatchCommandError`, and any other call with a defect of `{name, message}`. T3 Code shows the message of either in the thread. The message is the 503's, naming `t3modal wake <name>`.
  - `terminal.attach` and `terminal.observe` stay refused. T3 Code v0.1.10 keeps each thread's terminal drawer open or shut in `localStorage`. A thread whose drawer was open mounts its terminal when it opens, which subscribes to `attach` with no click. So waking for it would wake the machine on a read. `terminal.open` comes only from a person's action, so it wakes.
- **Logs.** A refusal writes no log line, so a thread subscribe T3 Code retries every 250 ms adds none. The call log still writes 1 line per socket (§10.3). No line holds the capture's text.

**Calls that wake the machine.** #30's part B holds a call that needs the machine while it wakes the machine, then sends it on (decisions 1 to 8 on #30). The code is in `proxy/wake.ts` and `proxy/replay-socket.ts`.
- **One wake.** Each machine's proxy runs 1 wake at a time, and every held call joins it. It calls the runtime's `wake` without force, so wakes that race with the CLI, the timer or another laptop merge in `MachineRuntime.wake`. A machine in `stopping` waits for `stopped`, then wakes.
- **Deadlines.** A send, `message.dispatch`, may wait 50 s, under T3 Code's 60 s. Every other call may wait 90 s. The time runs from the call's arrival until its frame goes on the upstream socket, so the upstream ticket and the socket's open count too. A call still waiting at its deadline answers `wake_failed` and is never sent, since T3 Code has given up on it and a later resend would make a duplicate. The wake runs on, and the later held calls still go. Once a call went upstream, T3's answer passes back whenever it comes. T3 answers a send at once, since it queues the command.
- **Answers.** A wake the budget refuses answers `budget_exceeded`: `<name> didn't wake.`, the budget sentence, then `Run "t3modal wake <name> --force" to override.` The proxy never forces a wake. A wake that fails answers `wake_failed`: `<name> failed to wake. Run "t3modal status <name>" to see why.` A call past its deadline answers `wake_failed`: `<name> didn't wake within 50 s.` or `90 s`, and the same sentence. Over RPC these go in the call's exit as above, with the defect named `BudgetExceededError` or `WakeFailedError`. Over HTTP, `budget_exceeded` answers 402 and `wake_failed` 503.
- **After the wake.** The proxy calls the daemon's `POST /activity` once. Then the socket opens 1 upstream socket and sends the held calls in order, each after the previous one's exit, with T3 Code's own request ids. The upstream socket serves only this client, so the ids can't clash. T3's chunks and exits for those ids pass back, and T3 Code's acks and interrupts for them go upstream. A call that needs the machine and arrives meanwhile joins the end of the queue. The capture keeps answering reads until the last exit is back. Then the socket closes with 1012, and T3 Code reconnects to the live machine.
- **Held streams.** A held stream, such as `subscribeThread` for a thread the capture lacks, isn't sent on. The 1012 close answers it, since T3 Code subscribes again after it reconnects.
- **Failures.** An interrupt of a held call answers `Interrupt` and sends nothing. An upstream socket that fails to open answers each held call `wake_failed` and closes with 1012. One that drops answers `wake_failed` only to the calls still held, and closes with 1012. A call already sent gets no answer, since T3 may have taken it. T3 Code counts the close as a lost socket and resends it with the same `commandId`, up to 2 times, and T3 answers from its receipt. A `wake_failed` there would put the draft back, and the person's resend would send the message twice. T3 Code closing its socket drops its held calls, and the wake runs on.
- **HTTP.** POST, PUT and DELETE outside `/api/auth/` hold for 90 s, then go through the normal forwarding. A body of 1 MiB or less is kept for the wait. A larger one answers 503 `machine_asleep` and wakes nothing. A write whose client gave up during the wait is dropped and never forwarded. Reads stay 503, and auth writes never wake.
- **Logs.** A wake writes 1 line naming the machine and the first call, such as `waking box for orchestration.dispatchCommand message.dispatch` or `waking box for POST /api/projects/:id/mutate`. A call that joins a refresh wake writes `<call> joined box's refresh wake`. A failure logs only the error's name. There is no notification.

**The refresh wake.** A stale or missing capture refreshes itself (decisions 9 to 11 on #30).
- The first descriptor request or RPC socket to a sleeping machine whose capture isn't fresh starts a refresh wake. With a stale capture, T3 Code gets the capture meanwhile. With none, every call answers 503 `machine_starting` until the machine is up.
- A refresh wake doesn't call `POST /activity`. A call that joins it makes it a call wake, which does, and has no refresh sleep.
- 30 s after the refresh wake ends, the proxy calls the runtime's `refreshSleep`. It leaves the machine awake when the runtime called `POST /activity` for it since the refresh wake started, as a `t3modal wake` or a send that joined it does. Otherwise it reads the daemon's status and sleeps the machine in the default mode only if `busy`, `agentsUnknown`, `workingThreads` and `workingSubagents` show no work, and `idleSecs` covers the whole time since the wake ended. The daemon floors `idleSecs`, so 1 s of slack is allowed. A proxy that stops during a refresh wake schedules no sleep. The sleep's drain leaves a fresh capture. It is tried once. A refused or failed one leaves the machine to the daemon's own idle rule.
- A machine gets at most 1 refresh wake per 30 minutes, and a refresh wake is never forced. Inside that window, a stale capture answers as it is, and no capture answers 503 `machine_asleep`. After a refresh wake the budget refused, no capture answers 402 `budget_exceeded` for the rest of the window.
- The refresh state lives in the proxy's memory only. A restart allows 1 more refresh wake, and loses a pending refresh sleep. The daemon's idle rule then sleeps the machine, after about 5 idle minutes and up to 1 hour of standby.

Opening T3 Code therefore doesn't wake a machine whose capture is fresh, and sending a message does. A stale or missing capture costs at most 1 short wake per 30 minutes.

---

## 11. Agent sign-in

### 11.1 How t3boat does it, and why it doesn't carry over

t3boat runs `claude auth login` on the machine with `boat exec`. It catches the sign-in URL with a `$BROWSER` script, forwards the URL's localhost callback port with `boat forward`, and opens the URL on the laptop. Modal has no port forwarding. Tunnel ports must be chosen at create, and Claude's callback port is random.

### 11.2 Providers in v1

| Provider | Default | How it works | Fallback |
|---|---|---|---|
| Claude Code | `claude setup-token` on the laptop, shared by all machines | `t3modal accounts claude` runs `claude setup-token` on the laptop with the user's terminal attached, where its localhost callback works. Claude Code prints a token for the user's subscription, valid about a year. The CLI then asks the user to paste it, with echo off. The service sends it to `PUT /credentials/claude` as `CLAUDE_CODE_OAUTH_TOKEN` | Code paste on one machine |

The CLI asks for a paste because `claude setup-token` draws a terminal interface. Reading the token from its output would mean parsing text with ANSI codes and wrapped lines. The command is interactive only, and it exits 1 when stdin isn't a terminal. The paste must start with `sk-ant-`, have at least 40 characters and hold only printable ASCII with no spaces. A paste with a line break is refused, because the token was cut in two. The CLI checks that the service is running before it starts the sign-in. It sends the token to the local API's `PUT /accounts/claude` in the request body, so the token never goes in an argument list. Neither the service nor the CLI logs it, and their error messages remove it.

Phase 0 confirmed the default. With only `CLAUDE_CODE_OAUTH_TOKEN` set, T3 showed Claude as authenticated, and a thread answered 2.6 s after the message. The token can only make model requests. It can't start Remote Control sessions or fetch claude.ai connectors.

**Claude Code code paste.** `t3modal accounts claude --machine <name>` calls the daemon's `/login/start`. The daemon runs `claude auth login` under `script`, so it has a terminal, with `$BROWSER` set to a script that writes the URL to a file. The service opens the URL. After approval, the browser shows a code. The user pastes it into the CLI, and the daemon types it into the waiting login with `/login/input`. Claude's docs describe a "Paste code here if prompted" step. Phase 2 tests that it appears when nothing answers on the localhost port. If it doesn't, the fallback is an Anthropic API key, shared by all machines.

Copying the laptop's own Claude login is rejected. On macOS it lives in the Keychain, and two devices sharing one refresh token can sign each other out.

**Antigravity is not in v1.** In Phase 0, T3's Google sign-in for Antigravity failed on a Modal machine. The `antigravity` binary refuses to call T3's browser helper without a display. Debian's `xdg-open` then fails on T3's shell-quoted `BROWSER` command. With both worked around, T3 Code still showed no sign-in link. These look like T3 bugs on a Linux machine with no screen. Antigravity can come back later, through a fixed T3 or a Gemini API key, which nobody has tested yet.

### 11.3 Credential modes on the machine

At each boot, `init.sh` applies each account's mode:
- **All machines.** It exports the Secret's variables to T3.
- **This machine.** It doesn't export them, so the machine's own sign-in on disk applies.

The controller attaches every credential Secret that exists when it creates a sandbox. `init.sh` unsets every variable except `CLAUDE_CODE_OAUTH_TOKEN` and `GH_TOKEN` before it starts T3, so T3 gets the tokens and nothing else from the sandbox's environment. It handles variable names only, so no value reaches a command line. A `PUT /credentials/{kind}` deletes the Secret and creates it again, so the Secret's creation time is the time it was set. This leaves 2 races, both rare with one user:
- A machine created or woken while a `PUT` or `DELETE` runs can start without the credential. If the Secret disappears between the controller listing it and Modal attaching it, the controller lists the Secrets again and tries the same image once more. A second miss fails the operation and keeps every image (§6.6). Waking the machine again fixes both.
- Of 2 `PUT`s at once, the second can fail with 500 and leave the first one's value. Sending it again fixes it. #16 builds "all machines" for Claude Code. "This machine" mode is #32.

After a change, the daemon asks T3 to refresh its providers with `server.refreshProviders`.

---

## 12. GitHub access

### 12.1 How t3boat does it

Boat signs every sandbox in to GitHub with the account linked to the user's Boat account. It sets up `gh` as git's credential helper and renews the login at each resume. Modal does nothing with GitHub, so a new machine can't clone a private repo, push, or open a pull request, and it has no commit name or email.

### 12.2 Design

| Method | Mode | How it works | Access |
|---|---|---|---|
| Fine-grained personal access token | All machines, **default** | The user creates a token on GitHub for chosen repos and pastes it into `t3modal accounts github`. It goes to `PUT /credentials/github` as `GH_TOKEN` | Only the chosen repos and permissions |
| This laptop's `gh` login | All machines | With the user's consent, the service runs `gh auth token` and stores the result the same way | Usually every repo the user can reach |
| Device code on one machine | This machine | The daemon runs `gh auth login --web --git-protocol https`. The CLI shows the code and opens github.com/login/device | What the user approves |

The fine-grained token needs these permissions:
- Contents: read and write
- Pull requests: read and write
- Metadata: read
- Workflows: read and write, only if agents edit `.github/workflows`
- Actions and Commit statuses: read, for CI status in T3

GitHub reports a token's expiry date in each API response, in the `github-authentication-token-expiration` header. When `t3modal accounts github` stores a token, the service calls GitHub's `GET /user` with it and saves only that expiry, as `githubTokenExpiresAt` in `state.json`. The laptop never keeps the token. A token with no expiry, such as a `gh` login, clears the saved value. The service checks the saved expiry at start and every 24 hours after. It notifies the user once when 7 days or less are left, and once more when the token has expired (§8.4). The service stores the token before it saves the expiry. If the save fails, the CLI says the token is stored and asks the user to run the command again. Some organizations must approve fine-grained tokens.

`t3modal accounts github [--git-identity github|laptop]` is interactive only, and it exits 1 when stdin isn't a terminal. It asks for a pasted token with echo off. An empty answer asks "Read this laptop's GitHub login with gh auth token? [y/N]", and only `y` or `yes` runs `gh auth token`, with its output on a pipe. `gh` runs without `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN`, because `gh` would print one of those instead of the laptop's own login. Both tokens must start with `github_pat_`, `ghp_`, `gho_`, `ghu_` or `ghs_`, have at least 36 characters and hold only printable ASCII with no spaces. The CLI and the local API's `PUT /accounts/github` both check this. A token GitHub refuses with 401 stores nothing. The GitHub API base URL is fixed to `https://api.github.com`. No environment variable or flag changes it, so a token can't be sent to another host. The service doesn't follow a redirect from GitHub, because the redirect would carry the token to its target. With `--git-identity laptop`, the CLI reads `git config --global user.name` and `user.email` before it asks for the token. If either is missing, it stores nothing. The controller checks the name and the email.

At every boot, `init.sh` runs `gh auth setup-git` as `t3`, so git asks `gh` for credentials. It runs it even with no `GH_TOKEN`, so a stored `gh` login gets the helper too. `gh` runs in t3's home with no stdin. Its environment holds `GH_TOKEN` and no other secret. It gets 10 seconds, because the daemon starts after it and a wake fails if the daemon doesn't answer within 60 seconds. The image's `gh` 2.23 refuses when no GitHub host is logged in. A refusal or a timeout logs one line to `supervisor.log`, and the boot goes on. In "all machines" mode it exports `GH_TOKEN` to T3. #32 must skip that export in "this machine" mode, because `GH_TOKEN` overrides a stored `gh` login.

`t3modal accounts github` also works out the commit name and email and stores them in the `t3modal-github` Secret next to the token. The Secret's keys are `GH_TOKEN`, `GIT_USER_NAME` and `GIT_USER_EMAIL`, and all 3 are required. They aren't `GIT_AUTHOR_NAME` or the other variables git reads itself, because those would outrank a `git config --global` in any git process that inherits them. The name is 1 to 256 characters with no control characters, C1 included, and no `<` or `>`. It needs 1 character that git 2.39, the image's, doesn't strip from the ends of a name: anything but spaces and `. , : ; " \ '`. Git refuses to commit with a name it strips to nothing. The email is 1 to 256 printable ASCII characters with no spaces, `<` or `>`. The cap keeps a pasted file out of `/etc/gitconfig`. By default they come from the GitHub profile, with the noreply address `<id>+<login>@users.noreply.github.com`. A profile name that fails the name rule is replaced by the login. The service's `gitNameIsValid` mirrors the controller's rule. If the controller still refuses the profile identity, the CLI suggests `--git-identity laptop`. The user can choose the laptop's `git config --global` values instead. At every boot, `init.sh` writes them to the system git config, `/etc/gitconfig`, so every machine follows the current account. A `git config --global` that the user sets inside a machine takes priority and survives boots. Without the Secret, `init.sh` writes the image's placeholder `t3modal <t3modal@localhost>` back. A sleep saves `/etc/gitconfig` with the rest of the disk, so without that step a machine would keep the identity of a GitHub account that was removed. The name and email go in `git config --replace-all`'s arguments after `--`, because they aren't secrets. The token never does. `--replace-all` also fixes a key set twice, which a plain `git config` refuses with exit 5. A `git config` that fails logs one line, and the boot goes on.

Rejected:
- **A GitHub App.** It needs a server holding the app's private key.
- **SSH deploy keys.** Each covers one repo and can't open pull requests.

Commit signing is out of scope for v1.

---

## 13. Sizes, costs and budget

Modal's sandbox rates are $0.00003942 per CPU core per second and $0.00000667 per GiB of memory per second. Modal bills the larger of request and use.

Phase 0 chose **mode B, small requests with limits**. Every size requests 0.25 cores and 1 GiB, with these limits:

| Size | Limit | About $ per hour at full use |
|---|---|---|
| small | 2 cores, 4 GiB | 0.38 |
| default | 4 cores, 8 GiB | 0.76 |
| large | 8 cores, 16 GiB | 1.52 |

Modal guarantees only the request, so a busy host may give a machine less than its limit. Phase 0 got the full 4 cores in one test. If agents report slow builds, the request is one number to raise.

A machine pays its full limit only while it uses it. An agent spends most of a turn waiting for the model's API. A machine averaging 0.3 cores and 2 GiB in use costs about $0.09 an hour. Standby costs about $0.06 an hour. A Modal core is 2 virtual CPUs.

The rejected mode A requested a fixed size, such as 2 cores and 8 GiB for $0.48 an hour, whether used or not.

The $20 default budget buys about 200 awake hours at that average. Starter includes $30 of credits a month, so the default budget stays inside them.

Costs come from `app.sandboxes.stats` grouped by the `t3modal` tag, which Phase 0 matched against the expected cost to within $0.0001 (§6.4). The budget counts gross sandbox cost only (§6.5).

Snapshot storage has no published price. Modal's pricing page lists only compute and Volumes at $0.09 per GiB a month, and it doesn't tie Volumes to snapshots. In #34, the workspace's daily billing report showed only CPU, Memory, Network Egress and GPU lines over 30 days. Those days included Phase 0's snapshots. No row named storage, snapshots or images. So `t3modal status` shows no storage cost. The workspace's usage page itself was not checked. The controller saves images with `ttl=None`, so they never expire, and storage grows with each machine's image count until the controller deletes old images.

The timer function sets no `scaledown_window`, so it keeps Modal's default of 60 seconds. It runs every minute, so its container may never scale down. Kept warm all month at Modal's smallest function size of 0.125 cores and 128 MiB, it would cost about $15 a month. A container that scales down after each run of about 3 seconds would cost about $0.75. #34 could not measure this, because the real controller wasn't deployed in the test workspace. `t3modal status` now reports the real figure, and this issue changes nothing about it.

---

## 14. Setup: `t3modal setup`

`t3modal setup` isn't built yet (#25). The README lists the manual steps that stand in for it.

Building: `bun build --compile` produces one `t3modal` binary with the controller source and sandbox scripts embedded. For a personal install, the user clones the repo, builds and runs `t3modal setup`. Upgrading means pulling, building and running `t3modal setup` again.

Steps, each skipped if already done:
1. **Python environment.** Create `~/.t3modal/venv` and install a pinned `modal` version with hash checking: `uv pip install --require-hashes -r requirements.lock`, or `python3 -m venv` and pip if `uv` is missing. The service never uses a global `modal`.
2. **Modal sign-in.** If `modal profile current` succeeds, skip. Otherwise run `modal token new`, which opens the browser and finishes by itself. Use the `main` environment unless the user picks another.
3. **Controller.** Create the Secrets and the Volume if absent, deploy the controller, read its URL, check `GET /version`, and store the URL and admin token.
4. **Service.** Write and load the launchd agent. Create the local API token.
5. **T3 Code.** Check that T3 Code's desktop app is installed and read its version, which pins the T3 version on machines.
6. **Accounts and budget.** Ask for GitHub and Claude Code (§11, §12) and confirm the $20 budget. All of these can be skipped and set later.

---

## 15. Security model

### 15.1 What is exposed, and how it is protected

| Exposed thing | Who can reach it | Protection |
|---|---|---|
| T3, port 3773 | Anyone with the connect URL and its token | Modal answers 401 to any request without the connect token. Behind it, T3's own pairing and bearer tokens. The sandbox opens no public tunnel |
| Daemon, port 3774 | Anyone with the connect URL and its token | Modal's connect token, then the machine secret, 256 bits, compared in constant time. A fixed list of operations. A lockout after repeated failures. No arbitrary commands in release builds |
| Controller API | Anyone with the URL | The admin token for laptop calls. Signed requests with timestamp and nonce for daemon calls. A machine secret works only for that machine's sleep, heartbeat and operations |
| Local API and MCP server | Programs on the laptop | Bound to `127.0.0.1`. A token file with mode 0600. Requests with a browser `Origin`, or a `Host` other than the loopback address and port, are rejected |
| Proxy ports | Programs on the laptop | Bound to `127.0.0.1`. T3 Code must pair, and the proxy checks its tokens |
| Laptop secrets | The local user | The Keychain (§8.5) |
| Snapshots | The user's Modal workspace | They contain repos and on-disk credentials. Deleting a machine deletes its images. A memory snapshot expires 7 days after its chain began, since Modal SDK 1.6.4 can't delete one |

### 15.2 Code running on a machine

Agents on a machine can read everything on it, and text in a repo could mislead an agent into misusing what it reads. That includes the Secrets in its environment, the GitHub token, the Claude token, the machine secret and its T3 tokens. Agents need these credentials to work, so this risk can't be removed. t3modal limits what a leaked credential can do:
- **GitHub.** The fine-grained token reaches only the chosen repos.
- **Other machines.** The machine secret works only for its own machine. "This machine" mode for every account isolates machines completely.
- **Billing.** A machine secret can't wake machines or override the budget. The controller limits `wakeAfter` to one per 10 minutes per machine, and due wakes to one per 15 minutes per machine. The budget caps the month.
- **Workspace.** The admin token and the Modal login never reach a machine.

Inside a machine, the user `t3` has passwordless sudo and can run Docker. The VM is the security boundary, not the user account.

### 15.3 Supply chain

- The controller source and sandbox scripts are compiled into the `t3modal` binary.
- The `modal` package is pinned and checked against hashes. `bun.lock` pins the TypeScript dependencies.
- The base image pins Node, T3 and Claude Code per release.
- Tokens never appear on command lines or in logs. They travel in environment variables or HTTPS bodies. The daemon and the service remove anything that looks like a token from log lines.

---

## 16. Work plan

### Phase 0: experiments, 3 to 4 days

Done on 2026-11-19. Throwaway scripts in `experiments/phase-0/` ran 8 experiments against the user's Starter workspace for under $1. The reading is in `docs/phase-0-research.md` and the measurements are in `docs/phase-0-findings.md`. Phase 0 chose sizing mode B, memory sleeps on, the VM runtime for every machine and connect-token URLs, and moved Antigravity to later. The grilling round on 2026-11-19 settled the decisions that followed (§19). §18 lists what is still open.

### Phase 1: repository and controller, 5 to 6 days

- A Bun workspace with `apps/service`, `apps/daemon`, `packages/shared` and `modal/controller` (§20).
- The controller: the API (§6.3), operations, state and lease, disk and memory sleeps, wake fallbacks, image cleanup, the timer, credentials, usage, budget, rate limits and signed requests.
- Tests: `pytest` on pure logic, and an opt-in real-Modal suite (`T3MODAL_IT=1`).
- Done when a full cycle runs through curl alone: create, sleep, a timer-triggered due wake, a memory sleep and restore, a budget block, and cleanup of an orphaned sandbox.

### Phase 2: the sandbox, 5 to 6 days

- The base image, `init.sh` and the daemon, including provisioning: idle logic, standby, quiesce, database backup, heartbeat, rollover, Claude Code code paste, GitHub device code, `.env` writes and command recording.
- Done when, in a sandbox created by the controller:
  - T3 answers through its connect URL, and Modal turns away requests without the token.
  - The daemon reports idle and busy correctly.
  - A database restored from the backup passes `PRAGMA integrity_check`.
  - Claude Code code paste finishes.
  - `dockerd` runs after boot, and `docker run hello-world` works as `t3`.

### Phase 3: laptop service core and CLI, 6 to 8 days

- The `Cloud` interface and controller client with operation polling and typed errors.
- The machine runtime (§9), state file, Keychain, launchd agent, local API, CLI and `t3modal setup` (§14).
- Done when `t3modal setup` works on a clean Mac, and `t3modal create`, `wake`, `sleep`, `resize` and `delete` work against Modal.

### Phase 4: proxy, pairing and capture, 8 to 10 days

- WebSocket forwarding, pairing and auth, `directEndpoints` removal, capture refresh and freshness, answering from the capture, holding and forwarding calls that wake the machine (§10). Modal's error answers and token refresh (§9.4), and removing Modal's token cookie.
- Done when a user can:
  - pair a machine with T3 Code and chat;
  - close the laptop in the middle of a turn and reopen it later, to find the turn finished and the machine asleep;
  - quit and reopen T3 Code without waking the machine;
  - send a message that wakes it.

### Phase 5: accounts, projects, MCP, notifications, 5 to 6 days

- GitHub and Claude Code accounts (§11, §12), projects and `.env` files, the MCP server, notifications, costs and the budget in the CLI.
- Done when every v1 goal in §1 works.

### Phase 6: hardening and docs, 3 to 4 days

- Failure injection for every row in §6.6.
- A rollover test that backdates the machine's start time, rather than a test build with a 30-minute limit. Real Modal sandboxes still take 24 hours to time out, so the test checks the daemon's and the timer's rollover against a backdated `startedAt`.
- README with a cost warning and credit to t3boat. `docs/architecture.md`.

The total is about 7 to 9 weeks for one engineer. Phases 1 and 2 can run in parallel.

---

## 17. Testing

- **Laptop service.** `bun test`. The machine runtime runs against a fake `Cloud`: racing wakes, a sleep during a wake, use during `quiescing` and `stopping`, capture freshness, the budget block and each failure in §6.6. The proxy is tested against a fake T3 server built from T3's types.
- **Daemon.** `node --test`, because the daemon runs on Node. A fake T3, made of an HTTP shell endpoint and a SQLite fixture, and a fake controller. Tests cover idle decisions, standby, drain and acknowledgement, quiesce failures, backup and restore, rollover timing with an injected clock, the authentication lockout and the code paste flow.
- **Controller.** `pytest` for state transitions, cost math, due-wake selection, budget, rate limits and request signing. The real-Modal suite is opt-in and ends everything tagged `t3modal-it` on teardown.
- **Security.** Every daemon, controller and local API endpoint rejects missing, wrong, replayed and other-machine credentials. The local API rejects browser origins.
- **Manual acceptance checklist:**
  - A turn finishes with the laptop closed.
  - A scheduled automation runs while the laptop is off.
  - Reopening T3 Code doesn't wake a sleeping machine.
  - A private repo clones.
  - Claude Code signs in, in both modes.
  - Docker runs a container on a machine, and its images survive a disk sleep.
  - Resize works while idle and while working.
  - Delete works while working.
  - A rollover completes.
  - A memory restore keeps a running dev server.
  - The budget blocks a wake, and `--force` overrides it.

---

## 18. Phase 0 answers and open questions

Phase 0 answered 15 of the 21 questions, Phase 1 answered Q11, and Phase 2 answered Q2 and Q21. [docs/phase-0-findings.md](docs/phase-0-findings.md) has the Phase 0 measurements, and the sections above use them.

| # | Question | Answer |
|---|---|---|
| 1 | Snapshot time with 5 to 20 GB of changes | 9 s for 5 GB, 15 s for 20 GB, 199 s for 200,000 small files. File count sets the time |
| 3 | Do long snapshot chains slow down or break? | No. 50 generations, with older images deleted, booted faster at the end |
| 5 | Memory snapshots with T3, disk snapshots on VM, the timeout after a restore | All work. Processes keep their PIDs. A restore gets a new full timeout |
| 6 | `(request, limit)` pairs and CPU above the request | Both work. 4.00 cores used with a 0.25-core request. A Modal core is 2 vCPUs |
| 7 | Do WebSockets through a connect URL survive long idle periods? | Yes. One stayed open for 30 minutes with no traffic, then answered a ping |
| 8 | What an ended sandbox's tunnel answers | Nothing. The connection closes with no HTTP answer |
| 9 | `/proc/stat`, cgroup stats, `node:sqlite`, `script`, `sudo`, Docker | All work on `runtime="vm"`. `sudo`, Docker and cgroup stats fail on the default runtime |
| 10 | `t3 serve` without systemd | Works as user `t3`. Needs both `--host` and `--port` |
| 12 | Billed usage per tag | `app.sandboxes.stats(group_by_tags=...)` matched the expected cost. Per-sandbox stats are refused on Starter |
| 13 | Claude Code with only `CLAUDE_CODE_OAUTH_TOKEN` | T3 shows Claude as authenticated, and threads work |
| 14 | Antigravity's Google sign-in on a machine | Fails. Antigravity moves to later (§11.2) |
| 16 | Connect tokens with T3 | HTTP and WebSocket work with the token as a query parameter. The `Authorization` header collides with T3's bearer |
| 17 | Starter limits | $30 of credits a month, 100 containers, 5 deployed crons, 1 day of logs |
| 18 | How long a connect token lasts, and tokens for two ports | Tokens for 3773 and 3774 work at once, each on its own URL. A second token for a port leaves the first valid. Every token still worked at 90 minutes. Longer is untested |
| 19 | What an ended sandbox's connect URL answers | 404 "Sandbox not found" within 2 s |
| 11 | The controller's cold start with FastAPI loaded | 2.6 s, 3.1 s, 5.5 s, 6.7 s and 17.9 s for the first request after a deploy in 5 runs, 0.2 to 0.3 s warm. Measured in #7 and #8. Fast enough that no container stays warm. Watch the slow outlier |
| 2 | Read speed after a memory restore, and on a second read after a fresh boot | Measured in #20 with a 256 MiB random file whose guest page caches were dropped before sleep. After a memory restore, read speed was 771.8 MiB/s on the 1st read, 1550.6 MiB/s on the 2nd read, and 1417.5 MiB/s after dropping guest caches. After a fresh boot, read speed was 17.8 MiB/s on the 1st read, 376.8 MiB/s on the 2nd read, and 372.4 MiB/s after dropping guest caches. Memory restores avoid lazy image fetches, and fetched blocks stay fast on later reads after a fresh boot |
| 21 | Does Docker's data survive a memory sleep and a disk sleep? | Yes. Measured in #20 with a local Docker image imported into `dockerd`. The image and its layer contents survived both a memory sleep and a disk sleep |

Still open:

| # | Question | Needed by | If the answer is bad |
|---|---|---|---|
| 4 | What snapshot storage costs. Modal publishes no price. #34 found no storage line in the daily billing report over 30 days that included Phase 0's snapshots. The usage page itself was not checked (§13) | §13, Phase 3 | Fewer images, shown in costs |
| 15 | Every call T3 Code makes on connect, from a recorded session | §10.4, Phase 4 | Wake on any call the capture lacks |
| 20 | Does Claude's sign-in show the "Paste code here" step when nothing answers on its localhost port? | §11.2, Phase 2 | An Anthropic API key as the fallback |

---

## 19. Decisions

Settled in the design review on 2026-11-18. Phase 0 revised 14 and added 16:

| # | Decision | Record |
|---|---|---|
| 1 | Build our own code. Use t3boat only as a reference | ADR 0001 |
| 2 | TypeScript for the laptop service, CLI, MCP server and daemon. Python for the controller | ADR 0002 |
| 3 | A personal tool first. macOS only in v1 | §1 |
| 4 | Phase 0 runs before any product code | §16 |
| 5 | Snapshots of the whole disk | §4.1 |
| 6 | Memory sleeps, behind a setting. Decision 24 sets the default | §4.4 |
| 7 | Standby after 5 idle minutes, for 1 hour | §4.4 |
| 8 | Rerun recorded commands after a fresh boot | §4.4 |
| 9 | One localhost port per machine. v1 captures only T3 Code's startup reads | §10 |
| 10 | A background service with a CLI and MCP server in v1. The Tauri tray comes later | §8 |
| 11 | Laptop secrets in the Keychain | §8.5 |
| 12 | Installed with `bun build --compile` and `t3modal setup` with launchd | §14 |
| 13 | A $20 monthly budget by default. Warn at 80%, block new wakes at 100%, `--force` overrides | §6.5 |
| 14 | Providers in v1: Claude Code only. Antigravity, Codex and OpenCode later | §11 |
| 15 | Claude Code: `claude setup-token` for all machines, code paste per machine as the fallback. No relay | §11 |
| 16 | Antigravity leaves v1 after its Google sign-in failed in Phase 0 | §11.2 |
| 17 | GitHub: a fine-grained token for all machines | §12 |
| 18 | T3 Connect and the early wake come later | §1 |
| 19 | The controller's timer runs every minute | §6.4 |
| 20 | No marketing website in v1 | §1 |

Settled by Phase 0 on 2026-11-18 and checked in the grilling round on 2026-11-19:

| # | Decision | Record |
|---|---|---|
| 21 | Every machine runs on `runtime="vm"`, with no fallback | ADR 0004 |
| 22 | Connect-token URLs replace public tunnels. The token goes in a query parameter, with one token per port | ADR 0003 |
| 23 | Sizing mode B. Every size requests 0.25 cores and 1 GiB, with limits by size. If builds are slow, raise the request | §13 |
| 24 | Memory sleeps ship on. The Modal SDK is pinned, and any error falls back to a disk sleep or fresh boot | §4.4 |
| 25 | Docker is supported. `init.sh` starts `dockerd` at boot | §7.1, §7.2 |
| 26 | Costs come from per-tag stats, summed hourly per machine | §6.4 |
| 27 | Pairing prints a link for the user to paste into T3 Code. It lasts 15 minutes. No deep link in v1 | §9.1 |
| 28 | Each machine has a git identity from its first boot. `init.sh` writes it from the GitHub Secret to `/etc/gitconfig` at every boot | §7.2, §12.2 |

Settled in the grilling round on 2026-11-19:

| # | Decision | Record |
|---|---|---|
| 29 | The budget counts gross sandbox cost. Unreported hours use the machine's 7-day average, or $0.10 an hour for a new machine | §6.5 |
| 30 | The controller keeps connect tokens and refreshes them after a 401. The laptop keeps them in memory only | ADR 0003, §8.5 |
| 31 | The proxy tells 404 "Sandbox not found", 401 and no answer apart | §9.4 |
| 32 | No WebSocket keepalive pings. After a drop, the proxy closes T3 Code's socket with 1012 so it reconnects | §10.3 |
| 33 | The proxy removes Modal's token cookie | §10.2 |

---

## 20. Repository layout

```
t3-modal/
├─ implementation.md            # this file
├─ GLOSSARY.md                  # project vocabulary
├─ CLAUDE.md                    # agent instructions
├─ README.md, LICENSE           # MIT; README credits t3boat
├─ package.json, bun.lock       # Bun workspaces
├─ docs/
│  ├─ adr/                      # architecture decisions
│  ├─ agents/                   # issue tracker, labels, domain docs for agent skills
│  └─ architecture.md
├─ apps/
│  ├─ service/                  # laptop service and CLI, compiled to the t3modal binary
│  │  └─ src/                   # accounts/, api/, cli/, cloud/, daemon/, github/, keychain/, launchd/, machines/, mcp/, notices/, projects/, state/
│  │                             # proxy/ holds the proxies, their token store, their hub and the capture (#29). Planned: setup/ (#25)
│  └─ daemon/                   # runs on each machine; bundled to daemon.mjs for Node 22
├─ packages/
│  ├─ shared/                   # controller and daemon API types, shared by service and daemon
│  └─ t3-contracts/             # a copy of T3's @t3tools/contracts at the image's T3 version, for types
└─ modal/
   ├─ controller/app.py         # the deployed Modal app: API and timer
   ├─ controller/requirements.lock
   ├─ controller/tests/
   └─ sandbox/                  # init.sh, and daemon.mjs, the daemon's committed bundle
```
