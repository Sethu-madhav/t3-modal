"""The timer that runs every minute: due wakes, cleanup and stuck operations, with a fake Cloud
in place of Modal and a clock the tests move (implementation.md §6.4)."""

from dataclasses import replace

from fastapi.testclient import TestClient
import pytest
from t3modal_controller.controller import Controller
from t3modal_controller.lease import StateLocked
from t3modal_controller.store import StateStore
from test_api import (
    AUTH,
    CONTROLLER_URL,
    HMAC_KEY,
    NOW_MS,
    FakeCloud,
    FakeVolume,
    a_running_machine,
    api_with,
    heartbeat_as,
    heartbeat_body,
)
from test_power import sleep

MINUTE = 60_000


class Controllers:
    """The API and the timer, sharing one state store, one operations Dict and one clock."""

    def __init__(self, tmp_path, cloud=None, store=None, held=False):
        self.tmp_path = tmp_path
        self.cloud = cloud or FakeCloud()
        self.store, self.ops = store or StateStore(tmp_path, FakeVolume()), {}
        self.now_ms = NOW_MS
        self.controller = Controller(
            store=self.store,
            ops=self.ops,
            cloud=self.cloud,
            clock_ms=lambda: self.now_ms,
            hmac_key=HMAC_KEY,
            controller_url=CONTROLLER_URL,
        )
        run_op = (lambda op_id: None) if held else None  # a held operation never runs
        self.client = TestClient(api_with(store=self.store, cloud=self.cloud, ops=self.ops, run_op=run_op, clock_ms=lambda: self.now_ms))

    def tick(self):
        self.controller.tick(start=self.controller.perform)

    def machine(self, machine_id):
        return self.client.get(f"/machines/{machine_id}", headers=AUTH).json()

    def a_sleeping_machine(self, *, next_due_at):
        """A machine whose daemon reported next_due_at in a heartbeat, then slept."""
        machine_id, _, _, _ = a_running_machine(self.client)
        self.sleeps(machine_id, next_due_at=next_due_at)
        return machine_id

    def sleeps(self, machine_id, *, next_due_at):
        """The running machine's daemon reports next_due_at in a heartbeat, then sleeps, at the current time."""
        secret, sandbox_id = self.controller.machine_secret(machine_id), self.machine(machine_id)["sandboxId"]
        body = heartbeat_body(sandbox_id, nextDueAt=next_due_at)
        assert heartbeat_as(self.client, machine_id, secret, sandbox_id, body=body, timestamp=self.now_ms // 1000).status_code == 200
        assert sleep(self.client, machine_id, secret, sandbox_id, now_ms=self.now_ms).status_code == 202
        assert self.machine(machine_id)["power"] == "stopped"


def test_a_sleeping_machine_with_work_due_in_2_minutes_is_woken(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + 10 * MINUTE)
    c.now_ms = NOW_MS + 8 * MINUTE

    c.tick()

    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", "sb-2")
    assert [op["kind"] for op in c.ops.values()] == ["create", "sleep", "wake"]


def test_a_machine_with_work_due_in_3_minutes_waits_for_the_next_tick_and_wakes_on_time(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + 3 * MINUTE)

    c.tick()
    assert c.machine(machine_id)["power"] == "stopped"

    c.now_ms += MINUTE
    c.tick()
    assert c.machine(machine_id)["power"] == "running"


def test_work_that_was_due_before_the_machine_slept_wakes_nothing(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS - MINUTE)

    c.tick()

    assert c.machine(machine_id)["power"] == "stopped"



def test_a_second_due_wake_within_15_minutes_is_refused_and_one_after_15_minutes_is_not(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)
    c.tick()
    assert c.machine(machine_id)["power"] == "running"

    c.now_ms = NOW_MS + 5 * MINUTE
    c.sleeps(machine_id, next_due_at=NOW_MS + 7 * MINUTE)
    c.tick()
    assert c.machine(machine_id)["power"] == "stopped"

    c.now_ms = NOW_MS + 15 * MINUTE
    c.tick()
    assert c.machine(machine_id)["power"] == "running"


def test_a_wake_from_the_laptop_does_not_count_toward_the_due_wake_limit(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=None)
    assert c.client.post(f"/machines/{machine_id}/wake", headers=AUTH).status_code == 202

    c.now_ms = NOW_MS + 5 * MINUTE
    c.sleeps(machine_id, next_due_at=NOW_MS + 6 * MINUTE)
    c.tick()

    assert c.machine(machine_id)["power"] == "running"


def test_a_running_machine_with_work_due_is_left_alone(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    assert heartbeat_as(c.client, machine_id, secret, sandbox_id, body=heartbeat_body(sandbox_id, nextDueAt=NOW_MS)).status_code == 200

    c.tick()

    assert c.machine(machine_id)["sandboxId"] == sandbox_id
    assert len(c.cloud.created) == 1


class StoreLockedFor(StateStore):
    """A store whose writes to one machine find its lease held for the whole wait."""

    locked: str | None = None

    def update(self, machine_id, change):
        if machine_id == self.locked:
            raise StateLocked(f"another writer held the lease on {machine_id}")
        return super().update(machine_id, change)


def test_a_due_wake_that_fails_for_one_machine_still_wakes_the_others(tmp_path, capsys):
    c = Controllers(tmp_path, store=StoreLockedFor(tmp_path, FakeVolume()))
    first = c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)
    second = c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)
    c.store.locked = min(first, second)

    c.tick()

    assert c.machine(min(first, second))["power"] == "stopped"
    assert c.machine(max(first, second))["power"] == "running"
    assert "StateLocked" in capsys.readouterr().err


def test_a_due_wake_that_cannot_start_fails_and_leaves_the_machine_stopped(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)

    def cannot_start(op_id):
        raise RuntimeError("spawn timed out")

    c.controller.tick(start=cannot_start)

    wake = [op for op in c.ops.values() if op["kind"] == "wake"]
    assert [(op["status"], op["error"]) for op in wake] == [("failed", "RuntimeError: spawn timed out")]
    assert c.machine(machine_id)["power"] == "stopped"


def test_a_machine_that_is_sleeping_with_work_due_is_left_alone_without_an_error(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    assert heartbeat_as(c.client, machine_id, secret, sandbox_id, body=heartbeat_body(sandbox_id, nextDueAt=NOW_MS)).status_code == 200
    held = Controllers(tmp_path, cloud=c.cloud, store=c.store, held=True)
    assert sleep(held.client, machine_id, secret, sandbox_id).status_code == 202
    assert c.machine(machine_id)["power"] == "stopping"

    c.tick()

    assert c.machine(machine_id)["power"] == "stopping"
    assert capsys.readouterr().err == ""


class StoreThatReadsWorkDueOnce(StateStore):
    """Once armed, its next plain read shows the machine stopped with work due now, as a read just
    before another container changed the machine would."""

    armed = False

    def get(self, machine_id):
        m = super().get(machine_id)
        if self.armed and m is not None:
            self.armed = False
            return replace(m, power="stopped", sandbox_id=None, next_due_at=NOW_MS + MINUTE, stopped_at=NOW_MS - MINUTE)
        return m



def a_machine_that_is(c, power):
    if power == "stopped":  # with nothing due, as after a laptop wake and a sleep since the read
        return c.a_sleeping_machine(next_due_at=None)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    if power == "stopping":
        held = Controllers(c.tmp_path, cloud=c.cloud, store=c.store, held=True)
        assert sleep(held.client, machine_id, secret, sandbox_id).status_code == 202
    return machine_id


@pytest.mark.parametrize("power", ["stopped", "running", "stopping"])
def test_a_machine_that_changed_after_the_timer_read_it_gets_no_due_wake_and_no_error(tmp_path, capsys, power):
    store = StoreThatReadsWorkDueOnce(tmp_path, FakeVolume())
    c = Controllers(tmp_path, store=store)
    machine_id = a_machine_that_is(c, power)
    sandboxes = len(c.cloud.created)
    capsys.readouterr()
    store.armed = True

    c.tick()

    assert c.machine(machine_id)["power"] == power
    assert len(c.cloud.created) == sandboxes
    assert [op for op in c.ops.values() if op["kind"] == "wake"] == []
    assert capsys.readouterr().err == ""


def test_a_due_wake_that_could_not_start_is_tried_again_at_the_next_tick(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + 2 * MINUTE)

    def cannot_start(op_id):
        raise RuntimeError("spawn timed out")

    c.controller.tick(start=cannot_start)
    c.now_ms += MINUTE
    c.tick()

    assert c.machine(machine_id)["power"] == "running"


def test_a_due_wake_that_fails_to_boot_is_tried_every_15_minutes_until_the_work_is_an_hour_overdue(tmp_path):
    c = Controllers(tmp_path)
    due_at = NOW_MS + 10 * MINUTE
    machine_id = c.a_sleeping_machine(next_due_at=due_at)
    slept_at = c.machine(machine_id)["stoppedAt"]
    c.cloud.silent_images.add("im-1")  # the only image, whose daemon never answers

    tried_at = []
    for minute in range(-2, 91):
        c.now_ms = due_at + minute * MINUTE
        before = len(c.ops)
        c.tick()
        if len(c.ops) > before:
            tried_at.append(minute)

    assert tried_at == [-2, 13, 28, 43, 58]
    m = c.machine(machine_id)
    assert (m["power"], m["stoppedAt"]) == ("stopped", slept_at)
    assert m["error"] is not None


@pytest.mark.parametrize(("overdue", "power"), [(60, "running"), (61, "stopped")])
def test_work_an_hour_overdue_still_wakes_the_machine_and_a_minute_later_does_not(tmp_path, overdue, power):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=NOW_MS + MINUTE)
    c.now_ms = NOW_MS + MINUTE + overdue * MINUTE

    c.tick()

    assert c.machine(machine_id)["power"] == power
