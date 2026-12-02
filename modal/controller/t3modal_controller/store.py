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
from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager, nullcontext
import threading
from pathlib import Path
from typing import Callable, Protocol

from .lease import Lease
from .machines import Machine

_lock = threading.Lock()

# A machine id names a file, so nothing that could leave the folder gets through.
_MACHINE_ID = re.compile(r"m_[0-9A-Za-z]+")


class Volume(Protocol):
    def reload(self) -> None: ...
    def commit(self) -> None: ...


class StateStore:
    def __init__(self, root: Path, volume: Volume, *, lock: threading.Lock = _lock, lease: Lease | None = None):
        self._dir = Path(root) / "machines"
        self._volume = volume
        self._lock = lock
        self._lease = lease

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

    def delete(self, machine_id: str, *, check: Callable[[Machine], None] = lambda m: None) -> bool:
        """Removes the machine's file and commits. False if there was none. check reads the machine
        under the lock first, and if it raises, nothing is removed."""
        with self._leased(machine_id), self._lock:
            if not _MACHINE_ID.fullmatch(machine_id):
                return False
            self._volume.reload()
            path = self._dir / f"{machine_id}.json"
            m = self._read(machine_id)
            if m is None or not path.exists():
                return False
            check(m)
            path.unlink()
            self._volume.commit()
            return True

    def _leased(self, machine_id: str) -> AbstractContextManager[None]:
        """The lease comes before the process lock, so a thread waiting for another container
        doesn't stop reads in this one. Raises StateLocked."""
        return nullcontext() if self._lease is None else self._lease.held(machine_id)

    def _read(self, machine_id: str) -> Machine | None:
        if not _MACHINE_ID.fullmatch(machine_id):
            return None
        self._volume.reload()
        path = self._dir / f"{machine_id}.json"
        if not path.exists():
            return None
        return Machine.from_json(json.loads(path.read_text()))

    def _write(self, machine: Machine) -> None:
        if not _MACHINE_ID.fullmatch(machine.id):
            raise ValueError(f"{machine.id!r} is not a machine id")
        self._dir.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self._dir, prefix=f".{machine.id}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w") as f:
                json.dump(machine.to_json(), f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self._dir / f"{machine.id}.json")
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
        self._volume.commit()
