"""Real-Modal test for #12: provisioning a real machine through the daemon's POST /provision and POST /restart-t3.

It checks that provisioning mints the proxy's upstream token, which T3 accepts, and returns the
environment id T3 serves. It checks that the daemon's read-only token lands in config.json with mode
0600, owned by t3, and that the idle tracker uses it. It checks that a second run changes nothing,
that no token reaches a log or a file under ~/.t3modal, that a new daemon bundle replaces the
running daemon without restarting T3, that /restart-t3 replaces T3 without ending the sandbox, and
that /provision upgrades T3 to a new version while keeping the environment id.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_provision_machine.py -s
It shares the deploy and the teardown sweep in conftest.py. No token or connect URL is printed.
"""

import json
import os
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

STATE = "/home/t3/.t3modal"


def test_provisioning_sets_up_a_real_machine(controller):
    import modal

    from app import REVISION

    url, admin = controller["url"], controller["admin"]
    t_start = time.monotonic()

    def wait_for(what: str, check, limit_s: float, every_s: float = 2):
        """Polls check until it returns something truthy, and logs how long that took."""
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            if got := check():
                log(f"{what} after {time.monotonic() - t:.1f} s")
                return got
            time.sleep(every_s)
        show_logs()
        raise AssertionError(f"{what}: not within {limit_s} s")

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "provision-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]

    def op_done():
        op = http("GET", f"{url}/ops/{created['opId']}", token=admin)[1]
        return op if op.get("status") != "running" else None

    op = wait_for("create operation ended", op_done, 15 * 60, 5)
    assert op.get("status") == "done", op.get("error")
    machine = http("GET", f"{url}/machines/{machine_id}", token=admin)[1]
    sb = modal.Sandbox.from_id(machine["sandboxId"])

    def run(script: str, stdin: bytes | None = None) -> tuple[int, str]:
        p = sb.exec("sh", "-c", script)
        if stdin is not None:
            p.stdin.write(stdin)
            p.stdin.write_eof()
            p.stdin.drain()
        code = p.wait()
        return code, (p.stdout.read() + p.stderr.read()).strip()

    def show_logs() -> None:
        # Logs hold no token: the test checks that below.
        log("daemon.log:\n" + run("tail -n 30 /var/log/t3modal/daemon.log")[1])

    daemon, t3 = machine["endpoints"]["daemon"], machine["endpoints"]["t3"]
    query = "?" + urlencode({"_modal_connect_token": daemon["token"]})
    t3_query = "?" + urlencode({"_modal_connect_token": t3["token"]})

    def status_now() -> dict:
        got = http("GET", f"{daemon['url']}/status{query}", token=secret, timeout=15)
        assert got[0] == 200, got[0]
        return got[1]

    def provision(body: dict) -> tuple[int, dict]:
        t = time.monotonic()
        got = http("POST", f"{daemon['url']}/provision{query}", token=secret, body=body, timeout=300)
        log(f"POST /provision {sorted(body)} answered {got[0]} in {time.monotonic() - t:.1f} s")
        return got

    def pid(name: str) -> str:
        return run(f"cat {STATE}/{name}.pid")[1]

    wait_for("daemon answered", lambda: http("GET", f"{daemon['url']}/status{query}", token=secret, timeout=15)[0] == 200, 120)
    env_url = f"{t3['url']}/.well-known/t3/environment{t3_query}"
    environment = wait_for("T3 answered", lambda: (got := http("GET", env_url, timeout=15))[0] == 200 and got[1], 240)
    assert status_now()["provisioned"] is None

    # The first run, with the proxy's token.
    status, first = provision({"t3Version": T3_VERSION, "name": "provision-it", "mintUpstream": True})
    assert status == 200, first.get("error") if isinstance(first, dict) else status
    assert sorted(first) == ["environmentId", "upstreamToken"]
    upstream = first["upstreamToken"]
    log(f"environment id from /provision matches T3's: {first['environmentId'] == environment.get('environmentId')}")
    assert first["environmentId"] == environment["environmentId"]
    session = http("GET", f"{t3['url']}/api/auth/session{t3_query}", token=upstream, timeout=15)
    assert session[0] == 200, session[0]
    log(f"T3 with the upstream token: authenticated {session[1].get('authenticated')}")
    assert session[1]["authenticated"] is True

    provisioned = status_now()["provisioned"]
    log(f"provisioned: {provisioned}")
    assert provisioned == {"t3Version": T3_VERSION, "revision": REVISION}
    assert run(f"stat -c '%a %U' {STATE}/config.json")[1] == "600 t3"
    settings = json.loads(run("cat /home/t3/.t3/userdata/settings.json")[1])
    assert settings["linkedEnvironmentsEnabled"] is True

    # The idle tracker uses the read-only token: only a tracker that had a good answer from T3
    # reports can't tell once T3 stops answering.
    wait_for("the daemon's T3 check worked", lambda: not status_now()["agentsUnknown"], 30)
    time.sleep(12)  # 2 more checks, both with the token
    code, out = run(f"touch {STATE}/t3.hold && kill $(cat {STATE}/t3.pid)")
    assert code == 0, out
    s = wait_for("the daemon reported can't tell after T3 stopped", lambda: (st := status_now())["agentsUnknown"] and st, 30)
    assert s["busy"] is True
    run(f"rm -f {STATE}/t3.hold")
    wait_for("T3 answered again", lambda: http("GET", env_url, timeout=15)[0] == 200, 120)
    wait_for("the daemon's T3 check worked again", lambda: not status_now()["agentsUnknown"], 30)

    # A second run changes nothing.
    sessions = lambda: len(json.loads(run("su - t3 -c '/home/t3/.local/bin/t3 auth session list --json' 2>/dev/null")[1] or "[]"))  # noqa: E731
    before = (run(f"sha256sum {STATE}/config.json /home/t3/.t3/userdata/settings.json {STATE}/daemon.mjs")[1], sessions())
    status, second = provision({"t3Version": T3_VERSION})
    assert status == 200 and sorted(second) == ["environmentId"]
    after = (run(f"sha256sum {STATE}/config.json /home/t3/.t3/userdata/settings.json {STATE}/daemon.mjs")[1], sessions())
    log(f"second run: files unchanged {after[0] == before[0]}, T3 sessions {before[1]} then {after[1]}")
    assert after == before

    # No token in a log or a file under ~/.t3modal. The token reaches grep on stdin, never in argv.
    # grep exits 1 when nothing matches and 2 on an error.
    code, found = run(f"grep -rlF -f - /var/log/t3modal {STATE}", stdin=upstream.encode() + b"\n")
    log(f"files holding the upstream token: {found or 'none'}")
    assert code == 1, found

    # A new daemon bundle replaces the daemon without restarting T3.
    t3_pid, daemon_pid = pid("t3"), pid("daemon")
    assert run("echo '// a newer bundle' >>/opt/t3modal/daemon.mjs")[0] == 0
    status, upgraded = provision({"t3Version": T3_VERSION})
    assert status == 200, upgraded
    wait_for("a new daemon process", lambda: pid("daemon") not in ("", daemon_pid), 60)
    wait_for("the new daemon answered", lambda: http("GET", f"{daemon['url']}/status{query}", token=secret, timeout=15)[0] == 200, 60)
    assert run(f"tail -c 20 {STATE}/daemon.mjs")[1].endswith("// a newer bundle")
    log(f"T3 kept its process across the daemon upgrade: {pid('t3') == t3_pid}")
    assert pid("t3") == t3_pid
    status, again = provision({"t3Version": T3_VERSION})
    assert status == 200, again
    assert status_now()["provisioned"] == {"t3Version": T3_VERSION, "revision": REVISION}

    # POST /restart-t3 changes T3's PID, the sandbox keeps running, and T3 answers again.
    t3_pid = pid("t3")
    t = time.monotonic()
    status, restarted = http("POST", f"{daemon['url']}/restart-t3{query}", token=secret, timeout=60)
    log(f"POST /restart-t3 answered {status} in {time.monotonic() - t:.1f} s")
    assert status == 200, restarted
    assert isinstance(restarted.get("pid"), int) and str(restarted["pid"]) != t3_pid
    assert sb.poll() is None
    assert pid("t3") == str(restarted["pid"])
    env_after_restart = wait_for("T3 answered after /restart-t3", lambda: (got := http("GET", env_url, timeout=15))[0] == 200 and got[1], 120)
    assert env_after_restart["environmentId"] == environment["environmentId"]

    # POST /provision with a new T3 version installs it, restarts T3, and keeps the environment id.
    upgrade_version = "0.1.11"
    assert upgrade_version != T3_VERSION
    t3_pid = pid("t3")
    status, upgraded_t3 = provision({"t3Version": upgrade_version})
    assert status == 200, upgraded_t3
    assert upgraded_t3 == {"environmentId": environment["environmentId"]}
    reported_version = run("su - t3 -c '/home/t3/.local/bin/t3 --version'")[1]
    log(f"t3 --version after upgrade: {reported_version}")
    assert upgrade_version in reported_version
    upgraded_pid = pid("t3")
    log(f"T3 PID changed across upgrade: {upgraded_pid != t3_pid}")
    assert upgraded_pid not in ("", t3_pid)
    assert status_now()["provisioned"] == {"t3Version": upgrade_version, "revision": REVISION}
    env_after_upgrade = wait_for("T3 answered after upgrade", lambda: (got := http("GET", env_url, timeout=15))[0] == 200 and got[1], 120)
    assert env_after_upgrade["environmentId"] == environment["environmentId"]
    # A second run on the upgraded version leaves T3's PID unchanged.
    status, repeat = provision({"t3Version": upgrade_version})
    assert status == 200, repeat
    assert pid("t3") == upgraded_pid

    log(f"test took {time.monotonic() - t_start:.0f} s")
