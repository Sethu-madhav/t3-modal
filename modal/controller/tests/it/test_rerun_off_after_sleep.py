"""Real-Modal test for #23's setting: turning rerunCommands off while a machine sleeps reaches its
next fresh boot as T3MODAL_RERUN_COMMANDS=0, so the recorded terminal commands don't run again
(implementation.md §4.4, §6.3).

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_rerun_off_after_sleep.py -s
It shares the deploy and the teardown sweep in conftest.py. No secret or token is printed.
"""

import os
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402
from test_rerun_terminal_commands import DAEMON_LOG, HELPER, HELPER_SOURCE, NPM_DIR, NPM_PORT, PACKAGE_JSON, PORT, RECORD  # noqa: E402


# The daemon's own value, read from the node process running daemon.mjs. Only that one line is printed.
DAEMON_ENV = "tr '\\0' '\\n' < /proc/$(pgrep -f 'node .*daemon[.]mjs' | head -1)/environ | grep '^T3MODAL_RERUN_COMMANDS='"


def test_turning_reruns_off_while_asleep_keeps_the_next_fresh_boot_from_rerunning(controller):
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

    def wait_for_op(op_id: str) -> dict:
        def done():
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            return op if op.get("status") != "running" else None

        return wait_for(f"operation {op_id} ended", done, 15 * 60, 3)

    def machine_now() -> dict:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)[1]

    def run_in(sandbox_id: str, script: str) -> tuple[int, str]:
        p = modal.Sandbox.from_id(sandbox_id).exec("sh", "-c", script)
        code = p.wait()
        return code, (p.stdout.read() + p.stderr.read()).strip()

    def run_ok(sandbox_id: str, script: str) -> str:
        code, out = run_in(sandbox_id, script)
        assert code == 0, f"command failed ({code}): {out[-500:]}"
        return out

    def daemon_call(m: dict, method: str, path: str, body: dict | None = None):
        d = m["endpoints"]["daemon"]
        q = "?" + urlencode({"_modal_connect_token": d["token"]})
        return http(method, f"{d['url']}{path}{q}", token=secret, body=body, timeout=15)

    def t3_ready(m: dict) -> bool:
        t3 = m["endpoints"]["t3"]
        q = "?" + urlencode({"_modal_connect_token": t3["token"]})
        return http("GET", f"{t3['url']}/.well-known/t3/environment{q}", timeout=15)[0] == 200

    def answers(sandbox_id: str, port: int) -> bool:
        return run_in(sandbox_id, f"curl -fsS -o /dev/null http://127.0.0.1:{port}/")[0] == 0

    def daemon_lines(sandbox_id: str) -> list[str]:
        out = run_ok(sandbox_id, f"grep -E 'reran a command|terminal command|rerunCommands' {DAEMON_LOG} || true")
        return [line for line in out.splitlines() if line]

    def ready(m: dict, label: str) -> None:
        wait_for(f"daemon answered on {label}", lambda: daemon_call(m, "GET", "/status")[0] == 200, 120)
        wait_for(f"T3 answered on {label}", lambda: t3_ready(m), 240)

    machine_id = None
    try:
        status, created = http(
            "POST", f"{url}/machines", token=admin, body={"name": "rerun-off-it", "size": "small", "t3Version": T3_VERSION, "force": True}, timeout=180
        )
        assert status == 202, created
        machine_id, secret = created["id"], created["machineSecret"]
        assert wait_for_op(created["opId"]).get("status") == "done"
        m1 = machine_now()
        assert m1["rerunCommands"] is True
        sb1 = m1["sandboxId"]
        ready(m1, "sandbox 1")
        assert run_ok(sb1, DAEMON_ENV) == "T3MODAL_RERUN_COMMANDS=1"
        log(f"machine created in {time.monotonic() - t_start:.1f} s")

        # 1. Two dev servers run for 60 s, so the sleep records them.
        run_ok(sb1, f"cat >{HELPER} <<'JS'\n{HELPER_SOURCE}\nJS\nchown t3:t3 {HELPER}")
        run_ok(sb1, f"mkdir -p {NPM_DIR} && cat >{NPM_DIR}/package.json <<'JSON'\n{PACKAGE_JSON}\nJSON\nchown -R t3:t3 {NPM_DIR}")
        out = run_ok(sb1, f"su - t3 -c 'node {HELPER} open'")
        assert out.splitlines()[-1] == "wrote Success", out
        wait_for("both dev servers answered on sandbox 1", lambda: answers(sb1, PORT) and answers(sb1, NPM_PORT), 60, 1)
        time.sleep(65)

        # 2. A disk sleep, then the setting goes off while the machine sleeps.
        wait_for("machine idle", lambda: not daemon_call(m1, "GET", "/status")[1]["busy"], 180, 3)
        t = time.monotonic()
        status, drained = daemon_call(m1, "POST", "/drain", {"mode": "disk"})
        assert status == 200, drained
        wait_for("disk sleep finished", lambda: machine_now()["power"] == "stopped", 10 * 60, 3)
        slept = time.monotonic() - t
        status, changed = http("PUT", f"{url}/machines/{machine_id}/settings", token=admin, body={"rerunCommands": False}, timeout=60)
        assert status == 200 and changed["rerunCommands"] is False, changed
        log(f"disk sleep {slept:.1f} s, then rerunCommands set off while {changed['power']}")

        # 3. The fresh boot gets 0 and reruns nothing.
        t = time.monotonic()
        status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
        assert status == 202, answer
        assert wait_for_op(answer["opId"]).get("status") == "done"
        m2 = machine_now()
        sb2 = m2["sandboxId"]
        ready(m2, "sandbox 2")
        woke = time.monotonic() - t
        env = run_ok(sb2, DAEMON_ENV)
        wait_for("the daemon logged the skipped rerun", lambda: any("rerunCommands is off" in line for line in daemon_lines(sb2)), 60)
        time.sleep(20)
        lines = daemon_lines(sb2)
        up = (answers(sb2, PORT), answers(sb2, NPM_PORT))
        record_left = run_in(sb2, f"test -e {RECORD}")[0] == 0
        log(f"fresh boot {woke:.1f} s: daemon env {env}, servers answer {up}, record left {record_left}")
        log("daemon lines: " + " | ".join(lines))
        assert env == "T3MODAL_RERUN_COMMANDS=0"
        assert up == (False, False)
        assert not record_left
        assert any("rerunCommands is off, so 2 recorded terminal commands don't run again" in line for line in lines)
        assert not any("reran a command" in line for line in lines)

        status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
        assert status == 200, answer
        machine_id = None
        log(f"total {time.monotonic() - t_start:.1f} s")
    finally:
        if machine_id is not None:
            http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
