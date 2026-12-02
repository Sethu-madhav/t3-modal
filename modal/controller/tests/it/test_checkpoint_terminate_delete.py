"""Real-Modal test for #10, PR 2: a checkpoint saves the disk of a running machine, terminate ends its
sandbox and keeps the image, and delete removes the sandbox, the images and the state.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it -s
It shares the deploy and the teardown sweep in conftest.py.
"""

import os
import secrets
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

MARKER = "/home/t3/it-marker"


def test_a_checkpoint_keeps_the_machine_running_and_delete_removes_everything(controller):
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

    def run(sandbox_id: str, script: str) -> str:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        p.wait()
        return (p.stdout.read() + p.stderr.read()).strip()

    def exited(sandbox_id: str) -> bool:
        t = time.monotonic()
        while time.monotonic() - t < 30:
            if modal.Sandbox.from_id(sandbox_id).poll() is not None:
                return True
            time.sleep(1)
        return False

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "ckpt-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id = created["id"]
    assert wait_for_op(created["opId"]).get("status") == "done"
    first = machine()[1]["sandboxId"]
    mark = secrets.token_hex(8)
    run(first, f"echo {mark} > {MARKER} && sync")

    t = time.monotonic()
    status, answer = http("POST", f"{url}/machines/{machine_id}/checkpoint", token=admin, body={})
    assert status == 202, answer
    op = wait_for_op(answer["opId"])
    m = machine()[1]
    log(f"checkpoint: {op.get('status')} {op.get('error') or ''} in {time.monotonic() - t:.1f} s, sandbox unchanged: {m['sandboxId'] == first}")
    assert op.get("status") == "done"
    assert (m["power"], m["sandboxId"]) == ("running", first)
    assert [i["kind"] for i in m["images"]] == ["checkpoint"]
    image = m["images"][0]["id"]
    assert run(first, f"cat {MARKER}") == mark, "the sandbox stopped answering after the checkpoint"

    t = time.monotonic()
    status, m = http("POST", f"{url}/machines/{machine_id}/terminate", token=admin, body={})
    log(f"terminate: {status} in {time.monotonic() - t:.1f} s, power {m.get('power')}")
    assert status == 200, m
    assert (m["power"], m["sandboxId"]) == ("stopped", None)
    assert [i["id"] for i in m["images"]] == [image]
    assert exited(first), "the terminated sandbox still runs"

    t = time.monotonic()
    status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={})
    assert status == 202, answer
    op = wait_for_op(answer["opId"])
    m = machine()[1]
    found = run(m["sandboxId"], f"cat {MARKER}")
    log(f"wake from the checkpoint: {op.get('status')} in {time.monotonic() - t:.1f} s, file kept: {found == mark}")
    assert op.get("status") == "done"
    assert found == mark
    second = m["sandboxId"]

    t = time.monotonic()
    status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin)
    log(f"delete: {status} in {time.monotonic() - t:.1f} s")
    assert status == 200, answer
    assert machine()[0] == 404
    assert exited(second), "the deleted machine's sandbox still runs"
    try:
        modal.Image.from_id(image).hydrate()
        deleted = False
    except Exception as e:
        deleted = True
        log(f"loading the deleted machine's image now raises {type(e).__name__}")
    assert deleted, "the deleted machine's image still loads"
