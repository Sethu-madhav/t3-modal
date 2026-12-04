"""Real-Modal test for #20: automatic memory sleep from the daemon, dev server survival across
memory restore, fresh boot database backup restore with PRAGMA integrity_check, read-speed
measurements for open question 2, and Docker image survival for open question 21
(implementation.md §4.4, §7.2, §18).

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_auto_memory_sleep.py -s
It shares the deploy and the teardown sweep in conftest.py. Secrets and connect tokens are never printed.
"""

import io
import json
import os
import secrets
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

CONFIG = "/home/t3/.t3modal/config.json"
MARKER = "/home/t3/.t3modal/db-backup.marker"
BACKUP = "/home/t3/.t3modal/statev2.backup.sqlite"
DB = "/home/t3/.t3/userdata/statev2.sqlite"
BENCH_FILE = "/home/t3/read-bench.bin"
BENCH_MIB = 256
DAY_MS = 24 * 3600_000


def test_auto_memory_sleep_db_restore_read_speed_and_docker(controller):
    import modal

    from t3modal_controller.lease import Lease

    url, admin = controller["url"], controller["admin"]
    volume = modal.Volume.from_name("t3modal-state-it")
    lease = Lease(modal.Dict.from_name("t3modal-leases-it"), clock_ms=lambda: int(time.time() * 1000), sleep=time.sleep)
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

    def state_doc(machine_id: str) -> dict:
        return json.loads(b"".join(volume.read_file(f"machines/{machine_id}.json")))

    def change_state(machine_id: str, **fields) -> None:
        with lease.held(machine_id):
            doc = {**state_doc(machine_id), **fields}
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

    def daemon_call(m: dict, secret: str, method: str, path: str, body: dict | None = None):
        d = m["endpoints"]["daemon"]
        q = "?" + urlencode({"_modal_connect_token": d["token"]})
        return http(method, f"{d['url']}{path}{q}", token=secret, body=body, timeout=15)

    def t3_ready(m: dict) -> bool:
        t3 = m["endpoints"]["t3"]
        q = "?" + urlencode({"_modal_connect_token": t3["token"]})
        return http("GET", f"{t3['url']}/.well-known/t3/environment{q}", timeout=15)[0] == 200

    def measure_read(sandbox_id: str, label: str, expected_sha: str, *, drop_caches: bool = False) -> float:
        script = (
            ("sync && echo 3 >/proc/sys/vm/drop_caches && " if drop_caches else "")
            + "python3 -c '"
            + "import hashlib, time\n"
            + f"t0 = time.monotonic()\n"
            + f"h = hashlib.sha256()\n"
            + f"n = 0\n"
            + f"with open(\"{BENCH_FILE}\", \"rb\") as f:\n"
            + "    while chunk := f.read(1024 * 1024):\n"
            + "        h.update(chunk)\n"
            + "        n += len(chunk)\n"
            + "dt = time.monotonic() - t0\n"
            + "print(f\"{n} {dt:.4f} {h.hexdigest()}\")\n"
            + "'"
        )
        out = run_ok(sandbox_id, script)
        size_s, dt_s, digest = out.splitlines()[-1].split()
        size = int(size_s)
        dt = float(dt_s)
        assert size == BENCH_MIB * 1024 * 1024, size
        assert digest == expected_sha, "benchmark file digest mismatch"
        mb_s = (size / (1024 * 1024)) / dt if dt > 0 else 0.0
        log(f"read speed {label}: {mb_s:.1f} MiB/s ({BENCH_MIB} MiB in {dt:.2f} s)")
        return mb_s

    def check_docker_image(sandbox_id: str, docker_token: str, label: str) -> bool:
        ready = False
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            code, _ = run_in(sandbox_id, "docker info >/dev/null 2>&1")
            if code == 0:
                ready = True
                break
            time.sleep(2)
        assert ready, f"dockerd did not answer on {label}"
        code, inspect_out = run_in(sandbox_id, "docker image inspect t3modal-it:v1 --format '{{.Id}}'")
        if code != 0:
            log(f"docker check {label}: image missing ({inspect_out})")
            return False
        code2, tar_out = run_in(
            sandbox_id,
            "docker save t3modal-it:v1 | python3 -c '"
            "import io, sys, tarfile\n"
            "outer = tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read()))\n"
            "found = []\n"
            "for m in outer.getmembers():\n"
            "    if m.name.endswith(\".tar\") or \"blobs/sha256/\" in m.name:\n"
            "        raw = outer.extractfile(m)\n"
            "        if not raw:\n"
            "            continue\n"
            "        try:\n"
            "            inner = tarfile.open(fileobj=io.BytesIO(raw.read()))\n"
            "            for im in inner.getmembers():\n"
            "                if im.name.endswith(\"docker-marker.txt\"):\n"
            "                    found.append(inner.extractfile(im).read().decode().strip())\n"
            "        except tarfile.TarError:\n"
            "            pass\n"
            "print(\"|\".join(found))\n"
            "'",
        )
        survived = code2 == 0 and docker_token in tar_out
        log(f"docker check {label}: inspect_ok=True marker_match={survived}")
        return survived

    machine_id = None
    try:
        status, created = http(
            "POST",
            f"{url}/machines",
            token=admin,
            body={"name": "auto-memory-sleep-it", "size": "small", "t3Version": T3_VERSION, "force": True},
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

        # Verify node:sqlite backup() exists in the base image's pinned Node 22 runtime.
        node_check = run_ok(sb1, 'node -e \'import("node:sqlite").then(m => console.log(process.version, typeof m.backup))\'')
        log(f"sandbox Node sqlite backup check: {node_check}")
        assert "function" in node_check

        # Start a detached dev server on 127.0.0.1:18080 and record PIDs and boot_id.
        dev_token = secrets.token_hex(8)
        dev_script = (
            "cat >/home/t3/dev_server.py <<'PY'\n"
            "import http.server, os\n"
            f"TOKEN = '{dev_token}'\n"
            "class H(http.server.BaseHTTPRequestHandler):\n"
            "    def do_GET(self):\n"
            "        body = f'pid={os.getpid()} token={TOKEN}\\n'.encode()\n"
            "        self.send_response(200)\n"
            "        self.end_headers()\n"
            "        self.wfile.write(body)\n"
            "    def log_message(self, *args):\n"
            "        pass\n"
            "http.server.HTTPServer(('127.0.0.1', 18080), H).serve_forever()\n"
            "PY\n"
            "chown t3:t3 /home/t3/dev_server.py\n"
            "setsid su - t3 -c 'python3 /home/t3/dev_server.py' </dev/null >/dev/null 2>&1 & echo $!\n"
        )
        run_ok(sb1, dev_script)
        def dev_answered() -> str | None:
            code, out = run_in(sb1, "curl -fsS http://127.0.0.1:18080")
            return out if code == 0 else None

        dev_reply_1 = wait_for("dev server answered on sandbox 1", dev_answered, 20, 1)
        assert f"token={dev_token}" in dev_reply_1
        boot_id_1 = run_ok(sb1, "cat /proc/sys/kernel/random/boot_id")
        t3_pid_1 = run_ok(sb1, "cat /home/t3/.t3modal/t3.pid")
        log(f"sandbox 1 ready: dev={dev_reply_1!r} t3_pid={t3_pid_1}")

        # Write a 256 MiB random benchmark file, record its sha256, and drop caches before sleep.
        bench_sha = run_ok(
            sb1,
            f"dd if=/dev/urandom of={BENCH_FILE} bs=1M count={BENCH_MIB} status=none"
            f" && chown t3:t3 {BENCH_FILE}"
            f" && sha256sum {BENCH_FILE} | awk '{{print $1}}'"
            " && sync && echo 3 >/proc/sys/vm/drop_caches",
        ).splitlines()[0]
        log(f"wrote {BENCH_MIB} MiB benchmark file on sandbox 1")

        # Wait for dockerd and create a local Docker image with a known marker file (Q21).
        docker_token = secrets.token_hex(8)
        wait_for("dockerd answered on sandbox 1", lambda: run_in(sb1, "docker info >/dev/null 2>&1")[0] == 0, 45, 2)
        run_ok(
            sb1,
            f"rm -rf /tmp/dk && mkdir -p /tmp/dk && printf '%s\\n' '{docker_token}' >/tmp/dk/docker-marker.txt"
            " && tar -cf - -C /tmp/dk . | docker import - t3modal-it:v1 >/dev/null"
            " && rm -rf /tmp/dk",
        )
        assert check_docker_image(sb1, docker_token, "sandbox 1 before sleep")

        # Insert a check row into T3's live WAL database while T3 keeps running.
        run_ok(
            sb1,
            f"su - t3 -c \"sqlite3 {DB} \\\"CREATE TABLE IF NOT EXISTS _t3modal_it_check (k TEXT PRIMARY KEY, v TEXT);"
            " INSERT OR REPLACE INTO _t3modal_it_check VALUES ('phase', 'before-memory-sleep');\\\"\"",
        )

        # Write short idle timers with memorySleep omitted so automatic memory sleep runs.
        short_cfg = json.dumps({"idleBeforeStandbySecs": 5, "standbySecs": 5, "drainTimeoutSecs": 2})
        run_ok(
            sb1,
            f"mkdir -p /home/t3/.t3modal && printf '%s\\n' '{short_cfg}' >{CONFIG}"
            f" && chown t3:t3 {CONFIG} && chmod 600 {CONFIG}",
        )
        log("wrote short timers without memorySleep override, waiting for automatic memory sleep")

        def is_stopped():
            cur = machine_now(machine_id)
            return cur if cur["power"] == "stopped" else None

        slept_1 = wait_for("idle machine took automatic memory sleep", is_stopped, 6 * 60, 3)
        doc_1 = state_doc(machine_id)
        assert slept_1["sandboxId"] is None
        assert doc_1["memorySnapshotId"] is not None, "expected automatic sleep to take a memory snapshot"
        assert len(doc_1["images"]) == 1 and doc_1["images"][0]["kind"] == "sleep"
        assert slept_1["lastSleep"] == {"sequence": 1, "acked": False}
        wait_for("sandbox 1 exited after memory sleep", lambda: modal.Sandbox.from_id(sb1).poll() is not None, 60, 2)

        # 1. Wake via memory restore into sandbox 2.
        t_wake_mem = time.monotonic()
        status, wake_ans = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
        assert status == 202, wake_ans
        wake_op = wait_for_op(wake_ans["opId"])
        assert wake_op.get("status") == "done", wake_op.get("error")
        log(f"memory restore wake completed in {time.monotonic() - t_wake_mem:.1f} s")

        m2 = machine_now(machine_id)
        sb2 = m2["sandboxId"]
        assert m2["power"] == "running" and sb2 != sb1
        wait_for("daemon answered on sandbox 2", lambda: daemon_call(m2, secret, "GET", "/status")[0] == 200, 120)
        # Hold awake immediately because config.json still has short timers.
        assert daemon_call(m2, secret, "POST", "/keep-awake", {"minutes": 10})[0] == 200

        st2 = daemon_call(m2, secret, "GET", "/status")[1]
        assert st2["phase"] == "active"
        assert st2["sandboxId"] == sb2
        assert run_ok(sb2, "cat /proc/sys/kernel/random/boot_id") == boot_id_1
        assert run_ok(sb2, "cat /home/t3/.t3modal/t3.pid") == t3_pid_1
        dev_reply_2 = run_ok(sb2, "curl -fsS http://127.0.0.1:18080")
        assert dev_reply_2 == dev_reply_1, f"dev server changed across restore: {dev_reply_1!r} -> {dev_reply_2!r}"
        assert t3_ready(m2)
        assert run_in(sb2, f"test -e {MARKER} || test -e {BACKUP}")[0] != 0, "backup marker or copy lingered after memory restore"
        log(f"memory restore verified: dev server still answered {dev_reply_2!r} with same boot_id and T3 PID {t3_pid_1}")

        # Open question 2: read speed after memory restore.
        mem_read_1 = measure_read(sb2, "after memory restore (1st read)", bench_sha)
        mem_read_2 = measure_read(sb2, "after memory restore (2nd read)", bench_sha)
        mem_read_dropped = measure_read(sb2, "after memory restore (after drop_caches)", bench_sha, drop_caches=True)

        # Open question 21: Docker image survival after memory sleep.
        docker_after_memory = check_docker_image(sb2, docker_token, "after memory sleep")
        assert docker_after_memory, "Docker image t3modal-it:v1 did not survive the memory sleep"

        # 2. Force a fresh boot from a memory-sleep image carrying the database backup marker.
        # Update the database while T3 stays running, age memoryChainStartedAt past 6 days so the
        # controller snapshots the disk (with the daemon's online backup + marker) and finishes as
        # a disk sleep, then wake into a fresh boot on sandbox 3.
        run_ok(
            sb2,
            f"su - t3 -c \"sqlite3 {DB} \\\"INSERT OR REPLACE INTO _t3modal_it_check VALUES ('phase', 'from-backup-v2');\\\"\"",
        )
        long_cfg = json.dumps({"idleBeforeStandbySecs": 300, "standbySecs": 3600, "drainTimeoutSecs": 2})
        run_ok(sb2, f"printf '%s\\n' '{long_cfg}' >{CONFIG} && chown t3:t3 {CONFIG} && chmod 600 {CONFIG}")
        assert daemon_call(m2, secret, "POST", "/keep-awake", {"minutes": 0})[0] == 200
        wait_for("machine idle on sandbox 2", lambda: not daemon_call(m2, secret, "GET", "/status")[1]["busy"], 120, 3)

        change_state(machine_id, memoryChainStartedAt=int(time.time() * 1000) - 6 * DAY_MS - 60_000)
        status, drained = daemon_call(m2, secret, "POST", "/drain", {"mode": "memory"})
        assert status == 200, drained
        assert drained["drain"]["mode"] == "memory"

        slept_2 = wait_for("memory drain with expired chain finished as disk sleep", is_stopped, 6 * 60, 3)
        doc_2 = state_doc(machine_id)
        assert doc_2["memorySnapshotId"] is None
        assert slept_2["lastSleep"] == {"sequence": 2, "acked": False}
        wait_for("sandbox 2 exited after disk sleep", lambda: modal.Sandbox.from_id(sb2).poll() is not None, 60, 2)

        # Wake into sandbox 3 (fresh boot from image carrying db-backup.marker).
        t_wake_fresh = time.monotonic()
        status, wake_ans_3 = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
        assert status == 202, wake_ans_3
        wake_op_3 = wait_for_op(wake_ans_3["opId"])
        assert wake_op_3.get("status") == "done", wake_op_3.get("error")
        log(f"fresh boot wake completed in {time.monotonic() - t_wake_fresh:.1f} s")

        m3 = machine_now(machine_id)
        sb3 = m3["sandboxId"]
        assert m3["power"] == "running" and sb3 not in (sb1, sb2)
        wait_for("daemon answered on sandbox 3", lambda: daemon_call(m3, secret, "GET", "/status")[0] == 200, 120)
        assert daemon_call(m3, secret, "POST", "/keep-awake", {"minutes": 10})[0] == 200
        wait_for("T3 answered on sandbox 3", lambda: t3_ready(m3), 240)

        boot_id_3 = run_ok(sb3, "cat /proc/sys/kernel/random/boot_id")
        assert boot_id_3 != boot_id_1, "expected fresh boot with a new boot_id"
        sup_log = run_ok(sb3, "cat /var/log/t3modal/supervisor.log")
        assert "restored database from statev2.backup.sqlite" in sup_log, sup_log
        assert run_in(sb3, f"test -e {MARKER} || test -e {BACKUP}")[0] != 0, "marker or backup copy remained after fresh boot"
        integrity = run_ok(sb3, f"su - t3 -c \"sqlite3 {DB} 'PRAGMA integrity_check;'\"")
        assert integrity == "ok", integrity
        phase_val = run_ok(sb3, f"su - t3 -c \"sqlite3 {DB} \\\"SELECT v FROM _t3modal_it_check WHERE k='phase';\\\"\"")
        assert phase_val == "from-backup-v2", phase_val
        log("fresh boot restored database from backup and PRAGMA integrity_check returned ok")

        # Open question 2: read speed on 1st and 2nd reads after fresh boot (plus post drop_caches).
        fresh_read_1 = measure_read(sb3, "after fresh boot (1st read)", bench_sha)
        fresh_read_2 = measure_read(sb3, "after fresh boot (2nd read)", bench_sha)
        fresh_read_dropped = measure_read(sb3, "after fresh boot (after drop_caches)", bench_sha, drop_caches=True)

        # Open question 21: Docker image survival after disk sleep.
        docker_after_disk = check_docker_image(sb3, docker_token, "after disk sleep")
        assert docker_after_disk, "Docker image t3modal-it:v1 did not survive the disk sleep"

        log(
            f"SUMMARY mem_read=({mem_read_1:.1f}, {mem_read_2:.1f}, drop={mem_read_dropped:.1f}) MiB/s "
            f"fresh_read=({fresh_read_1:.1f}, {fresh_read_2:.1f}, drop={fresh_read_dropped:.1f}) MiB/s "
            f"docker_memory={docker_after_memory} docker_disk={docker_after_disk} "
            f"total={time.monotonic() - t_start:.0f} s"
        )
    finally:
        if machine_id is not None:
            status, _ = http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
            log(f"deleted machine: {status}")
