"""Real-Modal test for #17: every machine gets the GitHub token and the commit name and email.

A machine boots 3 times. The first boot has the GitHub Secret. The second follows a git config
--global the user set as t3, and a sleep. The third follows a sleep after the Secret is deleted.
On the first boot, the daemon and dockerd get neither token, and dockerd no machine secret. At the
end, a create that names the deleted Secret raises MissingCredential, as a wake that meets a
credential PUT or DELETE would.

Opt-in: T3MODAL_IT=1 T3MODAL_IT_CLAUDE_TOKEN_FILE=<file> uv run pytest tests/it/test_github_identity.py -s
It shares the deploy and the teardown sweep in conftest.py. The test deploy names the GitHub Secret
t3modal-github-it, so the real t3modal-github is never touched. Its token is a placeholder, so a
private-repo clone can't be checked here. The token and the machine secret are never printed.
"""

import hashlib
import json
import os
import secrets
import shlex
import time

import pytest

pytestmark = pytest.mark.skipif(os.environ.get("T3MODAL_IT") != "1", reason="real-Modal suite, set T3MODAL_IT=1")

from conftest import T3_VERSION, http, log  # noqa: E402

GH_TOKEN = "github_pat_placeholder_for_it_" + "0" * 20
NAME, EMAIL = "t3modal IT", "it@t3modal.invalid"
SECRET_NAMES = {"GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GIT_USER_NAME", "GIT_USER_EMAIL", "T3MODAL_MACHINE_SECRET"}


def environ(name: str) -> str:
    """A script that prints the environment of the process the supervisor's loop name records."""
    return f"tr '\\0' '\\n' </proc/$(cat /home/t3/.t3modal/{name}.pid)/environ"


T3_ENVIRON = environ("t3")
T3_GH_TOKEN = f"$({T3_ENVIRON} | sed -n 's/^GH_TOKEN=//p')"


def as_t3(command: str, with_gh_token: bool = False) -> str:
    """A script that runs command as t3 with no variables but the basics. With with_gh_token, it
    adds the GH_TOKEN that T3 has, read from T3's environ, so it never goes in a command line."""
    inner = (f'export GH_TOKEN="{T3_GH_TOKEN}"; ' if with_gh_token else "") + command
    return (
        "cd /home/t3 && setpriv --reuid=t3 --regid=t3 --init-groups env -i HOME=/home/t3 USER=t3 LOGNAME=t3 "
        f"GIT_TERMINAL_PROMPT=0 PATH=/home/t3/.local/bin:/usr/local/bin:/usr/bin:/bin sh -c {shlex.quote(inner)}"
    )


COMMIT_AUTHOR = as_t3('r=$(mktemp -d) && cd "$r" && git init -q && git commit -q --allow-empty -m x && git log -1 --format="%an <%ae>"; rm -rf "$r"')


def test_a_machine_commits_as_the_github_secret_says_and_a_global_config_wins(controller):
    import modal

    from t3modal_controller.signing import sign

    url, admin = controller["url"], controller["admin"]

    def wait_for_op(op_id: str, limit_s: float = 15 * 60) -> dict:
        t = time.monotonic()
        while time.monotonic() - t < limit_s:
            op = http("GET", f"{url}/ops/{op_id}", token=admin)[1]
            if op.get("status") != "running":
                return op
            time.sleep(3)
        raise AssertionError(f"operation {op_id} still running after {limit_s} s")

    def machine() -> dict:
        return http("GET", f"{url}/machines/{machine_id}", token=admin)[1]

    def run(script: str) -> str:
        p = modal.Sandbox.from_id(machine()["sandboxId"]).exec("sh", "-c", script)
        p.wait()
        return (p.stdout.read() + p.stderr.read()).strip().replace(GH_TOKEN, "[REDACTED]")

    def sleep() -> float:
        """Asks for a disk sleep as the daemon would, and returns its time."""
        sandbox_id = machine()["sandboxId"]
        run("sync")  # the daemon's quiesce, which #19 builds
        path = f"/machines/{machine_id}/sleep"
        body = json.dumps({"sandboxId": sandbox_id, "mode": "disk"}).encode()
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
        assert wait_for_op(answer["opId"]).get("status") == "done"
        return time.monotonic() - t

    def wake() -> float:
        t = time.monotonic()
        status, answer = http("POST", f"{url}/machines/{machine_id}/wake", token=admin, body={})
        assert status == 202, answer
        op = wait_for_op(answer["opId"])
        assert op.get("status") == "done", op.get("error")
        return time.monotonic() - t

    def t3_has_the_token() -> bool:
        digest = run(f'tok="{T3_GH_TOKEN}"; [ -n "$tok" ] && printf %s "$tok" | sha256sum').split()
        return digest[:1] == [hashlib.sha256(GH_TOKEN.encode()).hexdigest()]

    # Boot 1, with the Secret.
    t = time.monotonic()
    status, put = http("PUT", f"{url}/credentials/github", token=admin, body={"values": {"GH_TOKEN": GH_TOKEN, "GIT_USER_NAME": NAME, "GIT_USER_EMAIL": EMAIL}})
    log(f"PUT /credentials/github: {status} {json.dumps(put).replace(GH_TOKEN, '[REDACTED]')} in {time.monotonic() - t:.1f} s")
    assert (status, put) == (200, {})
    try:
        t = time.monotonic()
        status, created = http("POST", f"{url}/machines", token=admin, body={"name": "github-it", "size": "small", "t3Version": T3_VERSION})
        assert status == 202, created
        machine_id, secret = created["id"], created["machineSecret"]
        op = wait_for_op(created["opId"])
        log(f"create: {op.get('status')} {op.get('error') or ''} in {time.monotonic() - t:.1f} s")
        assert op.get("status") == "done"

        author = run(COMMIT_AUTHOR)
        log(f"boot 1, with the Secret: a commit as t3 carries {author!r}")
        assert author == f"{NAME} <{EMAIL}>"

        has = t3_has_the_token()
        names = set(run(f"{T3_ENVIRON} | cut -d= -f1").split())
        log(f"T3 has the GitHub token: {has}. T3's environment holds {sorted(names)}")
        assert has
        assert names <= {"CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH", "PWD", "_"}

        helpers = run(as_t3("git config --global --get-all credential.https://github.com.helper"))
        log(f"t3's credential helpers for github.com: {helpers.splitlines()}")
        assert "gh auth git-credential" in helpers
        # git asks gh for github.com credentials, and gh answers with the token. A real token would
        # then clone a private repo, which this placeholder can't.
        password = run(as_t3(
            "printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill | sed -n 's/^password=//p' | tr -d '\\n' | sha256sum",
            with_gh_token=True,
        )).split()[:1]
        log(f"git credential fill for github.com answers with the Secret's token: {password == [hashlib.sha256(GH_TOKEN.encode()).hexdigest()]}")
        assert password == [hashlib.sha256(GH_TOKEN.encode()).hexdigest()]

        # The daemon gets the variables it reads, and dockerd only PATH. Neither gets a token.
        daemon_names = set(run(f"{environ('daemon')} | cut -d= -f1").split())
        dockerd_names = set(run(f"{environ('dockerd')} | cut -d= -f1").split())
        log(f"the daemon's environment holds {sorted(daemon_names)}. dockerd's holds {sorted(dockerd_names)}")
        assert {"T3MODAL_MACHINE_ID", "T3MODAL_MACHINE_SECRET", "T3MODAL_CONTROLLER_URL", "MODAL_SANDBOX_ID"} <= daemon_names
        assert daemon_names & SECRET_NAMES == {"T3MODAL_MACHINE_SECRET"}
        assert dockerd_names & SECRET_NAMES == set()
        t = time.monotonic()
        docker = run(as_t3("for i in $(seq 1 60); do docker info >/dev/null 2>&1 && echo up && break; sleep 1; done"))
        log(f"docker answers as t3 with dockerd's trimmed environment: {docker == 'up'}, after {time.monotonic() - t:.1f} s")
        assert docker == "up"

        log("supervisor.log:\n" + run("cat /var/log/t3modal/supervisor.log 2>/dev/null"))
        leaks = run(
            f'tok="{T3_GH_TOKEN}"; printf %s "$tok" | grep -rlFf - /var/log/t3modal /etc/gitconfig /home/t3/.gitconfig; '
            'printf %s "$tok" | grep -lFf - /proc/[0-9]*/cmdline 2>/dev/null; true'
        ).split()
        log(f"files holding the token: {leaks}")
        assert leaks == []

        # Boot 2: a name the user set with git config --global wins over the Secret's, across a boot.
        run(as_t3("git config --global user.name 'Global Name'"))
        log(f"sleep 1 took {sleep():.1f} s, wake 1 took {wake():.1f} s")
        author = run(COMMIT_AUTHOR)
        log(f"boot 2, after git config --global user.name: a commit as t3 carries {author!r}")
        assert author == f"Global Name <{EMAIL}>"

        # Boot 3: without the Secret, the placeholder replaces the identity boot 2 wrote.
        run(as_t3("git config --global --unset user.name"))
        assert http("DELETE", f"{url}/credentials/github", token=admin) == (200, {})
        log(f"sleep 2 took {sleep():.1f} s, wake 2 took {wake():.1f} s")
        author = run(COMMIT_AUTHOR)
        has = t3_has_the_token()
        log(f"boot 3, without the Secret: a commit as t3 carries {author!r}, T3 has a GitHub token: {has}")
        assert author == "t3modal <t3modal@localhost>"
        assert not has
        log("supervisor.log:\n" + run("cat /var/log/t3modal/supervisor.log 2>/dev/null"))

        t = time.monotonic()
        assert http("DELETE", f"{url}/machines/{machine_id}", token=admin, timeout=180)[0] == 200
        log(f"delete took {time.monotonic() - t:.1f} s")

        # A create that names a Secret that no longer exists, as a wake does when a credential PUT or
        # DELETE runs after it listed the Secrets, raises MissingCredential rather than an image error.
        os.environ["T3MODAL_NAME_SUFFIX"] = "-it"  # app.py reads it at import
        import app as controller_app
        from t3modal_controller.controller import MissingCredential, sandbox_args
        from t3modal_controller.machines import new_machine
        from t3modal_controller.sizes import resources

        m = new_machine(id="m_000000000017", name="gone-it", size="small", t3_version=T3_VERSION)
        t = time.monotonic()
        with pytest.raises(MissingCredential) as raised:
            controller_app.ModalCloud().create_sandbox(
                t3_version=T3_VERSION, image_id=None, args=sandbox_args(m, resources("small")), env={"T3MODAL_IT": "1"}, credentials=["github"]
            )
        log(f"a create naming the deleted Secret raised {raised.value!r}, from Modal's {type(raised.value.__cause__).__name__}, in {time.monotonic() - t:.1f} s")
    finally:
        http("DELETE", f"{url}/credentials/github", token=admin)
        names = [s.info().name for s in modal.Secret.objects.list()]
        log(f"t3modal-github-it left after the test: {'t3modal-github-it' in names}")
        assert "t3modal-github-it" not in names
