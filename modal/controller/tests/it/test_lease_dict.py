"""Real-Modal test for #11: the write lease against a real modal.Dict, with no deploy and no sandbox.

Opt-in: T3MODAL_IT=1 uv run pytest tests/it/test_lease_dict.py -s
The Dict is ephemeral, so Modal removes it when the test ends.
"""

import os
import threading
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import log  # noqa: E402


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def two_writers_at_once(d, *, hold_s: float) -> list[tuple[str, float, float]]:
    """Both writers ask for the lease of m_1 at the same moment. Returns (owner, start, end) of each hold."""
    from t3modal_controller.lease import Lease

    ready = threading.Barrier(2)
    holds: list[tuple[str, float, float]] = []

    def write(owner: str):
        lease = Lease(d, clock_ms=now_ms, sleep=time.sleep, new_owner=lambda: owner)
        ready.wait()
        with lease.held("m_1"):
            start = time.monotonic()
            time.sleep(hold_s)
            holds.append((owner, start, time.monotonic()))

    threads = [threading.Thread(target=write, args=(owner,)) for owner in ("a", "b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    assert len(holds) == 2, holds
    return sorted(holds, key=lambda h: h[1])


def test_one_of_two_writers_gets_a_free_lease_and_the_other_waits_for_it():
    import modal

    with modal.Dict.ephemeral() as d:
        first, second = two_writers_at_once(d, hold_s=1.0)
        log(f"{first[0]} held the lease first, and {second[0]} started {second[1] - first[2]:.2f} s after it ended")

        assert second[1] >= first[2]
        assert d.get("lock:m_1") is None


def test_a_lease_2_minutes_old_is_taken_over_by_one_writer_only():
    import modal

    with modal.Dict.ephemeral() as d:
        d.put("lock:m_1", {"owner": "dead", "at": now_ms() - 120_000})

        first, second = two_writers_at_once(d, hold_s=1.0)
        log(f"{first[0]} took the lease over, and {second[0]} started {second[1] - first[2]:.2f} s after it ended")

        assert second[1] >= first[2]
        assert d.get("takeover:m_1:dead")["owner"] == first[0]
        assert d.get("lock:m_1") is None
