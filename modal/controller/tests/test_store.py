"""The state store on the Volume: atomic writes, a commit after each write, a reload before each read (§6.2)."""

import json
import os
import threading
import time
from dataclasses import replace

import pytest

from t3modal_controller.lease import Lease, StateLocked
from t3modal_controller.machines import new_machine
from t3modal_controller.store import StateStore
from test_lease import FakeClock, FakeDict, a_lease


class FakeVolume:
    """Records reloads and commits, and what the state folder held at each commit."""

    def __init__(self, root):
        self.root = root
        self.events: list[str] = []
        self.at_commit: list[dict[str, str]] = []

    def reload(self):
        self.events.append("reload")

    def commit(self):
        self.events.append("commit")
        self.at_commit.append({str(p.relative_to(self.root)): p.read_text() for p in self.root.rglob("*") if p.is_file()})


def a_machine(**changes):
    return replace(new_machine(id="m_1", name="dev", size="default", t3_version="0.1.10"), **changes)


def test_a_written_machine_reads_back(tmp_path):
    store = StateStore(tmp_path, FakeVolume(tmp_path))

    store.put(a_machine())

    assert store.get("m_1") == a_machine()


def test_an_unknown_machine_reads_as_none(tmp_path):
    assert StateStore(tmp_path, FakeVolume(tmp_path)).get("m_nope") is None


@pytest.mark.parametrize("machine_id", ["../budget", "m_1/../../x", "m_1.json", "", "budget"])
def test_an_id_that_is_not_a_machine_id_reads_nothing_and_writes_nothing(tmp_path, machine_id):
    # machines/../budget.json resolves to this file.
    (tmp_path / "budget.json").write_text(json.dumps(a_machine().to_json()))
    store = StateStore(tmp_path, FakeVolume(tmp_path))
    store.put(a_machine())  # the folder must exist for machines/.. to resolve

    assert store.get(machine_id) is None
    assert store.update(machine_id, lambda m: m) is None
    with pytest.raises(ValueError):
        store.put(a_machine(id=machine_id))
    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()) == ["budget.json", "machines/m_1.json"]


def test_each_write_commits_once_with_only_the_complete_file_in_place(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)

    store.put(a_machine())
    store.put(a_machine(name="renamed"))

    assert volume.events.count("commit") == 2
    last = volume.at_commit[-1]
    assert list(last) == ["machines/m_1.json"]
    assert json.loads(last["machines/m_1.json"])["name"] == "renamed"


def test_each_read_reloads_the_volume_first(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    store.put(a_machine())
    volume.events.clear()

    store.get("m_1")

    assert volume.events == ["reload"]


def test_a_write_that_fails_partway_leaves_the_previous_file_whole(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    store.put(a_machine())

    broken = a_machine(name="half", runs=[{"sandboxId": "sb-1", "start": object()}])
    try:
        store.put(broken)
    except TypeError:
        pass

    assert store.get("m_1") == a_machine()
    assert [p.name for p in (tmp_path / "machines").iterdir()] == ["m_1.json"]
    assert volume.events.count("commit") == 1


def test_a_read_from_another_thread_waits_until_a_write_has_committed(tmp_path, monkeypatch):
    """The api runs up to 20 requests at once in threads. A reload while a temporary file is open
    would fail on Modal, and a commit could carry the half-written file."""
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    seen_at_reload: list[list[str]] = []
    reload = volume.reload

    def reload_and_look():
        seen_at_reload.append(sorted(p.name for p in (tmp_path / "machines").iterdir()))
        reload()

    volume.reload = reload_and_look
    real_fsync = os.fsync

    def fsync_then_read_elsewhere(fd):
        real_fsync(fd)
        if not seen_at_reload:
            reader = threading.Thread(target=store.get, args=("m_1",))
            reader.start()
            reader.join(timeout=0.3)
            readers.append(reader)

    readers: list[threading.Thread] = []
    monkeypatch.setattr(os, "fsync", fsync_then_read_elsewhere)

    store.put(a_machine())
    readers[0].join(timeout=5)

    assert seen_at_reload == [["m_1.json"]]


def test_update_holds_the_lock_from_read_to_write(tmp_path):
    store = StateStore(tmp_path, FakeVolume(tmp_path))
    store.put(a_machine(last_heartbeat_at=0))

    def slow_bump(m):
        time.sleep(0.001)  # another thread that could read now would read the old count
        return replace(m, last_heartbeat_at=m.last_heartbeat_at + 1)

    def bump():
        for _ in range(25):
            store.update("m_1", slow_bump)

    threads = [threading.Thread(target=bump) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert store.get("m_1").last_heartbeat_at == 100


def test_stores_in_two_containers_lose_no_update_while_they_share_the_lease(tmp_path):
    """Each container has its own process lock, so only the lease keeps their writes apart (§6.2)."""
    leases = FakeDict()

    def a_container():
        lease = Lease(leases, clock_ms=lambda: time.time_ns() // 1_000_000, sleep=time.sleep)
        return StateStore(tmp_path, FakeVolume(tmp_path), lock=threading.Lock(), lease=lease)

    first, second = a_container(), a_container()
    first.put(a_machine(last_heartbeat_at=0))

    def slow_bump(m):
        time.sleep(0.001)  # the other container could read the old count now
        return replace(m, last_heartbeat_at=m.last_heartbeat_at + 1)

    def bump(store):
        for _ in range(20):
            store.update("m_1", slow_bump)

    threads = [threading.Thread(target=bump, args=(store,)) for store in (first, second)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert first.get("m_1").last_heartbeat_at == 40
    assert leases.data == {}


@pytest.mark.parametrize("write", ["put", "update", "delete"])
def test_no_write_happens_while_another_container_holds_the_lease(tmp_path, write):
    leases, clock = FakeDict(), FakeClock()
    store = StateStore(tmp_path, FakeVolume(tmp_path), lease=a_lease(leases, clock))
    store.put(a_machine())
    leases.data["lock:m_1"] = {"owner": "another-container", "at": clock.now_ms}
    changed = a_machine(name="changed")
    calls = {"put": lambda: store.put(changed), "update": lambda: store.update("m_1", lambda m: changed), "delete": lambda: store.delete("m_1")}

    with pytest.raises(StateLocked):
        calls[write]()

    assert store.get("m_1") == a_machine()


def test_update_of_an_unknown_machine_writes_nothing(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)

    assert store.update("m_nope", lambda m: m) is None
    assert "commit" not in volume.events


def test_update_writes_nothing_if_the_change_raises(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    store.put(a_machine())
    commits = volume.events.count("commit")

    def refuse(m):
        raise ValueError("no")

    try:
        store.update("m_1", refuse)
    except ValueError:
        pass
    assert volume.events.count("commit") == commits
    assert store.get("m_1") == a_machine()


def test_a_deleted_machine_is_gone_from_the_volume_after_one_commit(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    store.put(a_machine())
    store.put(a_machine(id="m_2"))

    assert store.delete("m_1") is True

    assert store.get("m_1") is None
    assert volume.events.count("commit") == 3
    assert list(volume.at_commit[-1]) == ["machines/m_2.json"]


@pytest.mark.parametrize("machine_id", ["m_nope", "../budget"])
def test_deleting_an_unknown_machine_or_a_path_that_is_not_one_removes_nothing(tmp_path, machine_id):
    (tmp_path / "budget.json").write_text("{}")
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    store.put(a_machine())

    assert store.delete(machine_id) is False

    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()) == ["budget.json", "machines/m_1.json"]
    assert volume.events.count("commit") == 1


def test_a_transient_empty_volume_read_reloads_and_succeeds(tmp_path):
    volume = FakeVolume(tmp_path)
    store = StateStore(tmp_path, volume)
    expected = a_machine()
    store.put(expected)
    path = tmp_path / "machines" / "m_1.json"
    saved_text = path.read_text()

    reloads = 0
    orig_reload = volume.reload

    def flaky_reload():
        nonlocal reloads
        orig_reload()
        reloads += 1
        # Simulate a Modal Volume v2 transient empty read on the first reload, then the committed file on the second.
        path.write_text("" if reloads == 1 else saved_text)

    volume.reload = flaky_reload
    assert store.get("m_1") == expected
    assert reloads == 2

    # Permanently corrupt JSON still raises JSONDecodeError after retries.
    volume.reload = orig_reload
    path.write_text("{corrupt")
    with pytest.raises(json.JSONDecodeError):
        store.get("m_1")
