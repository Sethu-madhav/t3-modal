"""Machine state files on the Volume, at <root>/machines/<id>.json (implementation.md §6.2).

Every read reloads the Volume first. Every write goes to a temporary file in the same
folder, is renamed into place, and is followed by a commit, so a reader never sees half a file.
The api serves up to 20 requests at once in threads, so one lock per process keeps a reload or
a commit from running while another thread has a temporary file open. The api, run_op and the
timer run in separate containers, so every write also takes the machine's lease (lease.py).
"""

import json
import os
import re
import tempfile
import time
from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager, nullcontext
import threading
from pathlib import Path
from typing import Any, Callable, Protocol

from dataclasses import replace

from .lease import Lease
from .machines import Machine
from .usage import Usage, closed_runs

_lock = threading.Lock()

# A machine id names a file, so nothing that could leave the folder gets through.
_MACHINE_ID = re.compile(r"m_[0-9A-Za-z]+")

# Modal Volume v2 can show a file as empty right after another container commits it. A read that
# doesn't parse reloads and tries again after each of these waits, in seconds, then raises.
READ_RETRY_BACKOFF_S = (0.05, 0.1, 0.2, 0.4)


def is_machine_id(value: str) -> bool:
    return bool(_MACHINE_ID.fullmatch(value))


class Volume(Protocol):
    def reload(self) -> None: ...
    def commit(self) -> None: ...


class StateStore:
    def __init__(
        self,
        root: Path,
        volume: Volume,
        *,
        lock: threading.Lock = _lock,
        lease: Lease | None = None,
        sleep: Callable[[float], Any] = time.sleep,
    ):
        self._root = Path(root)
        self._dir = self._root / "machines"
        self._deleted_dir = self._root / "deleted"  # what each deleted machine spent (§9.8)
        self._volume = volume
        self._lock = lock
        self._lease = lease
        self._sleep = sleep

    def get(self, machine_id: str) -> Machine | None:
        with self._lock:
            return self._read(machine_id)

    def ids(self) -> list[str]:
        """The id of every machine with a state file."""
        with self._lock:
            self._volume.reload()
            if not self._dir.exists():
                return []
            return sorted(p.stem for p in self._dir.glob("*.json") if _MACHINE_ID.fullmatch(p.stem))

    @contextmanager
    def holding(self, machine_id: str) -> Iterator[Machine | None]:
        """Holds the machine's lease while the caller acts on the machine read under it, or on None if
        it doesn't exist. Writes nothing. The process lock covers only the read, so other threads in
        this container can read meanwhile."""
        with self._leased(machine_id):
            with self._lock:
                m = self._read(machine_id)
            yield m

    def put(self, machine: Machine) -> None:
        with self._leased(machine.id), self._lock:
            self._write(machine)

    def update(self, machine_id: str, change: Callable[[Machine], Machine]) -> Machine | None:
        """Reads the machine, applies change and writes the result, all under the lock, so another
        thread in this process can't write between the read and the write. Returns None and writes
        nothing if the machine doesn't exist. If change raises, nothing is written."""
        with self._leased(machine_id), self._lock:
            m = self._read(machine_id)
            if m is None:
                return None
            m = change(m)
            self._write(m)
            return m

    def delete(self, machine_id: str, *, check: Callable[[Machine], None] = lambda m: None, deleted_at: int | None = None) -> bool:
        """Removes the machine's file and commits. False if there was none. check reads the machine
        under the lock first, and if it raises, nothing is removed. With deleted_at, a record of the
        machine's costs and runs takes its place in the same commit, so its spending still counts (§9.8)."""
        with self._leased(machine_id), self._lock:
            if not _MACHINE_ID.fullmatch(machine_id):
                return False
            self._volume.reload()
            path = self._dir / f"{machine_id}.json"
            m = self._read(machine_id)
            if m is None or not path.exists():
                return False
            check(m)
            if deleted_at is not None:
                u = _usage_of(m)
                record = replace(u, runs=closed_runs(u.runs, now_ms=deleted_at), deleted_at=deleted_at)
                self._write_json(self._deleted_dir / f"{machine_id}.json", record.to_json(), commit=False)
            path.unlink()
            self._volume.commit()
            return True

    def usages(self) -> list[Usage]:
        """Every machine's usage, then every deleted machine's record, read after one reload. A record
        whose machine still has a state file is left out, so nothing counts twice."""
        with self._lock:
            self._volume.reload()
            docs = [d for d in map(self._load_retrying, _files(self._dir)) if d is not None]
            found = [_usage_of(Machine.from_json(d)) for d in docs]
            ids = {u.id for u in found}
            records = [d for d in map(self._load_retrying, _files(self._deleted_dir)) if d is not None]
            found += [r for r in map(Usage.from_json, records) if r.id not in ids]
            return found

    def update_usage(self, machine_id: str, change: Callable[[Usage], Usage | None], *, new_record_at: int | None = None) -> None:
        """Applies change to the costs, stats end and runs of the machine, or of its record if it was
        deleted. With neither, it writes nothing, unless new_record_at is set: then change gets an
        empty record with no name, deleted at new_record_at, and the result is kept as a record. A
        record that change turns into None is removed. change never turns a machine into None.
        Writes nothing if change leaves it as it was."""
        if not _MACHINE_ID.fullmatch(machine_id):
            raise ValueError(f"{machine_id!r} is not a machine id")
        with self._leased(machine_id), self._lock:
            m = self._read(machine_id)
            if m is not None:
                before = _usage_of(m)
                after = change(before)
                if after != before:
                    self._write(replace(m, cost_by_day=after.cost_by_day, stats_until=after.stats_until, runs=after.runs))
                return
            self._volume.reload()
            path = self._deleted_dir / f"{machine_id}.json"
            doc = self._load_retrying(path)
            before = None if doc is None else Usage.from_json(doc)
            if before is None and new_record_at is None:
                # Another timer run dropped the record after this one read it.
                return
            after = change(before or Usage(id=machine_id, name=None, deleted_at=new_record_at))
            if after is None:  # never a new record, which was deleted just now
                path.unlink()
                self._volume.commit()
            elif after != before:
                self._write_json(path, after.to_json())

    def get_doc(self, name: str) -> dict | None:
        """A document at the root of the state, such as usage.json."""
        with self._lock:
            self._volume.reload()
            return self._load_retrying(self._root / f"{name}.json")

    def put_doc(self, name: str, doc: dict) -> None:
        with self._lock:
            self._write_json(self._root / f"{name}.json", doc)

    def update_doc(self, name: str, change: Callable[[dict], dict]) -> dict:
        """Reads the document at the root of the state, or {} if there is none, applies change and
        writes the result, under a lease named for the document. Writes nothing if change leaves it
        as it was. Raises StateLocked."""
        with self._leased(name), self._lock:
            self._volume.reload()
            path = self._root / f"{name}.json"
            before = self._load_retrying(path) or {}
            after = change(before)
            if after != before:
                self._write_json(path, after)
            return after

    def _leased(self, machine_id: str) -> AbstractContextManager[None]:
        """The lease comes before the process lock, so a thread waiting for another container
        doesn't stop reads in this one. Raises StateLocked."""
        return nullcontext() if self._lease is None else self._lease.held(machine_id)

    def _read(self, machine_id: str) -> Machine | None:
        if not _MACHINE_ID.fullmatch(machine_id):
            return None
        self._volume.reload()
        doc = self._load_retrying(self._dir / f"{machine_id}.json")
        return None if doc is None else Machine.from_json(doc)

    def _load_retrying(self, path: Path) -> dict | None:
        """The JSON at path, read after the caller's reload, or None if there is no file. A file
        that doesn't parse reloads and retries after each wait in READ_RETRY_BACKOFF_S, logging the
        file name, then raises JSONDecodeError."""
        for wait in (*READ_RETRY_BACKOFF_S, None):
            if not path.exists():
                return None
            try:
                return _load(path)
            except json.JSONDecodeError:
                if wait is None:
                    raise
                print(f"state file {path.name} did not parse, reloading in {int(wait * 1000)} ms", flush=True)
                self._sleep(wait)
                self._volume.reload()
        raise AssertionError("unreachable")

    def _write(self, machine: Machine) -> None:
        if not _MACHINE_ID.fullmatch(machine.id):
            raise ValueError(f"{machine.id!r} is not a machine id")
        self._write_json(self._dir / f"{machine.id}.json", machine.to_json())

    def _write_json(self, path: Path, doc: dict, *, commit: bool = True) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.stem}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(doc, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
        if commit:
            self._volume.commit()


def _usage_of(m: Machine) -> Usage:
    # A stopped machine has no sandbox, so a run still open ended by the time it stopped. Only a
    # state file from before runs ended at sleep holds one.
    runs = closed_runs(m.runs, now_ms=m.stopped_at) if m.power == "stopped" else m.runs
    return Usage(id=m.id, name=m.name, cost_by_day=m.cost_by_day, runs=runs, stats_until=m.stats_until)


def _files(folder: Path) -> list[Path]:
    if not folder.exists():
        return []
    return sorted(p for p in folder.glob("*.json") if _MACHINE_ID.fullmatch(p.stem))


def _load(path: Path) -> dict:
    return json.loads(path.read_text())
