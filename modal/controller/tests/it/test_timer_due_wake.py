"""Real-Modal test for #13, PR 1: the timer wakes a sleeping machine whose work is due, with no
call from the laptop. The test deploy has no schedule, so the test calls the timer itself.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_timer_due_wake.py -s
It shares the deploy and the teardown sweep in conftest.py. The machine secret is never printed.
"""

import json
import os
import secrets
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, T3_VERSION, http, log  # noqa: E402


def test_the_timer_wakes_a_sleeping_machine_whose_work_is_due(controller):
    import modal

    from t3modal_controller.signing import sign

    url, admin = controller["url"], controller["admin"]

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            if op.get("status") != "running":
                return op
            time.sleep(3)
        raise AssertionError(f"operation {op_id} still running after {limit_s} s")

    def machine() -> dict:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)[1]

    def signed(path: str, body: dict) -> tuple[int, dict]:
        raw = json.dumps(body).encode()
        nonce, ts = secrets.token_hex(16), int(time.time())
        headers = {
            "X-T3modal-Machine": machine_id,
            "X-T3modal-Timestamp": str(ts),
            "X-T3modal-Nonce": nonce,
            "X-T3modal-Signature": sign(secret, method="POST", path=path, timestamp=ts, nonce=nonce, body=raw),
        }
        return http("POST", url + path, body=raw, headers=headers)

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "timer-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]
    assert wait_for_op(created["opId"]).get("status") == "done"
    first_sandbox = machine()["sandboxId"]

    # The daemon heartbeats every 60 s too, so the sleep follows this heartbeat at once. The work is
    # due 110 s from now, so it is still due after the snapshot, and within the 2-minute lead.
    due_at = int(time.time() * 1000) + 110_000
    status, answer = signed(f"/machines/{machine_id}/heartbeat", {"sandboxId": first_sandbox, "nextDueAt": due_at, "keepAwakeUntil": 0})
    assert status == 200, answer
    status, answer = signed(f"/machines/{machine_id}/sleep", {"sandboxId": first_sandbox, "mode": "disk"})
    assert status == 202, answer
    assert wait_for_op(answer["opId"]).get("status") == "done"
    slept = machine()
    assert (slept["power"], slept["nextDueAt"]) == ("stopped", due_at)
    assert slept["stoppedAt"] < due_at, "the sleep took longer than the lead, so the work was due before it slept"
    log("the machine slept with work due in under 2 minutes")

    timer = modal.Function.from_name(APP_NAME, "timer")
    t = time.monotonic()
    timer.remote()
    while (m := machine())["power"] != "running" and time.monotonic() - t < 5 * 60:
        assert m["power"] in ("stopped", "starting"), m["power"]
        assert m["error"] is None, m["error"]
        time.sleep(3)
    log(f"the timer woke it: {m['power']} in {time.monotonic() - t:.1f} s")
    assert m["power"] == "running"
    assert m["sandboxId"] != first_sandbox

    timer.remote()
    assert machine()["sandboxId"] == m["sandboxId"]
    log("a second tick left the running machine alone")

    assert http("DELETE", f"{url}/machines/{machine_id}", token=admin)[0] == 200
