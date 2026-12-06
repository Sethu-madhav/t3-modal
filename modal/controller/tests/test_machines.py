"""How a machine's state file changes as the controller creates and starts it (implementation.md §6.2, §9.1, §9.2)."""

from dataclasses import replace

import pytest

from t3modal_controller.machines import (
    Endpoint,
    IllegalTransition,
    Image,
    Machine,
    StaleSandbox,
    heartbeat,
    new_machine,
    start_failed,
    started,
)
from t3modal_controller.sizes import resources

ENDPOINTS = {
    "t3": Endpoint(url="https://t3.example", token="tok-t3"),
    "daemon": Endpoint(url="https://daemon.example", token="tok-daemon"),
}


def a_new_machine() -> Machine:
    return new_machine(id="m_1", name="dev", size="default", t3_version="0.1.10")


def test_a_new_machine_is_starting_from_the_base_image_with_no_sandbox():
    m = a_new_machine()

    assert m.power == "starting"
    assert m.sandbox_id is None
    assert m.images == []
    assert m.endpoints is None


def test_a_started_sandbox_makes_the_machine_running_with_both_connect_urls():
    m = started(a_new_machine(), sandbox_id="sb-1", endpoints=ENDPOINTS, resources=resources("default"), now_ms=5_000)

    assert m.power == "running"
    assert m.sandbox_id == "sb-1"
    assert m.started_at == 5_000
    assert m.endpoints == ENDPOINTS
    assert m.runs == [{"sandboxId": "sb-1", "start": 5_000, "end": 0, "cpuLimit": 4, "memLimitGiB": 8}]


def test_a_failed_start_leaves_the_machine_stopped_with_the_error():
    m = start_failed(a_new_machine(), error="VM sandbox could not start", now_ms=7_000)

    assert m.power == "stopped"
    assert m.sandbox_id is None
    assert m.stopped_at == 7_000
    assert m.error == "VM sandbox could not start"


def test_a_running_machine_cannot_be_started_again():
    m = started(a_new_machine(), sandbox_id="sb-1", endpoints=ENDPOINTS, resources=resources("default"), now_ms=5_000)

    with pytest.raises(IllegalTransition):
        started(m, sandbox_id="sb-2", endpoints=ENDPOINTS, resources=resources("default"), now_ms=6_000)


def a_running_machine() -> Machine:
    return started(a_new_machine(), sandbox_id="sb-1", endpoints=ENDPOINTS, resources=resources("default"), now_ms=5_000)


def test_a_heartbeat_from_the_current_sandbox_records_its_time_and_schedule():
    m = heartbeat(a_running_machine(), sandbox_id="sb-1", next_due_at=90_000, keep_awake_until=60_000, now_ms=8_000)

    assert m.power == "running"
    assert m.last_heartbeat_at == 8_000
    assert m.next_due_at == 90_000
    assert m.keep_awake_until == 60_000


def test_a_heartbeat_can_clear_the_schedule():
    m = heartbeat(a_running_machine(), sandbox_id="sb-1", next_due_at=90_000, keep_awake_until=60_000, now_ms=8_000)

    m = heartbeat(m, sandbox_id="sb-1", next_due_at=None, keep_awake_until=0, now_ms=9_000)

    assert m.next_due_at is None
    assert m.keep_awake_until == 0


@pytest.mark.parametrize(
    ("machine", "sandbox_id"),
    [(a_running_machine(), "sb-old"), (a_new_machine(), "sb-1"), (start_failed(a_new_machine(), error="x", now_ms=1), "sb-1")],
    ids=["an older sandbox", "a starting machine", "a stopped machine"],
)
def test_a_heartbeat_from_a_sandbox_that_is_not_current_is_refused(machine, sandbox_id):
    with pytest.raises(StaleSandbox):
        heartbeat(machine, sandbox_id=sandbox_id, next_due_at=None, keep_awake_until=0, now_ms=8_000)


def test_the_state_file_round_trips_through_json_with_the_plans_field_names():
    m = heartbeat(a_running_machine(), sandbox_id="sb-1", next_due_at=90_000, keep_awake_until=60_000, now_ms=8_000)

    doc = m.to_json()

    assert doc["id"] == "m_1"
    assert doc["sandboxId"] == "sb-1"
    assert doc["endpoints"]["t3"] == {"url": "https://t3.example", "token": "tok-t3"}
    assert (doc["lastHeartbeatAt"], doc["nextDueAt"], doc["keepAwakeUntil"]) == (8_000, 90_000, 60_000)
    assert Machine.from_json(doc) == m


def test_a_sleeping_machines_images_round_trip_as_records_with_the_plans_field_names():
    m = Machine(
        id="m_1", name="dev", size="default", t3_version="0.1.10", power="stopping", stopping_since=7_000,
        images=[Image(id="im-2", kind="checkpoint", taken_at=6_000), Image(id="im-1", kind="sleep", taken_at=5_000)],
    )

    doc = m.to_json()

    assert doc["power"] == "stopping"
    assert doc["stoppingSince"] == 7_000
    assert doc["images"] == [
        {"id": "im-2", "kind": "checkpoint", "takenAt": 6_000},
        {"id": "im-1", "kind": "sleep", "takenAt": 5_000},
    ]
    assert Machine.from_json(doc) == m


def test_a_checkpoint_in_progress_round_trips_with_the_plans_field_name():
    m = Machine(id="m_1", name="dev", size="default", t3_version="0.1.10", power="running", checkpointing_since=7_000)

    doc = m.to_json()

    assert doc["checkpointingSince"] == 7_000
    assert Machine.from_json(doc) == m
    del doc["checkpointingSince"]
    assert Machine.from_json(doc).checkpointing_since is None  # a file written before PR 2 still loads


def test_last_sleep_and_wake_after_log_round_trip_and_default_cleanly_for_older_files():
    from t3modal_controller.machines import LastSleep

    m = Machine(
        id="m_1", name="dev", size="default", t3_version="0.1.10", power="stopped",
        last_sleep=LastSleep(sequence=9, acked=True), wake_after_log=[90_000, 10_000],
    )

    doc = m.to_json()

    assert doc["lastSleep"] == {"sequence": 9, "acked": True}
    assert doc["wakeAfterLog"] == [90_000, 10_000]
    assert Machine.from_json(doc) == m
    del doc["lastSleep"]
    del doc["wakeAfterLog"]
    loaded = Machine.from_json(doc)
    assert (loaded.last_sleep, loaded.wake_after_log) == (None, [])


def test_resized_sets_and_clears_pending_size_and_keeps_starting_revert():
    from t3modal_controller.machines import resized

    stopped = Machine(id="m_1", name="dev", size="default", t3_version="0.1.10", power="stopped")
    queued = resized(stopped, size="large")
    assert queued.pending_size == "large"

    cleared = resized(queued, size="default")
    assert cleared.pending_size is None

    starting_with_pending = Machine(
        id="m_1", name="dev", size="default", t3_version="0.1.10", power="starting", pending_size="large", start_op_id="op_1"
    )
    reverted = resized(starting_with_pending, size="default")
    assert reverted.pending_size == "default"

    starting_plain = Machine(id="m_1", name="dev", size="default", t3_version="0.1.10", power="starting", start_op_id="op_1")
    assert resized(starting_plain, size="default").pending_size is None


def test_started_applies_booted_size_and_preserves_a_newer_pending_size():
    starting = Machine(
        id="m_1", name="dev", size="default", t3_version="0.1.10", power="starting", pending_size="large", start_op_id="op_1"
    )
    applied = started(
        starting, sandbox_id="sb-1", endpoints=ENDPOINTS, resources=resources("large"), now_ms=5_000, op_id="op_1", size="large"
    )
    assert (applied.size, applied.pending_size) == ("large", None)
    assert applied.runs[-1]["cpuLimit"] == 8
    assert applied.runs[-1]["memLimitGiB"] == 16

    raced = started(
        starting, sandbox_id="sb-2", endpoints=ENDPOINTS, resources=resources("default"), now_ms=6_000, op_id="op_1", size="default"
    )
    assert (raced.size, raced.pending_size) == ("default", "large")


def test_last_sleep_op_id_is_recorded_on_sleep_cleared_on_terminate_and_defaults_for_older_files():
    from t3modal_controller.machines import memory_sleep_failed, memory_slept, slept, stopping, terminated

    running = a_running_machine()
    m_stopping = stopping(running, sandbox_id="sb-1", now_ms=6_000, op_id="op_sleep_1", sequence=1)
    m_slept = slept(m_stopping, image=Image(id="im-1", kind="sleep", taken_at=7_000), now_ms=7_000)
    assert m_slept.last_sleep_op_id == "op_sleep_1"

    doc = m_slept.to_json()
    assert doc["lastSleepOpId"] == "op_sleep_1"
    assert Machine.from_json(doc) == m_slept
    del doc["lastSleepOpId"]
    assert Machine.from_json(doc).last_sleep_op_id is None

    m_mem_slept = memory_slept(m_stopping, snapshot_id="sn-1", now_ms=7_000)
    assert m_mem_slept.last_sleep_op_id == "op_sleep_1"

    m_mem_failed = memory_sleep_failed(m_stopping, now_ms=7_000)
    assert m_mem_failed.last_sleep_op_id == "op_sleep_1"

    m_with_prev = Machine(
        id="m_1", name="dev", size="default", t3_version="0.1.10", power="stopping", last_sleep_op_id="op_sleep_1"
    )
    assert terminated(m_with_prev, now_ms=8_000).last_sleep_op_id is None


def test_a_sleep_that_saves_the_disk_resets_sleep_failures_and_older_files_default_to_0():
    from t3modal_controller.machines import memory_sleep_failed, memory_slept, sleep_failed, slept, stopping

    m = a_running_machine()
    for _ in range(2):
        m = sleep_failed(stopping(m, sandbox_id="sb-1", now_ms=6_000, op_id="op_sleep", sequence=1))
    assert m.sleep_failures == 2
    m_stopping = stopping(m, sandbox_id="sb-1", now_ms=6_000, op_id="op_sleep", sequence=1)

    assert slept(m_stopping, image=Image(id="im-1", kind="sleep", taken_at=7_000), now_ms=7_000).sleep_failures == 0
    assert memory_slept(m_stopping, snapshot_id="sn-1", now_ms=7_000).sleep_failures == 0
    assert memory_sleep_failed(m_stopping, now_ms=7_000).sleep_failures == 0

    doc = m.to_json()
    assert doc["sleepFailures"] == 2
    assert Machine.from_json(doc) == m
    del doc["sleepFailures"]
    assert Machine.from_json(doc).sleep_failures == 0


# §6.6: A sleep's or checkpoint's worker dies
def test_a_dead_sleeps_mark_counts_as_a_failed_sleep_once_unless_the_disk_was_saved():
    from t3modal_controller.machines import DEAD_MARK_MS, stopping, without_dead_marks

    m = stopping(a_running_machine(), sandbox_id="sb-1", now_ms=6_000, op_id="op_sleep", sequence=1)
    later = 6_000 + DEAD_MARK_MS + 1
    assert without_dead_marks(m, now_ms=6_000 + DEAD_MARK_MS).sleep_failures == 0

    cleared = without_dead_marks(m, now_ms=later)
    assert (cleared.power, cleared.sleep_failures) == ("running", 1)
    assert without_dead_marks(cleared, now_ms=later + DEAD_MARK_MS).sleep_failures == 1

    saved = replace(m, disk_saved=True)
    assert without_dead_marks(saved, now_ms=later).sleep_failures == 0
