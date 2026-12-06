"""Rollovers before Modal's 24-hour limit: the start time every check reads, the time the laptop
warns before, and the timer's call to the daemon's /rollover (implementation.md §9.6)."""

from dataclasses import replace

import pytest
from test_api import AUTH, NOW_MS, FakeCloud, FakeVolume, a_running_machine, create
from test_memory import memory_sleep, wake
from test_power import sleep
from test_timer import MINUTE, Controllers, StoreLockedFor

HOUR = 60 * MINUTE
FORCED = 23 * HOUR + 40 * MINUTE


class SlowCloud(FakeCloud):
    """Starting a sandbox takes 40 s on the controller's clock, as a real boot takes seconds."""

    def __init__(self):
        super().__init__()
        self.c: Controllers | None = None

    def create_sandbox(self, **kw):
        self.c.now_ms += 40_000
        return super().create_sandbox(**kw)

    def restore(self, snapshot_id, *, args):
        self.c.now_ms += 40_000
        return super().restore(snapshot_id, args=args)


def slow(tmp_path) -> Controllers:
    cloud = SlowCloud()
    c = Controllers(tmp_path, cloud=cloud)
    cloud.c = c
    return c


def test_a_new_machine_rolls_over_23_hours_40_minutes_after_its_create_began(tmp_path):
    c = slow(tmp_path)

    machine_id, _, _, _ = a_running_machine(c.client)

    assert c.machine(machine_id)["rolloverAt"] == NOW_MS + FORCED


def test_a_fresh_boot_tells_the_daemon_when_its_operation_began(tmp_path):
    c = slow(tmp_path)

    a_running_machine(c.client)

    assert c.cloud.created[0]["env"]["T3MODAL_STARTED_AT"] == str(NOW_MS)


def test_a_start_whose_worker_begins_late_counts_from_when_its_operation_began(tmp_path):
    c = Controllers(tmp_path)
    op_id = create(c.held().client).json()["opId"]
    # Modal may queue the worker's call for a while.
    c.now_ms += 5 * MINUTE

    c.controller.perform(op_id)

    assert c.cloud.created[0]["env"]["T3MODAL_STARTED_AT"] == str(NOW_MS)


def test_a_memory_restore_counts_from_when_its_wake_began(tmp_path):
    c = slow(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    memory_sleep(c, machine_id)
    c.now_ms += HOUR
    began = c.now_ms

    wake(c, machine_id)

    assert c.cloud.restored == ["sb-2"]
    assert c.cloud.told_restored[-1][3] == began
    assert c.machine(machine_id)["rolloverAt"] == began + FORCED


def test_a_sleeping_machine_has_no_rollover_time(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    memory_sleep(c, machine_id)

    assert c.machine(machine_id)["rolloverAt"] is None


TIMER = 23 * HOUR + 45 * MINUTE
TAKEOVER = 23 * HOUR + 50 * MINUTE


def images(c, machine_id):
    return [(i["id"], i["kind"]) for i in c.machine(machine_id)["images"]]


def test_the_timer_asks_the_daemon_to_roll_over_a_sandbox_23_hours_45_minutes_old(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)

    c.now_ms = NOW_MS + TIMER - 1
    c.tick()
    assert c.cloud.rollovers == []

    c.now_ms += 1
    c.tick()
    assert c.cloud.rollovers == [(sandbox_id, f"https://{sandbox_id}-3774.example", secret)]


def test_a_machine_due_a_rollover_gets_no_checkpoint_since_the_rollover_saves_the_disk(tmp_path):
    c = Controllers(tmp_path)
    a_running_machine(c.client)

    c.now_ms = NOW_MS + TIMER
    c.tick()

    assert len(c.cloud.rollovers) == 1
    assert c.cloud.snapshots == []


def test_the_timer_asks_no_rollover_of_a_machine_that_is_checkpointing_or_sleeping(tmp_path):
    c = Controllers(tmp_path)
    checkpointing, _, _, _ = a_running_machine(c.client)
    sleeping, _, _, _ = a_running_machine(c.client)
    c.now_ms = NOW_MS + TIMER
    held = c.held()
    assert held.client.post(f"/machines/{checkpointing}/checkpoint", headers=AUTH).status_code == 202
    secret, sandbox_id = c.controller.machine_secret(sleeping), c.machine(sleeping)["sandboxId"]
    assert sleep(held.client, sleeping, secret, sandbox_id, now_ms=c.now_ms).status_code == 202

    c.now_ms += MINUTE
    c.tick()

    assert c.cloud.rollovers == []
    assert c.cloud.snapshots == []


def test_a_takeover_that_fails_for_one_machine_still_rolls_the_others_over(tmp_path, capsys):
    c = Controllers(tmp_path, store=StoreLockedFor(tmp_path, FakeVolume()))
    first, _, first_sandbox, _ = a_running_machine(c.client)
    second, _, second_sandbox, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"
    c.store.locked = first

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    assert c.machine(first)["sandboxId"] == first_sandbox
    assert c.cloud.snapshots == [second_sandbox]
    assert "StateLocked" in capsys.readouterr().err


def test_a_daemon_that_answers_busy_before_23_hours_50_minutes_is_asked_again_a_minute_later(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "busy"

    c.now_ms = NOW_MS + TIMER
    c.tick()
    c.cloud.rollover_result = "started"
    c.now_ms = NOW_MS + TAKEOVER - 1
    c.tick()

    assert len(c.cloud.rollovers) == 2
    assert c.cloud.snapshots == []
    assert c.machine(machine_id)["sandboxId"] == sandbox_id


# §6.6: The daemon doesn't answer the timer's `/rollover` call
@pytest.mark.parametrize("answer", ["failed", "too_old", "busy", "unreachable"])
def test_from_23_hours_50_minutes_the_controller_takes_over_when_the_daemon_doesnt_roll_over(tmp_path, capsys, answer):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    if answer == "unreachable":
        c.cloud.rollover_error = ConnectionError(f"https://{sandbox_id}-3774.example?token=secret refused")
    else:
        c.cloud.rollover_result = answer

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    m = c.machine(machine_id)
    assert c.cloud.snapshots == [sandbox_id]
    assert sandbox_id in c.cloud.terminated
    assert images(c, machine_id) == [("im-1", "sleep")]
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")
    assert c.cloud.booted["sb-2"] == "im-1"
    assert c.cloud.cleared_backups == [sandbox_id]
    assert c.cloud.backups == []  # the takeover's snapshot has no database backup
    out = capsys.readouterr().out
    assert f"machine {machine_id}: the controller rolls it over" in out
    assert "token=" not in out and ".example" not in out


@pytest.mark.parametrize("answer", ["started", "joined"])
def test_the_controller_takes_over_from_23_hours_50_minutes_even_when_the_daemon_answers_200(tmp_path, answer):
    # A daemon that answers 200 but can't finish, as with a full disk, would leave Modal to end the sandbox.
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = answer

    c.now_ms = NOW_MS + TAKEOVER - MINUTE
    c.tick()
    assert c.cloud.snapshots == []

    c.now_ms += MINUTE
    c.tick()

    assert c.cloud.snapshots == [sandbox_id]
    assert c.machine(machine_id)["sandboxId"] == "sb-2"


def test_the_timer_leaves_a_sandbox_alone_from_25_hours_since_modal_has_ended_it(tmp_path):
    c = Controllers(tmp_path)
    _, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"

    c.now_ms = NOW_MS + 25 * HOUR - 1
    c.cloud.snapshot_error = RuntimeError("sandbox not found")
    c.tick()
    assert [r[0] for r in c.cloud.rollovers] == [sandbox_id]

    c.now_ms = NOW_MS + 25 * HOUR
    c.tick()
    assert len(c.cloud.rollovers) == 1


def test_the_controller_takes_no_rollover_over_before_23_hours_50_minutes(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"

    c.now_ms = NOW_MS + TAKEOVER - 1
    c.tick()

    assert c.cloud.snapshots == []
    assert c.machine(machine_id)["sandboxId"] == sandbox_id


@pytest.mark.parametrize("begun", [23 * HOUR - MINUTE, TIMER + MINUTE])
def test_a_checkpoint_whose_worker_dies_doesnt_stop_the_takeover(tmp_path, begun):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"
    c.now_ms = NOW_MS + begun
    assert c.held().client.post(f"/machines/{machine_id}/checkpoint", headers=AUTH).status_code == 202

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    assert c.cloud.snapshots == [sandbox_id]
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")


def test_only_the_takeover_goes_ahead_over_a_running_checkpoint_from_23_hours_50_minutes(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    c.now_ms = NOW_MS + TIMER + MINUTE
    assert c.held().client.post(f"/machines/{machine_id}/checkpoint", headers=AUTH).status_code == 202

    c.now_ms = NOW_MS + TAKEOVER
    r = sleep(c.client, machine_id, secret, sandbox_id, now_ms=c.now_ms)

    assert (r.status_code, r.json()["error"]) == (409, "busy")
    assert c.machine(machine_id)["power"] == "running"


def test_the_timer_checkpoints_no_machine_from_23_hours(tmp_path):
    c = Controllers(tmp_path)
    before, _, before_sandbox, _ = a_running_machine(c.client)
    c.now_ms = NOW_MS + 23 * HOUR - 1
    c.tick()
    assert c.cloud.snapshots == [before_sandbox]

    d = Controllers(tmp_path / "other")
    a_running_machine(d.client)
    d.now_ms = NOW_MS + 23 * HOUR
    d.tick()
    assert d.cloud.snapshots == []


# §6.6: The daemon doesn't answer the timer's `/rollover` call
def test_a_takeover_whose_snapshot_fails_leaves_the_sandbox_running_and_tries_again_a_minute_later(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "too_old"
    c.cloud.snapshot_error = RuntimeError("snapshot failed")

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)
    assert c.cloud.terminated == []

    c.cloud.snapshot_error = None
    c.now_ms += MINUTE
    c.tick()
    assert c.cloud.snapshots == [sandbox_id]
    assert c.machine(machine_id)["sandboxId"] == "sb-2"


# §6.6: The daemon doesn't answer the timer's `/rollover` call
def test_a_failed_takeover_counts_as_a_failed_sleep(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "too_old"
    c.cloud.snapshot_error = RuntimeError("snapshot failed")

    c.now_ms = NOW_MS + TAKEOVER
    for _ in range(3):
        c.tick()
        c.now_ms += MINUTE

    assert c.machine(machine_id)["sleepFailures"] == 3


def test_a_takeover_image_replaces_the_older_checkpoints_as_a_sleeps_image_does(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    c.now_ms += 2 * HOUR
    c.tick()
    c.now_ms += 2 * HOUR
    c.tick()
    assert images(c, machine_id) == [("im-2", "checkpoint"), ("im-1", "checkpoint")]
    c.cloud.rollover_result = "failed"

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    assert images(c, machine_id) == [("im-3", "sleep"), ("im-2", "checkpoint")]
    assert "im-1" in c.cloud.deleted_images


def test_a_takeover_over_the_budget_leaves_the_machine_stopped_with_its_disk_saved(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    assert c.client.put("/budget", json={"monthlyUsd": 0}, headers=AUTH).status_code == 200
    c.cloud.rollover_result = "failed"

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    m = c.machine(machine_id)
    assert (m["power"], images(c, machine_id)) == ("stopped", [("im-1", "sleep")])


@pytest.mark.parametrize(
    "mark",
    [
        {"checkpointing_since": NOW_MS + TIMER - 21 * MINUTE},
        {"power": "stopping", "stopping_since": NOW_MS + TIMER - 21 * MINUTE},
    ],
)
def test_a_mark_whose_worker_died_doesnt_hold_off_the_rollover(tmp_path, mark):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    # A mark with no operation left, which the timer's stuck-operation check never clears.
    c.store.update(machine_id, lambda m: replace(m, **mark))

    c.now_ms = NOW_MS + TIMER
    c.tick()

    assert [r[0] for r in c.cloud.rollovers] == [sandbox_id]


def test_a_machine_deleted_during_the_rollover_call_gets_no_takeover(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)

    def rollover(sandbox_id, daemon, machine_secret):
        assert c.client.delete(f"/machines/{machine_id}", headers=AUTH).status_code == 200
        return "failed"

    c.cloud.rollover = rollover
    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    assert c.cloud.snapshots == []
    assert "Traceback" not in capsys.readouterr().err
    assert c.client.get(f"/machines/{machine_id}", headers=AUTH).status_code == 404


def test_a_takeover_whose_worker_fails_to_start_returns_the_machine_to_running(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"
    c.now_ms = NOW_MS + TAKEOVER

    def start(op_id):
        raise RuntimeError("spawn failed")

    c.controller.tick(start=start)

    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)


# §6.6: The daemon doesn't answer the timer's `/rollover` call
def test_a_takeover_retries_a_failed_marker_removal_once(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"
    c.cloud.clear_backup_errors = [RuntimeError("exec failed")]

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    assert c.cloud.cleared_backups == [sandbox_id, sandbox_id]
    assert c.store.get(machine_id).images[0].db_backup_stale is False
    assert "T3MODAL_DB_BACKUP_STALE" not in c.cloud.created[-1]["env"]


# §6.6: The daemon doesn't answer the timer's `/rollover` call
def test_a_takeover_whose_marker_stays_marks_its_image_so_the_next_boot_ignores_the_backup(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.rollover_result = "failed"
    c.cloud.clear_backup_errors = [RuntimeError("exec failed at https://x.example")] * 2

    c.now_ms = NOW_MS + TAKEOVER
    c.tick()

    assert c.cloud.snapshots == [sandbox_id]
    m = c.store.get(machine_id)
    assert (m.sandbox_id, m.images[0].kind, m.images[0].db_backup_stale) == ("sb-2", "sleep", True)
    assert c.cloud.created[-1]["env"]["T3MODAL_DB_BACKUP_STALE"] == "1"
    out = capsys.readouterr().out
    assert f"machine {machine_id}: sleep " in out
    assert "removing the database backup marker raised RuntimeError" in out
    assert ".example" not in out

    # The next sleep's image has a backup it can trust, so the boot after it restores as usual.
    sleep(c.client, machine_id, c.controller.machine_secret(machine_id), "sb-2", now_ms=c.now_ms)
    c.client.post(f"/machines/{machine_id}/wake", headers=AUTH, json={})
    assert "T3MODAL_DB_BACKUP_STALE" not in c.cloud.created[-1]["env"]


def test_an_image_keeps_its_stale_backup_flag_in_the_state_file():
    from t3modal_controller.machines import Image

    stale = Image("im-1", "sleep", 5, db_backup_stale=True)
    assert Image.from_json(stale.to_json()) == stale
    assert Image.from_json({"id": "im-2", "kind": "sleep", "takenAt": 5}).db_backup_stale is False
    assert "dbBackupStale" not in Image("im-2", "sleep", 5).to_json()
