"""Real-Modal test for #19: an idle machine sleeps itself to disk with short timers, wakes with its
files and T3 running, wakes again on wakeAfter, and enforces the 10-minute wakeAfter limit.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_auto_disk_sleep.py -s
It shares the deploy and the teardown sweep in conftest.py. Secrets and connect tokens are never printed.
"""

import json
import os
import secrets
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

MARKER = "/home/t3/it-auto-sleep-marker"
CONFIG = "/home/t3/.t3modal/config.json"


def test_an_idle_machine_sleeps_itself_to_disk_wakes_with_its_files_and_limits_wake_after(controller):
    import modal

    url, admin = controller["url"], controller["admin"]
    t_start = time.monotonic()

    def wait_for(what: str, check, limit_s: float, every_s: float = 2):
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            if got := check():
                log(f"{what} after {time.monotonic() - t:.1f} s")
                return got
            time.sleep(every_s)
        raise AssertionError(f"{what}: not within {limit_s} s")

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        def done():
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            return op if op.get("status") != "running" else None

        return wait_for(f"operation {op_id} ended", done, limit_s, 3)

    def machine_now(machine_id: str) -> dict:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)[1]

    def run_in(sandbox_id: str, script: str) -> str:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        p.wait()
        return (p.stdout.read() + p.stderr.read()).strip()

    def daemon_call(m: dict, secret: str, method: str, path: str, body: dict | None = None):
        d = m["endpoints"]["daemon"]
        q = "?" + urlencode({"_modal_connect_token": d["token"]})
        return http(method, f"{d['url']}{path}{q}", token=secret, body=body, timeout=15)

    def t3_ready(m: dict) -> bool:
        t3 = m["endpoints"]["t3"]
        q = "?" + urlencode({"_modal_connect_token": t3["token"]})
        return http("GET", f"{t3['url']}/.well-known/t3/environment{q}", timeout=15)[0] == 200

    # Ensure wakeAfter is not blocked by prior IT spend in t3modal-state-it, restoring the budget in finally.
    status, budget_before = http("GET", f"{url}/budget", token=admin)
    assert status == 200, budget_before
    raised_budget = False
    if budget_before["spentUsd"] >= budget_before["monthlyUsd"]:
        target_usd = int(budget_before["spentUsd"]) + 100
        status, updated = http("PUT", f"{url}/budget", token=admin, body={"monthlyUsd": target_usd})
        assert status == 200, updated
        raised_budget = True
        log(f"temporarily raised test budget from ${budget_before['monthlyUsd']} to ${target_usd}")

    machine_id = None
    try:
        status, created = http(
            "POST",
            f"{url}/machines",
            token=admin,
            body={"name": "auto-sleep-it", "size": "small", "t3Version": T3_VERSION, "force": True},
            timeout=180,
        )
        assert status == 202, created
        machine_id, secret = created["id"], created["machineSecret"]
        op = wait_for_op(created["opId"])
        assert op.get("status") == "done", op.get("error")

        m1 = machine_now(machine_id)
        sb1 = m1["sandboxId"]
        wait_for("daemon answered on sandbox 1", lambda: daemon_call(m1, secret, "GET", "/status")[0] == 200, 120)
        wait_for("T3 answered on sandbox 1", lambda: t3_ready(m1), 240)
        wait_for("machine became idle on sandbox 1", lambda: not daemon_call(m1, secret, "GET", "/status")[1]["busy"], 180, 5)

        mark = secrets.token_hex(8)
        short_cfg = json.dumps({"idleBeforeStandbySecs": 5, "standbySecs": 5, "drainTimeoutSecs": 2, "memorySleep": False})
        run_in(
            sb1,
            f"printf '%s\\n' '{mark}' > {MARKER} && chown t3:t3 {MARKER}"
            f" && mkdir -p /home/t3/.t3modal"
            f" && printf '%s\\n' '{short_cfg}' > {CONFIG} && chown t3:t3 {CONFIG} && chmod 600 {CONFIG}",
        )
        log("wrote marker and short timers to config.json, waiting for automatic disk sleep")

        def is_stopped():
            cur = machine_now(machine_id)
            return cur if cur["power"] == "stopped" else None

        slept = wait_for("idle machine slept itself to disk", is_stopped, 6 * 60, 3)
        assert slept["sandboxId"] is None
        assert len(slept["images"]) == 1 and slept["images"][0]["kind"] == "sleep"
        assert slept["lastSleep"] == {"sequence": 1, "acked": False}
        wait_for("first sandbox exited", lambda: modal.Sandbox.from_id(sb1).poll() is not None, 60, 2)

        # Wake the machine and confirm files and T3 survive the fresh boot (proving init.sh cleared t3.hold).
        status, wake_ans = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
        assert status == 202, wake_ans
        wake_op = wait_for_op(wake_ans["opId"])
        assert wake_op.get("status") == "done", wake_op.get("error")
        m2 = machine_now(machine_id)
        sb2 = m2["sandboxId"]
        assert m2["power"] == "running" and sb2 != sb1
        wait_for("daemon answered on sandbox 2", lambda: daemon_call(m2, secret, "GET", "/status")[0] == 200, 120)
        # Hold sandbox 2 awake before T3 finishes booting, because config.json still has short timers.
        assert daemon_call(m2, secret, "POST", "/keep-awake", {"minutes": 5})[0] == 200
        wait_for("T3 answered on sandbox 2", lambda: t3_ready(m2), 240)
        assert run_in(sb2, f"cat {MARKER}") == mark
        log("wake after automatic disk sleep kept marker file and restarted T3")

        # Restore normal idle timers, end keep-awake, then test POST /drain with wakeAfter: true.
        long_cfg = json.dumps({"idleBeforeStandbySecs": 300, "standbySecs": 3600, "drainTimeoutSecs": 2, "memorySleep": False})
        run_in(sb2, f"printf '%s\\n' '{long_cfg}' > {CONFIG} && chown t3:t3 {CONFIG} && chmod 600 {CONFIG}")
        assert daemon_call(m2, secret, "POST", "/keep-awake", {"minutes": 0})[0] == 200
        wait_for("machine idle before wakeAfter drain", lambda: not daemon_call(m2, secret, "GET", "/status")[1]["busy"], 120, 3)

        status, drained = daemon_call(m2, secret, "POST", "/drain", {"mode": "disk", "wakeAfter": True})
        assert status == 200, drained
        assert drained["phase"] == "draining"
        assert drained["drain"]["wakeAfter"] is True
        log("sent POST /drain with wakeAfter=true on sandbox 2")

        def woke_third():
            cur = machine_now(machine_id)
            return cur if cur["power"] == "running" and cur["sandboxId"] not in (None, sb1, sb2) else None

        m3 = wait_for("wakeAfter slept sandbox 2 and woke sandbox 3", woke_third, 8 * 60, 4)
        sb3 = m3["sandboxId"]
        assert m3["lastSleep"] == {"sequence": 2, "acked": False}
        wait_for("daemon answered on sandbox 3", lambda: daemon_call(m3, secret, "GET", "/status")[0] == 200, 120)
        wait_for("T3 answered on sandbox 3", lambda: t3_ready(m3), 240)
        assert run_in(sb3, f"cat {MARKER}") == mark
        log("wakeAfter woke sandbox 3 with marker intact")

        # A second wakeAfter within 10 minutes must sleep to disk and stay stopped.
        wait_for("machine idle before second wakeAfter drain", lambda: not daemon_call(m3, secret, "GET", "/status")[1]["busy"], 120, 3)
        status, drained2 = daemon_call(m3, secret, "POST", "/drain", {"mode": "disk", "wakeAfter": True})
        assert status == 200, drained2
        m4 = wait_for("second wakeAfter slept sandbox 3", is_stopped, 6 * 60, 3)
        assert m4["lastSleep"] == {"sequence": 3, "acked": False}
        wait_for("third sandbox exited", lambda: modal.Sandbox.from_id(sb3).poll() is not None, 60, 2)
        time.sleep(10)
        assert machine_now(machine_id)["power"] == "stopped", "second wakeAfter within 10 minutes woke the machine"
        log(f"second wakeAfter within 10 minutes stayed stopped; total {time.monotonic() - t_start:.0f} s")
    finally:
        if raised_budget:
            status, restored = http("PUT", f"{url}/budget", token=admin, body={"monthlyUsd": budget_before["monthlyUsd"]})
            log(f"restored budget to ${restored.get('monthlyUsd') if isinstance(restored, dict) else restored}: {status}")
        if machine_id is not None:
            status, _ = http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
            log(f"deleted machine: {status}")
