"""Real-Modal test for #15, PR 2: a budget of $0 refuses a wake and boots nothing, and force
overrides it. It logs how long a wake takes with the budget check and without it.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_budget_block.py -s
It shares the deploy and the teardown sweep in conftest.py. The test Volume keeps budget.json, so
the test puts the budget back as it found it.
"""

import os
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402


def test_a_budget_of_0_refuses_a_wake_and_force_overrides_it(controller):
    url, admin = controller["url"], controller["admin"]

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            if op.get("status") != "running":
                return op
            time.sleep(3)
        raise AssertionError(f"operation {op_id} still running after {limit_s} s")

    status, before = http("GET", f"{url}/budget", token=admin)
    assert status == 200, before
    log(f"budget before the test: ${before['monthlyUsd']}, ${before['spentUsd']:.4f} spent this month")
    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "budget-it", "size": "small", "t3Version": T3_VERSION}, timeout=180)
    assert status == 202, created
    machine_id = created["id"]
    try:
        assert wait_for_op(created["opId"]).get("status") == "done"
        assert http("POST", f"{url}/machines/{machine_id}/terminate", token=admin)[0] == 200
        log("the machine runs, then is terminated")

        status, set_to = http("PUT", f"{url}/budget", token=admin, body={"monthlyUsd": 0})
        assert (status, set_to["monthlyUsd"]) == (200, 0), set_to

        t = time.monotonic()
        status, refused = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={})
        refused_s = time.monotonic() - t
        assert (status, refused.get("error")) == (402, "budget_exceeded"), refused
        assert http("GET", f"{url}/machines/{machine_id}", token=admin)[1]["power"] == "stopped"
        status, after_refusal = http("GET", f"{url}/budget", token=admin)
        assert after_refusal["blockedAt"] is not None, after_refusal
        log(f"the refused wake answered 402 in {refused_s:.2f} s, with ${refused['spentUsd']:.4f} spent")

        t = time.monotonic()
        status, forced = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
        forced_s = time.monotonic() - t
        assert status == 202, forced
        log(f"the forced wake, which skips the budget check, answered 202 in {forced_s:.2f} s")
        assert wait_for_op(forced["opId"]).get("status") == "done"
        assert http("GET", f"{url}/machines/{machine_id}", token=admin)[1]["power"] == "running"
        log("the forced wake reached running")
    finally:
        status, restored = http("PUT", f"{url}/budget", token=admin, body={"monthlyUsd": before["monthlyUsd"]})
        log(f"restored the budget to ${restored.get('monthlyUsd')}: {status}")
        status, _ = http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
        log(f"deleted the machine: {status}")
