"""The t3modal controller: the API and timer deployed to the user's Modal workspace (implementation.md §6).

The logic lives in t3modal_controller, which pytest runs without Modal. This file connects it to Modal:
the images, the Volume, the Secrets, the Dicts, and ModalCloud, the real Cloud.

Deploy: modal deploy app.py. With T3MODAL_NAME_SUFFIX=-it, every name gets the suffix, so the
real-Modal test suite never touches the real controller, its state or its admin token.
"""

import http.client
import json
import os
import re
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import modal
import modal.experimental

SUFFIX = os.environ.get("T3MODAL_NAME_SUFFIX", "")
if SUFFIX not in ("", "-it"):
    raise ValueError(f"T3MODAL_NAME_SUFFIX must be empty or -it, not {SUFFIX!r}")

APP_NAME = f"t3modal-controller{SUFFIX}"
SNAPSHOT_TIMEOUT_S = 600
# CONTROLLER_REVISION: bump it by 1 on every change to what the controller deploys, so setup
# redeploys (§6.1). That covers modal/controller, modal/sandbox/daemon.mjs, modal/sandbox/init.sh
# and the machine image's build, because the image copies modal/sandbox in at deploy.
REVISION = "27"
CLAUDE_CODE_VERSION = "2.1.329"  # pinned per release (§7.1)
NODE_VERSION = "22.23.5"  # pinned per release (§7.1), as NodeSource's nodejs package NODE_VERSION-1nodesource1
STATE_ROOT = "/state"
# The sandbox scripts sit next to this folder in the repo. Inside the controller's container, the
# image copies them to /root/sandbox and sets T3MODAL_SANDBOX_DIR, so machine images build there too.
SANDBOX_DIR = Path(os.environ.get("T3MODAL_SANDBOX_DIR", Path(__file__).resolve().parent.parent / "sandbox"))

app = modal.App(APP_NAME)

controller_image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install_from_requirements(str(Path(__file__).resolve().parent / "requirements.lock"))
    .env({"T3MODAL_NAME_SUFFIX": SUFFIX, "T3MODAL_SANDBOX_DIR": "/root/sandbox"})
    .add_local_dir(SANDBOX_DIR, "/root/sandbox")
    .add_local_python_source("t3modal_controller")
)

state_volume = modal.Volume.from_name(f"t3modal-state{SUFFIX}", create_if_missing=True, version=2)
ops_dict = modal.Dict.from_name(f"t3modal-ops{SUFFIX}", create_if_missing=True)
nonces_dict = modal.Dict.from_name(f"t3modal-nonces{SUFFIX}", create_if_missing=True)
leases_dict = modal.Dict.from_name(f"t3modal-leases{SUFFIX}", create_if_missing=True)  # state writes (§6.2)
admin_secret = modal.Secret.from_name(f"t3modal-admin{SUFFIX}", required_keys=["ADMIN_TOKEN"])
hmac_secret = modal.Secret.from_name(f"t3modal-hmac{SUFFIX}", required_keys=["HMAC_KEY"])  # machine secrets (§6.7)


def machine_setup_commands(t3_version: str) -> list[str]:
    """The shell commands that build a machine image after its apt packages (§7.1)."""
    from t3modal_controller.controller import check_t3_version

    check_t3_version(t3_version)  # it goes into a shell command below
    # Each download goes to a file before a shell runs it. Piped into a shell, a failed download
    # runs an empty or partial script, which can exit 0 and leave the image without Node or T3.
    # Each step then checks that it installed the pinned version.
    return [
        "curl -fsSL -o /tmp/nodesource.sh https://deb.nodesource.com/setup_22.x && bash /tmp/nodesource.sh && rm /tmp/nodesource.sh",
        f'apt-get install -y nodejs={NODE_VERSION}-1nodesource1 && test "$(node --version)" = v{NODE_VERSION}',
        "useradd -m -s /bin/bash t3 && echo 't3 ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/t3",
        "usermod -aG docker t3",  # docker without sudo; docker.io created the group above
        "su - t3 -c 'curl -fsSL -o /tmp/t3-install.sh https://t3.codes/install.sh'",
        f"su - t3 -c 'T3CODE_VERSION={t3_version} sh /tmp/t3-install.sh && rm /tmp/t3-install.sh && ~/.local/bin/t3 --version'",
        f"npm i -g @anthropic-ai/claude-code@{CLAUDE_CODE_VERSION}",
        "git config --system user.name t3modal && git config --system user.email t3modal@localhost",
    ]


def revision_command(dest: str = "/opt/t3modal") -> str:
    """The image build step that records REVISION in dest/revision, which provisioning reports (§7.4)."""
    if not re.fullmatch(r"[0-9]+", REVISION):
        raise ValueError(f"REVISION must be a number, not {REVISION!r}")  # it goes into a shell command
    return f"printf '%s\\n' {REVISION} >{dest}/revision"


def machine_image(t3_version: str) -> modal.Image:
    """The base image for machines (§7.1). Modal caches it by its definition, so one T3 version builds once."""
    return (
        modal.Image.debian_slim(python_version="3.12")
        .apt_install(
            "git", "curl", "ca-certificates", "build-essential", "sqlite3", "ripgrep", "jq", "unzip",
            "openssh-client", "tini", "sudo", "procps", "gh", "docker.io",
        )
        .run_commands(*machine_setup_commands(t3_version))
        .add_local_dir(SANDBOX_DIR, "/opt/t3modal", copy=True)
        .run_commands(revision_command())
    )


def credential_secret_name(kind: str) -> str:
    """The named Secret that holds one credential kind (§11.3)."""
    return f"t3modal-{kind}{SUFFIX}"


class ModalCloud:
    """The real Cloud: Modal's Sandbox and Secret APIs."""

    def create_sandbox(self, *, t3_version: str, image_id: str | None, args: dict, env: dict[str, str], credentials: list[str]) -> str:
        try:
            sb = modal.Sandbox.create(
                "tini", "--", "/bin/sh", "/opt/t3modal/init.sh",
                app=modal.App.lookup(APP_NAME),
                image=machine_image(t3_version) if image_id is None else modal.Image.from_id(image_id),
                # The env Secret is ephemeral, so the machine secret is never stored in Modal.
                secrets=[modal.Secret.from_dict(env)] + [modal.Secret.from_name(credential_secret_name(k)) for k in credentials],
                **args,
            )
        except modal.exception.AlreadyExistsError:
            # Only one running sandbox can hold a name, and the name is the machine's, so an earlier
            # run of this create started it. A retry after a lost worker gets here.
            sb = modal.Sandbox.from_name(APP_NAME, args["name"])
        except Exception as e:
            # A credential Secret deleted since the wake listed it fails the create, and so does an image
            # that can't load. Only the first must not count against the image (§6.6, §11.3).
            from t3modal_controller.controller import MissingCredential

            if gone := sorted(set(credentials) - set(self.credentials())):
                raise MissingCredential(f"the Secret for {', '.join(gone)} no longer exists") from e
            raise
        return sb.object_id

    def wait_for_daemon(self, sandbox_id: str, daemon, machine_secret: str) -> bool:
        from t3modal_controller.controller import BOOT_LIMIT_S

        sb = modal.Sandbox.from_id(sandbox_id)
        # Modal's token goes in the query, so the Authorization header can carry the secret (ADR 0003).
        url = f"{daemon.url}/status?" + urllib.parse.urlencode({"_modal_connect_token": daemon.token})
        request = urllib.request.Request(url, headers={"Authorization": f"Bearer {machine_secret}"})
        deadline = time.monotonic() + BOOT_LIMIT_S
        while time.monotonic() < deadline:
            if sb.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(request, timeout=5) as reply:
                    if reply.status == 200:
                        return True
            except (OSError, http.client.HTTPException):  # refused, timed out, an error status or a broken reply
                pass
            time.sleep(1)
        return False

    def restore(self, snapshot_id: str, *, args: dict) -> str:
        from t3modal_controller.controller import SANDBOX_TAG, RestoreCleanupFailed, RestoreTagFailed

        created = False
        try:
            sb = modal.Sandbox._experimental_from_snapshot(modal.SandboxSnapshot.from_id(snapshot_id), name=args["name"])
            created = True
        except modal.exception.AlreadyExistsError:
            # An earlier run of this wake restored it, as for a create.
            sb = modal.Sandbox.from_name(APP_NAME, args["name"])
        # The restore takes a name but no tags. Cost stats and Cleanup find sandboxes by tag (§4.4, §6.4).
        try:
            tags = sb.get_tags()
            if tags.get(SANDBOX_TAG) != args["tags"][SANDBOX_TAG]:
                sb.set_tags({**tags, **args["tags"]})
        except Exception as e:
            if created:
                try:
                    sb.terminate(wait=True)
                except Exception as end_err:
                    raise RestoreCleanupFailed(
                        f"tag repair failed and restored sandbox {sb.object_id} wouldn't end: {end_err}"
                    ) from end_err
                raise
            # Adopted from an earlier run, so _restore checks whether the machine runs on it before ending it.
            raise RestoreTagFailed(f"tag repair failed on restored sandbox {sb.object_id}: {e}", sandbox_id=sb.object_id) from e
        return sb.object_id

    def tell_restored(self, sandbox_id: str, daemon, machine_secret: str, *, started_at: int) -> bool:
        from t3modal_controller.controller import RESTORED_LIMIT_S

        body = {"sandboxId": sandbox_id, "startedAt": started_at}
        # Phase 0 saw T3 answer 0.9 to 1.7 s after a restore, so the daemon has plenty of time.
        return _post_until(sandbox_id, daemon, machine_secret, "/restored", body, limit_s=RESTORED_LIMIT_S, request_s=5) == 200

    def backup_db(self, sandbox_id: str, daemon, machine_secret: str) -> str:
        from t3modal_controller.controller import BACKUP_LIMIT_S

        # A 409 means a sleep or another backup is under way, and a 404 a daemon that predates
        # POST /backup (#59). Neither changes within the limit, so each ends the tries at once.
        status = _post_until(
            sandbox_id, daemon, machine_secret, "/backup", {}, limit_s=BACKUP_LIMIT_S, request_s=BACKUP_LIMIT_S, stop_on=(404, 409)
        )
        return {200: "backed_up", 409: "busy", 404: "too_old"}.get(status, "failed")

    def backup_done(self, sandbox_id: str, daemon, machine_secret: str) -> None:
        with urllib.request.urlopen(_daemon_request(daemon, machine_secret, "/backup/done", {}), timeout=15) as reply:
            if reply.status != 200:
                raise http.client.HTTPException(f"POST /backup/done answered {reply.status}")

    def rollover(self, sandbox_id: str, daemon, machine_secret: str) -> str:
        # One call a minute from the timer, so a transport error raises and the timer counts it as no answer.
        try:
            with urllib.request.urlopen(_daemon_request(daemon, machine_secret, "/rollover", {}), timeout=15) as reply:
                return "started" if reply.status == 200 else "failed"
        except urllib.error.HTTPError as e:
            return {409: "busy", 404: "too_old"}.get(e.code, "failed")

    def clear_db_backup(self, sandbox_id: str) -> None:
        process = modal.Sandbox.from_id(sandbox_id).exec("rm", "-f", "/home/t3/.t3modal/db-backup.marker", timeout=30)
        process.wait()
        if process.returncode != 0:
            raise RuntimeError(f"removing the backup marker exited {process.returncode}")

    def memory_snapshot(self, sandbox_id: str) -> str:
        # Modal waits up to 55 s for it, with no way to set a longer limit. Phase 0 measured 3.4 s.
        return modal.Sandbox.from_id(sandbox_id)._experimental_snapshot().object_id

    def snapshot(self, sandbox_id: str) -> str:
        # Phase 0 measured 199 s for 200,000 small files, so the 55 s default is too short (§4.1).
        image = modal.Sandbox.from_id(sandbox_id).snapshot_filesystem(timeout=SNAPSHOT_TIMEOUT_S, ttl=None)
        return image.object_id

    def delete_image(self, image_id: str) -> None:
        modal.experimental.image_delete(image_id)

    def put_credential(self, kind: str, values: dict[str, str]) -> None:
        # Delete then create, rather than update, so the Secret holds no stale key and its created_at
        # is the time it was set. A machine created between the two calls starts without it.
        name = credential_secret_name(kind)
        modal.Secret.objects.delete(name, allow_missing=True)
        modal.Secret.objects.create(name, values)

    def credentials(self) -> dict[str, int]:
        from t3modal_controller.controller import CREDENTIAL_KEYS

        kinds = {credential_secret_name(k): k for k in CREDENTIAL_KEYS}
        found = {}
        for secret in modal.Secret.objects.list():
            info = secret.info()
            if info.name in kinds:
                found[kinds[info.name]] = int(info.created_at.timestamp() * 1000)
        return found

    def delete_credential(self, kind: str) -> bool:
        try:
            modal.Secret.objects.delete(credential_secret_name(kind))
        except modal.exception.NotFoundError:
            return False
        return True

    def connect(self, sandbox_id: str, port: int):
        from t3modal_controller.machines import Endpoint

        creds = modal.Sandbox.from_id(sandbox_id).create_connect_token(port=port)
        return Endpoint(url=creds.url.rstrip("/"), token=creds.token)

    def list_sandboxes(self) -> dict[str, str]:
        from t3modal_controller.controller import SANDBOX_TAG

        # Sandbox.list yields only running sandboxes. A tag filter needs the tag's value, so the tag
        # key is checked here.
        found = {}
        for sb in modal.Sandbox.list(app_id=modal.App.lookup(APP_NAME).app_id):
            try:
                machine_id = sb.get_tags().get(SANDBOX_TAG)
            except Exception:
                # Often a sandbox that exited after the list. The next run sees it if it still runs.
                traceback.print_exc()
                continue
            if machine_id:
                found[sb.object_id] = machine_id
        return found

    def costs(self, *, since_ms: int, until_ms: int) -> dict[str, float]:
        from datetime import datetime, timezone

        from t3modal_controller.controller import SANDBOX_TAG

        def utc(ms: int) -> datetime:
            return datetime.fromtimestamp(ms / 1000, timezone.utc)

        found: dict[str, float] = {}
        stats = modal.App.lookup(APP_NAME).sandboxes.stats(since=utc(since_ms), until=utc(until_ms), group_by_tags=[SANDBOX_TAG])
        for group in stats:
            # A sandbox with no t3modal tag groups under None. The controller tags every sandbox it starts.
            machine_id = group.tags.get(SANDBOX_TAG)
            if machine_id:
                found[machine_id] = found.get(machine_id, 0.0) + float(group.cost)
        return found

    def app_cost_by_day(self, *, since_ms: int, until_ms: int) -> dict[str, float]:
        from datetime import datetime, timezone

        from t3modal_controller.usage import bill_by_day

        def utc(ms: int) -> datetime:
            return datetime.fromtimestamp(ms / 1000, timezone.utc)

        # The report has one row per object, such as an app, per UTC day, and leaves out the day still
        # running. The controller app's rows include the sandboxes it runs (§6.5).
        rows = modal.Workspace.from_context().billing.report(start=utc(since_ms), end=utc(until_ms), resolution="d")
        return bill_by_day(rows, APP_NAME)

    def terminate(self, sandbox_id: str) -> None:
        # A sandbox holds the machine's name until it exits, so a wake's next boot waits for that.
        modal.Sandbox.from_id(sandbox_id).terminate(wait=True)


def _daemon_request(daemon, machine_secret: str, path: str, body: dict) -> urllib.request.Request:
    url = f"{daemon.url}{path}?" + urllib.parse.urlencode({"_modal_connect_token": daemon.token})
    headers = {"Authorization": f"Bearer {machine_secret}", "Content-Type": "application/json"}
    return urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")


def _post_until(
    sandbox_id: str, daemon, machine_secret: str, path: str, body: dict, *, limit_s: float, request_s: float, stop_on: tuple[int, ...] = ()
) -> int | None:
    """Posts body to the daemon's path through its connect URL until it answers 200 or a status in
    stop_on, and returns that status. None if the sandbox exits first, limit_s pass, or the request
    is malformed. Each try waits at most for the time left."""
    sb = modal.Sandbox.from_id(sandbox_id)
    request = _daemon_request(daemon, machine_secret, path, body)
    deadline = time.monotonic() + limit_s
    while (left := deadline - time.monotonic()) > 0:
        if sb.poll() is not None:
            return None
        try:
            with urllib.request.urlopen(request, timeout=min(request_s, left)) as reply:
                if reply.status == 200:
                    return 200
        except urllib.error.HTTPError as e:
            if e.code in stop_on:
                return e.code
        except (OSError, http.client.HTTPException):  # refused, timed out or a broken reply
            pass
        except ValueError:  # a malformed URL, which no retry fixes
            return None
        time.sleep(1)
    return None


def timer_schedule(suffix: str) -> modal.Period | None:
    """Every minute in the real deploy (§6.4). The test deploy gets no schedule, so the timer never
    runs during the other real-Modal tests at times they don't control. Those tests call it themselves."""
    return None if suffix else modal.Period(minutes=1)


def now_ms() -> int:
    return int(time.time() * 1000)


def store():
    from t3modal_controller.lease import Lease
    from t3modal_controller.store import StateStore

    return StateStore(Path(STATE_ROOT), state_volume, lease=Lease(leases_dict, clock_ms=now_ms, sleep=time.sleep))


@app.function(image=controller_image, volumes={STATE_ROOT: state_volume}, secrets=[hmac_secret], timeout=15 * 60)
def run_op(op_id: str) -> None:
    """Runs one long operation, past the web request timeout (§6.3)."""
    from t3modal_controller.controller import Controller

    Controller(
        store=store(),
        ops=ops_dict,
        cloud=ModalCloud(),
        clock_ms=now_ms,
        hmac_key=os.environ["HMAC_KEY"],
        controller_url=api.get_web_url().rstrip("/"),
    ).perform(op_id, start=lambda next_op_id: run_op.spawn(next_op_id))


@app.function(
    image=controller_image,
    volumes={STATE_ROOT: state_volume},
    secrets=[hmac_secret],
    schedule=timer_schedule(SUFFIX),
    timeout=5 * 60,
)
def timer() -> None:
    """Wakes machines whose work is due, fails stuck operations, ends stray sandboxes and reads the
    hour's costs (§6.4)."""
    from t3modal_controller.controller import Controller

    Controller(
        store=store(),
        ops=ops_dict,
        cloud=ModalCloud(),
        clock_ms=now_ms,
        hmac_key=os.environ["HMAC_KEY"],
        controller_url=api.get_web_url().rstrip("/"),
    ).tick(start=lambda op_id: run_op.spawn(op_id))


@app.function(
    image=controller_image,
    volumes={STATE_ROOT: state_volume},
    secrets=[admin_secret, hmac_secret],
    scaledown_window=300,
    min_containers=0,
)
@modal.concurrent(max_inputs=20)
@modal.asgi_app()
def api():
    from t3modal_controller.api import create_api

    return create_api(
        admin_token=os.environ["ADMIN_TOKEN"],
        hmac_key=os.environ["HMAC_KEY"],
        controller_url=api.get_web_url().rstrip("/"),
        store=store(),
        ops=ops_dict,
        nonces=nonces_dict,
        cloud=ModalCloud(),
        run_op=lambda op_id: run_op.spawn(op_id),
        revision=REVISION,
        modal_version=modal.__version__,
        clock_ms=now_ms,
    )
