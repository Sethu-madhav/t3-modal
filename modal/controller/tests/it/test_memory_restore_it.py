"""Real-Modal test for #14: a memory sleep keeps a process's PID through the restore, and a chain 6
days old or a pending resize turns the next memory sleep into a disk sleep (implementation.md §4.4).

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_memory_restore_it.py -s
It shares the deploy and the teardown sweep in conftest.py. The machine secret is never printed.
Modal can't be made to fail a memory snapshot or a restore, so tests/test_memory.py covers the fallbacks.
"""

import io
import json
import os
import secrets
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, T3_VERSION, http, log  # noqa: E402

DAY_MS = 24 * 3600_000


def test_a_memory_sleep_keeps_a_process_and_the_chain_and_resize_rules_force_a_disk_sleep(controller):
    import modal

    from t3modal_controller.lease import Lease
    from t3modal_controller.signing import sign

    url, admin = controller["url"], controller["admin"]
    volume = modal.Volume.from_name("t3modal-state-it")
    lease = Lease(modal.Dict.from_name("t3modal-leases-it"), clock_ms=lambda: int(time.time() * 1000), sleep=time.sleep)

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            if op.get("status") != "running":
                return op
            time.sleep(2)
        raise AssertionError(f"operation {op_id} still running after {limit_s} s")

    def machine() -> dict:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)[1]

    def state() -> dict:
        return json.loads(b"".join(volume.read_file(f"machines/{machine_id}.json")))

    def change_state(**fields) -> None:
        """Changes the state file under the machine's lease, so a heartbeat can't write over it."""
        with lease.held(machine_id):
            doc = {**state(), **fields}
            with volume.batch_upload(force=True) as batch:
                batch.put_file(io.BytesIO(json.dumps(doc).encode()), f"machines/{machine_id}.json")

    def run(sandbox_id: str, script: str) -> str:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        p.wait()
        return (p.stdout.read() + p.stderr.read()).strip()

    def sleep(mode: str = "memory") -> tuple[dict, float]:
        """Asks for a sleep as the daemon would, and returns the operation and its time."""
        sandbox_id = machine()["sandboxId"]
        path = f"/machines/{machine_id}/sleep"
        body = json.dumps({"sandboxId": sandbox_id, "mode": mode}).encode()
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
        return wait_for_op(answer["opId"]), time.monotonic() - t

    def wake() -> tuple[dict, float]:
        t = time.monotonic()
        # force skips the monthly budget check so accumulated spend in t3modal-state-it never blocks this test.
        status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True})
        assert status == 202, answer
        return wait_for_op(answer["opId"]), time.monotonic() - t

    def daemon_status(m: dict) -> dict:
        daemon = m["endpoints"]["daemon"]
        status_url = f"{daemon['url']}/status?" + urlencode({"_modal_connect_token": daemon["token"]})
        status, answer = http("GET", status_url, token=secret, timeout=15)
        assert status == 200, status
        return answer

    def ended(sandbox_id: str) -> bool:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if modal.Sandbox.from_id(sandbox_id).poll() is not None:
                return True
            time.sleep(2)
        return False

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "memory-it", "size": "small", "t3Version": T3_VERSION, "force": True})
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]
    assert wait_for_op(created["opId"]).get("status") == "done"

    first = machine()["sandboxId"]
    # setsid keeps the process out of the exec's session, so it outlives the exec. No exec may run
    # while the memory snapshot runs, and this one has ended before the sleep.
    pid = run(first, "setsid sleep 1000000 </dev/null >/dev/null 2>&1 & echo $!")
    boot_id = run(first, "cat /proc/sys/kernel/random/boot_id")
    assert pid.isdigit(), pid
    log(f"started a process with PID {pid}")

    # 1. A memory sleep, then a memory restore.
    op, took = sleep()
    doc = state()
    log(f"memory sleep: {op.get('status')} as {op.get('mode')} in {took:.1f} s, snapshot stored: {doc['memorySnapshotId'] is not None}")
    assert (op.get("status"), op.get("mode")) == ("done", "memory")
    assert doc["memorySnapshotId"] and doc["memoryChainStartedAt"]
    assert (machine()["power"], len(doc["images"])) == ("stopped", 1)
    assert ended(first), "the memory snapshot didn't end the sandbox"

    woke_at_ms = int(time.time() * 1000)
    op, took = wake()
    m = machine()
    restored = m["sandboxId"]
    log(f"memory restore: {op.get('status')} {op.get('error') or ''} in {took:.1f} s, new sandbox: {restored != first}")
    assert op.get("status") == "done"
    assert m["power"] == "running" and restored != first
    assert state()["memorySnapshotId"] is None
    cmdline = run(restored, f"tr '\\0' ' ' </proc/{pid}/cmdline")
    same_boot = run(restored, "cat /proc/sys/kernel/random/boot_id") == boot_id
    log(f"after the restore, PID {pid} runs {cmdline!r}, same boot ID: {same_boot}")
    assert cmdline.strip() == "sleep 1000000"
    assert same_boot
    sb = modal.Sandbox.from_id(restored)
    tags = sb.get_tags()
    name_matches = modal.Sandbox.from_name(APP_NAME, "m-" + machine_id.removeprefix("m_")).object_id == restored
    log(f"the restored sandbox has the machine's tag: {tags == {'t3modal': machine_id}}, its name: {name_matches}")
    assert tags == {"t3modal": machine_id}
    assert name_matches
    status = daemon_status(m)
    log(f"the daemon reports the new sandbox id: {status['sandboxId'] == restored}, start time from the controller: {status['startedAt'] >= woke_at_ms}")
    assert status["sandboxId"] == restored
    assert status["startedAt"] >= woke_at_ms
    # The daemon beats at once when it learns its new sandbox id, so the controller accepts it.
    deadline = time.monotonic() + 30
    while machine()["lastHeartbeatAt"] < woke_at_ms and time.monotonic() < deadline:
        time.sleep(2)
    log(f"the controller took a heartbeat from the restored sandbox: {machine()['lastHeartbeatAt'] >= woke_at_ms}")
    assert machine()["lastHeartbeatAt"] >= woke_at_ms
    assert machine()["memoryFallbacks"] == 0

    # 2. A chain 6 days old makes the next memory sleep a disk sleep, and the wake a fresh boot.
    change_state(memoryChainStartedAt=int(time.time() * 1000) - 6 * DAY_MS - 60_000)
    op, took = sleep()
    log(f"memory sleep 6 days into the chain: {op.get('status')} as {op.get('mode')} in {took:.1f} s")
    assert (op.get("status"), op.get("mode")) == ("done", "disk")
    assert state()["memorySnapshotId"] is None
    assert ended(restored)

    op, took = wake()
    fresh = machine()["sandboxId"]
    gone = run(fresh, f"test -e /proc/{pid} && echo there || echo gone")
    new_boot = run(fresh, "cat /proc/sys/kernel/random/boot_id") != boot_id
    log(f"wake after the disk sleep: {op.get('status')} in {took:.1f} s, PID {pid} {gone}, new boot ID: {new_boot}")
    assert op.get("status") == "done"
    assert (gone, new_boot) == ("gone", True)

    # 3. A pending resize makes the next memory sleep a disk sleep.
    change_state(pendingSize="default")
    op, took = sleep()
    log(f"memory sleep with a pending resize: {op.get('status')} as {op.get('mode')} in {took:.1f} s")
    assert (op.get("status"), op.get("mode")) == ("done", "disk")
    assert state()["memorySnapshotId"] is None

    status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin)
    log(f"delete: {status}")
    assert status == 200, answer
