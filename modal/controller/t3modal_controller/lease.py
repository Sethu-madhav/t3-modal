"""A per-machine lease in a Modal Dict that guards every state write (implementation.md §6.2).

The api, run_op and the timer run in separate containers, and a process lock only covers one of
them. A writer holds the lease for one read, change and write, about 1 second.
"""

import secrets
import traceback
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any, Protocol

POLL_S = 0.1  # a writer that finds the lease held tries again this often
WAIT_MS = 30_000  # then gives up
EXPIRY_MS = 120_000  # a lease this old belongs to a writer that died


class StateLocked(Exception):
    """Another writer held the machine's lease for the whole wait."""


class LeaseDict(Protocol):
    """The modal.Dict calls the lease makes."""

    def put(self, key: Any, value: Any, *, skip_if_exists: bool = False) -> bool: ...
    def get(self, key: Any, default: Any = None) -> Any: ...
    def pop(self, key: Any, default: Any = None) -> Any: ...


class Lease:
    def __init__(
        self,
        d: LeaseDict,
        *,
        clock_ms: Callable[[], int],
        sleep: Callable[[float], None],
        new_owner: Callable[[], str] = lambda: secrets.token_hex(8),
    ):
        self._d = d
        self._clock_ms = clock_ms
        self._sleep = sleep
        self._new_owner = new_owner

    @contextmanager
    def held(self, machine_id: str) -> Iterator[None]:
        key = f"lock:{machine_id}"
        owner = self._new_owner()
        start_ms = self._clock_ms()
        while not self._d.put(key, {"owner": owner, "at": self._clock_ms()}, skip_if_exists=True):
            if self._took_over(machine_id, owner):
                break
            if self._clock_ms() - start_ms >= WAIT_MS:
                raise StateLocked(f"another writer held the lease on {machine_id} for {WAIT_MS // 1000} s")
            self._sleep(POLL_S)
        try:
            yield
        finally:
            self._release(key, owner)

    def _release(self, key: str, owner: str) -> None:
        """A get and then a pop, since the Dict can't remove a key only if it holds a value. A takeover
        between the two loses the new owner's lease, which §6.2 accepts with the stalled holder. If
        the Dict fails, the write has already committed, so the error is only logged and the lease
        expires 2 minutes later."""
        try:
            current = self._d.get(key)
            if current is not None and current["owner"] == owner:
                self._d.pop(key, None)
        except Exception:
            traceback.print_exc()

    def _took_over(self, machine_id: str, owner: str) -> bool:
        """Takes an expired lease. The Dict has no compare-and-swap, so of the writers that see the
        same expired lease, only the first to add its claim, takeover:<id>:<old owner>, may replace
        it. Claims stay in the Dict, since removing one would let a slow writer claim it again."""
        key = f"lock:{machine_id}"
        now_ms = self._clock_ms()
        current = self._d.get(key)
        if current is None or now_ms - current["at"] < EXPIRY_MS:
            return False
        target = current["owner"]
        while not self._d.put(f"takeover:{machine_id}:{target}", {"owner": owner, "at": now_ms}, skip_if_exists=True):
            # Another writer claimed it first. If its claim is 2 minutes old and the lease still
            # names the old owner, that writer died before replacing the lease, so its claim can be
            # taken over in turn.
            prior = self._d.get(f"takeover:{machine_id}:{target}")
            if prior is None or now_ms - prior["at"] < EXPIRY_MS:
                return False
            target = prior["owner"]
        # The old holder may have released, and another writer taken the lease, since the read above.
        # Reading again narrows that window to the 2 calls below, as no compare-and-swap exists.
        if self._d.get(key) != current:
            return False
        self._d.put(key, {"owner": owner, "at": now_ms})
        return True
