"""The per-machine write lease in a Modal Dict, with a fake Dict and a fake clock (implementation.md §6.2)."""

import threading

import pytest

from t3modal_controller.lease import Lease, StateLocked

NOW_MS = 1_700_000_000_000


class FakeDict:
    """A thread-safe stand-in for modal.Dict with the 3 calls the lease makes."""

    def __init__(self):
        self.data: dict = {}
        self._lock = threading.Lock()

    def put(self, key, value, *, skip_if_exists=False):
        with self._lock:
            if skip_if_exists and key in self.data:
                return False
            self.data[key] = value
            return True

    def get(self, key, default=None):
        with self._lock:
            return self.data.get(key, default)

    def pop(self, key, default=None):
        with self._lock:
            return self.data.pop(key, default)


class FakeClock:
    """Time moves only when the lease sleeps. on_sleep runs after each sleep."""

    def __init__(self):
        self.now_ms = NOW_MS
        self.sleeps: list[float] = []
        self.on_sleep = lambda: None

    def clock_ms(self):
        return self.now_ms

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now_ms += round(seconds * 1000)
        self.on_sleep()


def a_lease(d, clock, owner="me"):
    return Lease(d, clock_ms=clock.clock_ms, sleep=clock.sleep, new_owner=lambda: owner)


def test_a_free_lease_is_taken_at_once_and_removed_after_the_write():
    d, clock = FakeDict(), FakeClock()

    with a_lease(d, clock).held("m_1"):
        inside = dict(d.data)

    assert inside == {"lock:m_1": {"owner": "me", "at": NOW_MS}}
    assert d.data == {}
    assert clock.sleeps == []


def test_a_held_lease_makes_a_writer_retry_every_100_ms_until_it_is_released():
    d, clock = FakeDict(), FakeClock()
    d.data["lock:m_1"] = {"owner": "other", "at": NOW_MS}

    def release_after_the_third_try():
        if len(clock.sleeps) == 3:
            d.data.pop("lock:m_1")

    clock.on_sleep = release_after_the_third_try

    with a_lease(d, clock).held("m_1"):
        inside = dict(d.data)

    assert clock.sleeps == [0.1, 0.1, 0.1]
    assert inside == {"lock:m_1": {"owner": "me", "at": NOW_MS + 300}}
    assert d.data == {}


def test_a_writer_that_waits_30_seconds_gives_up_without_writing():
    d, clock = FakeDict(), FakeClock()
    held = {"owner": "other", "at": NOW_MS}
    d.data["lock:m_1"] = held
    ran = []

    with pytest.raises(StateLocked):
        with a_lease(d, clock).held("m_1"):
            ran.append(True)

    assert ran == []
    assert d.data == {"lock:m_1": held}
    assert clock.now_ms - NOW_MS == 30_000


# §6.6: The controller crashes during an operation
def test_a_lease_2_minutes_old_is_taken_over_by_the_writer_that_claims_it_first():
    d, clock = FakeDict(), FakeClock()
    d.data["lock:m_1"] = {"owner": "old", "at": NOW_MS - 120_000}

    with a_lease(d, clock).held("m_1"):
        inside = dict(d.data)

    assert clock.sleeps == []
    assert inside["lock:m_1"] == {"owner": "me", "at": NOW_MS}
    assert inside["takeover:m_1:old"] == {"owner": "me", "at": NOW_MS}


def test_a_writer_that_loses_the_takeover_keeps_waiting():
    d, clock = FakeDict(), FakeClock()
    stale = {"owner": "old", "at": NOW_MS - 120_000}
    d.data["lock:m_1"] = stale
    d.data["takeover:m_1:old"] = {"owner": "winner", "at": NOW_MS}

    with pytest.raises(StateLocked):
        with a_lease(d, clock).held("m_1"):
            pass

    assert d.data["lock:m_1"] == stale


def test_a_holder_whose_lease_was_taken_over_leaves_the_new_lease_in_place():
    d, clock = FakeDict(), FakeClock()
    newer = {"owner": "newer", "at": NOW_MS + 120_000}

    with a_lease(d, clock).held("m_1"):
        d.data["lock:m_1"] = newer  # this holder stalled, and another writer took the lease over

    assert d.data["lock:m_1"] == newer


def test_a_write_that_raises_still_releases_the_lease():
    d, clock = FakeDict(), FakeClock()

    with pytest.raises(OSError):
        with a_lease(d, clock).held("m_1"):
            raise OSError("commit failed")

    assert d.data == {}


def test_a_takeover_whose_winner_died_before_replacing_the_lease_is_taken_over_after_2_minutes():
    d, clock = FakeDict(), FakeClock()
    d.data["lock:m_1"] = {"owner": "old", "at": NOW_MS - 240_000}
    d.data["takeover:m_1:old"] = {"owner": "winner", "at": NOW_MS - 120_000}

    with a_lease(d, clock).held("m_1"):
        inside = dict(d.data)

    assert clock.sleeps == []
    assert inside["lock:m_1"] == {"owner": "me", "at": NOW_MS}
    assert inside["takeover:m_1:winner"] == {"owner": "me", "at": NOW_MS}


def test_a_takeover_leaves_alone_a_lease_another_writer_took_after_the_old_one_was_released():
    d, clock = FakeDict(), FakeClock()
    d.data["lock:m_1"] = {"owner": "old", "at": NOW_MS - 120_000}
    fresh = {"owner": "fresh", "at": NOW_MS}
    put = d.put

    def put_after_the_old_holder_releases(key, value, *, skip_if_exists=False):
        if key == "takeover:m_1:old":
            d.data["lock:m_1"] = fresh  # the old holder released, and a third writer took the lease
        return put(key, value, skip_if_exists=skip_if_exists)

    d.put = put_after_the_old_holder_releases

    with pytest.raises(StateLocked):
        with a_lease(d, clock).held("m_1"):
            pass

    assert d.data["lock:m_1"] == fresh


class DictThatFailsAfterTheLeaseIsTaken(FakeDict):
    def get(self, key, default=None):
        raise ConnectionError("Modal Dict unreachable")


def test_a_release_that_fails_leaves_the_write_done_and_the_lease_to_expire():
    d, clock = DictThatFailsAfterTheLeaseIsTaken(), FakeClock()
    wrote = []

    with a_lease(d, clock).held("m_1"):
        wrote.append(True)

    assert wrote == [True]
    assert d.data["lock:m_1"] == {"owner": "me", "at": NOW_MS}


def test_a_release_that_fails_keeps_the_writers_own_error():
    d, clock = DictThatFailsAfterTheLeaseIsTaken(), FakeClock()

    with pytest.raises(ValueError, match="busy"):
        with a_lease(d, clock).held("m_1"):
            raise ValueError("busy")
