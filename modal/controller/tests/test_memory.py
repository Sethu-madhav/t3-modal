"""Memory sleeps and memory restores through the controller's API, with a fake Cloud in place of
Modal (implementation.md §4.4, §6.6, §9.2)."""

from dataclasses import replace

import pytest
from test_api import AUTH, NOW_MS
from test_power import sleep
from test_timer import Controllers

DAY = 24 * 3600_000


def a_running_machine(c):
    r = c.client.post("/machines", json={"name": "dev", "size": "default", "t3Version": "0.1.10"}, headers=AUTH).json()
    return r["id"]


def memory_sleep(c, machine_id, *, mode="memory"):
    """The machine's daemon asks for a sleep at the current time, and the operation runs inline."""
    secret, sandbox_id = c.controller.machine_secret(machine_id), c.machine(machine_id)["sandboxId"]
    r = sleep(c.client, machine_id, secret, sandbox_id, mode=mode, now_ms=c.now_ms)
    assert r.status_code == 202, r.text
    return c.ops[r.json()["opId"]]


def test_a_memory_sleep_saves_the_disk_then_takes_a_memory_snapshot_that_ends_the_sandbox(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)

    op = memory_sleep(c, machine_id)

    assert (op["status"], op["mode"]) == ("done", "memory")
    assert c.cloud.saves == [("disk", "sb-1"), ("memory", "sb-1")]
    assert c.cloud.running == {}
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"], m["endpoints"]) == ("stopped", None, None)
    assert [i["id"] for i in m["images"]] == ["im-1"]
    assert c.store.get(machine_id).memory_snapshot_id == "sn-1"


def wake(c, machine_id):
    r = c.client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH)
    assert r.status_code == 202, r.text
    return c.ops[r.json()["opId"]]


def test_a_wake_after_a_memory_sleep_restores_the_snapshot_under_the_machines_name_and_boots_no_image(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    c.now_ms += 60_000

    op = wake(c, machine_id)

    assert op["status"] == "done"
    assert c.cloud.restored == ["sb-2"]
    restore = c.cloud.created[1]
    assert (restore["snapshot"], restore["name"], restore["tags"]) == ("sn-1", "m-" + machine_id.removeprefix("m_"), {"t3modal": machine_id})
    assert [created["image"] for created in c.cloud.created] == [None, None]
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")
    assert m["endpoints"]["daemon"]["url"] == "https://sb-2-3774.example"
    assert c.store.get(machine_id).runs[-1]["sandboxId"] == "sb-2"


def test_a_memory_restore_tells_the_daemon_its_new_sandbox_id_and_start_time(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    c.now_ms += 60_000

    wake(c, machine_id)

    secret = c.controller.machine_secret(machine_id)
    assert c.cloud.told_restored == [("sb-2", "https://sb-2-3774.example", secret, c.now_ms)]
    assert c.store.get(machine_id).started_at == c.now_ms


def test_a_wake_after_a_disk_sleep_is_a_fresh_boot_even_after_an_earlier_memory_sleep(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    wake(c, machine_id)

    op = memory_sleep(c, machine_id, mode="disk")
    stored = c.store.get(machine_id)
    assert (stored.memory_snapshot_id, stored.memory_chain_started_at) == (None, None)
    wake(c, machine_id)

    assert op["mode"] == "disk"
    assert c.cloud.restored == ["sb-2"]
    assert c.cloud.created[2]["image"] == "im-2"
    assert c.machine(machine_id)["sandboxId"] == "sb-3"


def test_a_memory_sleep_from_a_restored_sandbox_stores_a_new_snapshot_that_the_next_wake_restores(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    wake(c, machine_id)
    memory_sleep(c, machine_id)  # from sb-2, so sn-2
    wake(c, machine_id)

    assert [created.get("snapshot") for created in c.cloud.created] == [None, "sn-1", "sn-2"]


@pytest.mark.parametrize(("age", "mode"), [(6 * DAY - 1, "memory"), (6 * DAY, "disk")])
def test_a_memory_sleep_6_days_or_more_after_the_chains_first_snapshot_is_a_disk_sleep(tmp_path, age, mode):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)  # the chain's first snapshot, at NOW_MS
    c.now_ms = NOW_MS + DAY
    wake(c, machine_id)  # a restore, which continues the chain
    c.now_ms = NOW_MS + age

    op = memory_sleep(c, machine_id)

    assert op["mode"] == mode
    assert c.cloud.saves[-1] == (mode, "sb-2")
    assert "sb-2" not in c.cloud.running.values()
    assert c.machine(machine_id)["power"] == "stopped"


def test_the_first_memory_sleep_after_a_fresh_boot_starts_a_new_chain(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    wake(c, machine_id)
    c.now_ms = NOW_MS + DAY
    memory_sleep(c, machine_id, mode="disk")
    wake(c, machine_id)  # a fresh boot
    c.now_ms = NOW_MS + 5 * DAY
    memory_sleep(c, machine_id)  # a new chain's first snapshot
    wake(c, machine_id)
    c.now_ms = NOW_MS + 7 * DAY

    op = memory_sleep(c, machine_id)

    assert op["mode"] == "memory"


@pytest.mark.parametrize(("age", "restored"), [(6 * DAY - 1, True), (6 * DAY, False)])
def test_a_wake_6_days_or_more_after_the_chains_first_snapshot_is_a_fresh_boot_from_the_newest_image(tmp_path, age, restored):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    c.now_ms = NOW_MS + age

    op = wake(c, machine_id)

    assert op["status"] == "done"
    assert c.cloud.restored == (["sb-2"] if restored else [])
    assert c.cloud.created[1]["image"] == (None if restored else "im-1")
    assert c.machine(machine_id)["sandboxId"] == "sb-2"
    if not restored:
        assert c.store.get(machine_id).memory_chain_started_at is None
        assert memory_sleep(c, machine_id)["mode"] == "memory"


def test_a_wake_counts_the_chain_from_its_first_snapshot_even_when_a_later_one_is_newer(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)  # the chain's first snapshot, at NOW_MS
    c.now_ms = NOW_MS + 3 * DAY
    wake(c, machine_id)
    memory_sleep(c, machine_id)  # the second snapshot, 3 days into the chain
    c.now_ms = NOW_MS + 6 * DAY

    wake(c, machine_id)

    assert c.cloud.restored == ["sb-2"]
    assert c.cloud.created[-1]["image"] == "im-2"


def resize(c, machine_id, size="large"):
    """Sets the pending size, as POST /resize will (§9.5)."""
    c.store.update(machine_id, lambda m: replace(m, pending_size=size))


def test_a_memory_sleep_with_a_pending_resize_is_a_disk_sleep(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    resize(c, machine_id)

    op = memory_sleep(c, machine_id)

    assert op["mode"] == "disk"
    assert c.cloud.saves == [("disk", "sb-1")]
    assert c.cloud.terminated == ["sb-1"]


def test_a_wake_with_a_pending_resize_is_a_fresh_boot(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    resize(c, machine_id)

    wake(c, machine_id)

    assert c.cloud.restored == []
    assert c.cloud.created[1]["image"] == "im-1"


def claude_secret(set_at=NOW_MS):
    return {"values": {"CLAUDE_CODE_OAUTH_TOKEN": "t"}, "setAt": set_at}


def github_secret():
    return {"values": {"GH_TOKEN": "t", "GIT_USER_NAME": "n", "GIT_USER_EMAIL": "e"}, "setAt": NOW_MS}


@pytest.mark.parametrize(
    ("change", "restored"),
    [
        (lambda secrets: None, True),
        (lambda secrets: secrets.update(github=github_secret()), False),
        (lambda secrets: secrets.update(claude=claude_secret(NOW_MS + 1)), False),
        (lambda secrets: secrets.pop("claude"), False),
    ],
    ids=["unchanged", "added", "replaced", "deleted"],
)
def test_a_wake_after_a_credential_secret_changed_since_the_last_fresh_boot_is_a_fresh_boot(tmp_path, change, restored):
    c = Controllers(tmp_path)
    c.cloud.secrets["claude"] = claude_secret()
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    wake(c, machine_id)
    memory_sleep(c, machine_id)  # the restore kept the environment from the fresh boot
    change(c.cloud.secrets)

    wake(c, machine_id)

    assert c.cloud.restored == (["sb-2", "sb-3"] if restored else ["sb-2"])
    assert c.machine(machine_id)["sandboxId"] == "sb-3"


def test_a_failed_memory_snapshot_still_ends_the_sandbox_and_the_next_wake_is_a_fresh_boot_from_the_saved_disk(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    wake(c, machine_id)
    c.cloud.memory_snapshot_error = RuntimeError("snapshot failed")

    op = memory_sleep(c, machine_id)

    assert (op["status"], op["mode"]) == ("done", "disk")
    assert c.cloud.terminated == ["sb-2"]
    stored = c.store.get(machine_id)
    assert (stored.memory_snapshot_id, stored.memory_chain_started_at) == (None, None)
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"], [i["id"] for i in m["images"]]) == ("stopped", None, ["im-2", "im-1"])
    wake(c, machine_id)
    assert c.cloud.restored == ["sb-2"]
    assert c.cloud.created[2]["image"] == "im-2"


def restore_raises(c):
    c.cloud.restore_error = RuntimeError("restore failed")


def daemon_never_answers_restored(c):
    c.cloud.silent_images.add("sn-1")  # the fake's tell_restored fails for a sandbox restored from sn-1


@pytest.mark.parametrize(("fault", "ended"), [(restore_raises, []), (daemon_never_answers_restored, ["sb-2"])])
def test_a_failed_restore_ends_its_sandbox_and_boots_the_newest_image_without_setting_it_aside(tmp_path, fault, ended):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    fault(c)

    op = wake(c, machine_id)

    assert op["status"] == "done"
    assert [s for s in c.cloud.terminated if s != "sb-1"] == ended
    assert c.cloud.created[-1]["image"] == "im-1"
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", c.cloud.running["m-" + machine_id.removeprefix("m_")])
    assert ([i["id"] for i in m["images"]], m["failedImages"], m["restoredFromPrevious"]) == (["im-1"], [], False)


def test_a_failed_restore_whose_count_cannot_be_written_still_goes_on_to_a_fresh_boot(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    update = c.store.update

    def fail_once(machine_id, change):
        c.store.update = update
        raise OSError("Volume commit failed")

    def restore(snapshot_id, *, args):
        c.store.update = fail_once  # the write that clears the snapshot and counts the fallback
        raise RuntimeError("restore failed")

    c.cloud.restore = restore

    op = wake(c, machine_id)

    assert op["status"] == "done"
    m = c.machine(machine_id)
    assert (m["power"], c.cloud.booted[m["sandboxId"]]) == ("running", "im-1")
    assert c.store.get(machine_id).memory_snapshot_id is None  # the fresh boot drops it


def test_a_fresh_boot_that_meets_a_deleted_credential_secret_stores_the_credentials_it_booted_with(tmp_path):
    c = Controllers(tmp_path)
    c.cloud.listed_but_gone = [{"github"}]  # listed, then gone when the sandbox is created
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)

    wake(c, machine_id)

    assert c.cloud.restored == ["sb-2"]


def test_a_failed_restore_leaves_a_machine_that_another_run_started_meanwhile_alone(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)

    def restore(snapshot_id, *, args):
        c.store.update(machine_id, lambda m: replace(m, power="running", sandbox_id="sb-9"))
        raise RuntimeError("restore failed")

    c.cloud.restore = restore

    wake(c, machine_id)

    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"], m["memoryFallbacks"]) == ("running", "sb-9", 0)
    assert c.store.get(machine_id).memory_snapshot_id == "sn-1"


def test_a_failed_restore_leaves_another_wakes_snapshot_and_fallback_count_alone(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    seen = []

    def restore(snapshot_id, *, args):
        c.store.update(machine_id, lambda m: replace(m, power="starting", start_op_id="op-other"))
        raise RuntimeError("restore failed")

    create_sandbox = c.cloud.create_sandbox

    def inspect_before_boot(**kwargs):
        stored = c.store.get(machine_id)
        seen.append((stored.memory_snapshot_id, stored.memory_fallbacks))
        return create_sandbox(**kwargs)

    c.cloud.restore = restore
    c.cloud.create_sandbox = inspect_before_boot

    wake(c, machine_id)

    assert seen == [("sn-1", 0)]
    assert c.machine(machine_id)["memoryFallbacks"] == 0


def test_each_memory_fallback_counts_so_the_laptop_sees_3_in_a_row(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    counts = [c.machine(machine_id)["memoryFallbacks"]]
    memory_sleep(c, machine_id)
    restore_raises(c)
    wake(c, machine_id)  # a failed restore
    counts.append(c.machine(machine_id)["memoryFallbacks"])
    c.cloud.memory_snapshot_error = RuntimeError("snapshot failed")
    for _ in range(2):
        memory_sleep(c, machine_id)  # a failed memory snapshot
        counts.append(c.machine(machine_id)["memoryFallbacks"])
        wake(c, machine_id)

    assert counts == [0, 1, 2, 3]


def test_a_memory_snapshot_that_succeeds_sets_the_count_back_to_0(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    c.cloud.memory_snapshot_error = RuntimeError("snapshot failed")
    memory_sleep(c, machine_id)
    wake(c, machine_id)
    c.cloud.memory_snapshot_error = None

    memory_sleep(c, machine_id)

    assert c.machine(machine_id)["memoryFallbacks"] == 0


def test_a_memory_restore_that_succeeds_sets_the_count_back_to_0(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    c.store.update(machine_id, lambda m: replace(m, memory_fallbacks=2))

    wake(c, machine_id)

    assert c.cloud.restored == ["sb-2"]
    assert c.machine(machine_id)["memoryFallbacks"] == 0


def test_a_failed_restore_counts_and_is_never_tried_again_even_when_the_fresh_boot_fails_too(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_sleep(c, machine_id)
    restore_raises(c)
    c.cloud.silent_images.add("im-1")
    assert wake(c, machine_id)["status"] == "failed"
    c.cloud.restore_error = None
    c.cloud.silent_images.clear()

    assert wake(c, machine_id)["status"] == "done"

    assert c.cloud.restored == []
    assert c.machine(machine_id)["memoryFallbacks"] == 1


def test_a_memory_sleep_whose_disk_snapshot_fails_takes_no_memory_snapshot_and_keeps_the_sandbox_running(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    c.cloud.snapshot_error = RuntimeError("disk snapshot failed")

    op = memory_sleep(c, machine_id)

    assert op["status"] == "failed"
    assert c.cloud.saves == []
    assert c.cloud.running == {"m-" + machine_id.removeprefix("m_"): "sb-1"}
    assert c.machine(machine_id)["power"] == "running"


def test_running_a_finished_memory_sleep_again_changes_nothing(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    op = memory_sleep(c, machine_id)
    before = (c.machine(machine_id), list(c.cloud.saves), dict(c.ops))

    c.controller.perform(op["id"])

    assert (c.machine(machine_id), c.cloud.saves, c.ops) == before


def test_a_memory_sleep_whose_second_run_finishes_first_keeps_that_runs_image_and_snapshot(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    snapshot = c.cloud.snapshot

    def snapshot_then_run_again(sandbox_id):
        c.cloud.snapshot = snapshot
        image_id = snapshot(sandbox_id)
        (op_id,) = [i for i, o in c.ops.items() if o["kind"] == "sleep"]
        c.controller.perform(op_id)  # Modal runs the call again, and that run finishes first
        return image_id

    c.cloud.snapshot = snapshot_then_run_again

    op = memory_sleep(c, machine_id)

    assert (op["status"], op["mode"]) == ("done", "memory")
    assert [i["id"] for i in c.machine(machine_id)["images"]] == ["im-2"]
    assert "im-1" in c.cloud.deleted_images
    assert c.store.get(machine_id).memory_snapshot_id == "sn-1"


@pytest.mark.parametrize("fails", [False, True], ids=["snapshot taken", "snapshot failed"])
def test_a_memory_sleep_leaves_a_machine_that_stopped_stopping_during_its_memory_snapshot_alone(tmp_path, fails):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    memory_snapshot = c.cloud.memory_snapshot

    def snapshot_while_the_machine_changes(sandbox_id):
        c.store.update(machine_id, lambda m: replace(m, power="running", sandbox_id="sb-9"))
        if fails:
            raise RuntimeError("memory snapshot failed")
        return memory_snapshot(sandbox_id)

    c.cloud.memory_snapshot = snapshot_while_the_machine_changes

    op = memory_sleep(c, machine_id)

    assert op["status"] == "failed"
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"], m["memoryFallbacks"]) == ("running", "sb-9", 0)
    assert c.store.get(machine_id).memory_snapshot_id is None


def test_a_memory_sleep_keeps_the_2_newest_disk_images_and_deletes_the_older_one(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    for _ in range(2):
        memory_sleep(c, machine_id)
        wake(c, machine_id)

    memory_sleep(c, machine_id)

    assert [i["id"] for i in c.machine(machine_id)["images"]] == ["im-3", "im-2"]
    assert c.cloud.deleted_images == ["im-1"]


def memory_snapshot_fails(c):
    c.cloud.memory_snapshot_error = RuntimeError("memory snapshot failed")


@pytest.mark.parametrize("fault", [None, memory_snapshot_fails], ids=["memory sleep", "failed memory sleep"])
def test_a_memory_sleep_after_a_fallback_to_the_older_image_clears_the_flag(tmp_path, fault):
    from test_power import a_machine_with_two_sleep_images
    from test_power import wake as wake_by_client

    c = Controllers(tmp_path)
    machine_id, _ = a_machine_with_two_sleep_images(c.client)
    c.cloud.silent_images.add("im-2")
    wake_by_client(c.client, machine_id)
    assert c.machine(machine_id)["restoredFromPrevious"] is True
    if fault:
        fault(c)

    memory_sleep(c, machine_id)

    assert c.machine(machine_id)["restoredFromPrevious"] is False


@pytest.mark.parametrize("fault", [None, memory_snapshot_fails], ids=["memory sleep", "failed memory sleep"])
def test_a_memory_sleep_stops_the_machines_cost_estimate_until_the_next_wake(tmp_path, fault):
    from test_usage import HOUR, NOV_20, machine_usage, usage

    c = Controllers(tmp_path)
    c.now_ms = NOV_20
    machine_id = a_running_machine(c)
    c.now_ms = NOV_20 + HOUR
    if fault:
        fault(c)
    memory_sleep(c, machine_id)
    c.cloud.memory_snapshot_error = None
    c.now_ms = NOV_20 + 3 * HOUR
    wake(c, machine_id)
    c.now_ms = NOV_20 + 4 * HOUR

    assert machine_usage(usage(c, since_ms=NOV_20), machine_id)["estimatedUsd"] == pytest.approx(0.2)  # 2 awake hours at $0.10


def test_a_memory_sleep_that_cannot_record_its_snapshot_fails_with_the_snapshot_id_in_its_result(tmp_path):
    # The sandbox has ended, so the machine keeps its stopping mark until it expires (§6.6).
    from test_api import StoreThatFailsAfter

    c = Controllers(tmp_path, store=StoreThatFailsAfter(tmp_path, writes_allowed=4))
    machine_id = a_running_machine(c)  # 2 writes

    op = memory_sleep(c, machine_id)  # marks it stopping, records the image, then can't record the snapshot

    assert (op["status"], op["memorySnapshotId"]) == ("failed", "sn-1")
    assert "OSError" in op["error"]
    assert c.machine(machine_id)["power"] == "stopping"


def test_a_sleep_operation_recorded_before_memory_sleeps_existed_is_a_disk_sleep(tmp_path):
    c = Controllers(tmp_path)
    machine_id = a_running_machine(c)
    op_id = c.controller.begin_sleep(machine_id, sandbox_id="sb-1", mode="memory")
    del c.ops[op_id]["requestedMode"]

    c.controller.perform(op_id)

    assert c.ops[op_id]["mode"] == "disk"
    assert c.cloud.saves == [("disk", "sb-1")]
