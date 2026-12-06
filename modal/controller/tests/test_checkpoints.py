"""Checkpoints while busy: every 2 hours the timer backs up a running machine's database and saves
its disk without ending the sandbox (implementation.md §9.7)."""

from test_api import AUTH, a_running_machine
from test_memory import memory_sleep, wake
from dataclasses import replace

import pytest
from t3modal_controller.store import StateStore
from test_api import FakeVolume
from test_power import checkpoint, sleep
from test_timer import MINUTE, Controllers, StoreLockedFor

HOUR = 60 * MINUTE


def images(c, machine_id):
    return [(i["id"], i["kind"]) for i in c.machine(machine_id)["images"]]


def test_the_timer_checkpoints_a_machine_that_has_run_for_more_than_2_hours_since_its_last_snapshot(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)

    c.now_ms += 2 * HOUR + MINUTE
    c.tick()

    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)
    assert images(c, machine_id) == [("im-1", "checkpoint")]
    assert c.cloud.snapshots == [sandbox_id]
    assert c.cloud.terminated == []


def test_the_timer_leaves_a_machine_alone_until_it_has_run_for_2_hours(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)

    c.now_ms += 2 * HOUR - 1
    c.tick()
    assert images(c, machine_id) == []
    assert c.cloud.snapshots == []

    c.now_ms += 1
    c.tick()
    assert images(c, machine_id) == [("im-1", "checkpoint")]


def test_the_2_hours_count_from_the_newest_image_this_sandbox_took(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    c.now_ms += HOUR
    assert checkpoint(c.client, machine_id).status_code == 202

    c.now_ms += 2 * HOUR - MINUTE
    c.tick()
    assert images(c, machine_id) == [("im-1", "checkpoint")]

    c.now_ms += MINUTE
    c.tick()
    assert images(c, machine_id) == [("im-2", "checkpoint"), ("im-1", "checkpoint")]


def test_after_a_memory_restore_the_2_hours_count_from_the_restore(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    memory_sleep(c, machine_id)
    c.now_ms += 3 * HOUR
    assert wake(c, machine_id)["status"] == "done"
    assert c.machine(machine_id)["sandboxId"] == "sb-2"

    c.now_ms += 2 * HOUR - MINUTE
    c.tick()
    assert images(c, machine_id) == [("im-1", "sleep")]

    c.now_ms += MINUTE
    c.tick()
    assert images(c, machine_id) == [("im-2", "checkpoint"), ("im-1", "sleep")]
    assert c.cloud.snapshots == ["sb-1", "sb-2"]


def test_the_timer_takes_no_checkpoint_of_a_sleeping_machine(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    sleep(c.client, machine_id, secret, sandbox_id, now_ms=c.now_ms)
    capsys.readouterr()

    c.now_ms += 3 * HOUR
    c.tick()

    assert c.cloud.snapshots == [sandbox_id]
    assert c.machine(machine_id)["power"] == "stopped"
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("operation", ["sleep", "checkpoint", "wake"])
def test_the_timer_takes_no_checkpoint_while_another_operation_holds_the_machine(tmp_path, capsys, operation):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    if operation == "wake":
        sleep(c.client, machine_id, secret, sandbox_id, now_ms=c.now_ms)
    c.now_ms += 2 * HOUR + MINUTE
    held = c.held()
    if operation == "sleep":
        assert sleep(held.client, machine_id, secret, sandbox_id, now_ms=c.now_ms).status_code == 202
    elif operation == "checkpoint":
        assert checkpoint(held.client, machine_id).status_code == 202
    else:
        assert held.client.post(f"/machines/{machine_id}/wake", json={}, headers=AUTH).status_code == 202
    saved = list(c.cloud.snapshots)
    capsys.readouterr()

    c.tick()

    assert c.cloud.snapshots == saved
    assert [o["kind"] for o in c.ops.values() if o["status"] == "running"] == [operation]
    assert capsys.readouterr().err == ""


def test_a_checkpoint_asks_the_daemon_for_a_database_backup_before_it_saves_the_disk(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)

    r = checkpoint(c.client, machine_id)

    assert c.ops[r.json()["opId"]]["status"] == "done"
    # Each backup records the sandbox, the daemon's URL, the machine secret and the snapshots taken before it.
    assert c.cloud.backups == [(sandbox_id, f"https://{sandbox_id}-3774.example", secret, 0)]
    assert c.cloud.snapshots == [sandbox_id]
    # The daemon refuses drains from the backup until the snapshot ends (§9.7).
    assert c.cloud.backup_dones == [(sandbox_id, 1)]


def test_a_checkpoint_whose_snapshot_fails_after_the_backup_frees_the_machine_and_releases_the_hold(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.snapshot_error = RuntimeError("snapshot timed out")

    r = checkpoint(c.client, machine_id)

    op = c.ops[r.json()["opId"]]
    assert (op["status"], op["error"]) == ("failed", "RuntimeError: snapshot timed out")
    assert c.store.get(machine_id).checkpointing_since is None
    assert c.cloud.backup_dones == [(sandbox_id, 0)]
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"], m["images"]) == ("running", sandbox_id, [])
    assert c.cloud.terminated == []


def test_a_checkpoint_whose_image_cannot_be_recorded_still_releases_the_hold(tmp_path):
    c = Controllers(tmp_path, store=StoreLockedFor(tmp_path, FakeVolume()))
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    op_id = checkpoint(c.held().client, machine_id).json()["opId"]
    c.store.locked = machine_id

    c.controller.perform(op_id)

    assert c.ops[op_id]["status"] == "failed"
    assert c.cloud.backup_dones == [(sandbox_id, 1)]


def test_a_failed_hold_release_is_logged_and_the_checkpoint_still_ends_done(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    c.cloud.backup_done_error = ConnectionError("connect URL gone, token tok-secret")

    r = checkpoint(c.client, machine_id)

    assert c.ops[r.json()["opId"]]["status"] == "done"
    assert images(c, machine_id) == [("im-1", "checkpoint")]
    out = capsys.readouterr()
    assert "ConnectionError" in out.out
    assert "tok-secret" not in out.out + out.err


def test_a_checkpoint_the_daemon_answers_busy_ends_at_once_so_a_sleep_can_finish(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.backup_result = "busy"

    r = checkpoint(c.client, machine_id)

    op = c.ops[r.json()["opId"]]
    assert op["status"] == "failed"
    assert "busy" in op["error"]
    assert len(c.cloud.backups) == 1
    assert (c.cloud.snapshots, c.cloud.backup_dones) == ([], [])
    assert c.store.get(machine_id).checkpointing_since is None


def test_a_daemon_too_old_to_back_up_fails_the_checkpoint_and_the_timer_waits_15_minutes(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.backup_result = "too_old"
    c.now_ms += 2 * HOUR
    c.tick()

    op, = [o for o in c.ops.values() if o["kind"] == "checkpoint"]
    assert op["status"] == "failed"
    assert "too old" in op["error"] and "#59" in op["error"]
    assert (c.cloud.snapshots, c.cloud.backup_dones) == ([], [])
    assert c.store.get(machine_id).checkpointing_since is None

    c.now_ms += 15 * MINUTE - 1
    c.tick()
    assert len(c.cloud.backups) == 1
    c.now_ms += 1
    c.tick()
    assert len(c.cloud.backups) == 2


# §6.6: A checkpoint's database backup fails
def test_a_checkpoint_whose_backup_fails_saves_nothing_frees_the_machine_and_releases_any_hold(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.backup_result = "failed"

    r = checkpoint(c.client, machine_id)

    op = c.ops[r.json()["opId"]]
    assert op["status"] == "failed"
    assert "backup" in op["error"]
    assert c.cloud.snapshots == []
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"], m["images"]) == ("running", sandbox_id, [])
    assert c.cloud.terminated == []
    # The daemon may have taken its hold though its answer never arrived.
    assert c.cloud.backup_dones == [(sandbox_id, 0)]
    c.cloud.backup_result = "backed_up"
    assert c.ops[checkpoint(c.client, machine_id).json()["opId"]]["status"] == "done"


# §6.6: A checkpoint's database backup fails
def test_a_failed_timer_checkpoint_is_tried_again_15_minutes_later_and_not_every_minute(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, sandbox_id, _ = a_running_machine(c.client)
    c.cloud.backup_result = "failed"
    c.now_ms += 2 * HOUR + MINUTE
    c.tick()
    assert len(c.cloud.backups) == 1

    c.now_ms += 14 * MINUTE
    c.tick()
    assert len(c.cloud.backups) == 1

    c.cloud.backup_result = "backed_up"
    c.now_ms += MINUTE
    c.tick()
    assert len(c.cloud.backups) == 2
    assert images(c, machine_id) == [("im-1", "checkpoint")]
    assert c.store.get(machine_id).checkpoint_tried_at == c.now_ms



class StoreThatReadsACheckpointDue(StateStore):
    """While stale, its plain reads show every machine running with no checkpoint for 3 hours, as
    a read just before another timer run or operation changed the machine would."""

    stale_at: int | None = None

    def get(self, machine_id):
        m = super().get(machine_id)
        if self.stale_at is None or m is None:
            return m
        return replace(m, power="running", started_at=self.stale_at - 3 * HOUR, images=[], checkpointing_since=None, checkpoint_tried_at=None)


@pytest.mark.parametrize("now", ["checkpointing", "checkpointed", "stopped"])
def test_a_machine_that_changed_after_the_timer_read_it_gets_no_checkpoint_and_no_error(tmp_path, capsys, now):
    store = StoreThatReadsACheckpointDue(tmp_path, FakeVolume())
    c = Controllers(tmp_path, store=store)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    c.now_ms += 2 * HOUR + MINUTE
    if now == "checkpointing":
        assert checkpoint(c.held().client, machine_id).status_code == 202
    elif now == "checkpointed":
        assert checkpoint(c.client, machine_id).status_code == 202
    else:
        sleep(c.client, machine_id, secret, sandbox_id, now_ms=c.now_ms)
    backups, snapshots = list(c.cloud.backups), list(c.cloud.snapshots)
    capsys.readouterr()
    store.stale_at = c.now_ms

    c.tick()

    assert (c.cloud.backups, c.cloud.snapshots) == (backups, snapshots)
    assert len([o for o in c.ops.values() if o["kind"] == "checkpoint"]) == (0 if now == "stopped" else 1)
    assert capsys.readouterr().err == ""


def test_a_checkpoint_that_fails_for_one_machine_still_checkpoints_the_others(tmp_path, capsys):
    c = Controllers(tmp_path, store=StoreLockedFor(tmp_path, FakeVolume()))
    first, _, _, _ = a_running_machine(c.client)
    second, _, _, _ = a_running_machine(c.client)
    c.store.locked = min(first, second)
    c.now_ms += 2 * HOUR + MINUTE

    c.tick()

    assert images(c, min(first, second)) == []
    assert [kind for _, kind in images(c, max(first, second))] == ["checkpoint"]
    assert "StateLocked" in capsys.readouterr().err


def test_a_timer_checkpoint_that_cannot_start_fails_frees_the_machine_and_is_logged(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    c.now_ms += 2 * HOUR + MINUTE

    def cannot_start(op_id):
        raise RuntimeError("spawn timed out")

    c.controller.tick(start=cannot_start)

    ops = [o for o in c.ops.values() if o["kind"] == "checkpoint"]
    assert [(o["status"], o["error"]) for o in ops] == [("failed", "RuntimeError: spawn timed out")]
    assert c.store.get(machine_id).checkpointing_since is None
    assert c.cloud.snapshots == []
    assert "spawn timed out" in capsys.readouterr().err


def test_a_checkpoint_whose_backup_call_raises_saves_nothing_frees_the_machine_and_logs_no_detail(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)

    def raises(*args):
        raise ConnectionError("connect URL gone, token tok-secret")

    c.cloud.backup_db = raises
    op_id = checkpoint(c.held().client, machine_id).json()["opId"]

    c.controller.perform(op_id)

    op = c.ops[op_id]
    assert op["status"] == "failed"
    assert c.cloud.snapshots == []
    assert c.store.get(machine_id).checkpointing_since is None
    out = capsys.readouterr()
    assert "ConnectionError" in out.out
    assert "tok-secret" not in out.out + out.err + op["error"]


class StoreThatCountsWrites(StateStore):
    writes = 0

    def update(self, machine_id, change):
        self.writes += 1
        return super().update(machine_id, change)


def test_the_timer_takes_no_lease_for_a_machine_with_no_checkpoint_due(tmp_path):
    store = StoreThatCountsWrites(tmp_path, FakeVolume())
    c = Controllers(tmp_path, store=store)
    a_running_machine(c.client)
    c.now_ms += HOUR
    store.writes = 0

    c.tick()

    assert store.writes == 0


def test_the_timer_leaves_a_slow_checkpoint_alone_after_15_minutes_until_its_mark_expires_at_20(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, _, _, _ = a_running_machine(c.client)
    c.now_ms += 2 * HOUR + MINUTE
    assert checkpoint(c.held().client, machine_id).status_code == 202
    capsys.readouterr()

    c.now_ms += 16 * MINUTE
    c.tick()
    assert [o["kind"] for o in c.ops.values()] == ["create", "checkpoint"]
    assert capsys.readouterr().err == ""
