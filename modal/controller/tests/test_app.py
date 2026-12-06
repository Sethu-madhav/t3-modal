import pytest


def test_the_controller_deploys_as_t3modal_controller():
    from app import app

    assert app.name == "t3modal-controller"


def test_each_credential_kind_has_its_own_named_secret():
    from app import credential_secret_name

    assert credential_secret_name("claude") == "t3modal-claude"


def test_no_image_build_command_pipes_a_download_into_a_shell():
    # A failed download piped into sh gives sh an empty or partial script, which can exit 0, and
    # the image builds without Node or T3.
    import re

    from app import machine_setup_commands

    commands = machine_setup_commands("0.1.10")

    assert [c for c in commands if re.search(r"\bcurl\b[^;&]*\|\s*(\S+=\S+\s+)*(ba)?sh\b", c)] == []


# §6.6: A create's worker is lost after `Sandbox.create`, and Modal runs the create again
def test_a_create_whose_sandbox_name_is_taken_returns_the_running_sandbox(monkeypatch):
    # Modal lets one running sandbox hold a name, and the name is the machine's, so a retried create
    # finds the sandbox its lost worker started.
    import modal

    import app

    def name_taken(*args, **kwargs):
        raise modal.exception.AlreadyExistsError("name taken")

    class Running:
        object_id = "sb-running"

    looked_up = []
    monkeypatch.setattr(modal.App, "lookup", staticmethod(lambda name: object()))
    monkeypatch.setattr(modal.Sandbox, "create", staticmethod(name_taken))
    monkeypatch.setattr(modal.Sandbox, "from_name", staticmethod(lambda app_name, name: looked_up.append((app_name, name)) or Running()))

    sandbox_id = app.ModalCloud().create_sandbox(t3_version="0.1.10", image_id=None, args={"name": "m-abc123"}, env={}, credentials=[])

    assert sandbox_id == "sb-running"
    assert looked_up == [("t3modal-controller", "m-abc123")]


def test_a_snapshot_saves_the_whole_disk_with_no_expiry_and_a_600_second_limit(monkeypatch):
    # The default 55 s limit is too short after a large install, and an image must outlive any sleep (§4.1).
    import modal

    import app

    calls = []

    class Sandbox:
        def snapshot_filesystem(self, **kwargs):
            calls.append(kwargs)
            return type("Image", (), {"object_id": "im-saved"})()

    monkeypatch.setattr(modal.Sandbox, "from_id", staticmethod(lambda sandbox_id: Sandbox()))

    assert app.ModalCloud().snapshot("sb-1") == "im-saved"
    assert calls == [{"timeout": 600, "ttl": None}]


def test_a_wake_boots_the_saved_image_rather_than_the_base_image(monkeypatch):
    import modal

    import app

    booted = []
    monkeypatch.setattr(modal.App, "lookup", staticmethod(lambda name: object()))
    monkeypatch.setattr(modal.Image, "from_id", staticmethod(lambda image_id: f"image {image_id}"))
    monkeypatch.setattr(app, "machine_image", lambda t3_version: "base image")

    def create(*args, image, **kwargs):
        booted.append(image)
        return type("Sandbox", (), {"object_id": "sb-new"})()

    monkeypatch.setattr(modal.Sandbox, "create", staticmethod(create))

    app.ModalCloud().create_sandbox(t3_version="0.1.10", image_id="im-1", args={"name": "m-abc123"}, env={}, credentials=[])
    app.ModalCloud().create_sandbox(t3_version="0.1.10", image_id=None, args={"name": "m-abc123"}, env={}, credentials=[])

    assert booted == ["image im-1", "base image"]


def test_costs_come_from_one_per_tag_stats_call_in_utc_and_skip_sandboxes_with_no_tag(monkeypatch):
    from datetime import datetime, timezone
    from decimal import Decimal
    from types import SimpleNamespace

    import modal

    import app

    calls = []
    groups = [
        SimpleNamespace(tags={"t3modal": "m_a"}, cost=Decimal("0.25")),
        SimpleNamespace(tags={"t3modal": None}, cost=Decimal("9")),
        SimpleNamespace(tags={"t3modal": "m_b"}, cost=Decimal("0.125")),
    ]

    def lookup(name):
        def stats(**kwargs):
            calls.append((name, kwargs))
            return iter(groups)

        return SimpleNamespace(sandboxes=SimpleNamespace(stats=stats))

    monkeypatch.setattr(modal.App, "lookup", staticmethod(lookup))

    found = app.ModalCloud().costs(since_ms=1_763_510_400_000, until_ms=1_763_596_800_000)

    assert found == {"m_a": 0.25, "m_b": 0.125}
    assert all(type(usd) is float for usd in found.values())
    since, until = datetime(2025, 11, 19, tzinfo=timezone.utc), datetime(2025, 11, 20, tzinfo=timezone.utc)
    assert calls == [(app.APP_NAME, {"since": since, "until": until, "group_by_tags": ["t3modal"]})]


def test_an_image_is_deleted_through_modals_image_delete(monkeypatch):
    import modal.experimental

    import app

    deleted = []
    monkeypatch.setattr(modal.experimental, "image_delete", lambda image_id: deleted.append(image_id))

    app.ModalCloud().delete_image("im-old")

    assert deleted == ["im-old"]


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def stub_daemon(monkeypatch, *, answers, exit_code=None):
    """answers lists the daemon's replies in order: a status, None for a connection error, or an
    exception to raise."""
    import copy
    import urllib.error
    import urllib.request

    import modal

    import app

    seen = []

    class Reply:
        def __init__(self, status):
            self.status = status

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def urlopen(request, timeout):
        # The controller may send one Request object many times, so each call keeps its own copy.
        request = copy.copy(request)
        request.timeout_used = timeout
        seen.append(request)
        status = answers.pop(0) if answers else None
        if isinstance(status, Exception):
            raise status
        if status is None:
            raise urllib.error.URLError("connection refused")
        if status >= 400:
            raise urllib.error.HTTPError(request.full_url, status, "error", {}, None)
        return Reply(status)

    clock = FakeClock()
    monkeypatch.setattr(app.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(app.time, "sleep", clock.sleep)
    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    sandbox = type("Sandbox", (), {"poll": lambda self: exit_code})()
    monkeypatch.setattr(modal.Sandbox, "from_id", staticmethod(lambda sandbox_id: sandbox))
    return seen, clock


def wait(app):
    from t3modal_controller.machines import Endpoint

    return app.ModalCloud().wait_for_daemon("sb-1", Endpoint(url="https://daemon.example", token="tok"), "secret")


def test_the_boot_check_asks_the_daemon_until_it_answers(monkeypatch):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[None, 401, 200])

    assert wait(app) is True
    assert len(seen) == 3
    # Modal's token goes in the query, and the machine secret in the header (ADR 0003, §7.3).
    assert seen[0].full_url == "https://daemon.example/status?_modal_connect_token=tok"
    assert seen[0].get_header("Authorization") == "Bearer secret"


def test_the_boot_check_stops_when_the_sandbox_exits(monkeypatch):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[], exit_code=1)

    assert wait(app) is False
    assert seen == []


# §6.6: A wake fails from `images[0]`
def test_the_boot_check_gives_up_after_60_seconds(monkeypatch):
    import app

    seen, clock = stub_daemon(monkeypatch, answers=[])

    assert wait(app) is False
    assert 60 <= clock.now < 62


def test_the_boot_check_keeps_asking_after_a_broken_http_reply(monkeypatch):
    import http.client

    import app

    seen, _ = stub_daemon(monkeypatch, answers=[http.client.BadStatusLine(""), http.client.IncompleteRead(b""), 200])

    assert wait(app) is True
    assert len(seen) == 3


def test_terminate_waits_until_the_sandbox_has_exited(monkeypatch):
    """A sandbox holds its name until it exits, so a wake's next boot could otherwise find the old one."""
    import modal

    import app

    calls = []

    class Sandbox:
        def terminate(self, **kwargs):
            calls.append(kwargs)

    monkeypatch.setattr(modal.Sandbox, "from_id", staticmethod(lambda sandbox_id: Sandbox()))

    app.ModalCloud().terminate("sb-1")

    assert calls == [{"wait": True}]


def test_the_timer_runs_every_minute_in_the_real_deploy_and_only_when_called_in_the_test_deploy():
    # A schedule in the test deploy would run the timer during the other real-Modal tests, at times
    # they don't control, and take one of the 5 crons Starter allows. Those tests call it directly.
    import modal

    from app import timer_schedule

    assert timer_schedule("").proto_message == modal.Period(minutes=1).proto_message
    assert timer_schedule("-it") is None


def test_cleanup_lists_the_running_sandboxes_of_the_controllers_app_by_their_machine_tag(monkeypatch):
    import modal

    import app

    class App:
        app_id = "ap-controller"

    class Sandbox:
        def __init__(self, object_id, tags):
            self.object_id, self.tags = object_id, tags

        def get_tags(self):
            return self.tags

    listed = []

    def list_running(**kwargs):
        listed.append(kwargs)
        return iter([Sandbox("sb-1", {"t3modal": "m_a"}), Sandbox("sb-2", {}), Sandbox("sb-3", {"t3modal": "m_b"})])

    monkeypatch.setattr(modal.App, "lookup", staticmethod(lambda name: App() if name == app.APP_NAME else None))
    monkeypatch.setattr(modal.Sandbox, "list", staticmethod(list_running))

    assert app.ModalCloud().list_sandboxes() == {"sb-1": "m_a", "sb-3": "m_b"}
    assert listed == [{"app_id": "ap-controller"}]


def test_a_sandbox_whose_tags_cannot_be_read_is_skipped_and_the_rest_are_listed(monkeypatch, capsys):
    import modal

    import app

    class App:
        app_id = "ap-controller"

    class Sandbox:
        def __init__(self, object_id, tags):
            self.object_id, self.tags = object_id, tags

        def get_tags(self):
            if self.tags is None:
                raise modal.exception.NotFoundError("the sandbox exited")
            return self.tags

    running = [Sandbox("sb-1", None), Sandbox("sb-2", {"t3modal": "m_b"})]
    monkeypatch.setattr(modal.App, "lookup", staticmethod(lambda name: App()))
    monkeypatch.setattr(modal.Sandbox, "list", staticmethod(lambda **kwargs: iter(running)))

    assert app.ModalCloud().list_sandboxes() == {"sb-2": "m_b"}
    assert "the sandbox exited" in capsys.readouterr().err


def a_create_that_raises(monkeypatch, error, secrets_left):
    """ModalCloud whose Sandbox.create raises error, with secrets_left the credential kinds whose
    Secrets still exist."""
    import modal

    import app

    def create(*args, **kwargs):
        raise error

    monkeypatch.setattr(modal.App, "lookup", staticmethod(lambda name: object()))
    monkeypatch.setattr(modal.Image, "from_id", staticmethod(lambda image_id: image_id))
    monkeypatch.setattr(modal.Secret, "from_dict", staticmethod(lambda env: env))
    monkeypatch.setattr(modal.Secret, "from_name", staticmethod(lambda name: name))
    monkeypatch.setattr(modal.Sandbox, "create", staticmethod(create))
    cloud = app.ModalCloud()
    monkeypatch.setattr(cloud, "credentials", lambda: dict.fromkeys(secrets_left, 0))
    return lambda: cloud.create_sandbox(t3_version="0.1.10", image_id="im-1", args={"name": "m-abc123"}, env={}, credentials=["claude", "github"])


def test_a_create_that_fails_while_a_credential_secret_is_gone_raises_missing_credential(monkeypatch):
    import modal

    from t3modal_controller.controller import MissingCredential

    create = a_create_that_raises(monkeypatch, modal.exception.NotFoundError("Secret not found"), ["claude"])

    with pytest.raises(MissingCredential, match="github"):
        create()


def test_a_create_that_fails_with_every_credential_secret_there_raises_its_own_error(monkeypatch):
    import modal

    create = a_create_that_raises(monkeypatch, modal.exception.NotFoundError("Image not found"), ["claude", "github"])

    with pytest.raises(modal.exception.NotFoundError, match="Image not found"):
        create()


def test_the_machine_image_records_the_controller_revision_for_provisioning(tmp_path):
    # The daemon's provisioner reads /opt/t3modal/revision and reports it, so the laptop can tell
    # whether a machine was set up from this deploy's files (§7.4).
    import subprocess

    from app import REVISION, revision_command

    subprocess.run(["sh", "-c", revision_command(str(tmp_path))], check=True)

    assert (tmp_path / "revision").read_text() == f"{REVISION}\n"


@pytest.mark.parametrize("bad", ["18; reboot", "", "18\n", "١٨", "²"])
def test_a_revision_that_isnt_an_ascii_number_never_reaches_the_build_shell(monkeypatch, bad):
    import app

    monkeypatch.setattr(app, "REVISION", bad)

    with pytest.raises(ValueError):
        app.revision_command()


def test_a_memory_snapshot_goes_through_modals_experimental_snapshot(monkeypatch):
    import modal

    import app

    seen = []

    class Sandbox:
        def _experimental_snapshot(self):
            return type("SandboxSnapshot", (), {"object_id": "sn-saved"})()

    monkeypatch.setattr(modal.Sandbox, "from_id", staticmethod(lambda sandbox_id: seen.append(sandbox_id) or Sandbox()))

    assert app.ModalCloud().memory_snapshot("sb-1") == "sn-saved"
    assert seen == ["sb-1"]


def stub_restore(monkeypatch, *, tags, name_taken=False, set_tags_error=None, terminate_error=None):
    """A restore of any snapshot gives sb-restored, whose tags are tags. Returns the calls Modal got."""
    import modal

    import app

    calls = []

    class Restored:
        object_id = "sb-restored"

        def get_tags(self):
            return dict(tags)

        def set_tags(self, new_tags):
            calls.append(("set_tags", new_tags))
            if set_tags_error is not None:
                raise set_tags_error

        def terminate(self, **kwargs):
            calls.append(("terminate", kwargs))
            if terminate_error is not None:
                raise terminate_error

    def from_snapshot(snapshot, *, name):
        calls.append(("restore", snapshot, name))
        if name_taken:
            raise modal.exception.AlreadyExistsError("name taken")
        return Restored()

    monkeypatch.setattr(modal.SandboxSnapshot, "from_id", staticmethod(lambda snapshot_id: f"snapshot {snapshot_id}"))
    monkeypatch.setattr(modal.Sandbox, "_experimental_from_snapshot", staticmethod(from_snapshot))
    monkeypatch.setattr(modal.Sandbox, "from_name", staticmethod(lambda app_name, name: calls.append(("from_name", app_name, name)) or Restored()))
    return calls


ARGS = {"name": "m-abc123", "tags": {"t3modal": "m_abc123"}, "runtime": "vm"}


def test_a_restore_starts_the_snapshot_under_the_machines_name(monkeypatch):
    import app

    calls = stub_restore(monkeypatch, tags={"t3modal": "m_abc123"})

    assert app.ModalCloud().restore("sn-1", args=ARGS) == "sb-restored"
    assert calls == [("restore", "snapshot sn-1", "m-abc123")]


def test_a_restore_puts_the_machines_tag_back_when_modal_drops_it(monkeypatch):
    # Cost stats and Cleanup find a machine's sandboxes by this tag (§6.4).
    import app

    calls = stub_restore(monkeypatch, tags={"other": "x"})

    app.ModalCloud().restore("sn-1", args=ARGS)

    assert calls[1:] == [("set_tags", {"other": "x", "t3modal": "m_abc123"})]


def test_a_restore_whose_name_is_taken_returns_the_running_sandbox(monkeypatch):
    # A retried wake finds the sandbox its lost worker restored.
    import app

    calls = stub_restore(monkeypatch, tags={"t3modal": "m_abc123"}, name_taken=True)

    assert app.ModalCloud().restore("sn-1", args=ARGS) == "sb-restored"
    assert calls[1:] == [("from_name", "t3modal-controller", "m-abc123")]


def test_a_restore_whose_tag_repair_fails_ends_the_newly_restored_sandbox_and_raises(monkeypatch):
    import app

    calls = stub_restore(monkeypatch, tags={}, set_tags_error=RuntimeError("tag failed"))

    with pytest.raises(RuntimeError, match="tag failed"):
        app.ModalCloud().restore("sn-1", args=ARGS)

    assert ("terminate", {"wait": True}) in calls


def test_a_restore_whose_tag_repair_and_cleanup_both_fail_raises_restore_cleanup_failed(monkeypatch):
    import app
    from t3modal_controller.controller import RestoreCleanupFailed

    stub_restore(monkeypatch, tags={}, set_tags_error=RuntimeError("tag failed"), terminate_error=RuntimeError("end failed"))

    with pytest.raises(RestoreCleanupFailed, match="end failed"):
        app.ModalCloud().restore("sn-1", args=ARGS)


def test_a_restore_of_an_existing_sandbox_whose_tag_repair_fails_surfaces_its_id_without_ending_it(monkeypatch):
    import app
    from t3modal_controller.controller import RestoreTagFailed

    calls = stub_restore(monkeypatch, tags={}, name_taken=True, set_tags_error=RuntimeError("tag failed"))

    with pytest.raises(RestoreTagFailed) as exc:
        app.ModalCloud().restore("sn-1", args=ARGS)

    assert exc.value.sandbox_id == "sb-restored"
    assert not any(call[0] == "terminate" for call in calls)


def tell(app):
    from t3modal_controller.machines import Endpoint

    return app.ModalCloud().tell_restored("sb-2", Endpoint(url="https://daemon.example", token="tok"), "secret", started_at=1234)


def test_a_restore_tells_the_daemon_its_new_sandbox_id_and_start_time_until_it_answers(monkeypatch):
    import http.client
    import json

    import app

    seen, _ = stub_daemon(monkeypatch, answers=[None, 503, 204, http.client.BadStatusLine(""), 200])

    assert tell(app) is True
    assert len(seen) == 5
    assert seen[0].get_method() == "POST"
    assert seen[0].full_url == "https://daemon.example/restored?_modal_connect_token=tok"
    assert seen[0].get_header("Authorization") == "Bearer secret"
    assert json.loads(seen[0].data) == {"sandboxId": "sb-2", "startedAt": 1234}


def test_telling_the_daemon_about_a_restore_stops_when_the_sandbox_exits(monkeypatch):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[], exit_code=1)

    assert tell(app) is False
    assert seen == []


def test_telling_the_daemon_about_a_restore_gives_up_after_30_seconds(monkeypatch):
    import app

    seen, clock = stub_daemon(monkeypatch, answers=[])

    assert tell(app) is False
    assert (clock.now, len(seen)) == (30, 30)  # one try a second


def backup(app):
    from t3modal_controller.machines import Endpoint

    return app.ModalCloud().backup_db("sb-2", Endpoint(url="https://daemon.example", token="tok"), "secret")


def test_a_checkpoint_asks_the_daemon_for_a_database_backup_until_it_answers(monkeypatch):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[None, 503, 200])

    assert backup(app) == "backed_up"
    assert len(seen) == 3
    assert seen[0].get_method() == "POST"
    assert seen[0].full_url == "https://daemon.example/backup?_modal_connect_token=tok"
    assert seen[0].get_header("Authorization") == "Bearer secret"
    # A backup of a large database takes a while, so one call may use the whole 2 minutes.
    assert seen[0].timeout_used == 120


@pytest.mark.parametrize(("status", "result"), [(409, "busy"), (404, "too_old")])
def test_a_backup_request_stops_at_once_when_the_daemon_refuses_it(monkeypatch, status, result):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[None, status, 200])

    assert backup(app) == result
    assert len(seen) == 2


def test_a_backup_request_stops_when_the_sandbox_exits(monkeypatch):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[], exit_code=1)

    assert backup(app) == "failed"
    assert seen == []


def test_a_backup_request_gives_up_after_120_seconds(monkeypatch):
    import app

    seen, clock = stub_daemon(monkeypatch, answers=[])

    assert backup(app) == "failed"
    assert (clock.now, len(seen)) == (120, 120)  # one try a second


def test_each_backup_request_waits_only_for_the_time_left(monkeypatch):
    import app

    seen, clock = stub_daemon(monkeypatch, answers=[None] * 30 + [200])

    assert backup(app) == "backed_up"
    assert [r.timeout_used for r in seen[:2]] == [120, 119]
    assert seen[-1].timeout_used == 90


def test_a_daemon_request_with_a_bad_url_fails_without_retrying(monkeypatch):
    import app

    seen, clock = stub_daemon(monkeypatch, answers=[ValueError("unknown url type")])

    assert backup(app) == "failed"
    assert (len(seen), clock.now) == (1, 0)


def test_the_end_of_a_checkpoint_releases_the_daemons_hold(monkeypatch):
    import app
    from t3modal_controller.machines import Endpoint

    seen, _ = stub_daemon(monkeypatch, answers=[200])

    app.ModalCloud().backup_done("sb-2", Endpoint(url="https://daemon.example", token="tok"), "secret")

    assert len(seen) == 1
    assert seen[0].get_method() == "POST"
    assert seen[0].full_url == "https://daemon.example/backup/done?_modal_connect_token=tok"
    assert seen[0].get_header("Authorization") == "Bearer secret"
    assert seen[0].timeout_used == 15


@pytest.mark.parametrize("answer", [None, 204, 500])
def test_a_hold_release_that_fails_raises(monkeypatch, answer):
    import http.client

    import app
    from t3modal_controller.machines import Endpoint

    stub_daemon(monkeypatch, answers=[answer])

    with pytest.raises((OSError, http.client.HTTPException)):
        app.ModalCloud().backup_done("sb-2", Endpoint(url="https://daemon.example", token="tok"), "secret")


def test_the_modal_sdk_is_pinned_to_one_exact_version():
    # The memory snapshot calls are alpha, so only a t3modal release changes the version (§4.4).
    import re
    import tomllib
    from pathlib import Path

    import modal

    root = Path(__file__).resolve().parents[1]
    deps = tomllib.loads((root / "pyproject.toml").read_text())["project"]["dependencies"]

    assert [d for d in deps if re.match(r"modal\b", d)] == [f"modal=={modal.__version__}"]
    assert re.search(rf"^modal=={re.escape(modal.__version__)} \\$", (root / "requirements.lock").read_text(), re.M)


def rollover(app):
    from t3modal_controller.machines import Endpoint

    return app.ModalCloud().rollover("sb-2", Endpoint(url="https://daemon.example", token="tok"), "secret")


@pytest.mark.parametrize(("status", "result"), [(200, "started"), (204, "failed"), (409, "busy"), (404, "too_old"), (500, "failed")])
def test_a_rollover_call_asks_the_daemon_once_and_maps_its_answer(monkeypatch, status, result):
    import app

    seen, _ = stub_daemon(monkeypatch, answers=[status, 200])

    assert rollover(app) == result
    assert len(seen) == 1
    assert seen[0].get_method() == "POST"
    assert seen[0].full_url == "https://daemon.example/rollover?_modal_connect_token=tok"
    assert seen[0].get_header("Authorization") == "Bearer secret"
    assert seen[0].timeout_used == 15


def test_a_rollover_call_raises_when_the_daemon_cant_be_reached(monkeypatch):
    import app

    stub_daemon(monkeypatch, answers=[None])

    with pytest.raises(OSError):
        rollover(app)


class FakeProcess:
    def __init__(self, code):
        self.returncode = None
        self.code = code

    def wait(self):
        self.returncode = self.code


def stub_exec(monkeypatch, code):
    import modal

    calls = []

    class Sandbox:
        def exec(self, *args, **kwargs):
            calls.append((args, kwargs))
            return FakeProcess(code)

    monkeypatch.setattr(modal.Sandbox, "from_id", staticmethod(lambda sandbox_id: Sandbox()))
    return calls


def test_clearing_the_backup_marker_removes_it_in_the_sandbox(monkeypatch):
    import app

    calls = stub_exec(monkeypatch, 0)

    app.ModalCloud().clear_db_backup("sb-2")

    assert calls == [(("rm", "-f", "/home/t3/.t3modal/db-backup.marker"), {"timeout": 30})]


def test_clearing_the_backup_marker_raises_when_rm_fails(monkeypatch):
    import app

    stub_exec(monkeypatch, 1)

    with pytest.raises(RuntimeError):
        app.ModalCloud().clear_db_backup("sb-2")
