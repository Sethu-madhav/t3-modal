# Architecture

t3modal runs cloud machines for T3 Code in the user's own Modal workspace. This page names the parts and follows a machine through create, sleep, wake, checkpoint and rollover. [GLOSSARY.md](../GLOSSARY.md) defines the terms. [implementation.md](../implementation.md) has the full design, and each section below links to the part of it that goes deeper.

## The parts

```text
                Laptop (macOS)                                      Modal workspace
┌──────────────────────────────────────────┐        ┌─────────────────────────────────────────────┐
│ t3modal CLI ──┐                          │        │ controller: t3modal-controller              │
│ agent ── MCP ─┼─> laptop service         │ https  │  HTTPS API, admin token or signed requests  │
│               │   127.0.0.1:3775         │───────>│  timer, every minute                        │
│               │   Keychain, notices      │        │  Volume t3modal-state, one file per machine │
│ T3 Code ··· proxy, not built (#27)       │        └───────────────┬─────────────────────────────┘
└──────────────────┬───────────────────────┘                        │ creates, snapshots, ends
                   │ connect-token URLs, new at each wake           ▼
                   ▼
        ┌───────────────────────────────────────────────────────────────┐
        │ sandbox m-<machineId>, VM runtime, ends after 24 hours        │
        │  tini → init.sh                                               │
        │   ├─ T3 environment: t3 serve on :3773, as user t3            │
        │   ├─ daemon on :3774, Node 22                                 │
        │   └─ dockerd, as root                                         │
        └───────────────────────────────────────────────────────────────┘
```

| Part | Where it runs | What it does | Detail |
|---|---|---|---|
| Laptop service | The Mac, as the launchd agent `dev.t3modal.service` | Runs each machine's power commands, polls the controller every 60 seconds, keeps secrets in the Keychain and shows macOS notifications. It serves the local API on `127.0.0.1:3775`, which needs the token in `~/.t3modal/api-token` | [§8](../implementation.md#8-the-laptop-service-appsservice) |
| CLI | The Mac. It is the same `t3modal` binary as the service | Calls the local API | [§8.2](../implementation.md#82-local-api-and-cli) |
| MCP server | Inside the laptop service, at `POST /mcp` on the local API's port | Gives coding agents 7 tools that call the local API | [§8.3](../implementation.md#83-mcp-server) |
| Proxy | Not built. [#27](https://github.com/Sethu-madhav/t3-modal/issues/27) to [#30](https://github.com/Sethu-madhav/t3-modal/issues/30) | Will give T3 Code one stable localhost port per machine and answer from the capture while the machine sleeps | [§10](../implementation.md#10-proxy-pairing-and-capture) |
| Controller | The user's Modal workspace, as the Python app `t3modal-controller` | Creates and wakes machines, saves them, and ends their sandboxes. Its timer runs due wakes, checkpoints, rollovers, cleanup and cost reads every minute, with the laptop open or closed | [§6](../implementation.md#6-the-controller-modalcontrollerapppy) |
| Sandbox | Modal, named `m-<machineId>` on the VM runtime | One run of a machine, from a wake to the next sleep. Modal ends it after 24 hours | [§7.1](../implementation.md#71-base-image), [ADR 0004](adr/0004-vm-runtime-for-every-machine.md) |
| `init.sh` | Each sandbox, as its first process under `tini` | Restores T3's database backup after a fresh boot, exports credentials and the git identity, and restarts T3, the daemon and `dockerd` when they exit | [§7.2](../implementation.md#72-initsh-the-supervisor) |
| Daemon | Each sandbox, on port 3774 | Decides when the machine is idle, drives standby and sleep, backs up T3's database, sends heartbeats, starts rollovers, provisions T3 and adds projects | [§7.3](../implementation.md#73-the-daemon-appsdaemon) |

The laptop reaches T3 and the daemon through Modal connect-token URLs, never public tunnels. The controller makes new URLs and tokens at every wake. [ADR 0003](adr/0003-connect-tokens-instead-of-public-tunnels.md) explains why.

## How a machine lives

```text
                 5 idle minutes            1 hour
   create ──> awake ─────────────> standby ───────> sleep ──┬─> memory sleep ──> wake = memory restore
               ▲                      │                     └─> disk sleep ────> wake = fresh boot
               └──── any use ─────────┘                                             │
               ▲                                                                    │
               └────────────────────────────── wake ────────────────────────────────┘

   awake for 2 hours since the last snapshot ──> checkpoint, and the machine keeps running
   sandbox 23 hours old ──> rollover: a sleep, then an immediate wake
```

### Create

`t3modal create` asks the controller for a new machine. The controller registers it, builds or reuses the base image for the T3 version, and starts its first sandbox. The first machine on a new T3 version takes 1 to 3 minutes to build the image. The service then waits for the daemon and T3, asks the daemon to provision T3, and takes a checkpoint. Until the first sleep, that checkpoint is the only saved copy of the machine. See [§9.1](../implementation.md#91-create).

### Sleep

The daemon decides when the machine sleeps, so a machine sleeps even with the laptop closed. It checks every 5 seconds whether something holds the machine. A working agent, CPU load, a keep-awake and work due within 5 minutes each hold it.

1. After 5 idle minutes, the machine goes into standby. The sandbox stays up, and Modal bills about its small request of 0.25 cores and 1 GiB.
2. After 1 hour of standby, the daemon drains, records the commands running in T3's terminals and asks the controller to sleep the machine.
3. Any use during standby or the drain cancels the sleep.

A sleep is one of 2 kinds:

- A **memory sleep** keeps the running processes as well as the disk. The daemon backs up T3's database while T3 runs. The controller takes a disk snapshot, then a memory snapshot, which ends the sandbox. This is the default.
- A **disk sleep** keeps only the disk. The daemon stops T3 and flushes its database before the controller snapshots the disk and ends the sandbox.

A sleep is a disk sleep when the memory chain is 6 days old or more, when a resize is pending, when the memory snapshot fails, or when the daemon's config turns memory sleeps off. A memory snapshot expires 7 days after its chain's first one. See [§4.4](../implementation.md#44-getting-close-to-pause-and-resume) and [§9.3](../implementation.md#93-sleep-decided-on-the-machine).

### Wake

A wake starts a new sandbox for a sleeping machine. The laptop wakes a machine with `t3modal wake`, and the controller's timer wakes one whose scheduled work is due within 2 minutes.

- A **memory restore** continues the processes a memory sleep kept. Phase 0 measured T3 answering 0.9 to 1.7 seconds after it. The controller uses it only when the chain is under 6 days old, no resize is pending and no credential changed since the last fresh boot.
- A **fresh boot** starts from the newest disk image with no processes running. If that image fails, the controller tries the image before it. It never falls back to the base image. After a fresh boot, the daemon reruns the terminal commands it recorded. Phase 0 measured 4.2 to 11.0 seconds for a fresh boot.

Every wake checks the monthly budget first. See [§9.2](../implementation.md#92-wake) and [§6.5](../implementation.md#65-budget).

### Checkpoint

A checkpoint saves the disk while the machine keeps running, so a sandbox that dies loses less work. The timer checkpoints a machine 2 hours after its last snapshot and every 2 hours after that. The daemon backs up T3's database first and holds off sleeps until the snapshot ends. The controller keeps each machine's 2 newest disk images, and a checkpoint never replaces the last sleep's image. See [§9.7](../implementation.md#97-checkpoints-while-busy).

### Rollover

Modal ends a sandbox after 24 hours without a snapshot. So t3modal rolls the machine over first, with a sleep and an immediate wake.

| Sandbox age | What happens |
|---|---|
| 23 hours | The daemon sleeps the machine once no agent holds it and nobody has used it for 5 minutes. The timer starts no more checkpoints |
| 23 hours 40 minutes | The daemon rolls over even if an agent is working |
| 23 hours 45 minutes | The timer asks the daemon to roll over, in case the daemon stopped |
| 23 hours 50 minutes | The controller rolls the machine over itself with a disk sleep |
| 24 hours | Modal ends the sandbox |

A memory restore starts a new 24-hour limit, so a machine that sleeps once a day never reaches it. The service shows a notification 20 minutes before a rollover of a machine that is kept awake. See [§9.6](../implementation.md#96-rollover).

## Costs and the budget

The controller reads each machine's cost from Modal's per-tag stats once an hour. Hours the stats don't cover yet use the machine's average over the last 7 days, or $0.10 an hour for a new machine. The budget is $20 a month by default. At 100%, the controller refuses new wakes, and `--force` overrides it for one wake. A machine that is awake finishes its work and sleeps as usual. The [README](../README.md#cost-warning) has the rates and what a machine costs. See [§6.5](../implementation.md#65-budget) and [§13](../implementation.md#13-sizes-costs-and-budget).

## How the parts trust each other

- The laptop calls the controller with an admin token from the Keychain.
- Each machine has a secret, an HMAC of its id under the controller's key. The daemon signs its calls to the controller with it, and the laptop sends it to the daemon. A machine secret can only sleep its own machine, send its heartbeat and read its own operations. See [§6.7](../implementation.md#67-how-machines-authenticate).
- Modal's connect token guards ports 3773 and 3774. Requests carry it as the `_modal_connect_token` query parameter, so T3's own `Authorization` header stays free. See [ADR 0003](adr/0003-connect-tokens-instead-of-public-tunnels.md).
- The local API and the MCP server listen on `127.0.0.1` only and need the token in `~/.t3modal/api-token`, mode 0600. They refuse requests with a browser `Origin` header. See [§15](../implementation.md#15-security-model).

## Manual acceptance

These checks need a person, a Mac, T3 Code, and real GitHub and Claude accounts. They come from [implementation.md §17](../implementation.md#17-testing). Nobody has run them yet. Fill in the result and the date for each one as it runs.

| Check | Blocked by | Result |
|---|---|---|
| A turn finishes with the laptop closed | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), [#30](https://github.com/Sethu-madhav/t3-modal/issues/30) | |
| A scheduled automation runs while the laptop is off | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), to create the automation in T3 Code | |
| Reopening T3 Code doesn't wake a sleeping machine | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), [#29](https://github.com/Sethu-madhav/t3-modal/issues/29), [#30](https://github.com/Sethu-madhav/t3-modal/issues/30) | |
| A private repo clones | None | |
| Claude Code signs in, in both modes | [#32](https://github.com/Sethu-madhav/t3-modal/issues/32), for one machine's own sign-in | |
| Docker runs a container on a machine, and its images survive a disk sleep | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), to run the container from T3 Code | |
| Resize works while idle and while working | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), to give the machine work through T3 Code | |
| Delete works while working | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), to give the machine work through T3 Code | |
| A rollover completes | None | |
| A memory restore keeps a running dev server | [#27](https://github.com/Sethu-madhav/t3-modal/issues/27), to start the server from a T3 terminal | |
| The budget blocks a wake, and `--force` overrides it | None | |
