"""Real-Modal test for #21: the timer checkpoints a machine that has run for more than 2 hours since
its last snapshot, the machine keeps running, and a fresh boot from the checkpoint restores T3's
database from the daemon's backup (implementation.md §9.7).

The test moves the machine's startedAt back 2 hours 1 minute in the state file, under the machine's
lease, instead of waiting 2 hours. The test deploy has no schedule, so the test calls the timer.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_busy_checkpoint.py -s
It shares the deploy and the teardown sweep in conftest.py. Secrets and connect tokens are never printed.
"""

import io
import json
import os
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, T3_VERSION, http, log  # noqa: E402

DB = "/home/t3/.t3/userdata/statev2.sqlite"
BACKUP_LOG = "restored database from statev2.backup.sqlite"
PAST_THRESHOLD_MS = (2 * 60 + 1) * 60_000


def test_the_timer_checkpoints_a_busy_machine_and_a_fresh_boot_restores_the_database_backup(controller):
    import modal

    from t3modal_controller.lease import Lease

    url, admin = controller["url"], controller["admin"]
    volume = modal.Volume.from_name("t3modal-state-it")
    lease = Lease(modal.Dict.from_name("t3modal-leases-it"), clock_ms=lambda: int(time.time() * 1000), sleep=time.sleep)
    timer = modal.Function.from_name(APP_NAME, "timer")

    def wait_for(what: str, check, limit_s: float, every_s: float = 2):
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            if got := check():
                log(f"{what} after {time.monotonic() - t:.1f} s")
                return got
            time.sleep(every_s)
        raise AssertionError(f"{what}: not within {limit_s} s")

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        def ended():
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            return op if op.get("status") != "running" else None

        return wait_for(f"operation {op_id} ended", ended, limit_s, 3)

    def machine_now() -> dict:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)[1]

    def state_doc() -> dict:
        return json.loads(b"".join(volume.read_file(f"machines/{machine_id}.json")))

    def change_state(**fields) -> None:
        with lease.held(machine_id):
            doc = {**state_doc(), **fields}
            with volume.batch_upload(force=True) as batch:
                batch.put_file(io.BytesIO(json.dumps(doc).encode()), f"machines/{machine_id}.json")

    def run_in(sandbox_id: str, script: str) -> tuple[int, str]:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        code = p.wait()
        return code, (p.stdout.read() + p.stderr.read()).strip()

    def run_ok(sandbox_id: str, script: str) -> str:
        code, out = run_in(sandbox_id, script)
        assert code == 0, f"command failed ({code}): {out}"
        return out

    def sql(sandbox_id: str, statement: str) -> str:
        return run_ok(sandbox_id, f"su - t3 -c \"sqlite3 {DB} \\\"{statement}\\\"\"")

    def daemon_call(m: dict, method: str, path: str, body: dict | None = None):
        d = m["endpoints"]["daemon"]
        q = "?" + urlencode({"_modal_connect_token": d["token"]})
        return http(method, f"{d['url']}{path}{q}", token=secret, body=body, timeout=15)

    def t3_ready(m: dict) -> bool:
        t3 = m["endpoints"]["t3"]
        q = "?" + urlencode({"_modal_connect_token": t3["token"]})
        return http("GET", f"{t3['url']}/.well-known/t3/environment{q}", timeout=15)[0] == 200

    def images() -> list[tuple[str, str]]:
        return [(i["id"], i["kind"]) for i in machine_now()["images"]]

    status, created = http(
        "POST", f"{url}/machines", token=admin, body={"name": "busy-ckpt-it", "size": "small", "t3Version": T3_VERSION, "force": True}, timeout=180
    )
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]
    assert wait_for_op(created["opId"]).get("status") == "done"
    m1 = machine_now()
    sb1 = m1["sandboxId"]
    wait_for("daemon answered on sandbox 1", lambda: daemon_call(m1, "GET", "/status")[0] == 200, 120)
    wait_for("T3 answered on sandbox 1", lambda: t3_ready(m1), 240)
    # Keeps the machine awake for the test, as an agent at work would.
    assert daemon_call(m1, "POST", "/keep-awake", {"minutes": 30})[0] == 200
    sql(sb1, "CREATE TABLE IF NOT EXISTS _t3modal_it_check (k TEXT PRIMARY KEY, v TEXT); INSERT OR REPLACE INTO _t3modal_it_check VALUES ('a', 'before-checkpoint');")

    # The timer leaves a machine alone before 2 hours.
    timer.remote()
    assert images() == []

    change_state(startedAt=state_doc()["startedAt"] - PAST_THRESHOLD_MS)
    t = time.monotonic()
    timer.remote()
    wait_for("the timer's checkpoint saved an image", lambda: [k for _, k in images()] == ["checkpoint"], 15 * 60, 3)
    checkpoint_s = time.monotonic() - t
    m = machine_now()
    log(f"timer checkpoint took {checkpoint_s:.1f} s, sandbox unchanged: {m['sandboxId'] == sb1}")
    assert (m["power"], m["sandboxId"]) == ("running", sb1)
    assert modal.Sandbox.from_id(sb1).poll() is None
    assert daemon_call(m, "GET", "/status")[0] == 200
    assert t3_ready(m)
    # The controller released the daemon's checkpoint hold, so sleeps can go ahead again.
    status, released = daemon_call(m, "POST", "/backup/done", {})
    assert (status, released) == (200, {"released": False}), (status, released)
    (image_id, _), = images()
    assert state_doc()["checkpointTriedAt"] is not None

    # A second timer run right after starts no second checkpoint.
    timer.remote()
    time.sleep(10)
    assert images() == [(image_id, "checkpoint")]

    # A row written after the checkpoint is not in its image.
    sql(sb1, "INSERT OR REPLACE INTO _t3modal_it_check VALUES ('b', 'after-checkpoint');")

    t = time.monotonic()
    status, ended = http("POST", f"{url}/machines/{machine_id}/terminate", token=admin, body={})
    assert status == 200, ended
    status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
    assert status == 202, answer
    assert wait_for_op(answer["opId"]).get("status") == "done"
    m2 = machine_now()
    sb2 = m2["sandboxId"]
    assert sb2 != sb1
    wait_for("T3 answered on the fresh boot", lambda: t3_ready(m2), 240)
    log(f"fresh boot from the checkpoint took {time.monotonic() - t:.1f} s")

    supervisor = run_ok(sb2, "cat /var/log/t3modal/supervisor.log")
    assert BACKUP_LOG in supervisor, supervisor
    integrity = run_ok(sb2, f"su - t3 -c \"sqlite3 {DB} 'PRAGMA integrity_check;'\"")
    assert integrity == "ok", integrity
    rows = sql(sb2, "SELECT k || '=' || v FROM _t3modal_it_check ORDER BY k;")
    log(f"fresh boot restored the backup, integrity_check {integrity}, rows {rows.splitlines()}")
    assert rows.splitlines() == ["a=before-checkpoint"]

    status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin)
    assert status == 200, answer
