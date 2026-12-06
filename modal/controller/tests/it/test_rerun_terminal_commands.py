"""Real-Modal test for #23: commands running in T3 terminals keep running through a memory sleep
without a rerun, and run again in the same T3 terminals after a disk sleep and a fresh boot
(implementation.md §4.4, mechanism 3). One is a plain python3 command. The other is `npm run dev`,
whose title npm writes over its argv.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_rerun_terminal_commands.py -s
It shares the deploy and the teardown sweep in conftest.py. The machine secret, connect tokens and T3
tokens are never printed. The T3 token the helper script mints is revoked before it exits.
"""

import json
import os
import time
from urllib.parse import urlencode

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

PORT, NPM_PORT = 18765, 18766
THREAD, TERMINAL, NPM_TERMINAL = "rerun-it-thread", "rerun-it-term", "rerun-it-npm"
NPM_DIR = "/home/t3/npm-it"
DAEMON_LOG = "/var/log/t3modal/daemon.log"
RECORD = "/home/t3/.t3modal/terminals.json"
HELPER = "/home/t3/rerun-it.mjs"

# Run as t3: `open` opens the two terminals and types each one's command, and `list` prints them as
# T3 lists them. Each run mints a T3 token, uses it over T3's WebSocket, and revokes it.
HELPER_SOURCE = r"""
import { execFileSync } from "node:child_process";
const t3 = "/home/t3/.local/bin/t3";
const mode = process.argv[2];
const scopes = ["--scope", "terminal:read", "--scope", "terminal:operate"];
const session = JSON.parse(execFileSync(t3, ["auth", "session", "issue", ...scopes, "--ttl", "10m", "--label", "rerun-it", "--json"]).toString());
const done = (code, text) => {
  execFileSync(t3, ["auth", "session", "revoke", session.sessionId]);
  if (text) console.log(text);
  process.exit(code);
};
const ticket = await (await fetch("http://127.0.0.1:3773/api/auth/websocket-ticket", { method: "POST", headers: { authorization: "Bearer " + session.token } })).json();
const ws = new WebSocket(`ws://127.0.0.1:3773/ws?orchestrationProtocol=2&wsTicket=${ticket.ticket}`);
const send = (m) => ws.send(JSON.stringify(m));
const terminals = [
  { terminalId: "TERMINAL", cwd: "/home/t3", data: "python3 -m http.server PORT --bind 127.0.0.1\r" },
  { terminalId: "NPM_TERMINAL", cwd: "NPM_DIR", data: "npm run dev\r" },
];
setTimeout(() => done(2, "timed out"), 20000);
let next = 2;
const openNext = () => {
  const t = terminals[next / 2 - 1];
  if (!t) return done(0, "wrote Success");
  send({ _tag: "Request", id: String(next), tag: "terminal.open", payload: { threadId: "THREAD", terminalId: t.terminalId, cwd: t.cwd }, headers: [] });
};
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  if (m._tag === "Ping") return send({ _tag: "Pong" });
  if (m._tag === "Chunk" && m.requestId === "1") {
    send({ _tag: "Ack", requestId: "1" });
    const snapshot = m.values.find((v) => v.type === "snapshot");
    if (mode === "list" && snapshot) {
      const view = {};
      for (const t of terminals) {
        const s = snapshot.terminals.find((s) => s.threadId === "THREAD" && s.terminalId === t.terminalId);
        view[t.terminalId] = s ? { status: s.status, hasRunningSubprocess: s.hasRunningSubprocess, cwd: s.cwd } : null;
      }
      done(0, JSON.stringify(view));
    }
  }
  if (m._tag === "Exit" && Number(m.requestId) >= 2) {
    if (m.exit._tag !== "Success") done(1, "request " + m.requestId + " failed");
    const id = Number(m.requestId);
    const t = terminals[Math.floor(id / 2) - 1];
    if (id % 2 === 0) send({ _tag: "Request", id: String(id + 1), tag: "terminal.write", payload: { threadId: "THREAD", terminalId: t.terminalId, data: t.data }, headers: [] });
    else (next = id + 1), openNext();
  }
};
ws.onopen = () => {
  send({ _tag: "Request", id: "1", tag: "subscribeTerminalMetadata", payload: {}, headers: [] });
  if (mode === "open") openNext();
};
""".replace("NPM_TERMINAL", NPM_TERMINAL).replace("NPM_DIR", NPM_DIR).replace("THREAD", THREAD).replace("TERMINAL", TERMINAL).replace("PORT", str(PORT))
PACKAGE_JSON = json.dumps({"name": "npm-it", "private": True, "scripts": {"dev": f"python3 -m http.server {NPM_PORT} --bind 127.0.0.1"}})


def test_a_terminal_command_survives_a_memory_sleep_and_reruns_after_a_fresh_boot(controller):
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

    def server_answers(sandbox_id: str, port: int = PORT) -> bool:
        return run_in(sandbox_id, f"curl -fsS -o /dev/null http://127.0.0.1:{port}/")[0] == 0

    def both_answer(sandbox_id: str) -> bool:
        return server_answers(sandbox_id) and server_answers(sandbox_id, NPM_PORT)

    def servers(sandbox_id: str, port: int = PORT) -> int:
        # Anchored at python3, since npm's `sh -c` child holds the same words.
        return int(run_ok(sandbox_id, f"pgrep -fc '^python3 -m http[.]server {port}' || true") or "0")

    def terminals_in_t3(sandbox_id: str) -> dict:
        return json.loads(run_ok(sandbox_id, f"su - t3 -c 'node {HELPER} list'").splitlines()[-1])

    def rerun_lines(sandbox_id: str) -> list[str]:
        out = run_ok(sandbox_id, f"grep -E 'reran a command|terminal command' {DAEMON_LOG} || true")
        return [line for line in out.splitlines() if line]

    def sleep_via_daemon(m: dict, mode: str) -> float:
        wait_for("machine idle", lambda: not daemon_call(m, "GET", "/status")[1]["busy"], 180, 3)
        t = time.monotonic()
        status, drained = daemon_call(m, "POST", "/drain", {"mode": mode})
        assert status == 200, drained
        wait_for(f"{mode} sleep finished", lambda: machine_now()["power"] == "stopped", 10 * 60, 3)
        wait_for("the sandbox ended", lambda: modal.Sandbox.from_id(m["sandboxId"]).poll() is not None, 60, 2)
        return time.monotonic() - t

    def wake() -> tuple[dict, float]:
        t = time.monotonic()
        status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={"force": True}, timeout=180)
        assert status == 202, answer
        op = wait_for_op(answer["opId"])
        assert op.get("status") == "done", op.get("error")
        m = machine_now()
        wait_for("daemon answered", lambda: daemon_call(m, "GET", "/status")[0] == 200, 120)
        wait_for("T3 answered", lambda: t3_ready(m), 240)
        return m, time.monotonic() - t

    machine_id = None
    try:
        status, created = http(
            "POST", f"{url}/machines", token=admin, body={"name": "rerun-it", "size": "small", "t3Version": T3_VERSION, "force": True}, timeout=180
        )
        assert status == 202, created
        machine_id, secret = created["id"], created["machineSecret"]
        op = wait_for_op(created["opId"])
        assert op.get("status") == "done", op.get("error")
        m1 = machine_now()
        sb1 = m1["sandboxId"]
        wait_for("daemon answered on sandbox 1", lambda: daemon_call(m1, "GET", "/status")[0] == 200, 120)
        wait_for("T3 answered on sandbox 1", lambda: t3_ready(m1), 240)
        log(f"machine created in {time.monotonic() - t_start:.1f} s")

        # 1. Start two dev servers in T3 terminals, as a person would.
        run_ok(sb1, f"cat >{HELPER} <<'JS'\n{HELPER_SOURCE}\nJS\nchown t3:t3 {HELPER}")
        run_ok(sb1, f"mkdir -p {NPM_DIR} && cat >{NPM_DIR}/package.json <<'JSON'\n{PACKAGE_JSON}\nJSON\nchown -R t3:t3 {NPM_DIR}")
        out = run_ok(sb1, f"su - t3 -c 'node {HELPER} open'")
        assert out.splitlines()[-1] == "wrote Success", out
        wait_for("both dev servers answered on sandbox 1", lambda: both_answer(sb1), 60, 1)
        boot_1 = run_ok(sb1, "cat /proc/sys/kernel/random/boot_id")
        title = run_ok(sb1, "for p in $(pgrep -f '^npm run dev'); do tr '\\0' '|' < /proc/$p/cmdline; echo; done | head -1")
        log(f"npm's cmdline with NULs as |: {title[:60]}")
        assert title.startswith("npm run dev|"), title
        t3_view = terminals_in_t3(sb1)
        log(f"T3 lists the terminals on sandbox 1 as {t3_view}")
        assert all(v and v["hasRunningSubprocess"] is True for v in t3_view.values()), t3_view
        # A command is recorded only once it has run for 60 s.
        time.sleep(65)

        # 2. A memory sleep and a memory restore: the server keeps running and nothing reruns.
        took = sleep_via_daemon(m1, "memory")
        assert machine_now()["lastSleep"]["sequence"] == 1
        m2, woke = wake()
        sb2 = m2["sandboxId"]
        assert run_ok(sb2, "cat /proc/sys/kernel/random/boot_id") == boot_1, "expected a memory restore"
        restored_lines = rerun_lines(sb2)
        record_left = run_in(sb2, f"test -e {RECORD}")[0] == 0
        counts_2 = (servers(sb2), servers(sb2, NPM_PORT))
        log(f"memory sleep {took:.1f} s, restore {woke:.1f} s: dev servers answer {both_answer(sb2)}, {counts_2} running, record left {record_left}")
        log("daemon lines: " + " | ".join(restored_lines))
        assert both_answer(sb2) and counts_2 == (1, 1)
        assert not record_left
        assert not any("reran a command" in line for line in restored_lines)
        assert any("recorded 2 terminal commands" in line for line in restored_lines)

        # 3. A disk sleep and a fresh boot: the server runs again in the same T3 terminal.
        took = sleep_via_daemon(m2, "disk")
        m3, woke = wake()
        sb3 = m3["sandboxId"]
        assert run_ok(sb3, "cat /proc/sys/kernel/random/boot_id") != boot_1, "expected a fresh boot"
        t_rerun = time.monotonic()
        wait_for("both dev servers answered again on sandbox 3", lambda: both_answer(sb3), 180, 2)
        rerun_after = time.monotonic() - t_rerun
        t3_view = terminals_in_t3(sb3)
        fresh_lines = rerun_lines(sb3)
        record_left = run_in(sb3, f"test -e {RECORD}")[0] == 0
        log(f"disk sleep {took:.1f} s, fresh boot {woke:.1f} s, the servers answered {rerun_after:.1f} s after the wake; T3 lists the terminals as {t3_view}")
        log("daemon lines: " + " | ".join(fresh_lines))
        assert all(v and v["status"] == "running" and v["hasRunningSubprocess"] is True for v in t3_view.values()), t3_view
        assert t3_view[NPM_TERMINAL]["cwd"] == NPM_DIR
        assert (servers(sb3), servers(sb3, NPM_PORT)) == (1, 1)
        assert not record_left
        reran = sorted(line.split("reran a command in ")[1] for line in fresh_lines if "reran a command" in line)
        assert reran == [f"terminal {NPM_TERMINAL}: npm, 2 args", f"terminal {TERMINAL}: python3, 5 args"], reran
        assert not any("http.server" in line or "/home/t3" in line for line in fresh_lines), "a log line holds a command line or a folder"
        leftover = run_ok(sb3, "su - t3 -c '/home/t3/.local/bin/t3 auth session list --json'")
        labels = [s.get("client", {}).get("label") for s in json.loads(leftover)]
        log(f"T3 token labels left: {sorted(set(labels))}")
        assert "t3modal-terminals" not in labels and "rerun-it" not in labels

        status, answer = http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
        log(f"delete: {status}")
        assert status == 200, answer
        machine_id = None
        log(f"total {time.monotonic() - t_start:.1f} s")
    finally:
        if machine_id is not None:
            http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)
