"""Real-Modal test for #11, PR 2: 2 wakes at once share one operation and one sandbox, and new
endpoints give fresh tokens while the old ones keep working.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it -s
It shares the deploy and the teardown sweep in conftest.py.
"""

import os
import threading
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402


def test_two_wakes_at_once_share_one_sandbox_and_new_endpoints_keep_the_old_ones_working(controller):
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

    def machine() -> tuple[int, dict]:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)

    def daemon_answers(endpoint: dict) -> int:
        status_url = f"{endpoint['url']}/status?" + urlencode({"_modal_connect_token": endpoint["token"]})
        return http("GET", status_url, token=secret, timeout=15)[0]

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "join-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]
    assert wait_for_op(created["opId"]).get("status") == "done"
    status, m = http("POST", f"{url}/machines/{machine_id}/terminate", token=admin, body={})
    assert (status, m.get("power")) == (200, "stopped"), m

    ready = threading.Barrier(2)
    answers: list = [None, None]

    def wake(i: int):
        ready.wait()
        answers[i] = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={})

    t = time.monotonic()
    threads = [threading.Thread(target=wake, args=(i,)) for i in range(2)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(timeout=120)
    log(f"2 wakes at once: {[a[0] for a in answers]}, same operation: {answers[0][1].get('opId') == answers[1][1].get('opId')}")
    assert [a[0] for a in answers] == [202, 202], answers
    assert answers[0][1]["opId"] == answers[1][1]["opId"]
    op = wait_for_op(answers[0][1]["opId"])
    m = machine()[1]
    log(f"the joined wake: {op.get('status')} {op.get('error') or ''} in {time.monotonic() - t:.1f} s")
    assert op.get("status") == "done"
    assert m["power"] == "running"
    named = [s.object_id for s in modal.Sandbox.list(app_id=controller["app_id"], tags={"t3modal": machine_id}) if s.poll() is None]
    assert named == [m["sandboxId"]], named

    old = m["endpoints"]["daemon"]
    t = time.monotonic()
    status, fresh = http("POST", f"{url}/machines/{machine_id}/endpoints", token=admin, body={})
    log(f"new endpoints: {status} in {time.monotonic() - t:.1f} s")
    assert status == 200, fresh
    new = fresh["endpoints"]["daemon"]
    assert new["token"] != old["token"]
    assert machine()[1]["endpoints"]["daemon"] == new
    answered = (daemon_answers(old), daemon_answers(new))
    log(f"daemon /status with the old token: {answered[0]}, with the new one: {answered[1]}")
    assert answered == (200, 200)

    status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin)
    log(f"delete: {status}")
    assert status == 200, answer
    assert machine()[0] == 404
