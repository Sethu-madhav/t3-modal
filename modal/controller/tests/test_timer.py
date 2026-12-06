"""The timer that runs every minute: due wakes, cleanup and stuck operations, with a fake Cloud
in place of Modal and a clock the tests move (implementation.md §6.4)."""

import threading
import time
from dataclasses import replace

from fastapi.testclient import TestClient
import pytest
from t3modal_controller.controller import Controller
from t3modal_controller.lease import Lease, StateLocked
from t3modal_controller.store import StateStore
from test_api import (
    create,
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
from test_lease import FakeDict
from test_power import checkpoint, sleep, terminate

MINUTE = 60_000


class Controllers:
    """The API and the timer, sharing one state store, one operations Dict and one clock."""

    def __init__(self, tmp_path, cloud=None, store=None, ops=None, held=False):
        self.tmp_path = tmp_path
        self.cloud = cloud or FakeCloud()
        self.store = store or StateStore(tmp_path, FakeVolume())
        self.ops = {} if ops is None else ops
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

    def held(self):
        """An API sharing this state, Cloud and operations Dict, whose operations never run, as when
        the worker dies. Its clock starts at this one's current time."""
        held = Controllers(self.tmp_path, cloud=self.cloud, store=self.store, ops=self.ops, held=True)
        held.now_ms = self.now_ms
        return held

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
    held = c.held()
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
        held = c.held()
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


def an_untracked_sandbox(cloud, machine_id):
    """A sandbox tagged for machine_id that the controller never recorded, as an interrupted create leaves."""
    return cloud.create_sandbox(
        t3_version="0.1.10", image_id=None, args={"name": "m-" + machine_id.removeprefix("m_"), "tags": {"t3modal": machine_id}}, env={}, credentials=[]
    )


def test_a_sandbox_whose_machine_has_no_state_file_is_ended(tmp_path):
    c = Controllers(tmp_path)
    orphan = an_untracked_sandbox(c.cloud, "m_gone")

    c.tick()

    assert c.cloud.terminated == [orphan]


# §6.6: Ending the sandbox fails after the snapshot and state write
def test_a_sandbox_left_running_by_a_sleep_whose_end_failed_is_ended(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    end = c.cloud.terminate

    def will_not_end(ending):
        raise RuntimeError("terminate timed out")

    c.cloud.terminate = will_not_end
    assert sleep(c.client, machine_id, secret, sandbox_id).status_code == 202
    assert c.machine(machine_id)["power"] == "stopped"
    c.cloud.terminate = end

    c.tick()

    assert c.cloud.terminated == [sandbox_id]


def test_an_older_sandbox_of_a_running_machine_is_ended_and_its_current_one_kept(tmp_path):
    c = Controllers(tmp_path)
    machine_id, _, current, _ = a_running_machine(c.client)
    # An earlier sandbox under another name, which the fake Cloud lets run beside the current one.
    c.cloud.created.append({"tags": {"t3modal": machine_id}})
    c.cloud.running["m-older"] = "sb-2"

    c.tick()

    assert c.cloud.terminated == ["sb-2"]
    assert c.machine(machine_id)["sandboxId"] == current


def test_a_starting_machine_keeps_the_sandbox_its_wake_started_before_recording_it(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=None)
    held = c.held()
    assert held.client.post(f"/machines/{machine_id}/wake", headers=AUTH).status_code == 202
    booting = an_untracked_sandbox(c.cloud, machine_id)  # the wake's run has created it, not yet recorded it

    c.tick()

    assert booting not in c.cloud.terminated


def test_a_wake_while_the_timer_ends_an_untracked_sandbox_waits_and_boots_a_fresh_sandbox(tmp_path):
    cloud, leases, ops = FakeCloud(), FakeDict(), {}

    def container_store():
        lease = Lease(leases, clock_ms=lambda: time.time_ns() // 1_000_000, sleep=time.sleep)
        return StateStore(tmp_path, FakeVolume(), lock=threading.Lock(), lease=lease)

    api = TestClient(api_with(store=container_store(), cloud=cloud, ops=ops))
    timer = Controller(store=container_store(), ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL)
    machine_id, _, _, _ = a_running_machine(api)
    assert terminate(api, machine_id).status_code == 200
    stray = an_untracked_sandbox(cloud, machine_id)  # it holds the machine's sandbox name
    end, seen = cloud.terminate, {}

    def end_while_a_wake_arrives(sandbox_id):
        wake = threading.Thread(target=lambda: seen.setdefault("wake", api.post(f"/machines/{machine_id}/wake", headers=AUTH)))
        wake.start()
        wake.join(timeout=0.5)
        seen["thread"], seen["waited"] = wake, wake.is_alive()
        end(sandbox_id)

    cloud.terminate = end_while_a_wake_arrives

    timer.tick(start=timer.perform)
    seen["thread"].join(timeout=30)

    assert seen["waited"]
    assert seen["wake"].status_code == 202
    m = api.get(f"/machines/{machine_id}", headers=AUTH).json()
    assert m["power"] == "running"
    assert m["sandboxId"] != stray
    assert m["sandboxId"] in cloud.running.values()


def test_a_machine_with_no_heartbeat_for_15_minutes_is_logged_and_keeps_its_sandbox(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    assert heartbeat_as(c.client, machine_id, secret, sandbox_id, body=heartbeat_body(sandbox_id, nextDueAt=None)).status_code == 200
    capsys.readouterr()

    c.now_ms = NOW_MS + 15 * MINUTE
    c.tick()
    assert machine_id not in capsys.readouterr().out

    c.now_ms = NOW_MS + 16 * MINUTE
    c.tick()
    assert f"machine {machine_id} has sent no heartbeat for 16 minutes" in capsys.readouterr().out
    assert c.cloud.terminated == []
    assert c.machine(machine_id)["power"] == "running"


def test_a_sandbox_that_will_not_end_does_not_stop_the_timer_ending_the_others(tmp_path, capsys):
    c = Controllers(tmp_path)
    stuck = an_untracked_sandbox(c.cloud, "m_gone1")
    other = an_untracked_sandbox(c.cloud, "m_gone2")
    end = c.cloud.terminate

    def all_but_the_first_end(sandbox_id):
        if sandbox_id == stuck:
            raise RuntimeError("terminate timed out")
        end(sandbox_id)

    c.cloud.terminate = all_but_the_first_end

    c.tick()

    assert c.cloud.terminated == [other]
    assert "terminate timed out" in capsys.readouterr().err


def test_a_create_whose_worker_died_fails_after_20_minutes_and_its_sandbox_is_ended(tmp_path):
    c = Controllers(tmp_path)
    r = create(c.held().client).json()
    booting = an_untracked_sandbox(c.cloud, r["id"])  # the worker created it, then died

    c.now_ms = NOW_MS + 20 * MINUTE
    c.tick()
    assert c.client.get(f"/ops/{r['opId']}", headers=AUTH).json()["status"] == "running"
    assert c.cloud.terminated == []

    c.now_ms = NOW_MS + 21 * MINUTE
    c.tick()
    op = c.client.get(f"/ops/{r['opId']}", headers=AUTH).json()
    assert (op["status"], op["error"]) == ("failed", "the operation ran for more than 20 minutes")
    assert c.machine(r["id"])["power"] == "stopped"
    assert c.cloud.terminated == [booting]


# §6.6: A sleep's or checkpoint's worker dies
def test_a_sleep_whose_worker_died_fails_after_20_minutes_and_its_machine_runs_on(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    op_id = sleep(c.held().client, machine_id, secret, sandbox_id).json()["opId"]

    c.now_ms = NOW_MS + 21 * MINUTE
    c.tick()

    assert c.client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "failed"
    m = c.machine(machine_id)
    assert (m["power"], m["sandboxId"]) == ("running", sandbox_id)
    assert c.cloud.terminated == []


def test_a_create_that_finished_long_ago_leaves_the_machine_waking_now(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=None)
    c.now_ms = NOW_MS + 21 * MINUTE
    r = c.held().client.post(f"/machines/{machine_id}/wake", headers=AUTH)

    c.tick()

    assert c.machine(machine_id)["power"] == "starting"
    assert c.client.get(f"/ops/{r.json()['opId']}", headers=AUTH).json()["status"] == "running"


def test_a_starting_machine_whose_wake_failed_without_recording_it_is_stopped(tmp_path):
    c = Controllers(tmp_path, store=StoreLockedFor(tmp_path, FakeVolume()))
    machine_id = c.a_sleeping_machine(next_due_at=None)
    op_id = c.held().client.post(f"/machines/{machine_id}/wake", headers=AUTH).json()["opId"]
    c.store.locked = machine_id
    c.controller.fail(op_id, "BootFailed: the daemon didn't answer within 60 s")  # its write finds the lease held
    c.store.locked = None
    assert c.machine(machine_id)["power"] == "starting"

    c.tick()

    m = c.machine(machine_id)
    assert (m["power"], m["error"]) == ("stopped", "BootFailed: the daemon didn't answer within 60 s")
    assert c.client.post(f"/machines/{machine_id}/wake", headers=AUTH).status_code == 202
    assert c.machine(machine_id)["power"] == "running"


def test_a_timer_run_while_a_create_records_its_machine_leaves_the_create_to_finish(tmp_path):
    ticks = []

    class StoreThatTicksAfterPut(StateStore):
        def put(self, m):
            super().put(m)
            ticks.append(m.id)
            c.tick()  # the timer runs between the machine's write and the operation's

    c = Controllers(tmp_path, store=StoreThatTicksAfterPut(tmp_path, FakeVolume()))
    machine_id, _, _, _ = a_running_machine(c.client)

    assert ticks == [machine_id]
    assert c.machine(machine_id)["power"] == "running"


def begin(kind, c):
    """Begins an operation of this kind through an API whose operations never run, and returns its id."""
    held = c.held()
    if kind == "create":
        return create(held.client).json()["opId"]
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    if kind == "sleep":
        return sleep(held.client, machine_id, secret, sandbox_id, now_ms=c.now_ms).json()["opId"]
    if kind == "checkpoint":
        return checkpoint(held.client, machine_id).json()["opId"]
    assert terminate(c.client, machine_id).status_code == 200
    return held.client.post(f"/machines/{machine_id}/wake", headers=AUTH).json()["opId"]


@pytest.mark.parametrize("kind", ["create", "wake", "sleep", "checkpoint"])
def test_every_kind_of_operation_fails_once_it_has_run_for_more_than_20_minutes(tmp_path, kind):
    c = Controllers(tmp_path)
    c.now_ms = NOW_MS + 5 * MINUTE
    op_id = begin(kind, c)

    c.now_ms = NOW_MS + 25 * MINUTE
    c.tick()
    assert c.client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "running"

    c.now_ms = NOW_MS + 26 * MINUTE
    c.tick()
    assert c.client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "failed"


def test_a_wake_that_takes_over_while_the_timer_stops_a_dead_start_keeps_the_machine_starting(tmp_path):
    class StoreWithAWakeFirst(StoreLockedFor):
        wake = None

        def update(self, machine_id, change):
            wake, self.wake = self.wake, None
            if wake:
                wake()  # another API container's wake writes first
            return super().update(machine_id, change)

    c = Controllers(tmp_path, store=StoreWithAWakeFirst(tmp_path, FakeVolume()))
    machine_id = c.a_sleeping_machine(next_due_at=None)
    held = c.held()
    op_id = held.client.post(f"/machines/{machine_id}/wake", headers=AUTH).json()["opId"]
    c.store.locked = machine_id
    c.controller.fail(op_id, "BootFailed: the daemon didn't answer within 60 s")
    c.store.locked = None
    taken = {}
    c.store.wake = lambda: taken.setdefault("r", held.client.post(f"/machines/{machine_id}/wake", headers=AUTH))

    c.tick()

    new_op = taken["r"].json()["opId"]
    assert new_op != op_id
    assert c.machine(machine_id)["power"] == "starting"
    assert c.client.get(f"/ops/{new_op}", headers=AUTH).json()["status"] == "running"


def test_a_stuck_operation_whose_end_cannot_be_recorded_does_not_stop_the_timer_failing_the_others(tmp_path, capsys):
    class OpsThatWillNotEnd(dict):
        stuck: str | None = None

        def __setitem__(self, op_id, op):
            if op_id == self.stuck and op["status"] != "running":
                raise RuntimeError("the Dict refused the write")
            super().__setitem__(op_id, op)

    c = Controllers(tmp_path, ops=OpsThatWillNotEnd())
    first, second = begin("create", c), begin("create", c)
    c.ops.stuck = first

    c.now_ms = NOW_MS + 21 * MINUTE
    c.tick()

    assert c.client.get(f"/ops/{second}", headers=AUTH).json()["status"] == "failed"
    assert "the Dict refused the write" in capsys.readouterr().err


def test_a_sleeping_machine_is_not_logged_as_silent(tmp_path, capsys):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=None)
    capsys.readouterr()

    c.now_ms = NOW_MS + 16 * MINUTE
    c.tick()

    assert machine_id not in capsys.readouterr().out


def test_a_wake_that_marks_the_machine_starting_before_cleanup_takes_the_lease_keeps_the_sandbox_it_adopts(tmp_path):
    class StoreWithAWakeFirst(StateStore):
        wake = None

        def holding(self, machine_id):
            wake, self.wake = self.wake, None
            if wake:
                wake()  # another API container's wake writes between the timer's read and its lease
            return super().holding(machine_id)

    c = Controllers(tmp_path, store=StoreWithAWakeFirst(tmp_path, FakeVolume()))
    machine_id = c.a_sleeping_machine(next_due_at=None)
    stray = an_untracked_sandbox(c.cloud, machine_id)  # the wake's run will adopt it by its name
    c.store.wake = lambda: c.held().client.post(f"/machines/{machine_id}/wake", headers=AUTH)

    c.tick()

    assert c.machine(machine_id)["power"] == "starting"
    assert stray not in c.cloud.terminated


@pytest.mark.parametrize("kind", ["sleep", "checkpoint"])
def test_a_stuck_operation_leaves_the_mark_a_newer_operation_took_after_its_own_expired(tmp_path, capsys, kind):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    held = c.held()
    begin_again = {
        "sleep": lambda client: sleep(client, machine_id, secret, sandbox_id, now_ms=c.now_ms),
        "checkpoint": lambda client: checkpoint(client, machine_id),
    }[kind]
    dead = begin_again(held.client).json()["opId"]

    # Its mark expired at 20 minutes, and a new operation took the machine before the timer ran.
    c.now_ms = held.now_ms = NOW_MS + 20 * MINUTE + 5_000
    newer = begin_again(held.client).json()["opId"]
    c.now_ms = NOW_MS + 20 * MINUTE + 30_000
    c.tick()

    assert c.client.get(f"/ops/{dead}", headers=AUTH).json()["status"] == "failed"
    assert "Traceback" not in capsys.readouterr().err  # an expected outcome, not an error
    c.controller.perform(newer)
    assert c.client.get(f"/ops/{newer}", headers=AUTH).json()["status"] == "done"


def test_a_stuck_start_operation_the_machine_no_longer_names_leaves_its_current_wake(tmp_path):
    c = Controllers(tmp_path)
    machine_id = c.a_sleeping_machine(next_due_at=None)
    # An API container recorded this wake's operation, then died before it marked the machine.
    c.ops["op_orphan"] = {"id": "op_orphan", "kind": "wake", "machineId": machine_id, "status": "running", "error": None, "startedAt": NOW_MS}
    c.now_ms = NOW_MS + 20 * MINUTE
    current = c.held().client.post(f"/machines/{machine_id}/wake", headers=AUTH).json()["opId"]

    c.now_ms = NOW_MS + 21 * MINUTE
    c.tick()

    assert c.client.get("/ops/op_orphan", headers=AUTH).json()["status"] == "failed"
    assert c.machine(machine_id)["power"] == "starting"
    c.controller.perform(current)
    assert c.machine(machine_id)["power"] == "running"


def test_a_due_wake_boots_a_fresh_sandbox_rather_than_adopt_one_a_failed_sleep_left_running(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, left, _ = a_running_machine(c.client)
    assert heartbeat_as(c.client, machine_id, secret, left, body=heartbeat_body(left, nextDueAt=NOW_MS + MINUTE)).status_code == 200
    end = c.cloud.terminate

    def will_not_end(sandbox_id):
        raise RuntimeError("terminate timed out")

    c.cloud.terminate = will_not_end
    assert sleep(c.client, machine_id, secret, left).status_code == 202
    c.cloud.terminate = end

    c.tick()

    m = c.machine(machine_id)
    assert c.cloud.terminated == [left]
    assert m["power"] == "running"
    assert m["sandboxId"] not in (None, left)


def test_a_running_operation_recorded_before_operations_had_a_start_time_fails_at_the_first_run(tmp_path):
    c = Controllers(tmp_path)
    r = create(c.held().client).json()
    c.ops[r["opId"]] = {k: v for k, v in c.ops[r["opId"]].items() if k != "startedAt"}  # as an older controller wrote it

    c.tick()

    assert c.client.get(f"/ops/{r['opId']}", headers=AUTH).json()["status"] == "failed"
    assert c.machine(r["id"])["power"] == "stopped"


def test_a_heartbeat_while_the_timer_ends_an_older_sandbox_of_a_running_machine_does_not_wait(tmp_path):
    cloud, leases, ops = FakeCloud(), FakeDict(), {}

    def container_store():
        lease = Lease(leases, clock_ms=lambda: time.time_ns() // 1_000_000, sleep=time.sleep)
        return StateStore(tmp_path, FakeVolume(), lock=threading.Lock(), lease=lease)

    api = TestClient(api_with(store=container_store(), cloud=cloud, ops=ops))
    timer = Controller(store=container_store(), ops=ops, cloud=cloud, clock_ms=lambda: NOW_MS, hmac_key=HMAC_KEY, controller_url=CONTROLLER_URL)
    machine_id, secret, current, _ = a_running_machine(api)
    cloud.created.append({"tags": {"t3modal": machine_id}})
    cloud.running["m-older"] = older = "sb-2"
    end, seen = cloud.terminate, {}

    def end_while_a_heartbeat_arrives(sandbox_id):
        beat = threading.Thread(target=lambda: seen.setdefault("r", heartbeat_as(api, machine_id, secret, current, body=heartbeat_body(current))))
        beat.start()
        beat.join(timeout=0.5)
        seen["thread"], seen["waited"] = beat, beat.is_alive()
        end(sandbox_id)

    cloud.terminate = end_while_a_heartbeat_arrives

    timer.tick(start=timer.perform)
    seen["thread"].join(timeout=30)

    assert cloud.terminated == [older]
    assert not seen["waited"]
    assert seen["r"].status_code == 200


def test_an_operation_is_removed_a_day_after_it_ended(tmp_path):
    c = Controllers(tmp_path)
    c.now_ms = NOW_MS + 5 * MINUTE
    _, _, _, op_id = a_running_machine(c.client)

    c.now_ms = NOW_MS + 5 * MINUTE + 24 * 60 * MINUTE
    c.tick()
    assert c.client.get(f"/ops/{op_id}", headers=AUTH).status_code == 200

    c.now_ms += MINUTE
    c.tick()
    assert c.client.get(f"/ops/{op_id}", headers=AUTH).status_code == 404


def test_a_create_whose_machine_cannot_be_written_leaves_no_running_operation(tmp_path):
    class StoreThatWillNotPut(StateStore):
        def put(self, m):
            raise RuntimeError("the Volume refused the write")

    c = Controllers(tmp_path, store=StoreThatWillNotPut(tmp_path, FakeVolume()))
    client = TestClient(c.client.app, raise_server_exceptions=False)

    assert create(client).status_code == 500
    assert [op for op in c.ops.values() if op["status"] == "running"] == []


def test_a_stuck_sleep_recorded_before_operations_had_a_start_time_returns_its_machine_to_running(tmp_path):
    c = Controllers(tmp_path)
    machine_id, secret, sandbox_id, _ = a_running_machine(c.client)
    op_id = sleep(c.held().client, machine_id, secret, sandbox_id).json()["opId"]
    c.ops[op_id] = {k: v for k, v in c.ops[op_id].items() if k != "startedAt"}  # as an older controller wrote it

    c.tick()

    assert c.client.get(f"/ops/{op_id}", headers=AUTH).json()["status"] == "failed"
    assert c.machine(machine_id)["power"] == "running"
