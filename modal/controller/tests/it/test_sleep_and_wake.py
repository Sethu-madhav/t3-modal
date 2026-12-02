"""Real-Modal test for #10, PR 1: a machine sleeps to disk, wakes with its files, keeps its 2 newest
images, and falls back to the older image when the newest can't boot.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it -s
It shares the deploy and the teardown sweep in conftest.py. The machine secret is never printed.
"""

import json
import os
import secrets
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

MARKER = "/home/t3/it-marker"


def test_a_machine_sleeps_to_disk_and_wakes_with_its_files(controller):
    import modal
    import modal.experimental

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

    def run(sandbox_id: str, script: str) -> str:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        p.wait()
        return (p.stdout.read() + p.stderr.read()).strip()

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "sleep-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]
    assert wait_for_op(created["opId"]).get("status") == "done"

    def sleep() -> tuple[str, float]:
        """Asks for a disk sleep as the daemon would, and returns the operation's status and its time."""
        sandbox_id = machine()["sandboxId"]
        run(sandbox_id, "sync")  # the daemon's quiesce, which #19 builds
        path = f"/machines/{machine_id}/sleep"
        body = json.dumps({"sandboxId": sandbox_id, "mode": "disk"}).encode()
        nonce, ts = secrets.token_hex(16), int(time.time())
        headers = {
            "X-T3modal-Machine": machine_id,
            "X-T3modal-Timestamp": str(ts),
            "X-T3modal-Nonce": nonce,
            "X-T3modal-Signature": sign(secret, method="POST", path=path, timestamp=ts, nonce=nonce, body=body),
        }
        t = time.monotonic()
        status, answer = http("POST", url + path, body=body, headers=headers)
        assert status == 202, answer
        op = wait_for_op(answer["opId"])
        return op.get("status") or "", time.monotonic() - t

    def wake() -> tuple[dict, float]:
        t = time.monotonic()
        status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={})
        assert status == 202, answer
        return wait_for_op(answer["opId"]), time.monotonic() - t

    def daemon_answers(m: dict) -> bool:
        daemon = m["endpoints"]["daemon"]
        status_url = f"{daemon['url']}/status?" + urlencode({"_modal_connect_token": daemon["token"]})
        return http("GET", status_url, token=secret, timeout=15)[0] == 200

    first = machine()["sandboxId"]
    mark = secrets.token_hex(8)
    run(first, f"echo {mark} > {MARKER}")

    status, took = sleep()
    m = machine()
    log(f"sleep 1: {status} in {took:.1f} s, power {m['power']}, {len(m['images'])} image(s)")
    assert status == "done"
    assert (m["power"], m["sandboxId"], len(m["images"])) == ("stopped", None, 1)
    assert m["images"][0]["kind"] == "sleep"
    gone = modal.Sandbox.from_id(first).poll()
    log(f"the slept sandbox exited: {gone is not None}")
    assert gone is not None, "the slept sandbox still runs"  # terminate waits until it exits

    op, took = wake()
    m = machine()
    log(f"wake 1: {op.get('status')} {op.get('error') or ''} in {took:.1f} s, sandbox changed: {m['sandboxId'] != first}")
    assert op.get("status") == "done"
    assert m["power"] == "running" and m["sandboxId"] != first
    assert daemon_answers(m), "the wake ended before the daemon answered"
    found = run(m["sandboxId"], f"cat {MARKER}")
    log(f"the file written before the sleep is there after the wake: {found == mark}")
    assert found == mark

    # Two more sleeps make 3 images, so the oldest goes.
    assert sleep()[0] == "done"
    assert wake()[0].get("status") == "done"
    oldest = machine()["images"][-1]["id"]
    assert sleep()[0] == "done"
    images = [i["id"] for i in machine()["images"]]
    log(f"after 3 sleeps the machine keeps {len(images)} images, the oldest deleted from the list: {oldest not in images}")
    assert len(images) == 2 and oldest not in images
    try:
        modal.Image.from_id(oldest).hydrate()
        deleted = False
    except Exception as e:
        deleted = True
        log(f"loading the oldest image now raises {type(e).__name__}")
    assert deleted, "the oldest image still loads"

    # A wake whose newest image can't boot falls back to the older one and sets the newest aside.
    newest, older = images
    modal.experimental.image_delete(newest)
    op, took = wake()
    m = machine()
    log(
        f"wake from a deleted image: {op.get('status')} {op.get('error') or ''} in {took:.1f} s, "
        f"restoredFromPrevious {m['restoredFromPrevious']}, failed {[i['id'] == newest for i in m['failedImages']]}"
    )
    assert op.get("status") == "done"
    assert m["restoredFromPrevious"] is True
    assert [i["id"] for i in m["images"]] == [older]
    assert [i["id"] for i in m["failedImages"]] == [newest]
    assert run(m["sandboxId"], f"cat {MARKER}") == mark
