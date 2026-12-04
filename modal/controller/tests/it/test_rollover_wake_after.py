"""Real-Modal test for #22: a machine near Modal's 24-hour limit rolls over to a new sandbox and keeps
its database (implementation.md §9.6).

Modal's timeout can't be shortened for a test, so the test backdates the machine's start instead.
1. The daemon's rollover from 23 hours. The test writes ~/.t3modal/restored.json with a start 23 hours
   1 minute ago and restarts the daemon, which reads it. The machine is kept awake, so the daemon
   sleeps it once the 10-second idle period passes, and the controller wakes it on a new sandbox.
2. The timer's call from 23 hours 45 minutes. A CPU load holds the machine, so the daemon wouldn't
   sleep it by itself. The test backdates startedAt in the state file under the machine's lease and
   runs the timer, whose POST /rollover makes the daemon roll over at once.
The controller's takeover from 23 hours 50 minutes has unit tests only, in tests/test_rollover.py.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_rollover_wake_after.py -s
It shares the deploy and the teardown sweep in conftest.py. Secrets and connect tokens are never printed.
"""

import base64
import io
import json
import os
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import APP_NAME, T3_VERSION, http, log  # noqa: E402

DB = "/home/t3/.t3/userdata/statev2.sqlite"
STATE = "/home/t3/.t3modal"
MINUTE_MS = 60_000
SOFT_AGE_MS = (23 * 60 + 1) * MINUTE_MS
CALL_AGE_MS = (23 * 60 + 46) * MINUTE_MS
FORCED_MS = (23 * 60 + 40) * MINUTE_MS


def test_a_machine_near_the_24_hour_limit_rolls_over_and_keeps_its_database(controller):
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

    def change_state(change) -> None:
        with lease.held(machine_id):
            doc = change(state_doc())
            with volume.batch_upload(force=True) as batch:
                batch.put_file(io.BytesIO(json.dumps(doc).encode()), f"machines/{machine_id}.json")

    def run_ok(sandbox_id: str, script: str) -> str:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        code = p.wait()
        out = (p.stdout.read() + p.stderr.read()).strip()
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

    def rolled_over_from(old_sandbox: str):
        def check():
            m = machine_now()
            return m if m["power"] == "running" and m["sandboxId"] not in (None, old_sandbox) else None

        return check

    def wait_for_rollover(what: str, m: dict) -> dict:
        try:
            return wait_for(what, rolled_over_from(m["sandboxId"]), 8 * 60, 5)
        except AssertionError:
            # These hold no secrets, and they show where the rollover stopped.
            now = machine_now()
            log(f"machine: power {now['power']}, lastSleep {now['lastSleep']}, lastSleepOpId {now['lastSleepOpId']}")
            if now["lastSleepOpId"]:
                op = http("GET", f"{url}/ops/{now['lastSleepOpId']}", token=admin)[1]
                log(f"sleep operation: {({k: op.get(k) for k in ('status', 'error', 'mode', 'wakeOpId', 'wakeSkipped')})}")
            if modal.Sandbox.from_id(m["sandboxId"]).poll() is None:
                log(f"daemon status: {daemon_call(m, 'GET', '/status')}")
                log(run_ok(m["sandboxId"], "tail -n 40 /var/log/t3modal/daemon.log"))
            raise

    def rows(sandbox_id: str) -> list[str]:
        return sql(sandbox_id, "SELECT k || '=' || v FROM _t3modal_it_check ORDER BY k;").splitlines()

    # A wakeAfter wake obeys the budget, which earlier IT runs may have used up this month.
    status, budget_before = http("GET", f"{url}/budget", token=admin)
    assert status == 200, budget_before
    raised_budget = budget_before["spentUsd"] >= budget_before["monthlyUsd"]
    if raised_budget:
        status, updated = http("PUT", f"{url}/budget", token=admin, body={"monthlyUsd": int(budget_before["spentUsd"]) + 100})
        assert status == 200, updated
        log(f"raised the test budget from ${budget_before['monthlyUsd']} for this test")
    try:
        status, created = http(
            "POST", f"{url}/machines", token=admin, body={"name": "rollover-it", "size": "small", "t3Version": T3_VERSION, "force": True}, timeout=180
        )
        assert status == 202, created
        machine_id, secret = created["id"], created["machineSecret"]
        assert wait_for_op(created["opId"]).get("status") == "done"
        m1 = machine_now()
        sb1 = m1["sandboxId"]
        assert m1["rolloverAt"] == state_doc()["startedAt"] + FORCED_MS
        wait_for("daemon answered on sandbox 1", lambda: daemon_call(m1, "GET", "/status")[0] == 200, 120)
        wait_for("T3 answered on sandbox 1", lambda: t3_ready(m1), 240)
        sql(sb1, "CREATE TABLE IF NOT EXISTS _t3modal_it_check (k TEXT PRIMARY KEY, v TEXT); INSERT OR REPLACE INTO _t3modal_it_check VALUES ('a', 'before-rollover');")
        assert daemon_call(m1, "POST", "/keep-awake", {"minutes": 60})[0] == 200
        run_ok(sb1, f"su - t3 -c 'cd {STATE} && (cat config.json 2>/dev/null || echo {{}}) | jq -c \". + {{idleBeforeStandbySecs: 10}}\" > config.json.tmp && mv config.json.tmp config.json'")

        # 1. The daemon rolls the machine over from 23 hours, once it is idle, and wakes it after.
        boot_id = run_ok(sb1, "cat /proc/sys/kernel/random/boot_id")
        started = int(time.time() * 1000) - SOFT_AGE_MS
        # Base64 keeps the JSON's quotes out of the shell's.
        restored = base64.b64encode(json.dumps({"sandboxId": sb1, "startedAt": started, "bootId": boot_id}).encode()).decode()
        run_ok(sb1, f"su - t3 -c 'umask 077 && echo {restored} | base64 -d > {STATE}/restored.json' && pkill -f 'daemon[.]mjs'")
        assert json.loads(run_ok(sb1, f"cat {STATE}/restored.json"))["startedAt"] == started
        t = time.monotonic()
        m2 = wait_for_rollover("the daemon's rollover from 23 hours moved the machine to a new sandbox", m1)
        soft_s = time.monotonic() - t
        sb2 = m2["sandboxId"]
        wait_for("daemon answered on sandbox 2", lambda: daemon_call(m2, "GET", "/status")[0] == 200, 120)
        got = rows(sb2)
        log(f"rollover from 23 hours took {soft_s:.1f} s, rows {got}")
        assert got == ["a=before-rollover"]
        assert m2["rolloverAt"] == state_doc()["startedAt"] + FORCED_MS
        assert m2["rolloverAt"] > time.time() * 1000 + 23 * 60 * MINUTE_MS

        # 2. The timer asks a busy daemon to roll over from 23 hours 45 minutes.
        sql(sb2, "INSERT OR REPLACE INTO _t3modal_it_check VALUES ('b', 'before-timer-rollover');")
        run_ok(sb2, "for i in 1 2; do nohup timeout 600 sh -c 'while :; do :; done' >/dev/null 2>&1 & done")
        wait_for("CPU load held the machine", lambda: daemon_call(m2, "GET", "/status")[1].get("cpuBusy"), 60)

        def backdate(doc: dict) -> dict:
            # The rollover in step 1 woke the machine through wakeAfter, which the 10-minute limit counts.
            return {**doc, "startedAt": doc["startedAt"] - CALL_AGE_MS, "wakeAfterLog": [0, 0]}

        change_state(backdate)
        t = time.monotonic()
        timer.remote()
        m3 = wait_for_rollover("the timer's rollover moved the machine to a new sandbox", m2)
        timer_s = time.monotonic() - t
        sb3 = m3["sandboxId"]
        wait_for("daemon answered on sandbox 3", lambda: daemon_call(m3, "GET", "/status")[0] == 200, 120)
        got = rows(sb3)
        log(f"timer rollover took {timer_s:.1f} s, rows {got}")
        assert got == ["a=before-rollover", "b=before-timer-rollover"]
        run_ok(sb3, "pkill -f 'while [:]; do' || true")

        status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin)
        assert status == 200, answer
    finally:
        if raised_budget:
            status, _ = http("PUT", f"{url}/budget", token=admin, body={"monthlyUsd": budget_before["monthlyUsd"]})
            log(f"put the test budget back: {status}")
