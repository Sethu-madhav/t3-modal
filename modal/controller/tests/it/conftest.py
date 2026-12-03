"""Shared setup for the real-Modal suite: deploy t3modal-controller-it once, and sweep it at the end.

Connect tokens, the admin token, the HMAC key, the machine secret, the Claude token and the GitHub token are
never printed.
"""

import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

CONTROLLER_DIR = Path(__file__).resolve().parents[2]
APP_NAME = "t3modal-controller-it"
T3_VERSION = os.environ.get("T3MODAL_IT_T3_VERSION", "0.1.10")


def http(
    method: str, url: str, *, token: str | None = None, body: dict | bytes | None = None, headers: dict | None = None, timeout: float = 60
):
    """Returns (status, parsed JSON or text)."""
    headers = {"Content-Type": "application/json", **(headers or {})}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = body if body is None or isinstance(body, bytes) else json.dumps(body).encode()
    req = urllib.request.Request(url, method=method, headers=headers, data=data)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            status, text = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        status, text = e.code, e.read().decode("utf-8", "replace")
    try:
        return status, json.loads(text)
    except ValueError:
        return status, text


def log(msg: str) -> None:
    print(f"[it] {msg}", flush=True)


@pytest.fixture(scope="session")
def controller():
    import modal

    token_file = os.environ.get("T3MODAL_IT_CLAUDE_TOKEN_FILE")
    assert token_file, "set T3MODAL_IT_CLAUDE_TOKEN_FILE to a file holding a Claude Code OAuth token"
    claude_token = Path(token_file).read_text().strip()
    assert claude_token, "the Claude token file is empty"

    admin = secrets.token_urlsafe(32)
    modal.Secret.objects.delete("t3modal-admin-it", allow_missing=True)
    modal.Secret.objects.create("t3modal-admin-it", {"ADMIN_TOKEN": admin})
    modal.Secret.objects.delete("t3modal-hmac-it", allow_missing=True)
    modal.Secret.objects.create("t3modal-hmac-it", {"HMAC_KEY": secrets.token_urlsafe(32)})

    log("deploying t3modal-controller-it")
    env = {**os.environ, "T3MODAL_NAME_SUFFIX": "-it"}
    deploy = subprocess.run(
        [sys.executable, "-m", "modal", "deploy", "app.py"], cwd=CONTROLLER_DIR, env=env, capture_output=True, text=True
    )
    assert deploy.returncode == 0, deploy.stdout[-3000:] + deploy.stderr[-3000:]
    url = modal.Function.from_name(APP_NAME, "api").get_web_url().rstrip("/")
    app = modal.App.lookup(APP_NAME)
    app_id = app.app_id
    try:
        yield {"url": url, "admin": admin, "claude_token": claude_token, "app_id": app_id}
    finally:
        try:
            sweep(modal, app, app_id)
        finally:
            # After the sweep, so a Modal error here can't leave a sandbox running.
            modal.Secret.objects.delete("t3modal-claude-it", allow_missing=True)
            modal.Secret.objects.delete("t3modal-github-it", allow_missing=True)


def sweep(modal, app, app_id) -> None:
    """Stops the app, ends every sandbox in it, and checks that 0 are left."""
    # Stop the app first, so an operation still running can't create a sandbox after the sweep.
    app.stop()

    # Sandbox.list still returns a sandbox for a few seconds after terminate(), so a sandbox
    # counts as running only while poll() has no exit code.
    def running():
        return [sb for sb in modal.Sandbox.list(app_id=app_id) if sb.poll() is None]

    left = running()
    log(f"teardown: {len(left)} sandbox(es) running in {APP_NAME}")
    for sb in left:
        sb.terminate()
    deadline = time.monotonic() + 60
    while (after := running()) and time.monotonic() < deadline:
        time.sleep(2)
    log(f"teardown: {len(after)} sandbox(es) running after terminate")
    assert after == [], "sandboxes left running"
