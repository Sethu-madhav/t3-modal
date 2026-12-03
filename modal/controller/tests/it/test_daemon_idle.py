"""Real-Modal test for #18, PR A: the daemon's idle tracker on a real machine.

It checks that the daemon reads T3's real database with the image's Node and node:sqlite, that
/proc/stat shows CPU load on the VM runtime, that POST /keep-awake makes the machine busy, and that
the heartbeat brings nextDueAt and keepAwakeUntil to the controller. It also runs the daemon's query
for work beside a prompt against T3's real tables. An agent's turn isn't checked here, because it
needs a real Claude token and the T3 token that #12 mints.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_daemon_idle.py -s
It shares the deploy and the teardown sweep in conftest.py. The machine secret is never printed.
"""

import base64
import json
import os
import re
import shlex
import time
from pathlib import Path
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

DB = "/home/t3/.t3/userdata/statev2.sqlite"
IDLE_TS = Path(__file__).resolve().parents[4] / "apps" / "daemon" / "src" / "idle.ts"


def test_the_daemon_tells_busy_from_idle_on_a_real_machine(controller):
    import modal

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

    status, created = http("POST", f"{url}/machines", token=admin, body={"name": "idle-it", "size": "small", "t3Version": T3_VERSION})
    assert status == 202, created
    machine_id, secret = created["id"], created["machineSecret"]

    def op_done():
        op = http("GET", f"{url}/ops/{created['opId']}", token=admin)[1]
        return op if op.get("status") != "running" else None

    op = wait_for("create operation ended", op_done, 15 * 60, 5)
    assert op.get("status") == "done", op.get("error")
    machine = http("GET", f"{url}/machines/{machine_id}", token=admin)[1]
    sb = modal.Sandbox.from_id(machine["sandboxId"])

    def run(script: str) -> str:
        p = sb.exec("sh", "-c", script)
        p.wait()
        return (p.stdout.read() + p.stderr.read()).strip()

    def show_logs() -> None:
        log("daemon.log:\n" + run("tail -n 30 /var/log/t3modal/daemon.log"))

    daemon = machine["endpoints"]["daemon"]
    base = daemon["url"]
    query = "?" + urlencode({"_modal_connect_token": daemon["token"]})

    def status_now() -> dict:
        got = http("GET", f"{base}/status{query}", token=secret, timeout=15)
        assert got[0] == 200, got
        return got[1]

    def post(path: str, body: dict | None = None) -> tuple[int, dict]:
        return http("POST", f"{base}{path}{query}", token=secret, body=body, timeout=15)

    wait_for("daemon answered", lambda: http("GET", f"{base}/status{query}", token=secret, timeout=15)[0] == 200, 120)
    t3 = machine["endpoints"]["t3"]
    t3_env = f"{t3['url']}/.well-known/t3/environment?" + urlencode({"_modal_connect_token": t3["token"]})
    wait_for("T3 answered", lambda: http("GET", t3_env, timeout=15)[0] == 200, 240)
    wait_for("T3's database exists", lambda: run(f"test -e {DB} && echo yes") == "yes", 60)

    s = status_now()
    fields = {"busy", "cpuBusy", "agentsUnknown", "workingThreads", "workingSubagents", "waitingThreads", "keepAwakeForever", "keepAwakeSecs", "idleSecs", "nextDueAt", "workDue"}
    log(f"status fields beyond the machine's: {sorted(set(s) - {'machineId', 'sandboxId', 'phase', 'startedAt'})}")
    assert fields <= set(s)
    # With no T3 token until #12, the agent check counts as T3 not having answered, never as can't tell.
    assert s["agentsUnknown"] is False
    s = wait_for("the machine was idle", lambda: (st := status_now()) and not st["busy"] and st, 180, 5)
    log(f"idle status: cpuBusy {s['cpuBusy']}, idleSecs {s['idleSecs']}, nextDueAt {s['nextDueAt']}")

    # node:sqlite on the image's Node reads T3's real database. A scheduled task due in a day shows
    # as nextDueAt. The row fills every NOT NULL column this T3 version has, so the insert works on it.
    node = run("node --version")
    columns = run(f"sqlite3 -separator '|' {DB} 'PRAGMA table_info(scheduled_tasks)'")
    log(f"Node {node}, scheduled_tasks has {len(columns.splitlines())} columns")
    assert columns, "this T3 has no scheduled_tasks table"
    due_ms = (int(time.time()) + 24 * 3600) * 1000
    due_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(due_ms / 1000))
    row = {}
    for line in columns.splitlines():
        _, name, kind, notnull, default, _ = line.split("|")
        if name == "next_run_at":
            row[name] = f"'{due_iso}'"
        elif name == "enabled":
            row[name] = "1"
        elif name == "last_run_status":
            row[name] = "'idle'"
        elif notnull == "1" and default == "":
            row[name] = "0" if kind.upper() == "INTEGER" else ("'{}'" if name.endswith("_json") else "'it-idle'")
    names, values = list(row), list(row.values())
    insert = f"INSERT INTO scheduled_tasks ({', '.join(names)}) VALUES ({', '.join(values)});"
    out = run(f"sqlite3 {DB} {shlex.quote('.timeout 5000')} {shlex.quote(insert)} && echo inserted")
    assert out.endswith("inserted"), out
    s = wait_for("the daemon saw the due task", lambda: (st := status_now())["nextDueAt"] == due_ms and st, 30)
    assert s["workDue"] is False
    unavailable = run("grep -c 'T3 state unavailable' /var/log/t3modal/daemon.log || true")
    log(f"'T3 state unavailable' lines in daemon.log: {unavailable}. The daemon read the task after them")

    # The query for work beside a prompt runs only while the shell lists a waiting run, which needs
    # #12's T3 token. So it runs here as the daemon writes it, with the image's node:sqlite, on T3's
    # real tables. A thread whose prompt T3 doesn't know comes back as working through the run row.
    idle_ts = IDLE_TS.read_text()
    beside_sql = re.search(r"const WORK_BESIDE_PROMPT = `(.*?)`;", idle_ts, re.S).group(1)
    assert "${" not in beside_sql
    self_settled = json.dumps(json.loads(re.search(r"const SELF_SETTLED = (\[.*?\]);", idle_ts).group(1)))
    waiting = json.dumps(
        [{"id": "it-thread", "activeProviderThreadId": None, "activeRunId": "it-run", "requestId": "it-request", "delegated": False}]
    )
    script = (
        'const { DatabaseSync } = require("node:sqlite");'
        f"const db = new DatabaseSync({json.dumps(DB)}, {{ readOnly: true, timeout: 1000 }});"
        f"console.log(JSON.stringify(db.prepare({json.dumps(beside_sql)}).all({json.dumps(waiting)}, {json.dumps(self_settled)})));"
    )
    encoded = base64.b64encode(script.encode()).decode()
    rows = run(f"echo {encoded} | base64 -d > /tmp/work-beside-prompt.js && node /tmp/work-beside-prompt.js 2>/dev/null")
    log(f"work beside a prompt on T3's real tables: {rows}")
    assert json.loads(rows) == [{"threadId": "it-thread", "kind": "run", "childThreadId": None}]

    # A keep-awake makes the machine busy, and the heartbeat brings it and nextDueAt to the controller.
    t_keep = time.time()
    status, kept = post("/keep-awake", {"minutes": 5})
    assert status == 200, kept
    log(f"keep-awake 5 min: busy {kept['busy']}, keepAwakeSecs {kept['keepAwakeSecs']}")
    assert kept["busy"] is True and 295 <= kept["keepAwakeSecs"] <= 300

    def heartbeat_carried():
        m = http("GET", f"{url}/machines/{machine_id}", token=admin)[1]
        return m if m["nextDueAt"] == due_ms and m["keepAwakeUntil"] >= t_keep * 1000 + 5 * 60_000 - 5_000 else None

    m = wait_for("the controller had nextDueAt and keepAwakeUntil from a heartbeat", heartbeat_carried, 75, 3)
    log(f"controller keepAwakeUntil is {(m['keepAwakeUntil'] / 1000 - t_keep) / 60:.2f} min after the request")
    assert m["keepAwakeUntil"] <= time.time() * 1000 + 5 * 60_000

    status, ended = post("/keep-awake", {"minutes": 0})
    assert status == 200 and ended["keepAwakeSecs"] == 0
    assert post("/keep-awake", {"minutes": 1441})[0] == 400
    status, active = post("/activity")
    assert status == 200 and active["idleSecs"] == 0

    # /proc/stat on the VM runtime shows CPU load: 2 busy loops make the machine busy, and it calms after.
    run("for i in 1 2; do nohup timeout 120 sh -c 'while :; do :; done' >/dev/null 2>&1 & done")
    wait_for("CPU load made the machine busy", lambda: (st := status_now())["cpuBusy"] and st["busy"], 60)
    # The pattern's [:] matches the loops' ":" but not pkill's own command line.
    run("pkill -f 'while [:]; do' || true")
    wait_for("the machine was idle again after the load ended", lambda: not (st := status_now())["cpuBusy"] and not st["busy"], 90)

    log(f"test took {time.monotonic() - t_start:.0f} s")
