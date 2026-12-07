<img src="assets/icon.svg" width="64" height="64" alt="t3modal">

# t3modal

Cloud machines for [T3 Code](https://t3.codes) running on [Modal](https://modal.com) Sandboxes.

A machine sleeps when no one uses it, so it costs money only while it works. A machine wakes on `t3modal wake`, when its scheduled work is due, or when T3 Code sends it a message. Everything runs in your own Modal workspace under your own Modal login. There is no hosted service in between.

## Status

> [!NOTE]
> **Work in progress.** You can create, wake, sleep, resize and delete machines from the CLI and the MCP server today. T3 Code pairs with a machine, shows a sleeping machine's projects and threads, and wakes it to send a message.

What works today:

- The controller in your Modal workspace. It creates and wakes machines, saves them, and ends their sandboxes. Its timer runs every minute for due wakes, checkpoints, rollovers, cleanup and costs.
- The daemon on each machine. It decides when the machine is idle, takes it through standby to a memory sleep or a disk sleep, backs up T3's database, and reruns recorded terminal commands after a fresh boot.
- The laptop service and the `t3modal` CLI, with a launchd agent, the Keychain and macOS notifications.
- The MCP server, for coding agents on your laptop.
- A localhost proxy for each machine, which T3 Code pairs with through `t3modal pair`.
- A capture of each machine's T3 state at every sleep, which `t3modal status` shows as fresh, stale or none. While a machine sleeps, its proxy answers T3 Code from the capture, so T3 Code shows the machine's projects and threads.
- Waking a sleeping machine from T3 Code. A message waits up to 50 s while the machine wakes, then goes through. A project change, a settings change or a new terminal waits up to 90 s. A stale or missing capture wakes the machine at most once per 30 minutes, and the machine sleeps again 30 s later if nobody used it.
- Shared Claude Code and GitHub credentials for every machine, and projects with their `.env` files.
- Costs per machine and a monthly budget.

What isn't built yet:

| Missing | Issue |
|---|---|
| `t3modal setup` is not built. It will install everything on a clean Mac | [#25](https://github.com/Sethu-madhav/t3-modal/issues/25) |
| Signing in one machine with its own Claude Code or GitHub login | [#32](https://github.com/Sethu-madhav/t3-modal/issues/32) |
| Getting a new daemon onto machines that already exist | [#59](https://github.com/Sethu-madhav/t3-modal/issues/59) |

`t3modal logs` from [implementation.md §8.2](implementation.md#82-local-api-and-cli) is not built either, and no issue covers it yet.

## Cost warning

> [!WARNING]
> Modal bills the larger of what a sandbox requests and what it uses, at $0.00003942 per CPU core per second and $0.00000667 per GiB of memory per second. A machine that works at its full size all day costs far more than a flat-rate host. The budget stops new wakes. It doesn't end a machine that is already awake.

Every machine requests 0.25 cores and 1 GiB, and can use up to its size's limit:

| Size | Limit | Cost an hour at the full limit |
|---|---|---|
| `small` | 2 cores, 4 GiB | $0.38 |
| `default` | 4 cores, 8 GiB | $0.76 |
| `large` | 8 cores, 16 GiB | $1.52 |

What a machine costs while it is awake:

- An agent waits on the model's API for most of a turn. A machine that averages 0.3 cores and 2 GiB costs about $0.09 an hour.
- After 5 idle minutes the machine goes into standby, which costs about $0.06 an hour at the request. After 1 hour of standby it sleeps.
- A machine you forget about while it is idle costs about $0.06 for its 5 idle minutes and 1 hour of standby, and then it sleeps on its own.
- An agent that is working keeps a machine awake. So does the machine using more than 0.5 cores on average, or a keep-awake on the daemon. CPU load holds a machine for at most 30 minutes after its last use.
- A `default` machine that something keeps busy at its full limit costs $18.23 a day. One held in standby all month costs about $43.

The budget:

- The monthly budget is $20 by default. Set it with `t3modal budget <usd>`.
- The service shows a notification at 80% of the budget.
- At 100% the controller refuses new wakes, including the wake that follows a rollover. `t3modal wake <name> --force` wakes a machine anyway.
- A machine that is already awake keeps running. Modal ends a sandbox after 24 hours, and the controller refuses the wake after its rollover. So one machine can run up to 1 day past the budget, which is $18.23 for a busy `default` machine.

Costs outside the budget:

- The controller's timer runs every minute. Kept warm all month, it would cost about $15. If it scales down between runs, it would cost about $0.75. Nobody has measured it yet. `t3modal status` shows the controller's own cost.
- Modal publishes no price for snapshot storage. Each machine keeps its 2 newest disk images, and they never expire until you delete the machine.

[implementation.md §13](implementation.md#13-sizes-costs-and-budget) and [§6.5](implementation.md#65-budget) have the details.

## Install

> [!IMPORTANT]
> These steps stand in for the setup command until [#25](https://github.com/Sethu-madhav/t3-modal/issues/25). Nobody has run them end to end on a clean Mac yet.

You need macOS, [Bun](https://bun.sh), [uv](https://docs.astral.sh/uv/) and a [Modal](https://modal.com) account.

1. Build the binary and put it on your `PATH`:

   ```sh
   bun install --frozen-lockfile
   bun run build:service
   mkdir -p ~/.local/bin
   cp dist/t3modal ~/.local/bin/t3modal
   ```

   If `command -v t3modal` prints nothing, add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` and open a new terminal.

2. Sign in to Modal with the controller's pinned `modal`. The command opens your browser:

   ```sh
   cd modal/controller
   uv run --locked modal token new
   ```

3. Create the 2 Secrets the controller needs. Run steps 3 and 4 in the same shell, because both use `$dir`. Python makes each key and writes it to a JSON file created with umask 077, so only you can read it. Step 3 deletes the HMAC key's file once Modal has the key. Step 4 deletes the admin token's file once the Keychain has it. No secret goes on a command line or into your shell history:

   ```sh
   dir="$(mktemp -d)"
   (umask 077 && uv run --locked python -c 'import json, secrets; print(json.dumps({"HMAC_KEY": secrets.token_hex(32)}))' >"$dir/hmac.json")
   uv run --locked modal secret create t3modal-hmac --from-json "$dir/hmac.json"
   rm "$dir/hmac.json"
   (umask 077 && uv run --locked python -c 'import json, secrets; print(json.dumps({"ADMIN_TOKEN": secrets.token_hex(32)}))' >"$dir/admin.json")
   uv run --locked modal secret create t3modal-admin --from-json "$dir/admin.json"
   ```

4. Copy the admin token into the Keychain, where the service reads it, then delete the file:

   ```sh
   bun -e 'const token = JSON.parse(await Bun.file(process.argv[1]).text()).ADMIN_TOKEN; await Bun.secrets.set({ service: "dev.t3modal", name: "admin-token", value: token })' "$dir/admin.json"
   rm -r "$dir"
   ```

   The first time the service reads the token, macOS may ask whether `t3modal` can use the Keychain item.

   If a command in step 3 or 4 fails, remove the folder before you start again, so no admin token stays in it:

   ```sh
   rm -rf "$dir"
   ```

5. Deploy the controller. It creates the Volume and Dicts it needs:

   ```sh
   uv run --locked modal deploy app.py
   ```

   The deploy prints the API's URL, which ends in `.modal.run`.

6. Tell the service where the controller is. On a first install, put the URL from step 5 in a new `~/.t3modal/state.json`. `noclobber` makes the write fail if the file already exists, so it never replaces your machines' records. If it fails, set `controllerUrl` in the existing file instead:

   ```sh
   mkdir -p ~/.t3modal
   (set -o noclobber && printf '{"controllerUrl": "%s"}\n' 'https://<your-workspace>--t3modal-controller-api.modal.run' >~/.t3modal/state.json)
   ```

   Machines get T3 0.1.10 unless you add `"t3Version"` to the same file.

7. Start the service at login:

   ```sh
   t3modal service install
   ```

   The service listens on `127.0.0.1:3775` and logs to `~/.t3modal/logs/service.log`.

8. Give every machine your accounts. Both commands ask for the token with echo off:

   ```sh
   t3modal accounts claude
   t3modal accounts github
   ```

## Use

`t3modal --help` lists every command. A machine name has 1 to 40 lowercase letters, digits and hyphens, and doesn't start with a hyphen.

| Command | What it does |
|---|---|
| `t3modal create <name> [--size small\|default\|large] [--t3-version <ver>] [--force]` | Creates a machine and waits until it runs. The first machine on a new T3 version builds an image, which takes 1 to 3 minutes |
| `t3modal list` | Each machine's power state, size and local URL, and the hours until an awake machine's rollover. The local URL is the machine's proxy |
| `t3modal status [name]` | What `list` shows, plus each machine's cost this month. Without a name, it adds the month's total and the controller's own cost |
| `t3modal wake <name> [--force]` | Wakes a machine. `--force` wakes it past the budget |
| `t3modal sleep <name>` | Asks the daemon to sleep the machine now. A machine that is working refuses |
| `t3modal resize <name> <size>` | Sets the size for the next wake. An idle machine sleeps and wakes at the new size |
| `t3modal settings <name> [--rerun-commands on\|off]` | Shows or changes whether a fresh boot reruns the recorded terminal commands |
| `t3modal delete <name> [--anyway]` | Deletes a machine and its images. `--anyway` deletes it while an agent works |
| `t3modal pair <name> [--revoke]` | Prints a pairing link for T3 Code and copies it. `--revoke` ends every pairing of the machine |
| `t3modal project add <name> <repo> [--env <file>]` | Clones a repo on the machine through T3 and writes its `.env` |
| `t3modal budget [usd]` | Shows or sets the monthly budget |
| `t3modal accounts claude` | Runs `claude setup-token` and stores the token for every machine |
| `t3modal accounts github [--git-identity github\|laptop]` | Stores a GitHub token and a commit name and email for every machine |
| `t3modal service [install\|uninstall]` | Runs the service in the foreground, or installs or removes its launchd agent |
| `t3modal mcp [headers]` | Prints how to add the MCP server to Claude Code and Codex |

## Pair T3 Code

`t3modal create` prints a pairing link for the new machine and copies it to the clipboard. `t3modal pair <name>` makes a new one the same way. A link pairs one T3 Code install and expires after 15 minutes.

1. In T3 Code, open Settings, then Connections.
2. Click "Add environment" and choose "Remote link".
3. Paste the link into Host. T3 Code fills in the pairing code from it.
4. Click "Add environment".

T3 Code then talks to the machine through its proxy on `127.0.0.1`. The pairing lasts until `t3modal pair <name> --revoke` or `t3modal delete <name>`. Several T3 Code installs can pair with one machine. While the machine sleeps, T3 Code shows its projects and threads from the capture. Sending a message wakes it. If the budget refuses the wake, T3 Code shows the error and the command to override it.

## Use it from an agent

The laptop service serves its MCP tools at `http://127.0.0.1:3775/mcp`. The tools are `create_machine`, `list_machines`, `wake_machine`, `sleep_machine`, `resize_machine`, `delete_machine` and `add_project`.

The server needs the local API token, which `t3modal mcp headers` prints as an `Authorization` header. Both Claude Code and Codex can run that command for the header, so the token never sits in their config. Run `t3modal mcp` to print these lines with your service's port. The `t3modal` binary must be on your `PATH`.

Claude Code, through its `headersHelper` field:

```sh
claude mcp add-json --scope user t3modal '{"type":"http","url":"http://127.0.0.1:3775/mcp","headersHelper":"t3modal mcp headers"}'
```

Codex, in `~/.codex/config.toml`, through its `http_headers_helper` key:

```toml
[mcp_servers.t3modal]
url = "http://127.0.0.1:3775/mcp"
http_headers_helper = "t3modal mcp headers"
```

A call that takes longer than 40 seconds answers "still running". `list_machines` then shows how it ended.

## Remove everything

Delete the machines first. Stopping the controller before that leaves their images stored with no expiry.

1. Delete each machine. This ends its sandbox and deletes its disk images. Its memory snapshot expires 7 days after its chain began, because Modal's SDK can't delete one.

   ```sh
   t3modal list
   t3modal delete <name>
   ```

   Then check from `modal/controller` that no t3modal sandbox still runs. Controller functions that are winding down can show for a minute or so, so check again if any do:

   ```sh
   uv run --locked modal container list
   ```

2. Stop the service and remove its launchd agent:

   ```sh
   t3modal service uninstall
   ```

3. Remove the controller and what it stored in your Modal workspace. Run these in `modal/controller`:

   ```sh
   uv run --locked modal app stop t3modal-controller
   uv run --locked modal volume delete t3modal-state
   uv run --locked modal dict delete t3modal-ops
   uv run --locked modal dict delete t3modal-nonces
   uv run --locked modal dict delete t3modal-leases
   uv run --locked modal secret delete t3modal-admin
   uv run --locked modal secret delete t3modal-hmac
   uv run --locked modal secret delete t3modal-claude
   uv run --locked modal secret delete t3modal-github
   ```

   `t3modal-claude` exists only if you ran `t3modal accounts claude`, and `t3modal-github` only if you ran `t3modal accounts github`.

4. Remove the laptop's files and Keychain items. The service keeps the admin token, each machine secret and each upstream T3 token in the Keychain under the service name `dev.t3modal`. The loop deletes one item of that service at a time until none is left, and touches no other service:

   ```sh
   while security delete-generic-password -s dev.t3modal >/dev/null 2>&1; do :; done
   rm -r ~/.t3modal ~/.local/bin/t3modal
   ```

## How it works

The controller runs in your Modal workspace and creates, saves and ends sandboxes. The daemon on each machine decides when to sleep. The laptop service and CLI call the controller and the daemons. [docs/architecture.md](docs/architecture.md) describes the parts and how a machine sleeps and wakes. [implementation.md](implementation.md) is the full design.

## Repository layout

```text
t3-modal/
├─ implementation.md      # Full design, security model, and work plan
├─ GLOSSARY.md            # Project vocabulary
├─ apps/
│  ├─ service/            # Laptop service, CLI and MCP server, in TypeScript on Bun
│  └─ daemon/             # Per-machine daemon, in TypeScript bundled for Node 22
├─ packages/
│  └─ shared/             # Shared TypeScript types and test fixtures
├─ modal/
│  ├─ controller/         # Deployed Modal Python app: API, timer and tests
│  └─ sandbox/            # init.sh and the daemon's bundle, copied into every machine image
├─ docs/
│  ├─ architecture.md     # The parts, and how a machine sleeps and wakes
│  ├─ adr/                # Architecture decision records
│  ├─ phase-0-findings.md # Phase 0 measurements on Modal
│  └─ phase-0-research.md # Modal and T3 Code platform research
└─ experiments/phase-0/   # Phase 0 experiment scripts
```

## Development

### Prerequisites

- [Bun](https://bun.sh)
- [Node.js 22](https://nodejs.org), to test `apps/daemon`. See `.node-version`.
- Python 3.12 to 3.15 and [uv](https://docs.astral.sh/uv/), for `modal/controller`

### Commands

```bash
# Install workspace dependencies
bun install

# Run every check: typecheck, Bun tests, Node daemon tests, pytest controller tests, the lockfile and the daemon bundle
bun run test

# Run one suite
bun run typecheck
bun run test:bun
bun run test:daemon
bun run test:controller

# Rebuild modal/sandbox/daemon.mjs after changing apps/daemon
bun run build:daemon

# Run the opt-in tests against your Modal workspace, which cost a little Modal usage
bun run test:it

# Regenerate modal/controller/requirements.lock after changing controller dependencies
bun run lock:controller
```

## Documentation

- [docs/architecture.md](docs/architecture.md): the parts, and how a machine sleeps and wakes
- [implementation.md](implementation.md): the full design, lifecycle, security model and work plan
- [GLOSSARY.md](GLOSSARY.md): the terms used across code and docs
- [Architecture decision records](docs/adr/)
  - [0001: Build t3modal from scratch instead of forking t3boat](docs/adr/0001-build-instead-of-forking-t3boat.md)
  - [0002: TypeScript everywhere except the controller, which is Python](docs/adr/0002-typescript-with-a-python-controller.md)
  - [0003: Reach machines through connect tokens, not public tunnels](docs/adr/0003-connect-tokens-instead-of-public-tunnels.md)
  - [0004: Run every machine on Modal's VM runtime](docs/adr/0004-vm-runtime-for-every-machine.md)
- [Phase 0 findings](docs/phase-0-findings.md) and [Phase 0 research](docs/phase-0-research.md)
- [Phase 0 experiments](experiments/phase-0/README.md)

## Credits

t3modal takes its idea from [t3boat](https://github.com/paukraft/t3boat), which runs sleeping cloud machines for T3 Code on [Boat](https://boat.dev). t3boat uses the MIT license. t3modal is new code for Modal Sandboxes. It uses t3boat as a reference for T3 Code's protocol and its idle and sleep design. [ADR 0001](docs/adr/0001-build-instead-of-forking-t3boat.md) records why. Any code that t3modal copies from t3boat keeps its MIT notice.

## License

t3modal uses the MIT license. See [LICENSE](LICENSE).
