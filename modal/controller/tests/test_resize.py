"""Resizing machines through POST /machines/{id}/resize and applying pendingSize on wake (§6.3, §9.5)."""

import json

import pytest
from fastapi.testclient import TestClient

from t3modal_controller.api import create_api
from t3modal_controller.controller import Controller
from t3modal_controller.store import StateStore
from test_api import AUTH, CONTROLLER_URL, HMAC_KEY, NOW_MS, FakeCloud, FakeNonces, FakeVolume, api_with, create, signed_request
from test_memory import Controllers, memory_sleep, wake


def make_client(tmp_path, *, cloud=None, ops=None, run_op=None):
    store = StateStore(tmp_path, FakeVolume())
    cloud = cloud or FakeCloud()
    ops = ops if ops is not None else {}
    return TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=run_op)), store, cloud, ops


def sleep_machine(client, machine_id, secret, sandbox_id, *, mode="disk", sequence=1):
    path = f"/machines/{machine_id}/sleep"
    body = json.dumps({"sandboxId": sandbox_id, "mode": mode, "sequence": sequence}).encode()
    r = signed_request(client, machine_id, secret, "POST", path, body)
    assert r.status_code == 202, r.text
    return r.json()["opId"]


def test_resizing_a_machine_sets_pending_size_and_returns_updated_view(tmp_path):
    client, _, _, _ = make_client(tmp_path)
    created = create(client, size="small").json()
    machine_id = created["id"]

    r = client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH)

    assert r.status_code == 200
    body = r.json()
    assert body["size"] == "small"
    assert body["pendingSize"] == "large"
    assert client.get(f"/machines/{machine_id}", headers=AUTH).json()["pendingSize"] == "large"


def test_resizing_to_an_unknown_size_returns_400_without_changing_state(tmp_path):
    client, _, _, _ = make_client(tmp_path)
    machine_id = create(client, size="small").json()["id"]

    r = client.post(f"/machines/{machine_id}/resize", json={"size": "huge"}, headers=AUTH)

    assert r.status_code == 400
    assert r.json()["error"] == "unknown_size"
    m = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert (m["size"], m["pendingSize"]) == ("small", None)


def test_resizing_an_unknown_machine_returns_404(tmp_path):
    client, _, _, _ = make_client(tmp_path)

    r = client.post("/machines/m_missing/resize", json={"size": "large"}, headers=AUTH)

    assert r.status_code == 404
    assert r.json()["error"] == "not_found"


def test_resizing_with_a_machine_secret_is_forbidden_and_without_auth_is_unauthorized(tmp_path):
    client, _, _, _ = make_client(tmp_path)
    created = create(client, size="small").json()
    machine_id, secret = created["id"], created["machineSecret"]
    path = f"/machines/{machine_id}/resize"
    body = json.dumps({"size": "large"}).encode()

    assert client.post(path, json={"size": "large"}).status_code == 401
    assert signed_request(client, machine_id, secret, "POST", path, body).status_code == 403


def test_resizing_to_current_size_clears_pending_size_when_not_starting(tmp_path):
    client, _, _, _ = make_client(tmp_path)
    machine_id = create(client, size="small").json()["id"]
    assert client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH).json()["pendingSize"] == "large"

    r = client.post(f"/machines/{machine_id}/resize", json={"size": "small"}, headers=AUTH)

    assert r.status_code == 200
    assert r.json()["pendingSize"] is None


def test_waking_a_stopped_machine_with_pending_size_boots_at_new_size_and_clears_pending(tmp_path):
    client, store, cloud, _ = make_client(tmp_path)
    created = create(client, size="small").json()
    machine_id, secret = created["id"], created["machineSecret"]
    sb1 = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    sleep_op_id = sleep_machine(client, machine_id, secret, sb1, mode="disk", sequence=1)

    stopped = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert stopped["power"] == "stopped"
    assert stopped["lastSleepOpId"] == sleep_op_id

    resized = client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH)
    assert resized.status_code == 200
    assert (resized.json()["size"], resized.json()["pendingSize"]) == ("small", "large")

    woke = client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH)
    assert woke.status_code == 202

    after = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert after["power"] == "running"
    assert (after["size"], after["pendingSize"]) == ("large", None)
    assert cloud.created[-1]["cpu"] == (0.25, 8)
    assert cloud.created[-1]["memory"] == (1024, 16 * 1024)
    stored = store.get(machine_id)
    assert stored is not None
    assert stored.runs[-1]["cpuLimit"] == 8
    assert stored.runs[-1]["memLimitGiB"] == 16


def test_a_failed_wake_with_pending_size_preserves_pending_size_for_the_next_wake(tmp_path):
    client, _, cloud, _ = make_client(tmp_path)
    created = create(client, size="small").json()
    machine_id, secret = created["id"], created["machineSecret"]
    sb1 = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    sleep_machine(client, machine_id, secret, sb1, mode="disk", sequence=1)
    assert client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH).status_code == 200

    cloud.fail_with = "boom"
    woke = client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH)
    assert woke.status_code == 202
    assert client.get(f"/ops/{woke.json()['opId']}", headers=AUTH).json()["status"] == "failed"

    after_fail = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert (after_fail["power"], after_fail["size"], after_fail["pendingSize"]) == ("stopped", "small", "large")

    cloud.fail_with = None
    assert client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).status_code == 202
    after_ok = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert (after_ok["power"], after_ok["size"], after_ok["pendingSize"]) == ("running", "large", None)


def test_a_resize_arriving_while_a_wake_is_booting_is_preserved_after_start_commits(tmp_path):
    queued_ops: list[str] = []
    client, store, cloud, ops = make_client(tmp_path, run_op=queued_ops.append)
    controller = Controller(
        store=store, ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL
    )
    created = create(client, size="small").json()
    machine_id, secret = created["id"], created["machineSecret"]
    controller.perform(queued_ops.pop())
    sb1 = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    sleep_op = sleep_machine(client, machine_id, secret, sb1, mode="disk", sequence=1)
    controller.perform(queued_ops.pop())
    assert sleep_op == client.get(f"/machines/{machine_id}", headers=AUTH).json()["lastSleepOpId"]

    wake_op = client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).json()["opId"]
    orig_create = cloud.create_sandbox

    def create_and_resize(**kwargs):
        sb = orig_create(**kwargs)
        assert client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH).status_code == 200
        return sb

    cloud.create_sandbox = create_and_resize
    controller.perform(wake_op)

    after = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert after["power"] == "running"
    assert (after["size"], after["pendingSize"]) == ("small", "large")
    assert cloud.created[-1]["cpu"] == (0.25, 2)


def test_resizing_a_starting_machine_back_to_old_size_while_a_pending_size_boots_records_the_revert(tmp_path):
    queued_ops: list[str] = []
    client, store, cloud, ops = make_client(tmp_path, run_op=queued_ops.append)
    controller = Controller(
        store=store, ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL
    )
    created = create(client, size="small").json()
    machine_id, secret = created["id"], created["machineSecret"]
    controller.perform(queued_ops.pop())
    sb1 = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    sleep_machine(client, machine_id, secret, sb1, mode="disk", sequence=1)
    controller.perform(queued_ops.pop())

    assert client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH).status_code == 200
    wake_op = client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).json()["opId"]
    orig_create = cloud.create_sandbox

    def create_and_revert(**kwargs):
        sb = orig_create(**kwargs)
        r = client.post(f"/machines/{machine_id}/resize", json={"size": "small"}, headers=AUTH)
        assert r.status_code == 200
        assert r.json()["pendingSize"] == "small"
        return sb

    cloud.create_sandbox = create_and_revert
    controller.perform(wake_op)

    after = client.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert after["power"] == "running"
    assert (after["size"], after["pendingSize"]) == ("large", "small")


def test_a_memory_sleep_after_http_resize_is_forced_to_disk_sleep(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.client.post("/machines", json={"name": "dev", "size": "small", "t3Version": "0.1.10"}, headers=AUTH).json()["id"]

    r = c.client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH)
    assert r.status_code == 200

    op = memory_sleep(c, machine_id)

    assert op["mode"] == "disk"
    assert c.cloud.saves == [("disk", "sb-1")]
    assert c.cloud.terminated == ["sb-1"]
    m = c.machine(machine_id)
    assert (m["size"], m["pendingSize"], m["lastSleepOpId"]) == ("small", "large", op["id"])


def test_waking_a_memory_slept_machine_after_http_resize_does_a_fresh_boot_at_the_new_size(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.client.post("/machines", json={"name": "dev", "size": "small", "t3Version": "0.1.10"}, headers=AUTH).json()["id"]
    memory_sleep(c, machine_id)

    assert c.client.post(f"/machines/{machine_id}/resize", json={"size": "large"}, headers=AUTH).status_code == 200
    wake(c, machine_id)

    assert c.cloud.restored == []
    assert c.cloud.created[-1]["image"] == "im-1"
    assert c.cloud.created[-1]["cpu"] == (0.25, 8)
    assert c.cloud.created[-1]["memory"] == (1024, 16 * 1024)
    m = c.machine(machine_id)
    assert (m["size"], m["pendingSize"]) == ("large", None)


def test_terminate_clears_last_sleep_op_id(tmp_path):
    client, _, _, _ = make_client(tmp_path)
    created = create(client, size="small").json()
    machine_id, secret = created["id"], created["machineSecret"]
    sb1 = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    sleep_op = sleep_machine(client, machine_id, secret, sb1, mode="disk", sequence=1)
    assert client.get(f"/machines/{machine_id}", headers=AUTH).json()["lastSleepOpId"] == sleep_op

    assert client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).status_code == 202
    r = client.post(f"/machines/{machine_id}/terminate", headers=AUTH)
    assert r.status_code == 200
    assert r.json()["lastSleepOpId"] is None
