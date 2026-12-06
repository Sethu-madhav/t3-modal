"""Disk sleep and wake through the controller's API, with a fake Cloud in place of Modal
(implementation.md §6.2, §6.6, §9.2, §9.3)."""

import json
import threading
import time
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient
from t3modal_controller.controller import Controller
from t3modal_controller.lease import Lease
from t3modal_controller.store import StateStore
from test_lease import FakeDict
from test_api import (  # noqa: F401 (client and cloud are fixtures)
    AUTH,
    CONTROLLER_URL,
    HMAC_KEY,
    NOW_MS,
    FakeCloud,
    FakeVolume,
    StoreThatFailsAfter,
    a_running_machine,
    api_with,
    client,
    cloud,
    create,
    heartbeat_body,
    signed_headers,
)


def sleep(client, machine_id, secret, sandbox_id, *, mode="disk", now_ms=NOW_MS, **extra):
    path = f"/machines/{machine_id}/sleep"
    body = json.dumps({"sandboxId": sandbox_id, "mode": mode, **extra}).encode()
    return client.post(path, content=body, headers=signed_headers(machine_id, secret, "POST", path, body, timestamp=now_ms // 1000))


def machine(client, machine_id):
    return client.get(f"/machines/{machine_id}", headers=AUTH).json()


def test_a_disk_sleep_saves_the_disk_and_ends_the_sandbox(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id)

    assert r.status_code == 202
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"], m["endpoints"]) == ("stopped", None, None)
    assert m["images"] == [{"id": "im-1", "kind": "sleep", "takenAt": NOW_MS}]
    assert cloud.snapshots == ["sb-1"]
    assert cloud.terminated == ["sb-1"]


def wake(client, machine_id):
    return client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH)


def test_a_wake_boots_a_new_sandbox_from_the_newest_image(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)

    r = wake(client, machine_id)

    assert r.status_code == 202
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")
    assert m["endpoints"]["t3"]["url"] == "https://sb-2-3773.example"
    assert [c["image"] for c in cloud.created] == [None, "im-1"]


def test_a_wake_whose_daemon_never_answers_fails_and_keeps_the_image(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    cloud.silent_images.add("im-1")

    r = wake(client, machine_id)

    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert op["status"] == "failed"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("stopped", None)
    assert "daemon" in m["error"]
    assert [i["id"] for i in m["images"]] == ["im-1"]
    assert cloud.terminated == ["sb-1", "sb-2"]
    assert cloud.daemon_waits == ["sb-2"]


def test_a_create_does_not_wait_for_the_daemon(client, cloud):
    create(client)

    assert cloud.daemon_waits == []


def a_machine_with_two_sleep_images(client):
    """Slept twice, so its images are im-2 then im-1."""
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    wake(client, machine_id)
    sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"])
    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-2", "im-1"]
    return machine_id, secret


# §6.6: A wake fails from `images[0]`
def test_a_wake_whose_newest_image_fails_boots_the_older_one_and_sets_the_failed_one_aside(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.silent_images.add("im-2")

    r = wake(client, machine_id)

    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-4")
    assert cloud.booted["sb-3"] == "im-2" and cloud.booted["sb-4"] == "im-1"
    assert "sb-3" in cloud.terminated
    assert m["restoredFromPrevious"] is True
    assert [i["id"] for i in m["images"]] == ["im-1"]
    assert [i["id"] for i in m["failedImages"]] == ["im-2"]


# §6.6: Every image fails to boot
def test_a_wake_whose_images_all_fail_never_boots_the_base_image_and_keeps_them_all(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.silent_images |= {"im-1", "im-2"}

    r = wake(client, machine_id)

    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "failed"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("stopped", None)
    assert [cloud.booted[s] for s in ("sb-3", "sb-4")] == ["im-2", "im-1"]
    assert len(cloud.created) == 4
    assert cloud.running == {}
    assert [i["id"] for i in m["images"]] == ["im-2", "im-1"]
    assert m["failedImages"] == []


def put_github(cloud):
    cloud.secrets["github"] = {"values": {"GH_TOKEN": "t", "GIT_USER_NAME": "n", "GIT_USER_EMAIL": "e"}, "setAt": NOW_MS}


# §6.6: A credential Secret disappears during a wake
def test_a_wake_that_meets_a_credential_secret_being_replaced_boots_the_newest_image_with_it(client, cloud):
    # A PUT /credentials deletes the Secret and creates it again, so a wake between the two finds it
    # gone. That says nothing about the image.
    machine_id, _ = a_machine_with_two_sleep_images(client)
    put_github(cloud)
    cloud.gone_at_create = [{"github"}]

    r = wake(client, machine_id)

    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], cloud.booted[m["sandboxId"]]) == ("running", "im-2")
    assert cloud.created[-1]["credentials"] == ["github"]
    assert [i["id"] for i in m["images"]] == ["im-2", "im-1"]
    assert (m["failedImages"], m["restoredFromPrevious"]) == ([], False)


# §6.6: A credential Secret disappears during a wake
def test_a_wake_that_meets_a_deleted_credential_secret_boots_the_newest_image_without_it(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.listed_but_gone = [{"github"}]

    r = wake(client, machine_id)

    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert cloud.booted[m["sandboxId"]] == "im-2"
    assert cloud.created[-1]["credentials"] == []
    assert ([i["id"] for i in m["images"]], m["failedImages"]) == (["im-2", "im-1"], [])


# §6.6: A credential Secret disappears during a wake
def test_a_wake_that_finds_a_credential_secret_gone_twice_fails_and_keeps_every_image(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.listed_but_gone = [{"github"}, {"github"}]
    created = len(cloud.created)

    r = wake(client, machine_id)

    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert op["status"] == "failed"
    assert "github" in op["error"]
    m = machine(client, machine_id)
    assert (m["power"], len(cloud.created)) == ("stopped", created)
    assert ([i["id"] for i in m["images"]], m["failedImages"]) == (["im-2", "im-1"], [])


def test_a_create_attaches_the_github_secret_and_so_does_a_wake(client, cloud):
    put_github(cloud)
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)

    wake(client, machine_id)

    assert [c["credentials"] for c in cloud.created] == [["github"], ["github"]]


def test_a_third_sleep_keeps_the_two_newest_images_and_deletes_the_oldest(client, cloud):
    machine_id, secret = a_machine_with_two_sleep_images(client)
    wake(client, machine_id)

    sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"])

    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-3", "im-2"]
    assert cloud.deleted_images == ["im-1"]


def test_a_sleep_after_a_fallback_keeps_the_image_that_booted_and_clears_the_flag(client, cloud):
    machine_id, secret = a_machine_with_two_sleep_images(client)
    cloud.silent_images.add("im-2")
    wake(client, machine_id)

    sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"])

    m = machine(client, machine_id)
    assert [i["id"] for i in m["images"]] == ["im-3", "im-1"]
    assert [i["id"] for i in m["failedImages"]] == ["im-2"]
    assert m["restoredFromPrevious"] is False
    assert cloud.deleted_images == []


@pytest.mark.parametrize("mode", ["hibernate", "Memory", ""])
def test_a_sleep_in_any_mode_but_disk_or_memory_is_refused_and_the_machine_keeps_running(client, cloud, mode):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id, mode=mode)

    assert r.status_code == 400
    assert r.json()["error"] == "invalid_mode"
    assert machine(client, machine_id)["power"] == "running"
    assert cloud.snapshots == []


def test_a_sleep_from_a_sandbox_that_is_not_current_is_refused(client, cloud):
    machine_id, secret, _, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, "sb-old")

    assert r.status_code == 409
    assert r.json()["error"] == "stale_sandbox"
    assert machine(client, machine_id)["power"] == "running"


# §6.6: The disk snapshot fails
def test_a_failed_snapshot_keeps_the_sandbox_running_and_fails_the_sleep(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    cloud.snapshot_error = RuntimeError("snapshot timed out")

    r = sleep(client, machine_id, secret, sandbox_id)

    assert r.status_code == 202  # the failure stays inside the operation, which on Modal runs apart
    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert op["status"] == "failed"
    assert "snapshot timed out" in op["error"]
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"], m["images"]) == ("running", sandbox_id, [])
    assert m["endpoints"] is not None
    assert cloud.terminated == []


# §6.6: The disk snapshot fails
def test_a_failed_sleep_adds_1_to_sleep_failures(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    assert machine(client, machine_id)["sleepFailures"] == 0
    cloud.snapshot_error = RuntimeError("snapshot timed out")

    for _ in range(3):
        sleep(client, machine_id, secret, sandbox_id)

    assert machine(client, machine_id)["sleepFailures"] == 3


# §6.6: The disk snapshot fails
def test_a_sleep_that_saves_the_disk_resets_sleep_failures(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    cloud.snapshot_error = RuntimeError("snapshot timed out")
    sleep(client, machine_id, secret, sandbox_id)
    sleep(client, machine_id, secret, sandbox_id)
    cloud.snapshot_error = None

    sleep(client, machine_id, secret, sandbox_id)

    assert machine(client, machine_id)["sleepFailures"] == 0


# §6.6: Writing the state file fails after a snapshot
def test_a_sleep_whose_state_write_fails_keeps_the_sandbox_and_reports_the_image(tmp_path):
    cloud = FakeCloud()
    # The create writes twice and the start of the sleep once, so the write after the snapshot fails.
    client = TestClient(api_with(store=StoreThatFailsAfter(tmp_path, writes_allowed=3), cloud=cloud))
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id)

    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert op["status"] == "failed"
    assert "Volume commit failed" in op["error"]
    assert op["imageId"] == "im-1"
    assert cloud.terminated == []
    assert cloud.deleted_images == []


# §6.6: Ending the sandbox fails after the snapshot and state write
def test_a_sleep_whose_sandbox_will_not_end_is_still_done_once_the_state_is_written(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    def terminate(sandbox_id):
        raise RuntimeError("terminate timed out")

    cloud.terminate = terminate

    r = sleep(client, machine_id, secret, sandbox_id)

    assert r.status_code == 202
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("stopped", None)
    assert [i["id"] for i in m["images"]] == ["im-1"]


def test_a_wake_of_a_running_machine_returns_its_urls_and_tokens_and_starts_nothing(client, cloud):
    machine_id, _, sandbox_id, _ = a_running_machine(client)

    r = wake(client, machine_id)

    assert r.status_code == 200
    assert r.json()["sandboxId"] == sandbox_id
    assert r.json()["endpoints"]["daemon"] == {"url": f"https://{sandbox_id}-3774.example", "token": f"tok-{sandbox_id}-3774"}
    assert len(cloud.created) == 1



class Hold:
    """Runs each operation inline, as the API does with no run_op, until held. A held operation never
    runs, so its machine stays starting or stopping."""

    def __init__(self, tmp_path, cloud):
        store, ops = StateStore(tmp_path, FakeVolume()), {}
        self.now_ms = NOW_MS
        controller = Controller(
            store=store, ops=ops, cloud=cloud, clock_ms=lambda: self.now_ms, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL
        )
        self.on = False
        self.ops = ops
        self.controller = controller
        self.perform = controller.perform
        self.client = TestClient(
            api_with(
                store=store,
                cloud=cloud,
                ops=ops,
                run_op=lambda op_id: None if self.on else controller.perform(op_id),
                clock_ms=lambda: self.now_ms,
            )
        )


def test_a_machine_that_is_stopping_is_busy(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    assert sleep(client, machine_id, secret, sandbox_id).status_code == 202

    for r in (sleep(client, machine_id, secret, sandbox_id), wake(client, machine_id), checkpoint(client, machine_id), terminate(client, machine_id), delete(client, machine_id)):
        assert r.status_code == 409
        assert r.json()["error"] == "busy"
    assert cloud.terminated == []
    assert machine(client, machine_id)["power"] == "stopping"


def test_a_machine_that_is_starting_is_busy_and_a_second_wake_joins_its_operation(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    hold.on = True
    first = wake(client, machine_id)
    assert first.status_code == 202

    for r in (sleep(client, machine_id, secret, sandbox_id), checkpoint(client, machine_id), terminate(client, machine_id), delete(client, machine_id)):
        assert r.status_code == 409
        assert r.json()["error"] == "busy"
    second = wake(client, machine_id)
    assert (second.status_code, second.json()) == (202, {"opId": first.json()["opId"]})
    assert cloud.terminated == [sandbox_id]  # by the sleep before the wake
    assert machine(client, machine_id)["power"] == "starting"


# §6.6: The controller crashes during an operation
def test_a_sleep_whose_worker_died_stops_making_the_machine_busy_after_20_minutes(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    sleep(client, machine_id, secret, sandbox_id)

    hold.now_ms = NOW_MS + 19 * 60_000
    assert wake(client, machine_id).status_code == 409

    hold.now_ms = NOW_MS + 21 * 60_000
    r = wake(client, machine_id)
    assert r.status_code == 200
    assert r.json()["sandboxId"] == sandbox_id
    assert sleep(client, machine_id, secret, sandbox_id, now_ms=hold.now_ms).status_code == 202


def test_running_a_finished_sleep_again_takes_no_second_snapshot_and_reports_done(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    op_id = sleep(client, machine_id, secret, sandbox_id).json()["opId"]

    hold.perform(op_id)

    assert cloud.snapshots == ["sb-1"]
    assert client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "done"
    assert machine(client, machine_id)["power"] == "stopped"


def a_client_whose_operations_cannot_start(tmp_path, cloud):
    state = {"broken": False}

    def run_op(op_id):
        if state["broken"]:
            raise RuntimeError("spawn timed out")
        controller.perform(op_id)

    store, ops = StateStore(tmp_path, FakeVolume()), {}
    controller = Controller(store=store, ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL)
    return TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=run_op)), state


def test_a_sleep_that_cannot_start_leaves_the_machine_running(tmp_path, cloud):
    client, state = a_client_whose_operations_cannot_start(tmp_path, cloud)
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    state["broken"] = True

    r = sleep(client, machine_id, secret, sandbox_id)

    assert r.status_code == 503
    assert r.json()["error"] == "start_failed"
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "failed"
    assert machine(client, machine_id)["power"] == "running"


def test_a_wake_that_cannot_start_leaves_the_machine_stopped(tmp_path, cloud):
    client, state = a_client_whose_operations_cannot_start(tmp_path, cloud)
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    state["broken"] = True

    r = wake(client, machine_id)

    assert r.status_code == 503
    assert r.json()["error"] == "start_failed"
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "failed"
    m = machine(client, machine_id)
    assert m["power"] == "stopped"
    assert [i["id"] for i in m["images"]] == ["im-1"]


def test_running_a_failed_sleep_again_takes_no_snapshot_of_the_running_machine(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    cloud.snapshot_error = RuntimeError("snapshot timed out")
    op_id = sleep(client, machine_id, secret, sandbox_id).json()["opId"]
    cloud.snapshot_error = None

    hold.perform(op_id)

    assert cloud.snapshots == []
    op = client.get(f"/ops/{op_id}", headers=AUTH).json()
    assert op["status"] == "failed"
    assert "snapshot timed out" in op["error"]
    assert machine(client, machine_id)["power"] == "running"


def checkpoint(client, machine_id):
    return client.post(f"/machines/{machine_id}/checkpoint", json={}, headers=AUTH)


def test_a_checkpoint_saves_the_disk_and_leaves_the_sandbox_running(client, cloud):
    machine_id, _, sandbox_id, _ = a_running_machine(client)

    r = checkpoint(client, machine_id)

    assert r.status_code == 202
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)
    assert m["endpoints"] is not None
    assert m["images"] == [{"id": "im-1", "kind": "checkpoint", "takenAt": NOW_MS}]
    assert cloud.snapshots == [sandbox_id]
    assert cloud.terminated == []


def test_a_new_checkpoint_replaces_the_old_checkpoint_and_never_the_last_sleeps_image(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    wake(client, machine_id)
    checkpoint(client, machine_id)

    checkpoint(client, machine_id)

    m = machine(client, machine_id)
    assert [(i["id"], i["kind"]) for i in m["images"]] == [("im-3", "checkpoint"), ("im-1", "sleep")]
    assert cloud.deleted_images == ["im-2"]


def test_with_two_checkpoints_and_no_sleep_image_a_third_checkpoint_drops_the_oldest(client, cloud):
    machine_id, _, _, _ = a_running_machine(client)
    checkpoint(client, machine_id)
    checkpoint(client, machine_id)

    checkpoint(client, machine_id)

    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-3", "im-2"]
    assert cloud.deleted_images == ["im-1"]


def test_a_machine_with_a_checkpoint_in_progress_is_busy_but_a_wake_still_returns_its_urls(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    assert checkpoint(client, machine_id).status_code == 202

    for r in (checkpoint(client, machine_id), sleep(client, machine_id, secret, sandbox_id), terminate(client, machine_id), delete(client, machine_id)):
        assert r.status_code == 409
        assert r.json()["error"] == "busy"
    assert cloud.terminated == []
    r = wake(client, machine_id)
    assert r.status_code == 200
    assert r.json()["sandboxId"] == sandbox_id
    assert machine(client, machine_id)["power"] == "running"


def test_a_checkpoint_of_a_stopped_machine_is_refused(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)

    r = checkpoint(client, machine_id)

    assert r.status_code == 409
    assert r.json()["error"] == "not_running"
    assert cloud.snapshots == ["sb-1"]
    assert machine(client, machine_id)["power"] == "stopped"


def test_a_checkpoint_leaves_sleep_failures_as_it_was(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    cloud.snapshot_error = RuntimeError("snapshot timed out")
    sleep(client, machine_id, secret, sandbox_id)
    cloud.snapshot_error = None

    r = checkpoint(client, machine_id)

    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    assert machine(client, machine_id)["sleepFailures"] == 1


def test_a_failed_checkpoint_snapshot_fails_the_operation_and_frees_the_machine(client, cloud):
    machine_id, _, sandbox_id, _ = a_running_machine(client)
    cloud.snapshot_error = RuntimeError("snapshot timed out")

    r = checkpoint(client, machine_id)

    assert r.status_code == 202
    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert op["status"] == "failed"
    assert "snapshot timed out" in op["error"]
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"], m["images"]) == ("running", sandbox_id, [])
    assert cloud.terminated == []
    cloud.snapshot_error = None
    assert checkpoint(client, machine_id).status_code == 202


def test_a_checkpoint_that_cannot_start_frees_the_machine(tmp_path, cloud):
    client, state = a_client_whose_operations_cannot_start(tmp_path, cloud)
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    state["broken"] = True

    r = checkpoint(client, machine_id)

    assert r.status_code == 503
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "failed"
    state["broken"] = False
    assert sleep(client, machine_id, secret, sandbox_id).status_code == 202


def test_a_checkpoint_whose_state_write_fails_reports_the_image(tmp_path):
    cloud = FakeCloud()
    # The create writes twice and the start of the checkpoint once, so the write after the snapshot fails.
    client = TestClient(api_with(store=StoreThatFailsAfter(tmp_path, writes_allowed=3), cloud=cloud))
    machine_id, _, _, _ = a_running_machine(client)

    r = checkpoint(client, machine_id)

    assert r.status_code == 202
    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert op["status"] == "failed"
    assert "Volume commit failed" in op["error"]
    assert op["imageId"] == "im-1"
    assert cloud.terminated == []
    assert cloud.deleted_images == []


# §6.6: A sleep's or checkpoint's worker dies
def test_a_checkpoint_whose_worker_died_stops_making_the_machine_busy_after_20_minutes(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    checkpoint(client, machine_id)

    hold.now_ms = NOW_MS + 19 * 60_000
    assert sleep(client, machine_id, secret, sandbox_id, now_ms=hold.now_ms).status_code == 409

    hold.now_ms = NOW_MS + 21 * 60_000
    assert sleep(client, machine_id, secret, sandbox_id, now_ms=hold.now_ms).status_code == 202


def test_running_a_finished_checkpoint_again_takes_no_second_snapshot(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, _, _, _ = a_running_machine(client)
    op_id = checkpoint(client, machine_id).json()["opId"]

    hold.perform(op_id)

    assert cloud.snapshots == ["sb-1"]
    assert client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "done"
    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-1"]


def terminate(client, machine_id):
    return client.post(f"/machines/{machine_id}/terminate", json={}, headers=AUTH)


def test_terminate_ends_the_sandbox_without_a_snapshot_and_keeps_the_images(client, cloud):
    machine_id, _, sandbox_id, _ = a_running_machine(client)
    checkpoint(client, machine_id)

    r = terminate(client, machine_id)

    assert r.status_code == 200
    assert (r.json()["power"], r.json()["sandboxId"], r.json()["endpoints"]) == ("stopped", None, None)
    assert cloud.terminated == [sandbox_id]
    assert cloud.snapshots == [sandbox_id]
    m = machine(client, machine_id)
    assert m["power"] == "stopped"
    assert [i["id"] for i in m["images"]] == ["im-1"]
    assert cloud.deleted_images == []


def a_cloud_whose_sandboxes_will_not_end(cloud):
    def will_not_end(sandbox_id):
        raise RuntimeError("terminate timed out")

    cloud.terminate = will_not_end


def test_terminate_of_a_sandbox_that_will_not_end_answers_502_and_changes_nothing(client, cloud):
    machine_id, _, sandbox_id, _ = a_running_machine(client)
    a_cloud_whose_sandboxes_will_not_end(cloud)

    r = terminate(client, machine_id)

    assert r.status_code == 502
    assert r.json()["error"] == "terminate_failed"
    assert "terminate timed out" in r.json()["message"]
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)


def test_terminate_of_a_stopped_machine_changes_nothing(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    hold.now_ms = NOW_MS + 60_000

    r = terminate(client, machine_id)

    assert r.status_code == 200
    assert (r.json()["power"], r.json()["stoppedAt"]) == ("stopped", NOW_MS)
    assert cloud.terminated == [sandbox_id]


def delete(client, machine_id):
    return client.delete(f"/machines/{machine_id}", headers=AUTH)


def test_delete_ends_the_sandbox_and_removes_the_images_the_failed_images_and_the_state(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    cloud.silent_images.add("im-2")
    wake(client, machine_id)
    sandbox_id = machine(client, machine_id)["sandboxId"]

    r = delete(client, machine_id)

    assert r.status_code == 200
    assert cloud.terminated[-1] == sandbox_id
    assert sorted(cloud.deleted_images) == ["im-1", "im-2"]
    assert client.get(f"/machines/{machine_id}", headers=AUTH).status_code == 404
    assert delete(client, machine_id).status_code == 404


def test_delete_of_a_sandbox_that_will_not_end_answers_502_and_deletes_nothing(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    checkpoint(client, machine_id)
    a_cloud_whose_sandboxes_will_not_end(cloud)

    r = delete(client, machine_id)

    assert r.status_code == 502
    assert r.json()["error"] == "delete_failed"
    assert cloud.deleted_images == []
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"], [i["id"] for i in m["images"]]) == ("running", sandbox_id, ["im-1"])


def test_delete_skips_an_image_that_will_not_delete_and_still_removes_the_rest(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)

    def delete_image(image_id):
        if image_id == "im-2":
            raise RuntimeError("image not found")
        cloud.deleted_images.append(image_id)

    cloud.delete_image = delete_image

    r = delete(client, machine_id)

    assert r.status_code == 200
    assert cloud.deleted_images == ["im-1"]
    assert client.get(f"/machines/{machine_id}", headers=AUTH).status_code == 404


def test_a_checkpoint_whose_machine_stopped_before_it_ran_saves_nothing_and_fails(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, _, _, _ = a_running_machine(client)
    hold.on = True
    op_id = checkpoint(client, machine_id).json()["opId"]
    hold.now_ms = NOW_MS + 21 * 60_000
    assert terminate(client, machine_id).status_code == 200

    hold.perform(op_id)

    assert cloud.snapshots == []
    op = client.get(f"/ops/{op_id}", headers=AUTH).json()
    assert (op["status"], op["error"]) == ("failed", "no checkpoint in progress")


def test_a_heartbeat_is_accepted_once_a_dead_sleeps_mark_expires(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    sleep(client, machine_id, secret, sandbox_id)
    hold.now_ms = NOW_MS + 21 * 60_000
    path = f"/machines/{machine_id}/heartbeat"
    body = heartbeat_body(sandbox_id)

    r = client.post(path, content=body, headers=signed_headers(machine_id, secret, "POST", path, body, timestamp=hold.now_ms // 1000))

    assert r.status_code == 200
    assert machine(client, machine_id)["lastHeartbeatAt"] == hold.now_ms


# §6.6: A sleep's or checkpoint's worker dies
def test_a_sleep_whose_worker_died_counts_once_as_a_failed_sleep(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    sleep(client, machine_id, secret, sandbox_id)
    path = f"/machines/{machine_id}/heartbeat"
    body = heartbeat_body(sandbox_id)

    for minutes in (21, 22):
        hold.now_ms = NOW_MS + minutes * 60_000
        headers = signed_headers(machine_id, secret, "POST", path, body, timestamp=hold.now_ms // 1000)
        assert client.post(path, content=body, headers=headers).status_code == 200
        m = machine(client, machine_id)
        assert (m["power"], m["sleepFailures"]) == ("running", 1), minutes


def test_a_refused_sleep_leaves_sleep_failures_as_it_was(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    cloud.snapshot_error = RuntimeError("snapshot timed out")
    sleep(client, machine_id, secret, sandbox_id)
    cloud.snapshot_error = None

    stale = sleep(client, machine_id, secret, "sb-old")
    assert (stale.status_code, stale.json()["error"]) == (409, "stale_sandbox")
    hold.on = True
    sleep(client, machine_id, secret, sandbox_id)
    busy = sleep(client, machine_id, secret, sandbox_id, sequence=99)
    assert (busy.status_code, busy.json()["error"]) == (409, "busy")

    assert machine(client, machine_id)["sleepFailures"] == 1


def test_running_a_finished_create_again_after_a_sleep_keeps_it_done(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, create_op = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)

    hold.perform(create_op)

    assert client.get(f"/ops/{create_op}", headers=AUTH).json()["status"] == "done"
    assert len(cloud.created) == 1


def overlapping_runs(cloud, hold, op_id):
    """While the first run's snapshot is in progress, a second run of the same operation runs to the end."""
    snapshot = cloud.snapshot

    def first_snapshot(sandbox_id):
        cloud.snapshot = snapshot
        hold.perform(op_id)
        return snapshot(sandbox_id)

    cloud.snapshot = first_snapshot


def test_a_sleep_run_that_overlaps_a_finished_one_deletes_its_own_image(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    op_id = sleep(client, machine_id, secret, sandbox_id).json()["opId"]
    overlapping_runs(cloud, hold, op_id)

    hold.perform(op_id)

    assert client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], [i["id"] for i in m["images"]]) == ("stopped", ["im-1"])
    assert cloud.deleted_images == ["im-2"]


def test_a_checkpoint_run_that_overlaps_a_finished_one_deletes_its_own_image(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, _, _, _ = a_running_machine(client)
    hold.on = True
    op_id = checkpoint(client, machine_id).json()["opId"]
    overlapping_runs(cloud, hold, op_id)

    hold.perform(op_id)

    assert client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "done"
    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-1"]
    assert cloud.deleted_images == ["im-2"]


class StoreThatFailsOneWrite(StateStore):
    """A state store whose given write fails, counting from 1. Every other write works."""

    def __init__(self, root, failing_write: int):
        super().__init__(root, FakeVolume())
        self.writes, self.failing_write = 0, failing_write

    def update(self, machine_id, change):
        self.writes += 1
        if self.writes == self.failing_write:
            raise OSError("Volume commit failed")
        return super().update(machine_id, change)

    def put(self, machine):
        self.writes += 1
        super().put(machine)


# §6.6: Writing the state file fails after a snapshot
def test_a_sleep_whose_state_write_fails_once_returns_the_machine_to_running(tmp_path):
    cloud = FakeCloud()
    # The create writes twice and the start of the sleep once, so the write after the snapshot fails.
    client = TestClient(api_with(store=StoreThatFailsOneWrite(tmp_path, failing_write=4), cloud=cloud))
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id)

    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["imageId"]) == ("failed", "im-1")
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"], m["sleepFailures"]) == ("running", sandbox_id, 1)
    assert cloud.terminated == []
    assert sleep(client, machine_id, secret, sandbox_id).status_code == 202


def test_a_checkpoint_whose_state_write_fails_once_frees_the_machine(tmp_path):
    cloud = FakeCloud()
    client = TestClient(api_with(store=StoreThatFailsOneWrite(tmp_path, failing_write=4), cloud=cloud))
    machine_id, _, _, _ = a_running_machine(client)

    r = checkpoint(client, machine_id)

    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["imageId"]) == ("failed", "im-1")
    assert checkpoint(client, machine_id).status_code == 202


class StoreWhoseDeletesFail(StateStore):
    def delete(self, machine_id):
        raise OSError("Volume commit failed")


def test_a_delete_whose_state_will_not_go_keeps_the_images_the_state_names(tmp_path, cloud):
    client = TestClient(api_with(store=StoreWhoseDeletesFail(tmp_path, FakeVolume()), cloud=cloud))
    machine_id, _, _, _ = a_running_machine(client)
    checkpoint(client, machine_id)

    r = delete(client, machine_id)

    assert r.status_code == 502
    assert r.json()["error"] == "delete_failed"
    assert cloud.deleted_images == []
    assert [i["id"] for i in machine(client, machine_id)["images"]] == ["im-1"]


def test_a_delete_whose_sandbox_ends_after_its_mark_expired_leaves_a_sleep_begun_meanwhile_stopping(tmp_path, cloud):
    store, ops, now = StateStore(tmp_path, FakeVolume()), {}, [NOW_MS]
    client = TestClient(api_with(store=store, cloud=cloud, ops=ops, clock_ms=lambda: now[0]))
    held = TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=lambda op_id: None, clock_ms=lambda: now[0]))
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    end = cloud.terminate

    def end_after_21_minutes(sid):
        # The delete's stopping mark expires after 20 minutes, and the machine's daemon asks to sleep.
        cloud.terminate = end
        now[0] += 21 * 60_000
        assert sleep(held, machine_id, secret, sandbox_id, now_ms=now[0]).status_code == 202
        end(sid)

    cloud.terminate = end_after_21_minutes

    assert delete(client, machine_id).status_code == 409

    assert machine(client, machine_id)["power"] == "stopping"


def test_a_wake_run_whose_boot_check_fails_leaves_the_sandbox_another_run_made_current(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, _ = a_machine_with_two_sleep_images(client)
    hold.on = True
    op_id = wake(client, machine_id).json()["opId"]
    wait_for_daemon = cloud.wait_for_daemon

    def first_check_fails_after_another_run_finishes(sandbox_id, daemon, machine_secret):
        cloud.wait_for_daemon = wait_for_daemon
        hold.perform(op_id)  # adopts this same sandbox by its name, and the machine runs on it
        return False

    cloud.wait_for_daemon = first_check_fails_after_another_run_finishes

    hold.perform(op_id)

    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-3")
    assert "sb-3" not in cloud.terminated
    assert client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "done"


def test_running_a_create_again_after_its_machine_was_deleted_keeps_it_done(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, _, _, create_op = a_running_machine(client)
    assert delete(client, machine_id).status_code == 200

    hold.perform(create_op)

    assert client.get(f"/ops/{create_op}", headers=AUTH).json()["status"] == "done"
    assert len(cloud.created) == 1


def test_an_unknown_machine_is_404_for_wake_checkpoint_terminate_and_delete(client):
    for r in (wake(client, "m_nope"), checkpoint(client, "m_nope"), terminate(client, "m_nope"), delete(client, "m_nope")):
        assert (r.status_code, r.json()["error"]) == (404, "not_found")


def test_a_checkpoint_after_two_sleeps_replaces_the_older_sleep_image(client, cloud):
    machine_id, _ = a_machine_with_two_sleep_images(client)
    wake(client, machine_id)

    checkpoint(client, machine_id)

    assert [(i["id"], i["kind"]) for i in machine(client, machine_id)["images"]] == [("im-3", "checkpoint"), ("im-2", "sleep")]
    assert cloud.deleted_images == ["im-1"]


def test_one_machines_secret_cannot_sleep_another_machine(client, cloud):
    a_id, _, a_sandbox, _ = a_running_machine(client)
    b_id, b_secret, _, _ = a_running_machine(client)
    path = f"/machines/{a_id}/sleep"
    body = json.dumps({"sandboxId": a_sandbox, "mode": "disk"}).encode()

    r = client.post(path, content=body, headers=signed_headers(b_id, b_secret, "POST", path, body))

    assert r.status_code == 403
    assert machine(client, a_id)["power"] == "running"
    assert cloud.snapshots == []


class TwoContainers:
    """2 API containers over one state folder, each with its own process lock, sharing the cloud, the
    operations and the lease Dict. An operation runs only when the test calls run."""

    def __init__(self, tmp_path, cloud):
        leases, ops = FakeDict(), {}
        self.ops = ops
        self.launched: list[str] = []

        def container():
            lease = Lease(leases, clock_ms=lambda: time.time_ns() // 1_000_000, sleep=time.sleep)
            store = StateStore(tmp_path, FakeVolume(), lock=threading.Lock(), lease=lease)
            return TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=self.launched.append))

        self.a, self.b = container(), container()
        self.run = Controller(
            store=StateStore(tmp_path, FakeVolume()), ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL
        ).perform

    def a_stopped_machine(self) -> str:
        r = create(self.a).json()
        self.run(r["opId"])
        assert terminate(self.a, r["id"]).status_code == 200
        self.launched.clear()
        return r["id"]


def at_once(*requests):
    """Sends the requests from separate threads at the same moment and returns the answers in order."""
    ready = threading.Barrier(len(requests))
    answers = [None] * len(requests)

    def send(i, request):
        ready.wait()
        answers[i] = request()

    threads = [threading.Thread(target=send, args=(i, r)) for i, r in enumerate(requests)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    return answers


# §6.6: A laptop wake and a timer wake race
def test_two_wakes_at_once_from_two_containers_start_one_sandbox_and_share_one_operation(tmp_path, cloud):
    two = TwoContainers(tmp_path, cloud)
    machine_id = two.a_stopped_machine()

    first, second = at_once(lambda: wake(two.a, machine_id), lambda: wake(two.b, machine_id))

    assert (first.status_code, second.status_code) == (202, 202), (first.json(), second.json())
    assert first.json()["opId"] == second.json()["opId"]
    assert two.launched == [first.json()["opId"]]
    assert [op["id"] for op in two.ops.values() if op["kind"] == "wake"] == two.launched
    two.run(two.launched[0])
    m = machine(two.a, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")
    assert len(cloud.created) == 2  # the create's sandbox, then the wake's


# §6.6: A laptop wake and a timer wake race
def test_a_wake_while_a_create_is_starting_the_machine_joins_the_create(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    hold.on = True
    created = create(hold.client).json()

    r = wake(hold.client, created["id"])

    assert (r.status_code, r.json()) == (202, {"opId": created["opId"]})
    assert cloud.created == []


def state_file(tmp_path, machine_id):
    """The machine's state file, whose format §6.2 documents."""
    return json.loads((tmp_path / "machines" / f"{machine_id}.json").read_text())


def test_the_state_file_names_the_starting_operation_only_while_the_machine_is_starting(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    hold.on = True
    created = create(hold.client).json()
    assert state_file(tmp_path, created["id"])["startOpId"] == created["opId"]

    hold.perform(created["opId"])
    assert state_file(tmp_path, created["id"])["power"] == "running"
    assert state_file(tmp_path, created["id"])["startOpId"] is None

    terminate(hold.client, created["id"])
    cloud.fail_with = "VM sandbox could not start"
    woke = wake(hold.client, created["id"]).json()
    hold.perform(woke["opId"])
    assert state_file(tmp_path, created["id"])["power"] == "stopped"
    assert state_file(tmp_path, created["id"])["startOpId"] is None


def requests_while_the_sandbox_ends(client, cloud, machine_id, secret, sandbox_id):
    """Makes the cloud send a sleep, a wake and a read of the machine while it ends the sandbox, and
    returns their answers."""
    seen = {}
    end = cloud.terminate

    def end_after_the_requests(ending):
        if not seen:
            seen["sleep"] = sleep(client, machine_id, secret, sandbox_id)
            seen["wake"] = wake(client, machine_id)
            seen["power"] = machine(client, machine_id)["power"]
        end(ending)

    cloud.terminate = end_after_the_requests
    return seen


@pytest.mark.parametrize("end", [terminate, delete])
def test_terminate_and_delete_make_the_machine_busy_while_its_sandbox_ends(client, cloud, end):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    seen = requests_while_the_sandbox_ends(client, cloud, machine_id, secret, sandbox_id)

    assert end(client, machine_id).status_code == 200

    assert seen["power"] == "stopping"
    for kind in ("sleep", "wake"):
        assert (seen[kind].status_code, seen[kind].json()["error"]) == (409, "busy"), kind
    assert cloud.terminated == [sandbox_id]
    assert cloud.snapshots == []


def new_endpoints(client, machine_id):
    return client.post(f"/machines/{machine_id}/endpoints", headers=AUTH)


def test_new_endpoints_give_a_running_machine_fresh_tokens_and_store_them(client, cloud):
    machine_id, _, sandbox_id, _ = a_running_machine(client)

    r = new_endpoints(client, machine_id)

    assert r.status_code == 200
    assert r.json()["endpoints"] == {
        "t3": {"url": f"https://{sandbox_id}-3773.example", "token": f"tok-{sandbox_id}-3773-2"},
        "daemon": {"url": f"https://{sandbox_id}-3774.example", "token": f"tok-{sandbox_id}-3774-2"},
    }
    assert machine(client, machine_id)["endpoints"] == r.json()["endpoints"]
    assert len(cloud.created) == 1


def test_new_endpoints_for_a_stopped_or_missing_machine_are_refused(client, cloud):
    machine_id, _, _, _ = a_running_machine(client)
    terminate(client, machine_id)

    stopped, missing = new_endpoints(client, machine_id), new_endpoints(client, "m_nope")

    assert (stopped.status_code, stopped.json()["error"]) == (409, "not_running")
    assert (missing.status_code, missing.json()["error"]) == (404, "not_found")
    assert machine(client, machine_id)["endpoints"] is None


def test_new_endpoints_for_a_starting_or_stopping_machine_are_busy_and_a_checkpoint_does_not_stop_them(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    checkpointing, _, _, _ = a_running_machine(client)
    stopping, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    starting = create(client).json()["id"]
    assert checkpoint(client, checkpointing).status_code == 202
    assert sleep(client, stopping, secret, sandbox_id).status_code == 202

    for machine_id in (starting, stopping):
        r = new_endpoints(client, machine_id)
        assert (r.status_code, r.json()["error"]) == (409, "busy"), machine_id
    assert new_endpoints(client, checkpointing).status_code == 200


def test_new_endpoints_made_while_the_machine_moved_to_another_sandbox_are_not_stored(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    connect = cloud.connect
    moved = []

    def connect_while_the_machine_sleeps_and_wakes(ending, port):
        if not moved:
            moved.append(True)
            sleep(client, machine_id, secret, sandbox_id)
            wake(client, machine_id)
        return connect(ending, port)

    cloud.connect = connect_while_the_machine_sleeps_and_wakes

    r = new_endpoints(client, machine_id)

    assert (r.status_code, r.json()["error"]) == (409, "busy")
    m = machine(client, machine_id)
    assert m["sandboxId"] == "sb-2"
    assert m["endpoints"]["t3"]["url"] == "https://sb-2-3773.example"


def test_new_endpoints_are_made_once_a_dead_sleeps_mark_expires(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True
    sleep(client, machine_id, secret, sandbox_id)
    hold.now_ms = NOW_MS + 21 * 60_000

    r = new_endpoints(client, machine_id)

    assert r.status_code == 200
    assert r.json()["endpoints"]["t3"]["token"] == f"tok-{sandbox_id}-3773-2"
    assert machine(client, machine_id)["power"] == "running"


# §6.6: A wake finds a sandbox with the same name running
def test_a_wake_that_adopts_a_sandbox_still_running_under_the_machines_name_stores_fresh_tokens(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    end = cloud.terminate
    a_cloud_whose_sandboxes_will_not_end(cloud)
    sleep(client, machine_id, secret, sandbox_id)  # stopped in the state, still running on Modal
    cloud.terminate = end

    r = wake(client, machine_id)

    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "done"
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)
    assert m["endpoints"]["t3"]["token"] == f"tok-{sandbox_id}-3773-2"
    assert m["endpoints"]["daemon"]["token"] == f"tok-{sandbox_id}-3774-2"
    assert len(cloud.created) == 1


class OpsThatFailToWrite(dict):
    def __setitem__(self, key, value):
        raise ConnectionError("Modal Dict unreachable")


def test_a_wake_whose_operation_cannot_be_recorded_leaves_the_machine_stopped(tmp_path, cloud):
    client = TestClient(api_with(store=StateStore(tmp_path, FakeVolume()), cloud=cloud), raise_server_exceptions=False)
    machine_id, _, _, _ = a_running_machine(client)
    terminate(client, machine_id)
    failing = TestClient(api_with(store=StateStore(tmp_path, FakeVolume()), cloud=cloud, ops=OpsThatFailToWrite()), raise_server_exceptions=False)

    assert wake(failing, machine_id).status_code == 500

    assert machine(client, machine_id)["power"] == "stopped"
    assert state_file(tmp_path, machine_id)["startOpId"] is None


@pytest.mark.parametrize("ended", ["failed", "done", "missing"])
def test_a_wake_of_a_machine_left_starting_by_an_operation_that_ended_starts_a_new_wake(tmp_path, cloud, ended):
    hold = Hold(tmp_path, cloud)
    machine_id, secret, sandbox_id, _ = a_running_machine(hold.client)
    sleep(hold.client, machine_id, secret, sandbox_id)
    hold.on = True
    stuck = wake(hold.client, machine_id).json()["opId"]
    if ended == "missing":
        del hold.ops[stuck]
    else:
        hold.ops[stuck]["status"] = ended  # its worker ended the operation but never wrote the machine
    hold.on = False

    r = wake(hold.client, machine_id)

    assert r.status_code == 202
    assert r.json()["opId"] != stuck
    assert hold.ops[r.json()["opId"]]["status"] == "done"
    assert machine(hold.client, machine_id)["power"] == "running"


class StoreThatReadsAStaleStoppedMachineOnce(StateStore):
    """Once armed, its next plain read shows the machine stopped, as a read just before another
    container's wake finished would."""

    armed = False

    def get(self, machine_id):
        m = super().get(machine_id)
        if self.armed and m is not None:
            self.armed = False
            return replace(m, power="stopped", sandbox_id=None, endpoints=None)
        return m


def test_a_wake_that_finds_the_machine_running_by_the_time_it_writes_returns_its_urls(tmp_path, cloud):
    store = StoreThatReadsAStaleStoppedMachineOnce(tmp_path, FakeVolume())
    client = TestClient(api_with(store=store, cloud=cloud))
    machine_id, _, sandbox_id, _ = a_running_machine(client)
    store.armed = True

    r = wake(client, machine_id)

    assert r.status_code == 200
    assert r.json()["sandboxId"] == sandbox_id
    assert len(cloud.created) == 1
    assert machine(client, machine_id)["power"] == "running"


class StoreThatWakesBeforeItDeletes(StateStore):
    """Sends a wake just before it removes a machine's state, as another client could."""

    wake = None

    def delete(self, machine_id, **kwargs):
        if self.wake is not None:
            self.answer, self.wake = self.wake(machine_id), None
        return super().delete(machine_id, **kwargs)


def test_a_wake_while_delete_removes_the_state_is_busy_and_boots_nothing(tmp_path, cloud):
    store = StoreThatWakesBeforeItDeletes(tmp_path, FakeVolume())
    client = TestClient(api_with(store=store, cloud=cloud))
    machine_id, _, sandbox_id, _ = a_running_machine(client)
    store.wake = lambda machine_id: wake(client, machine_id)

    assert delete(client, machine_id).status_code == 200

    assert store.answer.status_code == 409
    assert len(cloud.created) == 1
    assert cloud.terminated == [sandbox_id]
    assert client.get(f"/machines/{machine_id}", headers=AUTH).status_code == 404


class StoreThatCannotDelete(StateStore):
    def delete(self, machine_id, **kwargs):
        raise OSError("Volume commit failed")


def test_a_delete_whose_state_will_not_go_leaves_the_machine_stopped_with_its_images(tmp_path, cloud):
    client = TestClient(api_with(store=StoreThatCannotDelete(tmp_path, FakeVolume()), cloud=cloud), raise_server_exceptions=False)
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    checkpoint(client, machine_id)

    r = delete(client, machine_id)

    assert (r.status_code, r.json()["error"]) == (502, "delete_failed")

    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("stopped", None)
    assert [i["id"] for i in m["images"]] == ["im-1"]
    assert cloud.terminated == [sandbox_id]
    assert cloud.deleted_images == []


def test_new_endpoints_whose_tokens_cannot_be_made_answer_502_and_keep_the_old_tokens(client, cloud):
    machine_id, _, _, _ = a_running_machine(client)
    before = machine(client, machine_id)["endpoints"]
    cloud.fail_connect = "connect token refused"

    r = new_endpoints(client, machine_id)

    assert (r.status_code, r.json()["error"]) == (502, "connect_failed")
    assert machine(client, machine_id)["endpoints"] == before


def test_new_endpoints_that_fail_because_the_machine_was_terminated_meanwhile_answer_not_running(client, cloud):
    machine_id, _, _, _ = a_running_machine(client)

    def connect_to_a_sandbox_that_ends_first(sandbox_id, port):
        terminate(client, machine_id)
        raise RuntimeError(f"sandbox {sandbox_id} has finished")

    cloud.connect = connect_to_a_sandbox_that_ends_first

    r = new_endpoints(client, machine_id)

    assert (r.status_code, r.json()["error"]) == (409, "not_running")


def test_a_wake_whose_state_write_fails_leaves_no_operation_behind(tmp_path, cloud):
    ops = {}
    # The create writes twice and the sleep twice, so the wake's write is the 5th.
    store = StoreThatFailsOneWrite(tmp_path, failing_write=5)
    client = TestClient(api_with(store=store, cloud=cloud, ops=ops), raise_server_exceptions=False)
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    kinds = [op["kind"] for op in ops.values()]

    assert wake(client, machine_id).status_code == 500

    assert [op["kind"] for op in ops.values()] == kinds
    assert machine(client, machine_id)["power"] == "stopped"


def test_new_endpoints_that_fail_because_the_machine_moved_meanwhile_are_busy(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    def connect_to_a_sandbox_that_sleeps_first(ending, port):
        cloud.connect = connect
        sleep(client, machine_id, secret, sandbox_id)
        wake(client, machine_id)
        raise RuntimeError(f"sandbox {ending} has finished")

    connect, cloud.connect = cloud.connect, connect_to_a_sandbox_that_sleeps_first

    r = new_endpoints(client, machine_id)

    assert (r.status_code, r.json()["error"]) == (409, "busy")
    assert machine(client, machine_id)["sandboxId"] == "sb-2"


def test_a_delete_whose_sandbox_took_20_minutes_to_end_keeps_a_machine_another_operation_took_meanwhile(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, _, _, _ = a_running_machine(client)
    hold.on = True
    end = cloud.terminate

    def end_after_21_minutes(sandbox_id):
        hold.now_ms += 21 * 60_000  # the stopping mark is dead, so a checkpoint may begin
        assert checkpoint(client, machine_id).status_code == 202
        end(sandbox_id)

    cloud.terminate = end_after_21_minutes

    r = delete(client, machine_id)

    assert (r.status_code, r.json()["error"]) == (409, "busy")
    assert client.get(f"/machines/{machine_id}", headers=AUTH).status_code == 200
    assert cloud.deleted_images == []


def test_a_disk_sleep_records_last_sleep_sequence_and_acked(client):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id, sequence=7, acked=True)

    assert r.status_code == 202
    assert machine(client, machine_id)["lastSleep"] == {"sequence": 7, "acked": True}


def test_a_disk_sleep_without_sequence_clears_last_sleep(client):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id, sequence=7, acked=True)
    wake(client, machine_id)

    sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"])

    assert machine(client, machine_id)["lastSleep"] is None


@pytest.mark.parametrize("sequence", [-1, 0, True, False, "7", 1.5])
def test_a_sleep_with_an_invalid_sequence_is_refused(client, cloud, sequence):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id, sequence=sequence)

    assert r.status_code == 400
    assert r.json()["error"] == "invalid_sequence"
    assert machine(client, machine_id)["power"] == "running"
    assert cloud.snapshots == []


def test_a_failed_disk_sleep_leaves_last_sleep_unchanged(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id, sequence=3, acked=True)
    wake(client, machine_id)
    cloud.snapshot_error = RuntimeError("snapshot failed")

    r = sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"], sequence=4, acked=False)

    assert r.status_code == 202
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "failed"
    assert machine(client, machine_id)["lastSleep"] == {"sequence": 3, "acked": True}


def test_a_disk_sleep_with_wake_after_wakes_the_machine_and_records_wake_op_id(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id, sequence=1, acked=True, wakeAfter=True)

    assert r.status_code == 202
    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["mode"]) == ("done", "disk")
    assert op["wakeOpId"] is not None
    wake_op = client.get(f"/ops/{op['wakeOpId']}", headers=AUTH).json()
    assert (wake_op["kind"], wake_op["status"]) == ("wake", "done")
    m = machine(client, machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")
    assert m["lastSleep"] == {"sequence": 1, "acked": True}
    assert cloud.terminated == ["sb-1"]


def test_a_second_wake_after_within_10_minutes_sleeps_and_leaves_the_machine_stopped(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    first = sleep(client, machine_id, secret, sandbox_id, wakeAfter=True, now_ms=hold.now_ms)
    assert first.status_code == 202
    assert machine(client, machine_id)["power"] == "running"

    hold.now_ms += 10 * 60_000 - 1
    second = sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"], wakeAfter=True, now_ms=hold.now_ms)

    assert second.status_code == 202
    op = client.get(f"/ops/{second.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["mode"], op.get("wakeOpId"), op.get("wakeSkipped")) == ("done", "disk", None, "too_soon")
    assert machine(client, machine_id)["power"] == "stopped"


def test_a_wake_after_10_minutes_later_wakes_the_machine_again(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    sleep(client, machine_id, secret, sandbox_id, wakeAfter=True, now_ms=hold.now_ms)
    assert machine(client, machine_id)["sandboxId"] == "sb-2"

    hold.now_ms += 10 * 60_000
    second = sleep(client, machine_id, secret, "sb-2", wakeAfter=True, now_ms=hold.now_ms)

    op = client.get(f"/ops/{second.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["mode"]) == ("done", "disk")
    assert op["wakeOpId"] is not None
    assert (machine(client, machine_id)["power"], machine(client, machine_id)["sandboxId"]) == ("running", "sb-3")


def test_a_wake_after_over_the_budget_finishes_the_sleep_records_blocked_at_and_does_not_use_the_10_minute_window(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    assert client.put("/budget", json={"monthlyUsd": 0}, headers=AUTH).status_code == 200

    first = sleep(client, machine_id, secret, sandbox_id, wakeAfter=True, now_ms=hold.now_ms)
    op = client.get(f"/ops/{first.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["mode"], op.get("wakeSkipped")) == ("done", "disk", "budget_exceeded")
    assert machine(client, machine_id)["power"] == "stopped"
    assert client.get("/budget", headers=AUTH).json()["blockedAt"] == hold.now_ms

    # Raising the budget and waking via admin, then doing a wakeAfter within 10 minutes must succeed
    # because the budget-refused wakeAfter did not consume the 10-minute window.
    assert client.put("/budget", json={"monthlyUsd": 20}, headers=AUTH).status_code == 200
    assert wake(client, machine_id).status_code == 202
    hold.now_ms += 60_000
    second = sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"], wakeAfter=True, now_ms=hold.now_ms)
    op2 = client.get(f"/ops/{second.json()['opId']}", headers=AUTH).json()
    assert op2["wakeOpId"] is not None
    assert machine(client, machine_id)["power"] == "running"


def test_admin_and_due_wakes_do_not_share_rate_limits_with_wake_after(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    # Admin wake right before a wakeAfter sleep does not block wakeAfter.
    sleep(client, machine_id, secret, sandbox_id, now_ms=hold.now_ms)
    wake(client, machine_id)
    hold.now_ms += 60_000
    r = sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"], wakeAfter=True, now_ms=hold.now_ms)
    assert client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["wakeOpId"] is not None
    assert machine(client, machine_id)["power"] == "running"

    # A wakeAfter does not consume the timer's 15-minute due-wake limit.
    hold.now_ms += 60_000
    due_at = hold.now_ms + 60_000
    sb = machine(client, machine_id)["sandboxId"]
    hb_path = f"/machines/{machine_id}/heartbeat"
    hb_body = heartbeat_body(sb, nextDueAt=due_at)
    assert client.post(hb_path, content=hb_body, headers=signed_headers(machine_id, secret, "POST", hb_path, hb_body, timestamp=hold.now_ms // 1000)).status_code == 200
    sleep(client, machine_id, secret, sb, now_ms=hold.now_ms)
    hold.controller.tick(start=hold.perform)
    assert machine(client, machine_id)["power"] == "running"


def test_a_wake_after_skips_the_wake_if_ending_the_sandbox_failed(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    cloud.terminate = lambda sid: (_ for _ in ()).throw(RuntimeError("terminate timed out"))

    r = sleep(client, machine_id, secret, sandbox_id, wakeAfter=True)

    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["mode"], op.get("wakeOpId"), op.get("wakeSkipped")) == ("done", "disk", None, "terminate_failed")
    assert machine(client, machine_id)["power"] == "stopped"
    assert len(cloud.created) == 1


def test_a_wake_after_whose_wake_spawn_fails_fails_the_wake_and_restores_the_10_minute_window(tmp_path, cloud):
    store, ops = StateStore(tmp_path, FakeVolume()), {}
    now = [NOW_MS]
    controller = Controller(store=store, ops=ops, cloud=cloud, clock_ms=lambda: now[0], hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL)
    fail_wake_spawn = [False]

    def run_op(op_id):
        if ops[op_id]["kind"] == "wake" and fail_wake_spawn[0]:
            raise RuntimeError("spawn failed")
        controller.perform(op_id, start=run_op)

    client = TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=run_op, clock_ms=lambda: now[0]))
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    fail_wake_spawn[0] = True

    r = sleep(client, machine_id, secret, sandbox_id, wakeAfter=True, now_ms=now[0])
    op = client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()
    assert (op["status"], op["mode"], op.get("wakeSkipped")) == ("done", "disk", "start_failed")
    assert machine(client, machine_id)["power"] == "stopped"
    wake_ops = [o for o in ops.values() if o["kind"] == "wake"]
    assert len(wake_ops) == 1 and wake_ops[0]["status"] == "failed"

    # Because the wake never spawned, the 10-minute window was restored.
    fail_wake_spawn[0] = False
    assert wake(client, machine_id).status_code == 202
    now[0] += 60_000
    r2 = sleep(client, machine_id, secret, machine(client, machine_id)["sandboxId"], wakeAfter=True, now_ms=now[0])
    assert client.get(f"/ops/{r2.json()['opId']}", headers=AUTH).json()["wakeOpId"] is not None
    assert machine(client, machine_id)["power"] == "running"


def test_retrying_sleep_for_the_same_sandbox_and_sequence_joins_the_active_sleep_op(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    hold.on = True

    first = sleep(client, machine_id, secret, sandbox_id, sequence=4, acked=True, now_ms=hold.now_ms)
    assert first.status_code == 202
    op_id = first.json()["opId"]

    # Retry with the same sandboxId and sequence joins the existing op without launching another.
    retry = sleep(client, machine_id, secret, sandbox_id, sequence=4, acked=True, now_ms=hold.now_ms)
    assert retry.status_code == 202
    assert retry.json()["opId"] == op_id
    assert [id for id, op in hold.ops.items() if op["kind"] == "sleep"] == [op_id]

    # A different sequence, no sequence, or a different sandbox still gets 409 busy.
    assert sleep(client, machine_id, secret, sandbox_id, sequence=5, now_ms=hold.now_ms).status_code == 409
    assert sleep(client, machine_id, secret, sandbox_id, now_ms=hold.now_ms).status_code == 409
    assert sleep(client, machine_id, secret, "sb-other", sequence=4, now_ms=hold.now_ms).status_code == 409


def test_replaying_a_wake_after_sleep_after_the_machine_already_started_or_woke_reports_done(tmp_path, cloud):
    store, ops = StateStore(tmp_path, FakeVolume()), {}
    controller = Controller(store=store, ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL)
    client = TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=lambda op_id: None))
    machine_id, secret, sandbox_id, create_op = a_running_machine_held(client, controller)

    # Simulate a worker crash between _wake_after() and _end_op(): sleep op is still "running",
    # machine already moved to starting (and later running) with lastSleep.sequence == 9.
    r = sleep(client, machine_id, secret, sandbox_id, sequence=9, acked=True, wakeAfter=True)
    sleep_op_id = r.json()["opId"]
    from t3modal_controller.machines import LastSleep
    store.update(
        machine_id,
        lambda m: replace(
            m,
            power="starting",
            sandbox_id=None,
            stopping_since=None,
            start_op_id="op_wake_1",
            last_sleep=LastSleep(sequence=9, acked=True),
        ),
    )

    controller.perform(sleep_op_id)

    op = ops[sleep_op_id]
    assert (op["status"], op["mode"], op.get("wakeOpId")) == ("done", "disk", "op_wake_1")

    # Also when the wake already finished and the machine is running with matching lastSleep.sequence.
    ops[sleep_op_id]["status"] = "running"
    ops[sleep_op_id].pop("endedAt", None)
    ops[sleep_op_id].pop("wakeOpId", None)
    store.update(machine_id, lambda m: replace(m, power="running", sandbox_id="sb-2", start_op_id=None))
    controller.perform(sleep_op_id)
    assert (ops[sleep_op_id]["status"], ops[sleep_op_id]["mode"]) == ("done", "disk")

    # A different lastSleep.sequence must still report failed.
    ops[sleep_op_id]["status"] = "running"
    ops[sleep_op_id].pop("endedAt", None)
    store.update(machine_id, lambda m: replace(m, last_sleep=LastSleep(sequence=8, acked=True)))
    controller.perform(sleep_op_id)
    assert ops[sleep_op_id]["status"] == "failed"


def a_running_machine_held(client, controller):
    r = create(client).json()
    controller.perform(r["opId"])
    m = client.get(f"/machines/{r['id']}", headers=AUTH).json()
    return r["id"], r["machineSecret"], m["sandboxId"], r["opId"]
