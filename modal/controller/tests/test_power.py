"""Disk sleep and wake through the controller's API, with a fake Cloud in place of Modal
(implementation.md §6.2, §6.6, §9.2, §9.3)."""

import json

from fastapi.testclient import TestClient
from t3modal_controller.controller import Controller
from t3modal_controller.store import StateStore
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
    signed_headers,
)


def sleep(client, machine_id, secret, sandbox_id, *, mode="disk", now_ms=NOW_MS):
    path = f"/machines/{machine_id}/sleep"
    body = json.dumps({"sandboxId": sandbox_id, "mode": mode}).encode()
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


def test_a_sleep_in_any_mode_but_disk_is_refused_and_the_machine_keeps_running(client, cloud):
    machine_id, secret, sandbox_id, _ = a_running_machine(client)

    r = sleep(client, machine_id, secret, sandbox_id, mode="memory")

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

    for r in (sleep(client, machine_id, secret, sandbox_id), wake(client, machine_id)):
        assert r.status_code == 409
        assert r.json()["error"] == "busy"
    assert machine(client, machine_id)["power"] == "stopping"


def test_a_machine_that_is_starting_is_busy(tmp_path, cloud):
    hold = Hold(tmp_path, cloud)
    client = hold.client
    machine_id, secret, sandbox_id, _ = a_running_machine(client)
    sleep(client, machine_id, secret, sandbox_id)
    hold.on = True
    assert wake(client, machine_id).status_code == 202

    for r in (sleep(client, machine_id, secret, sandbox_id), wake(client, machine_id)):
        assert r.status_code == 409
        assert r.json()["error"] == "busy"
    assert machine(client, machine_id)["power"] == "starting"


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
    assert client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "failed"
    assert machine(client, machine_id)["power"] == "running"
