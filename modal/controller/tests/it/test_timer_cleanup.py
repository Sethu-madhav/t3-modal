"""Real-Modal test for #13, PR 2: the timer ends running sandboxes that no state file names as
current, and keeps the machine's own sandbox. The test deploy has no schedule, so the test calls
the timer itself.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_timer_cleanup.py -s
It shares the deploy and the teardown sweep in conftest.py.
"""

import os
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, T3_VERSION, http, log  # noqa: E402


def test_the_timer_ends_untracked_sandboxes_and_keeps_the_machines_own(controller):
    import modal

    url, admin = controller["url"], controller["admin"]

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            if op.get("status") != "running":
                return op
            time.sleep(3)
        raise AssertionError(f"operation {op_id} still running after {limit_s} s")

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "cleanup-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id = created["id"]
    assert wait_for_op(created["opId"]).get("status") == "done"
    current = http("GET", f"{url}/machines/{machine_id}", token=admin)[1]["sandboxId"]

    # Strays as an interrupted create leaves them: one for this machine, one for a machine with no
    # state file. Each ends on its own after 10 minutes if the timer misses it.
    app = modal.App.lookup(APP_NAME)
    strays = []
    for owner in (machine_id, "m_gone_it"):
        sb = modal.Sandbox.create("sleep", "600", app=app, timeout=600)
        sb.set_tags({"t3modal": owner})
        strays.append(sb)
    log(f"started {len(strays)} untracked sandboxes")

    t = time.monotonic()
    modal.Function.from_name(APP_NAME, "timer").remote()
    log(f"the timer ran in {time.monotonic() - t:.1f} s")

    assert [sb.poll() is not None for sb in strays] == [True, True]
    assert modal.Sandbox.from_id(current).poll() is None
    m = http("GET", f"{url}/machines/{machine_id}", token=admin)[1]
    assert (m["power"], m["sandboxId"]) == ("running", current)
    log("the timer ended both untracked sandboxes and kept the machine's own")

    assert http("DELETE", f"{url}/machines/{machine_id}", token=admin)[0] == 200
