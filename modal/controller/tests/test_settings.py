"""A machine's settings through PUT /machines/{id}/settings, and how a fresh boot gets them (§4.4, §6.3)."""

import json

from fastapi.testclient import TestClient

from t3modal_controller.store import StateStore
from test_api import AUTH, FakeCloud, FakeVolume, api_with, create, signed_request


def make_client(tmp_path, *, cloud=None, ops=None):
    store = StateStore(tmp_path, FakeVolume())
    cloud = cloud or FakeCloud()
    ops = ops if ops is not None else {}
    return TestClient(api_with(store=store, cloud=cloud, ops=ops, run_op=None)), store, cloud


def test_a_new_machine_reruns_commands_and_its_first_boot_says_so(tmp_path):
    client, _, cloud = make_client(tmp_path)
    machine_id = create(client).json()["id"]

    assert client.get(f"/machines/{machine_id}", headers=AUTH).json()["rerunCommands"] is True
    assert cloud.created[0]["env"]["T3MODAL_RERUN_COMMANDS"] == "1"


def test_turning_rerun_commands_off_saves_it_and_answers_with_the_machine(tmp_path):
    client, store, _ = make_client(tmp_path)
    machine_id = create(client).json()["id"]

    r = client.put(f"/machines/{machine_id}/settings", json={"rerunCommands": False}, headers=AUTH)

    assert r.status_code == 200, r.text
    assert (r.json()["id"], r.json()["rerunCommands"]) == (machine_id, False)
    assert client.get(f"/machines/{machine_id}", headers=AUTH).json()["rerunCommands"] is False
    assert store.get(machine_id).to_json()["rerunCommands"] is False
    r = client.put(f"/machines/{machine_id}/settings", json={"rerunCommands": True}, headers=AUTH)
    assert r.json()["rerunCommands"] is True


def test_the_next_fresh_boot_gets_the_setting(tmp_path):
    client, _, cloud = make_client(tmp_path)
    created = create(client).json()
    machine_id, secret = created["id"], created["machineSecret"]
    client.put(f"/machines/{machine_id}/settings", json={"rerunCommands": False}, headers=AUTH)
    sandbox_id = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    path = f"/machines/{machine_id}/sleep"
    body = json.dumps({"sandboxId": sandbox_id, "mode": "disk", "sequence": 1}).encode()
    assert signed_request(client, machine_id, secret, "POST", path, body).status_code == 202

    assert client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).status_code == 202

    assert [req["env"]["T3MODAL_RERUN_COMMANDS"] for req in cloud.created] == ["1", "0"]


def test_a_state_file_from_before_the_setting_reads_as_on_and_its_next_boot_gets_1(tmp_path):
    client, store, cloud = make_client(tmp_path)
    created = create(client).json()
    machine_id, secret = created["id"], created["machineSecret"]
    path = store._dir / f"{machine_id}.json"
    doc = json.loads(path.read_text())
    del doc["rerunCommands"]
    path.write_text(json.dumps(doc))

    assert client.get(f"/machines/{machine_id}", headers=AUTH).json()["rerunCommands"] is True
    sandbox_id = client.get(f"/machines/{machine_id}", headers=AUTH).json()["sandboxId"]
    body = json.dumps({"sandboxId": sandbox_id, "mode": "disk", "sequence": 1}).encode()
    assert signed_request(client, machine_id, secret, "POST", f"/machines/{machine_id}/sleep", body).status_code == 202
    assert client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).status_code == 202
    assert cloud.created[-1]["env"]["T3MODAL_RERUN_COMMANDS"] == "1"


def test_a_settings_body_that_isnt_one_boolean_setting_gets_400_and_changes_nothing(tmp_path):
    client, _, _ = make_client(tmp_path)
    machine_id = create(client).json()["id"]
    path = f"/machines/{machine_id}/settings"

    for body in [b"not json", b"[]", b'["rerunCommands"]', b'"rerunCommands"', b"{}", b'{"rerunCommands": "false"}', b'{"rerunCommands": 0}', b'{"rerunCommands": null}', b'{"rerunCommands": false, "other": 1}']:
        r = client.put(path, content=body, headers={**AUTH, "content-type": "application/json"})
        assert r.status_code == 400, body
        assert r.json()["error"] == "invalid_settings", body
    assert client.get(f"/machines/{machine_id}", headers=AUTH).json()["rerunCommands"] is True


def test_settings_for_an_unknown_machine_get_404(tmp_path):
    client, _, _ = make_client(tmp_path)

    r = client.put("/machines/m_missing/settings", json={"rerunCommands": False}, headers=AUTH)

    assert (r.status_code, r.json()["error"]) == (404, "not_found")


def test_settings_need_the_admin_token(tmp_path):
    client, _, _ = make_client(tmp_path)
    created = create(client).json()
    machine_id, secret = created["id"], created["machineSecret"]
    path = f"/machines/{machine_id}/settings"

    assert client.put(path, json={"rerunCommands": False}).status_code == 401
    assert signed_request(client, machine_id, secret, "PUT", path, json.dumps({"rerunCommands": False}).encode()).status_code == 403
